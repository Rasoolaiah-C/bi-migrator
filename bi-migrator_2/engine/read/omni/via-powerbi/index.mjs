// Omni (model files + dashboard document exports) -> bi-summary.json, through ATA's omni-to-powerbi converter.
//
//   const { summary, residue } = await omniToSummary(input, { sources, dialect, name, extract });
//
// `input`: a folder (read recursively) holding the Omni model (*.view, *.topic, relationships.yaml, model.yaml —
// a Git-synced model repo or the /models/:id/yaml JSON) and the dashboard exports
// (/api/unstable/documents/:id/export JSON) — ATA's --model and --dashboards in one folder. `sources` maps the
// Omni connection (or "*") to a warehouse, the same file as ATA's --sources; Omni exports carry no server details.
// Each measure's Omni SQL is kept as source_expression ('omni sql'): PbiKit's measure log for measures, the view
// definition for dimensions the converter had to compute in DAX (calculated columns).
// vendor/ = ATA/plugins/omni-to-powerbi/skills/omni-to-powerbi/scripts/lib/ (every .mjs, unchanged;
// powerbi/testkit.mjs left out).

import { convertOmni } from './vendor/omni.mjs';
import { safeName } from '../../../lib/powerbi/kit.mjs';
import { ataToSummary } from '../../via-powerbi-runner.mjs';

// 'Table|Column' -> the Omni dimension SQL behind each dimension that became a calculated column
export function omniDimensionSql(res) {
  const out = {};
  const calc = new Set();
  for (const t of res.tmsl?.model?.tables || []) for (const c of t.columns || []) if (c.type === 'calculated') calc.add(`${t.name}|${c.name}`);
  for (const cv of res.conv?.views?.values() || []) {
    for (const [dn, d] of Object.entries(cv.def?.dimensions || {})) {
      const f = cv.fields?.get(dn);
      const key = f?.kind === 'column' && `${f.table}|${f.column}`;
      if (key && d?.sql && calc.has(key)) out[key] = String(d.sql);
    }
  }
  return out;
}

// as ATA's migrate.mjs: convert, then again under a file-safe name when the dashboard name isn't one
async function convert(input, opts = {}) {
  const o = { sources: opts.sources || {}, dialect: opts.dialect, name: opts.name && safeName(opts.name) };
  const res = await convertOmni([input], o);
  const name = safeName(res.name, 'Omni Migration');
  return name === res.name ? res : convertOmni([input], { ...o, name });
}

export const spec = {
  tool: 'omni', language: 'omni sql', objectType: 'dashboard',
  convert,
  columnSources: omniDimensionSql,
};

export const omniToSummary = (input, opts = {}) => ataToSummary(spec, input, opts);
