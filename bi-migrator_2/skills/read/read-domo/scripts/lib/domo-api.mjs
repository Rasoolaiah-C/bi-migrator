// Domo public API (https://api.domo.com): OAuth client credentials (DOMO_CLIENT_ID,
// DOMO_CLIENT_SECRET) — DataSet schemas for intake and DataSet SQL queries for Domo-side
// parity. Never prints credentials.

let token = process.env.DOMO_ACCESS_TOKEN || null;

async function auth() {
  if (token) return token;
  const id = process.env.DOMO_CLIENT_ID; const secret = process.env.DOMO_CLIENT_SECRET;
  if (!id || !secret) throw new Error('DOMO_CLIENT_ID / DOMO_CLIENT_SECRET are not set');
  const r = await fetch('https://api.domo.com/oauth/token?grant_type=client_credentials&scope=data', { headers: { authorization: `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}` } });
  if (!r.ok) throw new Error(`Domo sign-in failed: HTTP ${r.status}`);
  token = (await r.json()).access_token;
  return token;
}

async function call(method, p, body) {
  const r = await fetch(`https://api.domo.com${p}`, { method, headers: { authorization: `Bearer ${await auth()}`, 'content-type': 'application/json', accept: 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  if (!r.ok) throw new Error(`Domo ${method} ${p}: HTTP ${r.status} ${text.slice(0, 200)}`);
  return JSON.parse(text);
}

export const dataset = (id) => call('GET', `/v1/datasets/${id}`);

// SQL on a DataSet (table name `table`) -> rows keyed by column alias
export async function querySql(id, sql) {
  const j = await call('POST', `/v1/datasets/query/execute/${id}`, { sql });
  const cols = j.columns || [];
  return (j.rows || []).map((r) => Object.fromEntries(r.map((v, k) => [cols[k], v])));
}
