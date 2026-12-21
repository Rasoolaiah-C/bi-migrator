// Tableau (.twb / .twbx workbook) -> bi-summary.json, through ATA's tableau-to-powerbi converter.
//
//   const { summary, residue } = await tableauToSummary(input, { name, extract, workbook });
//
// `input`: a .twb or .twbx file, or a folder (an upload) holding exactly one (pick one with `opts.workbook`,
// a file name or path, when there are several). The converter reads connection details from the workbook
// itself, so there is no --sources file. Extracts (.hyper) and published datasources are reported as gaps.
// Each Tableau calculation's own formula is kept as source_expression (source_language 'tableau'): the
// converter writes it into the description of the measure / calculated column it produced.
// vendor/ = ATA/plugins/tableau-to-powerbi/skills/tableau-to-powerbi/scripts/lib/ (every .mjs, unchanged).

import fs from 'node:fs';
import path from 'node:path';
import { workbookXmlFromBuffer } from '../../../lib/powerbi/zip.mjs';
import { convertWorkbook } from './vendor/convert.mjs';
import { ataToSummary, filesUnder } from '../../via-powerbi-runner.mjs';

const WORKBOOK = /\.twbx?$/i;
// same as ATA's migrate.mjs
const safeName = (s) => String(s).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim().slice(0, 100) || 'Tableau Migration';

export function findWorkbook(input, pick) {
  if (!fs.existsSync(input)) throw new Error(`tableau: ${input} not found`);
  if (!fs.statSync(input).isDirectory()) {
    if (!WORKBOOK.test(input)) throw new Error(`tableau: ${input} is not a .twb or .twbx workbook`);
    return input;
  }
  let found = filesUnder(input).filter((f) => WORKBOOK.test(f));
  if (pick) found = found.filter((f) => f === path.resolve(pick) || path.basename(f) === pick || path.basename(f).replace(WORKBOOK, '') === pick);
  if (!found.length) throw new Error(`tableau: no ${pick ? `workbook matching "${pick}"` : '.twb or .twbx workbook'} under ${input}`);
  if (found.length > 1) throw new Error(`tableau: ${found.length} workbooks under ${input} (${found.map((f) => path.basename(f)).join(', ')}); choose one with the workbook option`);
  return found[0];
}

// 'Table|Name' -> the Tableau formula, from the descriptions the converter writes:
//   "Tableau: <formula>"  (translated)   ·   "UNTRANSLATED Tableau calc — <reason>. Original: <formula>"  (placeholder)
export function tableauFormulas(res) {
  const out = {};
  for (const t of res.tmsl?.model?.tables || []) {
    for (const x of [...(t.measures || []), ...(t.columns || []).filter((c) => c.type === 'calculated')]) {
      const d = String(x.description || '');
      let f = null;
      if (d.startsWith('Tableau: ')) f = d.slice('Tableau: '.length);
      else if (d.startsWith('UNTRANSLATED Tableau calc')) { const i = d.indexOf('. Original: '); if (i >= 0) f = d.slice(i + '. Original: '.length); }
      if (f && f.trim()) out[`${t.name}|${x.name}`] = f;
    }
  }
  return out;
}

export const spec = {
  tool: 'tableau', language: 'tableau', objectType: 'workbook',
  convert: (input, opts = {}) => {
    const file = findWorkbook(input, opts.workbook);
    const xml = workbookXmlFromBuffer(fs.readFileSync(file));
    return convertWorkbook(xml, { name: safeName(opts.name || path.basename(file).replace(WORKBOOK, '')) });
  },
  columnSources: tableauFormulas,
};

export const tableauToSummary = (input, opts = {}) => ataToSummary(spec, input, opts);
