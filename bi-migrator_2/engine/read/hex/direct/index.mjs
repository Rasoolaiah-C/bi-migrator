// Hex (project YAML export) -> bi-summary.json, read directly: no Power BI model, no DAX in between.
//
//   const { summary, residue } = await hexDirectToSummary(input, { sources, dialect, name, extract });
//
//   loading   ATA's loader (read/hex/via-powerbi/vendor/hex.mjs loadHex, unchanged): project YAML with cells, and SQL cell
//             results named <dataframe>.csv (output columns of SELECT *, column types); ATA's SELECT-list reader
//             (vendor/powerbi/sqlreport.mjs selectOutputColumns) names the other columns
//   inputs    INPUT cells -> parameters; Jinja `{{ input }}` in SQL -> ${param:input} (Hex binds it as a query
//             parameter, so a single value is exact); lists and `| filters` are fixed at their default and reported
//   SQL cells each -> a table whose SQL is the cell's; a SQL cell over other dataframes (Hex runs it in DuckDB) runs
//             on the warehouse with those cells inlined as CTEs (reported: dialect differences)
//   cells     EXPLORE / PIVOT / TABLE_DISPLAY -> visuals; their encodings -> metrics (plain aggregations over the
//             dataframe's columns, lowered by looker-direct's lowerSql) and date buckets (truncUnit) -> calculated
//             fields; explore filters -> visual filters; top-N lumping -> top_n; METRIC cells -> KPIs
//   layout    app tabs -> pages; rows / 120-unit columns -> the 12-column grid; shared filters -> page filters
// Python cells, writeback / map / component cells and legacy CHART cells aren't converted (gaps). Anything without
// an exact neutral form is an unresolved item with a gap (residue[] for the fallback lane). `sources` maps Hex data
// connection ids (or "*") to warehouses, the same file as ATA's --sources.
// `input`: a project .yaml, or a folder (an upload; searched recursively) holding it and result CSVs.

import fs from 'node:fs';
import path from 'node:path';
import { loadHex } from '../via-powerbi/vendor/hex.mjs';
import { selectOutputColumns, warehouseName } from '../../../lib/powerbi/sqlreport.mjs';
import { N, pretty } from '../../../summary/neutral.mjs';
import { SqlReader, filesUnder, neutralType, aggWord, opCondition, selectExprTypes } from '../../mode/direct/common.mjs';
import { bindTemplate, typeOfValue } from '../../mode/direct/template.mjs';

const COUNT_STAR = '_HEX_COUNT_STAR_ARG_';
const HEX_TYPE = { FLOAT: 'number', DOUBLE: 'number', NUMBER: 'number', DECIMAL: 'number', INTEGER: 'integer', INT: 'integer', BIGINT: 'integer', VARCHAR: 'text', STRING: 'text', TEXT: 'text', DATE: 'date', DATETIME: 'timestamp', TIMESTAMP: 'timestamp', BOOLEAN: 'boolean' };
const CHART_CELLS = ['EXPLORE', 'PIVOT', 'TABLE_DISPLAY', 'METRIC', 'CHART'];
const UNSUPPORTED = ['WRITEBACK', 'DBT_METRIC', 'MAP', 'COMPONENT_IMPORT', 'FILTER', 'BUTTON', 'BIGNUMBER_LEGACY'];

export function hexFiles(input) {
  if (!fs.existsSync(input)) throw new Error(`hex: ${input} not found`);
  if (!fs.statSync(input).isDirectory()) return [path.resolve(input)];
  const files = filesUnder(path.resolve(input)).filter((f) => /\.(ya?ml|csv)$/i.test(f));
  if (!files.some((f) => /\.ya?ml$/i.test(f))) throw new Error(`hex: no project .yaml under ${input}`);
  return files;
}

export async function hexDirectToSummary(input, { sources = {}, dialect, name: forcedName, extract } = {}) {
  const data = loadHex(hexFiles(input));
  if (!data.projects.length) throw new Error(`hex: no Hex project YAML (with cells) in ${input}`);
  const r = new HexReader(data, { sources, dialect });
  for (const p of data.projects) r.project(p);
  return r.summary({ name: forcedName || data.projects[0].meta?.title || 'Hex Migration', objectType: 'project', toolLabel: 'Hex', input: path.resolve(input), extract });
}

// the dataframe names a SQL text reads after FROM / JOIN (string literals and quoted identifiers left out)
const namesIn = (sql, names) => { const s = String(sql).replace(/'(?:[^']|'')*'/g, "''").replace(/"(?:[^"]|"")*"/g, '""'); return names.filter((n) => new RegExp(`\\b(FROM|JOIN)\\s+${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^A-Za-z0-9_.]|$)`, 'i').test(s)); };

class HexReader extends SqlReader {
  constructor(data, opts) { super('hex', opts); this.data = data; this.frames = new Map(); this.inputs = new Map(); this.pyFrames = new Set(); }

  project(p) {
    const cells = p.cells || [];
    this.cells = cells;
    for (const c of cells) if (c.cellType === 'INPUT' || /INPUT$/.test(c.cellType || '')) this.input(c);
    for (const c of cells) if (c.cellType === 'CODE') for (const m of String(c.config?.source || '').matchAll(/^([A-Za-z_][A-Za-z0-9_]*)\s*(?:\[[^\]]*\]\s*)?=(?!=)/gm)) this.pyFrames.add(m[1]);
    for (const c of cells) {
      if (c.cellType === 'SQL') this.sqlCell(c);
      else if (c.cellType === 'CODE') this.gap(`cell:${c.cellId}`, `Python cell ${c.cellLabel || c.cellId} isn't converted${c.config?.source ? ` (${String(c.config.source).split('\n').filter((l) => l.trim() && !/^\s*(import|from)\s/.test(l)).slice(0, 1).join('').trim().slice(0, 100)})` : ''}: Python has no neutral form.`, 'degraded', 'Rebuild its logic as SQL in a query, or as calculated fields / metrics in the target.');
      else if (UNSUPPORTED.includes(c.cellType)) this.gap(`cell:${c.cellId}`, `${c.cellType} cell ${c.cellLabel || c.cellId} isn't converted.`, c.cellType === 'WRITEBACK' ? 'degraded' : 'cosmetic', 'Rebuild it in the target if it matters.');
    }
    const byId = new Map(cells.map((c) => [c.cellId, c]));
    const tabs = p.appLayout?.tabs?.length ? p.appLayout.tabs : [{ name: p.meta?.title || 'Hex', rows: [] }];
    const title = p.meta?.title || 'Hex';
    const placed = new Set();
    for (const tab of tabs) {
      const page = this.page(tabs.length > 1 ? `${title} - ${tab.name}` : title, `${p.meta?.projectId || title}:${tab.name}`);
      let y = 0;
      for (const row of tab.rows || []) {
        let rowH = 0;
        for (const col of row.columns || []) {
          let cy = y;
          for (const el of col.elements || []) {
            const c = byId.get(el.cellId);
            if (!c) continue;
            placed.add(c.cellId);
            const h = Math.max(2, Math.round((el.height || (c.cellType === 'METRIC' ? 120 : 320)) / 40));
            const start = Math.max(0, Math.min(11, Math.round((col.start || 0) / 10)));
            const pos = { col: start, row: cy, width: Math.max(1, Math.min(12 - start, Math.round(((col.end ?? 120) - (col.start || 0)) / 10))), height: h };
            if (this.cellVisual(page, c, pos)) cy += h;
          }
          rowH = Math.max(rowH, cy - y);
        }
        y += rowH;
      }
      if (!(tab.rows || []).length) {
        // no app layout: every output cell, notebook order, full width
        for (const c of cells) if (this.cellVisual(page, c, { col: 0, row: y, width: 12, height: c.cellType === 'METRIC' ? 3 : c.cellType === 'MARKDOWN' || c.cellType === 'TEXT' ? 2 : 8 })) y += c.cellType === 'METRIC' ? 3 : c.cellType === 'MARKDOWN' || c.cellType === 'TEXT' ? 2 : 8;
      }
      this.sharedFilters(p, page);
    }
    const unplaced = cells.filter((c) => CHART_CELLS.includes(c.cellType) && !placed.has(c.cellId) && p.appLayout?.tabs?.length);
    if (unplaced.length) this.note(`${unplaced.length} chart / metric cell(s) aren't in the app layout (notebook only) and aren't migrated: ${unplaced.map((c) => c.cellLabel || c.cellId).join(', ')}.`);
  }

  // an INPUT cell -> a parameter
  input(c) {
    const cfg = c.config || {};
    const name = cfg.name || cfg.outputVariableName || c.cellLabel;
    if (!name || this.inputs.has(name)) return;
    const it = String(cfg.inputType || '').toUpperCase();
    let def = cfg.defaultValue ?? cfg.value ?? cfg.defaultOption;
    const opts = Array.isArray(cfg.options) ? cfg.options.map((o) => (o && typeof o === 'object' ? o.value ?? o.label : o)) : null;
    const multi = /MULTI|DATE_RANGE/.test(it) || Array.isArray(def);
    let type = /SLIDER|NUMERIC|NUMBER/.test(it) ? 'number' : /DATE/.test(it) ? 'date' : /CHECKBOX|TOGGLE|SWITCH/.test(it) ? 'boolean' : /TEXT/.test(it) ? 'text' : typeOfValue(def ?? opts?.[0], it);
    if (/DROPDOWN|SELECT/.test(it) && opts?.length && opts.every((o) => typeof o === 'number')) type = 'number';
    if ((def === undefined || def === null) && /TEXT/.test(it)) { def = ''; this.note(`Input ${name} (${cfg.inputType}) has no default; the parameter starts empty, as Hex runs the SQL with an empty string.`); }
    const allowed = opts?.length ? { kind: 'list', values: opts } : (cfg.min !== undefined || cfg.max !== undefined) ? { kind: 'range', ...(cfg.min !== undefined ? { min: Number(cfg.min) } : {}), ...(cfg.max !== undefined ? { max: Number(cfg.max) } : {}), ...(cfg.step !== undefined ? { step: Number(cfg.step) } : {}) } : { kind: 'any' };
    const prm = this.addParameter({ name, label: c.cellLabel, type, def, allowed, multi, sourceRef: c.cellId });
    this.inputs.set(name, { name: prm.name, type, def, multi });
  }

  sqlCell(c) {
    const cfg = c.config || {};
    const name = cfg.resultVariableName || c.cellLabel || c.cellId;
    const raw = String(cfg.source || '').trim().replace(/;\s*$/, '');
    const b = bindTemplate(raw, { style: 'hex', param: (n) => this.inputs.get(n) || null });
    let sql = b.raw ? raw : b.sql.trim();
    let connId = cfg.dataConnectionId;
    let viaFrames = null;
    const used = new Set(b.used);
    if (cfg.dataFrameCell || !connId) {
      // SQL over other dataframes (DuckDB in Hex): inline the SQL cells it reads as CTEs on their warehouse
      const deps = namesIn(sql, [...this.frames.keys()]);
      const bad = deps.filter((d) => !this.frames.get(d));
      const py = namesIn(sql, [...this.pyFrames].filter((n) => !this.frames.has(n)));
      if (!deps.length || bad.length || py.length) {
        this.gap(`table:${name}`, `SQL cell ${name} reads ${py.length ? `the Python dataframe(s) ${py.join(', ')}` : bad.length ? `${bad.join(', ')}, which isn't migrated` : 'a dataframe that is not a SQL cell'}; it isn't migrated.`, 'degraded', 'Rewrite it as warehouse SQL over the tables the dataframes come from.');
        this.frames.set(name, null);
        return;
      }
      connId = this.frames.get(deps[0]).connId;
      const ctes = deps.map((d) => `${d} AS (${this.frames.get(d).sql})`).join(', ');
      sql = /^\s*WITH\s/i.test(sql) ? `WITH ${ctes}, ${sql.replace(/^\s*WITH\s+/i, '')}` : `WITH ${ctes} ${sql}`;
      for (const d of deps) for (const u of this.frames.get(d).used) used.add(u);
      viaFrames = deps;
    }
    const conn = this.connection([connId], 'Hex data connection');
    const dialect = String(this.dialectOpt || conn?.dialect || '').toLowerCase();
    // output columns: result CSV > the SELECT list > the columns the cells name
    const res = this.data.results.get(name);
    const hinted = new Map(); const named = [];
    for (const x of this.cells) {
      const xc = x.config || {};
      if ((xc.dataframe || xc.dataFrameVariableName) === name) for (const f of [...(xc.spec?.fields || []), ...(xc.spec?.details?.fields || []), ...(xc.spec?.filters || []).map((q) => (typeof q?.field === 'object' ? q.field : { value: q?.field }))]) {
        if (!f?.value || f.value === COUNT_STAR) continue;
        named.push(String(f.value));
        if (f.dataType && HEX_TYPE[String(f.dataType).toUpperCase()]) hinted.set(String(f.value), HEX_TYPE[String(f.dataType).toUpperCase()]);
      }
      if (x.cellType === 'METRIC' && xc.valueVariableName === name && xc.valueColumn) named.push(String(xc.valueColumn));
    }
    let columns; let partial = false;
    if (res?.length) columns = Object.keys(res[0]);
    else {
      const sel = selectOutputColumns(sql);
      if (sel) columns = sel.map((x) => warehouseName(x, dialect));
      else if (named.length) { columns = [...new Set(named)]; partial = true; }
    }
    if (!columns) {
      this.gap(`table:${name}`, `SQL cell ${name}: its output columns are unknown (SELECT *), so it isn't migrated.`, 'degraded', 'Export the cell\'s result as <dataframe>.csv next to the project, or list the columns in the SELECT.');
      this.frames.set(name, null);
      return;
    }
    const sample = (n) => (res || []).slice(0, 200).map((r) => r[n]);
    const exprT = res?.length ? {} : selectExprTypes(sql);
    const cols = columns.map((n) => ({ name: n, type: hinted.get(n) || (!res?.length && exprT[n]) || neutralType(n, null, sample(n)) }));
    const en = `${name}: the Hex SQL cell ${name}${dialect ? ` (${dialect} SQL)` : ''}, one row per result row${viaFrames ? `; it reads the dataframe(s) ${viaFrames.join(', ')}, inlined as CTEs` : ''}${used.size ? `; it reads ${[...used].map((p) => `\${param:${p}}`).join(', ')}` : ''}.`;
    const t = this.addTable({ name, sql, columns: cols, ds: conn?.ds, english: en, sourceRef: c.cellId });
    for (const p of used) this.parameters.find((x) => x.name === p)?.used_by.push(t.name);
    if (viaFrames) this.gap(`table:${t.name}`, `SQL cell ${name} runs in Hex over dataframes (DuckDB); here it runs on the warehouse with ${viaFrames.join(', ')} inlined as CTEs, so DuckDB-only syntax would need rewriting.`, 'cosmetic', 'Check the SQL runs on the warehouse.');
    for (const f of b.fixed) this.gap(`table:${t.name}`, `SQL cell ${name}: {{ ${f.name} }} is fixed at its default (${JSON.stringify(this.inputs.get(f.name)?.def)}) because ${f.why}; in Hex people could change it.`, 'degraded', 'Rewrite the SQL so the input is a single value, then bind it to the parameter in the target.');
    for (const pr of b.problems) this.gap(`table:${t.name}`, `SQL cell ${name}: ${pr}; the SQL is kept as written and won't run in the target until it's rewritten.`, b.raw ? 'blocker' : 'degraded', 'Rewrite the templated part as plain SQL with ${param:...} values.');
    if (partial) this.gap(`table:${t.name}`, `SQL cell ${name} selects * and no result CSV came with it: the table lists only the ${cols.length} column(s) its cells use.`, 'cosmetic', 'Export the cell\'s result as <dataframe>.csv next to the project to list every column.');
    this.frames.set(name, { t, sql, connId, used: [...used] });
  }

  frame(page, title, name, cellId) {
    const f = this.frames.get(name);
    if (f) return f.t;
    this.gap(`visual:${cellId}`, `${page.name}${title ? ` / ${title}` : ''}: it reads ${name || '?'}, ${this.pyFrames.has(name) ? 'a Python dataframe' : this.frames.has(name) ? 'a SQL cell that isn\'t migrated' : 'a dataframe that isn\'t a SQL cell'}; not migrated.`, 'degraded', 'Rebuild it in the target over a migrated query.');
    return null;
  }

  // one cell placed on a page -> a visual (true when something was placed)
  cellVisual(page, c, pos) {
    const cfg = c.config || {};
    const title = cfg.title || c.cellLabel || '';
    const where = `${page.name}${title ? ` / ${title}` : ''}`;
    if (c.cellType === 'MARKDOWN' || c.cellType === 'TEXT') {
      const text = String(cfg.source || cfg.richText || '').replace(/[#*_`>]/g, '').trim();
      return text ? !!this.addVisual(page, { key: c.cellId, title: '', kind: 'text', fields: {}, text, position: { ...pos, height: Math.min(pos.height, 3) }, sourceRef: c.cellId }) : false;
    }
    if (c.cellType === 'METRIC') {
      const t = this.frame(page, title, cfg.valueVariableName, c.cellId);
      if (!t) return false;
      const col = this.colOf(t, cfg.valueColumn);
      if (!col) { this.gap(`visual:${c.cellId}`, `${where}: column ${cfg.valueColumn} isn't in ${cfg.valueVariableName}.`, 'degraded'); return false; }
      let a = aggWord(cfg.valueAggregate); let note;
      if (!a || a === 'none') { a = 'max'; note = `Hex shows the value in row ${cfg.valueRowIndex ?? 0} of ${cfg.valueVariableName}; the summary takes the column's highest value, the same when the result has one row`; }
      const m = a === 'rows' ? this.aggMetric(t, '*', 'rows', { rowsLabel: 'Count of Records', sourceRef: c.cellId }) : this.aggMetric(t, col, a, { note, sourceRef: c.cellId });
      if (cfg.showComparison) this.gap(`visual:${c.cellId}`, `${where}: the metric's comparison value${cfg.comparisonVariableName ? ` (${cfg.comparisonAggregate || ''} ${cfg.comparisonColumn || ''} of ${cfg.comparisonVariableName})` : ''} isn't carried over.`, 'cosmetic', 'Add the comparison in the target.');
      return !!this.addVisual(page, { key: c.cellId, title, kind: 'kpi', fields: { values: [m] }, position: pos, sourceRef: c.cellId });
    }
    if (c.cellType === 'CHART') {
      this.gap(`visual:${c.cellId}`, `${where}: a legacy chart cell isn't converted (its chart spec has no aggregation to read).`, 'degraded', 'Re-create it as an Explore / chart in the target.');
      return false;
    }
    if (c.cellType === 'SQL' && this.frames.get(cfg.resultVariableName || c.cellLabel || c.cellId)) {
      // a SQL cell placed in the app shows its result table
      const t = this.frames.get(cfg.resultVariableName || c.cellLabel || c.cellId).t;
      return !!this.addVisual(page, { key: c.cellId, title: c.cellLabel || t.name, kind: 'table', fields: { values: t.cols.map((x) => `${t.name}.${x.name}`) }, position: pos, sourceRef: c.cellId });
    }
    if (!['EXPLORE', 'PIVOT', 'TABLE_DISPLAY'].includes(c.cellType)) return false;
    const t = this.frame(page, title, cfg.dataframe || cfg.dataFrameVariableName, c.cellId);
    if (!t) return false;
    const spec = cfg.spec || {};
    const series = spec.chartConfig?.series || [];
    const st0 = String(series[0]?.type || '');
    const isScatter = st0 === 'scatter' || st0 === 'point';
    const cats = []; const ser = []; const rowsF = []; const colsF = []; const vals = []; const byCh = new Map(); const sort = []; let topN = null;
    const dimSorts = []; let measSort = null;
    for (const fl of spec.fields || []) {
      const ch = fl.channel;
      if (ch === 'tooltip' || ch === 'detail') continue;
      const isMeasure = fl.fieldType === 'MEASURE' || fl.aggregation || fl.value === COUNT_STAR;
      if (isMeasure && (!['base-axis', 'color', 'row', 'column'].includes(ch) || (isScatter && ch === 'base-axis'))) {
        let m;
        if (fl.value === COUNT_STAR) m = this.aggMetric(t, '*', 'rows', { rowsLabel: 'Count of Records', sourceRef: `${c.cellId}:${fl.id || '*'}` });
        else {
          const col = this.colOf(t, fl.value);
          if (!col) { this.gap(`visual:${c.cellId}`, `${where}: field ${fl.value} isn't in ${t.name}.`, 'degraded'); continue; }
          let a = aggWord(fl.aggregation); let note;
          if (!a) a = '?unspecified';
          if (a === 'none') { a = 'sum'; note = 'Hex plots these values without aggregating them; the summary sums them per category (the same when each category has one row)'; }
          m = a === 'rows' ? this.aggMetric(t, '*', 'rows', { rowsLabel: 'Count of Records', sourceRef: `${c.cellId}:${fl.id || fl.value}` }) : this.aggMetric(t, col, a, { note, sourceRef: `${c.cellId}:${fl.id || fl.value}` });
        }
        vals.push(m); byCh.set(ch, [...(byCh.get(ch) || []), m]);
        continue;
      }
      const col = this.colOf(t, fl.value);
      if (!col) { this.gap(`visual:${c.cellId}`, `${where}: field ${fl.value} isn't in ${t.name}.`, 'degraded'); continue; }
      let d = `${t.name}.${col}`;
      const unit = String(fl.truncUnit || fl.timeUnit || '').toLowerCase();
      if (unit) d = this.bucket(t, col, unit);
      if (fl.lump) {
        const n = Number(fl.lump.predicate?.arg);
        if (String(fl.lump.predicate?.type || 'topN').toLowerCase() === 'topn' && Number.isInteger(n) && n > 0) topN = { n, field: d, other: fl.lump.otherLabel || 'Other' };
        else this.gap(`visual:${c.cellId}`, `${where}: the "${fl.lump.otherLabel || 'Other'}" grouping on ${fl.value} isn't carried over.`, 'cosmetic', 'Add a top-N filter in the target.');
      }
      const sm = String(fl.sort?.mode || '');
      if (/cross-axis|value-desc|measure/.test(sm)) measSort = /asc/.test(sm) ? 'asc' : 'desc';
      else if (/asc|desc/.test(sm)) dimSorts.push({ by: d, direction: /desc/.test(sm) ? 'desc' : 'asc' });
      if (ch === 'base-axis') cats.push(d); else if (ch === 'color') ser.push(d); else if (ch === 'row') rowsF.push(d); else if (ch === 'column') colsF.push(d); else cats.push(d);
    }
    const vt = spec.visualizationType || (c.cellType === 'PIVOT' || spec.viewType === 'pivot' ? 'pivot' : spec.viewType === 'table' || c.cellType === 'TABLE_DISPLAY' || !series.length ? 'table' : 'chart');
    let kind; const format = {};
    if (vt === 'chart' && st0 === 'heatmap') kind = 'heatmap';
    else if (vt === 'pivot' || rowsF.length || colsF.length) kind = 'pivot';
    else if (vt === 'table') kind = 'table';
    else {
      const horizontal = spec.chartConfig?.orientation === 'horizontal';
      const stacked = series[0]?.barGrouped === false;
      kind = { bar: horizontal ? (stacked ? 'stacked_bar' : 'bar') : stacked ? 'stacked_column' : 'column', line: 'line', area: 'area', scatter: 'scatter', point: 'scatter', pie: 'pie', donut: 'donut', funnel: 'funnel', histogram: 'histogram' }[st0 || 'bar'];
      if (!kind) { kind = 'table'; this.gap(`visual:${c.cellId}`, `${where}: chart type ${st0} is shown as a table.`, 'cosmetic', 'Pick the closest visual in the target.'); }
      if (kind === 'area' && stacked) format.stacked = true;
      if (series.length > 1 && new Set(series.map((s) => s.type)).size > 1) kind = 'combo';
    }
    const fields = {};
    if (kind === 'heatmap') { fields.x = colsF.length ? colsF : cats; fields.y = rowsF.length ? rowsF : ser; fields.color = vals.slice(0, 1); if (vals.length > 1) this.note(`${where}: a heatmap with ${vals.length} values colours by the first.`); }
    else if (kind === 'pivot') { fields.rows = rowsF.length ? rowsF : cats; fields.columns = colsF.length ? colsF : ser; fields.values = vals; }
    else if (kind === 'table') {
      fields.values = [...cats, ...ser, ...rowsF, ...colsF, ...vals];
      if (!fields.values.length) { fields.values = t.cols.map((x) => `${t.name}.${x.name}`); this.note(`${where}: a table of the raw result rows; targets that group by every column show identical rows once.`); }
    } else if (kind === 'scatter') {
      const x = byCh.get('base-axis')?.[0] || vals[0];
      const y = (byCh.get('cross-axis') || vals.filter((m) => m !== x))[0];
      fields.detail = [...cats, ...ser]; fields.x = x ? [x] : []; fields.y = y ? [y] : []; fields.size = byCh.get('size') || [];
    } else if (kind === 'pie' || kind === 'donut' || kind === 'funnel') { fields.x = [...cats, ...ser]; fields.y = vals; }
    else { fields.x = cats; fields.y = vals; fields.color = ser; }
    if (measSort && vals[0]) sort.push({ by: vals[0], direction: measSort });
    sort.push(...dimSorts);
    let top;
    if (topN && vals[0]) {
      top = { n: topN.n, by: vals[0], field: topN.field };
      this.gap(`visual:${c.cellId}`, `${where}: top ${topN.n} ${pretty(topN.field.split('.').slice(1).join('.'))} is kept; Hex's "${topN.other}" bucket for the rest isn't shown.`, 'cosmetic');
    }
    const v = this.addVisual(page, { key: c.cellId, title, kind, fields, format, position: pos, sort: kind === 'kpi' ? undefined : sort, topN: top, sourceRef: c.cellId });
    if (!v) return false;
    // explore filters -> visual filters
    for (const flt of spec.filters || cfg.filters || []) {
      if (!flt) continue;
      const fname = typeof flt.field === 'string' ? flt.field : flt.field?.value;
      const col = fname && this.colOf(t, fname);
      if (!col) { this.gap(`visual:${c.cellId}`, `${where}: its filter on ${fname || '?'} isn't on a column of ${t.name}; not applied.`, 'degraded'); continue; }
      const type = HEX_TYPE[String(flt.field?.dataType || '').toUpperCase()] || t.cols.find((x) => x.name === col).type;
      const cond = opCondition(N.ref(`${t.name}.${col}`), flt.operator || flt.op, flt.values ?? flt.value, type);
      if (cond === undefined) { this.gap(`visual:${c.cellId}`, `${where}: its filter ${fname} ${flt.operator || flt.op || '?'} ${[].concat(flt.values ?? flt.value ?? []).join(', ')} has no exact neutral form; not applied.`, 'degraded', 'Set the filter by hand in the target.'); continue; }
      if (cond) this.visualFilter(v, `${t.name}.${col}`, cond, `${c.cellId}:${fname}`);
    }
    return true;
  }

  // app shared filters -> page filter controls on the visuals over that dataframe, in a band above the page
  sharedFilters(p, page) {
    const controls = [];
    for (const sf of p.sharedFilters || []) {
      const f = this.frames.get(sf.dataframe);
      const fid = `f-${page.id}-${String(sf.id || sf.name).toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40)}`;
      const col = f && this.colOf(f.t, sf.field);
      if (!col) { this.gap(`filter:${fid}`, `${page.name}: shared filter "${sf.name || sf.field}" (${sf.dataframe}.${sf.field}) isn't on a migrated column.`, 'cosmetic'); continue; }
      const field = `${f.t.name}.${col}`;
      const applies = page.visuals.filter((v) => Object.values(v.fields).flat().some((r) => r.startsWith(`${f.t.name}.`) || this.metrics.find((m) => `metric:${m.name}` === r)?.home_table === f.t.name)).map((v) => v.id);
      if (!applies.length) continue;
      const type = f.t.cols.find((x) => x.name === col).type;
      const kind = type === 'date' || type === 'timestamp' ? 'date_range' : type === 'number' || type === 'integer' ? 'range' : 'multi_select';
      this.filters.push({ id: fid, scope: 'page', applies_to: applies, field, english: `People can filter ${pretty(col)}${applies.length < page.visuals.filter((v) => v.kind !== 'text').length ? ` on ${applies.length} of the page's visuals` : ''}.`, condition: null, control: { kind }, source_ref: String(sf.id || sf.name) });
      controls.push({ fid, title: sf.name || pretty(col), field, col, ref: String(sf.id || sf.name) });
    }
    if (!controls.length) return;
    const per = Math.min(4, controls.length); const w = Math.floor(12 / per); const band = Math.ceil(controls.length / per) * 2;
    for (const v of page.visuals) if (v.position) v.position.row += band;
    page.visuals.unshift(...controls.map((c, k) => ({ id: `v-${page.id}-control-${c.fid.slice(-16)}`, title: c.title, kind: 'filter_control', english: `Filter control on ${pretty(c.col)}.`, fields: { values: [c.field] }, filters: [c.fid], position: { col: (k % per) * w, row: Math.floor(k / per) * 2, width: w, height: 2 }, source_ref: c.ref })));
  }
}
