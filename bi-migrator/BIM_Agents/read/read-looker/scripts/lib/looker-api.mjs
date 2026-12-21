// Looker API 4.0 client (API3 client credentials): live dashboard / look intake and
// Looker-side parity (run each tile's query inline). Env: LOOKERSDK_BASE_URL,
// LOOKERSDK_CLIENT_ID, LOOKERSDK_CLIENT_SECRET. Never prints credentials.

let token = null;

function base() {
  const u = process.env.LOOKERSDK_BASE_URL;
  if (!u) throw new Error('LOOKERSDK_BASE_URL is not set');
  return u.replace(/\/+$/, '').replace(/\/api\/4\.0$/, '');
}

export async function login() {
  if (token) return token;
  const id = process.env.LOOKERSDK_CLIENT_ID; const secret = process.env.LOOKERSDK_CLIENT_SECRET;
  if (!id || !secret) throw new Error('LOOKERSDK_CLIENT_ID / LOOKERSDK_CLIENT_SECRET are not set');
  const r = await fetch(`${base()}/api/4.0/login`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: id, client_secret: secret }) });
  if (!r.ok) throw new Error(`Looker login failed: HTTP ${r.status}`);
  token = (await r.json()).access_token;
  return token;
}

export async function api(method, p, body) {
  const t = await login();
  const r = await fetch(`${base()}/api/4.0${p}`, { method, headers: { authorization: `token ${t}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  if (!r.ok) throw new Error(`Looker ${method} ${p}: HTTP ${r.status} ${text.slice(0, 300)}`);
  try { return JSON.parse(text); } catch { return text; }
}

export const getDashboard = (id) => api('GET', `/dashboards/${encodeURIComponent(id)}`);
export const getLook = (id) => api('GET', `/looks/${encodeURIComponent(id)}`);

// Flat (un-pivoted) rows keyed by view.field, raw values
export async function runQuery(q) {
  const body = { model: q.model, view: q.view, fields: q.fields, filters: q.filters || {}, limit: q.limit || '5000' };
  if (q.dynamicFields?.length) body.dynamic_fields = JSON.stringify(q.dynamicFields);
  return api('POST', '/queries/run/json?apply_formatting=false&apply_vis=false&cache=false', body);
}
