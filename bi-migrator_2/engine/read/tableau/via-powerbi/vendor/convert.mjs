// End-to-end conversion: Tableau workbook XML -> PBIP files + reports.

import { parseWorkbook, parseShelf } from '../../../../../skills/read/read-tableau/scripts/lib/twb.mjs';
import { ModelBuilder } from './model.mjs';
import { buildReport } from './report.mjs';
import { pbipFiles } from '../../../../lib/powerbi/pbip.mjs';

function tableCalcAddressing(ir, model) {
  for (const ws of ir.worksheets) {
    const refs = [...ws.rows, ...ws.cols, ...Object.values(ws.encodings).flat()].filter((r) => r && !r.special);
    // only dimension-shaped refs: binding a measure ref here would translate a table calc
    // before its addressing is recorded
    const DIM_DERIVS = /^(none|attr|yr|qr|mn|dy|wk|wd|hr|tyr|tqr|tmn|twk|tdy|mdy|my|qy)$/;
    const dimsOf = (shelf) => shelf
      .filter((r) => r && !r.special && (r.derivations || ['none']).every((d) => DIM_DERIVS.test(d)))
      .map((r) => model.bindRef(r))
      .filter((b) => b && !b.gap && b.role === 'dimension')
      .map((b) => ({ table: b.table, column: b.column }));
    for (const r of refs) {
      const res = model.resolveIn(r.ds, r.field);
      if (res?.kind !== 'calc' || !model.isTableCalc(res.id)) continue;
      // "Compute using": the addressing dims. Dims NOT addressed stay as partitions — the visual's
      // filter context on them is left in place by ALLSELECTED(<addressing cols>), which partitions for free.
      const inst = ws.dependencies[r.ds]?.instances.find((i) => i.column === r.field && i.tableCalc);
      const calcDef = model.calcById(res.id);
      const tc = inst?.tableCalc || {};
      const type = tc['ordering-type'] || calcDef?.tableCalcOrdering;
      let dims = null;
      if (tc['ordering-field']) {
        const of = parseShelf(tc['ordering-field'])[0];
        dims = of ? dimsOf([of]) : null;
      }
      if (!dims?.length) {
        if (type === 'Rows') dims = dimsOf(ws.rows);
        else if (type === 'Columns') dims = dimsOf(ws.cols);
        else {
          // Tableau default: Table (across) — column dims; Table (down) when no column dims
          dims = dimsOf(ws.cols);
          if (!dims.length) dims = dimsOf(ws.rows);
        }
      }
      if (dims.length) model.setAddressing(res.id, dims);
    }
  }
}

export function convertWorkbook(xmlText, { name = 'Tableau Migration' } = {}) {
  const ir = parseWorkbook(xmlText);
  const model = new ModelBuilder(ir);
  model.prepare();
  tableCalcAddressing(ir, model);
  model.translateAll();
  const report = buildReport(ir, model, model.gaps, model.warnings);
  const tmsl = model.toTmsl(name);
  const files = pbipFiles(name, tmsl, report);

  const tables = tmsl.model.tables;
  const summary = {
    name,
    datasources: ir.datasources.length,
    tables: tables.filter((t) => t.partitions[0].source.type === 'm').length,
    parameterTables: tables.filter((t) => t.partitions[0].source.type === 'calculated').length,
    columns: tables.reduce((s, t) => s + t.columns.filter((c) => !c.type).length, 0),
    calculatedColumns: tables.reduce((s, t) => s + t.columns.filter((c) => c.type === 'calculated').length, 0),
    measures: tables.reduce((s, t) => s + (t.measures?.length || 0), 0),
    relationships: tmsl.model.relationships.length,
    calcFields: [...model.ds.values()].reduce((s, d) => s + d.calcs.size, 0),
    untranslatedCalcs: model.gaps.filter((g) => g.kind === 'calc').length,
    pages: report.pages.length,
    visuals: report.pages.reduce((s, p) => s + p.visuals.length, 0),
    worksheets: ir.worksheets.length,
    dashboards: ir.dashboards.length,
    gaps: model.gaps.length,
    warnings: model.warnings.length,
  };
  return { ir, tmsl, report, files, summary, gaps: model.gaps, warnings: [...new Set(model.warnings)], parityPlan: report.parityPlan };
}

export function migrationReportMd(res, source) {
  const s = res.summary;
  const lines = [
    `# Tableau → Power BI migration report: ${s.name}`,
    '',
    `Source: \`${source}\``,
    '',
    '## Summary',
    '',
    '| Item | Count |', '|---|---|',
    ...Object.entries(s).filter(([k]) => k !== 'name').map(([k, v]) => `| ${k} | ${v} |`),
    '',
    '## Gaps (not converted; fix by hand)',
    '',
  ];
  if (!res.gaps.length) lines.push('None.');
  else {
    lines.push('| Kind | Where | Detail | Original |', '|---|---|---|---|');
    for (const g of res.gaps) {
      const where = [g.datasource, g.worksheet, g.dashboard, g.table, g.field].filter(Boolean).join(' / ');
      lines.push(`| ${g.kind} | ${esc(where)} | ${esc(g.detail)} | ${g.formula ? '`' + esc(g.formula) + '`' : ''} |`);
    }
  }
  lines.push('', '## Warnings (converted; verify with parity)', '');
  if (!res.warnings.length) lines.push('None.');
  else for (const w of res.warnings) lines.push(`- ${w}`);
  lines.push('', '## Next steps', '',
    '1. Open the `.pbip` in Power BI Desktop and sign in to each data source (Transform data → Data source settings).',
    '2. Refresh, then fix every gap above (placeholder measures/columns return BLANK and carry the original formula in their description).',
    '3. Run parity: `node scripts/parity.mjs` (see SKILL.md) — a migration is not done until parity passes.',
    '');
  return lines.join('\n');
}

const esc = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');
