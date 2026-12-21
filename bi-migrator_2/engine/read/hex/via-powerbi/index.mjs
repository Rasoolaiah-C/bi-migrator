// Hex (project YAML export) -> bi-summary.json, through ATA's hex-to-powerbi converter.
//
//   const { summary, residue } = await hexToSummary(input, { sources, dialect, name, extract });
//
// `input`: a project .yaml (Hex: ... -> Export -> YAML), or a folder (an upload; searched recursively) holding it
// and optionally SQL cell results named <dataframe>.csv (output columns of SELECT *, column types). `sources` maps
// Hex data connection ids (or "*") to warehouses, the same file as ATA's --sources. Each SQL cell becomes a table
// running the same SQL; charts / metric cells are plain aggregations. Python cells are not converted.
// vendor/ = ATA/plugins/hex-to-powerbi/skills/hex-to-powerbi/scripts/lib/ (every .mjs, unchanged;
// powerbi/testkit.mjs left out).

import fs from 'node:fs';
import { convertHex } from './vendor/hex.mjs';
import { safeName } from '../../../lib/powerbi/kit.mjs';
import { ataToSummary, filesUnder } from '../../via-powerbi-runner.mjs';

// 'Table|Measure' -> the chart aggregation each plain measure stands for, written as SQL over the query's output
// column (SUM(amount), COUNT(DISTINCT id), COUNT(*)): these measures are chart settings, not expressions, so PbiKit
// logs no source for them. Anything that isn't a single-column aggregation keeps its DAX as the source.
const AGG_SQL = { SUM: 'SUM', AVERAGE: 'AVG', MIN: 'MIN', MAX: 'MAX', COUNT: 'COUNT', COUNTA: 'COUNT', MEDIAN: 'MEDIAN', 'STDEV.S': 'STDDEV_SAMP', 'VAR.S': 'VAR_SAMP' };
const sqlId = (s) => (/^[A-Za-z_][A-Za-z0-9_]*$/.test(s) ? s : `"${s.replace(/"/g, '""')}"`);
export function chartAggregations(res) {
  const out = {};
  for (const m of res.measures || []) {
    if (m.source) continue;
    const dax = String(m.dax || '').trim();
    let x;
    if ((x = /^COUNTROWS\('(?:[^']|'')+'\)$/.exec(dax))) out[`${m.table}|${m.name}`] = 'COUNT(*)';
    else if ((x = /^(DISTINCTCOUNTNOBLANK|DISTINCTCOUNT)\('(?:[^']|'')+'\[((?:[^\]]|\]\])+)\]\)$/.exec(dax))) out[`${m.table}|${m.name}`] = `COUNT(DISTINCT ${sqlId(x[2].replace(/]]/g, ']'))})`;
    else if ((x = /^([A-Z.]+)\('(?:[^']|'')+'\[((?:[^\]]|\]\])+)\]\)$/.exec(dax)) && AGG_SQL[x[1]]) out[`${m.table}|${m.name}`] = `${AGG_SQL[x[1]]}(${sqlId(x[2].replace(/]]/g, ']'))})`;
  }
  return out;
}

// ATA reads one folder level; an upload may nest the export, so hand it the files themselves
export function hexInputs(input) {
  if (!fs.existsSync(input)) throw new Error(`hex: ${input} not found`);
  if (!fs.statSync(input).isDirectory()) return [input];
  const files = filesUnder(input).filter((f) => /\.(ya?ml|csv)$/i.test(f));
  if (!files.some((f) => /\.ya?ml$/i.test(f))) throw new Error(`hex: no project .yaml under ${input}`);
  return files;
}

// as ATA's migrate.mjs: convert, then again under a file-safe name when the project title isn't one
async function convert(input, opts = {}) {
  const inputs = hexInputs(input);
  const o = { sources: opts.sources || {}, dialect: opts.dialect, name: opts.name && safeName(opts.name) };
  const res = await convertHex(inputs, o);
  if (!res.input?.projects?.length) throw new Error(`hex: no Hex project YAML (with cells) in ${input}`);
  const name = safeName(res.name, 'Hex Migration');
  return name === res.name ? res : convertHex(inputs, { ...o, name });
}

export const spec = { tool: 'hex', language: 'sql', objectType: 'project', convert, columnSources: chartAggregations };

export const hexToSummary = (input, opts = {}) => ataToSummary(spec, input, opts);
