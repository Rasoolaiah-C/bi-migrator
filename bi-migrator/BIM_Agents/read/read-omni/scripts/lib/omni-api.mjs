// Omni REST (same env as omni-to-sigma / powerbi-to-omni): OMNI_BASE_URL, OMNI_API_TOKEN.
// Live intake (model YAML, dashboard export) and Omni-side parity (query/run). Never prints credentials.

function base() {
  const b = (process.env.OMNI_BASE_URL || '').trim().replace(/\/+$/, '');
  if (!b) throw new Error('OMNI_BASE_URL is not set (e.g. https://<org>.omniapp.co)');
  return b.endsWith('/api') ? b.slice(0, -4) : b;
}

export async function omni(method, p, body) {
  const t = (process.env.OMNI_API_TOKEN || '').trim();
  if (!t) throw new Error('OMNI_API_TOKEN is not set');
  for (let attempt = 0; ; attempt++) {
    const r = await fetch(`${base()}${p}`, { method, headers: { authorization: `Bearer ${t}`, 'content-type': 'application/json', accept: 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    if (r.status === 429 && attempt < 6) { await new Promise((ok) => setTimeout(ok, (Number(r.headers.get('retry-after')) || 2) * 1000)); continue; }
    const text = await r.text();
    if (!r.ok) throw new Error(`${method} ${p.replace(/\?.*/, '')} -> ${r.status}: ${text.slice(0, 300)}`);
    try { return text ? JSON.parse(text) : {}; } catch { return { raw: text }; }
  }
}

export const modelYaml = (modelId) => omni('GET', `/api/v1/models/${encodeURIComponent(modelId)}/yaml`);
export const exportDashboard = (id) => omni('GET', `/api/unstable/documents/${encodeURIComponent(id)}/export`);

// query/run -> [{ "view.field[tf]": value }]
export async function runQuery(query) {
  const r = await omni('POST', '/api/v1/query/run', { query });
  const rows = r?.rows || r?.result?.rows || r?.data?.rows || r?.data || (Array.isArray(r) ? r : null);
  if (!Array.isArray(rows)) return [];
  if (rows.length && Array.isArray(rows[0])) {
    const cols = (r.fields || r.columns || r.result?.fields || []).map((c) => (typeof c === 'string' ? c : c.name || c.field));
    return rows.map((row) => Object.fromEntries(row.map((v, k) => [cols[k] ?? k, v])));
  }
  return rows;
}
