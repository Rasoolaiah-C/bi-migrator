// Any ATA `<source>-to-powerbi` converter as a compiler frontend.
//
// ATA's converters already do the hard source-side work (reading the export, the source tool's
// formula language, joins, layout) and hand their result to one Power BI builder (PbiKit). BI Migrator
// reads that result back as a model + report (vendor/ata-powerbi/pbi-read.mjs) and lowers it to the
// hub's neutral summary (core/pbimodel.mjs + core/daxlower.mjs). The source tool's own expression for
// every measure is kept as source_expression (PbiKit's measure log), the converter's gaps become summary
// gaps, and a converter placeholder (BLANK()) becomes an unresolved item for the fallback lane.
//
//   const { summary, residue } = await ataToSummary(spec, input, { sources, name, extract });
//   spec = { tool: 'looker', language: 'lookml', objectType: 'dashboard', convert: async (input, opts) => res }
//
// The converter code under frontends/<tool>/vendor/ is ATA's, copied unchanged (see compile/README.md).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readPowerBi } from '../../vendor/ata-powerbi/pbi-read.mjs';
import { pbiToSummary } from '../../core/pbimodel.mjs';

export async function ataToSummary(spec, input, opts = {}) {
  const res = await spec.convert(path.resolve(input), opts);
  if (!res?.files) throw new Error(`${spec.tool}: the converter returned no project files`);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `bim-${spec.tool}-`));
  try {
    for (const [rel, content] of Object.entries(res.files)) {
      const f = path.join(tmp, rel);
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, typeof content === 'string' ? content : JSON.stringify(content, null, 2));
    }
    const pbi = readPowerBi(tmp);
    pbi.path = path.resolve(input);
    const measureSources = new Map();
    for (const m of res.measures || []) if (m.source) measureSources.set(`${m.table}|${m.name}`, String(m.source));
    for (const [k, v] of Object.entries(spec.columnSources?.(res) || {})) measureSources.set(k, v);
    return pbiToSummary(pbi, {
      tool: spec.tool, language: spec.language, objectType: spec.objectType || 'report',
      name: opts.name || res.name, measureSources, toolGaps: res.gaps || [], warnings: res.warnings || [], extract: opts.extract,
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// files under `dir` (depth-limited) — for frontends that look for their inputs in an upload folder
export function filesUnder(dir, depth = 5, out = []) {
  if (!fs.existsSync(dir)) return out;
  if (!fs.statSync(dir).isDirectory()) return [dir];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const f = path.join(dir, e.name);
    if (e.isDirectory()) { if (depth > 0 && !/^(node_modules|\.git|__pycache__)$/.test(e.name)) filesUnder(f, depth - 1, out); } else out.push(f);
  }
  return out;
}
