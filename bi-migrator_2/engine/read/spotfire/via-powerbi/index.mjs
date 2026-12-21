// Spotfire analysis (neutral manifest from the Spotfire manifest exporter + its source map) -> bi-summary.json,
// through ATA's spotfire-to-powerbi converter. sources gives the warehouse connection (the source map names the tables).
//
//   const { summary, residue } = await spotfireToSummary(input, { sources, name, dialect, extract });
//
// `input`: an export file, a folder of export files, or an upload folder holding one (the converter reads
// only the top level of a folder, so the folders below `input` that hold export files are passed instead).
// `sources` is the same file as ATA's --sources. `dialect` is the SQL dialect the warehouse expressions use.
// vendor/ = ATA/plugins/spotfire-to-powerbi/skills/spotfire-to-powerbi/scripts/lib/ (unchanged; powerbi/testkit.mjs left out).

import fs from 'node:fs';
import path from 'node:path';
import { convertSpotfire } from './vendor/spotfire.mjs';
import { safeName } from '../../../lib/powerbi/kit.mjs';
import { ataToSummary, filesUnder } from '../../via-powerbi-runner.mjs';

const EXPORT = /\.json$/i;

// the export paths under `input`: itself when it is a file or holds export files, else every folder below it that does
export function exportInputs(input) {
  if (!fs.statSync(input).isDirectory()) return [input];
  const has = (d) => fs.readdirSync(d).some((f) => EXPORT.test(f) && fs.statSync(path.join(d, f)).isFile());
  if (has(input)) return [input];
  const dirs = [...new Set(filesUnder(input).filter((f) => EXPORT.test(f)).map((f) => path.dirname(f)))];
  if (!dirs.length) throw new Error(`spotfire: no export files (${EXPORT}) under ${input}`);
  return dirs;
}

export const spec = {
  tool: 'spotfire', language: 'spotfire', objectType: 'analysis',
  // as ATA's migrate.mjs: a name that isn't a safe file name is cleaned and the conversion run again under it
  convert: async (input, opts) => {
    const inputs = exportInputs(input);
    const o = { sources: opts.sources || {}, dialect: opts.dialect, name: opts.name && safeName(opts.name) };
    const res = await convertSpotfire(inputs, o);
    const name = safeName(res.name, 'Spotfire Migration');
    return name === res.name ? res : convertSpotfire(inputs, { ...o, name });
  },
};

export const spotfireToSummary = (input, opts = {}) => ataToSummary(spec, input, opts);
