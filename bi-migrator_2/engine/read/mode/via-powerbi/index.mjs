// Mode (report JSON: export / fixture shape or the API shape with _embedded) -> bi-summary.json, through ATA's
// mode-to-powerbi converter.
//
//   const { summary, residue } = await modeToSummary(input, { sources, dialect, name, extract });
//
// `input`: a report .json, or a folder (an upload; searched recursively) holding report JSON(s) and optionally
// query result CSVs named <query token>.csv (output columns of SELECT * queries and column types). `sources` maps
// Mode data source ids (or "*") to warehouses, the same file as ATA's --sources; without it every query gets a
// connection gap. Each Mode query becomes a table running the same SQL; chart measures are plain aggregations.
// vendor/ = ATA/plugins/mode-to-powerbi/skills/mode-to-powerbi/scripts/lib/ (every .mjs, unchanged;
// powerbi/testkit.mjs left out).

import fs from 'node:fs';
import { convertMode } from './vendor/mode.mjs';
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
export function modeInputs(input) {
  if (!fs.existsSync(input)) throw new Error(`mode: ${input} not found`);
  if (!fs.statSync(input).isDirectory()) return [input];
  const files = filesUnder(input).filter((f) => /\.(json|csv)$/i.test(f));
  if (!files.some((f) => /\.json$/i.test(f))) throw new Error(`mode: no report .json under ${input}`);
  return files;
}

// as ATA's migrate.mjs: convert, then again under a file-safe name when the report name isn't one
async function convert(input, opts = {}) {
  const inputs = modeInputs(input);
  const o = { sources: opts.sources || {}, dialect: opts.dialect, name: opts.name && safeName(opts.name) };
  const res = await convertMode(inputs, o);
  if (!res.input?.reports?.length) throw new Error(`mode: no Mode report JSON (report + queries, or the API shape) in ${input}`);
  const name = safeName(res.name, 'Mode Migration');
  return name === res.name ? res : convertMode(inputs, { ...o, name });
}

export const spec = { tool: 'mode', language: 'sql', objectType: 'report', convert, columnSources: chartAggregations };

export const modeToSummary = (input, opts = {}) => ataToSummary(spec, input, opts);
