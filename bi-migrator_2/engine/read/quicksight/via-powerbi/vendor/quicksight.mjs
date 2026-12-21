// Amazon QuickSight (datasets + analysis / dashboard definitions) -> Power BI model + report.
//
// Each dataset becomes one table: a single relational table navigates to it, custom SQL and
// joined physical tables become one native query (QuickSight flattens joins the same way);
// dataset calculated columns and analysis calculated fields go through the QuickSight
// expression parser + shared SQL -> DAX emitter (row level -> calculated columns, aggregate
// -> measures); field wells become visuals with explicit aggregate measures; filter groups
// become visual filters for the visuals they scope; sheets become pages on the 36-column grid.

import fs from 'node:fs';
import path from 'node:path';
import { PbiKit, daxCol, daxTable, hid } from '../../../../lib/powerbi/kit.mjs';
import { toDax, TranslationGap } from '../../../../lib/powerbi/sqlexpr.mjs';
import { parseQs, QS_FNS } from './qsexpr.mjs';

const TYPE = { STRING: 'string', INTEGER: 'int64', DECIMAL: 'double', DATETIME: 'dateTime', BOOLEAN: 'boolean', BIT: 'boolean', JSON: 'string' };
const AGG = { SUM: 'sum', AVERAGE: 'avg', MIN: 'min', MAX: 'max', COUNT: 'count', DISTINCT_COUNT: 'countd', MEDIAN: 'median', STDEV: 'stdev', VAR: 'var' };
const ALABEL = { sum: 'Sum of', avg: 'Average of', min: 'Min of', max: 'Max of', count: 'Count of', countd: 'Distinct count of', median: 'Median of', stdev: 'Std dev of', var: 'Variance of' };
const GRAN = {
  YEAR: ['Year', (c) => `DATE(YEAR(${c}), 1, 1)`], QUARTER: ['Quarter', (c) => `DATE(YEAR(${c}), (QUARTER(${c}) - 1) * 3 + 1, 1)`], MONTH: ['Month', (c) => `DATE(YEAR(${c}), MONTH(${c}), 1)`],
  WEEK: ['Week', (c) => `DATE(YEAR(${c}), MONTH(${c}), DAY(${c})) - WEEKDAY(${c}, 1) + 1`], DAY: ['Day', (c) => `DATE(YEAR(${c}), MONTH(${c}), DAY(${c}))`],
  HOUR: ['Hour', (c) => `DATE(YEAR(${c}), MONTH(${c}), DAY(${c})) + TIME(HOUR(${c}), 0, 0)`],
};
const QUOTE = { bigquery: '`', mysql: '`', databricks: '`' };
const arnId = (a) => String(a || '').split('/').pop();

// ------------------------------------------------------------------ loading
export function loadQs(inputs) {
  const files = inputs.flatMap((p) => { const st = fs.statSync(p); return st.isDirectory() ? fs.readdirSync(p).map((f) => path.join(p, f)) : [p]; }).filter((f) => /\.json$/i.test(f));
  const out = { datasets: new Map(), analyses: [], dataSources: new Map() };
  for (const f of files) {
    let j; try { j = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { continue; }
    if (j.DataSet) out.datasets.set(j.DataSet.Arn || j.DataSet.DataSetId, j.DataSet);
    else if (j.DataSource) out.dataSources.set(j.DataSource.Arn, j.DataSource);
    else if (j.Definition?.Sheets) out.analyses.push({ id: j.AnalysisId || j.DashboardId || path.basename(f, '.json'), name: j.Name, ...j.Definition });
  }
  return out;
}

// ------------------------------------------------------------------ converter
export class QsConverter {
  constructor(input, { sources = {}, dialect } = {}) {
    this.input = input;
    this.kit = new PbiKit('quicksight-to-powerbi');
    this.sources = sources;
    this.dialectOpt = dialect;
    this.tables = new Map(); // dataset identifier -> table record
    this.checks = new Map();
  }
  warn(m) { this.kit.warn(m); }

  connFor(dsArn) {
    const ds = this.input.dataSources.get(dsArn);
    const pick = this.sources[arnId(dsArn)] || this.sources[ds?.Name] || this.sources['*'];
    const typeClass = { SNOWFLAKE: 'snowflake', POSTGRESQL: 'postgres', AURORA_POSTGRESQL: 'postgres', REDSHIFT: 'redshift', SQLSERVER: 'sqlserver', MYSQL: 'mysql', AURORA: 'mysql', ORACLE: 'oracle', DATABRICKS: 'databricks', BIGQUERY: 'bigquery', TERADATA: 'teradata' }[ds?.Type];
    if (!pick && !typeClass) { this.kit.gapOnce(`conn:${dsArn}`, 'connection', `data source ${arnId(dsArn)}: pass --sources with { "${arnId(dsArn)}": { "class": "snowflake", "server": "...", "dbname": "..." } }`); return null; }
    const conn = { class: typeClass, ...(pick || {}) };
    if (!conn.server) { this.kit.gapOnce(`srv:${dsArn}`, 'connection', `data source ${arnId(dsArn)}: no server in --sources`); conn.server = '<server>'; }
    if (!conn.dbname && ['snowflake', 'postgres', 'redshift', 'sqlserver', 'mysql'].includes(conn.class)) { this.kit.gapOnce(`db:${dsArn}`, 'connection', `data source ${arnId(dsArn)}: add "dbname" to --sources`); conn.dbname = '<DATABASE>'; }
    return conn;
  }

  // dataset -> table (one per dataset identifier)
  dataset(ident, arn) {
    if (this.tables.has(ident)) return this.tables.get(ident);
    const ds = this.input.datasets.get(arn) || [...this.input.datasets.values()].find((d) => arnId(d.Arn) === arnId(arn));
    if (!ds) { this.kit.gapOnce(`ds:${ident}`, 'model', `dataset ${arnId(arn)} not in the input (describe-data-set JSON)`); this.tables.set(ident, null); return null; }
    if (ds.ImportMode === 'SPICE') this.warn(`dataset ${ds.Name}: SPICE copy -> Power BI imports from the source tables directly`);
    const phys = ds.PhysicalTableMap || {};
    const logical = ds.LogicalTableMap || {};
    const physIds = Object.keys(phys);
    const first = phys[physIds[0]];
    const dsArn = (first?.RelationalTable || first?.CustomSql)?.DataSourceArn;
    const conn = this.connFor(dsArn);
    const dialect = this.dialectOpt || conn?.class || 'snowflake';
    const q = QUOTE[dialect] || '"';
    const qi = (s) => `${q}${String(s).replace(new RegExp(q, 'g'), q + q)}${q}`;
    // logical tree: root = the logical table nobody else references
    const referenced = new Set(Object.values(logical).flatMap((l) => [l.Source?.JoinInstruction?.LeftOperand, l.Source?.JoinInstruction?.RightOperand]).filter(Boolean));
    const rootId = Object.keys(logical).find((k) => !referenced.has(k)) || Object.keys(logical)[0];
    const sqlOfPhys = (pid) => { const p = phys[pid]; if (p?.CustomSql) return `(${p.CustomSql.SqlQuery})`; if (p?.RelationalTable) return [p.RelationalTable.Catalog, p.RelationalTable.Schema, p.RelationalTable.Name].filter(Boolean).map(qi).join('.'); if (p?.S3Source) throw new TranslationGap('S3 / file source — land it in a warehouse or point Power Query at the file'); throw new TranslationGap('unknown physical table'); };
    const colsOfPhys = (pid) => (phys[pid]?.CustomSql?.Columns || phys[pid]?.RelationalTable?.InputColumns || []).map((c) => ({ name: c.Name, type: c.Type }));
    const transforms = [];
    let joined = false;
    const build = (lid) => {
      const l = logical[lid];
      for (const t of l?.DataTransforms || []) transforms.push(t);
      if (l?.Source?.PhysicalTableId) return { sql: sqlOfPhys(l.Source.PhysicalTableId), alias: lid, cols: colsOfPhys(l.Source.PhysicalTableId), physId: l.Source.PhysicalTableId };
      const j = l?.Source?.JoinInstruction;
      if (!j) throw new TranslationGap(`logical table ${lid} has no source`);
      joined = true;
      const L = build(j.LeftOperand); const R = build(j.RightOperand);
      const on = String(j.OnClause).replace(/\{([^}]+)\}/g, (_, c) => (L.cols.some((x) => x.name === c) ? `${L.alias}.${qi(c)}` : `${R.alias}.${qi(c)}`));
      const type = { INNER: 'INNER JOIN', LEFT: 'LEFT JOIN', RIGHT: 'RIGHT JOIN', OUTER: 'FULL OUTER JOIN' }[j.Type] || 'LEFT JOIN';
      const wrap = (x) => (x.physId ? `${x.sql} AS ${x.alias}` : `(${x.sql}) AS ${x.alias}`);
      return { sql: `SELECT * FROM ${wrap(L)} ${type} ${wrap(R)} ON ${on}`, alias: lid, cols: [...L.cols, ...R.cols.filter((c) => !L.cols.some((x) => x.name === c.name))] };
    };
    let src; let cols = [];
    try { src = build(rootId); cols = src.cols; } catch (e) { if (!(e instanceof TranslationGap)) throw e; this.kit.gap('model', `dataset ${ds.Name}: ${e.message}`); }
    // output columns (after transforms), renames, casts, projections
    const renames = new Map(); const created = []; const filters = [];
    for (const t of transforms) {
      if (t.RenameColumnOperation) renames.set(t.RenameColumnOperation.ColumnName, t.RenameColumnOperation.NewColumnName);
      else if (t.CreateColumnsOperation) created.push(...t.CreateColumnsOperation.Columns);
      else if (t.FilterOperation) filters.push(t.FilterOperation.ConditionExpression);
      else if (t.TagColumnOperation || t.CastColumnTypeOperation || t.ProjectOperation || t.OverrideDatasetParameterOperation) continue;
    }
    for (const f of filters) this.kit.gap('model', `dataset ${ds.Name}: row filter ${f} not applied — add it to the table's Power Query or as a page filter`, { formula: f });
    const output = (ds.OutputColumns || []).length ? ds.OutputColumns : cols.map((c) => ({ Name: renames.get(c.name) || c.name, Type: c.type }));
    const createdNames = new Set(created.map((c) => c.ColumnName));
    const physOut = output.filter((c) => !createdNames.has(c.Name));
    const back = new Map([...renames].map(([a, b]) => [b, a]));
    let rel = null;
    if (src) {
      const single = !joined && phys[src.physId]?.RelationalTable;
      if (single) { const r = phys[src.physId].RelationalTable; rel = { kind: 'table', database: r.Catalog || conn?.dbname, schema: r.Schema, table: r.Name }; }
      else rel = { kind: 'sql', sql: joined || phys[src.physId]?.CustomSql ? (joined ? src.sql : phys[src.physId].CustomSql.SqlQuery) : src.sql };
    }
    const t = this.kit.addTable({ name: ds.Name || ident, conn: src ? conn : null, rel });
    const rec = { ident, table: t.name, cols: new Map(), types: new Map(), name: ds.Name };
    for (const c of physOut) {
      const n = this.kit.addColumn(t.name, { name: c.Name, dataType: TYPE[c.Type] || 'string', sourceColumn: back.get(c.Name) || c.Name });
      rec.cols.set(c.Name, n); rec.types.set(c.Name, TYPE[c.Type] || 'string');
    }
    if (rel?.kind === 'table' && conn) {
      const pm = this.pm.partitionM(conn, rel);
      if (pm.ok) { const lines = [...pm.expression]; const body = lines.slice(1, lines.lastIndexOf('in')); body[body.length - 1] = body[body.length - 1].replace(/,?$/, ','); t.m = ['let', ...body, `    Selected = Table.SelectColumns(Data, {${physOut.map((c) => `"${(back.get(c.Name) || c.Name).replace(/"/g, '""')}"`).join(', ')}})`, 'in', '    Selected']; }
    }
    this.tables.set(ident, rec);
    for (const c of created) this.calcField(rec, c.ColumnName, c.Expression, 'dataset');
    return rec;
  }

  ctx(t, mode) {
    return {
      mode, home: t.table, dialect: this.dialectOpt || 'snowflake', fns: QS_FNS,
      warn: (w) => this.warn(w),
      resolve: (n) => {
        if (n.t !== 'ref') return null;
        if (t.cols.has(n.name)) return { kind: 'column', table: t.table, column: t.cols.get(n.name), type: { double: 'num', int64: 'int', dateTime: 'date', boolean: 'bool' }[t.types.get(n.name)] || 'str' };
        const m = t.measures?.get(n.name);
        if (m) return { kind: 'measure', measure: m };
        const pend = t.pending?.get(n.name);
        if (pend) { this.calcField(t, n.name, pend, 'analysis'); return this.ctx(t, mode).resolve(n); }
        return null;
      },
    };
  }

  calcField(t, name, expr, scope) {
    if (t.cols.has(name) || t.measures?.has(name)) return;
    t.pending?.delete(name);
    try {
      const ast = parseQs(expr);
      if (/\b(sum|avg|min|max|count|distinct_?count|median|stdevp?|varp?|percentile(?:cont|disc)?|(?:sum|avg|count|min|max)over|percentoftotal)(if)?\s*\(/i.test(expr)) {
        const { dax } = toDax(ast, this.ctx(t, 'measure'));
        (t.measures ||= new Map()).set(name, this.kit.addMeasure(t.table, { name, dax, source: expr }));
      } else {
        const r = toDax(ast, this.ctx(t, 'row'));
        const dataType = r.type === 'str' ? 'string' : r.type === 'date' ? 'dateTime' : r.type === 'bool' ? 'boolean' : r.type === 'int' ? 'int64' : 'double';
        t.cols.set(name, this.kit.addCalcColumn(t.table, { name, dax: r.dax, dataType }));
        t.types.set(name, dataType);
      }
    } catch (e) {
      if (!(e instanceof TranslationGap)) throw e;
      (t.measures ||= new Map()).set(name, this.kit.addPlaceholder(t.table, { name, source: expr, reason: `${scope} calculated field ${name}: ${e.message}` }));
    }
  }

  // ---------------------------------------------------------------- field wells
  field(f, analysis) {
    const kind = Object.keys(f)[0]; const d = f[kind];
    if (kind === 'CalculatedMeasureField' || (!d.Column && d.Expression)) {
      // inline calculated field on the visual: a measure on the dataset whose
      // columns / calculated fields the expression reads (single-dataset
      // analyses resolve to their only dataset)
      const refs = [...String(d.Expression).matchAll(/\{([^}]+)\}/g)].map((m) => m[1]);
      const decls = (analysis.DataSetIdentifierDeclarations || []).map((x) => x.Identifier);
      const tables = decls.map((id) => this.tableFor(id, analysis)).filter(Boolean);
      const t = tables.find((x) => refs.every((r) => x.cols.has(r) || x.measures?.has(r))) || (tables.length === 1 ? tables[0] : null);
      if (!t) throw new TranslationGap(`inline calculated field ${d.FieldId}: no dataset carries ${refs.join(', ')}`);
      const name = d.FieldId || `calc ${t.measures?.size || 0}`;
      this.calcField(t, name, d.Expression, 'visual');
      if (t.measures?.has(name)) return { kind: 'measure', table: t.table, measure: t.measures.get(name), label: name, src: { col: name, agg: 'calc' } };
      return { kind: 'column', table: t.table, column: t.cols.get(name), label: name, type: t.types.get(name), fieldId: d.FieldId };
    }
    const t = this.tableFor(d.Column?.DataSetIdentifier, analysis);
    if (!t) throw new TranslationGap(`dataset ${d.Column?.DataSetIdentifier} did not convert`);
    const col = d.Column.ColumnName;
    if (/MeasureField$/.test(kind)) {
      if (t.measures?.has(col) && !t.cols.has(col)) return { kind: 'measure', table: t.table, measure: t.measures.get(col), label: col, src: { col, agg: 'calc' } };
      const af = d.AggregationFunction || {};
      const a = AGG[typeof af === 'string' ? af : af.SimpleNumericalAggregation || af.CategoricalAggregationFunction || af.DateAggregationFunction || (kind === 'CategoricalMeasureField' ? 'COUNT' : 'SUM')];
      if (!a) throw new TranslationGap(`aggregation ${JSON.stringify(af)}`);
      if (!t.cols.has(col)) throw new TranslationGap(`column ${col} not in dataset ${t.name}`);
      const base = `${ALABEL[a]} ${col}`;
      const m = this.kit.aggMeasure(t.table, t.cols.get(col), a, { name: this.kit.measureNames.has(base.toLowerCase()) ? `${base} (${t.table})` : base });
      return { kind: 'measure', table: t.table, measure: m, label: col, src: { col, agg: a } };
    }
    if (!t.cols.has(col)) throw new TranslationGap(`column ${col} not in dataset ${t.name}`);
    let column = t.cols.get(col); let derivation;
    if (kind === 'DateDimensionField' && d.DateGranularity && GRAN[d.DateGranularity]) {
      const g = GRAN[d.DateGranularity]; const key = `${col}|${d.DateGranularity}`;
      t.buckets ||= new Map();
      if (!t.buckets.has(key)) { const c = daxCol(t.table, column); t.buckets.set(key, this.kit.addCalcColumn(t.table, { name: `${col} (${g[0]})`, dax: `IF(ISBLANK(${c}), BLANK(), ${g[1](c)})`, dataType: 'dateTime' })); }
      column = t.buckets.get(key); derivation = d.DateGranularity.toLowerCase();
    }
    return { kind: 'column', table: t.table, column, label: col, derivation, type: t.types.get(col), fieldId: d.FieldId };
  }

  tableFor(ident, analysis) {
    if (this.tables.has(ident)) return this.tables.get(ident);
    const decl = (analysis.DataSetIdentifierDeclarations || []).find((x) => x.Identifier === ident);
    const t = this.dataset(ident, decl?.DataSetArn);
    if (t) {
      t.pending = new Map((analysis.CalculatedFields || []).filter((c) => c.DataSetIdentifier === ident).map((c) => [c.Name, c.Expression]));
      for (const [n, e] of [...t.pending]) this.calcField(t, n, e, 'analysis');
    }
    return t;
  }

  wells(v) {
    const cfg = v.ChartConfiguration || {};
    const fw = cfg.FieldWells || {};
    const inner = Object.values(fw).find((x) => x && typeof x === 'object' && !Array.isArray(x)) || fw;
    return { cfg, w: inner };
  }

  visual(page, type, v, analysis, pos, filters) {
    const title = v.Title?.FormatText?.PlainText || v.Title?.FormatText?.RichText?.replace(/<[^>]+>/g, '') || '';
    const { cfg, w } = this.wells(v);
    const F = (list) => (list || []).map((f) => { try { return this.field(f, analysis); } catch (e) { if (!(e instanceof TranslationGap)) throw e; this.kit.gap('visual', e.message, { page: page.name, title }); return null; } }).filter(Boolean);
    let spec;
    switch (type) {
      case 'KPIVisual': case 'GaugeChartVisual': spec = { kind: type === 'KPIVisual' ? 'card' : 'gauge', values: F(w.Values).slice(0, 1) }; if ((w.TargetValues || []).length || (w.TrendGroups || []).length) this.warn(`${title}: KPI target / trend dropped`); break;
      case 'BarChartVisual': {
        const h = cfg.Orientation === 'HORIZONTAL';
        spec = { kind: h ? 'bar' : 'column', category: F(w.Category), series: F(w.Colors), values: F(w.Values), stacked: /STACKED/.test(cfg.BarsArrangement || ''), percent: cfg.BarsArrangement === 'STACKED_PERCENT' };
        break;
      }
      case 'LineChartVisual': spec = { kind: /AREA/.test(cfg.Type || '') ? 'area' : 'line', category: F(w.Category), series: F(w.Colors), values: F(w.Values), stacked: cfg.Type === 'STACKED_AREA' }; break;
      case 'PieChartVisual': spec = { kind: cfg.DonutOptions?.ArcOptions?.ArcThickness && cfg.DonutOptions.ArcOptions.ArcThickness !== 'WHOLE' ? 'donut' : 'pie', category: F(w.Category), values: F(w.Values).slice(0, 1) }; break;
      case 'TableVisual': {
        if (v.ChartConfiguration?.FieldWells?.TableUnaggregatedFieldWells) {
          spec = { kind: 'table', category: F((w.Values || []).map((x) => ({ CategoricalDimensionField: { ...(x.UnaggregatedField || x), Column: (x.UnaggregatedField || x).Column } }))) };
          this.warn(`${title}: unaggregated table -> table visual (identical rows collapse)`);
        } else spec = { kind: 'table', category: F(w.GroupBy), values: F(w.Values) };
        break;
      }
      case 'PivotTableVisual': spec = { kind: 'matrix', rows: F(w.Rows), columns: F(w.Columns), values: F(w.Values) }; break;
      case 'ComboChartVisual': { const bars = F(w.BarValues); const lines = F(w.LineValues); spec = { kind: 'combo', category: F(w.Category), y: bars, y2: lines, values: [...bars, ...lines] }; break; }
      case 'ScatterPlotVisual': spec = { kind: 'scatter', details: F(w.Category), x: F(w.XAxis), y: F(w.YAxis), size: F(w.Size) }; break;
      case 'HeatMapVisual': spec = { kind: 'matrix', rows: F(w.Rows), columns: F(w.Columns), values: F(w.Values) }; break;
      case 'TreeMapVisual': spec = { kind: 'treemap', category: F(w.Groups), values: F(w.Sizes) }; break;
      case 'FunnelChartVisual': spec = { kind: 'funnel', category: F(w.Category), values: F(w.Values) }; break;
      case 'WaterfallVisual': spec = { kind: 'waterfall', category: F(w.Categories), values: F(w.Values) }; break;
      case 'FilledMapVisual': spec = { kind: 'filledMap', category: F(w.Geospatial), values: F(w.Values) }; break;
      case 'GeospatialMapVisual': spec = { kind: 'map', category: F(w.Geospatial), values: F(w.Values) }; break;
      default: this.kit.gap('visual', `${type} not converted`, { page: page.name, title }); return;
    }
    const allFields = [...(spec.category || []), ...(spec.series || []), ...(spec.rows || []), ...(spec.columns || []), ...(spec.details || [])];
    const meas = [...(spec.values || []), ...(spec.x || []), ...(spec.y || []), ...(spec.size || [])].filter((b, k, a) => a.indexOf(b) === k);
    const scoped = filters.filter((f) => !f.visualIds || f.visualIds.includes(v.VisualId));
    const vf = scoped.filter((f) => f.filter).map((f) => f.filter);
    const topN = scoped.find((f) => f.topN)?.topN || null;
    if (topN && allFields.length && !allFields.some((b) => b.column === topN.binding.column && b.table === topN.binding.table)) this.warn(`${title}: top-N filter on ${topN.binding.column} applies to a column the visual does not show`);
    const out = this.kit.visual(page, { ...spec, title, filters: vf, ...(topN ? { topN } : {}), position: pos, sourceId: v.VisualId });
    if (out) this.checks.set(out.id, { visual: v.VisualId, dims: allFields.map((d) => d.label), measures: meas.map((m) => m.label) });
  }

  // filter groups -> { filter, visualIds } scoped to a sheet
  sheetFilters(analysis, sheet) {
    const out = [];
    for (const g of analysis.FilterGroups || []) {
      if (g.Status === 'DISABLED') continue;
      const scope = g.ScopeConfiguration || {};
      let visualIds = null;
      if (scope.SelectedSheets) {
        const s = (scope.SelectedSheets.SheetVisualScopingConfigurations || []).find((x) => x.SheetId === sheet.SheetId);
        if (!s) continue;
        if (s.Scope === 'SELECTED_VISUALS') visualIds = s.VisualIds || [];
      }
      for (const f of g.Filters || []) {
        const [kind, d] = Object.entries(f)[0];
        const col = d.Column;
        const t = this.tableFor(col?.DataSetIdentifier, analysis);
        const b = t && t.cols.has(col.ColumnName) ? { kind: 'column', table: t.table, column: t.cols.get(col.ColumnName) } : null;
        const dataType = t?.types.get(col?.ColumnName);
        const gap = (why) => this.kit.gap('visual', `filter on ${col?.ColumnName}: ${why}`, { page: sheet.Name });
        if (!b) { gap('column not converted'); continue; }
        if (kind === 'CategoryFilter') {
          const c = d.Configuration || {};
          const fl = c.FilterListConfiguration || c.CustomFilterListConfiguration || c.CustomFilterConfiguration;
          const vals = fl?.CategoryValues || (fl?.CategoryValue !== undefined ? [fl.CategoryValue] : null);
          const op = fl?.MatchOperator;
          if (fl?.ParameterName) { gap(`driven by parameter ${fl.ParameterName} — QuickSight parameters are not converted (set the filter value by hand)`); continue; }
          if (!vals || !['CONTAINS', 'DOES_NOT_CONTAIN', 'EQUALS', 'DOES_NOT_EQUAL'].includes(op)) { gap(`category match ${op} not converted`); continue; }
          const neg = /NOT/.test(op);
          out.push({ visualIds, filter: { binding: b, [neg ? 'exclude' : 'include']: vals.map(String), excludeBlank: neg && fl.NullOption === 'NON_NULLS_ONLY', dataType } });
          if (op === 'CONTAINS' && !c.FilterListConfiguration) this.warn(`filter on ${col.ColumnName}: custom CONTAINS treated as equals`);
        } else if (kind === 'NumericRangeFilter') {
          const r = {};
          if (d.RangeMinimum?.StaticValue !== undefined) { r.min = d.RangeMinimum.StaticValue; if (d.IncludeMinimum === false) { gap('exclusive minimum'); continue; } }
          if (d.RangeMaximum?.StaticValue !== undefined) { r.max = d.RangeMaximum.StaticValue; if (d.IncludeMaximum === false) r.maxExclusive = true; }
          if (d.RangeMinimum?.Parameter || d.RangeMaximum?.Parameter) { gap('parameter-driven range'); continue; }
          out.push({ visualIds, filter: { binding: b, range: r, dataType: 'double' } });
        } else if (kind === 'NumericEqualityFilter' && d.Value !== undefined && d.MatchOperator === 'EQUALS') out.push({ visualIds, filter: { binding: b, include: [String(d.Value)], dataType } });
        else if (kind === 'TimeRangeFilter' && (d.RangeMinimumValue?.StaticValue || d.RangeMaximumValue?.StaticValue)) {
          out.push({ visualIds, filter: { binding: b, range: { min: d.RangeMinimumValue?.StaticValue?.slice(0, 19), max: d.RangeMaximumValue?.StaticValue?.slice(0, 19), maxExclusive: d.IncludeMaximum === false }, dataType: 'dateTime' } });
        } else if (kind === 'RelativeDatesFilter') {
          // QuickSight: THIS = current period, PREVIOUS = the one before, LAST N = the N
          // periods ending with the current one, NEXT N = the N periods after it
          const unit = { YEAR: 'year', MONTH: 'month', WEEK: 'week', DAY: 'day' }[String(d.TimeGranularity || '').toUpperCase()];
          const n = Number(d.RelativeDateValue ?? 1); const ty = String(d.RelativeDateType || '').toUpperCase();
          if (!unit) { gap(`relative date on ${d.TimeGranularity}: Power BI has no ${String(d.TimeGranularity).toLowerCase()} relative-date unit`); continue; }
          if (d.AnchorDateConfiguration?.AnchorOption && d.AnchorDateConfiguration.AnchorOption !== 'NOW') this.warn(`filter on ${col.ColumnName}: anchored to ${d.AnchorDateConfiguration.AnchorOption} in QuickSight; Power BI's relative dates are anchored to today`);
          const win = { THIS: [0, 0], NOW: [0, 0], PREVIOUS: [-1, -1], LAST: [-(n - 1), 0], NEXT: [1, n] }[ty];
          if (!win) { gap(`relative date type ${ty} not converted`); continue; }
          out.push({ visualIds, filter: { binding: b, relativeDate: { unit, first: win[0], last: win[1] }, dataType: 'dateTime' } });
        } else if (kind === 'TopBottomFilter') {
          const sortc = (d.AggregationSortConfigurations || [])[0];
          const st = sortc && this.tableFor(sortc.Column?.DataSetIdentifier, analysis);
          const agg = AGG[sortc?.AggregationFunction?.NumericalAggregationFunction?.SimpleNumericalAggregation || sortc?.AggregationFunction?.SimpleNumericalAggregation || 'SUM'];
          const n = Number(d.Limit);
          if (!st || !st.cols.has(sortc.Column.ColumnName) || !agg || !Number.isInteger(n) || n <= 0 || d.ParameterName) { gap('top/bottom filter needs a literal limit and an aggregated sort column'); continue; }
          const by = this.kit.aggMeasure(st.table, st.cols.get(sortc.Column.ColumnName), agg, { name: `${ALABEL[agg]} ${sortc.Column.ColumnName}` });
          out.push({ visualIds, topN: { binding: b, by: { kind: 'measure', table: st.table, measure: by }, n, direction: String(sortc.SortDirection || 'DESC').toUpperCase() === 'ASC' ? 'Ascending' : 'Descending' } });
        } else if (kind === 'TimeRangeFilter' && (d.RangeMinimumValue?.RollingDate || d.RangeMaximumValue?.RollingDate)) {
          gap('rolling-date range not converted — add a relative date filter');
        } else if (kind === 'TimeRangeFilter' && (d.RangeMinimumValue?.Parameter || d.RangeMaximumValue?.Parameter)) {
          gap(`time range driven by parameter ${d.RangeMinimumValue?.Parameter || d.RangeMaximumValue?.Parameter} — QuickSight parameters are not converted`);
        } else gap(`${kind} not converted`);
      }
    }
    return out;
  }

  build() {
    for (const a of this.input.analyses) {
      for (const p of a.ParameterDeclarations || []) this.warn(`parameter ${Object.values(p)[0]?.Name}: not converted to a Power BI parameter (its default is not applied)`);
      for (const sheet of a.Sheets || []) {
        const page = this.kit.page(sheet.Name || sheet.SheetId, { id: hid('page', a.id, sheet.SheetId) });
        const filters = this.sheetFilters(a, sheet);
        const grid = sheet.Layouts?.[0]?.Configuration?.GridLayout?.Elements || sheet.Layouts?.[0]?.Configuration?.FreeFormLayout?.Elements || [];
        const pos = new Map(); let fx = 0; let fy = 0; let rowH = 0;
        for (const e of grid) {
          let col = e.ColumnIndex; let row = e.RowIndex;
          if (col === undefined) { if (fx + e.ColumnSpan > 36) { fx = 0; fy += rowH; rowH = 0; } col = fx; row = fy; fx += e.ColumnSpan; rowH = Math.max(rowH, e.RowSpan); }
          pos.set(e.ElementId, PbiKit.grid({ row, col, width: e.ColumnSpan, height: e.RowSpan }, { cols: 36, rowH: 18 }));
        }
        for (const v of sheet.Visuals || []) {
          const [type, body] = Object.entries(v)[0];
          const p = pos.get(body.VisualId);
          if (p) p.y += (sheet.FilterControls || []).length ? 70 : 0;
          this.visual(page, type, body, a, p || null, filters);
        }
        let k = 0;
        for (const fc of sheet.FilterControls || []) {
          const d = Object.values(fc)[0];
          const flt = (a.FilterGroups || []).flatMap((g) => g.Filters || []).map((f) => Object.values(f)[0]).find((f) => f.FilterId === d.SourceFilterId);
          const t = flt && this.tableFor(flt.Column.DataSetIdentifier, a);
          if (!t?.cols.has(flt.Column.ColumnName)) { this.kit.gap('visual', `filter control '${d.Title}' not converted`, { page: page.name }); continue; }
          this.kit.visual(page, { kind: 'slicer', title: d.Title || flt.Column.ColumnName, category: [{ kind: 'column', table: t.table, column: t.cols.get(flt.Column.ColumnName), label: d.Title }], dropdown: true, position: { x: 4 + (k++) * 318, y: 4, width: 310, height: 62 } });
        }
        for (const tb of sheet.TextBoxes || []) this.kit.visual(page, { kind: 'text', title: '', text: String(tb.Content || '').replace(/<[^>]+>/g, '').trim() });
      }
    }
    if (!this.input.analyses.length) this.kit.gap('report', 'no analysis / dashboard definition in the input');
    return this;
  }

  result(name) {
    const res = this.kit.result(name, { datasets: this.tables.size, sheets: this.input.analyses.reduce((s, a) => s + (a.Sheets || []).length, 0) });
    for (const v of res.parityPlan) v.quicksight = this.checks.get(v.visualId);
    return res;
  }
}

export async function convertQuickSight(inputs, opts = {}) {
  const input = loadQs(inputs.map((p) => path.resolve(p)));
  const conv = new QsConverter(input, opts);
  conv.pm = await import('../../../../lib/powerbi/mquery.mjs');
  conv.build();
  const name = opts.name || input.analyses[0]?.name || 'QuickSight Migration';
  return { ...conv.result(name), input, conv };
}

export { daxTable };
