// Source-neutral Power BI builder: semantic model (TMSL), report spec, parity plan,
// migration report and output writer, shared by the *-to-powerbi converters whose
// source tools have no model of their own to reuse (Looker, ThoughtSpot, Domo, ...).
// Canonical copy: shared/lib/powerbi/ (vendored into every *-to-powerbi plugin).
//
//   const kit = new PbiKit('looker-to-powerbi');
//   const t = kit.addTable({ name, conn, rel, columns: [{ name, dataType, sourceColumn }] });
//   kit.addMeasure(t.name, { name: 'Revenue', dax: 'SUM(...)', format: '\\$#,0.00' });
//   kit.addRelationship({ from: ['Orders', 'customer_id'], to: ['Customers', 'id'] });
//   const p = kit.page('Overview');
//   kit.visual(p, { kind: 'column', title, category: [col], values: [meas], position });
//   const res = kit.result('My Report');   // { tmsl, report, files, parityPlan, summary, gaps, warnings }
//   writeOutputs(outDir, res, { reportMd: migrationReportMd(res, { tool: 'Looker', source }) });

import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { partitionM, M_TYPE } from './mquery.mjs';
import { pbipFiles } from './pbip.mjs';
import { daxCol, daxMeasure, daxStr, daxTable } from './daxfmt.mjs';

export const hid = (...p) => createHash('sha1').update(p.join('|')).digest('hex').slice(0, 20);
export const DATA_TYPES = new Set(['string', 'int64', 'double', 'decimal', 'dateTime', 'boolean']);
const NUMERIC = new Set(['int64', 'double', 'decimal']);
const KEYISH = /(^id$|_id$|_key$|^key$|_code$|^pk$)/i;
const esc = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');

// Format string helpers: common source formats -> Power BI format strings
export const FORMATS = {
  usd: '\\$#,0.00;(\\$#,0.00);\\$#,0.00', usd0: '\\$#,0', eur: '€#,0.00', gbp: '£#,0.00',
  int: '#,0', decimal0: '#,0', decimal1: '#,0.0', decimal2: '#,0.00', decimal3: '#,0.000',
  percent0: '0%', percent1: '0.0%', percent2: '0.00%', percent: '0.00%', date: 'yyyy-mm-dd', datetime: 'yyyy-mm-dd hh:nn:ss',
};

// ------------------------------------------------------------------ model

export class PbiKit {
  constructor(tool) {
    this.tool = tool;
    this.tables = new Map();
    this.relationships = [];
    this.measureNames = new Set();
    this.gaps = [];
    this.warnings = [];
    this.pages = [];
    this.flagged = new Set();
    this.measureLog = []; // { table, name, dax, source } for the migration report
  }

  gap(kind, detail, extra = {}) { this.gaps.push({ kind, detail, ...extra }); }
  gapOnce(key, kind, detail, extra = {}) { if (!this.flagged.has(key)) { this.flagged.add(key); this.gap(kind, detail, extra); } }
  warn(msg) { if (!this.warnings.includes(msg)) this.warnings.push(msg); }

  uniqueTable(base) {
    const b = String(base || 'Table').replace(/[\x00-\x1f]/g, '').trim() || 'Table';
    let n = b; let k = 2;
    while ([...this.tables.keys()].some((x) => x.toLowerCase() === n.toLowerCase())) n = `${b} (${k++})`;
    return n;
  }

  // conn/rel feed mquery.partitionM; `m` (array of lines or a string) overrides them.
  addTable({ name, conn, rel, m, columns = [], hidden, description, source, calc }) {
    const t = { name: this.uniqueTable(name), conn, rel, m, columns: [], measures: [], hidden: !!hidden, description, source, calc };
    this.tables.set(t.name, t);
    for (const c of columns) this.addColumn(t.name, c);
    return t;
  }

  table(name) { return this.tables.get(name); }

  uniqueInTable(t, base) {
    const taken = (n) => t.columns.some((c) => c.name.toLowerCase() === n.toLowerCase()) || t.measures.some((m) => m.name.toLowerCase() === n.toLowerCase());
    let n = String(base); let k = 2;
    while (taken(n)) n = `${base} (${k++})`;
    return n;
  }

  addColumn(tableName, { name, dataType = 'string', sourceColumn, format, hidden, description, dataCategory, sortByColumn, summarizeBy }) {
    const t = this.tables.get(tableName);
    if (!DATA_TYPES.has(dataType)) dataType = 'string';
    const col = { name: this.uniqueInTable(t, name), dataType, sourceColumn: sourceColumn ?? name };
    col.summarizeBy = summarizeBy || (NUMERIC.has(dataType) && !KEYISH.test(col.name) ? 'sum' : 'none');
    if (format) col.formatString = format;
    if (hidden) col.isHidden = true;
    if (description) col.description = String(description);
    if (dataCategory) col.dataCategory = dataCategory;
    if (sortByColumn) col.sortByColumn = sortByColumn;
    t.columns.push(col);
    return col.name;
  }

  addCalcColumn(tableName, { name, dax, dataType = 'string', format, hidden, description }) {
    const t = this.tables.get(tableName);
    const col = { name: this.uniqueInTable(t, name), type: 'calculated', dataType: DATA_TYPES.has(dataType) ? dataType : 'string', expression: dax, summarizeBy: 'none' };
    if (format) col.formatString = format;
    if (hidden) col.isHidden = true;
    if (description) col.description = String(description);
    t.columns.push(col);
    return col.name;
  }

  // measure names are unique model-wide and must not equal a column name in their table
  uniqueMeasure(tableName, base) {
    const t = this.tables.get(tableName);
    let n = String(base).replace(/[\[\]]/g, '').trim() || 'Measure'; const b = n; let k = 2;
    while (this.measureNames.has(n.toLowerCase()) || t.columns.some((c) => c.name.toLowerCase() === n.toLowerCase())) n = `${b} (${k++})`;
    return n;
  }

  addMeasure(tableName, { name, dax, format, description, hidden, folder, source }) {
    const t = this.tables.get(tableName);
    const m = { name: this.uniqueMeasure(tableName, name), expression: dax };
    if (format) m.formatString = format;
    if (description) m.description = String(description);
    if (hidden) m.isHidden = true;
    if (folder) m.displayFolder = folder;
    t.measures.push(m);
    this.measureNames.add(m.name.toLowerCase());
    this.measureLog.push({ table: tableName, name: m.name, dax, source });
    return m.name;
  }

  // BLANK() placeholder that keeps the source expression; always paired with a gap
  addPlaceholder(tableName, { name, source, reason, format }) {
    this.gap('calc', reason, { table: tableName, field: name, formula: source });
    return this.addMeasure(tableName, { name, dax: 'BLANK()', format, description: `untranslated (${reason}): ${source}`, source });
  }

  connected(a, b) {
    const adj = new Map();
    for (const r of this.relationships) {
      if (r.isActive === false) continue;
      for (const [x, y] of [[r.fromTable, r.toTable], [r.toTable, r.fromTable]]) { if (!adj.has(x)) adj.set(x, new Set()); adj.get(x).add(y); }
    }
    const seen = new Set([a]); const q = [a];
    while (q.length) { const x = q.shift(); if (x === b) return true; for (const y of adj.get(x) || []) if (!seen.has(y)) { seen.add(y); q.push(y); } }
    return false;
  }

  // many (from) -> one (to). Returns the relationship, or null when it duplicates one.
  addRelationship({ from, to, active = true, bothDirections = false, oneToOne = false, note }) {
    const [fromTable, fromColumn] = from; const [toTable, toColumn] = to;
    if (fromTable === toTable) { this.gap('model', `self-join ${fromTable}.${fromColumn} -> ${toColumn} has no Power BI relationship equivalent; add a role-playing copy of the table`); return null; }
    if (this.relationships.some((r) => r.fromTable === fromTable && r.toTable === toTable && r.fromColumn === fromColumn && r.toColumn === toColumn)) return null;
    const rel = { name: randomUUID(), fromTable, fromColumn, toTable, toColumn };
    if (oneToOne) { rel.fromCardinality = 'one'; rel.toCardinality = 'one'; }
    if (bothDirections || oneToOne) rel.crossFilteringBehavior = 'bothDirections';
    if (!active || this.connected(fromTable, toTable)) {
      rel.isActive = false;
      if (active) this.warn(`relationship ${fromTable}[${fromColumn}] -> ${toTable}[${toColumn}] added INACTIVE: the tables are already connected (ambiguous path)${note ? ` — ${note}` : ''}; measures that need it must use USERELATIONSHIP`);
    }
    this.relationships.push(rel);
    return rel;
  }

  // many-to-one path exists from `from` to `to` along active relationships
  reaches(from, to) {
    if (from === to) return true;
    const seen = new Set([from]); const q = [from];
    while (q.length) {
      const x = q.shift();
      for (const r of this.relationships) {
        if (r.isActive === false || r.fromTable !== x || seen.has(r.toTable)) continue;
        if (r.toTable === to) return true;
        seen.add(r.toTable); q.push(r.toTable);
      }
    }
    return false;
  }

  // What-if / list parameter: a disconnected table + a "<name> Value" measure.
  addParameter({ name, dataType = 'double', values, min, max, step = 1, current }) {
    const tn = this.uniqueTable(name);
    const col = name;
    let dax;
    if (values?.length) {
      const lit = (v) => (NUMERIC.has(dataType) ? String(Number(v)) : daxStr(v));
      dax = `DATATABLE(${daxStr(col)}, ${dataType === 'string' ? 'STRING' : dataType === 'int64' ? 'INTEGER' : 'DOUBLE'}, {${values.map((v) => `{${lit(v)}}`).join(', ')}})`;
    } else {
      dax = `SELECTCOLUMNS(GENERATESERIES(${min ?? 0}, ${max ?? 100}, ${step}), ${daxStr(col)}, [Value])`;
    }
    const t = { name: tn, columns: [{ name: col, dataType, sourceColumn: `[${col}]`, type: 'calculatedTableColumn', isNameInferred: true, isDataTypeInferred: true, summarizeBy: 'none' }], measures: [], calc: dax };
    this.tables.set(tn, t);
    const def = current === undefined || current === null ? (values?.[0] ?? min ?? 0) : current;
    const defLit = NUMERIC.has(dataType) ? String(Number(def)) : daxStr(def);
    const measure = this.addMeasure(tn, { name: `${name} Value`, dax: `SELECTEDVALUE(${daxCol(tn, col)}, ${defLit})` });
    return { table: tn, column: col, measure };
  }

  // Implicit aggregation of a column (chart "Sum of X") -> reusable explicit measure
  aggMeasure(tableName, column, agg = 'sum', { name, format } = {}) {
    const AGG = { sum: ['SUM', 'Sum of'], avg: ['AVERAGE', 'Average of'], average: ['AVERAGE', 'Average of'], min: ['MIN', 'Min of'], max: ['MAX', 'Max of'],
      count: ['COUNT', 'Count of'], countd: ['DISTINCTCOUNTNOBLANK', 'Distinct count of'], median: ['MEDIAN', 'Median of'], stdev: ['STDEV.S', 'Std dev of'], var: ['VAR.S', 'Variance of'] };
    const [fn, label] = AGG[agg] || AGG.sum;
    const key = `agg|${tableName}|${column}|${fn}`;
    this.aggCache ||= new Map();
    if (this.aggCache.has(key)) return this.aggCache.get(key);
    const col = this.tables.get(tableName)?.columns.find((c) => c.name === column);
    const dax = fn === 'COUNT' && col && !NUMERIC.has(col.dataType) ? `COUNTA(${daxCol(tableName, column)})` : `${fn}(${daxCol(tableName, column)})`;
    const m = this.addMeasure(tableName, { name: name || `${label} ${column}`, dax, format: format ?? col?.formatString, hidden: false });
    this.aggCache.set(key, m);
    return m;
  }

  // ------------------------------------------------------------------ report

  page(name, { width = 1280, height = 720, id } = {}) {
    // page names are unique in Power BI (two dashboards with one name -> "Name (2)")
    const base = String(name || `Page ${this.pages.length + 1}`).trim() || `Page ${this.pages.length + 1}`;
    let pname = base; let k = 2;
    while (this.pages.some((x) => x.name.toLowerCase() === pname.toLowerCase())) pname = `${base} (${k++})`;
    const p = { id: id || hid('page', this.pages.length, name), name: pname, width, height, visuals: [] };
    this.pages.push(p);
    return p;
  }

  // grid units -> pixels (Looker 24 cols, Domo 60, ThoughtSpot 12, ...)
  static grid(cell, { cols = 24, rowH = 40, width = 1280, pad = 4 } = {}) {
    const cw = width / cols;
    return { x: Math.round(cell.col * cw) + pad, y: Math.round(cell.row * rowH) + pad, width: Math.max(60, Math.round(cell.width * cw) - 2 * pad), height: Math.max(40, Math.round(cell.height * rowH) - 2 * pad) };
  }

  // Lay visuals without positions out two per row, below whatever already has a position
  // (a slicer row, cells from the source's grid), so nothing lands on top of them.
  static autoLayout(page, { width = 1280, rowH = 300, perRow = 2 } = {}) {
    const placed = page.visuals.filter((v) => v.position);
    const top = placed.length ? Math.max(...placed.map((v) => v.position.y + v.position.height)) + 8 : 8;
    let k = 0;
    for (const v of page.visuals) {
      if (v.position) continue;
      const w = Math.floor((width - 16) / perRow);
      v.position = { x: 8 + (k % perRow) * w, y: top + Math.floor(k / perRow) * rowH, width: w - 8, height: rowH - 8, z: (placed.length + k) * 1000 };
      k++;
    }
    const bottom = Math.max(0, ...page.visuals.map((v) => v.position.y + v.position.height));
    page.height = Math.max(page.height, Math.ceil((bottom + 16) / 10) * 10);
  }

  // spec: { kind, title, category, series, values, x, y, size, details, rows, columns, text,
  //         horizontal, stacked, percent, position, filters: [{ binding, include|exclude, dataType }],
  //         parityFilters: [...same, applied only in the parity DAX (source default state)], sourceId }
  // bindings: { kind: 'column', table, column, label } | { kind: 'measure', table, measure, label }
  visual(page, spec) {
    const title = spec.title || '';
    const note = (detail) => this.gap('visual', detail, { page: page.name, title });
    const q = {};
    let visualType;
    const cat = spec.category || []; const ser = spec.series || []; const val = spec.values || [];
    const k = spec.kind;
    switch (k) {
      case 'text': visualType = 'textbox'; break;
      case 'slicer': visualType = 'slicer'; q.Values = cat.length ? cat : val; break;
      case 'card': visualType = val.length > 1 ? 'multiRowCard' : 'card'; q.Values = val; break;
      case 'gauge': visualType = 'gauge'; q.Y = val.slice(0, 1); if (val[1]) q.TargetValue = [val[1]]; break;
      case 'column': case 'bar': {
        const h = k === 'bar' || spec.horizontal;
        visualType = spec.percent ? (h ? 'hundredPercentStackedBarChart' : 'hundredPercentStackedColumnChart')
          : spec.stacked && ser.length ? (h ? 'barChart' : 'columnChart') : (h ? 'clusteredBarChart' : 'clusteredColumnChart');
        q.Category = cat; q.Y = val; if (ser.length) q.Series = ser.slice(0, 1);
        break;
      }
      case 'line': visualType = 'lineChart'; q.Category = cat; q.Y = val; if (ser.length) q.Series = ser.slice(0, 1); break;
      case 'area': visualType = spec.stacked ? 'stackedAreaChart' : 'areaChart'; q.Category = cat; q.Y = val; if (ser.length) q.Series = ser.slice(0, 1); break;
      case 'combo': visualType = 'lineClusteredColumnComboChart'; q.Category = cat; q.Y = spec.y || val.slice(0, 1); q.Y2 = spec.y2 || val.slice(1); break;
      case 'pie': case 'donut': visualType = k === 'pie' ? 'pieChart' : 'donutChart'; q.Category = cat.length ? cat : ser; q.Y = val.slice(0, 1); break;
      case 'funnel': visualType = 'funnel'; q.Category = cat; q.Y = val.slice(0, 1); break;
      case 'waterfall': visualType = 'waterfallChart'; q.Category = cat; q.Y = val.slice(0, 1); break;
      case 'treemap': visualType = 'treemap'; q.Group = cat; q.Values = val.slice(0, 1); break;
      case 'scatter': visualType = 'scatterChart'; q.Category = spec.details || cat; q.X = spec.x || val.slice(0, 1); q.Y = spec.y || val.slice(1, 2); if (spec.size?.length) q.Size = spec.size; if (ser.length) q.Series = ser.slice(0, 1); break;
      case 'map': visualType = 'map'; q.Category = cat; if (val[0]) q.Size = [val[0]]; this.warn(`${title || 'map'}: set the location column's Data category (Country, State, City, Latitude/Longitude) in the model`); break;
      case 'filledMap': visualType = 'filledMap'; q.Category = cat; if (val[0]) q.Values = [val[0]]; this.warn(`${title || 'map'}: set the location column's Data category in the model`); break;
      case 'matrix': visualType = 'pivotTable'; q.Rows = spec.rows || cat; if ((spec.columns || ser).length) q.Columns = spec.columns || ser; q.Values = val; break;
      case 'table': default:
        if (k && k !== 'table') note(`${k} visual rendered as a table`);
        visualType = 'tableEx'; q.Values = [...cat, ...ser, ...val];
    }
    for (const r of Object.keys(q)) if (!q[r]?.length) delete q[r];
    if (visualType !== 'textbox' && !Object.keys(q).length) { note('visual has no fields that converted; skipped'); return null; }
    const needsY = { clusteredColumnChart: 'Y', clusteredBarChart: 'Y', columnChart: 'Y', barChart: 'Y', lineChart: 'Y', areaChart: 'Y', stackedAreaChart: 'Y', pieChart: 'Y', donutChart: 'Y', funnel: 'Y', waterfallChart: 'Y', hundredPercentStackedBarChart: 'Y', hundredPercentStackedColumnChart: 'Y', lineClusteredColumnComboChart: 'Y', gauge: 'Y', treemap: 'Values', card: 'Values', multiRowCard: 'Values' };
    if (needsY[visualType] && !q[needsY[visualType]]) {
      const all = Object.values(q).flat(); for (const r of Object.keys(q)) delete q[r]; q.Values = all; visualType = 'tableEx';
    }
    const v = {
      id: spec.id || hid('v', page.id, page.visuals.length, title), visualType, title, query: q,
      filters: (spec.filters || []).filter((f) => f.binding?.kind === 'column'),
      parityFilters: (spec.parityFilters || []).filter((f) => f.binding?.kind === 'column'),
      objectId: spec.sourceId, dropdown: spec.dropdown, text: spec.text,
    };
    if (visualType === 'textbox') { v.text = spec.text ?? title; delete v.query; }
    if (spec.position) v.position = { z: page.visuals.length * 1000, ...spec.position };
    if (spec.topN?.binding && spec.topN.by && spec.topN.n) v.topN = spec.topN;   // Top N of a column ranked by a measure (pbip.mjs emits it)
    page.visuals.push(v);
    return v;
  }

  parityPlan() {
    const out = [];
    for (const page of this.pages) for (const v of page.visuals) {
      if (!v.query || v.visualType === 'slicer') continue;
      const fields = Object.values(v.query).flat();
      const dims = dedupe(fields.filter((b) => b.kind === 'column'));
      const meas = dedupe(fields.filter((b) => b.kind === 'measure'));
      if (!meas.length) continue;
      const filt = [...v.filters, ...v.parityFilters].map(filterDax).filter(Boolean);
      const args = [...dims.map((d) => daxCol(d.table, d.column)), ...filt, ...meas.map((m) => `${daxStr(m.measure)}, ${daxMeasure(m.measure)}`)];
      out.push({
        kind: 'chart', page: page.name, visualId: v.id, objectId: v.objectId, title: v.title, visualType: v.visualType,
        dimensions: dims.map((d) => ({ table: d.table, column: d.column, dataType: this.tables.get(d.table)?.columns.find((c) => c.name === d.column)?.dataType, sourceCaption: d.label ?? d.column, sourceField: d.sourceField, derivation: d.derivation })),
        measures: meas.map((m) => ({ measure: m.measure, sourceCaption: m.label ?? m.measure, sourceField: m.sourceField, expr: m.sourceExpr })),
        filters: [...v.filters, ...v.parityFilters].map((f) => ({ table: f.binding.table, column: f.binding.column, include: f.include, exclude: f.exclude, excludeBlank: f.excludeBlank, range: f.range, notBlank: f.notBlank })),
        dax: dims.length || filt.length ? `EVALUATE SUMMARIZECOLUMNS(${args.join(', ')})` : `EVALUATE ROW(${meas.map((m) => `${daxStr(m.measure)}, ${daxMeasure(m.measure)}`).join(', ')})`,
      });
    }
    return out;
  }

  // ------------------------------------------------------------------ TMSL + files

  mExpression(t) {
    if (t.m) return Array.isArray(t.m) ? t.m : String(t.m).split('\n');
    const types = t.rel?.kind === 'table' && ['textscan', 'excel-direct'].includes(t.conn?.class)
      ? t.columns.filter((c) => !c.type && c.dataType !== 'string').map((c) => [c.sourceColumn, M_TYPE[c.dataType]]) : null;
    const pm = partitionM(t.conn, t.rel || { kind: 'table' }, null, types);
    if (!pm.ok) this.gapOnce(`src:${t.name}`, 'connection', `${t.name}: ${pm.note}`, { table: t.name });
    return pm.ok ? pm.expression : pm.expression.map((l) => l.replace('tableau-to-powerbi', this.tool));
  }

  toTmsl(name) {
    const tables = [];
    for (const t of this.tables.values()) {
      const out = { name: t.name, columns: t.columns };
      if (t.calc) out.partitions = [{ name: t.name, mode: 'import', source: { type: 'calculated', expression: t.calc } }];
      else out.partitions = [{ name: t.name, mode: 'import', source: { type: 'm', expression: this.mExpression(t) } }];
      if (t.hidden) out.isHidden = true;
      if (t.description) out.description = String(t.description);
      if (t.measures.length) out.measures = t.measures;
      tables.push(out);
    }
    return {
      name,
      compatibilityLevel: 1567,
      model: {
        culture: 'en-US',
        dataAccessOptions: { legacyRedirects: true, returnErrorValuesAsNull: true },
        defaultPowerBIDataSourceVersion: 'powerBI_V3',
        sourceQueryCulture: 'en-US',
        tables,
        relationships: this.relationships,
        annotations: [{ name: this.tool, value: 'generated' }],
      },
    };
  }

  result(name, extraSummary = {}) {
    for (const p of this.pages) PbiKit.autoLayout(p);
    const tmsl = this.toTmsl(name);
    const report = { pages: this.pages };
    const files = pbipFiles(name, tmsl, report);
    const parityPlan = this.parityPlan();
    const tables = tmsl.model.tables;
    const summary = {
      name,
      tables: tables.length,
      columns: tables.reduce((s, t) => s + t.columns.filter((c) => !c.type).length, 0),
      calculatedColumns: tables.reduce((s, t) => s + t.columns.filter((c) => c.type === 'calculated').length, 0),
      measures: tables.reduce((s, t) => s + (t.measures?.length || 0), 0),
      relationships: this.relationships.length,
      pages: this.pages.length,
      visuals: this.pages.reduce((s, p) => s + p.visuals.length, 0),
      parityChecks: parityPlan.length,
      ...extraSummary,
      gaps: this.gaps.length,
      warnings: this.warnings.length,
    };
    return { name, tmsl, report, files, parityPlan, summary, gaps: this.gaps, warnings: this.warnings, measures: this.measureLog };
  }
}

function same(a, b) { return a.kind === b.kind && a.table === b.table && (a.column || a.measure) === (b.column || b.measure); }
function dedupe(list) { const out = []; for (const x of list) if (!out.some((y) => same(x, y))) out.push(x); return out; }

export function daxLiteral(v, dataType) {
  if (v === null || v === undefined) return 'BLANK()';
  if (NUMERIC.has(dataType) && /^-?\d+(\.\d+)?$/.test(String(v).trim())) return String(v).trim();
  if (dataType === 'boolean') return /^(true|yes|1)$/i.test(String(v)) ? 'TRUE()' : 'FALSE()';
  if (dataType === 'dateTime') {
    const m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}):(\d{2}))?/.exec(String(v));
    if (m) return m[4] ? `DATE(${+m[1]}, ${+m[2]}, ${+m[3]}) + TIME(${+m[4]}, ${+m[5]}, ${+m[6]})` : `DATE(${+m[1]}, ${+m[2]}, ${+m[3]})`;
  }
  return daxStr(v);
}

// visual filter -> SUMMARIZECOLUMNS filter-table argument
export function filterDax(f) {
  const b = f.binding; const col = daxCol(b.table, b.column);
  if (f.notBlank) return `KEEPFILTERS(FILTER(ALL(${col}), NOT ISBLANK(${col})))`;
  if (f.range) {
    const parts = [];
    if (f.range.min !== undefined && f.range.min !== null) parts.push(`${col} >= ${daxLiteral(f.range.min, f.dataType)}`);
    if (f.range.max !== undefined && f.range.max !== null) parts.push(`${col} ${f.range.maxExclusive ? '<' : '<='} ${daxLiteral(f.range.max, f.dataType)}`);
    return parts.length ? `KEEPFILTERS(FILTER(ALL(${col}), ${parts.join(' && ')}))` : null;
  }
  const vals = (f.include || f.exclude || []).map((v) => daxLiteral(v, f.dataType));
  if (!vals.length) return null;
  const list = `{${vals.join(', ')}}`;
  if (f.include) return `KEEPFILTERS(TREATAS(${list}, ${col}))`;
  return f.excludeBlank ? `KEEPFILTERS(FILTER(ALL(${col}), NOT ISBLANK(${col}) && NOT (${col} IN ${list})))` : `KEEPFILTERS(FILTER(ALL(${col}), NOT (${col} IN ${list})))`;
}

// ------------------------------------------------------------------ outputs

export const safeName = (s, fallback = 'Migration') => String(s ?? '').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim().slice(0, 100) || fallback;

export function writeOutputs(out, res, { reportMd, ir } = {}) {
  fs.mkdirSync(out, { recursive: true });
  const pbipDir = path.join(out, 'pbip');
  fs.rmSync(pbipDir, { recursive: true, force: true });
  for (const [rel, content] of Object.entries(res.files)) {
    const p = path.join(pbipDir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  }
  const w = (f, o) => fs.writeFileSync(path.join(out, f), typeof o === 'string' ? o : JSON.stringify(o, null, 2) + '\n');
  if (ir) w('ir.json', ir);
  w('gaps.json', { gaps: res.gaps, warnings: res.warnings });
  w('parity-plan.json', { model: res.name, visuals: res.parityPlan });
  w('summary.json', res.summary);
  if (reportMd) w('migration-report.md', reportMd);
  return path.join(pbipDir, `${res.name}.pbip`);
}

export function migrationReportMd(res, { tool, source, notes = [], nextSteps = [] }) {
  const s = res.summary;
  const L = [`# ${tool} → Power BI migration report: ${s.name}`, '', `Source: \`${source}\``, '', '## Summary', '', '| Item | Count |', '|---|---|',
    ...Object.entries(s).filter(([k]) => k !== 'name').map(([k, v]) => `| ${k} | ${v} |`), '', '## Gaps (not converted; fix by hand)', ''];
  if (!res.gaps.length) L.push('None.');
  else {
    L.push('| Kind | Where | Detail | Original |', '|---|---|---|---|');
    for (const g of res.gaps) L.push(`| ${g.kind} | ${esc([g.table, g.page, g.title, g.field].filter(Boolean).join(' / '))} | ${esc(g.detail)} | ${g.formula ? '`' + esc(g.formula) + '`' : ''} |`);
  }
  L.push('', '## Warnings (converted; verify with parity)', '');
  if (!res.warnings.length) L.push('None.'); else for (const w of res.warnings) L.push(`- ${w}`);
  if (notes.length) L.push('', '## Notes', '', ...notes.map((n) => `- ${n}`));
  L.push('', '## Measures', '', `| Table | Measure | DAX | ${tool} |`, '|---|---|---|---|');
  for (const m of res.measures) L.push(`| ${esc(m.table)} | ${esc(m.name)} | \`${esc(m.dax)}\` | ${m.source ? '`' + esc(m.source) + '`' : ''} |`);
  L.push('', '## Next steps', '',
    '1. Open the `.pbip` in Power BI Desktop; set the data source credentials (and any server flagged above) in Transform data → Data source settings, then Refresh.',
    '2. Fix every gap with the user (placeholders return BLANK and keep the original expression in their description).',
    ...nextSteps.map((x, k) => `${k + 3}. ${x}`),
    `${nextSteps.length + 3}. Run parity: \`node scripts/parity.mjs --work <WORK> ...\` — the migration is not done until parity passes.`, '');
  return L.join('\n');
}

// ------------------------------------------------------------------ parity CLI core

const fname = (s) => String(s).replace(/[<>:"/\\|?*]/g, '_');
const rowsOf = (j) => j?.results?.[0]?.tables?.[0]?.rows || j?.rows || j;

// Source side: CSV per visual in sourceDir (<objectId>.csv or <title>.csv) or a
// loader(plan) -> rows | null. Power BI side: executeQueries on the published model or
// pbiResultsDir/<visualId>.json.
export async function runParity({ work, sourceLabel, sourceDir, sourceRows, pbiResultsDir, workspace, dataset, tolerance = 0.01 }) {
  const { parseCsv, compareVisual } = await import('./parity.mjs');
  const plan = JSON.parse(fs.readFileSync(path.join(work, 'parity-plan.json'), 'utf8')).visuals;
  const tol = { abs: Number(tolerance), rel: 1e-6 };
  let run;
  if (pbiResultsDir) {
    run = async (v) => { const p = path.join(pbiResultsDir, `${fname(v.visualId)}.json`); return fs.existsSync(p) ? rowsOf(JSON.parse(fs.readFileSync(p, 'utf8'))) : null; };
  } else {
    const pubPath = path.join(work, 'publish.json');
    const pub = fs.existsSync(pubPath) ? JSON.parse(fs.readFileSync(pubPath, 'utf8')) : {};
    const ws = workspace || pub.workspaceId; const ds = dataset || pub.semanticModelId;
    if (!ws || !ds) throw new Error('no published model: run migrate.mjs --publish, pass --workspace/--dataset, or use --pbi-results-dir');
    const { executeQuery } = await import('./fabric.mjs');
    run = (v) => executeQuery(ws, ds, v.dax);
  }
  const results = [];
  for (const v of plan) {
    const base = { kind: v.kind, page: v.page, title: v.title, visualType: v.visualType, visualId: v.visualId };
    let src = null;
    try {
      if (sourceRows) src = await sourceRows(v);
      if (!src && sourceDir) {
        const p = [v.objectId, v.title, v.visualId].filter(Boolean).map((k) => path.join(sourceDir, `${fname(k)}.csv`)).find((x) => fs.existsSync(x));
        if (p) src = parseCsv(fs.readFileSync(p, 'utf8'));
      }
    } catch (e) { results.push({ ...base, verdict: 'SOURCE_ERROR', detail: e.message }); continue; }
    if (!src) { results.push({ ...base, verdict: 'NO_SOURCE_DATA', detail: `export the ${sourceLabel} tile's data to ${sourceDir || '<source-csv-dir>'}/${fname(v.objectId || v.title)}.csv` }); continue; }
    let rows;
    try { rows = await run(v); } catch (e) { results.push({ ...base, verdict: 'QUERY_ERROR', detail: e.message, dax: v.dax }); continue; }
    if (!rows) { results.push({ ...base, verdict: 'NO_TARGET_DATA', detail: 'no Power BI result' }); continue; }
    results.push({ ...base, ...compareVisual(v, src, rows, tol) });
  }
  const counts = results.reduce((m, x) => ({ ...m, [x.verdict]: (m[x.verdict] || 0) + 1 }), {});
  fs.writeFileSync(path.join(work, 'parity.json'), JSON.stringify({ counts, results }, null, 2) + '\n');
  const md = ['# Parity report', '', `Verdicts: ${Object.entries(counts).map(([k, n]) => `${k} ${n}`).join(' · ')}`, '', '| Page | Title | Verdict | Detail |', '|---|---|---|---|'];
  for (const x of results) {
    const d = x.verdict === 'FAIL' ? `${x.mismatchCount} mismatches, ${x.missingCount} missing, ${x.extraCount} extra rows`
      : x.verdict === 'UNMATCHED_COLUMNS' ? `unmatched: ${x.unmatched.join(', ')} (${sourceLabel} headers: ${x.tableauHeaders.join(', ')})`
        : x.verdict === 'PASS' ? `${x.rows.tableau} rows` : x.detail || '';
    md.push(`| ${esc(x.page)} | ${esc(x.title)} | ${x.verdict} | ${esc(d)} |`);
  }
  fs.writeFileSync(path.join(work, 'parity-report.md'), md.join('\n') + '\n');
  return { counts, results, ok: results.length > 0 && results.every((x) => x.verdict === 'PASS') };
}

export { daxCol, daxMeasure, daxStr, daxTable };
