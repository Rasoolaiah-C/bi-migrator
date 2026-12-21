// Mode API (https://app.mode.com/api/<account>): live report intake and the latest run's
// query results (Mode-side parity). Env: MODE_ACCOUNT, MODE_API_TOKEN, MODE_API_SECRET
// (basic auth). Never prints credentials.

function base() {
  const a = process.env.MODE_ACCOUNT;
  if (!a) throw new Error('MODE_ACCOUNT (workspace name) is not set');
  return `https://app.mode.com/api/${encodeURIComponent(a)}`;
}
function auth() {
  const t = process.env.MODE_API_TOKEN; const s = process.env.MODE_API_SECRET;
  if (!t || !s) throw new Error('MODE_API_TOKEN / MODE_API_SECRET are not set');
  return `Basic ${Buffer.from(`${t}:${s}`).toString('base64')}`;
}

async function get(p, accept = 'application/hal+json') {
  const url = /^https?:/.test(p) ? p : p.startsWith('/api/') ? `https://app.mode.com${p}` : `${base()}${p}`;
  const r = await fetch(url, { headers: { authorization: auth(), accept } });
  const text = await r.text();
  if (!r.ok) throw new Error(`Mode GET ${p}: HTTP ${r.status} ${text.slice(0, 200)}`);
  return accept.includes('json') ? JSON.parse(text) : text;
}

// -> { report, queries: [{ token, name, raw_query, data_source_id }], charts: [{ token, query_token, view }] }
export async function fetchReport(token) {
  const report = await get(`/reports/${token}`);
  const qs = (await get(`/reports/${token}/queries`))._embedded?.queries || [];
  const charts = [];
  for (const q of qs) for (const c of (await get(`/reports/${token}/queries/${q.token}/charts`))._embedded?.charts || []) charts.push({ token: c.token, query_token: q.token, view: c.view, title: c.title });
  return { report: { token: report.token, name: report.name }, queries: qs.map((q) => ({ token: q.token, name: q.name, raw_query: q.raw_query, data_source_id: String(q.data_source_id) })), charts, filters: [] };
}

// latest successful run -> { <query token>: csv text }
export async function latestResults(token) {
  const runs = (await get(`/reports/${token}/runs`))._embedded?.report_runs || [];
  const run = runs.find((r) => r.state === 'succeeded') || runs[0];
  if (!run) throw new Error(`report ${token} has no runs`);
  const qrs = (await get(`/reports/${token}/runs/${run.token}/query_runs`))._embedded?.query_runs || [];
  const out = {};
  for (const qr of qrs) {
    const href = qr._links?.content?.href;
    const qtok = (qr._links?.query?.href || '').split('/').pop();
    if (href && qtok) out[qtok] = await get(href.replace(/\?.*$/, ''), 'text/csv');
  }
  return out;
}
