// GoodData Cloud / .CN declarative workspace (LDM + MAQL metrics + insights + dashboards)
// -> Power BI model + report.
//
// Datasets become import tables (data-source table navigation or SQL datasets), references
// become relationships, attributes / facts become columns, date references become bucket
// columns; MAQL metrics are rewritten onto the shared SQL -> DAX emitter
// (COUNT(attribute) = distinct count, WHERE -> KEEPFILTERS, BY ALL -> REMOVEFILTERS);
// insights become visuals, dashboards pages, dashboard attribute filters slicers.

import fs from 'node:fs';
import path from 'node:path';
import { PbiKit, daxCol, daxTable, hid } from '../../../../lib/powerbi/kit.mjs';
import { parseSql, toDax, TranslationGap } from '../../../../lib/powerbi/sqlexpr.mjs';

const TYPE = { STRING: 'string', INT: 'int64', NUMERIC: 'double', DATE: 'dateTime', TIMESTAMP: 'dateTime', TIMESTAMP_TZ: 'dateTime', BOOLEAN: 'boolean' };
const GRAN = {
  day: ['Date', (c) => `DATE(YEAR(${c}), MONTH(${c}), DAY(${c}))`, 'dateTime'], week: ['Week', (c) => `DATE(YEAR(${c}), MONTH(${c}), DAY(${c})) - WEEKDAY(${c}, 1) + 1`, 'dateTime'],
  month: ['Month/Year', (c) => `DATE(YEAR(${c}), MONTH(${c}), 1)`, 'dateTime'], quarter: ['Quarter/Year', (c) => `DATE(YEAR(${c}), (QUARTER(${c}) - 1) * 3 + 1, 1)`, 'dateTime'],
  year: ['Year', (c) => `YEAR(${c})`, 'int64'], monthOfYear: ['Month', (c) => `MONTH(${c})`, 'int64'], quarterOfYear: ['Quarter', (c) => `QUARTER(${c})`, 'int64'], dayOfWeek: ['Day of Week', (c) => `WEEKDAY(${c}, 2)`, 'int64'],
};
const VIS = { bar: 'bar', column: 'column', line: 'line', area: 'area', pie: 'pie', donut: 'donut', table: 'table', pivotTable: 'matrix', repeater: 'table', headline: 'card', scatter: 'scatter', bubble: 'scatter', treemap: 'treemap', heatmap: 'matrix', combo: 'combo', combo2: 'combo', funnel: 'funnel', waterfall: 'waterfall', pushpin: 'map', geo: 'map', bullet: 'card' };
const AGGN = { sum: 'SUM', avg: 'AVG', min: 'MIN', max: 'MAX', median: 'MEDIAN', count: 'COUNT', runsum: null, approximate_count: 'COUNT' };

// ------------------------------------------------------------------ MAQL -> SQL-expression text
// SELECT expr [BY ALL a, b] [WHERE cond]  ->  __WHERE(__BYALL(expr, a, b), cond)
function topSplit(s, word) {
  let d = 0; let q = null;
  const re = new RegExp(`^\\s${word}\\s`, 'i');
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) { if (c === q) q = null; continue; }
    if (c === '"' || c === "'") { q = c; continue; }
    if (c === '(' || c === '{') d++; else if (c === ')' || c === '}') d--;
    if (d === 0 && re.test(s.slice(i))) return [s.slice(0, i), s.slice(i).replace(re, '')];
  }
  return [s, null];
}
export function maqlToSql(src) {
  let s = String(src).trim().replace(/^SELECT\s+/i, '');
  // nested (SELECT …) groups first
  let out = ''; let i = 0;
  while (i < s.length) {
    if (s[i] === '(' && /^\(\s*SELECT\s/i.test(s.slice(i))) {
      let d = 0; let j = i;
      for (; j < s.length; j++) { if (s[j] === '(') d++; else if (s[j] === ')') { d--; if (d === 0) break; } }
      out += `(${maqlToSql(s.slice(i + 1, j))})`; i = j + 1; continue;
    }
    out += s[i++];
  }
  s = out;
  let [expr, where] = topSplit(s, 'WHERE');
  let [body, by] = topSplit(expr, 'BY');
  let res = body.trim();
  if (by) {
    const b = by.trim();
    if (/^ALL\s+OTHER/i.test(b)) throw new TranslationGap('BY ALL OTHER (lock to the listed attributes only)');
    if (!/^ALL\s/i.test(b)) throw new TranslationGap(`BY ${b} (fixed grain) — rebuild with CALCULATE + ALLEXCEPT`);
    res = `__BYALL(${res}, ${b.replace(/^ALL\s+/i, '')})`;
  }
  if (where) {
    if (/\b(THIS|PREVIOUS|NEXT)\b/.test(where)) throw new TranslationGap('relative date WHERE (THIS / PREVIOUS)');
    res = `__WHERE(${res}, ${where.trim()})`;
  }
  return res
    .replace(/\bIF\s+([\s\S]+?)\s+THEN\b/gi, 'CASE WHEN $1 THEN').replace(/\bWITH\s+PF\b|\bWITHOUT\s+PF\b/gi, '')
    .replace(/"((?:[^"\\]|\\.)*)"/g, (_, v) => `'${v.replace(/'/g, "''")}'`);
}

// ------------------------------------------------------------------ loading
export function loadWorkspace(inputs) {
  const files = inputs.flatMap((p) => { const st = fs.statSync(p); return st.isDirectory() ? fs.readdirSync(p).map((f) => path.join(p, f)) : [p]; }).filter((f) => /\.json$/i.test(f));
  const ws = { datasets: [], dateInstances: [], metrics: [], insights: [], dashboards: [], filterContexts: [] };
  for (const f of files) {
    let j; try { j = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { continue; }
    const ldm = j.ldm || j.logicalModel?.ldm; const an = j.analytics || j.analyticsModel?.analytics;
    if (ldm) { ws.datasets.push(...(ldm.datasets || [])); ws.dateInstances.push(...(ldm.dateInstances || [])); }
    if (an) {
      ws.metrics.push(...(an.metrics || [])); ws.insights.push(...(an.visualizationObjects || []));
      ws.dashboards.push(...(an.analyticalDashboards || [])); ws.filterContexts.push(...(an.filterContexts || []));
    }
  }
  return ws;
}

// ------------------------------------------------------------------ converter
export class GdConverter {
  constructor(ws, { sources = {}, dialect } = {}) {
    this.ws = ws;
    this.kit = new PbiKit('gooddata-to-powerbi');
    this.sources = sources;
    this.dialect = dialect || 'snowflake';
    this.tables = new Map();   // dataset id -> { table, cols }
    this.labels = new Map();   // label / attribute id -> { table, column, type, title }
    this.facts = new Map();    // fact id -> { table, column }
    this.metrics = new Map();  // metric id -> measure name
    this.dates = new Map();    // date instance id -> [{ table, column }]
    this.checks = new Map();
  }
  warn(m) { this.kit.warn(m); }

  build() {
    for (const d of this.ws.datasets) this.dataset(d);
    for (const d of this.ws.datasets) this.references(d);
    for (const m of this.ws.metrics) this.metric(m.id);
    for (const db of this.ws.dashboards) this.dashboard(db);
    if (!this.ws.dashboards.length && this.ws.insights.length) { const page = this.kit.page('Insights', { id: hid('page', 'insights') }); for (const i of this.ws.insights) this.insight(page, i.id, null, []); }
    if (!this.ws.datasets.length) this.kit.gap('model', 'no LDM in the input (export the workspace declarative layout)');
    return this;
  }

  dataset(d) {
    const src = d.dataSourceTableId; const sql = d.sql;
    const pick = this.sources[src?.dataSourceId || sql?.dataSourceId] || this.sources['*'];
    let conn = null; let rel = null;
    if (!pick) this.kit.gapOnce(`conn:${src?.dataSourceId}`, 'connection', `data source ${src?.dataSourceId || sql?.dataSourceId}: pass --sources with { "${src?.dataSourceId || '*'}": { "class": "snowflake", "server": "...", "dbname": "...", "schema": "..." } }`);
    else {
      conn = { ...pick };
      if (!conn.server) { this.kit.gapOnce('srv', 'connection', 'no server in --sources'); conn.server = '<server>'; }
      if (sql) rel = { kind: 'sql', sql: sql.statement };
      else rel = { kind: 'table', database: conn.dbname, schema: (src.path || [])[src.path?.length - 2] || conn.schema, table: (src.path || []).slice(-1)[0] || src.id };
    }
    const t = this.kit.addTable({ name: d.title || d.id, conn, rel, description: d.description });
    const rec = { id: d.id, table: t.name, cols: new Map(), sel: [] };
    const add = (col, name, dt, hidden) => { if (rec.cols.has(col)) return rec.cols.get(col); const n = this.kit.addColumn(t.name, { name, dataType: dt, sourceColumn: col, hidden }); rec.cols.set(col, n); rec.sel.push(col); return n; };
    for (const a of d.attributes || []) {
      const lbl = (a.labels || [])[0];
      const col = a.sourceColumn || lbl?.sourceColumn;
      const n = add(col, a.title || a.id, TYPE[a.sourceColumnDataType] || 'string');
      this.labels.set(a.id, { table: t.name, column: n, type: TYPE[a.sourceColumnDataType] || 'string', title: a.title, ds: d.id });
      for (const l of a.labels || []) {
        const ln = l.sourceColumn === col ? n : add(l.sourceColumn, l.title || l.id, TYPE[l.sourceColumnDataType] || 'string');
        this.labels.set(l.id, { table: t.name, column: ln, type: TYPE[l.sourceColumnDataType] || 'string', title: l.title || a.title, ds: d.id, attr: a.id });
      }
    }
    const metricTitles = new Set(this.ws.metrics.map((m) => String(m.title || '').toLowerCase()));
    for (const f of d.facts || []) {
      const title = f.title || f.id;
      const n = add(f.sourceColumn, metricTitles.has(title.toLowerCase()) ? `${title} (fact)` : title, 'double');
      this.facts.set(f.id, { table: t.name, column: n, title });
    }
    for (const r of d.references || []) for (const s of r.sources || []) add(s.column, s.column, TYPE[s.dataType] || 'string', true);
    for (const a of d.aggregatedFacts || []) this.kit.gap('model', `aggregated fact ${a.id} (pre-aggregated table) not converted`, { table: t.name });
    if (d.workspaceDataFilterColumns?.length || d.workspaceDataFilterReferences?.length) this.kit.gap('security', `dataset ${d.title}: workspace data filters (row-level security) — recreate as Power BI roles`, { table: t.name });
    if (conn && rel?.kind === 'table') {
      const pm = this.pm.partitionM(conn, rel);
      if (pm.ok) { const lines = [...pm.expression]; const body = lines.slice(1, lines.lastIndexOf('in')); body[body.length - 1] = body[body.length - 1].replace(/,?$/, ','); t.m = ['let', ...body, `    Selected = Table.SelectColumns(Data, {${rec.sel.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(', ')}})`, 'in', '    Selected']; }
    }
    this.tables.set(d.id, rec);
  }

  references(d) {
    const rec = this.tables.get(d.id);
    for (const r of d.references || []) {
      const id = r.identifier?.id;
      if (r.identifier?.type === 'dateInstance' || this.ws.dateInstances.some((x) => x.id === id)) {
        const col = rec.cols.get(r.sources?.[0]?.column);
        if (col) { if (!this.dates.has(id)) this.dates.set(id, []); this.dates.get(id).push({ table: rec.table, column: col }); this.kit.table(rec.table).columns.find((c) => c.name === col).dataType = 'dateTime'; }
        continue;
      }
      const target = this.ws.datasets.find((x) => x.id === id);
      const trec = this.tables.get(id);
      if (!target || !trec) { this.kit.gap('model', `reference ${d.id} -> ${id}: dataset not in the LDM`); continue; }
      if (r.multivalue) { this.kit.gap('model', `multivalue reference ${d.id} -> ${id} (many-to-many) not converted`); continue; }
      const srcs = r.sources || [];
      if (srcs.length !== 1) { this.kit.gap('model', `reference ${d.id} -> ${id} on ${srcs.length} columns (composite) not converted`); continue; }
      const grain = target.grain?.[0];
      const tcol = this.labels.get(srcs[0].target?.id || grain?.id)?.column;
      if (!tcol) { this.kit.gap('model', `reference ${d.id} -> ${id}: grain column not found`); continue; }
      this.kit.addRelationship({ from: [rec.table, rec.cols.get(srcs[0].column)], to: [trec.table, tcol] });
    }
  }

  // date attribute ids like "<dateInstance>.month" -> bucket column on the given (or first) referencing table
  dateCol(id, home) {
    const m = /^(.+)\.(day|week|month|quarter|year|monthOfYear|quarterOfYear|dayOfWeek)$/.exec(id);
    if (!m || !this.dates.has(m[1])) return null;
    const refs = this.dates.get(m[1]);
    const r = refs.find((x) => x.table === home) || refs[0];
    const [lbl, fx, dt] = GRAN[m[2]];
    const key = `${r.table}|${r.column}|${m[2]}`;
    this.buckets ||= new Map();
    if (!this.buckets.has(key)) { const c = daxCol(r.table, r.column); this.buckets.set(key, this.kit.addCalcColumn(r.table, { name: `${m[1]} - ${lbl}`, dax: `IF(ISBLANK(${c}), BLANK(), ${fx(c)})`, dataType: dt })); }
    return { table: r.table, column: this.buckets.get(key), type: dt, title: `${lbl} (${m[1]})`, derivation: m[2] };
  }

  label(id, home) {
    if (!id) return null;
    // a label id is `<attribute>.<label>` (region.name) — or, for date granularities,
    // `<dateInstance>.<grain>[.<label>]` (date.month / date.month.name)
    return this.labels.get(id) || this.dateCol(id, home)
      || (id.includes('.') ? this.labels.get(id.slice(0, id.lastIndexOf('.'))) || this.dateCol(id.slice(0, id.lastIndexOf('.')), home) : null);
  }

  ctx(home) {
    return {
      mode: 'measure', home, dialect: this.dialect, warn: (w) => this.warn(w),
      reaches: (x, y) => this.kit.reaches(x, y),
      pickHome: (ts) => ts.find((t) => !ts.some((u) => u !== t && this.kit.reaches(u, t))) || ts[0],
      resolve: (n) => {
        if (n.t !== 'ref') return null;
        const [type, id] = n.name.split('/');
        if (type === 'metric') { if (n.probe) return { kind: 'measure', measure: '?' }; const m = this.metric(id); if (!m) throw new TranslationGap(`metric ${id} did not convert`); return { kind: 'measure', measure: m }; }
        if (type === 'fact') { const f = this.facts.get(id); return f && { kind: 'column', table: f.table, column: f.column, type: 'num' }; }
        if (type === 'attribute' || type === 'label') { const l = this.label(id, home); return l && { kind: 'column', table: l.table, column: l.column, type: l.type === 'string' ? 'str' : l.type === 'dateTime' ? 'date' : 'num' }; }
        if (type === 'dataset') return { kind: 'dax', dax: daxTable(this.tables.get(id)?.table), type: 'tbl' };
        return null;
      },
      fns: {
        COUNT: (n, sc, E) => E.aggregate({ ...n, args: n.args.slice(0, 1), distinct: true }, 'COUNT', sc),
        __WHERE: (n, sc, E) => {
          const core = E.emit(n.args[0], sc);
          const conds = splitAnd(n.args[1]).map((c) => {
            const cols = new Set(); collectRefs(c, cols);
            if (cols.size !== 1) throw new TranslationGap('WHERE condition over several attributes in one clause');
            return `KEEPFILTERS(${toDax(c, { ...this.ctx(home), mode: 'row', home: null, reaches: () => true }).dax.replace(/RELATED\(([^()]*)\)/g, '$1')})`;
          });
          return { d: `CALCULATE(${core.d}, ${conds.join(', ')})`, ty: core.ty, agg: true };
        },
        __BYALL: (n, sc, E) => {
          const core = E.emit(n.args[0], sc);
          const rem = n.args.slice(1).map((a) => { const r = this.ctx(home).resolve(a); if (r?.kind !== 'column') throw new TranslationGap('BY ALL on a non-attribute'); return `REMOVEFILTERS(${daxCol(r.table, r.column)})`; });
          return { d: `CALCULATE(${core.d}, ${rem.join(', ')})`, ty: core.ty, agg: true };
        },
        IFNULL: null,
        RUNSUM: () => { throw new TranslationGap('RUNSUM / running totals'); },
        RANK: () => { throw new TranslationGap('RANK'); },
        FORECAST: () => { throw new TranslationGap('FORECAST'); },
        PERCENTILE: () => { throw new TranslationGap('PERCENTILE'); },
      },
    };
  }

  // MAQL metric -> measure name
  metric(id) {
    if (this.metrics.has(id)) return this.metrics.get(id);
    const m = this.ws.metrics.find((x) => x.id === id);
    if (!m) return null;
    this.metrics.set(id, null);
    const maql = m.content?.maql || '';
    const fmt = gdFormat(m.content?.format);
    let name = null;
    // home: the table of the first fact / attribute / metric read
    const refs = [...maql.matchAll(/\{(fact|attribute|label)\/([^}]+)\}/g)].map(([, t, x]) => (t === 'fact' ? this.facts.get(x)?.table : this.label(x)?.table)).filter(Boolean);
    let home = refs[0];
    if (!home) {
      const mref = /\{metric\/([^}]+)\}/.exec(maql);
      const mn = mref && this.metric(mref[1]);
      home = (mn && this.kit.measureLog.find((x) => x.name === mn)?.table) || [...this.tables.values()][0]?.table;
    }
    try {
      const ast = parseSql(maqlToSql(maql), { refs: [/^\{([^}]+)\}/] });
      const { dax } = toDax(ast, this.ctx(home));
      name = this.kit.addMeasure(home, { name: m.title || id, dax, format: fmt, description: m.description, source: maql });
    } catch (e) {
      if (!(e instanceof TranslationGap)) throw e;
      name = this.kit.addPlaceholder(home, { name: m.title || id, source: maql, reason: `metric ${m.title || id}: ${e.message}`, format: fmt });
    }
    this.metrics.set(id, name);
    return name;
  }

  // insight bucket item -> binding
  measureItem(it, page, title) {
    const mm = it.measure; const def = mm.definition || {};
    const label = mm.alias || mm.title;
    if (def.measureDefinition) {
      const md = def.measureDefinition; const ref = md.item?.identifier || {};
      if ((md.filters || []).length) this.kit.gap('visual', `${label}: measure-level filters not converted`, { page: page.name, title });
      if (ref.type === 'metric') { const n = this.metric(ref.id); return n && { kind: 'measure', table: '', measure: n, label: label || n }; }
      const agg = String(md.aggregation || (ref.type === 'attribute' || ref.type === 'label' ? 'count' : 'sum')).toLowerCase();
      const col = ref.type === 'fact' ? this.facts.get(ref.id) : this.label(ref.id);
      if (!col) throw new TranslationGap(`${ref.type} ${ref.id} not in the LDM`);
      const k = { sum: 'sum', avg: 'avg', min: 'min', max: 'max', median: 'median', count: 'countd', approximate_count: 'countd' }[agg];
      if (!k) throw new TranslationGap(`aggregation ${agg}`);
      const base = label || `${{ sum: 'Sum of', avg: 'Avg', min: 'Min', max: 'Max', median: 'Median', countd: 'Count of' }[k]} ${col.title || ref.id}`;
      const n = this.kit.aggMeasure(col.table, col.column, k, { name: this.kit.measureNames.has(base.toLowerCase()) ? `${base} (${col.table})` : base });
      return { kind: 'measure', table: col.table, measure: n, label: label || n };
    }
    if (def.arithmeticMeasure) throw new TranslationGap(`arithmetic measure ${label} (${def.arithmeticMeasure.operator}) — define it as a metric`);
    throw new TranslationGap(`${Object.keys(def)[0]} (period-over-period) measure ${label}`);
  }

  attrItem(it) {
    const a = it.attribute;
    const id = a.displayForm?.identifier?.id;
    const l = this.label(id);
    if (!l) throw new TranslationGap(`label ${id} not in the LDM`);
    return { kind: 'column', table: l.table, column: l.column, label: a.alias || l.title, type: l.type, derivation: l.derivation };
  }

  filterOf(f) {
    const [kind, d] = Object.entries(f)[0];
    if (kind === 'positiveAttributeFilter' || kind === 'negativeAttributeFilter') {
      const l = this.label(d.displayForm?.identifier?.id);
      const vals = (d.in || d.notIn)?.values || [];
      if (!l) return { gap: `filter label ${d.displayForm?.identifier?.id} not in the LDM` };
      if (!vals.length) return kind === 'negativeAttributeFilter' ? null : { gap: 'filter by URI' };
      return { binding: { kind: 'column', table: l.table, column: l.column }, [kind.startsWith('neg') ? 'exclude' : 'include']: vals.map(String), dataType: l.type };
    }
    if (kind === 'absoluteDateFilter') {
      const refs = this.dates.get(d.dataSet?.identifier?.id) || [];
      if (!refs[0]) return { gap: 'absolute date filter on an unknown date dataset' };
      return { binding: { kind: 'column', table: refs[0].table, column: refs[0].column }, range: { min: d.from?.slice(0, 10), max: d.to?.slice(0, 10) }, dataType: 'dateTime' };
    }
    return { gap: `${kind} not converted` };
  }

  insight(page, id, pos, dashFilters, titleOverride) {
    const ins = this.ws.insights.find((x) => x.id === id);
    if (!ins) { this.kit.gap('visual', `insight ${id} not in the export`, { page: page.name }); return; }
    const c = ins.content || {};
    const title = titleOverride || ins.title || id;
    const type = String(c.visualizationUrl || '').replace(/^local:/, '');
    const B = Object.fromEntries((c.buckets || []).map((b) => [b.localIdentifier, b.items || []]));
    // a `local:table` with a `columns` shelf is GoodData's pivot table
    let kind = type === 'table' && (B.columns || []).some((i) => i.attribute) ? 'matrix' : VIS[type];
    if (!kind) { this.kit.gap('visual', `visualization ${type} not converted`, { page: page.name, title }); return; }
    const conv = (items, fn) => items.map((it) => { try { return fn(it); } catch (e) { if (!(e instanceof TranslationGap)) throw e; this.kit.gap('visual', e.message, { page: page.name, title }); return null; } }).filter(Boolean);
    const meas = conv([...(B.measures || []), ...(B.secondary_measures || []), ...(B.tertiary_measures || []), ...(B.size || [])].filter((i) => i.measure), (i) => this.measureItem(i, page, title));
    const view = conv([...(B.view || []), ...(B.attribute || []), ...(B.trend || []), ...(B.attributes || []), ...(B.rows || [])].filter((i) => i.attribute), (i) => this.attrItem(i));
    const stack = conv([...(B.stack || []), ...(B.segment || []), ...(B.columns || [])].filter((i) => i.attribute), (i) => this.attrItem(i));
    const filters = [];
    for (const f of c.filters || []) { const vf = this.filterOf(f); if (vf?.gap) this.kit.gap('visual', vf.gap, { page: page.name, title }); else if (vf) filters.push(vf); }
    const spec = { title, kind, filters, parityFilters: dashFilters, position: pos, sourceId: id };
    if (kind === 'card') spec.values = meas.slice(0, 1);
    else if (kind === 'table') { spec.category = [...view, ...stack]; spec.values = meas; }
    else if (kind === 'matrix') { spec.rows = view; spec.columns = stack; spec.values = meas; }
    else if (kind === 'scatter') { spec.details = view; spec.x = meas.slice(0, 1); spec.y = meas.slice(1, 2); spec.size = meas.slice(2, 3); }
    else if (kind === 'combo') { spec.category = view; spec.y = meas.slice(0, 1); spec.y2 = meas.slice(1); spec.values = meas; }
    else { spec.category = view; spec.series = stack; spec.values = meas; spec.stacked = !!c.properties?.controls?.stackMeasures; }
    if (kind === 'card' && meas.length > 1) this.warn(`${title}: headline secondary measure dropped`);
    const v = this.kit.visual(page, spec);
    if (v) this.checks.set(v.id, { insight: id });
  }

  dashboard(db) {
    const c = db.content || {};
    const page = this.kit.page(db.title || db.id, { id: hid('page', db.id) });
    const fcId = c.filterContextRef?.identifier?.id;
    const fc = this.ws.filterContexts.find((x) => x.id === fcId);
    const dashFilters = [];
    let k = 0;
    for (const f of fc?.content?.filters || []) {
      const af = f.dashboardAttributeFilter;
      if (!af) {
        const df = f.dateFilter;
        if (!df) continue;
        const refs = this.dates.get(df.dataSet?.identifier?.id) || [...this.dates.values()][0] || [];
        const b = refs[0] && { kind: 'column', table: refs[0].table, column: refs[0].column };
        const unit = /year/i.test(df.granularity) ? 'year' : /month/i.test(df.granularity) ? 'month' : /week/i.test(df.granularity) ? 'week' : /day|date/i.test(df.granularity) ? 'day' : null;
        if (df.type === 'relative' && b && unit && Number.isInteger(df.from) && Number.isInteger(df.to)) {
          // GoodData periods relative to the current one (-12..0 = last 12 months through today)
          dashFilters.push({ binding: b, relativeDate: { unit, first: df.from, last: df.to }, dataType: 'dateTime' });
          this.kit.visual(page, { kind: 'slicer', title: `${refs[0].column} (relative)`, category: [{ ...b, label: refs[0].column }], dropdown: true, position: { x: 4 + (k++) * 318, y: 4, width: 310, height: 62 } });
        } else if (df.type === 'absolute' && b && (df.from || df.to)) {
          dashFilters.push({ binding: b, range: { min: String(df.from || '').slice(0, 10) || undefined, max: String(df.to || '').slice(0, 10) || undefined }, dataType: 'dateTime' });
        } else this.kit.gap('visual', `dashboard date filter (${df.granularity || 'date'} ${df.from}..${df.to}) not converted${unit ? '' : ' — Power BI has no quarter relative-date unit'}`, { page: page.name });
        continue;
      }
      const l = this.label(af.displayForm?.identifier?.id);
      if (!l) { this.kit.gap('visual', `dashboard filter ${af.title || af.displayForm?.identifier?.id}: label not in the LDM`, { page: page.name }); continue; }
      this.kit.visual(page, { kind: 'slicer', title: af.title || l.title, category: [{ kind: 'column', table: l.table, column: l.column, label: af.title || l.title }], dropdown: true, position: { x: 4 + (k++) * 318, y: 4, width: 310, height: 62 } });
      const vals = af.attributeElements?.values || [];
      if (vals.length) dashFilters.push({ binding: { kind: 'column', table: l.table, column: l.column }, [af.negativeSelection ? 'exclude' : 'include']: vals.map(String), dataType: l.type });
    }
    if (dashFilters.length) this.warn(`${page.name}: dashboard filter selections are applied in parity — set the slicers to them after the first refresh`);
    let y = 80;
    for (const sec of c.layout?.sections || []) {
      let x = 0; let rowH = 0;
      for (const it of sec.items || []) {
        const w = it.size?.xl?.gridWidth || 6; const h = (it.size?.xl?.gridHeight || 22) * 18;
        if (x + w > 12) { x = 0; y += rowH; rowH = 0; }
        const pos = { x: Math.round((x / 12) * 1280) + 4, y: y + 4, width: Math.round((w / 12) * 1280) - 8, height: h - 8 };
        const wd = it.widget || {};
        if (wd.type === 'insight') this.insight(page, wd.insight?.identifier?.id, pos, wd.ignoreDashboardFilters?.length ? [] : dashFilters, wd.title);
        else if (wd.type === 'richText') this.kit.visual(page, { kind: 'text', title: '', text: String(wd.content || '').replace(/[#*_`]/g, ''), position: pos });
        else if (wd.type === 'kpi') {
          const mid = wd.kpi?.metric?.identifier?.id;
          const m = mid && this.metric(mid);
          if (!m) { this.kit.gap('visual', `KPI widget ${wd.title}: metric ${mid} did not convert`, { page: page.name }); }
          else {
            this.kit.visual(page, { kind: 'card', title: wd.title || mid, values: [{ kind: 'measure', table: '', measure: m, label: wd.title || m }], filters: wd.ignoreDashboardFilters?.length ? [] : dashFilters, position: pos });
            const cmp = wd.kpi?.comparisonType;
            if (cmp && cmp !== 'none') this.kit.gap('visual', `KPI widget ${wd.title}: ${cmp} comparison not converted — add a prior-period measure`, { page: page.name });
          }
        }
        else if (wd.type === 'visualizationSwitcher') {
          const vis = (wd.visualizations || []).map((x) => x.insight?.identifier?.id).filter(Boolean);
          if (vis[0]) this.insight(page, vis[0], pos, wd.ignoreDashboardFilters?.length ? [] : dashFilters, wd.title);
          if (vis.length > 1) this.kit.gap('visual', `visualization switcher ${wd.title}: shows ${vis[0]}; the alternatives ${vis.slice(1).join(', ')} are not switchable in Power BI (add bookmarks)`, { page: page.name });
        }
        else if (wd.type) this.kit.gap('visual', `dashboard widget type ${wd.type} not converted`, { page: page.name });
        x += w; rowH = Math.max(rowH, h);
      }
      y += rowH;
    }
  }

  result(name) {
    const res = this.kit.result(name, { datasets: this.tables.size, metrics: this.ws.metrics.length, insights: this.ws.insights.length });
    for (const v of res.parityPlan) v.gooddata = this.checks.get(v.visualId);
    return res;
  }
}

function splitAnd(n) { return n?.t === 'bin' && n.op === 'AND' ? [...splitAnd(n.a), ...splitAnd(n.b)] : n?.t === 'paren' ? splitAnd(n.a) : [n]; }
function collectRefs(n, out) { if (!n || typeof n !== 'object') return; if (n.t === 'ref') out.add(n.name); for (const v of Object.values(n)) if (Array.isArray(v)) v.forEach((x) => (Array.isArray(x) ? x.forEach((y) => collectRefs(y, out)) : collectRefs(x, out))); else if (v && typeof v === 'object') collectRefs(v, out); }
function gdFormat(f) { if (!f) return undefined; return String(f).replace(/\[[^\]]*\]/g, '').split(';')[0].replace(/\$/g, '\\$').replace(/##0/g, '#0').trim() || undefined; }

export async function convertGoodData(inputs, opts = {}) {
  const ws = loadWorkspace(inputs.map((p) => path.resolve(p)));
  const conv = new GdConverter(ws, opts);
  conv.pm = await import('../../../../lib/powerbi/mquery.mjs');
  conv.build();
  const name = opts.name || ws.dashboards[0]?.title || 'GoodData Migration';
  return { ...conv.result(name), ws, conv };
}
