// MicroStrategy REST (same env as microstrategy-to-sigma): MSTR_BASE_URL, MSTR_USERNAME,
// MSTR_PASSWORD, MSTR_PROJECT_ID [, MSTR_LOGIN_MODE]. Live intake (dossier definition +
// modeling objects) and MicroStrategy-side parity (report / cube instances). Never prints credentials.

let session = null;
const base = () => { const b = process.env.MSTR_BASE_URL; if (!b) throw new Error('MSTR_BASE_URL is not set'); return b.replace(/\/+$/, '').replace(/\/api$/, ''); };

async function login() {
  if (session) return session;
  const r = await fetch(`${base()}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: process.env.MSTR_USERNAME, password: process.env.MSTR_PASSWORD, loginMode: Number(process.env.MSTR_LOGIN_MODE || 1) }) });
  if (!r.ok) throw new Error(`MicroStrategy sign-in failed: HTTP ${r.status}`);
  session = { token: r.headers.get('x-mstr-authtoken'), cookie: (r.headers.get('set-cookie') || '').split(';')[0] };
  return session;
}

export async function api(method, p, body) {
  const s = await login();
  const r = await fetch(`${base()}/api${p}`, { method, headers: { 'x-mstr-authtoken': s.token, cookie: s.cookie, 'x-mstr-projectid': process.env.MSTR_PROJECT_ID || '', 'content-type': 'application/json', accept: 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  if (!r.ok) throw new Error(`MicroStrategy ${method} ${p}: HTTP ${r.status} ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : {};
}

export const dossierDefinition = (id) => api('GET', `/v2/dossiers/${id}/definition`);

// report / cube instance -> flat rows keyed by attribute and metric names
export async function datasetRows(id, kind = 'reports') {
  const j = await api('POST', `/${kind}/${id}/instances?limit=50000`, {});
  const attrs = (j.definition?.grid?.rows || []).map((a) => a.name);
  const rows = [];
  const walk = (node, keys) => {
    if (node.element) keys = [...keys, node.element.name];
    if (node.metrics) rows.push({ ...Object.fromEntries(attrs.map((a, k) => [a, keys[k]])), ...Object.fromEntries(Object.entries(node.metrics).map(([m, v]) => [m, v.rv])) });
    for (const c of node.children || []) walk(c, keys);
  };
  walk(j.result?.data?.root || {}, []);
  return rows;
}
