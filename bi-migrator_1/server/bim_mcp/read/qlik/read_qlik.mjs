// bim-read shim: read a Qlik app export with the read-qlik skill's own modules and print JSON.
//
//   node read_qlik.mjs <export folder> <skill lib folder>
//
// <skill lib folder> holds the skill's qdisc.mjs and qvs.mjs, in BIM_Agents (the runnable
// pairs/qlik-to-powerbi/scripts/lib, or qlik/read-qlik/components/qlik-to-powerbi/scripts/lib).
// They are imported from there at run time, so editing the skill changes what is read.
// Reads files only; never connects to Qlik.
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [dir, lib] = process.argv.slice(2);
if (!dir || !lib) {
  process.stderr.write('usage: node read_qlik.mjs <export folder> <skill lib folder>\n');
  process.exit(2);
}
try {
  const { readQlikApp } = await import(pathToFileURL(path.join(lib, 'qdisc.mjs')).href);
  const { parseScript } = await import(pathToFileURL(path.join(lib, 'qvs.mjs')).href);
  const ir = readQlikApp(dir);
  const s = parseScript(ir.script || '');
  const script = {
    ...s,
    connections: [...s.connections],
    tables: s.tables.map(({ sig, ...t }) => t), // eslint-disable-line no-unused-vars
  };
  process.stdout.write(JSON.stringify({ ir, script }));
} catch (e) {
  process.stdout.write(JSON.stringify({ error: String(e && e.message ? e.message : e) }));
  process.exit(1);
}
