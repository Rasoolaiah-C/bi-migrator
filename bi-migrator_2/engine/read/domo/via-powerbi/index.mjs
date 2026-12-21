// Domo (discovery folder / raw card definitions) -> bi-summary.json, through ATA's domo-to-powerbi converter.
//
//   const { summary, residue } = await domoToSummary(input, { sources, name, extract });
//
// `input`: a Domo discovery folder (cards.json, pages.json, beast-modes.json, datasets.json, dm-spec.json)
// and / or raw card definitions (/api/content/v3 card JSON with "definition") and page stacks; a single file;
// or an upload folder holding such a folder. Every *.json under the folder is offered to the converter (it
// recognises the discovery files by name, the raw ones by shape). DataSets live inside Domo, so `sources`
// maps each DataSet id to its landed copy ({ class, server, ..., schema, table } or { csv }), the same file as
// ATA's --sources; without it the tables have no source.
// Formula language: Beast Mode (SQL-like). Pure Node: no external runtime.
// vendor/ = ATA/plugins/domo-to-powerbi/skills/domo-to-powerbi/scripts/lib/ (unchanged; testkit.mjs left out).

import fs from 'node:fs';
import { convertDomo } from './vendor/domo.mjs';
import { ataToSummary, filesUnder } from '../../via-powerbi-runner.mjs';

const inputsOf = (input) => (fs.statSync(input).isDirectory() ? filesUnder(input).filter((f) => /\.json$/i.test(f)) : [input]);

export const spec = {
  tool: 'domo', language: 'beast mode', objectType: 'page',
  convert: (input, opts) => convertDomo(inputsOf(input), { sources: opts.sources || {}, name: opts.name }),
  // row-level Beast Modes become calculated columns, which PbiKit's measure log doesn't record: keep their Beast Mode text
  columnSources: (res) => {
    const out = {};
    for (const rec of res.conv?.tables?.values() || []) {
      if (!rec) continue;
      for (const [name, col] of rec.cols) { const b = res.conv.beast.get(name); if (b && (b.sql || b.formula)) out[`${rec.table}|${col}`] = b.sql || b.formula; }
    }
    return out;
  },
};

export const domoToSummary = (input, opts = {}) => ataToSummary(spec, input, opts);
