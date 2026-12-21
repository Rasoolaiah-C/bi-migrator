#!/usr/bin/env node
// Read the app's data connections from Qlik Cloud and write them to sources.json, so the
// converted Power BI model connects to the same database (Snowflake account, warehouse,
// database …). Exports redact connection strings; the Qlik Cloud API doesn't (no passwords).
//
//   QLIK_API_KEY=… node scripts/qlik-connections.mjs --app <export folder> --tenant <tenant URL> --out sources.json
//
// Keeps entries already in --out (a person's answer wins). Prints { found, missing, files }.
// Exit: 0 every database connection found · 4 some missing (ask the user) · 1 error · 2 usage.

import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from './lib/powerbi/args.mjs';
import { parseScript } from './lib/qvs.mjs';
import { fetchQlikConnections, sourcesFor } from './lib/qconn.mjs';

const a = parseArgs(process.argv.slice(2));
const tenant = a.tenant || process.env.QLIK_TENANT_URL;
const key = process.env.QLIK_API_KEY;
if (!a.app || !a.out || !tenant || !key) {
  console.error('usage: QLIK_API_KEY=… node scripts/qlik-connections.mjs --app <export folder> --tenant <https://tenant.qlikcloud.com> --out sources.json');
  process.exit(2);
}

try {
  const script = fs.readFileSync(path.join(a.app, 'script.qvs'), 'utf8');
  const used = parseScript(script).connections;
  const { list, spaces } = await fetchQlikConnections(tenant, key);
  const { found, missing, files } = sourcesFor(used, list, spaces);
  let current = {};
  try { current = JSON.parse(fs.readFileSync(a.out, 'utf8')); } catch { /* new file */ }
  const merged = { ...found, ...current };
  fs.writeFileSync(a.out, JSON.stringify(merged, null, 2));
  console.log(JSON.stringify({ used, found: Object.keys(found), missing, files, seen: list.length }, null, 2));
  process.exit(missing.length ? 4 : 0);
} catch (e) {
  console.error(`error: ${e.message}`);
  process.exit(1);
}
