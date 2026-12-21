// Omni REST (same env as the omni-to-sigma plugin): OMNI_BASE_URL, OMNI_API_TOKEN
// (an Organization API key — the dashboard import endpoint does not accept PATs).
// Model writes go to a NEW BRANCH and are validated; merging into the shared model
// only happens with --merge. Docs: docs.omni.co/guides/api/bulk-update-model-yaml

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function base() {
  const b = (process.env.OMNI_BASE_URL || '').trim().replace(/\/+$/, '');
  if (!b) throw new Error('OMNI_BASE_URL is not set (e.g. https://<org>.omniapp.co)');
  return b.endsWith('/api') ? b.slice(0, -4) : b;
}
function token() {
  const t = (process.env.OMNI_API_TOKEN || '').trim();
  if (!t) throw new Error('OMNI_API_TOKEN is not set (Omni Organization API key)');
  return t;
}

export async function omni(method, path, body) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`${base()}${path}`, {
      method,
      headers: { authorization: `Bearer ${token()}`, 'content-type': 'application/json', accept: 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (res.status === 429 && attempt < 6) { await sleep((Number(res.headers.get('retry-after')) || 2) * 1000); continue; }
    const text = await res.text();
    let json; try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text }; }
    if (!res.ok) throw new Error(`${method} ${path.replace(/\?.*/, '')} -> ${res.status}: ${json.message || json.error || json.detail || text.slice(0, 300)}`);
    return json;
  }
}

export async function getModel(modelId) {
  const list = await omni('GET', '/api/v1/models?pageSize=100');
  const rows = list.records || list.data || list.models || (Array.isArray(list) ? list : []);
  return rows.find((m) => m.id === modelId) || null;
}

// write model files to a new branch, validate, optionally merge
export async function publishModel({ modelId, files, branchName, merge, commitMessage }) {
  const shared = await getModel(modelId);
  const connectionId = shared?.connectionId;
  if (!connectionId) throw new Error(`Omni model ${modelId} not found or has no connectionId (pass the SHARED model's id)`);
  const branch = await omni('POST', '/api/v1/models', { modelKind: 'BRANCH', baseModelId: modelId, connectionId, modelName: branchName });
  const branchId = branch.id || branch.model?.id;
  const name = branch.modelName || branch.model?.modelName || branchName;
  console.error(`created Omni branch '${name}' (${branchId})`);

  // relationships: append ours to whatever the shared model already has (never replace it)
  const existing = await omni('GET', `/api/v1/models/${modelId}/yaml?fileName=relationships`).catch(() => ({}));
  const current = existing?.files?.relationships || existing?.files?.['relationships.yaml'] || '';
  const written = [];
  for (const [fileName, yaml] of Object.entries(files)) {
    let content = yaml;
    if (fileName === 'relationships' && current.trim() && current.trim() !== '[]') content = `${current.replace(/\s*$/, '\n')}${yaml.trim() === '[]' ? '' : yaml}`;
    if (fileName === 'relationships' && content.trim() === '[]' && current.trim()) continue;
    await omni('POST', `/api/v1/models/${modelId}/yaml`, { branchId, fileName, yaml: content, mode: 'combined', commitMessage: commitMessage || `powerbi-to-omni: ${fileName}` });
    written.push(fileName);
  }
  const validation = await omni('GET', `/api/v1/models/${modelId}/validate?branchId=${branchId}`).catch((e) => ({ error: e.message }));
  const problems = Array.isArray(validation) ? validation : validation.issues || validation.errors || [];
  const out = { modelId, branchId, branchName: name, written, validation };
  if (merge) {
    if (problems.length || validation.error) throw new Error(`not merging: validation reported ${problems.length || 1} issue(s) — see publish.json`);
    out.merge = await omni('POST', `/api/v1/models/${modelId}/branch/${encodeURIComponent(name)}/merge`, { delete_branch: true, commit_message: commitMessage || 'powerbi-to-omni migration' });
  }
  return out;
}

export async function createDashboard(payload, api = 'v2') {
  if (api === 'import') return omni('POST', '/api/unstable/documents/import', payload);
  return omni('POST', '/api/v2/documents', payload);
}

export async function runQuery(query) {
  const r = await omni('POST', '/api/v1/query/run', { query });
  return rowsOf(r);
}

// query/run returns several shapes across versions; normalize to [{ "view.field": value }]
export function rowsOf(r) {
  const rows = r?.rows || r?.result?.rows || r?.data?.rows || r?.data || (Array.isArray(r) ? r : null);
  if (!Array.isArray(rows)) return [];
  if (rows.length && Array.isArray(rows[0])) {
    const cols = (r.fields || r.columns || r.result?.fields || []).map((c) => (typeof c === 'string' ? c : c.name || c.field));
    return rows.map((row) => Object.fromEntries(row.map((v, k) => [cols[k] ?? k, v])));
  }
  return rows;
}
