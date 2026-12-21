// Looker (LookML project + dashboards / Looks) -> bi-summary.json, through ATA's looker-to-powerbi converter.
//
//   const { summary, residue } = await lookerToSummary(input, { sources, name, extract });
//
// `input`: a LookML checkout (*.model.lkml, *.view.lkml, *.dashboard.lookml) or an upload folder holding one,
// plus any Looker API JSON (GET /dashboards/:id, /looks/:id) in the same folder. `sources` maps Looker
// connection names to warehouses (Looker exports carry no server details), the same file as ATA's --sources.
// vendor/ = ATA/plugins/looker-to-powerbi/skills/looker-to-powerbi/scripts/lib/ (unchanged; testkit.mjs left out).

import { convertLooker } from './vendor/looker.mjs';
import { ataToSummary } from '../../via-powerbi-runner.mjs';

export const spec = {
  tool: 'looker', language: 'lookml', objectType: 'dashboard',
  convert: (input, opts) => convertLooker([input], { sources: opts.sources || {}, dialect: opts.dialect, model: opts.model, name: opts.name }),
};

export const lookerToSummary = (input, opts = {}) => ataToSummary(spec, input, opts);
