// Amazon Quick Sight (QuickSight API) builder for the *-to-quicksight converters.
// Canonical copy: shared/lib/quicksight/ (vendored into every *-to-quicksight plugin).
//
// A converter describes what it found in neutral terms (datasets with physical tables, joins and
// renames; calculated fields; sheets with visuals, filters, controls, parameters, text boxes) and
// this kit emits the exact API inputs:
//   create-data-set      one per dataset (PhysicalTableMap + LogicalTableMap, DIRECT_QUERY)
//   create-analysis      the analysis Definition (sheets, visuals, field wells, calculated fields,
//                        filter groups, filter / parameter controls, grid layout)
//   create-dashboard     the same Definition, published with CSV export on (used by parity)
// plus a structural validator so a broken definition is caught before the AWS API sees it.
// Account / region are written as placeholders and filled in by qsdeploy.mjs.

import fs from 'node:fs';
import path from 'node:path';
import { TranslationGap } from '../powerbi/daxfmt.mjs';

export { TranslationGap };

export const ACCOUNT = '__AWS_ACCOUNT_ID__';
export const REGION = '__AWS_REGION__';
export const DS_PLACEHOLDER = 'REPLACE-WITH-DATA-SOURCE-ID';
export const GRID_COLS = 36;
const MAX_ROW_SPAN = 21;

export const slug = (s, n = 40) => (String(s ?? '').normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase().slice(0, n).replace(/-+$/, '')) || 'x';
// QuickSight field names: no braces (they delimit field references in expressions)
export const qsName = (s) => String(s ?? '').replace(/[{}]/g, '').replace(/\s+/g, ' ').trim().slice(0, 127) || 'field';
export const qsRef = (n) => `{${n}}`;
export const paramName = (s) => String(s ?? '').normalize('NFKD').replace(/[^A-Za-z0-9]+/g, '').slice(0, 2048) || 'Param';
export function qsStr(s) {
  const v = String(s ?? '');
  if (!v.includes('"')) return `"${v}"`;
  if (!v.includes("'")) return `'${v}'`;
  throw new TranslationGap('string literal containing both quote characters');
}

// expression needs no parentheses as an operand: a field / literal, or one call / group spanning it all
export function isAtom(e) {
  const s = String(e).trim();
  if (/^(\{[^{}]*\}|\$\{[^{}]*\}|-?[\d.]+(e[+-]?\d+)?|NULL|"[^"]*"|'[^']*')$/i.test(s)) return true;
  const m = /^\w*\(/.exec(s);
  if (!m) return false;
  let depth = 0; let q = null;
  for (let i = m[0].length - 1; i < s.length; i++) {
    const c = s[i];
    if (q) { if (c === q) q = null; continue; }
    if (c === '"' || c === "'") { q = c; continue; }
    if (c === '(' || c === '[') depth++;
    else if (c === ')' || c === ']') { depth--; if (depth === 0) return i === s.length - 1; }
  }
  return false;
}
export const paren = (e) => (isAtom(e) ? String(e) : `(${e})`);

// QuickSight column type -> expression value kind
export const KIND_OF = { STRING: 'str', BOOLEAN: 'str', JSON: 'str', INTEGER: 'int', BIT: 'int', DECIMAL: 'num', DATETIME: 'date' };
export const TYPE_OF_KIND = { str: 'STRING', int: 'INTEGER', num: 'DECIMAL', date: 'DATETIME', bool: 'INTEGER' };
const NUM_AGG = new Set(['SUM', 'AVERAGE', 'MIN', 'MAX', 'COUNT', 'DISTINCT_COUNT', 'VAR', 'VARP', 'STDEV', 'STDEVP', 'MEDIAN']);
const GRANULARITY = new Set(['YEAR', 'QUARTER', 'MONTH', 'WEEK', 'DAY', 'HOUR', 'MINUTE', 'SECOND']);
export const AGG_LABEL = { SUM: 'Sum', AVERAGE: 'Average', MIN: 'Min', MAX: 'Max', COUNT: 'Count', DISTINCT_COUNT: 'Distinct count', MEDIAN: 'Median', STDEV: 'Std dev', STDEVP: 'Std dev (pop.)', VAR: 'Variance', VARP: 'Variance (pop.)' };

// every field well a visual kind accepts, and how many fields each takes (Infinity = list)
const WELLS = {
  kpi: { visual: 'KPIVisual', wells: { values: ['Values', 1], targets: ['TargetValues', 1], trend: ['TrendGroups', 1] }, wrap: null },
  gauge: { visual: 'GaugeChartVisual', wells: { values: ['Values', 1], targets: ['TargetValues', 1] }, wrap: null },
  bar: { visual: 'BarChartVisual', wells: { category: ['Category', 1], colors: ['Colors', 1], values: ['Values', Infinity] }, wrap: 'BarChartAggregatedFieldWells' },
  line: { visual: 'LineChartVisual', wells: { category: ['Category', 1], colors: ['Colors', 1], values: ['Values', Infinity] }, wrap: 'LineChartAggregatedFieldWells' },
  pie: { visual: 'PieChartVisual', wells: { category: ['Category', 1], values: ['Values', 1] }, wrap: 'PieChartAggregatedFieldWells' },
  table: { visual: 'TableVisual', wells: { groupBy: ['GroupBy', Infinity], values: ['Values', Infinity] }, wrap: 'TableAggregatedFieldWells' },
  pivot: { visual: 'PivotTableVisual', wells: { rows: ['Rows', Infinity], columns: ['Columns', Infinity], values: ['Values', Infinity] }, wrap: 'PivotTableAggregatedFieldWells' },
  combo: { visual: 'ComboChartVisual', wells: { category: ['Category', 1], colors: ['Colors', 1], barValues: ['BarValues', Infinity], lineValues: ['LineValues', Infinity] }, wrap: 'ComboChartAggregatedFieldWells' },
  scatter: { visual: 'ScatterPlotVisual', wells: { x: ['XAxis', 1], y: ['YAxis', 1], category: ['Category', 1], label: ['Label', 1], size: ['Size', 1] }, wrap: 'ScatterPlotCategoricallyAggregatedFieldWells' },
  heatmap: { visual: 'HeatMapVisual', wells: { rows: ['Rows', 1], columns: ['Columns', 1], values: ['Values', 1] }, wrap: 'HeatMapAggregatedFieldWells' },
  treemap: { visual: 'TreeMapVisual', wells: { groups: ['Groups', 1], sizes: ['Sizes', 1], colors: ['Colors', 1] }, wrap: 'TreeMapAggregatedFieldWells' },
  funnel: { visual: 'FunnelChartVisual', wells: { category: ['Category', 1], values: ['Values', 1] }, wrap: 'FunnelChartAggregatedFieldWells' },
  waterfall: { visual: 'WaterfallVisual', wells: { category: ['Categories', 1], values: ['Values', 1], breakdowns: ['Breakdowns', 1] }, wrap: 'WaterfallChartAggregatedFieldWells' },
  filledMap: { visual: 'FilledMapVisual', wells: { geo: ['Geospatial', 1], values: ['Values', 1] }, wrap: 'FilledMapAggregatedFieldWells' },
  geoMap: { visual: 'GeospatialMapVisual', wells: { geo: ['Geospatial', 2], colors: ['Colors', 1], values: ['Values', Infinity] }, wrap: 'GeospatialMapAggregatedFieldWells' },
};
// dataset column tags a map visual needs (TagColumnOperation.ColumnGeographicRole)
export const GEO_ROLES = new Set(['COUNTRY', 'STATE', 'COUNTY', 'CITY', 'POSTCODE', 'LONGITUDE', 'LATITUDE']);
const FILLED_ROLES = new Set(['COUNTRY', 'STATE', 'COUNTY']);
const MEASURE_WELLS = new Set(['values', 'targets', 'barValues', 'lineValues', 'x', 'y', 'size', 'sizes']);
const WELL_ORDER = ['category', 'label', 'rows', 'columns', 'groupBy', 'groups', 'geo', 'colors', 'breakdowns', 'trend', 'x', 'y', 'values', 'barValues', 'lineValues', 'targets', 'sizes', 'size'];
const SORTABLE = { bar: 'CategorySort', line: 'CategorySort', pie: 'CategorySort', combo: 'CategorySort', funnel: 'CategorySort', waterfall: 'CategorySort', treemap: 'TreeMapSort', table: 'RowSort' };
export const VISUAL_KINDS = Object.keys(WELLS);

export class QsKit {
  constructor({ tool, name, prefix }) {
    this.tool = tool;
    this.name = name;
    this.prefix = slug(prefix || name, 28);
    this.gaps = [];
    this.warnings = [];
    this.warned = new Set();
    this.datasets = [];
    this.sheets = [];
    this.calcFields = [];
    this.params = new Map();
    this.filterGroups = [];
    this.plan = [];
    this.ids = new Set();
    this.nField = 0;
  }

  gap(kind, detail, extra = {}) { this.gaps.push({ kind, detail, ...extra }); }
  warn(w) { this.warnings.push(w); }
  warnOnce(k, w) { if (!this.warned.has(k)) { this.warned.add(k); this.warn(w); } }

  uid(base, n = 48) {
    const b = slug(base, n);
    let id = b; let k = 2;
    while (this.ids.has(id)) id = `${b.slice(0, n - 4)}-${k++}`;
    this.ids.add(id);
    return id;
  }

  // ---------------------------------------------------------------- datasets
  // connection: { key, class, server, database, ... } — key picks the Quick Sight data source (sources.json)
  dataset({ key, name, connection }) {
    const base = `${this.prefix}-${slug(key, 30)}`;
    let id = base; let k = 2;
    while (this.datasets.some((d) => d.id === id)) id = `${base}-${k++}`;
    let identifier = qsName(name).slice(0, 100); k = 2;
    while (this.datasets.some((d) => d.identifier === identifier)) identifier = `${qsName(name).slice(0, 95)} (${k++})`;
    const ds = { id, identifier, name: qsName(name), connection, phys: {}, logical: {}, root: null, columns: new Map(), calcs: new Map(), geo: new Map(), nPhys: 0, nLog: 0 };
    this.datasets.push(ds);
    return ds;
  }

  // columns: [{ name (physical), type (QuickSight InputColumn type) }]
  physical(ds, { kind, catalog, schema, table, sql, name, columns }) {
    const pid = `p${++ds.nPhys}-${slug(table || name || 'sql', 40)}`.slice(0, 64);
    const cols = dedupeCols(columns).map((c) => ({ Name: c.name, Type: c.type || 'STRING' }));
    if (!cols.length) throw new TranslationGap(`${table || name || 'custom SQL'}: no columns known`);
    const arn = `arn:aws:quicksight:${REGION}:${ACCOUNT}:datasource/${DS_PLACEHOLDER}`;
    if (kind === 'sql') ds.phys[pid] = { CustomSql: { DataSourceArn: arn, Name: String(name || 'Custom SQL').slice(0, 128), SqlQuery: sql, Columns: cols } };
    else {
      const rt = { DataSourceArn: arn, Name: table, InputColumns: cols };
      if (schema) rt.Schema = schema;
      if (catalog) rt.Catalog = catalog;
      ds.phys[pid] = { RelationalTable: rt };
    }
    return pid;
  }

  // a physical table as a logical table; renames: { physical name -> output name }
  leaf(ds, pid, alias, renames = {}) {
    const lid = `l${++ds.nLog}-${slug(alias, 40)}`.slice(0, 64);
    const src = ds.phys[pid].RelationalTable?.InputColumns || ds.phys[pid].CustomSql.Columns;
    const cols = new Map();
    const transforms = [];
    for (const c of src) {
      const out = renames[c.Name] !== undefined ? qsName(renames[c.Name]) : c.Name;
      if (out !== c.Name) transforms.push({ RenameColumnOperation: { ColumnName: c.Name, NewColumnName: out } });
      if (cols.has(out)) throw new Error(`dataset ${ds.name}: two columns named '${out}' in ${alias}`);
      cols.set(out, c.Type);
    }
    ds.logical[lid] = { Alias: String(alias).slice(0, 64) || lid, Source: { PhysicalTableId: pid }, ...(transforms.length ? { DataTransforms: transforms } : {}) };
    return { lid, cols };
  }

  // tag an output column of a leaf with a geographic role (COUNTRY | STATE | COUNTY | CITY | POSTCODE | LATITUDE | LONGITUDE)
  // so map visuals can use it; the tag is a transform on that logical table (after its renames)
  geoTag(ds, leaf, col, role) {
    if (!GEO_ROLES.has(role)) throw new TranslationGap(`geographic role ${role}`);
    if (!leaf.cols.has(col)) throw new TranslationGap(`'${col}' is not a column of ${ds.logical[leaf.lid]?.Alias || leaf.lid}`);
    const l = ds.logical[leaf.lid];
    (l.DataTransforms ||= []).push({ TagColumnOperation: { ColumnName: col, Tags: [{ ColumnGeographicRole: role }] } });
    ds.geo.set(col, role);
    return role;
  }
  geoRole(ds, col) { return ds.geo.get(col) || null; }
  // a filled map colours regions: country / state / county columns only
  filledMapOk(ds, col) { return FILLED_ROLES.has(ds.geo.get(col)); }

  // join two logical tables; pairs: [[left output column, right output column]]
  join(ds, left, right, type, pairs, alias) {
    for (const [l, r] of pairs) {
      if (!left.cols.has(l)) throw new TranslationGap(`join key '${l}' is not a column of the left side`);
      if (!right.cols.has(r)) throw new TranslationGap(`join key '${r}' is not a column of the right side`);
    }
    for (const n of right.cols.keys()) if (left.cols.has(n)) throw new Error(`dataset ${ds.name}: column '${n}' on both sides of a join (rename it first)`);
    const lid = `l${++ds.nLog}-join`;
    ds.logical[lid] = {
      Alias: String(alias || `${ds.name} join ${ds.nLog}`).slice(0, 64),
      Source: { JoinInstruction: { LeftOperand: left.lid, RightOperand: right.lid, Type: { inner: 'INNER', left: 'LEFT', right: 'RIGHT', full: 'OUTER', outer: 'OUTER' }[String(type).toLowerCase()] || 'LEFT', OnClause: pairs.map(([l, r]) => `${qsRef(l)} = ${qsRef(r)}`).join(' AND ') } },
    };
    return { lid, cols: new Map([...left.cols, ...right.cols]) };
  }

  finish(ds, root) {
    ds.root = root.lid;
    for (const [n, t] of root.cols) ds.columns.set(n, { type: t });
  }

  // a row filter inside the dataset (a data-source filter): a boolean expression over the dataset's columns
  datasetFilter(ds, expr) {
    if (!ds.root) throw new Error('datasetFilter() before finish()');
    for (const m of String(expr).replace(/"[^"]*"|'[^']*'/g, '""').matchAll(/\{([^{}]*)\}/g)) if (!ds.columns.has(m[1])) throw new TranslationGap(`dataset filter on '${m[1]}', which is not a column of the dataset (a calculated field cannot filter the dataset itself)`);
    (ds.logical[ds.root].DataTransforms ||= []).push({ FilterOperation: { ConditionExpression: String(expr) } });
    return expr;
  }

  // ---------------------------------------------------------------- calculated fields
  // kind: 'str' | 'int' | 'num' | 'date' | 'bool'; agg: aggregate-level (a measure)
  calc(ds, name, expr, { kind = 'num', agg = false, source } = {}) {
    let n = qsName(name); let k = 2;
    while (ds.columns.has(n) || ds.calcs.has(n)) n = `${qsName(name)} (${k++})`;
    ds.calcs.set(n, { kind, agg, expr, source });
    this.calcFields.push({ DataSetIdentifier: ds.identifier, Name: n, Expression: expr });
    return n;
  }

  info(ds, col) {
    const c = ds.columns.get(col);
    if (c) return { kind: KIND_OF[c.type] || 'str', agg: false, column: true };
    const k = ds.calcs.get(col);
    if (k) return { kind: k.kind, agg: k.agg, column: false };
    return null;
  }

  // ---------------------------------------------------------------- field wells
  // role: 'dim' | 'measure'; agg: SUM | AVERAGE | … (columns on a measure well); granularity: YEAR | MONTH | …
  field(ds, col, role, { agg, granularity, label } = {}) {
    const inf = this.info(ds, col);
    if (!inf) throw new TranslationGap(`field '${col}' is not in dataset ${ds.name}`);
    const FieldId = `f${++this.nField}-${slug(col, 40)}`;
    const Column = { DataSetIdentifier: ds.identifier, ColumnName: col };
    let item; let header = label || col;
    if (role === 'dim') {
      if (inf.agg) throw new TranslationGap(`'${col}' is an aggregate; it cannot be a dimension`);
      if (ds.geo.has(col)) item = { CategoricalDimensionField: { FieldId, Column } }; // geographic columns are categorical, whatever their type
      else if (inf.kind === 'date') {
        item = { DateDimensionField: { FieldId, Column, ...(granularity ? { DateGranularity: granularity } : {}) } };
        if (granularity && !GRANULARITY.has(granularity)) throw new TranslationGap(`date granularity ${granularity}`);
      } else if (inf.kind === 'int' || inf.kind === 'num') item = { NumericalDimensionField: { FieldId, Column } };
      else item = { CategoricalDimensionField: { FieldId, Column } };
    } else if (inf.agg) {
      item = { NumericalMeasureField: { FieldId, Column } };
    } else {
      const a = agg || (inf.kind === 'str' || inf.kind === 'date' ? 'COUNT' : 'SUM');
      if (!NUM_AGG.has(a)) throw new TranslationGap(`aggregation ${a}`);
      if (inf.kind === 'str') {
        if (!['COUNT', 'DISTINCT_COUNT'].includes(a)) throw new TranslationGap(`${a} of the text field '${col}'`);
        item = { CategoricalMeasureField: { FieldId, Column, AggregationFunction: a } };
      } else if (inf.kind === 'date') {
        if (!['COUNT', 'DISTINCT_COUNT', 'MIN', 'MAX'].includes(a)) throw new TranslationGap(`${a} of the date field '${col}'`);
        item = { DateMeasureField: { FieldId, Column, AggregationFunction: a } };
      } else item = { NumericalMeasureField: { FieldId, Column, AggregationFunction: { SimpleNumericalAggregation: a } } };
      if (!label) header = col;
    }
    return { item, ds, col, role, header, kind: inf.kind };
  }

  // ---------------------------------------------------------------- sheets + visuals
  sheet(name, { width = 1280 } = {}) {
    const s = { SheetId: this.uid(`sheet-${name}`), Name: String(name).slice(0, 2048) || 'Sheet', width, Visuals: [], FilterControls: [], ParameterControls: [], TextBoxes: [], elements: [] };
    this.sheets.push(s);
    return s;
  }

  // spec: { title, <well>: [fields from field()], orientation, arrangement, lineType, donut } ; box: {x,y,w,h} in source px
  visual(sheet, kind, spec, box) {
    const def = WELLS[kind];
    if (!def) throw new Error(`unknown visual kind ${kind}`);
    const VisualId = this.uid(`v-${spec.title || kind}`);
    const wells = {};
    const seenItems = new Set();
    let dsSeen = null;
    for (const [k, [wellName, max]] of Object.entries(def.wells)) {
      let list = spec[k] || [];
      if (!list.length) continue;
      if (list.length > max) {
        this.warn(`${sheet.Name} / ${spec.title || kind}: ${kind} takes ${max} field(s) in ${wellName}; kept ${list.slice(0, max).map((f) => f.header).join(', ')}, dropped ${list.slice(max).map((f) => f.header).join(', ')}`);
        list = list.slice(0, max);
      }
      for (const f of list) {
        if (dsSeen && f.ds !== dsSeen) throw new TranslationGap('fields from two datasets in one visual');
        dsSeen = f.ds;
        if (MEASURE_WELLS.has(k) && f.role !== 'measure') throw new TranslationGap(`'${f.col}' (a dimension) in the ${wellName} well`);
        if (!MEASURE_WELLS.has(k) && f.role !== 'dim') throw new TranslationGap(`'${f.col}' (a measure) in the ${wellName} well`);
        if (k === 'geo' && !f.ds.geo.has(f.col)) throw new TranslationGap(`'${f.col}' has no geographic role in the dataset (a map needs one)`);
        if (k === 'geo' && kind === 'filledMap' && !FILLED_ROLES.has(f.ds.geo.get(f.col))) throw new TranslationGap(`a filled map colours countries / states / counties; '${f.col}' is tagged ${f.ds.geo.get(f.col)}`);
      }
      wells[wellName] = list.map((f) => {
        if (!seenItems.has(f.item)) { seenItems.add(f.item); return f.item; }
        const [k2, b] = Object.entries(f.item)[0];
        return { [k2]: { ...b, FieldId: `${b.FieldId}-${++this.nField}` } }; // the same field in a second well needs its own id
      });
    }
    if (kind === 'bar' || kind === 'line') {
      if (wells.Colors && (wells.Values || []).length > 1) {
        this.warn(`${sheet.Name} / ${spec.title || kind}: Quick Sight colors a ${kind} chart by a dimension only when it has one value — kept the first value`);
        wells.Values = wells.Values.slice(0, 1);
      }
    }
    if (kind === 'combo' && wells.Colors && (wells.BarValues || []).length > 1) wells.BarValues = wells.BarValues.slice(0, 1);
    const ChartConfiguration = { FieldWells: def.wrap ? { [def.wrap]: wells } : wells };
    if (kind === 'bar') {
      ChartConfiguration.Orientation = spec.orientation === 'HORIZONTAL' ? 'HORIZONTAL' : 'VERTICAL';
      ChartConfiguration.BarsArrangement = spec.arrangement || 'CLUSTERED';
    }
    if (kind === 'combo') ChartConfiguration.BarsArrangement = spec.arrangement || 'CLUSTERED';
    if (kind === 'line' && spec.lineType) ChartConfiguration.Type = spec.lineType;
    if (kind === 'pie' && spec.donut) ChartConfiguration.DonutOptions = { ArcOptions: { ArcThickness: 'MEDIUM' } };
    if (kind === 'geoMap') ChartConfiguration.PointStyleOptions = { SelectedPointStyle: spec.pointStyle || 'POINT' };
    // sort: [{ f (a field of this visual), desc }] -> the kind's sort configuration (first entry, when its field is placed)
    const placedFields = Object.values(wells).flat();
    const sorts = (spec.sort || []).filter((x) => x && x.f).map((x) => ({ item: x.f.item, desc: !!x.desc, header: x.f.header }));
    if (sorts.length && SORTABLE[kind]) {
      const fid = (it) => Object.values(it)[0].FieldId;
      const hit = sorts.find((x) => placedFields.includes(x.item));
      if (hit) ChartConfiguration.SortConfiguration = { [SORTABLE[kind]]: [{ FieldSort: { FieldId: fid(hit.item), Direction: hit.desc ? 'DESC' : 'ASC' } }] };
      else this.warn(`${sheet.Name} / ${spec.title || kind}: sorted by ${sorts[0].header}, which is not on the visual — sort not set`);
    } else if (sorts.length) this.warn(`${sheet.Name} / ${spec.title || kind}: sort by ${sorts[0].header} not set (a Quick Sight ${kind} visual has no sort configuration here)`);
    const body = { VisualId, ChartConfiguration, Actions: [] };
    if (spec.title) body.Title = { Visibility: 'VISIBLE', FormatText: { PlainText: String(spec.title).slice(0, 1024) } };
    sheet.Visuals.push({ [def.visual]: body });
    sheet.elements.push({ id: VisualId, type: 'VISUAL', box });
    const ordered = WELL_ORDER.flatMap((k) => (spec[k] && def.wells[k] ? spec[k].slice(0, def.wells[k][1]) : []));
    return { VisualId, ds: dsSeen, fields: ordered };
  }

  textBox(sheet, text, box) {
    const id = this.uid('text');
    const esc = String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    sheet.TextBoxes.push({ SheetTextBoxId: id, Content: `<text-box>${esc}</text-box>` });
    sheet.elements.push({ id, type: 'TEXT_BOX', box });
    return id;
  }

  // ---------------------------------------------------------------- filters
  col(ds, col) {
    if (!this.info(ds, col)) throw new TranslationGap(`filter field '${col}' is not in dataset ${ds.name}`);
    return { DataSetIdentifier: ds.identifier, ColumnName: col };
  }

  categoryFilter(ds, col, { values, exclude = false, nulls } = {}) {
    const inf = this.info(ds, col);
    if (inf?.kind !== 'str') throw new TranslationGap(`list filter on the non-text field '${col}'`);
    const FilterId = this.uid(`flt-${col}`);
    const cfg = { MatchOperator: exclude ? 'DOES_NOT_CONTAIN' : 'CONTAINS', NullOption: nulls || (exclude ? 'ALL_VALUES' : 'NON_NULLS_ONLY') };
    if (values && values.length) cfg.CategoryValues = values.map(String);
    else cfg.SelectAllOptions = 'FILTER_ALL_VALUES';
    return { CategoryFilter: { FilterId, Column: this.col(ds, col), Configuration: { FilterListConfiguration: cfg } } };
  }

  // op: contains | doesNotContain | startsWith | endsWith | equals | doesNotEqual
  textFilter(ds, col, { op, value }) {
    const inf = this.info(ds, col);
    if (inf?.kind !== 'str') throw new TranslationGap(`text filter on the non-text field '${col}'`);
    const OP = { contains: 'CONTAINS', doesnotcontain: 'DOES_NOT_CONTAIN', startswith: 'STARTS_WITH', endswith: 'ENDS_WITH', equals: 'EQUALS', doesnotequal: 'DOES_NOT_EQUAL' }[String(op).toLowerCase()];
    if (!OP) throw new TranslationGap(`text filter operator ${op}`);
    return { CategoryFilter: { FilterId: this.uid(`flt-${col}`), Column: this.col(ds, col), Configuration: { CustomFilterConfiguration: { MatchOperator: OP, CategoryValue: String(value).slice(0, 512), NullOption: 'NON_NULLS_ONLY' } } } };
  }

  numericRange(ds, col, { min, max, includeMin = true, includeMax = true, agg } = {}) {
    const FilterId = this.uid(`flt-${col}`);
    const f = { FilterId, Column: this.col(ds, col), NullOption: 'NON_NULLS_ONLY', IncludeMinimum: includeMin, IncludeMaximum: includeMax };
    if (min !== undefined && min !== null && min !== '') f.RangeMinimum = { StaticValue: Number(min) };
    if (max !== undefined && max !== null && max !== '') f.RangeMaximum = { StaticValue: Number(max) };
    if (agg) f.AggregationFunction = { NumericalAggregationFunction: { SimpleNumericalAggregation: agg } };
    return { NumericRangeFilter: f };
  }

  numericEquals(ds, col, value) {
    return { NumericEqualityFilter: { FilterId: this.uid(`flt-${col}`), Column: this.col(ds, col), Value: Number(value), MatchOperator: 'EQUALS', NullOption: 'NON_NULLS_ONLY' } };
  }

  // min / max: literal dates; minExpr / maxExpr: rolling-date expressions (e.g. addDateTime(-2, 'YYYY', truncDate('YYYY', now())))
  timeRange(ds, col, { min, max, minExpr, maxExpr, includeMin = true, includeMax = true } = {}) {
    const iso = (v) => {
      let s = String(v).replace(/#/g, '').trim().replace(' ', 'T');
      if (/^\d{4}-\d{2}-\d{2}$/.test(s)) s += 'T00:00:00Z';
      else if (!/([zZ]|[+-]\d\d:?\d\d)$/.test(s)) s += 'Z';
      const d = new Date(s);
      if (Number.isNaN(d.getTime())) throw new TranslationGap(`date '${v}'`);
      return d.toISOString();
    };
    const f = { FilterId: this.uid(`flt-${col}`), Column: this.col(ds, col), NullOption: 'NON_NULLS_ONLY', IncludeMinimum: includeMin, IncludeMaximum: includeMax };
    if (min) f.RangeMinimumValue = { StaticValue: iso(min) };
    if (max) f.RangeMaximumValue = { StaticValue: iso(max) };
    if (minExpr) f.RangeMinimumValue = { RollingDate: { DataSetIdentifier: ds.identifier, Expression: minExpr } };
    if (maxExpr) f.RangeMaximumValue = { RollingDate: { DataSetIdentifier: ds.identifier, Expression: maxExpr } };
    return { TimeRangeFilter: f };
  }

  // a calendar window of whole units around today: first..last (0 = the current unit, -1 = the
  // previous one, 1 = the next). THIS / PREVIOUS / LAST n / NEXT n use the native relative-date
  // filter; any other window is a time-range filter with rolling-date bounds.
  relativeWindow(ds, col, { unit, first, last }) {
    const gran = { day: 'DAY', week: 'WEEK', month: 'MONTH', quarter: 'QUARTER', year: 'YEAR' }[String(unit).toLowerCase()] || (GRANULARITY.has(unit) ? unit : null);
    if (!gran) throw new TranslationGap(`relative-date unit ${unit}`);
    const a = Number(first); const b = Number(last);
    if (!Number.isInteger(a) || !Number.isInteger(b) || a > b) throw new TranslationGap(`relative-date window ${first}..${last}`);
    if (a === 0 && b === 0) return this.relativeDates(ds, col, { type: 'THIS', granularity: gran });
    if (a === -1 && b === -1) return this.relativeDates(ds, col, { type: 'PREVIOUS', granularity: gran, n: 1 });
    if (a < 0 && b === 0) return this.relativeDates(ds, col, { type: 'LAST', granularity: gran, n: -a + 1 });
    if (a === 1 && b > 0) return this.relativeDates(ds, col, { type: 'NEXT', granularity: gran, n: b });
    const U = { DAY: 'DD', WEEK: 'WK', MONTH: 'MM', QUARTER: 'Q', YEAR: 'YYYY' }[gran];
    const start = `truncDate('${U}', now())`;
    const shift = (n) => (n === 0 ? start : `addDateTime(${n}, '${U}', ${start})`);
    return this.timeRange(ds, col, { minExpr: shift(a), maxExpr: shift(b + 1), includeMax: false });
  }

  relativeDates(ds, col, { type, granularity, n }) {
    const f = { FilterId: this.uid(`flt-${col}`), Column: this.col(ds, col), AnchorDateConfiguration: { AnchorOption: 'NOW' }, TimeGranularity: granularity, RelativeDateType: type, NullOption: 'NON_NULLS_ONLY' };
    if (n !== undefined) f.RelativeDateValue = n;
    return { RelativeDatesFilter: f };
  }

  // top / bottom N of `col` by aggregate of `byCol`
  topBottom(ds, col, { limit, byCol, byAgg = 'SUM', top = true, parameter }) {
    const by = this.info(ds, byCol);
    if (!by) throw new TranslationGap(`top-N sort field '${byCol}' is not in dataset ${ds.name}`);
    const sort = { Column: this.col(ds, byCol), SortDirection: top ? 'DESC' : 'ASC' };
    if (!by.agg) sort.AggregationFunction = { NumericalAggregationFunction: { SimpleNumericalAggregation: byAgg } };
    const f = { FilterId: this.uid(`flt-${col}`), Column: this.col(ds, col), Limit: Number(limit), AggregationSortConfigurations: [sort] };
    if (parameter) f.ParameterName = parameter; // an integer parameter drives the limit
    return { TopBottomFilter: f };
  }

  // visualIds: null -> every visual of that dataset on the sheet
  filterGroup(sheet, filters, { visualIds = null } = {}) {
    const g = {
      FilterGroupId: this.uid(`fg-${sheet.Name}`),
      Filters: filters,
      ScopeConfiguration: { SelectedSheets: { SheetVisualScopingConfigurations: [visualIds ? { SheetId: sheet.SheetId, Scope: 'SELECTED_VISUALS', VisualIds: visualIds } : { SheetId: sheet.SheetId, Scope: 'ALL_VISUALS' }] } },
      Status: 'ENABLED',
      CrossDataset: 'SINGLE_DATASET',
    };
    this.filterGroups.push(g);
    return g;
  }

  // kind: dropdown | slider | date
  filterControl(sheet, filter, { kind = 'dropdown', title, multi = true, min, max, step } = {}) {
    const body = Object.values(filter)[0];
    const FilterControlId = this.uid(`fc-${title || body.FilterId}`);
    const Title = String(title || body.Column.ColumnName).slice(0, 2048);
    let ctl;
    if (kind === 'slider') {
      if (min === undefined || max === undefined || Number.isNaN(Number(min)) || Number.isNaN(Number(max))) throw new TranslationGap('range slider without known minimum / maximum');
      ctl = { Slider: { FilterControlId, Title, SourceFilterId: body.FilterId, MinimumValue: Number(min), MaximumValue: Number(max), StepSize: Number(step) || niceStep(Number(min), Number(max)), Type: 'RANGE' } };
    } else if (kind === 'date') ctl = { DateTimePicker: { FilterControlId, Title, SourceFilterId: body.FilterId, Type: 'DATE_RANGE' } };
    else if (kind === 'relative') ctl = { RelativeDateTime: { FilterControlId, Title, SourceFilterId: body.FilterId } };
    else ctl = { Dropdown: { FilterControlId, Title, SourceFilterId: body.FilterId, Type: multi ? 'MULTI_SELECT' : 'SINGLE_SELECT' } };
    sheet.FilterControls.push(ctl);
    sheet.elements.push({ id: FilterControlId, type: 'FILTER_CONTROL', control: true });
    return FilterControlId;
  }

  // ---------------------------------------------------------------- parameters
  // type: STRING | INTEGER | DECIMAL | DATETIME
  param(name, { type = 'STRING', defaults = [] } = {}) {
    const base = paramName(name);
    if (this.params.has(base)) return base;
    let n = base; let k = 2;
    while ([...this.params.keys()].some((x) => x.toLowerCase() === n.toLowerCase())) n = `${base}${k++}`;
    const vals = defaults.filter((v) => v !== null && v !== undefined && v !== '');
    let decl;
    if (type === 'DATETIME') {
      decl = { DateTimeParameterDeclaration: { Name: n, TimeGranularity: 'DAY', ...(vals.length ? { DefaultValues: { StaticValues: vals.map((v) => new Date(String(v).replace(/#/g, '')).toISOString()) } } : {}) } };
    } else {
      const key = { STRING: 'StringParameterDeclaration', INTEGER: 'IntegerParameterDeclaration', DECIMAL: 'DecimalParameterDeclaration' }[type];
      if (!key) throw new TranslationGap(`parameter type ${type}`);
      const conv = (v) => (type === 'STRING' ? String(v) : Number(v));
      decl = { [key]: { ParameterValueType: 'SINGLE_VALUED', Name: n, ...(vals.length ? { DefaultValues: { StaticValues: vals.map(conv) } } : {}) } };
    }
    this.params.set(n, { decl, type });
    return n;
  }

  // kind: dropdown | slider | text | date
  paramControl(sheet, name, { kind = 'text', title, values, min, max, step } = {}) {
    const ParameterControlId = this.uid(`pc-${name}`);
    const Title = String(title || name).slice(0, 2048);
    let ctl;
    if (kind === 'dropdown' && values?.length) ctl = { Dropdown: { ParameterControlId, Title, SourceParameterName: name, Type: 'SINGLE_SELECT', SelectableValues: { Values: values.map(String) } } };
    else if (kind === 'slider' && min !== undefined && max !== undefined && min !== '' && max !== '') ctl = { Slider: { ParameterControlId, Title, SourceParameterName: name, MinimumValue: Number(min), MaximumValue: Number(max), StepSize: Number(step) || niceStep(Number(min), Number(max)) } };
    else if (kind === 'date') ctl = { DateTimePicker: { ParameterControlId, Title, SourceParameterName: name } };
    else ctl = { TextField: { ParameterControlId, Title, SourceParameterName: name } };
    sheet.ParameterControls.push(ctl);
    sheet.elements.push({ id: ParameterControlId, type: 'PARAMETER_CONTROL', control: true });
    return ParameterControlId;
  }

  // ---------------------------------------------------------------- parity plan
  // dims / measures: [{ sourceCaption, derivation?, src: [header candidates], qs: [header candidates] }]
  planVisual(entry) { this.plan.push(entry); }

  // ---------------------------------------------------------------- layout
  // Source boxes (pixels on a canvas of sheet.width) -> 36-column grid with square cells.
  // Controls sit in a band on top; overlaps from rounding are pushed down.
  layout(sheet) {
    const W = sheet.width || 1280;
    const cell = W / GRID_COLS;
    const controls = sheet.elements.filter((e) => e.control);
    const items = sheet.elements.filter((e) => !e.control);
    const placed = [];
    const out = [];
    const ctlW = 9; const ctlH = 3;
    controls.forEach((e, k) => {
      const el = { ElementId: e.id, ElementType: e.type, ColumnIndex: (k * ctlW) % GRID_COLS, ColumnSpan: ctlW, RowIndex: Math.floor((k * ctlW) / GRID_COLS) * ctlH, RowSpan: ctlH };
      placed.push(el); out.push(el);
    });
    const top = controls.length ? Math.ceil((controls.length * ctlW) / GRID_COLS) * ctlH : 0;
    let flowY = top;
    const sorted = items.map((e, k) => ({ e, k })).sort((a, b) => ((a.e.box?.y ?? 1e9) - (b.e.box?.y ?? 1e9)) || ((a.e.box?.x ?? 0) - (b.e.box?.x ?? 0)) || a.k - b.k);
    for (const { e } of sorted) {
      let col; let row; let cs; let rs;
      if (e.box && Number.isFinite(e.box.w) && e.box.w > 0) {
        col = clamp(Math.round(e.box.x / cell), 0, GRID_COLS - 1);
        cs = clamp(Math.round(e.box.w / cell), 2, GRID_COLS - col);
        row = top + Math.max(0, Math.round(e.box.y / cell));
        rs = clamp(Math.round(e.box.h / cell), 2, MAX_ROW_SPAN);
        if (e.type === 'TEXT_BOX') rs = clamp(rs, 2, MAX_ROW_SPAN);
      } else {
        col = 0; cs = e.type === 'TEXT_BOX' ? GRID_COLS : 18; rs = e.type === 'TEXT_BOX' ? 3 : 12; row = flowY;
      }
      // push down past anything it overlaps
      for (let guard = 0; guard < 500; guard++) {
        const hit = placed.find((p) => col < p.ColumnIndex + p.ColumnSpan && p.ColumnIndex < col + cs && row < p.RowIndex + p.RowSpan && p.RowIndex < row + rs);
        if (!hit) break;
        row = hit.RowIndex + hit.RowSpan;
      }
      const el = { ElementId: e.id, ElementType: e.type, ColumnIndex: col, ColumnSpan: cs, RowIndex: row, RowSpan: rs };
      placed.push(el); out.push(el);
      flowY = Math.max(flowY, row + rs);
    }
    return out;
  }

  // ---------------------------------------------------------------- outputs
  definition() {
    const used = new Set();
    for (const s of this.sheets) for (const v of s.Visuals) collectIdentifiers(v, used);
    for (const g of this.filterGroups) collectIdentifiers(g, used);
    for (const c of this.calcFields) used.add(c.DataSetIdentifier);
    const live = this.datasets.filter((d) => used.has(d.identifier) && d.root);
    const def = {
      DataSetIdentifierDeclarations: live.map((d) => ({ Identifier: d.identifier, DataSetArn: `arn:aws:quicksight:${REGION}:${ACCOUNT}:dataset/${d.id}` })),
      Sheets: this.sheets.filter((s) => s.elements.length).map((s) => {
        const sh = { SheetId: s.SheetId, Name: s.Name, ContentType: 'INTERACTIVE' };
        if (s.Visuals.length) sh.Visuals = s.Visuals;
        if (s.FilterControls.length) sh.FilterControls = s.FilterControls;
        if (s.ParameterControls.length) sh.ParameterControls = s.ParameterControls;
        if (s.TextBoxes.length) sh.TextBoxes = s.TextBoxes;
        sh.Layouts = [{ Configuration: { GridLayout: { Elements: this.layout(s), CanvasSizeOptions: { ScreenCanvasSizeOptions: { ResizeOption: 'RESPONSIVE' } } } } }];
        return sh;
      }),
    };
    const liveIds = new Set(live.map((d) => d.identifier));
    const calcs = this.calcFields.filter((c) => liveIds.has(c.DataSetIdentifier));
    if (calcs.length) def.CalculatedFields = calcs;
    if (this.params.size) def.ParameterDeclarations = [...this.params.values()].map((p) => p.decl);
    if (this.filterGroups.length) def.FilterGroups = this.filterGroups;
    return def;
  }

  // sources: { "<connection key>" | "<class>" | "*": "<data source id or ARN>" }
  dataSourceFor(ds, sources = {}) {
    const c = ds.connection || {};
    const pick = sources[c.key] ?? sources[c.class] ?? sources['*'];
    if (!pick) return null;
    const v = typeof pick === 'string' ? pick : pick.dataSourceArn || pick.dataSourceId || pick.arn || pick.id;
    if (!v) return null;
    return /^arn:/.test(v) ? v : `arn:aws:quicksight:${REGION}:${ACCOUNT}:datasource/${v}`;
  }

  build({ sources = {}, importMode = 'DIRECT_QUERY' } = {}) {
    const definition = this.definition();
    const liveIds = new Set(definition.DataSetIdentifierDeclarations.map((d) => d.Identifier));
    const datasets = [];
    const needed = [];
    for (const ds of this.datasets) {
      if (!liveIds.has(ds.identifier)) continue;
      const arn = this.dataSourceFor(ds, sources);
      if (!arn) {
        needed.push({ dataset: ds.name, key: ds.connection?.key, class: ds.connection?.class, server: ds.connection?.server, database: ds.connection?.database });
        this.gap('connection', `dataset '${ds.name}': no Quick Sight data source mapped for connection '${ds.connection?.key || '?'}' — add it to sources.json ({"${ds.connection?.key || '*'}": "<data source id>"}) and re-run`, { table: ds.name });
      }
      const phys = JSON.parse(JSON.stringify(ds.phys));
      for (const p of Object.values(phys)) (p.RelationalTable || p.CustomSql).DataSourceArn = arn || (p.RelationalTable || p.CustomSql).DataSourceArn;
      datasets.push({ AwsAccountId: ACCOUNT, DataSetId: ds.id, Name: ds.name, PhysicalTableMap: phys, LogicalTableMap: ds.logical, ImportMode: importMode });
    }
    const analysis = { AwsAccountId: ACCOUNT, AnalysisId: `${this.prefix}-analysis`, Name: String(this.name).slice(0, 2048), Definition: definition };
    const dashboard = {
      AwsAccountId: ACCOUNT, DashboardId: `${this.prefix}-dashboard`, Name: String(this.name).slice(0, 2048), Definition: definition,
      DashboardPublishOptions: { AdHocFilteringOption: { AvailabilityStatus: 'ENABLED' }, ExportToCSVOption: { AvailabilityStatus: 'ENABLED' }, SheetControlsOption: { VisibilityState: 'EXPANDED' } },
    };
    const errors = validate({ datasets, analysis, params: this.params, datasetModels: this.datasets.filter((d) => liveIds.has(d.identifier)) });
    return { datasets, analysis, dashboard, dataSourcesNeeded: needed, errors };
  }
}

function dedupeCols(cols) {
  const seen = new Set();
  return (cols || []).filter((c) => c && c.name && !seen.has(c.name) && seen.add(c.name));
}
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
function niceStep(min, max) {
  const span = Math.abs(max - min) || 1;
  const raw = span / 100;
  const p = 10 ** Math.floor(Math.log10(raw));
  return Math.max(p, Math.round(raw / p) * p);
}
function collectIdentifiers(o, out) {
  if (!o || typeof o !== 'object') return;
  if (Array.isArray(o)) { o.forEach((x) => collectIdentifiers(x, out)); return; }
  if (typeof o.DataSetIdentifier === 'string' && typeof o.ColumnName === 'string') out.add(o.DataSetIdentifier);
  for (const v of Object.values(o)) collectIdentifiers(v, out);
}

// ------------------------------------------------------------------ validation
// Structural checks the QuickSight API would otherwise reject at create time.
export function validate({ datasets, analysis, params, datasetModels = [] }) {
  const errs = [];
  const def = analysis.Definition;
  const ID = /^[\w-]{1,512}$/;
  const MAPKEY = /^[0-9a-zA-Z-]{1,64}$/;
  const cols = new Map(); // identifier -> Set(column + calc names)
  for (const d of def.DataSetIdentifierDeclarations || []) cols.set(d.Identifier, new Set());
  for (const m of datasetModels) if (cols.has(m.identifier)) for (const n of m.columns.keys()) cols.get(m.identifier).add(n);
  for (const ds of datasets) {
    if (!/^[\w-]{1,128}$/.test(ds.DataSetId)) errs.push(`dataset id '${ds.DataSetId}' has invalid characters`);
    for (const k of Object.keys(ds.PhysicalTableMap)) if (!MAPKEY.test(k)) errs.push(`dataset ${ds.Name}: physical table key '${k}'`);
    const L = ds.LogicalTableMap;
    const refd = new Set();
    for (const [k, l] of Object.entries(L)) {
      if (!MAPKEY.test(k)) errs.push(`dataset ${ds.Name}: logical table key '${k}'`);
      if (l.Source?.PhysicalTableId && !ds.PhysicalTableMap[l.Source.PhysicalTableId]) errs.push(`dataset ${ds.Name}: logical table ${k} -> missing physical table`);
      const j = l.Source?.JoinInstruction;
      if (j) {
        for (const op of [j.LeftOperand, j.RightOperand]) { if (!L[op]) errs.push(`dataset ${ds.Name}: join ${k} -> missing operand ${op}`); refd.add(op); }
        if (!/^\{[^{}]+\} = \{[^{}]+\}( AND \{[^{}]+\} = \{[^{}]+\})*$/.test(j.OnClause || '')) errs.push(`dataset ${ds.Name}: join ${k} has an invalid OnClause '${j.OnClause}'`);
      }
    }
    const roots = Object.keys(L).filter((k) => !refd.has(k));
    if (roots.length !== 1) errs.push(`dataset ${ds.Name}: ${roots.length} root logical tables (need exactly 1: ${roots.join(', ')})`);
    for (const p of Object.values(ds.PhysicalTableMap)) {
      const b = p.RelationalTable || p.CustomSql;
      const list = b.InputColumns || b.Columns || [];
      if (!list.length) errs.push(`dataset ${ds.Name}: ${b.Name} has no columns`);
      if (list.length > 2048) errs.push(`dataset ${ds.Name}: ${b.Name} has more than 2048 columns`);
    }
  }
  for (const c of def.CalculatedFields || []) {
    if (!cols.has(c.DataSetIdentifier)) { errs.push(`calculated field '${c.Name}': undeclared dataset ${c.DataSetIdentifier}`); continue; }
    cols.get(c.DataSetIdentifier).add(c.Name);
  }
  const seenCalc = new Set();
  for (const c of def.CalculatedFields || []) {
    const k = `${c.DataSetIdentifier}|${c.Name}`;
    if (seenCalc.has(k)) errs.push(`calculated field '${c.Name}' defined twice in ${c.DataSetIdentifier}`);
    seenCalc.add(k);
    const known = cols.get(c.DataSetIdentifier) || new Set();
    const e = c.Expression || '';
    if (!e.trim()) errs.push(`calculated field '${c.Name}': empty expression`);
    const bare = e.replace(/"[^"]*"|'[^']*'/g, '""');
    let depth = 0;
    for (const ch of bare) { if (ch === '(') depth++; if (ch === ')') depth--; if (depth < 0) break; }
    if (depth !== 0) errs.push(`calculated field '${c.Name}': unbalanced parentheses in ${e}`);
    for (const m of bare.matchAll(/(?<!\$)\{([^{}]*)\}/g)) if (!known.has(m[1])) errs.push(`calculated field '${c.Name}': {${m[1]}} is not a field of ${c.DataSetIdentifier}`);
    for (const m of bare.matchAll(/\$\{([^{}]*)\}/g)) if (!params?.has(m[1])) errs.push(`calculated field '${c.Name}': parameter \${${m[1]}} is not declared`);
  }
  for (const p of params?.keys() || []) if (!/^[A-Za-z0-9]+$/.test(p)) errs.push(`parameter name '${p}' must be alphanumeric`);
  const ids = new Map();
  const claim = (id, what) => { if (!ID.test(String(id))) errs.push(`${what} id '${id}' has invalid characters`); if (ids.has(id)) errs.push(`id '${id}' used by ${ids.get(id)} and ${what}`); ids.set(id, what); };
  const fieldIds = new Set();
  const checkCols = (o, where) => {
    if (!o || typeof o !== 'object') return;
    if (Array.isArray(o)) { o.forEach((x) => checkCols(x, where)); return; }
    if (typeof o.ColumnName === 'string' && typeof o.DataSetIdentifier === 'string') {
      if (!cols.has(o.DataSetIdentifier)) errs.push(`${where}: dataset '${o.DataSetIdentifier}' is not declared`);
      else if (!cols.get(o.DataSetIdentifier).has(o.ColumnName)) errs.push(`${where}: '${o.ColumnName}' is not a field of ${o.DataSetIdentifier}`);
    }
    if (typeof o.FieldId === 'string' && !o.Direction) { if (fieldIds.has(o.FieldId)) errs.push(`${where}: FieldId '${o.FieldId}' used twice`); fieldIds.add(o.FieldId); }
    for (const [k, v] of Object.entries(o)) if (k !== 'SortConfiguration') checkCols(v, where);
  };
  const filterIds = new Map();
  for (const g of def.FilterGroups || []) {
    claim(g.FilterGroupId, 'filter group');
    if (!(g.Filters || []).length) errs.push(`filter group ${g.FilterGroupId} has no filters`);
    for (const f of g.Filters || []) { const b = Object.values(f)[0]; claim(b.FilterId, 'filter'); filterIds.set(b.FilterId, g); }
    checkCols(g.Filters, `filter group ${g.FilterGroupId}`);
  }
  const sheetIds = new Set();
  for (const s of def.Sheets || []) {
    claim(s.SheetId, 'sheet'); sheetIds.add(s.SheetId);
    const els = new Set();
    for (const v of s.Visuals || []) {
      const [type, b] = Object.entries(v)[0];
      claim(b.VisualId, `visual (${type})`); els.add(b.VisualId);
      checkCols(b.ChartConfiguration, `${s.Name} / ${b.Title?.FormatText?.PlainText || b.VisualId}`);
      const fw = b.ChartConfiguration?.FieldWells || {};
      const inner = Object.values(fw).find((x) => x && typeof x === 'object' && !Array.isArray(x)) || fw;
      if (!Object.values(inner).some((x) => Array.isArray(x) && x.length)) errs.push(`${s.Name} / ${b.VisualId}: no fields`);
    }
    for (const c of s.FilterControls || []) {
      const b = Object.values(c)[0]; claim(b.FilterControlId, 'filter control'); els.add(b.FilterControlId);
      const g = filterIds.get(b.SourceFilterId);
      if (!g) errs.push(`${s.Name}: filter control ${b.FilterControlId} -> missing filter ${b.SourceFilterId}`);
      else if (!g.ScopeConfiguration.SelectedSheets.SheetVisualScopingConfigurations.some((x) => x.SheetId === s.SheetId)) errs.push(`${s.Name}: filter control ${b.FilterControlId} -> its filter is not scoped to this sheet`);
    }
    for (const c of s.ParameterControls || []) {
      const b = Object.values(c)[0]; claim(b.ParameterControlId, 'parameter control'); els.add(b.ParameterControlId);
      if (!params?.has(b.SourceParameterName)) errs.push(`${s.Name}: parameter control -> undeclared parameter ${b.SourceParameterName}`);
    }
    for (const t of s.TextBoxes || []) { claim(t.SheetTextBoxId, 'text box'); els.add(t.SheetTextBoxId); }
    const grid = s.Layouts?.[0]?.Configuration?.GridLayout?.Elements || [];
    const inLayout = new Set(grid.map((e) => e.ElementId));
    for (const id of els) if (!inLayout.has(id)) errs.push(`${s.Name}: ${id} is not in the layout`);
    for (const e of grid) {
      if (!els.has(e.ElementId)) errs.push(`${s.Name}: layout element ${e.ElementId} does not exist`);
      if (e.ColumnIndex < 0 || e.ColumnIndex + e.ColumnSpan > GRID_COLS || e.ColumnSpan < 1) errs.push(`${s.Name}: layout element ${e.ElementId} is outside the ${GRID_COLS}-column grid`);
      if (e.RowSpan < 1 || e.RowSpan > MAX_ROW_SPAN) errs.push(`${s.Name}: layout element ${e.ElementId} RowSpan ${e.RowSpan}`);
    }
    for (let i = 0; i < grid.length; i++) for (let j = i + 1; j < grid.length; j++) {
      const a = grid[i]; const b = grid[j];
      if (a.ColumnIndex < b.ColumnIndex + b.ColumnSpan && b.ColumnIndex < a.ColumnIndex + a.ColumnSpan && a.RowIndex < b.RowIndex + b.RowSpan && b.RowIndex < a.RowIndex + a.RowSpan) errs.push(`${s.Name}: layout elements ${a.ElementId} and ${b.ElementId} overlap`);
    }
  }
  for (const g of def.FilterGroups || []) for (const sc of g.ScopeConfiguration.SelectedSheets.SheetVisualScopingConfigurations) {
    if (!sheetIds.has(sc.SheetId)) errs.push(`filter group ${g.FilterGroupId}: scoped to missing sheet ${sc.SheetId}`);
    for (const v of sc.VisualIds || []) if (ids.get(v)?.startsWith('visual') !== true) errs.push(`filter group ${g.FilterGroupId}: scoped to missing visual ${v}`);
  }
  for (const s of def.Sheets || []) for (const v of s.Visuals || []) {
    const [type, b] = Object.entries(v)[0];
    if (type !== 'FilledMapVisual' && type !== 'GeospatialMapVisual') continue;
    const fw = Object.values(b.ChartConfiguration?.FieldWells || {})[0] || {};
    if (!(fw.Geospatial || []).length) errs.push(`${s.Name} / ${b.VisualId}: a map needs a geospatial field`);
  }
  if (!(def.Sheets || []).length) errs.push('the analysis has no sheets (nothing converted)');
  else if (!(def.Sheets || []).some((s) => (s.Visuals || []).length)) errs.push('the analysis has no visuals (nothing converted — see the gaps)');
  return errs;
}

// ------------------------------------------------------------------ files
const esc = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');

export function writeOutputs(out, res, { reportMd }) {
  const qs = path.join(out, 'quicksight');
  fs.rmSync(qs, { recursive: true, force: true });
  fs.mkdirSync(path.join(qs, 'datasets'), { recursive: true });
  const w = (p, o) => fs.writeFileSync(p, typeof o === 'string' ? o : JSON.stringify(o, null, 2) + '\n');
  for (const d of res.built.datasets) w(path.join(qs, 'datasets', `${d.DataSetId}.json`), d);
  w(path.join(qs, 'analysis.json'), res.built.analysis);
  w(path.join(qs, 'dashboard.json'), res.built.dashboard);
  w(path.join(qs, 'datasources-needed.json'), { dataSources: res.built.dataSourcesNeeded });
  w(path.join(out, 'validation.json'), { errors: res.built.errors });
  w(path.join(out, 'gaps.json'), { gaps: res.gaps, warnings: res.warnings });
  w(path.join(out, 'parity-plan.json'), { analysisId: res.built.analysis.AnalysisId, dashboardId: res.built.dashboard.DashboardId, visuals: res.plan });
  w(path.join(out, 'summary.json'), res.summary);
  if (res.calcs) w(path.join(out, 'calcs.json'), { calcs: res.calcs });
  w(path.join(out, 'migration-report.md'), reportMd);
  return qs;
}

export function migrationReportMd(res, { tool, source, notes = [] }) {
  const s = res.summary;
  const L = [`# ${tool} → Amazon Quick Sight migration report: ${s.name}`, '', `Source: \`${source}\``, '', ...notes.map((n) => `> ${n}`), notes.length ? '' : null, '## Summary', '', '| Item | Count |', '|---|---|',
    ...Object.entries(s).filter(([k]) => k !== 'name').map(([k, v]) => `| ${k} | ${v} |`), ''].filter((x) => x !== null);
  if (res.built.errors.length) {
    L.push('## ⛔ Validation errors (fix before deploying)', '', ...res.built.errors.map((e) => `- ${e}`), '');
  }
  L.push('## Gaps (not converted; resolve with the owner)', '');
  if (!res.gaps.length) L.push('None.');
  else {
    L.push('| Kind | Where | Detail | Original |', '|---|---|---|---|');
    for (const g of res.gaps) L.push(`| ${g.kind} | ${esc([g.table, g.datasource, g.page, g.dashboard, g.worksheet, g.field].filter(Boolean).join(' / '))} | ${esc(g.detail)} | ${g.formula ? '`' + esc(String(g.formula).slice(0, 300)) + '`' : ''} |`);
  }
  L.push('', '## Warnings (converted; verify with parity)', '');
  if (!res.warnings.length) L.push('None.'); else for (const w of res.warnings) L.push(`- ${w}`);
  if (res.calcs?.length) {
    L.push('', '## Calculations', '', '| Where | Name | Source | Quick Sight / status |', '|---|---|---|---|');
    for (const c of res.calcs) L.push(`| ${esc(c.where)} | ${esc(c.name)} | \`${esc(String(c.source).slice(0, 300))}\` | ${c.expr ? '`' + esc(c.expr) + '`' : esc(c.status)} |`);
  }
  if (res.built.dataSourcesNeeded.length) {
    L.push('', '## Data sources to map', '', 'Each dataset reads a Quick Sight **data source** (the warehouse connection). Create one in the Quick Sight console (or reuse one), then map it in `sources.json`:', '',
      '```json', JSON.stringify(Object.fromEntries(res.built.dataSourcesNeeded.map((d) => [d.key || '*', '<data source id or ARN>'])), null, 2), '```', '',
      '| Dataset | Connection | Server | Database |', '|---|---|---|---|', ...res.built.dataSourcesNeeded.map((d) => `| ${esc(d.dataset)} | ${esc(d.key)} | ${esc(d.server)} | ${esc(d.database)} |`));
  }
  L.push('', '## Next steps', '',
    '1. Resolve the data sources above (`--sources sources.json`) and re-run `migrate.mjs` until there are no validation errors.',
    '2. Review every gap with the owner, then deploy: `node scripts/migrate.mjs … --deploy --owner <Quick Sight user or group ARN>` (creates / updates the datasets, analysis and dashboard).',
    '3. Open the dashboard in the Amazon Quick console, export each visual to CSV (⋯ → Export to CSV) into one folder as `<VisualId>.csv`, and run `node scripts/parity.mjs` (see SKILL.md).', '');
  return L.join('\n');
}
