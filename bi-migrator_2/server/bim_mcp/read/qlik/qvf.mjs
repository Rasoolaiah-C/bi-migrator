// Read a Qlik Sense app file (.qvf) without Qlik, and write it out as the folder that
// `qlik app unbuild` / `corectl unbuild` would produce. The Qlik converters read that folder.
//
// A .qvf keeps its app definition (load script, sheets and charts, master items, variables,
// connections) as zlib-compressed JSON blocks next to the binary data tables. The JSON
// blocks become the unbuild folder. The loaded data tables are read by qvfdata.mjs: each
// table the script loads from a plain .csv/.txt file is written back as that file in
// <out>/data/, the way the script reads it (delimiter, encoding), so the report can read it.
// If the tables can't be read (a count or size doesn't line up), nothing is written and the
// migration reads the data from its original source (the "Connect your data" step).
// Data Manager geo lookups are dropped from the script (dropGeoLookups).
//
//   <out>/corectl.yml  script.qvs  app-properties.json  connections.yml
//   <out>/dimensions.json  measures.json  variables.json  objects/<id>.json
//   <out>/data/<file>  the rebuilt data files (when the tables could be read)

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { writeDataFiles, dropGeoLookups } from './qvfdata.mjs';

const ZHEAD = new Set([0x01, 0x5e, 0x9c, 0xda]);

// every JSON block in the file
export function qvfBlocks(buf) {
  const out = [];
  for (let i = 0; i < buf.length - 2; i++) {
    if (buf[i] !== 0x78 || !ZHEAD.has(buf[i + 1])) continue;
    // peek at the first bytes cheaply; only JSON blocks are inflated in full
    let head;
    try { head = zlib.inflateSync(buf.subarray(i, i + 96), { finishFlush: zlib.constants.Z_SYNC_FLUSH }); } catch { continue; }
    if (head[0] !== 0x7b) continue; // '{'
    let text;
    try { text = zlib.inflateSync(buf.subarray(i), { finishFlush: zlib.constants.Z_SYNC_FLUSH }).toString('utf8').replace(/\0+$/, ''); } catch { continue; }
    try { out.push(JSON.parse(text)); } catch { /* a block that isn't whole JSON */ }
  }
  return out;
}

const typeOf = (b) => b.qMetaData?.qType || b.qInfo?.qType || b.qId || (b.qScript !== undefined ? 'script' : b.qTitle !== undefined ? 'app' : null);

const connType = (c) => {
  const t = `${c.typeName || ''} ${c.connectorDisplayName || ''} ${c.connectionString || ''}`.toLowerCase();
  if (/datafiles|folder/.test(t)) return 'folder';
  for (const k of ['snowflake', 'bigquery', 'databricks', 'redshift', 'postgres', 'mysql', 'oracle', 'teradata']) if (t.includes(k)) return k;
  if (/sqlserver|sql server|mssql/.test(t)) return 'sqlserver';
  return (c.typeName || 'unknown').replace(/\.exe$/i, '');
};
const yamlStr = (s) => `'${String(s).replace(/'/g, "''")}'`;

export function qvfToUnbuild(qvfPath, outDir) {
  const buf = fs.readFileSync(qvfPath);
  const blocks = qvfBlocks(buf);
  const notes = [];
  const by = (t) => blocks.filter((b) => typeOf(b) === t);
  const script = by('script')[0]?.qScript;
  if (!script && !by('sheet').length) {
    throw Object.assign(new Error('This .qvf has no load script or sheets that can be read. It may be encrypted, or not a Qlik Sense app file. Export it with `qlik app unbuild` instead.'), { userFacing: true });
  }
  fs.mkdirSync(path.join(outDir, 'objects'), { recursive: true });
  const w = (name, data) => fs.writeFileSync(path.join(outDir, name), typeof data === 'string' ? data : JSON.stringify(data, null, 2));

  const app = by('app')[0] || {};
  const title = app.qTitle || path.basename(qvfPath).replace(/\.qvf$/i, '');
  w('app-properties.json', { qTitle: title, ...(app.qDescription ? { description: app.qDescription } : {}) });
  w('script.qvs', dropGeoLookups(script || '', notes));

  // connections from the data load model (connection strings stay out, as in an unbuild export)
  const conns = {};
  for (const lm of by('LoadModel')) {
    for (const c of Object.values(lm.qRoot?.qProperty?.connectionMetaDataModels || {})) if (c?.name) conns[c.name] = connType(c);
  }
  for (const m of script?.matchAll(/lib:\/\/([^/'"\]]+)/g) || []) if (!conns[m[1]]) conns[m[1]] = 'folder';
  w('connections.yml', `connections:\n${Object.entries(conns).map(([n, t]) => `  ${yamlStr(n)}:\n    type: ${t}\n    connectionstring: redacted\n`).join('')}`);

  const dims = by('dimension').map((b) => ({ qInfo: b.qInfo, qDim: b.qDim, qMetaDef: b.qMetaDef }));
  const measures = by('measure').map((b) => ({ qInfo: b.qInfo, qMeasure: b.qMeasure, qMetaDef: b.qMetaDef }));
  w('dimensions.json', dims);
  w('measures.json', measures);

  // user-defined variables (script-created ones are in the load script already)
  const vars = [];
  for (const b of by('qvapp_variablelist')) for (const e of b.qEntryList || []) {
    const p = e.qProperties || {};
    if (p.qName && !e.qIsScriptCreated && !p.qIsReserved) vars.push({ qName: p.qName, qDefinition: p.qDefinition ?? '', ...(p.qComment ? { qComment: p.qComment } : {}) });
  }
  w('variables.json', vars);

  // sheets and master visualizations, each with its charts as children
  const sheets = [];
  for (const b of [...by('sheet'), ...by('masterobject')]) {
    const root = b.qRoot;
    const id = root?.qProperty?.qInfo?.qId;
    if (!id) continue;
    w(path.join('objects', `${String(id).replace(/[^\w.-]/g, '_')}.json`), { qProperty: root.qProperty, qChildren: root.qChildren || [] });
    if (typeOf(b) === 'sheet') sheets.push(root.qProperty.qMetaDef?.title || id);
  }
  // the loaded data, rebuilt as the files the script reads (lib/qvfdata.mjs)
  const dataFolder = writeDataFiles(buf, script || '', by('LoadModel')[0], outDir, notes);
  w('corectl.yml', 'script: script.qvs\nconnections: connections.yml\ndimensions: dimensions.json\nmeasures: measures.json\nvariables: variables.json\nobjects: objects/*.json\napp-properties: app-properties.json\n');
  return { title, sheets, dimensions: dims.length, measures: measures.length, variables: vars.length, connections: Object.keys(conns), dataFolder, notes };
}

// before a first run: turn every uploaded .qvf into an unbuild folder beside it
export function unpackQvfs(dir, log) {
  const found = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.qvf$/i.test(e.name)) found.push(p);
    }
  };
  walk(dir);
  return found.map((p) => {
    const out = path.join(path.dirname(p), path.basename(p).replace(/\.qvf$/i, ''));
    const r = qvfToUnbuild(p, out);
    log?.(`read ${path.basename(p)}: ${r.sheets.length} sheet(s), ${r.dimensions} master dimension(s), ${r.measures} master measure(s), ${r.variables} variable(s); written as an unbuild folder`);
    for (const n of r.notes) log?.(`  ${n}`);
    return r;
  });
}
