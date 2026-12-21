// GoodData Cloud / .CN declarative workspace layout (LDM + MAQL metrics + insights + dashboards) -> bi-summary.json,
// through ATA's gooddata-to-powerbi converter. sources maps GoodData data source ids (or "*") to warehouses.
//
//   const { summary, residue } = await gooddataToSummary(input, { sources, name, dialect, extract });
//
// `input`: an export file, a folder of export files, or an upload folder holding one (the converter reads
// only the top level of a folder, so the folders below `input` that hold export files are passed instead).
// `sources` is the same file as ATA's --sources. `dialect` is the SQL dialect the warehouse expressions use.
// vendor/ = ATA/plugins/gooddata-to-powerbi/skills/gooddata-to-powerbi/scripts/lib/ (unchanged; powerbi/testkit.mjs left out).

import fs from 'node:fs';
import path from 'node:path';
import { convertGoodData } from './vendor/gooddata.mjs';
import { safeName } from '../../../lib/powerbi/kit.mjs';
import { ataToSummary, filesUnder } from '../../via-powerbi-runner.mjs';

const EXPORT = /\.json$/i;

// the export paths under `input`: itself when it is a file or holds export files, else every folder below it that does
export function exportInputs(input) {
  if (!fs.statSync(input).isDirectory()) return [input];
  const has = (d) => fs.readdirSync(d).some((f) => EXPORT.test(f) && fs.statSync(path.join(d, f)).isFile());
  if (has(input)) return [input];
  const dirs = [...new Set(filesUnder(input).filter((f) => EXPORT.test(f)).map((f) => path.dirname(f)))];
  if (!dirs.length) throw new Error(`gooddata: no export files (${EXPORT}) under ${input}`);
  return dirs;
}

export const spec = {
  tool: 'gooddata', language: 'maql', objectType: 'workspace',
  // as ATA's migrate.mjs: a name that isn't a safe file name is cleaned and the conversion run again under it
  convert: async (input, opts) => {
    const inputs = exportInputs(input);
    const o = { sources: opts.sources || {}, dialect: opts.dialect, name: opts.name && safeName(opts.name) };
    const res = await convertGoodData(inputs, o);
    const name = safeName(res.name, 'GoodData Migration');
    return name === res.name ? res : convertGoodData(inputs, { ...o, name });
  },
};

export const gooddataToSummary = (input, opts = {}) => ataToSummary(spec, input, opts);
export const goodDataToSummary = gooddataToSummary;
