// Sisense (ElastiCube / live model + dashboards) -> Power BI model + report.
//
// Model tables become import tables (database tables via navigation, custom SQL tables as
// native queries, CSV extracts read with Csv.Document), relations become relationships,
// widget JAQL becomes visuals: dims -> axes, `agg` -> measures (Sisense COUNT = distinct
// count, DUPCOUNT = count), formulas with a context -> DAX through the shared SQL -> DAX
// emitter, member filters -> visual filters; dashboard filters -> slicers.

import fs from 'node:fs';
import path from 'node:path';
import { PbiKit, daxCol, daxTable, hid } from '../../../../lib/powerbi/kit.mjs';
import { parseSql, toDax, TranslationGap } from '../../../../lib/powerbi/sqlexpr.mjs';

const TYPE = { 18: 'string', 8: 'int64', 5: 'double', 6: 'double', 7: 'double', 4: 'dateTime', 31: 'dateTime', 3: 'boolean', 11: 'int64' };
const AGG = { sum: 'sum', avg: 'avg', min: 'min', max: 'max', count: 'countd', countdistinct: 'countd', countduplicates: 'count', median: 'median', stdev: 'stdev', var: 'var' };
const LABEL = { sum: 'Total', avg: 'Average', min: 'Min', max: 'Max', countd: '# of unique', count: 'Count of', median: 'Median', stdev: 'Std dev of', var: 'Variance of' };
const LEVEL = {
  years: ['Years', 'int64', (c) => `YEAR(${c})`], quarters: ['Quarters', 'dateTime', (c) => `DATE(YEAR(${c}), (QUARTER(${c}) - 1) * 3 + 1, 1)`],
  months: ['Months', 'dateTime', (c) => `DATE(YEAR(${c}), MONTH(${c}), 1)`], weeks: ['Weeks', 'dateTime', (c) => `DATE(YEAR(${c}), MONTH(${c}), DAY(${c})) - WEEKDAY(${c}, 1) + 1`],
  days: ['Days', 'dateTime', (c) => `DATE(YEAR(${c}), MONTH(${c}), DAY(${c}))`],
};
const CHART = {
  'indicator/numeric': 'card', 'indicator/gauge': 'gauge', 'chart/column': 'column', 'chart/bar': 'bar', 'chart/line': 'line', 'chart/area': 'area', 'chart/pie': 'pie',
  'chart/funnel': 'funnel', 'chart/scatter': 'scatter', 'chart/waterfall': 'waterfall', pivot2: 'matrix', pivot: 'matrix', tablewidget: 'table', treemap: 'treemap', sunburst: 'treemap', 'map/area': 'filledMap', 'map/scatter': 'map', 'chart/polar': 'column',
};
const PROVIDER = { snowflake: 'snowflake', postgresql: 'postgres', redshift: 'redshift', sqlserver: 'sqlserver', mssql: 'sqlserver', mysql: 'mysql', bigquery: 'bigquery', databricks: 'databricks', oracle: 'oracle' };

export function loadSisense(inputs) {
  const files = inputs.flatMap((p) => { const st = fs.statSync(p); return st.isDirectory() ? fs.readdirSync(p).map((f) => path.join(p, f)) : [p]; }).filter((f) => /\.(json|dash|smodel)$/i.test(f));
  const out = { models: [], dashboards: [] };
  for (const f of files) {
    let j; try { j = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { continue; }
    for (const x of Array.isArray(j) ? j : [j]) {
      if (x?.datasets && x?.relations !== undefined) out.models.push(x);
      else if (x?.widgets || x?.layout?.columns) out.dashboards.push(x);
    }
  }
  return out;
}

export class SisenseConverter {
  constructor(input, { sources = {}, dialect } = {}) {
    this.input = input;
    this.kit = new PbiKit('sisense-to-powerbi');
    this.sources = sources;
    this.dialect = dialect || 'snowflake';
    this.tables = new Map(); // table name -> { table, cols: Map(name -> col), types }
    this.byOid = new Map();  // column oid -> { table, column }
    this.checks = new Map();
  }
  warn(m) { this.kit.warn(m); }

  build() {
    for (const m of this.input.models) this.model(m);
    if (!this.input.models.length) this.kit.gap('model', 'no ElastiCube / live model JSON in the input (export the .smodel / /api/v2/datamodel-exports/schema) — tables were inferred from the dashboards');
    for (const d of this.input.dashboards) this.dashboard(d);
    return this;
  }

  model(m) {
    for (const ds of m.datasets || []) {
      const conn = ds.connection || {};
      const provider = String(conn.provider || '').toLowerCase();
      for (const t of ds.schema?.tables || []) {
        const name = t.name || t.id;
        let kconn = null; let rel = null;
        const pick = this.sources[name] || this.sources[provider] || this.sources['*'];
        if (t.type === 'custom' || t.expression) {
          this.kit.gap('model', `custom table ${name}: Sisense SQL (${String(t.expression?.expression || t.expression || '').slice(0, 80)}) runs on the ElastiCube — rebuild it as a warehouse view or Power Query`, { table: name });
        } else if (provider === 'csv' || provider === 'excel') {
          const file = (conn.parameters?.files || [])[0] || `${name}.csv`;
          const folder = pick?.folder || path.dirname(file);
          if (!pick?.folder) this.kit.gapOnce(`csv:${folder}`, 'connection', `CSV extract ${file}: copy the files somewhere Power BI can read and pass --sources { "*": { "folder": "<dir>" } }`);
          kconn = { class: 'textscan', filename: folder };
          rel = { kind: 'table', table: path.basename(file) };
        } else {
          const p = conn.parameters || {};
          const cls = pick?.class || PROVIDER[provider];
          if (!cls) this.kit.gapOnce(`prov:${provider}`, 'connection', `provider ${conn.provider} has no Power Query template — pass --sources`);
          kconn = cls ? { class: cls, server: pick?.server || p.Server || p.server || p.host || '<server>', warehouse: pick?.warehouse || p.Warehouse, dbname: pick?.dbname || p.Database || p.database, ...pick } : null;
          rel = { kind: 'table', database: kconn?.dbname, schema: t.schemaName || ds.schemaName || p.Schema || pick?.schema, table: t.id?.replace(/\.csv$/, '') || name };
        }
        if (this.tables.has(name)) continue;
        const cols = (t.columns || []).filter((c) => !c.isCustom && !c.expression);
        const tb = this.kit.addTable({ name, conn: kconn, rel });
        const rec = { table: tb.name, cols: new Map(), types: new Map() };
        for (const c of cols) {
          const dt = TYPE[c.type] || (/date|time/i.test(c.name) ? 'dateTime' : 'string');
          rec.cols.set(c.name, this.kit.addColumn(tb.name, { name: c.name, dataType: dt, sourceColumn: c.id || c.name, hidden: !!c.hidden }));
          rec.types.set(c.name, dt);
          this.byOid.set(c.oid, { rec, name: c.name });
        }
        for (const c of (t.columns || []).filter((x) => x.isCustom || x.expression)) this.kit.gap('calc', `custom column ${name}.${c.name} (ElastiCube SQL ${String(c.expression?.expression || c.expression).slice(0, 80)}) — rebuild in Power Query or DAX`, { table: name, field: c.name });
        if (kconn?.class === 'textscan') {
          const pm = this.pm.partitionM(kconn, rel, null, cols.filter((c) => (TYPE[c.type] || 'string') !== 'string').map((c) => [c.id || c.name, { int64: 'Int64.Type', double: 'type number', dateTime: 'type datetime', boolean: 'type logical' }[TYPE[c.type]]]));
          if (pm.ok) tb.m = pm.expression;
        } else if (kconn && rel) {
          const pm = this.pm.partitionM(kconn, rel);
          if (pm.ok) { const lines = [...pm.expression]; const body = lines.slice(1, lines.lastIndexOf('in')); body[body.length - 1] = body[body.length - 1].replace(/,?$/, ','); tb.m = ['let', ...body, `    Selected = Table.SelectColumns(Data, {${cols.map((c) => `"${String(c.id || c.name).replace(/"/g, '""')}"`).join(', ')}})`, 'in', '    Selected']; }
        }
        this.tables.set(name, rec);
      }
    }
    // relations: a group of columns that are equal; the side whose values are unique is the "one"
    for (const r of m.relations || []) {
      const cols = (r.columns || []).map((c) => this.byOid.get(c.column)).filter(Boolean);
      if (cols.length < 2) continue;
      const score = (c) => (/(^|\s)id$|key$/i.test(c.name) && this.kit.table(c.rec.table).columns.length <= 3 ? 0 : 1) + (/(commerce|fact|sales|orders?)/i.test(c.rec.table) ? 1 : 0);
      const sorted = [...cols].sort((a, b) => score(a) - score(b) || this.kit.table(a.rec.table).columns.length - this.kit.table(b.rec.table).columns.length);
      const one = sorted[0];
      for (const many of sorted.slice(1)) this.kit.addRelationship({ from: [many.rec.table, many.rec.cols.get(many.name)], to: [one.rec.table, one.rec.cols.get(one.name)] });
    }
    if ((m.relations || []).length) this.warn('relationship direction (many -> one) inferred from table size / names: check the model view');
  }

  // [Table.Column] -> binding (tables seen only in dashboards are added as placeholders)
  dimOf(dim, jaql) {
    const m = /^\[([^.\]]+)\.([^\]]+)\]$/.exec(String(dim));
    if (!m) throw new TranslationGap(`dim ${dim}`);
    let [, tname, cname] = m;
    cname = cname.replace(/ \((Calendar|Fiscal)\)$/, '');
    if (!this.tables.has(tname)) {
      const tb = this.kit.addTable({ name: tname, conn: null, rel: null });
      this.tables.set(tname, { table: tb.name, cols: new Map(), types: new Map(), inferred: true });
      this.kit.gapOnce(`tbl:${tname}`, 'connection', `table ${tname} is not in the exported model — export the ElastiCube / live model so its source is known`);
    }
    const rec = this.tables.get(tname);
    if (!rec.cols.has(cname)) {
      if (!rec.inferred) throw new TranslationGap(`column ${tname}.${cname} not in the model`);
      const dt = jaql?.datatype === 'numeric' ? 'double' : jaql?.datatype === 'datetime' ? 'dateTime' : 'string';
      rec.cols.set(cname, this.kit.addColumn(rec.table, { name: cname, dataType: dt })); rec.types.set(cname, dt);
    }
    let column = rec.cols.get(cname); let derivation;
    if (jaql?.level && LEVEL[jaql.level]) {
      const [lbl, dt, fx] = LEVEL[jaql.level]; const key = `${cname}|${jaql.level}`;
      rec.levels ||= new Map();
      if (!rec.levels.has(key)) { const c = daxCol(rec.table, column); rec.levels.set(key, this.kit.addCalcColumn(rec.table, { name: `${cname} (${lbl})`, dax: `IF(ISBLANK(${c}), BLANK(), ${fx(c)})`, dataType: dt })); }
      column = rec.levels.get(key); derivation = jaql.level;
    }
    return { kind: 'column', table: rec.table, column, rec, name: cname, type: rec.types.get(cname), derivation };
  }

  measure(j, title) {
    const label = j.title || title;
    if (j.formula) {
      const ctxMap = j.context || {};
      const ast = parseSql(j.formula, { refs: [/^\[([^\]]+)\]/] });
      let home = null;
      const resolve = (n) => {
        if (n.t !== 'ref') return null;
        const c = ctxMap[`[${n.name}]`];
        if (!c) return null;
        if (c.formula || c.agg) return { kind: 'dax', dax: `(${this.measureDax(c)})`, agg: true, type: 'num' };
        const b = this.dimOf(c.dim, c);
        home ||= b.table;
        if (c.filter) throw new TranslationGap('measured value (formula context with a filter)');
        return { kind: 'column', table: b.table, column: b.column, type: b.type === 'string' ? 'str' : 'num' };
      };
      const fns = {
        COUNT: (n, sc, E) => E.aggregate({ ...n, distinct: true }, 'COUNT', sc),
        DUPCOUNT: (n, sc, E) => E.aggregate(n, 'COUNT', sc),
        AVG: null,
        CONTRIBUTION: (n, sc, E) => {
          // share of the total over everything the visual shows (Sisense's CONTRIBUTION scope)
          const r = E.emit(n.args[0], sc);
          if (!r.agg) throw new TranslationGap('CONTRIBUTION of a non-aggregated expression');
          E.warn('CONTRIBUTION -> DIVIDE([m], CALCULATE([m], ALLSELECTED())): the total spans the visual, like Sisense');
          return { d: `DIVIDE(${r.d}, CALCULATE(${r.d}, ALLSELECTED()))`, ty: 'num', agg: true };
        },
        RANK: () => { throw new TranslationGap('RANK — use RANKX in a visual calculation'); },
      };
      for (const f of ['PASTYEAR', 'PASTMONTH', 'PASTQUARTER', 'YTDSUM', 'MTDSUM', 'RSUM', 'RAVG', 'GROWTH', 'DIFFPASTYEAR', 'PREV', 'NEXT']) fns[f] = () => { throw new TranslationGap(`${f} (time / running function)`); };
      // home table for COUNT(*) etc.: first column in the context
      for (const c of Object.values(ctxMap)) if (c.dim && !home) { try { home = this.dimOf(c.dim, c).table; } catch { /* reported below */ } }
      const { dax } = toDax(ast, { mode: 'measure', home, dialect: this.dialect, resolve, fns, warn: (w) => this.warn(w), pickHome: (ts) => ts[0] });
      return { dax, label, home };
    }
    const b = this.dimOf(j.dim, j);
    const a = AGG[String(j.agg || 'sum').toLowerCase()];
    if (!a) throw new TranslationGap(`aggregation ${j.agg}`);
    return { col: b, agg: a, label };
  }

  measureDax(j) {
    const m = this.measure(j, j.title);
    if (m.dax) return m.dax;
    const F = { sum: 'SUM', avg: 'AVERAGE', min: 'MIN', max: 'MAX', count: 'COUNTA', countd: 'DISTINCTCOUNTNOBLANK', median: 'MEDIAN', stdev: 'STDEV.S', var: 'VAR.S' };
    return `${F[m.agg]}(${daxCol(m.col.table, m.col.column)})`;
  }

  measureBinding(j, title) {
    const m = this.measure(j, title);
    let dax = m.dax;
    let table = m.home || m.col?.table;
    let name;
    if (!dax) {
      const base = j.title && !this.kit.measureNames.has(String(j.title).toLowerCase()) ? j.title : `${LABEL[m.agg]} ${m.col.name}`;
      name = this.kit.aggMeasure(m.col.table, m.col.column, m.agg, { name: this.kit.measureNames.has(base.toLowerCase()) ? `${base} (${m.col.table})` : base });
    } else {
      if (!table) table = [...this.tables.values()][0]?.table;
      this.formulaCache ||= new Map();
      name = this.formulaCache.get(dax) || this.kit.addMeasure(table, { name: this.kit.measureNames.has(String(m.label).toLowerCase()) ? `${m.label} (${table})` : m.label, dax, source: j.formula });
      this.formulaCache.set(dax, name);
    }
    if (j.filter) dax = null; // handled by the visual filter of the item
    return { kind: 'measure', table, measure: name, label: m.label };
  }

  filterOf(j) {
    const f = j.filter || {};
    let b; try { b = this.dimOf(j.dim, j); } catch (e) { return { gap: e.message }; }
    if (f.all) return null;
    if (f.members?.length) return { binding: b, include: f.members.map(String), dataType: b.type };
    if (f.exclude?.members?.length) return { binding: b, exclude: f.exclude.members.map(String), dataType: b.type };
    if (f.from !== undefined || f.to !== undefined) return { binding: b, range: { min: f.from, max: f.to }, dataType: b.type };
    // ranking filter: nested {top: {count, by}} or the flat dashboard-export form {top: N, by}
    const rank = f.top !== undefined ? 'top' : f.bottom !== undefined ? 'bottom' : null;
    if (rank) {
      const spec = f[rank]; const n = Number(typeof spec === 'object' ? spec?.count : spec); const by = typeof spec === 'object' ? spec?.by : f.by;
      if (!Number.isInteger(n) || n <= 0 || !by?.dim) return { gap: `${rank}-N filter without a count and a ranking measure` };
      return { topN: { binding: b, n, by, direction: rank === 'top' ? 'Descending' : 'Ascending' } };
    }
    // relative date windows: last / next {count, offset} in the dim's level unit
    for (const rel of ['last', 'next']) {
      if (!f[rel] || f[rel].count === undefined) continue;
      const unit = { years: 'year', quarters: 'quarter', months: 'month', weeks: 'week', days: 'day' }[String(j.level || 'days').toLowerCase()];
      if (!unit || unit === 'quarter') return { gap: `${rel} ${f[rel].count} ${j.level}: Power BI has no ${j.level} relative-date unit` };
      const n = Number(f[rel].count); const off = Number(f[rel].offset || 0);
      const win = rel === 'last' ? [-(n - 1) - off, -off] : [off, off + n - 1];
      return { binding: b, relativeDate: { unit, first: win[0] + 0, last: win[1] + 0 }, dataType: 'dateTime' };   // + 0 normalises -0
    }
    if (f.contains !== undefined || f.startsWith !== undefined || f.endsWith !== undefined || f.doesntContain !== undefined) return { gap: `text filter ${JSON.stringify(f).slice(0, 60)} — add a visual filter (contains / starts with)` };
    return { gap: `filter ${JSON.stringify(f).slice(0, 80)} (conditions)` };
  }

  // a ranking filter from filterOf() -> the kit's Top N shape (ranked by the aggregated `by` dim)
  topNOf(t, title) {
    try {
      const by = this.measureBinding({ dim: t.by.dim, agg: t.by.agg || 'sum', title: t.by.title }, title);
      return { binding: t.binding, by, n: t.n, direction: t.direction };
    } catch (e) { if (!(e instanceof TranslationGap)) throw e; return null; }
  }

  layout(d) {
    const pos = new Map();
    let x = 0;
    for (const col of d.layout?.columns || []) {
      const w = Math.round((col.width / 100) * 1280);
      let y = 80;
      for (const cell of col.cells || []) {
        let sx = x; let h = 0;
        for (const sub of cell.subcells || []) {
          const sw = Math.round((sub.width / 100) * w);
          for (const el of sub.elements || []) pos.set(el.widgetid, { x: sx + 4, y: y + 4, width: Math.max(80, sw - 8), height: Math.max(80, Math.min(600, el.height || 300) - 8) });
          h = Math.max(h, ...(sub.elements || []).map((e) => Math.min(600, e.height || 300)));
          sx += sw;
        }
        y += h;
      }
      x += w;
    }
    return pos;
  }

  dashboard(d) {
    const page = this.kit.page(d.title || 'Dashboard', { id: hid('page', d.oid || d._id || d.title) });
    const pos = this.layout(d);
    const dashFilters = [];
    let k = 0;
    const dashTop = [];
    for (const f of d.filters || []) {
      if (f.disabled) continue;
      for (const j of f.jaql ? [f.jaql] : (f.levels || [])) {   // a cascading filter: one slicer per level
        let b; try { b = this.dimOf(j.dim, j); } catch (e) { this.kit.gap('visual', `dashboard filter ${j.title}: ${e.message}`, { page: page.name }); continue; }
        this.kit.visual(page, { kind: 'slicer', title: j.title || b.name, category: [{ ...b, label: j.title }], dropdown: true, position: { x: 4 + (k % 4) * 318, y: 4 + Math.floor(k / 4) * 74, width: 310, height: 66 } });
        k++;
        const vf = this.filterOf(j);
        if (vf?.topN) dashTop.push({ t: vf.topN, title: j.title || b.name });
        else if (vf?.gap) this.kit.gap('visual', `dashboard filter ${j.title || b.name}: ${vf.gap}`, { page: page.name });
        else if (vf) dashFilters.push(vf);
      }
    }
    const slicerRows = Math.ceil(k / 4);
    if (slicerRows > 1) for (const p of pos.values()) p.y += (slicerRows - 1) * 74;
    if (dashFilters.length) this.warn(`${page.name}: dashboard filter selections are applied in parity — set the slicers to them after the first refresh`);
    for (const w of d.widgets || []) {
      const title = w.title || '';
      const key = CHART[w.subtype] && w.type === 'indicator' ? w.subtype : w.type;
      if (w.type === 'richtexteditor') { this.kit.visual(page, { kind: 'text', title: '', text: String(w.style?.content?.html || '').replace(/<[^>]+>/g, '').trim() || title, position: pos.get(w.oid) }); continue; }
      const kind = CHART[key];
      if (!kind) { this.kit.gap('visual', `widget type ${w.type} not converted`, { page: page.name, title }); continue; }
      if (w.type === 'sunburst') this.warn(`${title}: sunburst -> treemap`);
      if (w.type === 'chart/polar') this.warn(`${title}: polar chart -> column chart`);
      const panels = Object.fromEntries((w.metadata?.panels || []).map((p) => [p.name, (p.items || []).filter((i) => !i.disabled)]));
      const dims = []; const series = []; const meas = []; const filters = [];
      const asDim = (i) => {
        try {
          const b = this.dimOf(i.jaql.dim, i.jaql);
          if (i.jaql.filter && !i.jaql.filter.all) { const vf = this.filterOf(i.jaql); if (vf?.gap) this.kit.gap('visual', `${i.jaql.title || b.name}: ${vf.gap}`, { page: page.name, title }); else if (vf) filters.push(vf); }
          return { ...b, label: i.jaql.title || b.name };
        } catch (e) { this.kit.gap('visual', e.message, { page: page.name, title }); return null; }
      };
      const asMeas = (i) => { try { return this.measureBinding(i.jaql, title); } catch (e) { if (!(e instanceof TranslationGap)) throw e; this.kit.gap('visual', `${i.jaql.title || 'value'}: ${e.message}`, { page: page.name, title, formula: i.jaql.formula }); return null; } };
      for (const n of ['categories', 'rows', 'x-axis', 'columns', 'Category', 'group by', 'geo', 'branches', 'items']) for (const i of panels[n] || []) { const b = i.jaql.agg || i.jaql.formula ? asMeas(i) : asDim(i); if (b) ((n === 'columns' && w.type.startsWith('pivot')) ? series : b.kind === 'measure' ? meas : dims).push(b); }
      for (const n of ['break by', 'color']) for (const i of panels[n] || []) { const b = asDim(i); if (b) series.push(b); }
      for (const n of ['values', 'value', 'y-axis', 'size', 'secondary', 'min', 'max']) for (const i of panels[n] || []) { const b = asMeas(i); if (b) meas.push(b); }
      for (const i of panels.filters || []) { const vf = this.filterOf(i.jaql); if (vf?.gap) this.kit.gap('visual', vf.gap, { page: page.name, title }); else if (vf) filters.push(vf); }
      // ranking filters (a dim's own top/bottom, a filters-panel item, or a dashboard-wide one) -> the visual's Top N
      const topRaw = filters.find((f) => f.topN) || (dashTop.length && w.options?.dashboardFiltersMode !== 'none' ? { topN: dashTop[0].t } : null);
      const topN = topRaw ? this.topNOf(topRaw.topN, title) : null;
      if (topRaw && !topN) this.kit.gap('visual', `${title}: top-N ranking measure did not convert`, { page: page.name, title });
      for (let i = filters.length - 1; i >= 0; i--) if (filters[i].topN) filters.splice(i, 1);
      const parityFilters = w.options?.dashboardFiltersMode === 'none' ? [] : dashFilters;
      const spec = { title, kind, filters, parityFilters, position: pos.get(w.oid) || null, sourceId: w.oid, ...(topN ? { topN } : {}) };
      if (kind === 'card' || kind === 'gauge') spec.values = meas.slice(0, 1);
      else if (kind === 'table') { spec.category = [...dims, ...series]; spec.values = meas; }
      else if (kind === 'matrix') { spec.rows = dims; spec.columns = series; spec.values = meas; }
      else if (kind === 'scatter') { spec.details = [...dims, ...series]; spec.x = meas.slice(0, 1); spec.y = meas.slice(1, 2); spec.size = meas.slice(2, 3); }
      else { spec.category = dims; spec.series = series; spec.values = meas; spec.stacked = /stacked/.test(w.subtype || ''); spec.percent = /100/.test(w.subtype || ''); }
      if (kind === 'card' && meas.length > 1) this.warn(`${title}: indicator secondary value dropped`);
      const v = this.kit.visual(page, spec);
      if (v) this.checks.set(v.id, { widget: w.oid, datasource: w.datasource?.title || w.datasource?.fullname, jaql: [...(w.metadata?.panels || []).flatMap((p) => (p.items || []).filter((i) => !i.disabled && p.name !== 'filters').map((i) => i.jaql)), ...(panels.filters || []).map((i) => ({ ...i.jaql, panel: 'scope' })), ...(parityFilters.length ? (d.filters || []).map((f) => ({ ...(f.jaql || {}), panel: 'scope' })) : [])] });
    }
  }

  result(name) {
    const res = this.kit.result(name, { models: this.input.models.length, dashboards: this.input.dashboards.length });
    for (const v of res.parityPlan) v.sisense = this.checks.get(v.visualId);
    return res;
  }
}

export async function convertSisense(inputs, opts = {}) {
  const input = loadSisense(inputs.map((p) => path.resolve(p)));
  const conv = new SisenseConverter(input, opts);
  conv.pm = await import('../../../../lib/powerbi/mquery.mjs');
  conv.build();
  const name = opts.name || input.dashboards[0]?.title || input.models[0]?.title || 'Sisense Migration';
  return { ...conv.result(name), input, conv };
}

export { daxTable };
