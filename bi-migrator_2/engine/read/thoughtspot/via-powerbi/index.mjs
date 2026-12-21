// ThoughtSpot (TML: model / worksheet + tables + liveboards / answers) -> bi-summary.json, through ATA's
// thoughtspot-to-powerbi converter.
//
//   const { summary, residue } = await thoughtspotToSummary(input, { sources, dialect, name, extract });
//
// `input`: a TML file or a folder (an upload, read recursively) holding the .tml / .yaml files or the JSON of
// /metadata/tml/export. Export the liveboard "with associated objects" so the table TMLs carry the warehouse
// db / schema / column types. `sources` maps ThoughtSpot connection names (or "*") to warehouses, the same file
// as ATA's --sources; without it the tables get a connection gap.
// Each ThoughtSpot formula is kept as source_expression ('thoughtspot formula'): PbiKit's measure log for
// aggregate formulas, the converter's formula table for row-level formulas (calculated columns).
// vendor/ = ATA/plugins/thoughtspot-to-powerbi/skills/thoughtspot-to-powerbi/scripts/lib/ (every .mjs, unchanged;
// powerbi/testkit.mjs left out).

import { convertThoughtSpot } from './vendor/thoughtspot.mjs';
import { safeName } from '../../../lib/powerbi/kit.mjs';
import { ataToSummary } from '../../via-powerbi-runner.mjs';

// 'Table|Column' -> the ThoughtSpot formula behind each row-level formula the converter made a calculated column
export function thoughtspotFormulas(res) {
  const out = {};
  for (const c of res.conv?.cols?.values() || []) {
    if (c?.f?.expr && c.out?.kind === 'column' && c.out.table && c.out.column) out[`${c.out.table}|${c.out.column}`] = String(c.f.expr);
  }
  return out;
}

// as ATA's migrate.mjs: convert, then again under a file-safe name when the liveboard name isn't one
async function convert(input, opts = {}) {
  const o = { sources: opts.sources || {}, dialect: opts.dialect, name: opts.name && safeName(opts.name) };
  const res = await convertThoughtSpot([input], o);
  const name = safeName(res.name, 'ThoughtSpot Migration');
  return name === res.name ? res : convertThoughtSpot([input], { ...o, name });
}

export const spec = {
  tool: 'thoughtspot', language: 'thoughtspot formula', objectType: 'liveboard',
  convert,
  columnSources: thoughtspotFormulas,
};

export const thoughtspotToSummary = (input, opts = {}) => ataToSummary(spec, input, opts);
