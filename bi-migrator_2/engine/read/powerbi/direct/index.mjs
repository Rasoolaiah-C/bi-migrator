// Power BI project -> bi-summary.json, with no model call.
//
//   const { summary, residue } = powerbiToSummary(input, { name, extract });
//
// `input` is anything ATA's Power BI reader takes (lib/powerbi/pbi-read.mjs): a PBIP folder, a
// .SemanticModel / .Report folder, model.bim, a .pbit, or an extraction folder (model.bim + report-bundle.json),
// or a folder that holds one of those (an upload). A .pbix carries its model in a binary form: only its report
// is read, and the summary says so. DAX -> neutral is summary/daxlower.mjs; the rest is summary/pbimodel.mjs.

import fs from 'node:fs';
import path from 'node:path';
import { readPowerBi } from '../../../lib/powerbi/pbi-read.mjs';
import { pbiToSummary } from '../../../summary/pbimodel.mjs';

export function findPowerBiInput(input) {
  const p = path.resolve(input);
  if (!fs.existsSync(p)) throw new Error(`${input} not found`);
  if (!fs.statSync(p).isDirectory()) return p;
  const kids = fs.readdirSync(p);
  if (kids.some((k) => /\.(SemanticModel|Report)$/i.test(k) || /\.bim$/i.test(k) || k === 'report-bundle.json') || /\.(SemanticModel|Report)$/i.test(p)) return p;
  // an upload folder: prefer a project folder, then a template, then a .pbix (report only)
  for (const re of [/\.pbip$/i, /\.pbit$/i, /\.bim$/i, /\.pbix$/i]) {
    const hit = walk(p).find((f) => re.test(f));
    if (hit) return re.source.includes('pbip') ? path.dirname(hit) : hit;
  }
  const sub = kids.map((k) => path.join(p, k)).find((d) => fs.statSync(d).isDirectory() && fs.readdirSync(d).some((k) => /\.(SemanticModel|Report)$/i.test(k)));
  if (sub) return sub;
  throw new Error(`${input}: no Power BI project, .pbit, model.bim or .pbix found`);
}

function walk(dir, depth = 0, out = []) {
  if (depth > 4) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const f = path.join(dir, e.name);
    if (e.isDirectory()) { if (!/^(node_modules|\.git)$/.test(e.name)) walk(f, depth + 1, out); } else out.push(f);
  }
  return out;
}

export function powerbiToSummary(input, { name, extract } = {}) {
  const src = findPowerBiInput(input);
  const pbi = readPowerBi(src);
  pbi.path = src;
  return pbiToSummary(pbi, { tool: 'powerbi', language: 'dax', objectType: 'report', name, extract });
}
