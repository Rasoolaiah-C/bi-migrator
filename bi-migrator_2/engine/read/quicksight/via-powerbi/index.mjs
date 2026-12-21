// Amazon QuickSight (analysis / dashboard definitions + datasets) -> bi-summary.json, through ATA's
// quicksight-to-powerbi converter.
//
//   const { summary, residue } = await quicksightToSummary(input, { sources, name, dialect, extract });
//
// `input`: an export folder (or a single file, or an upload folder holding the export in sub-folders) with
// `aws quicksight describe-analysis-definition` / `describe-dashboard-definition` JSON, `describe-data-set`
// JSON for every dataset and optionally `describe-data-source` JSON. Every *.json under the folder is offered
// to the converter; anything else (sources.json, sample data) is ignored by it. `sources` maps QuickSight
// data source ids (or "*") to warehouses, the same file as ATA's --sources.
// Formula language: QuickSight calculated fields (vendored qsexpr.mjs). Pure Node: the AWS CLI is only used by
// ATA's live intake (migrate.mjs --qs-analysis), which this frontend does not do.
// vendor/ = ATA/plugins/quicksight-to-powerbi/skills/quicksight-to-powerbi/scripts/lib/ (unchanged; testkit.mjs left out).

import fs from 'node:fs';
import { convertQuickSight } from './vendor/quicksight.mjs';
import { ataToSummary, filesUnder } from '../../via-powerbi-runner.mjs';

const inputsOf = (input) => (fs.statSync(input).isDirectory() ? filesUnder(input).filter((f) => /\.json$/i.test(f)) : [input]);

export const spec = {
  tool: 'quicksight', language: 'quicksight', objectType: 'analysis',
  convert: (input, opts) => convertQuickSight(inputsOf(input), { sources: opts.sources || {}, dialect: opts.dialect, name: opts.name }),
  // row-level calculated fields become calculated columns, which PbiKit's measure log doesn't record: keep their QuickSight text
  columnSources: (res) => {
    const byDataset = new Map(); // dataset name -> Map(column -> expression)   (CreateColumnsOperation)
    for (const ds of res.input?.datasets?.values() || []) {
      const m = new Map();
      for (const lt of Object.values(ds.LogicalTableMap || {})) for (const op of lt.DataTransforms || []) for (const c of op.CreateColumnsOperation?.Columns || []) m.set(c.ColumnName, c.Expression);
      byDataset.set(ds.Name, m);
    }
    const byIdent = new Map(); // `${dataset identifier}|${name}` -> expression   (analysis calculated fields)
    for (const a of res.input?.analyses || []) for (const c of a.CalculatedFields || []) byIdent.set(`${c.DataSetIdentifier}|${c.Name}`, c.Expression);
    const out = {};
    for (const rec of res.conv?.tables?.values() || []) {
      if (!rec) continue;
      for (const [name, col] of rec.cols) { const e = byIdent.get(`${rec.ident}|${name}`) || byDataset.get(rec.name)?.get(name); if (e) out[`${rec.table}|${col}`] = e; }
    }
    return out;
  },
};

export const quicksightToSummary = (input, opts = {}) => ataToSummary(spec, input, opts);
