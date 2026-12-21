// Metabase (dashboards / questions as API JSON) -> bi-summary.json, through ATA's metabase-to-powerbi converter.
//
//   const { summary, residue } = await metabaseToSummary(input, { sources, name, dialect, extract });
//
// `input`: an export folder (or a single file, or an upload folder holding the export in sub-folders) with
// database metadata (GET /api/database/:id/metadata), dashboards (/api/dashboard/:id) and cards
// (/api/card/:id) as JSON. Every *.json under the folder is offered to the converter; files that are none of
// those (sources.json, sample data) are ignored by it. `sources` maps Metabase database ids (or "*") to
// warehouses, the same file as ATA's --sources: without it the tables have no warehouse connection.
// Formula language: MBQL (legacy and pMBQL, normalised by the vendored pmbql-normalize.mjs); native SQL
// questions become SQL tables. Pure Node: no external runtime.
// vendor/ = ATA/plugins/metabase-to-powerbi/skills/metabase-to-powerbi/scripts/lib/ (unchanged; testkit.mjs left out).

import fs from 'node:fs';
import { convertMetabase } from './vendor/metabase.mjs';
import { ataToSummary, filesUnder } from '../../via-powerbi-runner.mjs';

const inputsOf = (input) => (fs.statSync(input).isDirectory() ? filesUnder(input).filter((f) => /\.json$/i.test(f)) : [input]);

export const spec = {
  tool: 'metabase', language: 'mbql', objectType: 'dashboard',
  convert: (input, opts) => convertMetabase(inputsOf(input), { sources: opts.sources || {}, dialect: opts.dialect, name: opts.name }),
  // custom expressions become calculated columns, which PbiKit's measure log doesn't record: keep their MBQL clause.
  // (ATA logs no source for Metabase aggregations either, so metrics keep the DAX as source_expression.)
  columnSources: (res) => {
    const out = {};
    for (const [key, col] of res.conv?.exprCols || []) {
      const [table, kind, name] = key.split('|');
      if (kind !== 'expr') continue;
      const card = [...res.input.cards.values()].find((c) => c.dataset_query?.query?.expressions?.[name]);
      if (card) out[`${table}|${col}`] = JSON.stringify(card.dataset_query.query.expressions[name]);
    }
    return out;
  },
};

export const metabaseToSummary = (input, opts = {}) => ataToSummary(spec, input, opts);
