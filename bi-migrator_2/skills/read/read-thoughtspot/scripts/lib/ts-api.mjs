// ThoughtSpot REST API v2: TML export (live intake) and searchdata (ThoughtSpot-side parity).
// Env: TS_HOST and TS_TOKEN (bearer), or TS_USERNAME + TS_SECRET_KEY (trusted auth) /
// TS_PASSWORD. Never prints credentials.

let token = process.env.TS_TOKEN || null;

function host() {
  const h = process.env.TS_HOST;
  if (!h) throw new Error('TS_HOST is not set');
  return (/^https?:\/\//.test(h) ? h : `https://${h}`).replace(/\/+$/, '');
}

async function auth() {
  if (token) return token;
  const username = process.env.TS_USERNAME;
  const body = { username, validity_time_in_sec: 3600 };
  if (process.env.TS_SECRET_KEY) body.secret_key = process.env.TS_SECRET_KEY;
  else if (process.env.TS_PASSWORD) body.password = process.env.TS_PASSWORD;
  if (!username || (!body.secret_key && !body.password)) throw new Error('set TS_TOKEN, or TS_USERNAME with TS_SECRET_KEY / TS_PASSWORD');
  const r = await fetch(`${host()}/api/rest/2.0/auth/token/full`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`ThoughtSpot sign-in failed: HTTP ${r.status}`);
  token = (await r.json()).token;
  return token;
}

export async function api(p, body) {
  const t = await auth();
  const r = await fetch(`${host()}/api/rest/2.0${p}`, { method: 'POST', headers: { authorization: `Bearer ${t}`, 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(body) });
  const text = await r.text();
  if (!r.ok) throw new Error(`ThoughtSpot ${p}: HTTP ${r.status} ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

// liveboard / answer / model guid -> [{ edoc, info }] (associated model + tables included)
export const exportTml = (ids) => api('/metadata/tml/export', { metadata: ids.map((identifier) => ({ identifier })), export_associated: true, export_fqn: true, format_type: 'YAML' });

// search_query on a model -> rows keyed by answer column name
export async function searchData(query, model) {
  const j = await api('/searchdata', { query_string: query, logical_table_identifier: model, data_format: 'COMPACT', record_offset: 0, record_size: 10000 });
  const c = j.contents?.[0] || {};
  return (c.data_rows || []).map((row) => Object.fromEntries((c.column_names || []).map((n, k) => [n, row[k]])));
}
