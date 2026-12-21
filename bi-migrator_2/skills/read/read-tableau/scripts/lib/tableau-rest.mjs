// Tableau REST (PAT sign-in): download a workbook, list its views, fetch view data (CSV).
// Env (same names as the other read-tableau scripts): TABLEAU_SERVER_URL, TABLEAU_SITE_CONTENT_URL,
// TABLEAU_PAT_NAME, TABLEAU_PAT_SECRET; optional TABLEAU_API_VERSION (default 3.21).
// The PAT secret is only sent to the Tableau server and never printed.

import fs from 'node:fs';
import path from 'node:path';
import { isZip } from './powerbi/zip.mjs';

const V = () => process.env.TABLEAU_API_VERSION || '3.21';
const server = () => {
  const s = process.env.TABLEAU_SERVER_URL;
  if (!s) throw new Error('TABLEAU_SERVER_URL is not set (and TABLEAU_PAT_NAME / TABLEAU_PAT_SECRET / TABLEAU_SITE_CONTENT_URL)');
  return s.replace(/\/+$/, '');
};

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

async function tget(rel, { raw = false } = {}) {
  const s = await signIn();
  const res = await fetch(`${server()}/api/${V()}/sites/${s.siteId}/${rel}`, { headers: { 'x-tableau-auth': s.token, accept: raw ? '*/*' : 'application/json' } });
  if (!res.ok) throw new Error(`Tableau GET ${rel.replace(/\?.*/, '')} -> HTTP ${res.status}`);
  return raw ? Buffer.from(await res.arrayBuffer()) : res.json();
}

// Accepts a workbook name, a workbook contentUrl, or a /#/views/<wb>/<sheet> share URL.
export async function findWorkbook(ref) {
  const m = /\/views\/([^/?#]+)/.exec(ref);
  const filter = m ? `contentUrl:eq:${m[1]}` : `name:eq:${ref}`;
  const j = await tget(`workbooks?filter=${encodeURIComponent(filter)}`);
  const list = j.workbooks?.workbook || [];
  if (!list.length) throw new Error(`Tableau workbook '${ref}' not found on the site`);
  if (list.length > 1) throw new Error(`'${ref}' matches ${list.length} workbooks (different projects) — pass the /#/views/ URL instead`);
  return list[0];
}

export async function downloadWorkbook(ref, outDir) {
  const wb = await findWorkbook(ref);
  const buf = await tget(`workbooks/${wb.id}/content?includeExtract=false`, { raw: true });
  const dir = path.join(outDir, 'source');
  fs.mkdirSync(dir, { recursive: true });
  const p = path.join(dir, `${wb.name.replace(/[<>:"/\\|?*]/g, '_')}.${isZip(buf) ? 'twbx' : 'twb'}`);
  fs.writeFileSync(p, buf);
  fs.writeFileSync(path.join(dir, 'workbook.json'), JSON.stringify({ id: wb.id, name: wb.name, contentUrl: wb.contentUrl, project: wb.project?.name }, null, 2));
  return { buffer: buf, path: p, workbook: wb };
}

export async function workbookViews(wbId) {
  const j = await tget(`workbooks/${wbId}/views`);
  return j.views?.view || [];
}

export async function viewDataCsv(viewId) {
  return (await tget(`views/${viewId}/data?maxAge=1`, { raw: true })).toString('utf8');
}
