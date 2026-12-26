const $ = id => document.getElementById(id);
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const date = v => v ? new Date(v).toLocaleString('en-GB', {dateStyle:'medium', timeStyle:'short'}) : '';
let data = null, view = 'apps', sort = {apps: ['name', 1], apis: ['name', 1], contracts: ['client', 1], policies: ['policy', 1]}, partLoading = false, scanning = null, current = null, records = [], reveal = false;
// Contracts and policies are loaded from every API when a tab that needs them is opened. The APIs tab only counts the policies.
const PART = {apis: 'policies', contracts: 'contracts', policies: 'policies'};
const perApi = () => PART[view] === view;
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

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
// In CloudHub 2.0, static IPs belong to the private space that an application is deployed to.
// A business group can use a space owned by the root organization. A 404 means the target is not a private space.
async function readSpace(org, root, env, id) {
  let r = await get(`/runtimefabric/api/organizations/${org}/privatespaces/${id}`);
  if (r.status !== 200 && org !== root) { const other = await get(`/runtimefabric/api/organizations/${root}/privatespaces/${id}`); if (other.status === 200 || r.status === 404) r = other; }
  if (r.status !== 404) record('space', env, id, 'list', r);
}

async function scan() {
  records = [];
  const me = await get('/accounts/api/me');
  if (me.status === 401) throw new SessionEnded(me.body?.error && !/error 401/.test(me.body.error) ? me.body.error : 'Your session has expired. Please connect again.');
  if (me.status === 0) throw new Error(me.body.error);
  const c = me.body?.client, u = me.body?.user;
  const root = c?.org_id || c?.orgId || u?.organization?.id || u?.organizationId;
  if (!root) throw new SessionEnded('We couldn’t determine your organization. Check that your Connected App has the View Organization scope.');
  // Every organization the account belongs to, with all of their business groups, even those with nothing in them.
  const member = (u?.memberOfOrganizations || []).filter(o => UUID.test(o?.id)).map(({id, name}) => ({id, name}));
  record('member', '', '', 'list', {status: 200, body: member});
  const orgs = [];
  for (let next = [root, ...member.map(o => o.id)]; next.length;) {
    const batch = [...new Set(next)].filter(o => !orgs.includes(o));
    orgs.push(...batch);
    next = (await Promise.all(batch.map(async o => record('org', '', o, 'org', await get(`/accounts/api/organizations/${o}`))))).flatMap(x => x.body?.subOrganizationIds || []);
  }
  await Promise.all(orgs.map(async org => {
    const envs = await pages(`/accounts/api/organizations/${org}/environments`, 'data', 'env', '', org);
    await Promise.all(envs.filter(e => e.type !== 'design').map(async e => {
      const s = `/organizations/${org}/environments/${e.id}`, h = {org, env: e.id};
      await Promise.all([
        pages(`/amc/application-manager/api/v2${s}/deployments`, 'items', 'amc', e.id).then(list => Promise.all([...list.map(async d =>
          record('amc', e.id, d.id, 'configuration', await get(PATHS.amc(s, d.id).configuration))),
          ...[...new Set(list.map(d => d.target?.targetId).filter(t => UUID.test(t)))].map(t => readSpace(org, root, e.id, t))])),
        get('/cloudhub/api/v2/applications', h).then(r => record('ch1', e.id, '', 'list', r)),
        get('/hybrid/api/v1/applications', h).then(r => record('hyb', e.id, '', 'list', r)),
        pages(`/apimanager/api/v1${s}/apis`, 'assets', 'api', e.id),
      ]);
    }));
  }));
  return build({scannedAt: new Date().toISOString(), records});
}

const pathsOf = row => PATHS[row.uid.split(':')[0]](`/organizations/${row.orgId}/environments/${row.envId}`, encodeURIComponent(row.id));
// Requests one part of an item's details and returns the HTTP status. Contracts are read page by page.
async function fetchPart(row, part) {
  const path = pathsOf(row)[part], ids = {org: row.orgId, env: row.envId}, all = new Map();
  let r = await get(path, {...ids, ...(/contracts|tiers/.test(part) ? {limit: 100} : {})});
  if (part === 'contracts' && r.status === 200 && r.body?.contracts) {
    const {body} = r;
    for (let page = body.contracts, seen = 0; page?.length;) {
      const before = all.size; page.forEach(c => all.set(c.id, c)); seen += page.length;
      if (all.size === before || seen >= (body.total ?? Infinity)) break;
      r = await get(path, {...ids, limit: 100, offset: seen}); page = r.status === 200 ? r.body?.contracts : null;
    }
    if (r.status === 200) r = {status: 200, body: {...body, contracts: [...all.values()]}};
  }
  if (r.status !== 401) record(row.uid.split(':')[0], row.envId, row.id, part, r);
  return r.status;
}
// Each item's details are only requested when they are needed.
async function complete(row) {
  if (scanning) { await scanning.catch(() => {}); if (!data) return; row = data.rows.find(r => r.uid === row.uid) || row; }
  const had = row.detail;
  const todo = Object.keys(pathsOf(row)).filter(k => !(k in had.sections || k in had.errors));
  const ended = (await Promise.all(todo.map(part => fetchPart(row, part)))).includes(401);
  if (todo.length) data = build({scannedAt: data.scannedAt, records});
  if (ended) throw new SessionEnded('Your session has expired. Disconnect, then connect again to see the remaining details.');
}

// ---------- Session ----------
function show(which, error = '') {
  $('login').hidden = which !== 'login'; $('app').hidden = which !== 'app';
  $('loginError').hidden = !error; $('loginError').textContent = error;
}
$('form').onsubmit = async e => {
  e.preventDefault();
  const f = e.target, btn = f.querySelector('button');
  btn.disabled = true; btn.textContent = 'Connecting…';
  const r = await send(API, {method: 'POST', body: JSON.stringify({region: f.region.value, clientId: f.clientId.value, clientSecret: f.clientSecret.value})});
  btn.disabled = false; btn.textContent = 'Connect';
  if (r.status !== 200) return show('login', r.body?.error || 'We couldn’t connect. Please try again.');
  f.clientSecret.value = '';
  data = null; show('app'); load();
};
$('logout').onclick = async () => { await send(API, {method: 'DELETE'}); location.reload(); };
$('refresh').onclick = () => load();

function busy(on) { for (const id of ['refresh', 'csv', 'exportJson']) $(id).disabled = on; $('app').classList.toggle('busy', on); }
async function load() {
  busy(true); $('meta').textContent = 'Loading data from Anypoint…';
  if (!data) { $('empty').hidden = false; $('empty').textContent = 'Checking your organizations and environments. Large accounts can take a little longer.'; }
  try { scanning = scan(); data = await scanning; options(); warnings(); render(); }
  catch (e) {
    if (e instanceof SessionEnded || !data) { data = null; show('login', e.message); }
    else $('meta').textContent = 'Couldn’t refresh the list: ' + e.message;
  }
  scanning = null; busy(false);
  await loadPart();
}

// ---------- From REST responses to a single list ----------
const iso = v => { if (v === null || v === undefined || v === '') return null; const d = new Date(/^\d+$/.test(v) ? Number(v) : v); return isNaN(d) ? null : d.toISOString(); };
const plural = (n, s) => n ? `${n} ${s}${n > 1 ? 's' : ''}` : '';
// Anypoint reports NOT_RUNNING both for an application that was stopped and for one that can't start.
function appStatus(d) {
  const a = d.application || {};
  if (a.status !== 'NOT_RUNNING' || a.desiredState !== 'STARTED') return a.status || d.status;
  return (d.replicas || []).some(x => /CrashLoopBackOff|DEPLOY_FAILURE/.test(x.reason)) ? 'FAILED' : 'STARTING';
}
const MAKE = {
  amc(d) {
    const a = d.application || {}, dep = d.target?.deploymentSettings || {}, inb = dep.http?.inbound || {}, t = d.target?.targetId || '';
    return {id: d.id, name: d.name, platform: 'CloudHub 2.0', status: appStatus(d), deployStatus: d.status, version: a.ref?.version,
      runtime: dep.runtime?.version || dep.runtimeVersion, java: dep.runtime?.java, target: /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(t) ? 'Private space ' + t.slice(0, 8) : t,
      size: [plural(d.target?.replicas, 'replica'), a.vCores && `${a.vCores} vCore${a.vCores === 1 ? '' : 's'}`].filter(Boolean).join(' × '), url: inb.publicUrl || inb.internalUrl, created: iso(d.creationDate), updated: iso(d.lastModifiedDate)};
  },
  ch1: d => ({id: d.domain, name: d.domain, platform: 'CloudHub 1.0', status: d.status, version: d.fileName || d.filename, runtime: d.muleVersion?.version || d.muleVersion, target: d.region,
    size: [plural(d.workers?.amount, 'worker'), d.workers?.type?.name].filter(Boolean).join(' × '), url: d.fullDomain && 'https://' + d.fullDomain, updated: iso(d.lastUpdateTime)}),
  hyb: d => ({id: d.id, name: d.name || d.artifact?.name, platform: 'Hybrid / on-premises', status: d.lastReportedStatus || d.desiredStatus, version: d.artifact?.fileName, runtime: d.target?.muleVersion,
    target: d.target?.name, size: d.target?.type, created: iso(d.timeCreated), updated: iso(d.timeUpdated)}),
  api: d => ({id: d.id, name: d.asset.exchangeAssetName || d.asset.name || d.assetId, label: d.instanceLabel, platform: 'API Manager', status: d.status, version: [d.productVersion, d.assetVersion].filter(Boolean).join(' · '),
    runtime: {mule4: 'Mule 4', mule3: 'Mule 3', flexGateway: 'Flex Gateway', serviceMesh: 'Service Mesh'}[d.technology] || d.technology, target: d.endpoint?.type || d.deployment?.type,
    contracts: d.activeContractsCount, url: d.endpointUri || d.endpoint?.proxyUri || d.endpoint?.uri, created: iso(d.audit?.created?.date), updated: iso(d.audit?.updated?.date)}),
};
const ITEMS = {amc: b => b.items, ch1: b => Array.isArray(b) ? b : b.data, hyb: b => b.data, api: b => b.assets?.flatMap(({apis, ...asset}) => (apis || []).map(x => ({...x, asset})))};
const WHAT = {org: ['organization details', 'View Organization'], env: ['environments', 'View Environment'], amc: ['CloudHub 2.0 applications', 'Read Applications'], ch1: ['CloudHub 1.0 applications', 'Read Applications'], hyb: ['hybrid applications', 'Read Applications'], api: ['API Manager instances', 'View APIs Configuration'], space: ['the static IPs of private spaces', 'CloudHub Network Viewer']};
function staticIps(src, raw, space) {
  const some = l => (l || []).filter(Boolean).join(', ');
  if (src === 'ch1' && raw.staticIPsEnabled !== false) return {outboundIps: some(raw.ipAddresses?.map(x => x.address || x))};
  if (!space) return {};
  const n = space.network || {};
  return {...(space.name ? {target: 'Private space ' + space.name} : {}), outboundIps: some(n.outboundStaticIps), inboundIps: some(n.inboundStaticIps), internalIps: some(n.inboundInternalStaticIps)};
}
function build({scannedAt, records}) {
  const orgs = new Map(), envs = new Map(), parts = new Map(), rows = new Map(), warn = new Map(), spaces = new Map();
  const names = new Map(records.filter(r => r.src === 'member').flatMap(r => r.body).map(o => [o.id, o.name]));
  for (const r of records) {
    if (r.src === 'space' && r.body) spaces.set(`${r.env}:${r.id}`, r.body);
    if (r.src === 'org') orgs.set(r.id, r.body?.name || names.get(r.id) || r.id);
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
      rows.set(uid, {uid, kind: r.src === 'api' ? 'api' : 'app', ...MAKE[r.src](raw), ...staticIps(r.src, raw, spaces.get(`${r.env}:${raw.target?.targetId}`)), ...(r.src === 'api' && sections.policies ? {policies: itemsOf(sections.policies)?.length ?? 0} : {}), orgId: env.orgId, org: env.org, envId: env.id, env: env.name, detail: {sections, errors}});
    }
  }
  // A Mule app is linked to its API by the api.id property (autodiscovery).
  const all = [...rows.values()];
  for (const app of all.filter(r => r.kind === 'app')) {
    const ids = new Set(), walk = o => { for (const [k, v] of Object.entries(o || {})) if (v && typeof v === 'object') walk(v); else if (/api[._-]?(instance[._-]?)?id$/i.test(k)) ids.add(String(v)); };
    const c = app.detail.sections.configuration; walk(c?.properties); walk(c?.application?.configuration);
    for (const id of ids) { const api = rows.get(`api:${app.envId}:${id}`); if (api) { (app.links ||= []).push({uid: api.uid, name: api.name}); (api.links ||= []).push({uid: app.uid, name: app.name}); } }
  }
  return {scannedAt, orgs: [...orgs].map(([id, name]) => ({id, name})), envs: [...envs.values()], rows: all, warnings: [...warn.values()]};
}
// Every filter gives the [value, label] pairs that a row belongs to. A filter with no values is not shown.
const one = (v, label = v) => v ? [[String(v), String(label)]] : [];
const BY = {
  org: ['org', 'All organizations', 'organization', r => one(r.orgId, r.org)],
  env: ['env', 'All environments', 'environment', r => one(r.envId, data.orgs.length > 1 ? `${r.org} / ${r.env}` : r.env)],
  status: ['status', 'Any status', 'status', r => r.status || !perApi() ? one(statusText(r)) : []],
  api: ['api', 'All APIs', 'API', r => one(r.uid, `${r.api} (${[r.version, r.instance].filter(Boolean).join(', ')})`)],
};
const FILTERS = {
  apps: [['platform', 'All types', 'type', r => one(r.platform)], ['runtime', 'All runtimes', 'runtime', r => one(r.runtime)], BY.org, BY.env, BY.status],
  apis: [['runtime', 'All runtimes', 'runtime', r => one(r.runtime)], BY.org, BY.env, BY.status],
  contracts: [['client', 'All applications', 'application', r => one(r.client)], BY.api, BY.org, BY.env, ['tier', 'All SLA tiers', 'SLA tier', r => one(r.tier)], BY.status],
  policies: [['policy', 'All policy types', 'policy type', r => one(r.policy)], BY.api, ['app', 'All applications', 'linked application', r => r.apps.map(l => [l.uid, l.name])], BY.org, BY.env, BY.status],
};
let picks = {}; // Remembered so that a refresh, which empties the lists for a moment, keeps the chosen filters.
const chosen = skip => FILTERS[view].filter(([k]) => k !== skip).map(([k, , , of]) => [$('f-' + k)?.value, of]).filter(([v]) => v);
function options() {
  const rows = VIEWS[view].rows();
  $('selects').innerHTML = FILTERS[view].map(([k, all, label, of]) => {
    const keep = picks['f-' + k], u = [...new Map(k === 'org' ? data.orgs.map(o => [o.id, o.name]) : rows.flatMap(of))].sort((a, b) => a[1].localeCompare(b[1], 'en', {numeric: true}));
    if (!u.length) return '';
    return `<select id="f-${k}" aria-label="Filter by ${label}"><option value="">${all}</option>` + u.map(([v, t]) => `<option value="${esc(v)}" ${v === keep ? 'selected' : ''}>${esc(t)}</option>`).join('') + '</select>';
  }).join('');
}
function warnings() {
  const w = data.warnings;
  $('warnings').hidden = !w.length;
  $('warnings').innerHTML = `<summary>This list may be incomplete: ${w.length === 1 ? '1 request' : w.length + ' requests'} failed</summary><ul>` + w.map(x =>
    `<li>Couldn’t load ${esc(x.what)} for ${esc(x.where.join(', '))}. ${x.scope ? `The Connected App may be missing the <b>${esc(x.scope)}</b> scope, or your organization may not use this service.` : esc(x.message)}</li>`).join('') + '</ul>';
}
const LABELS = {RUNNING:'Running', STARTED:'Running', NOT_RUNNING:'Stopped', STOPPED:'Stopped', UNDEPLOYED:'Undeployed', DEPLOY_FAILED:'Deployment failed', DEPLOYMENT_FAILED:'Deployment failed', FAILED:'Failed', DEPLOYING:'Deploying', APPLYING:'Deploying', STARTING:'Starting', PARTIALLY_STARTED:'Partially started', SCALING:'Scaling', ACTIVE:'Active', INACTIVE:'Inactive', UNREGISTERED:'Unregistered', DEPRECATED:'Deprecated', PENDING:'Pending', ENABLED:'Enabled', DISABLED:'Disabled', APPROVED:'Approved', REJECTED:'Rejected', REVOKED:'Revoked'};
function statusText(r) { const s = String(r.status || '').toUpperCase().replace(/ /g, '_'); return LABELS[s] || r.status || 'Unknown'; }
function tone(r) {
  const s = String(r.status || '').toUpperCase(), d = String(r.deployStatus || '');
  if (/FAIL|REJECTED/.test(s + d)) return 'bad';
  if (/^(RUNNING|STARTED|ACTIVE|APPROVED|ENABLED)$/.test(s)) return 'ok';
  return /ING$|PARTIAL/.test(s) && s !== 'NOT_RUNNING' ? 'warn' : '';
}
// One row per contract, across every API whose contracts have been loaded.
const contractOf = c => ({client: c.application?.name || c.applicationName || (c.applicationId ? 'Application ' + c.applicationId : 'Unknown application'), status: c.status, tier: c.tier?.name || c.requestedTier?.name,
  requested: iso(c.audit?.created?.date), approved: iso(c.approvedDate), contractId: c.id});
const contracts = () => data.rows.flatMap(r => (r.detail.sections.contracts?.contracts || []).map(c =>
  ({...contractOf(c), uid: r.uid, api: r.name, version: r.version, instance: r.id, orgId: r.orgId, org: r.org, envId: r.envId, env: r.env, contract: c})));
// One row per policy applied to an API.
const policyOf = p => ({policy: p.template?.assetId || p.assetId || p.policyTemplateId || 'Unknown policy', policyVersion: p.template?.assetVersion || p.assetVersion, order: p.order, policyId: p.policyId ?? p.id,
  status: typeof p.disabled === 'boolean' ? (p.disabled ? 'DISABLED' : 'ENABLED') : '', applied: iso(p.audit?.created?.date),
  scope: Array.isArray(p.pointcutData) && p.pointcutData.length ? p.pointcutData.map(x => [x.methodRegex?.replace(/\|/g, ', '), x.uriTemplateRegex].filter(Boolean).join(' ')).join('; ') : 'All methods and resources'});
const policies = () => data.rows.filter(r => r.kind === 'api').flatMap(r => (itemsOf(r.detail.sections.policies) || []).map(p =>
  ({...policyOf(p), uid: r.uid, api: r.name, version: r.version, instance: r.id, orgId: r.orgId, org: r.org, envId: r.envId, env: r.env, apps: r.links || [], details: p})));
const apiCols = [['api', 'API'], ['instance', 'Instance ID'], ['version', 'API version', r => esc(r.version), 'nowrap']];
const badge = r => `<span class="status ${tone(r)}">${esc(statusText(r))}</span>`;
const IPS = [['outboundIps', 'Outbound'], ['inboundIps', 'Inbound'], ['internalIps', 'Internal inbound']];
const ipLines = r => IPS.filter(([k]) => r[k]).map(([k, label]) => `<div class="ip"><span class="sub">${label}</span> ${esc(r[k])}</div>`).join('');
const VIEWS = {
  apps: {rows: () => data.rows.filter(r => r.kind === 'app'), search: ['name', 'id', 'version', 'url', 'runtime', 'target', 'org', 'env', 'outboundIps', 'inboundIps', 'internalIps'], placeholder: 'Search by name, ID, version, URL or IP', none: 'No applications match your filters.',
    cols: [['name', 'Name', r => `<button class="name">${esc(r.name)}</button><div class="sub">${esc(r.target)}</div>`],
      ['platform', 'Type', r => esc(r.platform), 'nowrap'], ['org', 'Organization'], ['env', 'Environment'], ['status', 'Status', badge], ['version', 'Version'], ['runtime', 'Runtime'], ['size', 'Capacity', r => esc(r.size)], ['ips', 'Static IPs', r => ipLines(r)], ['updated', 'Updated', r => date(r.updated || r.created), 'nowrap']],
    csv: [['Name','name'],['ID','id'],['Type','platform'],['Organization','org'],['Environment','env'],['Status','status'],['Version','version'],['Runtime','runtime'],['Java','java'],['Target','target'],['Capacity','size'],['Outbound static IPs','outboundIps'],['Inbound static IPs','inboundIps'],['Internal inbound static IPs','internalIps'],['URL','url'],['Created','created'],['Updated','updated']]},
  apis: {rows: () => data.rows.filter(r => r.kind === 'api'), search: ['name', 'id', 'label', 'version', 'url', 'runtime', 'org', 'env'], placeholder: 'Search by name, instance ID, version or URL', none: 'No APIs match your filters.',
    cols: [['name', 'Name', r => `<button class="name">${esc(r.name)}</button><div class="sub">${esc(r.label)}</div>`], ['id', 'Instance ID'], ['version', 'API version', r => esc(r.version), 'nowrap'],
      ['org', 'Organization'], ['env', 'Environment'], ['status', 'Status', badge], ['runtime', 'Runtime'], ['contracts', 'Active contracts'], ['policies', 'Policies', r => esc(r.policies ?? (r.detail.errors.policies ? '–' : '…'))], ['updated', 'Updated', r => date(r.updated || r.created), 'nowrap']],
    csv: [['Name','name'],['API instance ID','id'],['Label','label'],['API version','version'],['Organization','org'],['Environment','env'],['Status','status'],['Runtime','runtime'],['Active contracts','contracts'],['Policies','policies'],['URL','url'],['Created','created'],['Updated','updated']]},
  contracts: {rows: contracts, search: ['client', 'api', 'version', 'instance', 'tier', 'contractId', 'org', 'env'], placeholder: 'Search by application, API, SLA tier or ID', none: 'No contracts match your filters.',
    cols: [['client', 'Application', r => `<button class="name">${esc(r.client)}</button><div class="sub">Contract ${esc(r.contractId)}</div>`], ...apiCols,
      ['org', 'Organization'], ['env', 'Environment'], ['status', 'Status', badge], ['tier', 'SLA tier'], ['requested', 'Requested', r => date(r.requested), 'nowrap'], ['approved', 'Approved', r => date(r.approved), 'nowrap']],
    csv: [['Application','client'],['Contract ID','contractId'],['Status','status'],['API','api'],['API version','version'],['API instance ID','instance'],['Organization','org'],['Environment','env'],['SLA tier','tier'],['Requested','requested'],['Approved','approved']]},
  policies: {rows: policies, search: ['policy', 'policyVersion', 'policyId', 'api', 'version', 'instance', 'scope', 'org', 'env'], placeholder: 'Search by policy, API, resource or ID', none: 'No policies match your filters.',
    cols: [['policy', 'Policy', r => `<button class="name">${esc(r.policy)}</button><div class="sub">${esc(r.policyVersion && 'Version ' + r.policyVersion)}</div>`], ...apiCols,
      ['org', 'Organization'], ['env', 'Environment'], ['status', 'Status', r => r.status && badge(r)], ['order', 'Order'], ['scope', 'Applies to'], ['applied', 'Applied on', r => date(r.applied), 'nowrap']],
    csv: [['Policy','policy'],['Policy version','policyVersion'],['Policy ID','policyId'],['Status','status'],['Order','order'],['Applies to','scope'],['API','api'],['API version','version'],['API instance ID','instance'],['Organization','org'],['Environment','env'],['Applied on','applied']]},
};
// The figures above the table describe the rows that are visible in the open tab.
const n = (count, color, singular, plural = singular + 's') => [count, count === 1 ? singular : plural, color];
const same = (count, color, label) => n(count, color, label, label), alarm = (count, label) => same(count, count ? 'pink' : '', label);
const having = (rows, ...statuses) => rows.filter(r => statuses.includes(String(r.status || '').toUpperCase())).length;
const distinct = (rows, key) => new Set(rows.map(r => r[key])).size;
const SUMMARY = {
  apps: rows => [n(rows.length, 'violet', 'Application'), same(rows.filter(r => tone(r) === 'ok').length, 'mint', 'Running'), same(having(rows, 'NOT_RUNNING', 'STOPPED', 'UNDEPLOYED'), '', 'Stopped or undeployed'), alarm(rows.filter(r => tone(r) === 'bad').length, 'Failed')],
  apis: rows => [n(rows.length, 'violet', 'API instance'), same(having(rows, 'ACTIVE'), 'mint', 'Active'), same(having(rows, 'UNREGISTERED'), 'yellow', 'Unregistered'), n(rows.filter(r => r.contracts > 0).length, 'blue', 'API with contracts', 'APIs with contracts'), n(rows.every(r => r.policies == null) && rows.length ? '–' : rows.filter(r => r.policies > 0).length, 'blue', 'API with policies', 'APIs with policies')],
  contracts: rows => [n(rows.length, 'violet', 'Contract'), same(having(rows, 'APPROVED'), 'mint', 'Approved'), same(having(rows, 'PENDING'), 'yellow', 'Pending'), alarm(having(rows, 'REVOKED', 'REJECTED'), 'Revoked or rejected'), n(distinct(rows, 'client'), 'blue', 'Client application'), n(distinct(rows, 'uid'), 'blue', 'API with contracts', 'APIs with contracts')],
  policies: rows => [n(rows.length, 'violet', 'Applied policy', 'Applied policies'), n(distinct(rows, 'policy'), 'yellow', 'Policy type'), n(distinct(rows, 'uid'), 'blue', 'API with policies', 'APIs with policies'), ...(rows.some(r => r.status) ? [same(having(rows, 'DISABLED'), '', 'Disabled')] : [])],
};
function filtered(skip) {
  const q = $('q').value.trim().toLowerCase(), picked = chosen(skip);
  const [k, dir] = sort[view], val = r => k === 'status' ? statusText(r) : k === 'ips' ? r.outboundIps || r.inboundIps || r.internalIps : r[k], {rows, search} = VIEWS[view], none = v => v === undefined || v === null || v === '';
  return rows().filter(r => picked.every(([v, of]) => of(r).some(([x]) => x === v)) && (!q || search.map(f => r[f]).join(' ').toLowerCase().includes(q)))
    .sort((a, b) => { const x = val(a), y = val(b); if (none(x) || none(y)) return none(x) - none(y); return dir * String(x).localeCompare(String(y), 'en', {numeric: true}); });
}
// Every organization, with how many of the open tab's rows it has. Selecting one filters the table.
function organizations() {
  const counts = new Map(), {orgs} = data, picked = $('f-org')?.value;
  for (const r of filtered('org')) counts.set(r.orgId, (counts.get(r.orgId) || 0) + 1);
  $('orgs').hidden = false;
  $('orgs').innerHTML = `<h2><b>${orgs.length}</b> ${orgs.length === 1 ? 'Organization' : 'Organizations'}</h2><div>` + [...orgs].sort((a, b) => a.name.localeCompare(b.name, 'en', {numeric: true})).map(o =>
    `<button data-org="${esc(o.id)}" aria-pressed="${o.id === picked}">${esc(o.name)} <span>${partLoading && perApi() ? '–' : counts.get(o.id) || 0}</span></button>`).join('') + '</div>';
}
function render() {
  const {rows: all, none, placeholder} = VIEWS[view], rows = filtered(), everything = all(), total = everything.length, [key, dir] = sort[view];
  // Static IPs and some policy columns only appear when there is something in them.
  const cols = VIEWS[view].cols.filter(([k]) => k === 'ips' ? everything.some(ipLines) : view !== 'policies' || !total || everything.some(r => r[k] || r[k] === 0));
  const stats = SUMMARY[view](rows);
  $('stats').hidden = false;
  $('stats').innerHTML = stats.map(([n, label, cls = '']) => `<div class="${cls}"><dt>${label}</dt><dd>${partLoading && perApi() ? '–' : n}</dd></div>`).join('');
  organizations();
  $('meta').textContent = (rows.length !== total ? `Showing ${rows.length} of ${total} · ` : '') + `Updated ${date(data.scannedAt)}`;
  $('q').placeholder = placeholder;
  $('clear').hidden = !$('q').value && !chosen().length;
  $('head').innerHTML = cols.map(([k, t]) => `<th aria-sort="${key === k ? (dir > 0 ? 'ascending' : 'descending') : 'none'}"><button data-sort="${k}">${t}${key === k ? (dir > 0 ? ' ↑' : ' ↓') : ''}</button></th>`).join('');
  $('body').innerHTML = rows.map(r => `<tr data-uid="${esc(r.uid)}">` + cols.map(([k, label, show, cls = '']) => {
    const html = show ? show(r) : esc(r[k]);
    return `<td data-label="${label}" class="${cls}${html ? '' : ' none'}">${html}</td>`; }).join('') + '</tr>').join('');
  $('empty').hidden = rows.length > 0;
  $('empty').innerHTML = total ? none + '<button data-clear>Clear filters</button>' : perApi() ? (partLoading ? `Loading ${view} from every API…` : `There are no ${view} in these environments yet.`)
    : data.warnings.length ? 'Nothing to show. Check the warning above for details.' : `There are no ${view === 'apps' ? 'applications' : 'APIs'} in these environments yet.`;
  const part = PART[view], missing = data.rows.filter(r => r.kind === 'api' && r.detail.errors[part]);
  $('partErrors').hidden = !missing.length;
  $('partErrors').innerHTML = `<summary>Couldn’t load ${part} for ${missing.length} ${missing.length === 1 ? 'API' : 'APIs'}</summary><p>The Connected App may be missing the <b>${part === 'contracts' ? 'View Contracts' : 'View Policies'}</b> scope.</p><ul>` + missing.map(r => `<li>${esc(r.name)}, instance ${esc(r.id)} (${esc(r.env)}): ${esc(r.detail.errors[part])}</li>`).join('') + '</ul>';
}

// ---------- Views ----------
function clearFilters() { picks = {}; $('q').value = ''; for (const s of $('selects').children) s.value = ''; }
// Loads the contracts or policies of every API, the first time their tab needs them.
async function loadPart() {
  const part = PART[view];
  if (!part || partLoading || !data) return;
  const todo = data.rows.filter(r => r.kind === 'api' && !(part in r.detail.sections) && !(part in r.detail.errors));
  if (!todo.length) return;
  partLoading = true; busy(true); render();
  const ended = (await Promise.all(todo.map(row => fetchPart(row, part)))).includes(401);
  partLoading = false; busy(false);
  if (ended) { data = null; return show('login', 'Your session has expired. Please connect again.'); }
  data = build({scannedAt: data.scannedAt, records}); options(); render();
  if (PART[view] !== part) await loadPart();
}
$('tabs').onclick = e => {
  const next = e.target.dataset.view;
  if (!next || next === view) return;
  view = next;
  for (const b of $('tabs').children) b.setAttribute('aria-pressed', b.dataset.view === view);
  clearFilters();
  if (!data) return;
  options(); render();
  if (!scanning) loadPart();
};
$('head').onclick = e => { const k = e.target.dataset.sort; if (k) { const [key, dir] = sort[view]; sort[view] = [k, key === k ? -dir : 1]; render(); } };
$('empty').onclick = e => { if ('clear' in e.target.dataset) { clearFilters(); render(); $('q').focus(); } };
$('body').onclick = e => { const tr = e.target.closest('tr'); if (tr) open(tr.dataset.uid, perApi() ? view : 'configuration'); };
$('filters').oninput = e => { if (e.target.id !== 'q') picks[e.target.id] = e.target.value; if (data) render(); };
$('orgs').onclick = e => {
  const id = e.target.closest('button')?.dataset.org;
  if (!id) return;
  $('f-org').value = picks['f-org'] = $('f-org').value === id ? '' : id;
  render(); $('orgs').querySelector(`[data-org="${id}"]`).focus();
};
$('clear').onclick = () => { clearFilters(); render(); $('q').focus(); };

// ---------- Details ----------
const TITLES = {summary:'Overview', list:'Basic details', configuration:'Full configuration', schedulers:'Schedulers', policies:'Policies', contracts:'Contracts', tiers:'SLA tiers', upstreams:'Upstreams', alerts:'Alerts'};
function mask(v, key = '') {
  if (Array.isArray(v)) return v.map(x => mask(x, key));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, mask(x, k)]));
  return SECRET.test(key) && typeof v === 'string' && v ? '••••••' : v;
}
function leaf(v, key = '') {
  if (v === null || v === undefined || v === '') return '<span class="sub">Empty</span>';
  if (typeof v === 'boolean') return v ? 'Yes' : 'No';
  if (/(date|time|timestamp)$/i.test(key) && /^(\d{13}|\d{4}-\d\d-\d\dT.*)$/.test(v)) return date(/^\d+$/.test(v) ? Number(v) : v);
  return esc(v);
}
const isObj = v => v !== null && typeof v === 'object', blank = v => v === null || v === undefined || v === '' || (isObj(v) && !Object.values(v).some(x => !blank(x)));
// Turns masterOrganizationId into "Master organization ID". Names chosen by the user, such as properties, stay as they are.
const WORDS = {id: 'ID', url: 'URL', uri: 'URI', api: 'API', sla: 'SLA', ssl: 'SSL', tls: 'TLS', http: 'HTTP', cpu: 'CPU'};
function human(k) {
  if (k === 'vCores' || !/^[a-z][a-zA-Z0-9]*$/.test(k)) return k;
  const t = k.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(' ').map(w => WORDS[w] || w).join(' ');
  return t[0].toUpperCase() + t.slice(1);
}
const grid = (heads, rows) => `<div class="scroll"><table class="grid"><thead><tr>${heads.map(h => `<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>${rows.map(r => `<tr>${r.map(c => `<td>${c}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
// An object becomes a two-column table; nested objects become groups inside it.
function props(obj) {
  let html = '';
  const walk = (o, path, raw) => {
    const e = Object.entries(o), name = k => raw ? k : human(k), nested = [];
    for (const [k, v] of e) {
      if (isObj(v) && !Array.isArray(v) && Object.keys(v).length) nested.push([k, v]);
      else if (Array.isArray(v) && v.some(isObj)) html += `<tr class="group"><th colspan="2">${esc([...path, name(k)].join(' › '))}</th></tr><tr><td colspan="2">${list(v)}</td></tr>`;
      else html += `<tr><th>${esc(name(k))}</th><td>${Array.isArray(v) ? v.map(x => leaf(x, k)).join(', ') || '<span class="sub">None</span>' : isObj(v) ? '<span class="sub">Empty</span>' : leaf(v, k)}</td></tr>`;
    }
    for (const [k, v] of nested) {
      const p = [...path, name(k)];
      if (Object.values(v).some(x => !isObj(x) || Array.isArray(x) || !Object.keys(x).length)) html += `<tr class="group"><th colspan="2">${esc(p.join(' › '))}</th></tr>`;
      walk(v, p, raw || /^(properties|secureProperties|configuration|configurationData)$/.test(k));
    }
  };
  walk(obj, [], false);
  return `<table class="props"><tbody>${html}</tbody></table>`;
}
// A list of objects becomes one table when it has few columns, or one table per item.
function list(items) {
  if (!items.length) return '<p>None</p>';
  if (!items.some(isObj)) return `<p>${items.map(x => leaf(x)).join(', ')}</p>`;
  const keys = [...new Set(items.flatMap(x => Object.keys(x || {}).filter(k => !blank(x[k]))))];
  if (keys.length <= 6 && items.every(x => isObj(x) && keys.every(k => !isObj(x[k])))) return grid(keys.map(human), items.map(x => keys.map(k => blank(x[k]) ? '' : leaf(x[k], k))));
  return items.map(x => isObj(x) ? props(x) : `<p>${leaf(x)}</p>`).join('');
}
const period = ms => { const n = Number(ms); for (const [size, unit] of [[86400000, 'day'], [3600000, 'hour'], [60000, 'minute'], [1000, 'second']]) if (n >= size && n % size === 0) return n === size ? unit : `${n / size} ${unit}s`; return `${n} ms`; };
const limits = t => (t.limits || []).filter(l => l.maximumRequests != null).map(l => `${l.maximumRequests} requests per ${period(l.timePeriodInMilliseconds)}`).join(', ');
// The columns that matter most in each section. Columns with no values are left out.
const TABLES = {
  contracts: c => { const x = contractOf(c); return {Application: esc(x.client), Status: badge(x), 'SLA tier': esc(x.tier), Requested: date(x.requested), Approved: date(x.approved), 'Contract ID': esc(x.contractId)}; },
  policies: p => { const x = policyOf(p); return {Policy: esc(x.policy), Version: esc(x.policyVersion), Status: x.status && badge(x), Order: esc(x.order), 'Applies to': esc(x.scope), 'Policy ID': esc(x.policyId)}; },
  tiers: t => ({Name: esc(t.name), Status: t.status ? badge(t) : '', Limits: esc(limits(t)), 'Auto-approve': typeof t.autoApprove === 'boolean' ? leaf(t.autoApprove) : '', 'Tier ID': esc(t.id)}),
  schedulers: s => ({Name: esc(s.name || s.flowName || s.flow), Enabled: typeof s.enabled === 'boolean' ? leaf(s.enabled) : '', Schedule: esc(s.expression || s.cronExpression || s.schedule?.cronExpression)}),
};
const itemsOf = v => Array.isArray(v) ? v : ['items', 'data', 'contracts', 'tiers', 'policies', 'upstreams', 'alerts'].map(k => v?.[k]).find(Array.isArray);
function section(k, v) {
  const items = itemsOf(v);
  if (k === 'configuration' || k === 'list' || !items) return isObj(v) && Object.keys(v).length ? props(v) : '<p>None</p>';
  if (!items.length) return '<p>None</p>';
  if (!TABLES[k] || !items.every(isObj)) return list(items);
  const rows = items.map(TABLES[k]), heads = Object.keys(rows[0]).filter(h => rows.some(r => r[h]));
  if (!heads.length) return list(items);
  return grid(heads, rows.map(r => heads.map(h => r[h]))) + `<details class="all"><summary>All fields</summary>${items.map(props).join('')}</details>`;
}
const count = v => itemsOf(v)?.length ?? null;
async function open(uid, focus = 'configuration') {
  const mine = current = {row: data.rows.find(r => r.uid === uid), focus, json: false, loading: true, error: ''}; reveal = false;
  drawDetail(); if (!$('dlg').open) $('dlg').showModal(); $('dlg').scrollTop = 0;
  try { await complete(mine.row); } catch (e) { mine.error = e.message; }
  mine.loading = false;
  mine.row = data.rows.find(r => r.uid === uid) || mine.row;
  if (current === mine) drawDetail();
}
function drawDetail() {
  const {row: r, json} = current, d = reveal ? r.detail : {...r.detail, sections: mask(r.detail.sections)};
  const summary = {ID: r.id, Label: r.label, Organization: r.org, Environment: r.env, Version: r.version, Runtime: r.runtime, Java: r.java, Target: r.target, Capacity: r.size, 'Active contracts': r.contracts == null ? '' : String(r.contracts), 'Outbound static IPs': r.outboundIps, 'Inbound static IPs': r.inboundIps, 'Internal inbound static IPs': r.internalIps, URL: r.url, Created: date(r.created), Updated: date(r.updated)};
  const sec = (k, body, extra = '', isOpen = false) => `<details ${isOpen ? 'open' : ''}><summary>${TITLES[k] || esc(k)} <span>${esc(extra)}</span></summary>${body}</details>`;
  const links = r.links?.length ? `<tr><th>${r.kind === 'app' ? 'Linked API' : 'Linked application'}</th><td>${r.links.map(l => `<button data-open="${esc(l.uid)}">${esc(l.name)}</button>`).join(' ')}</td></tr>` : '';
  let body;
  if (json) body = `<pre class="mono">${esc(JSON.stringify(d.sections, null, 2))}</pre>`;
  else body = sec('summary', '<table class="props"><tbody>' + Object.entries(summary).filter(([, v]) => v).map(([k, v]) => `<tr><th>${k}</th><td>${esc(v)}</td></tr>`).join('') + links + '</tbody></table>', '', true)
    + (current.loading ? '<p>Loading more details…</p>' : '') + (current.error ? `<p class="error">${esc(current.error)}</p>` : '')
    + Object.keys(TITLES).filter(k => k in d.sections || k in d.errors).map(k => k in d.errors ? sec(k, `<p>${esc(d.errors[k])}</p>`, d.errors[k]) : sec(k, section(k, d.sections[k]), count(d.sections[k]) ?? '', k === current.focus || (k === 'list' && current.focus === 'configuration'))).join('');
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
const FILES = {apps: 'applications', apis: 'apis', contracts: 'contracts', policies: 'policies'};
$('csv').onclick = () => {
  const cols = VIEWS[view].csv;
  // An apostrophe stops Excel from running an external value as a formula.
  const cell = v => { v = String(v ?? ''); if (/^[=+\-@\t\r]/.test(v)) v = "'" + v; return `"${v.replace(/"/g, '""')}"`; };
  download(`anypoint-${FILES[view]}.csv`, 'text/csv', '\ufeff' + [cols.map(c => cell(c[0])), ...filtered().map(r => cols.map(([, k]) => cell(k === 'status' && (r.status || !perApi()) ? statusText(r) : r[k])))].map(l => l.join(';')).join('\r\n'));
};
$('exportJson').onclick = async () => {
  if (perApi()) return download(`anypoint-${FILES[view]}.json`, 'application/json', JSON.stringify(filtered().map(r => mask(r)), null, 2));
  const b = $('exportJson'), name = FILES[view], rows = filtered(), uids = new Set(rows.map(r => r.uid));
  busy(true);
  try {
    for (let i = 0; i < rows.length; i += 4) { b.textContent = `Exporting ${i}/${rows.length}`; await Promise.all(rows.slice(i, i + 4).map(complete)); }
    download(`anypoint-${name}.json`, 'application/json', JSON.stringify(data.rows.filter(r => uids.has(r.uid)).map(r => mask(r)), null, 2));
  } catch (e) { $('meta').textContent = 'Couldn’t export the list: ' + e.message; }
  b.textContent = 'Export JSON'; busy(false);
};

send(API).then(r => { if (r.body?.connected) { show('app'); load(); } else show('login', r.status === 200 ? '' : r.body?.error || 'The app’s server didn’t respond. Please try again.'); });
