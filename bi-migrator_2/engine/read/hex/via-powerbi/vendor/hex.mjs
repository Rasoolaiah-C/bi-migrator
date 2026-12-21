// Hex project (YAML export) -> Power BI model + report.
//
// SQL cells become import tables running the same SQL (SQL cells over other dataframes are
// inlined as CTEs); METRIC cells become cards; EXPLORE / chart cells become visuals with
// explicit aggregate measures; the app layout (tabs, rows, 120-unit columns) becomes pages.
// Python cells, writeback and inputs without defaults are gaps.

import fs from 'node:fs';
import path from 'node:path';
import { parseYaml } from '../../../../lib/powerbi/yaml.mjs';
import { PbiKit, hid, daxTable } from '../../../../lib/powerbi/kit.mjs';
import { selectOutputColumns, warehouseName, inferType, addQueryTable, aggKey } from '../../../../lib/powerbi/sqlreport.mjs';
import { parseCsv } from '../../../../lib/powerbi/parity.mjs';

const TYPE = { FLOAT: 'double', DOUBLE: 'double', NUMBER: 'double', INTEGER: 'int64', INT: 'int64', BIGINT: 'int64', VARCHAR: 'string', STRING: 'string', TEXT: 'string', DATE: 'dateTime', DATETIME: 'dateTime', TIMESTAMP: 'dateTime', BOOLEAN: 'boolean' };
const LABEL = { sum: 'Sum of', avg: 'Average of', min: 'Min of', max: 'Max of', count: 'Count of', countd: 'Distinct count of', median: 'Median of' };
const COUNT_STAR = '_HEX_COUNT_STAR_ARG_';

export function loadHex(inputs) {
  const files = inputs.flatMap((p) => { const st = fs.statSync(p); return st.isDirectory() ? fs.readdirSync(p).map((f) => path.join(p, f)) : [p]; });
  const projects = []; const results = new Map();
  for (const f of files) {
    if (/\.csv$/i.test(f)) { results.set(path.basename(f, '.csv'), parseCsv(fs.readFileSync(f, 'utf8'))); continue; }
    if (/\.ya?ml$/i.test(f)) { const y = parseYaml(fs.readFileSync(f, 'utf8')); if (y?.cells) projects.push(y); }
  }
  return { projects, results };
}

export class HexConverter {
  constructor(input, { sources = {}, dialect } = {}) {
    this.input = input;
    this.kit = new PbiKit('hex-to-powerbi');
    this.sources = sources;
    this.dialectOpt = dialect;
    this.frames = new Map(); // dataframe name -> { table, cols, types, sql }
    this.charts = new Map();
  }
  warn(m) { this.kit.warn(m); }

  connFor(id) {
    const pick = this.sources[id] || this.sources['*'];
    if (!pick) { this.kit.gapOnce(`conn:${id}`, 'connection', `Hex data connection ${id}: pass --sources with { "${id}": { "class": "snowflake", "server": "...", "warehouse": "...", "dbname": "..." } }`); return null; }
    const conn = { ...pick };
    if (!conn.server) { this.kit.gapOnce(`srv:${id}`, 'connection', `data connection ${id}: no server in --sources`); conn.server = '<server>'; }
    if (!conn.dbname && ['snowflake', 'postgres', 'redshift', 'sqlserver', 'mysql'].includes(conn.class)) { this.kit.gapOnce(`db:${id}`, 'connection', `data connection ${id}: add "dbname" to --sources`); conn.dbname = '<DATABASE>'; }
    return conn;
  }

  build() {
    for (const p of this.input.projects) this.project(p);
    if (!this.input.projects.length) this.kit.gap('report', 'no Hex project YAML in the input');
    return this;
  }

  // Jinja {{ var }} -> input cell default
  jinja(sql, inputs) {
    let gap = null;
    const out = String(sql).replace(/\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*(?:\|[^}]*)?\}\}/g, (m, n) => {
      if (!inputs.has(n)) { gap = n; return m; }
      const v = inputs.get(n);
      this.warn(`SQL input {{ ${n} }} replaced with its default ${JSON.stringify(v)} — add a Power Query parameter if users change it`);
      return typeof v === 'string' ? `'${v.replace(/'/g, "''")}'` : String(v);
    });
    if (gap || /\{%/.test(out)) return { gap: gap ? `input {{ ${gap} }} has no default` : 'Jinja {% %} block' };
    return { sql: out };
  }

  sqlCell(c, inputs, cells) {
    const cfg = c.config || {};
    const name = cfg.resultVariableName || c.cellLabel || c.cellId;
    let sql = String(cfg.source || '').trim().replace(/;\s*$/, '');
    const j = this.jinja(sql, inputs);
    if (j.gap) { this.kit.gap('calc', `SQL cell ${name}: ${j.gap}`, { table: name, formula: sql }); return; }
    sql = j.sql;
    let connId = cfg.dataConnectionId;
    if (cfg.dataFrameCell || !connId) {
      // SQL over other dataframes: inline the SQL cells it reads as CTEs (same warehouse)
      const deps = [...this.frames.keys()].filter((n) => new RegExp(`\\b${n}\\b`).test(sql));
      const bad = deps.filter((d) => !this.frames.get(d).sql);
      if (!deps.length || bad.length) { this.kit.gap('model', `dataframe SQL cell ${name} reads ${bad.length ? bad.join(', ') : 'a Python dataframe'} — not convertible; rewrite it as warehouse SQL`, { table: name, formula: sql }); return; }
      connId = this.frames.get(deps[0]).connId;
      sql = `WITH ${deps.map((d) => `${d} AS (${this.frames.get(d).sql})`).join(', ')} ${sql}`;
      this.warn(`SQL cell ${name} runs on dataframes (DuckDB in Hex); inlined ${deps.join(', ')} as CTEs on the warehouse — check SQL dialect differences`);
    }
    const conn = this.connFor(connId);
    const dialect = this.dialectOpt || conn?.class || 'snowflake';
    const res = this.input.results.get(name);
    let columns;
    if (res?.length) columns = Object.keys(res[0]);
    else { const sel = selectOutputColumns(sql); if (sel) columns = sel.map((x) => warehouseName(x, dialect)); }
    if (!columns) { this.kit.gap('model', `SQL cell ${name}: output columns unknown (SELECT *) — export the cell's result as <name>.csv next to the project`, { table: name, formula: sql }); return; }
    // types: explore cells record each column's dataType
    const hinted = new Map();
    for (const x of cells) for (const f of [...(x.config?.spec?.fields || []), ...(x.config?.spec?.details?.fields || [])]) if ((x.config?.dataframe) === name && f.dataType) hinted.set(f.value, TYPE[String(f.dataType).toUpperCase()]);
    const typed = columns.map((n) => ({ name: n, dataType: hinted.get(n) || inferType(n, (res || []).slice(0, 200).map((r) => r[n])) }));
    const t = addQueryTable(this.kit, { name, conn, sql, columns: typed });
    this.frames.set(name, { ...t, sql, connId, types: new Map(typed.map((x) => [x.name, x.dataType])) });
  }

  project(p) {
    const cells = p.cells || [];
    const inputs = new Map();
    for (const c of cells) if (c.cellType === 'INPUT' || /INPUT$/.test(c.cellType || '')) {
      const cfg = c.config || {};
      const n = cfg.name || cfg.outputVariableName || c.cellLabel;
      let v = cfg.defaultValue ?? cfg.value ?? cfg.defaultOption;
      if (n && (v === undefined || v === null) && /TEXT/i.test(String(cfg.inputType || ''))) { v = ''; this.warn(`input ${n} (${cfg.inputType}) has no default — the SQL runs with an empty string; add a Power Query parameter`); }
      if (n && v !== undefined && v !== null) inputs.set(n, v);
    }
    for (const c of cells) if (c.cellType === 'SQL') this.sqlCell(c, inputs, cells);
    for (const c of cells) if (c.cellType === 'CODE') this.kit.gap('model', `Python cell ${c.cellLabel || c.cellId} not converted${c.config?.source ? '' : ''} — rebuild its logic in SQL / Power Query or DAX`, { formula: String(c.config?.source || '').slice(0, 200) });
    for (const c of cells) if (['WRITEBACK', 'DBT_METRIC', 'MAP', 'COMPONENT_IMPORT'].includes(c.cellType)) this.kit.gap('visual', `${c.cellType} cell ${c.cellLabel || c.cellId} not converted`);
    const byId = new Map(cells.map((c) => [c.cellId, c]));
    const tabs = p.appLayout?.tabs?.length ? p.appLayout.tabs : [{ name: p.meta?.title || 'Hex', rows: [] }];
    const placed = new Set();
    for (const tab of tabs) {
      const page = this.kit.page(tabs.length > 1 ? `${p.meta?.title || 'Hex'} - ${tab.name}` : p.meta?.title || tab.name, { id: hid('page', p.meta?.projectId, tab.name) });
      let y = 8;
      for (const row of tab.rows || []) {
        let rowH = 0;
        for (const col of row.columns || []) {
          let cy = y;
          for (const el of col.elements || []) {
            const c = byId.get(el.cellId);
            if (!c) continue;
            placed.add(c.cellId);
            const h = el.height || (c.cellType === 'METRIC' ? 120 : 320);
            const pos = { x: Math.round((col.start / 120) * 1280) + 4, y: cy, width: Math.max(80, Math.round(((col.end - col.start) / 120) * 1280) - 8), height: h };
            this.cellVisual(page, c, pos);
            cy += h + 8;
          }
          rowH = Math.max(rowH, cy - y);
        }
        y += rowH;
      }
      if (!(tab.rows || []).length) for (const c of cells) this.cellVisual(page, c, null);
    }
    const unplaced = cells.filter((c) => ['EXPLORE', 'CHART', 'METRIC', 'PIVOT', 'TABLE_DISPLAY'].includes(c.cellType) && !placed.has(c.cellId) && p.appLayout?.tabs?.length);
    if (unplaced.length) this.warn(`${unplaced.length} chart / metric cell(s) not in the app layout were skipped: ${unplaced.map((c) => c.cellLabel || c.cellId).join(', ')}`);
  }

  measure(f, frame, aggName) {
    const a = aggKey(aggName || 'sum') || 'sum';
    if (aggName && !aggKey(aggName)) this.warn(`aggregation ${aggName} -> SUM`);
    if (a === 'rows') { const m = this.kit.addMeasure(f.table, { name: `Count of Records (${f.table})`, dax: `COUNTROWS(${daxTable(f.table)})` }); return { kind: 'measure', table: f.table, measure: m, label: m, src: { col: '*', agg: 'rows', as: m } }; }
    const colName = [...f.cols.keys()].find((k) => k === frame) || [...f.cols.keys()].find((k) => k.toLowerCase() === String(frame).toLowerCase());
    if (!colName) return null;
    const ak = a === 'none' ? 'sum' : a;
    const base = `${LABEL[ak]} ${colName}`;
    const m = this.kit.aggMeasure(f.table, f.cols.get(colName), ak, { name: this.kit.measureNames.has(base.toLowerCase()) ? `${base} (${f.table})` : base });
    return { kind: 'measure', table: f.table, measure: m, label: m, src: { col: colName, agg: ak, as: m } };
  }

  // date field truncated to a unit -> calculated column on the frame's table
  bucket(f, d, unit) {
    const U = { year: ['Year', (c) => `DATE(YEAR(${c}), 1, 1)`], quarter: ['Quarter', (c) => `DATE(YEAR(${c}), (QUARTER(${c}) - 1) * 3 + 1, 1)`], month: ['Month', (c) => `DATE(YEAR(${c}), MONTH(${c}), 1)`],
      week: ['Week', (c) => `DATE(YEAR(${c}), MONTH(${c}), DAY(${c})) - WEEKDAY(${c}, 3)`], day: ['Day', (c) => `DATE(YEAR(${c}), MONTH(${c}), DAY(${c}))`], hour: ['Hour', (c) => `DATE(YEAR(${c}), MONTH(${c}), DAY(${c})) + TIME(HOUR(${c}), 0, 0)`] };
    const spec = U[unit]; if (!spec) return null;
    this.buckets ||= new Map();
    const key = `${d.table}|${d.column}|${unit}`;
    if (!this.buckets.has(key)) {
      const raw = `'${d.table}'[${d.column}]`;
      this.buckets.set(key, this.kit.addCalcColumn(d.table, { name: `${d.column} (${spec[0]})`, dax: `IF(ISBLANK(${raw}), BLANK(), ${spec[1](raw)})`, dataType: 'dateTime' }));
    }
    return { kind: 'column', table: d.table, column: this.buckets.get(key), label: `${d.label} (${spec[0]})`, derivation: unit };
  }

  // explore filter {field, operator, values} -> Power BI visual filter
  exploreFilter(f, flt) {
    const name = typeof flt.field === 'string' ? flt.field : flt.field?.value;
    const d = name && this.dim(f, name);
    if (!d) return { gap: 'field not in the dataframe' };
    const op = String(flt.operator || flt.op || '').toUpperCase().replace(/[\s-]+/g, '_');
    const vals = [].concat(flt.values ?? flt.value ?? []).map(String);
    const dt = f.types?.get(d.label) || 'string';
    const dataType = dt === 'dateTime' ? 'dateTime' : /double|int/.test(dt) ? 'double' : 'string';
    if (['IN', 'EQUALS', 'EQUAL', 'IS', 'ONE_OF'].includes(op) && vals.length) return { binding: d, include: vals, dataType };
    if (['NOT_IN', 'NOT_EQUALS', 'NOT_EQUAL', 'IS_NOT', 'NONE_OF'].includes(op) && vals.length) return { binding: d, exclude: vals, dataType };
    if (op === 'IS_NOT_NULL' || op === 'NOT_NULL') return { binding: d, notBlank: true };
    if (['GREATER_THAN', 'GT', 'AFTER'].includes(op) && vals.length) return { binding: d, range: { min: vals[0] }, dataType };
    if (['GREATER_THAN_OR_EQUAL', 'GTE', 'ON_OR_AFTER'].includes(op) && vals.length) return { binding: d, range: { min: vals[0] }, dataType };
    if (['LESS_THAN', 'LT', 'BEFORE'].includes(op) && vals.length) return { binding: d, range: { max: vals[0], maxExclusive: true }, dataType };
    if (['LESS_THAN_OR_EQUAL', 'LTE', 'ON_OR_BEFORE'].includes(op) && vals.length) return { binding: d, range: { max: vals[0] }, dataType };
    if (op === 'BETWEEN' && vals.length === 2) return { binding: d, range: { min: vals[0], max: vals[1] }, dataType };
    return { gap: `operator ${op || '?'} not converted` };
  }

  dim(f, name) {
    const colName = [...f.cols.keys()].find((k) => k === name) || [...f.cols.keys()].find((k) => k.toLowerCase() === String(name).toLowerCase());
    return colName ? { kind: 'column', table: f.table, column: f.cols.get(colName), label: colName } : null;
  }

  cellVisual(page, c, pos) {
    const cfg = c.config || {};
    const title = cfg.title || c.cellLabel || '';
    if (c.cellType === 'MARKDOWN' || c.cellType === 'TEXT') { const text = String(cfg.source || cfg.richText || '').replace(/[#*_`>]/g, '').trim(); if (text) this.kit.visual(page, { kind: 'text', title: '', text, position: pos }); return; }
    if (c.cellType === 'METRIC') {
      const f = this.frames.get(cfg.valueVariableName);
      if (!f) { this.kit.gap('visual', `metric over ${cfg.valueVariableName} (not a converted SQL dataframe)`, { page: page.name, title }); return; }
      if (cfg.valueRowIndex !== null && cfg.valueRowIndex !== undefined && !cfg.valueAggregate) this.warn(`${title}: metric reads row ${cfg.valueRowIndex} -> MAX of the column (exact for one-row results)`);
      const m = this.measure(f, cfg.valueColumn, cfg.valueAggregate || 'max');
      if (!m) { this.kit.gap('visual', `metric column ${cfg.valueColumn} not in ${cfg.valueVariableName}`, { page: page.name, title }); return; }
      if (cfg.showComparison) this.warn(`${title}: comparison value dropped (card shows the main value)`);
      const v = this.kit.visual(page, { kind: 'card', title, values: [m], position: pos, sourceId: c.cellId });
      if (v) this.charts.set(v.id, { frame: cfg.valueVariableName, dims: [], measures: [m.src] });
      return;
    }
    if (c.cellType !== 'EXPLORE' && c.cellType !== 'PIVOT' && c.cellType !== 'TABLE_DISPLAY') {
      if (c.cellType === 'CHART') this.kit.gap('visual', `legacy chart cell ${title} not converted (re-create it as an Explore cell, or rebuild in Power BI)`, { page: page.name, title });
      return;
    }
    const f = this.frames.get(cfg.dataframe || cfg.dataFrameVariableName);
    if (!f) { this.kit.gap('visual', `${c.cellType} over ${cfg.dataframe} (not a converted SQL dataframe)`, { page: page.name, title }); return; }
    const spec = cfg.spec || {};
    const fields = spec.fields || [];
    const cats = []; const vals = []; const ser = []; const rowsF = []; const colsF = []; let lumpTop = null;
    const valsByCh = new Map();   // channel -> measures (scatter: base-axis = x, cross-axis = y, size)
    const seriesType0 = String(spec.chartConfig?.series?.[0]?.type || '');
    const isScatter = seriesType0 === 'scatter' || seriesType0 === 'point';
    for (const fl of fields) {
      const ch = fl.channel;
      const isMeasure = fl.fieldType === 'MEASURE' || fl.aggregation || fl.value === COUNT_STAR;
      if (ch === 'tooltip' || ch === 'detail') continue;
      if (isMeasure && ['cross-axis', 'value', 'values', 'size', 'y', 'x-measure'].includes(ch) || (isMeasure && !['base-axis', 'color', 'row', 'column'].includes(ch)) || (isMeasure && isScatter && ch === 'base-axis')) {
        const m = fl.value === COUNT_STAR ? this.measure(f, '*', 'rows') : this.measure(f, fl.value, fl.aggregation);
        if (m) { vals.push(m); valsByCh.set(ch, [...(valsByCh.get(ch) || []), m]); } else this.kit.gap('visual', `field ${fl.value} not in ${cfg.dataframe}`, { page: page.name, title });
        continue;
      }
      let d = this.dim(f, fl.value);
      if (!d) { this.kit.gap('visual', `field ${fl.value} not in ${cfg.dataframe}`, { page: page.name, title }); continue; }
      const unit = String(fl.truncUnit || fl.timeUnit || '').toLowerCase();
      if (unit) {
        const b = this.bucket(f, d, unit);
        if (b) d = b; else this.kit.gap('visual', `${fl.value}: date truncation ${unit} not converted (add a calculated column)`, { page: page.name, title });
      }
      if (fl.lump) {
        const n = Number(fl.lump.predicate?.arg);
        if (Number.isInteger(n) && n > 0) lumpTop = { d, n, other: fl.lump.otherLabel || 'Other' };
        else this.warn(`${title}: "${fl.lump.otherLabel || 'Other'}" grouping not applied (add a Top N filter)`);
      }
      if (ch === 'base-axis') cats.push(d); else if (ch === 'color') ser.push(d); else if (ch === 'row') rowsF.push(d); else if (ch === 'column') colsF.push(d); else cats.push(d);
    }
    const vfilters = [];
    for (const flt of spec.filters || cfg.filters || []) {
      if (!flt) continue;
      const vf = this.exploreFilter(f, flt);
      if (vf?.gap) this.kit.gap('visual', `explore filter on ${flt.field?.value || flt.field || '?'}: ${vf.gap}`, { page: page.name, title });
      else if (vf) vfilters.push(vf);
    }
    const series = spec.chartConfig?.series?.[0] || {};
    const vt = spec.visualizationType || (c.cellType === 'PIVOT' || spec.viewType === 'pivot' ? 'pivot' : spec.viewType === 'table' || !(spec.chartConfig?.series || []).length ? 'table' : 'chart');
    let kind;
    if (vt === 'pivot' || rowsF.length || colsF.length) kind = 'matrix';
    else if (vt === 'table' || c.cellType === 'TABLE_DISPLAY') kind = 'table';
    else {
      const t = String(series.type || 'bar');
      kind = { bar: spec.chartConfig?.orientation === 'horizontal' ? 'bar' : 'column', line: 'line', area: 'area', scatter: 'scatter', point: 'scatter', pie: 'pie', donut: 'donut', heatmap: 'matrix' }[t] || 'table';
      if (kind === 'table') this.warn(`${title}: chart type ${t} -> table`);
      if ((spec.chartConfig?.series || []).length > 1 && new Set(spec.chartConfig.series.map((s) => s.type)).size > 1) kind = 'combo';
    }
    const vspec = { title, kind, position: pos, sourceId: c.cellId, filters: vfilters };
    if (lumpTop && vals[0]) { vspec.topN = { binding: lumpTop.d, by: vals[0], n: lumpTop.n, direction: 'Descending' }; this.warn(`${title}: top ${lumpTop.n} + "${lumpTop.other}" -> Top N (the "${lumpTop.other}" bucket is not shown)`); }
    if (kind === 'matrix') { vspec.rows = rowsF.length ? rowsF : cats; vspec.columns = colsF.length ? colsF : ser; vspec.values = vals; }
    else if (kind === 'table') { vspec.category = [...cats, ...ser, ...rowsF, ...colsF]; vspec.values = vals; }
    else if (kind === 'scatter') {
      const x = valsByCh.get('base-axis')?.[0] || vals[0]; const y = (valsByCh.get('cross-axis') || vals.filter((m) => m !== x))[0];
      vspec.details = [...cats, ...ser]; vspec.x = x ? [x] : []; vspec.y = y ? [y] : []; vspec.size = valsByCh.get('size') || [];
    }
    else if (kind === 'combo') { vspec.category = cats; vspec.y = vals.slice(0, 1); vspec.y2 = vals.slice(1); vspec.values = vals; }
    else { vspec.category = cats; vspec.series = ser; vspec.values = vals; vspec.stacked = series.barGrouped === false; }
    const v = this.kit.visual(page, vspec);
    if (v) this.charts.set(v.id, { frame: cfg.dataframe, dims: [...cats, ...ser, ...rowsF, ...colsF].map((d) => ({ col: d.label, as: d.label })), measures: vals.map((m) => m.src) });
  }

  result(name) {
    const res = this.kit.result(name, { dataframes: this.frames.size });
    for (const v of res.parityPlan) v.hex = this.charts.get(v.visualId);
    return res;
  }
}

export async function convertHex(inputs, opts = {}) {
  const input = loadHex(inputs.map((p) => path.resolve(p)));
  const conv = new HexConverter(input, opts).build();
  const name = opts.name || input.projects[0]?.meta?.title || 'Hex Migration';
  return { ...conv.result(name), input, conv };
}
