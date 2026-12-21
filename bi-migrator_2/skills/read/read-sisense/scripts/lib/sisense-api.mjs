// Sisense REST (same env as scripts/discover.py): SISENSE_BASE_URL, SISENSE_API_TOKEN.
// Live intake (dashboards with widgets, data model export) and Sisense-side parity: each
// widget's JAQL run through /api/datasources/:title/jaql. Never prints credentials.

function base() { const b = process.env.SISENSE_BASE_URL; if (!b) throw new Error('SISENSE_BASE_URL is not set'); return b.replace(/\/+$/, ''); }

export async function api(method, p, body) {
  const t = process.env.SISENSE_API_TOKEN;
  if (!t) throw new Error('SISENSE_API_TOKEN is not set');
  const r = await fetch(`${base()}${p}`, { method, headers: { authorization: `Bearer ${t}`, 'content-type': 'application/json', accept: 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  if (!r.ok) throw new Error(`Sisense ${method} ${p}: HTTP ${r.status} ${text.slice(0, 200)}`);
  return JSON.parse(text);
}

export const dashboard = (id) => api('GET', `/api/v1/dashboards/${id}?fields=oid,title,layout,filters,datasource&expand=widgets`);
export const modelExport = (id) => api('GET', `/api/v2/datamodel-exports/schema?datamodelId=${encodeURIComponent(id)}&type=schema-latest`);

// JAQL -> rows keyed by item title
export async function runJaql(datasource, metadata) {
  const j = await api('POST', `/api/datasources/${encodeURIComponent(datasource)}/jaql`, { datasource: { title: datasource }, metadata, count: 10000 });
  const heads = j.headers || metadata.map((m) => m.title);
  return (j.values || []).map((row) => Object.fromEntries((Array.isArray(row) ? row : [row]).map((c, k) => [heads[k], c && typeof c === 'object' ? c.data : c])));
}
