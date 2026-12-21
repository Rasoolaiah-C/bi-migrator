// Tableau REST (PAT sign-in): publish a .twb, list its views, fetch view data (CSV).
// Env (same names as the tableau-to-sigma / tableau-to-powerbi plugins): TABLEAU_SERVER_URL,
// TABLEAU_SITE_CONTENT_URL, TABLEAU_PAT_NAME, TABLEAU_PAT_SECRET; optional TABLEAU_API_VERSION
// (default 3.21). Warehouse credentials to embed on publish (optional): TABLEAU_DB_USERNAME,
// TABLEAU_DB_PASSWORD. Secrets are only sent to the Tableau server and never printed.

import crypto from 'node:crypto';

const V = () => process.env.TABLEAU_API_VERSION || '3.21';
const server = () => {
  const s = process.env.TABLEAU_SERVER_URL;
  if (!s) throw new Error('TABLEAU_SERVER_URL is not set (and TABLEAU_PAT_NAME / TABLEAU_PAT_SECRET / TABLEAU_SITE_CONTENT_URL)');
  return s.replace(/\/+$/, '');
};
const xa = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');

let session = null;

export async function signIn() {
  if (session) return session;
  const name = process.env.TABLEAU_PAT_NAME;
  const secret = process.env.TABLEAU_PAT_SECRET;
  if (!name || !secret) throw new Error('TABLEAU_PAT_NAME / TABLEAU_PAT_SECRET are not set');
  const res = await fetch(`${server()}/api/${V()}/auth/signin`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ credentials: { personalAccessTokenName: name, personalAccessTokenSecret: secret, site: { contentUrl: process.env.TABLEAU_SITE_CONTENT_URL || '' } } }),
  });
  if (!res.ok) throw new Error(`Tableau sign-in failed: HTTP ${res.status}`);
  const j = await res.json();
  session = { token: j.credentials.token, siteId: j.credentials.site.id };
  return session;
}

async function treq(method, rel, { body, headers = {}, raw = false } = {}) {
  const s = await signIn();
  const res = await fetch(`${server()}/api/${V()}/sites/${s.siteId}/${rel}`, { method, body, headers: { 'x-tableau-auth': s.token, accept: raw ? '*/*' : 'application/json', ...headers } });
  if (!res.ok) {
    let detail = '';
    try { const j = await res.json(); detail = j.error ? ` ${j.error.summary || ''}: ${j.error.detail || ''}` : ''; } catch { /* not json */ }
    throw new Error(`Tableau ${method} ${rel.replace(/\?.*/, '')} -> HTTP ${res.status}${detail}`);
  }
  return raw ? Buffer.from(await res.arrayBuffer()) : res.json();
}

export async function findProject(name) {
  const j = await treq('GET', `projects?filter=${encodeURIComponent(`name:eq:${name}`)}`);
  const list = j.projects?.project || [];
  if (!list.length) throw new Error(`Tableau project '${name}' not found on the site`);
  if (list.length > 1) throw new Error(`'${name}' matches ${list.length} projects (nested projects share names) — pass --project-id`);
  return list[0];
}

// multipart/mixed publish (one request; fine for .twb files, which carry no extract)
export async function publishWorkbook({ name, twb, projectId, overwrite, embed }) {
  const boundary = `pbi2tab${crypto.randomBytes(8).toString('hex')}`;
  const conns = embed && process.env.TABLEAU_DB_USERNAME
    ? `<connections>${embed.map((srv) => `<connection serverAddress="${xa(srv)}"><connectionCredentials name="${xa(process.env.TABLEAU_DB_USERNAME)}" password="${xa(process.env.TABLEAU_DB_PASSWORD || '')}" embed="true" /></connection>`).join('')}</connections>`
    : '';
  const payload = `<tsRequest><workbook name="${xa(name)}" showTabs="true">${conns}<project id="${xa(projectId)}" /></workbook></tsRequest>`;
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: name="request_payload"\r\nContent-Type: text/xml\r\n\r\n${payload}\r\n`),
    Buffer.from(`--${boundary}\r\nContent-Disposition: name="tableau_workbook"; filename="${name.replace(/"/g, '')}.twb"\r\nContent-Type: application/octet-stream\r\n\r\n`),
    Buffer.from(twb, 'utf8'),
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  const j = await treq('POST', `workbooks?overwrite=${overwrite ? 'true' : 'false'}&skipConnectionCheck=true`, { body, headers: { 'content-type': `multipart/mixed; boundary=${boundary}` } });
  return j.workbook;
}

export async function workbookViews(wbId) {
  const j = await treq('GET', `workbooks/${wbId}/views`);
  return j.views?.view || [];
}

export async function viewDataCsv(viewId) {
  return (await treq('GET', `views/${viewId}/data?maxAge=1`, { raw: true })).toString('utf8');
}
