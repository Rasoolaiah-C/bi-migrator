// Fabric / Power BI REST: device-code sign-in (no app registration), LRO polling,
// semantic model + report create/replace. Mirrors the validated write path in the
// powerbi-to-sigma plugin (refs/write-path.md there).
// Canonical copy: shared/lib/powerbi/ (vendored into every *-to-powerbi plugin).
//
// Tokens: FABRIC_ACCESS_TOKEN / POWERBI_ACCESS_TOKEN env vars win (CI). Otherwise a
// device-code sign-in; the refresh token is cached at ~/.tableau-to-powerbi/token-cache.json
// (mode 0600) and never printed. PBI_TENANT selects a guest tenant (default: organizations).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { reportParts, semanticModelParts } from './pbip.mjs';

export const FABRIC = 'https://api.fabric.microsoft.com/v1';
export const PBI = 'https://api.powerbi.com/v1.0/myorg';
const SCOPES = {
  fabric: 'https://api.fabric.microsoft.com/.default',
  powerbi: 'https://analysis.windows.net/powerbi/api/.default',
};
// Well-known public client (Power BI Desktop) — same as powerbi-to-sigma; no app registration.
const CLIENT_ID = process.env.PBI_CLIENT_ID || 'ea0616ba-638b-4df5-95b9-636659ae5121';
const tenant = () => process.env.PBI_TENANT || 'organizations';
const CACHE = process.env.PBI_TOKEN_CACHE || path.join(os.homedir(), '.tableau-to-powerbi', 'token-cache.json');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const memo = {};

function readCache() { try { return JSON.parse(fs.readFileSync(CACHE, 'utf8')); } catch { return {}; } }
function writeCache(c) {
  fs.mkdirSync(path.dirname(CACHE), { recursive: true });
  fs.writeFileSync(CACHE, JSON.stringify(c), { mode: 0o600 });
}

async function tokenRequest(body) {
  const res = await fetch(`https://login.microsoftonline.com/${tenant()}/oauth2/v2.0/token`, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body),
  });
  return res.json();
}

export async function getToken(audience = 'fabric') {
  const envTok = audience === 'fabric' ? process.env.FABRIC_ACCESS_TOKEN : process.env.POWERBI_ACCESS_TOKEN;
  if (envTok) return envTok;
  const now = Date.now() / 1000;
  if (memo[audience] && memo[audience].exp - 120 > now) return memo[audience].token;
  const key = `${tenant()}|${CLIENT_ID}`;
  const cache = readCache();
  if (cache[key]?.refresh_token) {
    const r = await tokenRequest({ client_id: CLIENT_ID, grant_type: 'refresh_token', refresh_token: cache[key].refresh_token, scope: `${SCOPES[audience]} offline_access` });
    if (r.access_token) {
      if (r.refresh_token) { cache[key] = { refresh_token: r.refresh_token }; writeCache(cache); }
      memo[audience] = { token: r.access_token, exp: now + (r.expires_in || 3600) };
      return r.access_token;
    }
  }
  // device code
  const dc = await (await fetch(`https://login.microsoftonline.com/${tenant()}/oauth2/v2.0/devicecode`, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: CLIENT_ID, scope: `${SCOPES[audience]} offline_access` }),
  })).json();
  if (!dc.user_code) throw new Error(`device-code sign-in failed: ${dc.error_description || dc.error || 'no user code'}`);
  console.error('='.repeat(60));
  console.error(`>>> Go to: ${dc.verification_uri}`);
  console.error(`>>> Enter code: ${dc.user_code}`);
  console.error('='.repeat(60));
  let interval = (dc.interval || 5) * 1000;
  const deadline = Date.now() + (dc.expires_in || 900) * 1000;
  while (Date.now() < deadline) {
    await sleep(interval);
    const r = await tokenRequest({ client_id: CLIENT_ID, grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: dc.device_code });
    if (r.access_token) {
      if (r.refresh_token) { cache[key] = { refresh_token: r.refresh_token }; writeCache(cache); }
      memo[audience] = { token: r.access_token, exp: Date.now() / 1000 + (r.expires_in || 3600) };
      return r.access_token;
    }
    if (r.error === 'slow_down') interval += 5000;
    else if (r.error !== 'authorization_pending') throw new Error(`sign-in failed: ${r.error_description || r.error}`);
  }
  throw new Error('device-code sign-in timed out');
}

export async function api(method, url, body, audience = 'fabric') {
  const token = await getToken(audience);
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (res.status === 429 && attempt < 5) { await sleep(Number(res.headers.get('retry-after') || 5) * 1000); continue; }
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = { raw: text }; }
    if (res.status >= 400) {
      const msg = json?.error?.message || json?.message || json?.errorCode || text.slice(0, 400);
      throw new Error(`${method} ${url.replace(/\?.*/, '')} -> ${res.status}: ${msg}`);
    }
    return { status: res.status, json, headers: res.headers };
  }
}

// Long-running operation: 202 + Location; bad content still returns 202 and only fails on poll.
export async function lro(resp) {
  if (resp.status !== 202) return resp.json;
  const loc = resp.headers.get('location');
  let wait = 500;
  for (let k = 0; k < 240; k++) {
    await sleep(wait);
    wait = Math.min(wait * 2, 4000);
    const { json } = await api('GET', loc);
    const st = json?.status;
    if (st === 'Succeeded') {
      try { return (await api('GET', `${loc}/result`)).json; } catch { return json; }
    }
    if (st === 'Failed') throw new Error(`Fabric operation failed: ${json?.error?.errorCode || ''} ${json?.error?.message || JSON.stringify(json?.error || json)}`);
  }
  throw new Error('Fabric operation timed out');
}

const b64 = (s) => Buffer.from(s, 'utf8').toString('base64');
const toParts = (map) => ({ parts: Object.entries(map).map(([p, c]) => ({ path: p, payload: b64(c), payloadType: 'InlineBase64' })) });

async function listAll(url) {
  const out = [];
  let next = url;
  while (next) {
    const { json } = await api('GET', next);
    out.push(...(json?.value || []));
    next = json?.continuationUri || (json?.continuationToken ? `${url}${url.includes('?') ? '&' : '?'}continuationToken=${encodeURIComponent(json.continuationToken)}` : null);
  }
  return out;
}

export async function resolveWorkspace(ws) {
  const all = await listAll(`${FABRIC}/workspaces`);
  const hit = all.find((w) => w.id === ws) || all.find((w) => w.displayName === ws) || all.find((w) => w.displayName?.toLowerCase() === String(ws).toLowerCase());
  if (!hit) throw new Error(`workspace '${ws}' not found (or no access). Available: ${all.slice(0, 20).map((w) => w.displayName).join(', ')}`);
  return hit;
}

async function upsertItem(wsId, kind, displayName, definition, replace) {
  const existing = (await listAll(`${FABRIC}/workspaces/${wsId}/${kind}`)).find((i) => i.displayName === displayName);
  if (existing) {
    if (!replace) throw new Error(`${kind} '${displayName}' already exists in the workspace — pass --replace to overwrite its definition`);
    await lro(await api('POST', `${FABRIC}/workspaces/${wsId}/${kind}/${existing.id}/updateDefinition`, { definition }));
    return { id: existing.id, action: 'updated' };
  }
  const created = await lro(await api('POST', `${FABRIC}/workspaces/${wsId}/${kind}`, { displayName, definition }));
  let id = created?.id;
  if (!id) id = (await listAll(`${FABRIC}/workspaces/${wsId}/${kind}`)).find((i) => i.displayName === displayName)?.id;
  return { id, action: 'created' };
}

export async function publishPbip({ name, workspace, replace, tmsl, report, refresh }) {
  const ws = await resolveWorkspace(workspace);
  console.error(`publishing to workspace '${ws.displayName}' (${ws.id})`);
  const sm = await upsertItem(ws.id, 'semanticModels', name, toParts(semanticModelParts(tmsl)), replace);
  console.error(`semantic model ${sm.action}: ${sm.id}`);
  const byConnection = {
    connectionString: null,
    pbiServiceModelId: null,
    pbiModelVirtualServerName: 'sobe_wowvirtualserver',
    pbiModelDatabaseName: sm.id,
    name: 'EntityDataSource',
    connectionType: 'pbiServiceXmlaStyleLive',
  };
  const rp = await upsertItem(ws.id, 'reports', name, toParts(reportParts(report, { byConnection })), replace);
  console.error(`report ${rp.action}: ${rp.id}`);
  const out = {
    workspaceId: ws.id,
    workspace: ws.displayName,
    semanticModelId: sm.id,
    reportId: rp.id,
    reportUrl: `https://app.powerbi.com/groups/${ws.id}/reports/${rp.id}`,
    datasetSettingsUrl: `https://app.powerbi.com/groups/${ws.id}/settings/datasets/${sm.id}`,
    next: 'Set data source credentials on the semantic model (Settings -> Data source credentials, or a gateway for on-prem sources), then refresh. Until then every visual is blank.',
  };
  if (refresh) out.refresh = await refreshDataset(ws.id, sm.id);
  return out;
}

export async function refreshDataset(wsId, datasetId) {
  await api('POST', `${PBI}/groups/${wsId}/datasets/${datasetId}/refreshes`, { notifyOption: 'NoNotification' }, 'powerbi');
  for (let k = 0; k < 120; k++) {
    await sleep(5000);
    const { json } = await api('GET', `${PBI}/groups/${wsId}/datasets/${datasetId}/refreshes?$top=1`, undefined, 'powerbi');
    const r = json?.value?.[0];
    if (r && r.status !== 'Unknown') return { status: r.status, error: r.serviceExceptionJson ? JSON.parse(r.serviceExceptionJson) : undefined };
  }
  return { status: 'Timeout' };
}

// Read side (powerbi-to-* converters): download an item's definition parts.
// kind: 'semanticModels' (format 'TMSL' -> model.bim) | 'reports' (PBIR parts).
// Returns { item, parts: { path: utf8 text } }. Fabric throttles getDefinition per principal.
export async function getItemDefinition(workspace, kind, nameOrId, format) {
  const ws = await resolveWorkspace(workspace);
  const items = await listAll(`${FABRIC}/workspaces/${ws.id}/${kind}`);
  const item = items.find((i) => i.id === nameOrId) || items.find((i) => i.displayName === nameOrId) || items.find((i) => i.displayName?.toLowerCase() === String(nameOrId).toLowerCase());
  if (!item) throw new Error(`${kind} '${nameOrId}' not found in workspace '${ws.displayName}'`);
  const q = format ? `?format=${encodeURIComponent(format)}` : '';
  const res = await lro(await api('POST', `${FABRIC}/workspaces/${ws.id}/${kind}/${item.id}/getDefinition${q}`));
  const parts = {};
  for (const p of res?.definition?.parts || []) parts[p.path] = Buffer.from(p.payload, 'base64').toString('utf8');
  return { workspace: ws, item, parts };
}

// The semantic model a report is bound to (Power BI REST: reports/{id} -> datasetId).
export async function reportDatasetId(workspaceId, reportId) {
  const { json } = await api('GET', `${PBI}/groups/${workspaceId}/reports/${reportId}`, undefined, 'powerbi');
  return json?.datasetId;
}

export async function executeQuery(wsId, datasetId, dax) {
  const { json } = await api('POST', `${PBI}/groups/${wsId}/datasets/${datasetId}/executeQueries`, { queries: [{ query: dax }], serializerSettings: { includeNulls: true } }, 'powerbi');
  const t = json?.results?.[0]?.tables?.[0];
  if (json?.results?.[0]?.error) throw new Error(json.results[0].error.message || 'DAX query failed');
  return t?.rows || [];
}
