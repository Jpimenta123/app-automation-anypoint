const $ = id => document.getElementById(id);
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const date = v => v ? new Date(v).toLocaleString('en-GB', {dateStyle:'medium', timeStyle:'short'}) : '';
const COLS = [['name','Name'],['platform','Type'],['env','Environment'],['status','Status'],['version','Version'],['runtime','Runtime'],['size','Capacity'],['updated','Updated']];
let data = null, sort = ['name', 1], current = null, records = [], reveal = false;
const SECRET = /passw|passphrase|secret|token|credential|api[._-]?key|access[._-]?key|private[._-]?key|client[._-]?id/i;

// ---------- REST calls (through /api/anypoint) ----------
const API = '/api/anypoint', sleep = ms => new Promise(r => setTimeout(r, ms));
let active = 0; const waiting = [];
async function limited(fn) {
  if (active >= 6) await new Promise(r => waiting.push(r)); else active++;
  try { return await fn(); } finally { const next = waiting.shift(); if (next) next(); else active--; }
}
async function send(url, opts = {}) {
  let r;
  try { r = await fetch(url, {...opts, headers: {'X-Inventario': '1', 'Content-Type': 'application/json'}}); }
  catch { return {status: 0, body: {error: 'Can’t reach the app. Check your internet connection.'}}; }
  return {status: r.status, body: await r.json().catch(() => null)};
}
const get = (path, params = {}) => limited(async () => {
  for (let i = 0; ; i++) {
    const r = await send(`${API}?${new URLSearchParams({path, ...params})}`);
    if (![0, 429, 502, 503, 504].includes(r.status) || i >= 3) return r;
    await sleep(600 * 2 ** i);
  }
});
function record(src, env, id, part, r) { records.push({src, env, id: String(id), part, status: r.status, body: r.status === 200 ? r.body : null}); return r; }

// Reads every page until one comes back empty or repeated.
async function pages(path, key, src, env, owner = '') {
  const seen = new Set(), out = [];
  for (let offset = 0; ;) {
    const r = record(src, env, owner, 'list', await get(path, {offset, limit: 100}));
    const items = r.status === 200 && r.body?.[key] || [], fresh = items.filter(i => !seen.has(i.id));
    fresh.forEach(i => { seen.add(i.id); out.push(i); });
    if (!fresh.length) return out;
    offset += items.length;
  }
}
const PATHS = {
  amc: (s, id) => { const b = `/amc/application-manager/api/v2${s}/deployments/${id}`; return {configuration: b, schedulers: b + '/schedulers'}; },
  ch1: (s, id) => ({configuration: `/cloudhub/api/v2/applications/${id}`, schedulers: `/cloudhub/api/applications/${id}/schedules`}),
  hyb: (s, id) => ({configuration: `/hybrid/api/v1/applications/${id}`}),
  api: (s, id) => { const b = `/apimanager/api/v1${s}/apis/${id}`; return {configuration: b, policies: b + '/policies', contracts: b + '/contracts', tiers: b + '/tiers', upstreams: b + '/upstreams', alerts: b + '/alerts'}; },
};
class SessionEnded extends Error {}

async function scan(orgId) {
  records = [];
  const me = await get('/accounts/api/me');
  if (me.status === 401) throw new SessionEnded(me.body?.error && !/error 401/.test(me.body.error) ? me.body.error : 'Your session has expired. Please connect again.');
  if (me.status === 0) throw new Error(me.body.error);
  const c = me.body?.client, u = me.body?.user;
  const root = orgId || c?.org_id || c?.orgId || u?.organization?.id || u?.organizationId;
  if (!root) throw new SessionEnded('We couldn’t determine your organization. Enter it in the Organization field.');
  const first = record('org', '', root, 'org', await get(`/accounts/api/organizations/${root}`));
  const orgs = [root, ...first.body?.subOrganizationIds || []];
  await Promise.all(orgs.slice(1).map(async o => record('org', '', o, 'org', await get(`/accounts/api/organizations/${o}`))));
  await Promise.all(orgs.map(async org => {
    const envs = await pages(`/accounts/api/organizations/${org}/environments`, 'data', 'env', '', org);
    await Promise.all(envs.filter(e => e.type !== 'design').map(async e => {
      const s = `/organizations/${org}/environments/${e.id}`, h = {org, env: e.id};
      await Promise.all([
        pages(`/amc/application-manager/api/v2${s}/deployments`, 'items', 'amc', e.id).then(list => Promise.all(list.map(async d =>
          record('amc', e.id, d.id, 'configuration', await get(PATHS.amc(s, d.id).configuration))))),
        get('/cloudhub/api/v2/applications', h).then(r => record('ch1', e.id, '', 'list', r)),
        get('/hybrid/api/v1/applications', h).then(r => record('hyb', e.id, '', 'list', r)),
        pages(`/apimanager/api/v1${s}/apis`, 'assets', 'api', e.id),
      ]);
    }));
  }));
  return build({scannedAt: new Date().toISOString(), records});
}

// Each item's details are only requested when they are needed.
async function complete(row) {
  const src = row.uid.split(':')[0], had = row.detail;
  const todo = Object.entries(PATHS[src](`/organizations/${row.orgId}/environments/${row.envId}`, encodeURIComponent(row.id))).filter(([k]) => !(k in had.sections || k in had.errors));
  let ended = false;
  await Promise.all(todo.map(async ([part, path]) => {
    const r = await get(path, {org: row.orgId, env: row.envId, ...(/contracts|tiers/.test(path) ? {limit: 100} : {})});
    if (r.status === 401) ended = true; else record(src, row.envId, row.id, part, r);
  }));
  if (todo.length) data = build({scannedAt: data.scannedAt, records});
  if (ended) throw new SessionEnded('Your session has expired. Disconnect, then connect again to see the remaining details.');
}

// ---------- Session ----------
const store = {get: k => { try { return sessionStorage.getItem(k) || ''; } catch { return ''; } }, set: (k, v) => { try { sessionStorage.setItem(k, v); } catch {} }};
function show(which, error = '') {
  $('login').hidden = which !== 'login'; $('app').hidden = which !== 'app';
  $('loginError').hidden = !error; $('loginError').textContent = error;
}
$('form').onsubmit = async e => {
  e.preventDefault();
  const f = e.target, btn = f.querySelector('button'), org = f.orgId.value.trim(), id = org.match(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/i)?.[0] || '';
  if (org && !id) return show('login', 'Enter a valid organization ID, or an Anypoint URL that contains one.');
  btn.disabled = true; btn.textContent = 'Connecting…';
  const r = await send(API, {method: 'POST', body: JSON.stringify({region: f.region.value, clientId: f.clientId.value, clientSecret: f.clientSecret.value})});
  btn.disabled = false; btn.textContent = 'Connect';
  if (r.status !== 200) return show('login', r.body?.error || 'We couldn’t connect. Please try again.');
  f.clientSecret.value = ''; store.set('org', id);
  data = null; show('app'); load();
};
$('logout').onclick = async () => { await send(API, {method: 'DELETE'}); location.reload(); };
$('refresh').onclick = () => load();

function busy(on) { for (const id of ['refresh', 'csv', 'exportJson']) $(id).disabled = on; $('app').classList.toggle('busy', on); }
async function load() {
  busy(true); $('meta').textContent = 'Loading data from Anypoint…';
  if (!data) { $('empty').hidden = false; $('empty').textContent = 'Checking your organizations and environments. Large accounts can take a little longer.'; }
  try { data = await scan(store.get('org')); options(); warnings(); render(); }
  catch (e) {
    if (e instanceof SessionEnded || !data) { data = null; show('login', e.message); }
    else $('meta').textContent = 'Couldn’t refresh the list: ' + e.message;
  }
  busy(false);
}

// ---------- From REST responses to a single list ----------
const iso = v => { if (v === null || v === undefined || v === '') return null; const d = new Date(/^\d+$/.test(v) ? Number(v) : v); return isNaN(d) ? null : d.toISOString(); };
const plural = (n, s) => n ? `${n} ${s}${n > 1 ? 's' : ''}` : '';
const MAKE = {
  amc(d) {
    const a = d.application || {}, dep = d.target?.deploymentSettings || {}, inb = dep.http?.inbound || {}, t = d.target?.targetId || '';
    return {id: d.id, name: d.name, platform: 'CloudHub 2.0 / RTF', status: a.status || d.status, deployStatus: d.status, version: a.ref?.version,
      runtime: dep.runtime?.version || dep.runtimeVersion, java: dep.runtime?.java, target: /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(t) ? 'Private space / RTF ' + t.slice(0, 8) : t,
      size: [plural(d.target?.replicas, 'replica'), a.vCores && `${a.vCores} vCore${a.vCores === 1 ? '' : 's'}`].filter(Boolean).join(' × '), url: inb.publicUrl || inb.internalUrl, created: iso(d.creationDate), updated: iso(d.lastModifiedDate)};
  },
  ch1: d => ({id: d.domain, name: d.domain, platform: 'CloudHub 1.0', status: d.status, version: d.fileName || d.filename, runtime: d.muleVersion?.version || d.muleVersion, target: d.region,
    size: [plural(d.workers?.amount, 'worker'), d.workers?.type?.name].filter(Boolean).join(' × '), url: d.fullDomain && 'https://' + d.fullDomain, updated: iso(d.lastUpdateTime)}),
  hyb: d => ({id: d.id, name: d.name || d.artifact?.name, platform: 'Hybrid / on-premises', status: d.lastReportedStatus || d.desiredStatus, version: d.artifact?.fileName, runtime: d.target?.muleVersion,
    target: d.target?.name, size: d.target?.type, created: iso(d.timeCreated), updated: iso(d.timeUpdated)}),
  api: d => ({id: d.id, name: d.asset.exchangeAssetName || d.asset.name || d.assetId, label: d.instanceLabel, platform: 'API Manager', status: d.status, version: [d.productVersion, d.assetVersion].filter(Boolean).join(' · '),
    runtime: {mule4: 'Mule 4', mule3: 'Mule 3', flexGateway: 'Flex Gateway', serviceMesh: 'Service Mesh'}[d.technology] || d.technology, target: d.endpoint?.type || d.deployment?.type,
    size: d.activeContractsCount != null ? `${d.activeContractsCount} contract${d.activeContractsCount === 1 ? '' : 's'}` : '', url: d.endpointUri || d.endpoint?.proxyUri || d.endpoint?.uri, created: iso(d.audit?.created?.date), updated: iso(d.audit?.updated?.date)}),
};
const ITEMS = {amc: b => b.items, ch1: b => Array.isArray(b) ? b : b.data, hyb: b => b.data, api: b => b.assets?.flatMap(({apis, ...asset}) => (apis || []).map(x => ({...x, asset})))};
const WHAT = {org: ['organization details', 'View Organization'], env: ['environments', 'View Environment'], amc: ['CloudHub 2.0 / RTF applications', 'Read Applications'], ch1: ['CloudHub 1.0 applications', 'Read Applications'], hyb: ['hybrid applications', 'Read Applications'], api: ['API Manager instances', 'View APIs Configuration']};
function build({scannedAt, records}) {
  const orgs = new Map(), envs = new Map(), parts = new Map(), rows = new Map(), warn = new Map();
  for (const r of records) {
    if (r.src === 'org') orgs.set(r.id, r.body?.name || r.id);
    if (r.src === 'env') for (const e of r.body?.data || []) if (e.type !== 'design') envs.set(e.id, {id: e.id, name: e.name, orgId: r.id});
    if (r.part !== 'list' && r.src !== 'org') { const k = `${r.src}:${r.env}:${r.id}`; if (!parts.has(k)) parts.set(k, {}); parts.get(k)[r.part] = r; }
  }
  for (const e of envs.values()) e.org = orgs.get(e.orgId);
  for (const r of records) {
    if (r.status !== 200 && (r.part === 'list' || r.src === 'org')) {
      const k = r.src + r.status, env = envs.get(r.env), [what, scope] = WHAT[r.src];
      if (!warn.has(k)) warn.set(k, {what, scope: [401, 403].includes(r.status) ? scope : null, message: r.status ? `Anypoint returned error ${r.status}.` : 'Anypoint didn’t respond.', where: []});
      warn.get(k).where.push(env ? `${env.org} / ${env.name}` : orgs.get(r.id) || r.id);
    }
    if (!MAKE[r.src] || r.part !== 'list' || !r.body) continue;
    const env = envs.get(r.env);
    for (const item of ITEMS[r.src](r.body) || []) {
      const uid = `${r.src}:${r.env}:${r.src === 'ch1' ? item.domain : item.id}`, p = parts.get(uid) || {};
      if (rows.has(uid)) continue;
      const raw = r.src === 'amc' ? {...item, ...p.configuration?.body} : item, sections = {}, errors = {};
      for (const [k, x] of Object.entries(p)) {
        if (x.status === 200) sections[k] = x.body;
        else errors[k] = x.status === 403 ? 'No permission' : x.status === 404 ? 'Not available' : x.status ? 'Error ' + x.status : 'No response';
      }
      if (!sections.configuration) sections.list = item;
      rows.set(uid, {uid, kind: r.src === 'api' ? 'api' : 'app', ...MAKE[r.src](raw), orgId: env.orgId, org: env.org, envId: env.id, env: env.name, detail: {sections, errors}});
    }
  }
  // A Mule app is linked to its API by the api.id property (autodiscovery).
  const all = [...rows.values()];
  for (const app of all.filter(r => r.kind === 'app')) {
    const ids = new Set(), walk = o => { for (const [k, v] of Object.entries(o || {})) if (v && typeof v === 'object') walk(v); else if (/api[._-]?(instance[._-]?)?id$/i.test(k)) ids.add(String(v)); };
    const c = app.detail.sections.configuration; walk(c?.properties); walk(c?.application?.configuration);
    for (const id of ids) { const api = rows.get(`api:${app.envId}:${id}`); if (api) { (app.links ||= []).push({uid: api.uid, name: api.name}); (api.links ||= []).push({uid: app.uid, name: app.name}); } }
  }
  return {scannedAt, orgs: [...orgs.values()], envs: [...envs.values()], rows: all, warnings: [...warn.values()]};
}
function options() {
  const fill = (id, all, values) => {
    const keep = $(id).value, u = [...new Map(values).entries()].sort((a, b) => a[1].localeCompare(b[1]));
    $(id).innerHTML = `<option value="">${all}</option>` + u.map(([v, t]) => `<option value="${esc(v)}">${esc(t)}</option>`).join('');
    $(id).value = u.some(([v]) => v === keep) ? keep : '';
  };
  const many = data.orgs.length > 1;
  fill('fPlatform', 'All types', data.rows.map(r => [r.platform, r.platform]));
  fill('fEnv', 'All environments', data.envs.map(e => [e.id, many ? `${e.org} / ${e.name}` : e.name]));
  fill('fStatus', 'All statuses', data.rows.map(r => [statusText(r), statusText(r)]));
}
function warnings() {
  const w = data.warnings;
  $('warnings').hidden = !w.length;
  $('warnings').innerHTML = `<summary>This list may be incomplete: ${w.length === 1 ? '1 request' : w.length + ' requests'} failed</summary><ul>` + w.map(x =>
    `<li>Couldn’t load ${esc(x.what)} for ${esc(x.where.join(', '))}. ${x.scope ? `The Connected App may be missing the <b>${esc(x.scope)}</b> scope, or your organization may not use this service.` : esc(x.message)}</li>`).join('') + '</ul>';
}
const LABELS = {RUNNING:'Running', STARTED:'Running', NOT_RUNNING:'Stopped', STOPPED:'Stopped', UNDEPLOYED:'Undeployed', DEPLOY_FAILED:'Deployment failed', DEPLOYMENT_FAILED:'Deployment failed', FAILED:'Failed', DEPLOYING:'Deploying', APPLYING:'Deploying', STARTING:'Starting', PARTIALLY_STARTED:'Partially started', SCALING:'Scaling', ACTIVE:'Active', INACTIVE:'Inactive', UNREGISTERED:'Unregistered', DEPRECATED:'Deprecated', PENDING:'Pending'};
function statusText(r) { const s = String(r.status || '').toUpperCase().replace(/ /g, '_'); return LABELS[s] || r.status || 'Unknown'; }
function tone(r) {
  const s = String(r.status || '').toUpperCase(), d = String(r.deployStatus || '');
  if (/FAIL/.test(s + d)) return 'bad';
  if (/^(RUNNING|STARTED|ACTIVE)$/.test(s)) return 'ok';
  return /ING$|PARTIAL/.test(s) && s !== 'NOT_RUNNING' ? 'warn' : '';
}
function filtered() {
  const q = $('q').value.trim().toLowerCase(), p = $('fPlatform').value, e = $('fEnv').value, s = $('fStatus').value;
  const [k, dir] = sort, val = r => k === 'status' ? statusText(r) : r[k];
  return data.rows.filter(r => (!p || r.platform === p) && (!e || r.envId === e) && (!s || statusText(r) === s) &&
    (!q || [r.name, r.id, r.label, r.version, r.url, r.runtime, r.target, r.org, r.env].join(' ').toLowerCase().includes(q)))
    .sort((a, b) => { const x = val(a), y = val(b); if (!x || !y) return x ? -1 : y ? 1 : 0; return dir * String(x).localeCompare(String(y), 'en', {numeric: true}); });
}
function render() {
  const rows = filtered(), many = data.orgs.length > 1;
  const apps = data.rows.filter(r => r.kind === 'app').length, apis = data.rows.length - apps;
  const failed = data.rows.filter(r => tone(r) === 'bad').length, stats = [[apps, apps === 1 ? 'Application' : 'Applications'], [apis, apis === 1 ? 'API instance' : 'API instances'], [data.rows.filter(r => tone(r) === 'ok').length, 'Running or active'], [failed, 'Failed', failed ? 'bad' : '']];
  $('stats').hidden = false;
  $('stats').innerHTML = stats.map(([n, label, cls = '']) => `<div class="${cls}"><dt>${label}</dt><dd>${n}</dd></div>`).join('');
  $('meta').textContent = (rows.length !== data.rows.length ? `Showing ${rows.length} of ${data.rows.length} · ` : '') + `Updated ${date(data.scannedAt)}`;
  $('head').innerHTML = COLS.map(([k, t]) => `<th aria-sort="${sort[0] === k ? (sort[1] > 0 ? 'ascending' : 'descending') : 'none'}"><button data-sort="${k}">${t}${sort[0] === k ? (sort[1] > 0 ? ' ↑' : ' ↓') : ''}</button></th>`).join('');
  const cell = (label, html, cls = '') => `<td data-label="${label}" class="${cls}${html ? '' : ' none'}">${html}</td>`;
  $('body').innerHTML = rows.map(r => `<tr data-uid="${esc(r.uid)}">
    <td><button class="name">${esc(r.name)}</button><div class="sub">${esc(r.kind === 'api' ? ['Instance ' + r.id, r.label].filter(Boolean).join(' · ') : r.target)}</div></td>
    ${cell('Type', esc(r.platform), 'nowrap')}${cell('Environment', esc(r.env) + (many ? `<div class="sub">${esc(r.org)}</div>` : ''))}
    ${cell('Status', `<span class="status ${tone(r)}">${esc(statusText(r))}</span>`)}${cell('Version', esc(r.version))}${cell('Runtime', esc(r.runtime))}${cell('Capacity', esc(r.size), 'nowrap')}${cell('Updated', date(r.updated || r.created), 'nowrap')}</tr>`).join('');
  $('empty').hidden = rows.length > 0;
  $('empty').innerHTML = data.rows.length ? 'No applications or APIs match your filters.<button data-clear>Clear filters</button>' : data.warnings.length ? 'Nothing to show. Check the warning above for details.' : 'There are no applications or APIs in these environments yet.';
}
$('head').onclick = e => { const k = e.target.dataset.sort; if (k) { sort = [k, sort[0] === k ? -sort[1] : 1]; render(); } };
$('empty').onclick = e => { if ('clear' in e.target.dataset) { for (const id of ['q', 'fPlatform', 'fEnv', 'fStatus']) $(id).value = ''; render(); $('q').focus(); } };
$('body').onclick = e => { const tr = e.target.closest('tr'); if (tr) open(tr.dataset.uid); };
for (const id of ['q', 'fPlatform', 'fEnv', 'fStatus']) $(id).oninput = () => data && render();

// ---------- Details ----------
const TITLES = {summary:'Overview', list:'Basic details', configuration:'Full configuration', schedulers:'Schedulers', policies:'Policies', contracts:'Contracts', tiers:'SLA tiers', upstreams:'Upstreams', alerts:'Alerts'};
function mask(v, key = '') {
  if (Array.isArray(v)) return v.map(x => mask(x, key));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, mask(x, k)]));
  return SECRET.test(key) && typeof v === 'string' && v ? '••••••' : v;
}
function tree(v, key = '') {
  if (v === null || v === undefined || v === '') return '<span class="sub">Empty</span>';
  if (Array.isArray(v)) return v.length ? v.map(x => `<div class="item">${tree(x, key)}</div>`).join('') : 'None';
  if (typeof v === 'object') { const e = Object.entries(v); return e.length ? '<dl>' + e.map(([k, x]) => {
    const nested = x && typeof x === 'object' && !Array.isArray(x) && Object.keys(x).length;
    return `<dt>${esc(k)}</dt><dd>${nested ? '' : tree(x, k)}</dd>${nested ? tree(x, k) : ''}`; }).join('') + '</dl>' : 'Empty'; }
  if (typeof v === 'boolean') return v ? 'Yes' : 'No';
  if (/(date|time|timestamp)$/i.test(key) && /^(\d{13}|\d{4}-\d\d-\d\dT.*)$/.test(v)) return date(/^\d+$/.test(v) ? Number(v) : v);
  return esc(v);
}
function count(v) { const l = Array.isArray(v) ? v : v?.items || v?.data || v?.contracts || v?.tiers || v?.policies || v?.upstreams; return Array.isArray(l) ? l.length : null; }
async function open(uid) {
  const mine = current = {row: data.rows.find(r => r.uid === uid), json: false, loading: true, error: ''}; reveal = false;
  drawDetail(); if (!$('dlg').open) $('dlg').showModal(); $('dlg').scrollTop = 0;
  try { await complete(mine.row); } catch (e) { mine.error = e.message; }
  mine.loading = false;
  mine.row = data.rows.find(r => r.uid === uid) || mine.row;
  if (current === mine) drawDetail();
}
function drawDetail() {
  const {row: r, json} = current, d = reveal ? r.detail : {...r.detail, sections: mask(r.detail.sections)};
  const summary = {ID: r.id, Label: r.label, Organization: r.org, Environment: r.env, Version: r.version, Runtime: r.runtime, Java: r.java, Target: r.target, Capacity: r.size, URL: r.url, Created: date(r.created), Updated: date(r.updated)};
  const sec = (k, body, extra = '', isOpen = false) => `<details ${isOpen ? 'open' : ''}><summary>${TITLES[k] || esc(k)} <span>${esc(extra)}</span></summary>${body}</details>`;
  const links = r.links?.length ? `<dt>${r.kind === 'app' ? 'Linked API' : 'Linked application'}</dt><dd>${r.links.map(l => `<button data-open="${esc(l.uid)}">${esc(l.name)}</button>`).join(' ')}</dd>` : '';
  let body;
  if (json) body = `<pre class="mono">${esc(JSON.stringify(d.sections, null, 2))}</pre>`;
  else body = sec('summary', '<dl>' + Object.entries(summary).filter(([, v]) => v).map(([k, v]) => `<dt>${k}</dt><dd>${esc(v)}</dd>`).join('') + links + '</dl>', '', true)
    + (current.loading ? '<p>Loading more details…</p>' : '') + (current.error ? `<p class="error">${esc(current.error)}</p>` : '')
    + Object.keys(TITLES).filter(k => k in d.sections || k in d.errors).map(k => k in d.errors ? sec(k, `<p>${esc(d.errors[k])}</p>`, d.errors[k]) : sec(k, tree(d.sections[k]), count(d.sections[k]) ?? '', k === 'configuration' || k === 'list')).join('');
  $('dlg').innerHTML = `<div class="dhead"><div><h2 id="dname">${esc(r.name)}</h2><span class="status ${tone(r)}">${esc(statusText(r))}</span><span class="sub">${esc(r.platform)}</span></div><button data-act="close">Close</button></div>
    <div class="dbody"><div class="tools"><div class="switch" role="group" aria-label="View as"><button data-act="fields" aria-pressed="${!json}">Fields</button><button data-act="json" aria-pressed="${json}">JSON</button></div><label><input type="checkbox" data-act="reveal" ${reveal ? 'checked' : ''}> Show sensitive values</label></div>${body}</div>`;
}
$('dlg').onclick = e => {
  if (e.target === $('dlg')) return $('dlg').close();
  const uid = e.target.dataset.open, act = e.target.dataset.act;
  if (uid) return open(uid);
  if (act === 'close') $('dlg').close();
  if (act === 'json' || act === 'fields') { current.json = act === 'json'; drawDetail(); $('dlg').querySelector(`[data-act=${act}]`).focus(); }
  if (act === 'reveal') { reveal = e.target.checked; drawDetail(); }
};
$('dlg').onclose = () => { current = null; };

// ---------- Export (what is visible; sensitive values always hidden) ----------
function download(name, type, text) {
  const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([text], {type})); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
$('csv').onclick = () => {
  const cols = [['Name','name'],['ID','id'],['Label','label'],['Type','platform'],['Organization','org'],['Environment','env'],['Status','status'],['Version','version'],['Runtime','runtime'],['Java','java'],['Target','target'],['Capacity','size'],['URL','url'],['Created','created'],['Updated','updated']];
  // An apostrophe stops Excel from running an external value as a formula.
  const cell = v => { v = String(v ?? ''); if (/^[=+\-@\t\r]/.test(v)) v = "'" + v; return `"${v.replace(/"/g, '""')}"`; };
  download('anypoint-inventory.csv', 'text/csv', '\ufeff' + [cols.map(c => cell(c[0])), ...filtered().map(r => cols.map(([, k]) => cell(k === 'status' ? statusText(r) : r[k])))].map(l => l.join(';')).join('\r\n'));
};
$('exportJson').onclick = async () => {
  const b = $('exportJson'), rows = filtered(), uids = new Set(rows.map(r => r.uid));
  busy(true);
  try {
    for (let i = 0; i < rows.length; i += 4) { b.textContent = `Exporting ${i}/${rows.length}`; await Promise.all(rows.slice(i, i + 4).map(complete)); }
    download('anypoint-inventory.json', 'application/json', JSON.stringify(data.rows.filter(r => uids.has(r.uid)).map(r => mask(r)), null, 2));
  } catch (e) { $('meta').textContent = 'Couldn’t export the list: ' + e.message; }
  b.textContent = 'Export JSON'; busy(false);
};

send(API).then(r => { if (r.body?.connected) { show('app'); load(); } else show('login', r.status === 200 ? '' : r.body?.error || 'The app’s server didn’t respond. Please try again.'); });
