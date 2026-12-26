// Vercel function: passes read requests from the browser to Anypoint Platform.
// It stores nothing. The Client Secret is only used to request the token; the token is kept
// in the user's own HttpOnly cookie, which the page's JavaScript cannot read.
const REGIONS = {
  eu1: 'https://eu1.anypoint.mulesoft.com',
  us: 'https://anypoint.mulesoft.com',
  ca1: 'https://ca1.platform.mulesoft.com',
  jp1: 'https://jp1.platform.mulesoft.com',
  in1: 'https://in1.platform.mulesoft.com',
  au1: 'https://au1.platform.mulesoft.com',
};
const COOKIE = '__Host-anypoint';
const ATTRS = 'Path=/; HttpOnly; Secure; SameSite=Strict';

// Only these calls are allowed, and always with GET.
const ID = '[0-9a-fA-F-]{36}', NAME = '[A-Za-z0-9_-]+';
const SCOPE = `/organizations/${ID}/environments/${ID}`;
const ALLOWED = [
  '/accounts/api/me',
  `/accounts/api/organizations/${ID}(/environments)?`,
  `/amc/application-manager/api/v2${SCOPE}/deployments(/${NAME}(/schedulers)?)?`,
  `/cloudhub/api/v2/applications(/${NAME})?`,
  `/cloudhub/api/applications/${NAME}/schedules`,
  `/hybrid/api/v1/applications(/${NAME})?`,
  `/apimanager/api/v1${SCOPE}/apis(/[0-9]+(/(policies|contracts|tiers|upstreams|alerts))?)?`,
].map(p => new RegExp(`^${p}$`));

export const config = { maxDuration: 60 };

const reply = (status, body, headers = {}) => new Response(typeof body === 'string' ? body : JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers },
});
// An external site cannot send this header without authorization, which prevents CSRF.
const trusted = request => request.headers.get('x-inventario') === '1';

function readSession(request) {
  const raw = (request.headers.get('cookie') || '').split(/;\s*/).find(c => c.startsWith(COOKIE + '='))?.slice(COOKIE.length + 1);
  const dot = raw?.indexOf('.') ?? -1;
  if (dot < 1) return null;
  const base = Object.hasOwn(REGIONS, raw.slice(0, dot)) && REGIONS[raw.slice(0, dot)];
  return base ? { base, token: decodeURIComponent(raw.slice(dot + 1)) } : null;
}

// Log in
export async function POST(request) {
  if (!trusted(request)) return reply(403, { error: 'Request not allowed.' });
  const b = await request.json().catch(() => ({}));
  if (!b || !Object.hasOwn(REGIONS, String(b.region))) return reply(400, { error: 'Invalid region.' });
  const clientId = String(b.clientId || '').trim(), clientSecret = String(b.clientSecret || '').trim();
  if (!clientId || !clientSecret) return reply(400, { error: 'Enter the Client ID and the Client Secret.' });
  let res, token;
  try {
    res = await fetch(`${REGIONS[b.region]}/accounts/api/v2/oauth2/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ grant_type: 'client_credentials', client_id: clientId, client_secret: clientSecret }),
      signal: AbortSignal.timeout(20000),
    });
    if (res.ok) token = await res.json();
  } catch { return reply(502, { error: 'Anypoint did not respond. Please try again.' }); }
  if (res.status >= 400 && res.status < 500 && res.status !== 429) return reply(401, { error: 'Anypoint rejected the Client ID or the Client Secret. Check the region too.' });
  if (!token?.access_token) return reply(502, { error: `Anypoint responded with error ${res.status}. Please try again.` });
  const age = Math.min(Number(token.expires_in) || 3600, 3600);
  return reply(200, { connected: true }, { 'Set-Cookie': `${COOKIE}=${b.region}.${encodeURIComponent(token.access_token)}; Max-Age=${age}; ${ATTRS}` });
}

// Log out
export function DELETE(request) {
  if (!trusted(request)) return reply(403, { error: 'Request not allowed.' });
  return reply(200, { connected: false }, { 'Set-Cookie': `${COOKIE}=; Max-Age=0; ${ATTRS}` });
}

// Read from Anypoint: /api/anypoint?path=/accounts/api/me[&org=..&env=..&offset=..&limit=..]
export async function GET(request) {
  if (!trusted(request)) return reply(403, { error: 'Request not allowed.' });
  const q = new URL(request.url, 'http://local').searchParams, path = q.get('path');
  const session = readSession(request);
  if (!path) return reply(200, { connected: !!session });
  if (!session) return reply(401, { error: 'Your session has ended. Please connect again.' });
  if (!ALLOWED.some(r => r.test(path))) return reply(400, { error: 'Call not allowed.' });

  const url = new URL(session.base + path);
  for (const k of ['offset', 'limit']) if (/^\d{1,7}$/.test(q.get(k) || '')) url.searchParams.set(k, q.get(k));
  const headers = { Authorization: `Bearer ${session.token}`, Accept: 'application/json' };
  const id = new RegExp(`^${ID}$`);
  if (id.test(q.get('org') || '')) headers['X-ANYPNT-ORG-ID'] = q.get('org');
  if (id.test(q.get('env') || '')) headers['X-ANYPNT-ENV-ID'] = q.get('env');
  try {
    const res = await fetch(url, { headers, redirect: 'error', signal: AbortSignal.timeout(45000) });
    if (!res.ok) return reply(res.status, { error: `Anypoint responded with error ${res.status}.` });
    const text = await res.text();
    if (text && !/^\s*[[{]/.test(text)) return reply(502, { error: 'Unexpected response from Anypoint.' });
    return reply(200, text || 'null');
  } catch { return reply(504, { error: 'Anypoint did not respond.' }); }
}
