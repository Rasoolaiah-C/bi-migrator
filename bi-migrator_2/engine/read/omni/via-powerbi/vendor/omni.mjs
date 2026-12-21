// Omni model (views / relationships / topics YAML) + dashboard exports -> Power BI model + report.
//
// Each view becomes a table whose Power Query computes every dimension's `sql:` in the
// warehouse (navigation when every dimension is a plain column); timeframes used as
// `view.field[month]` become calculated columns; measures become DAX (aggregate_type over a
// dimension or a hidden value column; measures without aggregate_type through the shared
// SQL -> DAX translator); relationships become Power BI relationships; dashboard query
// presentations become visuals.

import fs from 'node:fs';
import path from 'node:path';
import { parseYaml } from '../../../../lib/powerbi/yaml.mjs';
import { PbiKit, FORMATS, daxCol, daxStr, daxTable, hid } from '../../../../lib/powerbi/kit.mjs';
import { parseSql, toDax, TranslationGap } from '../../../../lib/powerbi/sqlexpr.mjs';

const REF = /^\$\{([^}]+)\}/;
const humanize = (s) => String(s).replace(/_+/g, ' ').trim().split(/\s+/).map((w) => (/^id$/i.test(w) ? 'ID' : w[0].toUpperCase() + w.slice(1))).join(' ');
const TF = {
  raw: null,
  date: ['Date', 'dateTime', 'yyyy-mm-dd', (r) => `DATE(YEAR(${r}), MONTH(${r}), DAY(${r}))`],
  week: ['Week', 'dateTime', 'yyyy-mm-dd', (r) => `DATE(YEAR(${r}), MONTH(${r}), DAY(${r})) - WEEKDAY(${r}, 3)`],
  month: ['Month', 'dateTime', 'yyyy-mm', (r) => `DATE(YEAR(${r}), MONTH(${r}), 1)`],
  quarter: ['Quarter', 'dateTime', 'yyyy-mm-dd', (r) => `DATE(YEAR(${r}), (QUARTER(${r}) - 1) * 3 + 1, 1)`],
  year: ['Year', 'int64', '0', (r) => `YEAR(${r})`],
  hour: ['Hour', 'dateTime', 'yyyy-mm-dd hh', (r) => `DATE(YEAR(${r}), MONTH(${r}), DAY(${r})) + TIME(HOUR(${r}), 0, 0)`],
  month_name: ['Month Name', 'string', null, (r) => `FORMAT(${r}, "MMMM")`],
  day_of_week_name: ['Day of Week', 'string', null, (r) => `FORMAT(${r}, "dddd")`],
  month_num: ['Month Number', 'int64', '0', (r) => `MONTH(${r})`],
  minute: ['Minute', 'dateTime', 'yyyy-mm-dd hh:nn', (r) => `DATE(YEAR(${r}), MONTH(${r}), DAY(${r})) + TIME(HOUR(${r}), MINUTE(${r}), 0)`],
  hour_of_day: ['Hour of Day', 'int64', '0', (r) => `HOUR(${r})`],
  day_of_week: ['Day of Week Number', 'int64', '0', (r) => `WEEKDAY(${r}, 2)`],
  day_of_month: ['Day of Month', 'int64', '0', (r) => `DAY(${r})`],
  day_of_year: ['Day of Year', 'int64', '0', (r) => `DATEDIFF(DATE(YEAR(${r}), 1, 1), ${r}, DAY) + 1`],
  week_of_year: ['Week of Year', 'int64', '0', (r) => `WEEKNUM(${r}, 2)`],
  quarter_of_year: ['Quarter of Year', 'int64', '0', (r) => `QUARTER(${r})`],
  year_num: ['Year Number', 'int64', '0', (r) => `YEAR(${r})`],
  quarter_num: ['Quarter Number', 'int64', '0', (r) => `QUARTER(${r})`],
};
const FMT = { usdcurrency: '\\$#,0.00', usdcurrency_0: '\\$#,0', usdcurrency_2: '\\$#,0.00', currency: '\\$#,0.00', number: '#,0.##', number_0: '#,0', number_1: '#,0.0', number_2: '#,0.00', percent: '0.00%', percent_0: '0%', percent_1: '0.0%', percent_2: '0.00%', id: '0' };
const CHART = { line: 'line', bar: 'bar', column: 'column', area: 'area', scatter: 'scatter', pie: 'pie', donut: 'donut', kpi: 'card', table: 'table', heatmap: 'matrix', map: 'map', funnel: 'funnel', 'stacked-bar': 'bar', 'stacked-column': 'column' };
const QUOTE = { bigquery: '`', mysql: '`', databricks: '`' };

// ------------------------------------------------------------------ loading
function walk(p, out = []) {
  const st = fs.statSync(p);
  if (st.isFile()) { out.push(p); return out; }
  for (const f of fs.readdirSync(p)) if (!f.startsWith('.')) walk(path.join(p, f), out);
  return out;
}

export function loadOmni(inputs) {
  const proj = { views: new Map(), topics: new Map(), relationships: [], model: {}, dashboards: [], gaps: [] };
  const addFile = (name, text, file) => {
    try {
      if (/\.view$/.test(name)) {
        const v = parseYaml(text) || {};
        const base = path.basename(name).replace(/\.view$/, '');
        const schemaDir = path.basename(path.dirname(name));
        const vname = base.includes('.') ? base : base;
        proj.views.set(vname, { name: vname, schemaDir, file, ...v });
      } else if (/\.topic$/.test(name)) proj.topics.set(path.basename(name).replace(/\.topic$/, ''), parseYaml(text) || {});
      else if (/(^|[\\/])relationships(\.yaml)?$/.test(name)) proj.relationships.push(...(parseYaml(text) || []));
      else if (/(^|[\\/])model(\.yaml)?$/.test(name)) proj.model = parseYaml(text) || {};
    } catch (e) { proj.gaps.push({ kind: 'parse', detail: `${name}: ${e.message}` }); }
  };
  // the same file can be reached twice (a dashboard export inside the model folder that is also
  // passed with --dashboards); each file and each dashboard is read once
  const seenFiles = new Set(); const seenDash = new Set();
  for (const f of inputs.flatMap((p) => walk(path.resolve(p)))) {
    if (seenFiles.has(f)) continue;
    seenFiles.add(f);
    const base = path.basename(f);
    if (/\.json$/i.test(base)) {
      let j; try { j = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { continue; }
      if (j.dashboard?.queryPresentations) {
        const key = j.dashboard.id || j.document?.id || j.dashboard.identifier || JSON.stringify(j.dashboard.queryPresentations).slice(0, 2000);
        if (seenDash.has(key)) continue;
        seenDash.add(key);
        proj.dashboards.push({ file: base, ...j });
      }
      else if (j.files && typeof j.files === 'object') for (const [n, y] of Object.entries(j.files)) addFile(n, y, base); // GET /models/:id/yaml
      continue;
    }
    if (/\.(view|topic|yaml)$/.test(base)) addFile(f, fs.readFileSync(f, 'utf8'), f);
  }
  return proj;
}

// ------------------------------------------------------------------ converter
export class OmniConverter {
  constructor(proj, { sources = {}, dialect } = {}) {
    this.proj = proj;
    this.kit = new PbiKit('omni-to-powerbi');
    this.sources = sources;
    this.dialect = dialect || sources['*']?.class || Object.values(sources)[0]?.class || 'snowflake';
    this.views = new Map();   // view name -> converted view
    this.omniQueries = new Map();
    for (const g of proj.gaps) this.kit.gap(g.kind, g.detail);
  }
  warn(m) { this.kit.warn(m); }

  build() {
    const p = this.proj;
    // views in use: topics, relationships, dashboard queries
    const used = new Set();
    for (const [, t] of p.topics) { if (t.base_view) used.add(t.base_view); for (const j of Object.keys(flatJoins(t.joins))) used.add(j); }
    for (const r of p.relationships) { used.add(r.join_from_view); used.add(r.join_to_view); }
    const tfUse = new Map(); // view.field -> Set(timeframes)
    const noteRef = (ref) => { const m = /^([A-Za-z0-9_]+)\.([A-Za-z0-9_]+)(?:\[([a-z_]+)\])?$/.exec(String(ref)); if (m) { used.add(m[1]); if (m[3]) { const k = `${m[1]}.${m[2]}`; if (!tfUse.has(k)) tfUse.set(k, new Set()); tfUse.get(k).add(m[3]); } } };
    for (const d of p.dashboards) for (const qp of d.dashboard.queryPresentations || []) {
      used.add(qp.query?.table);
      for (const f of qp.query?.fields || []) noteRef(f);
      for (const f of Object.keys(qp.query?.filters || {})) noteRef(f);
    }
    for (const d of p.dashboards) for (const f of Object.values(d.filterConfig || {})) noteRef(f.field);
    for (const d of p.dashboards) for (const m of Object.values(d.dashboard?.metadata?.tileFilterMap || {})) for (const f of Object.values(m)) noteRef(f);
    this.tfUse = tfUse;
    const unused = [...p.views.keys()].filter((v) => !used.has(v));
    if (unused.length) this.warn(`${unused.length} view(s) not used by a topic, relationship or dashboard were skipped: ${unused.join(', ')}`);
    // bases: topic base views + dashboard query tables
    this.bases = new Set([...[...p.topics.values()].map((t) => t.base_view), ...p.dashboards.flatMap((d) => (d.dashboard.queryPresentations || []).map((q) => q.query?.table))].filter(Boolean));
    for (const v of used) if (v && p.views.has(v)) this.materialize(v);
    for (const v of used) if (v && !p.views.has(v)) this.kit.gap('model', `view ${v} is referenced but not in the input`);
    this.addRelationships();
    // views joined (never a base) under exactly one base: their measures count only joined rows
    const joinedFrom = new Map();
    const note = (v, b) => { if (v && b && v !== b) { if (!joinedFrom.has(v)) joinedFrom.set(v, new Set()); joinedFrom.get(v).add(b); } };
    for (const [, t] of p.topics) for (const j of Object.keys(flatJoins(t.joins))) note(j, t.base_view);
    for (const d of p.dashboards) for (const qp of d.dashboard.queryPresentations || []) for (const f of qp.query?.fields || []) note(String(f).split('.')[0], qp.query?.table);
    for (const [v, bs] of joinedFrom) { const cv = this.views.get(v); if (cv && !this.bases.has(v) && bs.size === 1) cv.bakedBase = [...bs][0]; }
    for (const cv of this.views.values()) for (const m of Object.keys(cv.def.measures || {})) this.measure(cv, m, null);
    for (const [name, t] of p.topics) {
      if (t.access_filters) this.kit.gap('security', `topic ${name}: access_filters (row-level security on ${t.access_filters.map((a) => a.field).join(', ')}) — recreate as Power BI roles (Modeling -> Manage roles)`);
      if (t.default_filters || t.always_where_sql) this.warn(`topic ${name}: default filters / always_where_sql are not applied — check them with the user`);
    }
    if (p.model?.access_grants) this.kit.gap('security', `model access_grants (${Object.keys(p.model.access_grants).join(', ')}) — field-level permissions are not converted; use Power BI object-level security or separate reports`);
    for (const d of p.dashboards) this.dashboard(d);
    if (!p.dashboards.length) this.warn('no dashboard exports in the input: only the semantic model was produced');
    for (const fn of this.pending || []) fn();
    return this;
  }

  connFor(v) {
    const pick = this.sources[v.connection] || this.sources['*'] || Object.values(this.sources)[0];
    if (!pick) { this.kit.gapOnce('conn', 'connection', 'pass --sources with { "*": { "class": "snowflake", "server": "...", "warehouse": "...", "dbname": "..." } } (Omni model files carry no connection details)'); return null; }
    const conn = { ...pick };
    if (!conn.server) { this.kit.gapOnce('server', 'connection', 'no server in --sources; set it in Power Query'); conn.server = '<server>'; }
    if (!conn.dbname && ['snowflake', 'sqlserver', 'postgres', 'redshift', 'databricks'].includes(conn.class)) { this.kit.gapOnce('db', 'connection', 'database not known — add "dbname" to --sources'); conn.dbname = '<DATABASE>'; }
    return conn;
  }

  // dimension sql with ${...} resolved inside its own view
  dimSql(cv, name, stack = []) {
    const d = cv.def.dimensions?.[name];
    if (!d) throw new TranslationGap(`unknown dimension ${cv.name}.${name}`);
    const sql = d.sql ?? `"${name}"`;
    if (/\{\{|\{%/.test(String(sql))) throw new TranslationGap('uses templating (user attributes / parameters)');
    return String(sql).replace(/\$\{([^}]+)\}/g, (_, ref) => {
      if (ref === 'TABLE') return cv.alias;
      const [v, f] = ref.includes('.') ? ref.split('.') : [cv.name, ref];
      if (v !== cv.name) throw new CrossView(ref);
      if (stack.includes(f)) throw new TranslationGap(`circular reference through ${f}`);
      if (cv.def.measures?.[f]) throw new TranslationGap(`measure \${${ref}} in a dimension`);
      return `(${this.dimSql(cv, f.replace(/\[.*\]$/, ''), [...stack, f])})`;
    });
  }

  materialize(name) {
    const def = this.proj.views.get(name);
    const label = def.label || humanize(name);
    const cv = { name, def, alias: name, label, fields: new Map(), measures: new Map(), measureCol: {}, cols: new Map() };
    this.views.set(name, cv);
    const conn = this.connFor(def);
    const q = QUOTE[this.dialect] || '"';
    const qi = (s) => `${q}${String(s).replace(new RegExp(q, 'g'), q + q)}${q}`;
    const select = []; const cols = []; const later = [];
    const measureLabels = new Set(Object.entries(def.measures || {}).map(([k, m]) => (m.label || humanize(k)).toLowerCase()));
    for (const [dn, d] of Object.entries(def.dimensions || {})) {
      const lbl = d.label || humanize(dn);
      try {
        const sql = this.dimSql(cv, dn, [dn]);
        const tfs = this.tfUse.get(`${name}.${dn}`);
        const isTime = tfs?.size || /^(date|time|timestamp)$/i.test(d.type || '') || /(_at|_date|_time|^date)$/i.test(dn);
        const dataType = isTime ? 'dateTime' : /^(number|numeric)$/i.test(d.type || '') || /(price|amount|revenue|cost|qty|quantity|total)$/i.test(dn) ? 'double' : 'string';
        select.push([sql, dn]);
        cols.push({ name: measureLabels.has(lbl.toLowerCase()) ? `${lbl} (dimension)` : lbl, dataType, src: dn, hidden: !!d.hidden, format: d.format && FMT[d.format], pk: !!d.primary_key });
        if (isTime) later.push({ dn, lbl, tfs: new Set(['date', ...(tfs || [])]) });
      } catch (e) {
        if (e instanceof CrossView) { this.crossDim(cv, dn, d, lbl); continue; }
        if (!(e instanceof TranslationGap)) throw e;
        this.kit.gap('calc', `${label}.${dn}: ${e.message}`, { table: label, field: lbl, formula: d.sql });
      }
    }
    for (const [mn, m] of Object.entries(def.measures || {})) {
      const agg = String(m.aggregate_type || '');
      if (!agg || agg === 'count' || !m.sql) continue;
      const plain = /^\s*\$\{(?:([A-Za-z0-9_]+)\.)?([A-Za-z0-9_]+)\}\s*$/.exec(m.sql);
      if (plain && (!plain[1] || plain[1] === name) && def.dimensions?.[plain[2]] && cols.some((c) => c.src === plain[2])) { cv.measureCol[mn] = plain[2]; continue; }
      try {
        const sql = String(m.sql).replace(/\$\{([^}]+)\}/g, (_, ref) => { const [v, f] = ref.includes('.') ? ref.split('.') : [name, ref]; if (v !== name) throw new CrossView(ref); return `(${this.dimSql(cv, f)})`; });
        select.push([sql, `m__${mn}`]);
        cols.push({ name: `${m.label || humanize(mn)} (value)`, dataType: agg === 'count_distinct' ? 'string' : 'double', src: `m__${mn}`, hidden: true });
        cv.measureCol[mn] = `m__${mn}`;
      } catch (e) {
        if (e instanceof CrossView) { (cv.crossMeasures ||= new Set()).add(mn); continue; }
        if (!(e instanceof TranslationGap)) throw e;
        (cv.bad ||= new Map()).set(mn, e.message);
      }
    }
    // source: table_name (+ schema) or sql (query view)
    let rel;
    const plain = select.every(([s]) => /^("[^"]+"|[A-Za-z_][A-Za-z0-9_]*)$/.test(s.trim()));
    const tableRef = def.table_name ? [def.schema || def.schemaDir, def.table_name].filter(Boolean).map((x) => `${q}${x}${q}`).join('.') : null;
    if (def.sql && !def.table_name) {
      rel = { kind: 'sql', sql: `SELECT ${select.map(([s, as]) => `${s} AS ${qi(as)}`).join(', ') || '1 AS one'} FROM (${def.sql}) AS ${name}` };
      this.warn(`view ${name}: SQL view -> native query`);
    } else if (plain && def.table_name && select.length) {
      rel = { kind: 'table', database: conn?.dbname, schema: def.schema || def.schemaDir, table: def.table_name };
      cv.nav = select.map(([s, as]) => [s.trim().replace(/^"|"$/g, ''), as]);
    } else rel = { kind: 'sql', sql: `SELECT ${select.map(([s, as]) => `${s} AS ${qi(as)}`).join(', ') || '1 AS one'} FROM ${tableRef || name} AS ${name}` };
    const t = this.kit.addTable({ name: label, conn, rel });
    cv.table = t.name;
    if (cv.nav && conn) t.m = navM(this.pm, conn, rel, cv.nav);
    for (const c of cols) {
      const n = this.kit.addColumn(t.name, { name: c.name, dataType: c.dataType, sourceColumn: c.src, hidden: c.hidden, format: c.format, summarizeBy: c.dataType === 'double' && !c.pk ? 'sum' : 'none' });
      cv.cols.set(c.src, n);
      if (!c.src.startsWith('m__')) cv.fields.set(c.src, { kind: 'column', table: t.name, column: n, type: c.dataType, caption: c.name });
    }
    for (const l of later) this.timeframes(cv, l);
  }

  timeframes(cv, { dn, lbl, tfs }) {
    const raw = daxCol(cv.table, cv.cols.get(dn));
    for (const tf of tfs) {
      const spec = TF[tf];
      if (spec === undefined) { this.kit.gap('calc', `${cv.label}.${dn}[${tf}]: timeframe not converted`, { table: cv.label }); continue; }
      if (!spec) { cv.fields.set(`${dn}[${tf}]`, cv.fields.get(dn)); continue; }
      const [l, dt, fmt, fx] = spec;
      const n = this.kit.addCalcColumn(cv.table, { name: `${lbl} (${l})`, dax: `IF(ISBLANK(${raw}), BLANK(), ${fx(raw)})`, dataType: dt, format: fmt });
      cv.fields.set(`${dn}[${tf}]`, { kind: 'column', table: cv.table, column: n, type: dt, caption: `${lbl} (${l})`, derivation: tf });
    }
  }

  crossDim(cv, dn, d, lbl) {
    (this.pending ||= []).push(() => {
      try {
        const dax = toDax(parseSql(d.sql, { refs: [REF] }), this.ctx(cv, 'row', null)).dax;
        const n = this.kit.addCalcColumn(cv.table, { name: lbl, dax, dataType: 'string', hidden: !!d.hidden });
        cv.fields.set(dn, { kind: 'column', table: cv.table, column: n, type: 'string', caption: lbl });
      } catch (e) {
        if (!(e instanceof TranslationGap)) throw e;
        this.kit.gap('calc', `${cv.label}.${dn} reads another view: ${e.message}`, { table: cv.label, field: lbl, formula: d.sql });
      }
    });
  }

  addRelationships() {
    for (const r of this.proj.relationships) {
      const from = this.views.get(r.join_from_view); const to = this.views.get(r.join_to_view);
      if (!from || !to) continue;
      const type = String(r.relationship_type || 'many_to_one');
      if (type === 'many_to_many') { this.kit.gap('model', `relationship ${r.join_from_view} -> ${r.join_to_view} is many_to_many — not converted (use a bridge table)`); continue; }
      if (r.join_type && !/left/i.test(r.join_type)) this.warn(`relationship ${r.join_from_view} -> ${r.join_to_view}: join_type ${r.join_type} -> Power BI relationship (keeps unmatched rows like a left join)`);
      const conds = String(r.on_sql || '').split(/\s+AND\s+/i);
      const pairs = [];
      for (const c of conds) {
        const m = /^\s*\(?\s*\$\{([A-Za-z0-9_]+)\.([A-Za-z0-9_]+)\}\s*=\s*\$\{([A-Za-z0-9_]+)\.([A-Za-z0-9_]+)\}\s*\)?\s*$/.exec(c);
        if (!m) { pairs.length = 0; break; }
        const [, v1, f1, , f2] = m;
        pairs.push(v1 === r.join_from_view ? [f1, f2] : [f2, f1]);
      }
      if (!pairs.length) { this.kit.gap('model', `relationship ${r.join_from_view} -> ${r.join_to_view}: on_sql '${r.on_sql}' is not field = field`, { formula: r.on_sql }); continue; }
      const col = (cv, f) => cv.fields.get(f)?.column;
      let fc; let tc;
      if (pairs.length === 1) { fc = col(from, pairs[0][0]); tc = col(to, pairs[0][1]); }
      else {
        fc = this.kit.addCalcColumn(from.table, { name: `${r.join_to_view} key`, dax: pairs.map(([a]) => daxCol(from.table, col(from, a))).join(' & "|" & '), hidden: true });
        tc = this.kit.addCalcColumn(to.table, { name: `${r.join_from_view} key`, dax: pairs.map(([, b]) => daxCol(to.table, col(to, b))).join(' & "|" & '), hidden: true });
      }
      if (!fc || !tc) { this.kit.gap('model', `relationship ${r.join_from_view} -> ${r.join_to_view}: key column did not convert`); continue; }
      if (type === 'one_to_many') { this.kit.addRelationship({ from: [to.table, tc], to: [from.table, fc], bothDirections: true }); this.warn(`relationship ${r.join_from_view} -> ${r.join_to_view} one_to_many -> bidirectional`); }
      else this.kit.addRelationship({ from: [from.table, fc], to: [to.table, tc], oneToOne: type === 'one_to_one' });
    }
  }

  ctx(cv, mode, base) {
    return {
      mode, home: cv.table, dialect: this.dialect,
      warn: (w) => this.warn(w),
      reaches: (x, y) => this.kit.reaches(x, y),
      pickHome: (ts) => (ts.includes(cv.table) ? cv.table : ts.find((t) => !ts.some((u) => u !== t && this.kit.reaches(u, t))) || ts[0]),
      resolve: (n, sc) => {
        if (n.t !== 'ref') return null;
        const [v, f] = n.name.includes('.') ? n.name.split('.') : [cv.name, n.name];
        const tv = this.views.get(v);
        if (!tv) return null;
        if (tv.def.measures?.[f]) { if (sc?.probe) return { kind: 'measure', measure: '?' }; const m = this.measure(tv, f, base); if (!m) throw new TranslationGap(`measure ${v}.${f} did not convert`); return { kind: 'measure', measure: m }; }
        const b = tv.fields.get(f);
        return b ? { kind: 'column', table: b.table, column: b.column, type: b.type === 'double' ? 'num' : b.type === 'dateTime' ? 'date' : 'str' } : null;
      },
    };
  }

  // measure name for (view, measure) evaluated from the query base view `base` (null = own)
  measure(cv, mn, base) {
    const ctxBase = base && base !== cv.name && base !== cv.bakedBase && this.views.get(base) ? base : null;
    const baked = cv.bakedBase && this.views.get(cv.bakedBase) ? cv.bakedBase : null;
    const key = `${mn}::${ctxBase || ''}`;
    if (cv.measures.has(key)) return cv.measures.get(key);
    cv.measures.set(key, null);
    const m = cv.def.measures[mn];
    const label = m.label || humanize(mn);
    let name = null;
    try {
      let dax = this.measureDax(cv, mn, m, ctxBase);
      if (ctxBase || baked) dax = `CALCULATE(${dax}, ${daxTable(this.views.get(ctxBase || baked).table)})`;
      const taken = this.kit.measureNames.has(label.toLowerCase());
      name = this.kit.addMeasure(cv.table, { name: ctxBase ? `${label} (${this.views.get(ctxBase).label})` : taken ? `${label} (${cv.label})` : label, dax, format: m.format && FMT[m.format], description: m.description, hidden: !!m.hidden, source: m.sql || `aggregate_type: ${m.aggregate_type}` });
    } catch (e) {
      if (!(e instanceof TranslationGap)) throw e;
      if (!ctxBase) name = this.kit.addPlaceholder(cv.table, { name: label, source: m.sql || `aggregate_type: ${m.aggregate_type}`, reason: `${cv.label}.${mn}: ${e.message}` });
    }
    cv.measures.set(key, name);
    return name;
  }

  measureDax(cv, mn, m, base) {
    if (cv.bad?.has(mn)) throw new TranslationGap(cv.bad.get(mn));
    if (/\{\{|\{%/.test(String(m.sql || ''))) throw new TranslationGap('uses templating');
    const agg = String(m.aggregate_type || '');
    const wrap = (core) => { const fs = this.filters(cv, m.filters); return fs.length ? `CALCULATE(${core}, ${fs.map((f) => `KEEPFILTERS(${f})`).join(', ')})` : core; };
    const AGG = { sum: 'SUM', average: 'AVERAGE', avg: 'AVERAGE', min: 'MIN', max: 'MAX', median: 'MEDIAN', count_distinct: 'DISTINCTCOUNTNOBLANK' };
    if (agg === 'count') return wrap(`COUNTROWS(${daxTable(cv.table)})`);
    if (AGG[agg]) {
      const c = cv.measureCol[mn];
      if (c) return wrap(`${AGG[agg]}(${daxCol(cv.table, cv.cols.get(c))})`);
      if (cv.crossMeasures?.has(mn)) {
        const fn = { sum: 'SUM', average: 'AVG', avg: 'AVG', min: 'MIN', max: 'MAX', median: 'MEDIAN', count_distinct: 'COUNT' }[agg];
        return wrap(toDax({ t: 'call', fn, args: [parseSql(m.sql, { refs: [REF] })], distinct: agg === 'count_distinct' }, this.ctx(cv, 'measure', base)).dax);
      }
      throw new TranslationGap('measure value did not convert');
    }
    if (agg) throw new TranslationGap(`aggregate_type ${agg}`);
    if (!m.sql) throw new TranslationGap('measure without sql or aggregate_type');
    if (m.filters) throw new TranslationGap('filters on a derived measure');
    return toDax(parseSql(m.sql, { refs: [REF] }), this.ctx(cv, 'measure', base)).dax;
  }

  // Omni filter objects -> DAX predicates on one column
  filters(cv, filters) {
    const out = [];
    for (const [ref, cond] of Object.entries(filters || {})) {
      const [v, f] = ref.includes('.') ? ref.split('.') : [cv.name, ref];
      const b = this.views.get(v)?.fields.get(f);
      if (!b) throw new TranslationGap(`filter field ${ref} not converted`);
      const d = predicate(b, cond);
      if (d === undefined) throw new TranslationGap(`filter ${ref}: ${JSON.stringify(cond)} not supported`);
      if (d) out.push(d);
    }
    return out;
  }

  // ---------------------------------------------------------------- dashboards
  binding(ref, base) {
    const m = /^([A-Za-z0-9_]+)\.([A-Za-z0-9_]+)(\[[a-z_]+\])?$/.exec(String(ref));
    if (!m) throw new TranslationGap(`field ${ref}`);
    const cv = this.views.get(m[1]);
    if (!cv) throw new TranslationGap(`view ${m[1]} not converted`);
    if (cv.def.measures?.[m[2]]) {
      const name = this.measure(cv, m[2], base);
      if (!name) throw new TranslationGap(`measure ${ref} did not convert`);
      return { kind: 'measure', table: cv.table, measure: name, label: cv.def.measures[m[2]].label || humanize(m[2]), sourceField: ref };
    }
    const b = cv.fields.get(m[2] + (m[3] || '')) || (m[3] ? null : cv.fields.get(m[2]));
    if (!b) throw new TranslationGap(`${ref} did not convert`);
    return { kind: 'column', table: b.table, column: b.column, label: b.caption, sourceField: ref, derivation: b.derivation, type: b.type };
  }

  dashboard(d) {
    const dash = d.dashboard;
    const page = this.kit.page(d.document?.name || d.file || 'Dashboard', { id: hid('page', d.document?.identifier || d.file) });
    const layout = new Map((dash.metadata?.layouts?.lg || dash.metadata?.layouts?.md || []).map((l) => [String(l.i), l]));
    const tfm = dash.metadata?.tileFilterMap || {};
    const filters = Object.entries(d.filterConfig || {});
    const slicers = [];
    for (const [fid, f] of filters) {
      const tiles = Object.entries(tfm).filter(([, m]) => m[fid]);
      const ref = (tiles[0] && tiles[0][1][fid]) || f.field;
      let b; try { b = this.binding(ref, null); } catch (e) { this.kit.gap('visual', `dashboard filter ${f.label || fid}: ${e.message}`, { page: page.name }); continue; }
      slicers.push({ fid, f, b: { ...b, label: f.label || b.label } });
      const deaf = (dash.queryPresentations || []).filter((qp) => !tfm[qp.id]?.[fid]);
      if (deaf.length) this.warn(`${page.name}: filter '${f.label || fid}' does not apply to ${deaf.map((q) => `'${q.name}'`).join(', ')} in Omni; a Power BI slicer filters every visual on the page — edit interactions`);
      if (f.values?.length || f.defaultValue) this.warn(`${page.name}: filter '${f.label || fid}' has a saved value — set the slicer after the first refresh`);
    }
    const sh = slicers.length ? 70 : 0;
    slicers.forEach(({ b }, k) => this.kit.visual(page, { kind: 'slicer', title: b.label, category: [b], dropdown: b.type !== 'dateTime', position: { x: 4 + (k % 4) * 318, y: 4 + Math.floor(k / 4) * sh, width: 310, height: sh - 8 } }));
    const top = Math.ceil(slicers.length / 4) * sh;
    for (const qp of dash.queryPresentations || []) {
      const title = qp.name || '';
      const l = layout.get(String(qp.id));
      const pos = l ? PbiKit.grid({ row: l.y, col: l.x, width: l.w, height: l.h }, { cols: 24, rowH: 40 }) : null;
      if (pos) pos.y += top;
      if (qp.markdown || qp.type === 'markdown') { this.kit.visual(page, { kind: 'text', title, text: String(qp.markdown || title).replace(/[#*_`]/g, ''), position: pos }); continue; }
      const q = qp.query || {};
      const base = q.table;
      const dims = []; const meas = []; const piv = [];
      for (const ref of q.fields || []) {
        try { const b = this.binding(ref, base); if (b.kind === 'measure') meas.push(b); else if ((q.pivots || []).includes(ref)) piv.push(b); else dims.push(b); } catch (e) { this.kit.gap('visual', `${ref}: ${e.message}`, { page: page.name, title }); }
      }
      for (const c of q.calculations || []) this.kit.gap('visual', `table calculation ${c.label || c.calc_name || ''} not converted (add a visual calculation)`, { page: page.name, title, formula: c.sql_expression || c.formula });
      const vfs = [];
      for (const [ref, cond] of Object.entries(q.filters || {})) {
        let b; try { b = this.binding(ref, base); } catch (e) { this.kit.gap('visual', `filter ${ref}: ${e.message}`, { page: page.name, title }); continue; }
        if (b.kind !== 'column') { this.kit.gap('visual', `filter on measure ${ref} not converted`, { page: page.name, title }); continue; }
        const vf = visualFilter(b, cond);
        if (vf === undefined) this.kit.gap('visual', `filter ${ref} ${JSON.stringify(cond)} not converted`, { page: page.name, title }); else if (vf) vfs.push(vf);
      }
      const ct = String(qp.visConfig?.chartType || 'table').toLowerCase();
      let kind = CHART[ct] || 'table';
      if (!CHART[ct]) this.warn(`${page.name} / ${title}: chart type ${ct} -> table`);
      if (kind === 'table' && piv.length) kind = 'matrix';
      const spec = { title, filters: vfs, sourceId: String(qp.id), position: pos, kind };
      if (kind === 'card') spec.values = meas.slice(0, 1);
      else if (kind === 'matrix') { spec.rows = dims; spec.columns = piv; spec.values = meas; }
      else if (kind === 'table') { spec.category = dims; spec.values = meas; }
      else if (kind === 'scatter') { spec.details = dims; spec.x = meas.slice(0, 1); spec.y = meas.slice(1, 2); }
      else { spec.category = dims; spec.series = piv; spec.values = meas; spec.stacked = /stacked/.test(ct); }
      const v = this.kit.visual(page, spec);
      if (v) this.omniQueries.set(v.id, { ...q, limit: Math.max(Number(q.limit) || 0, 5000), pivots: [] });
    }
  }

  result(name) {
    const res = this.kit.result(name, { views: this.views.size, topics: this.proj.topics.size, dashboards: this.proj.dashboards.length });
    for (const v of res.parityPlan) v.omni = this.omniQueries.get(v.visualId);
    return res;
  }
}

class CrossView extends Error {}

function flatJoins(j, out = {}) { for (const [k, v] of Object.entries(j || {})) { out[k] = true; flatJoins(v, out); } return out; }

function condParts(cond) {
  if (cond === null || typeof cond !== 'object') return { is: [cond] };
  const c = { ...cond };
  for (const k of ['is', 'not']) if (c[k] !== undefined) c[k] = [].concat(c[k]);
  return c;
}

function predicate(b, cond) {
  const c = condParts(cond);
  const col = daxCol(b.table, b.column);
  const lit = (v) => (b.type === 'double' ? String(Number(v)) : daxStr(v));
  const parts = [];
  if (c.is) { const nn = c.is.filter((v) => v !== null); parts.push(`${c.is.includes(null) ? `ISBLANK(${col}) || ` : `NOT ISBLANK(${col}) && `}${nn.length ? `${col} IN {${nn.map(lit).join(', ')}}` : 'FALSE()'}`); }
  if (c.not) { const nn = c.not.filter((v) => v !== null); parts.push(`NOT (${c.not.includes(null) ? `ISBLANK(${col}) || ` : `NOT ISBLANK(${col}) && `}${nn.length ? `${col} IN {${nn.map(lit).join(', ')}}` : 'FALSE()'})`); }
  const cmp = { greater_than: '>', less_than: '<', greater_than_or_equal_to: '>=', less_than_or_equal_to: '<=' };
  for (const [k, op] of Object.entries(cmp)) if (c[k] !== undefined) parts.push(`NOT ISBLANK(${col}) && ${col} ${op} ${Number(c[k])}`);
  if (c.is_null === true) parts.push(`ISBLANK(${col})`);
  if (c.not_null === true || c.is_null === false) parts.push(`NOT ISBLANK(${col})`);
  const known = new Set(['is', 'not', 'is_null', 'not_null', ...Object.keys(cmp)]);
  if (Object.keys(c).some((k) => !known.has(k))) return undefined;
  return parts.length ? parts.map((p) => `(${p})`).join(' && ') : '';
}

function visualFilter(b, cond) {
  const c = condParts(cond);
  const dataType = b.type === 'double' ? 'double' : b.type === 'dateTime' ? 'dateTime' : 'string';
  const keys = Object.keys(c);
  if (keys.length === 1 && c.is && !c.is.includes(null)) return { binding: b, include: c.is.map(String), dataType };
  if (keys.length === 1 && c.not && !c.not.includes(null)) return { binding: b, exclude: c.not.map(String), dataType };
  if (keys.length === 1 && (c.not_null === true || c.is_null === false)) return { binding: b, notBlank: true };
  const r = {};
  if (c.greater_than_or_equal_to !== undefined) r.min = c.greater_than_or_equal_to;
  if (c.less_than_or_equal_to !== undefined) r.max = c.less_than_or_equal_to;
  if (c.less_than !== undefined) { r.max = c.less_than; r.maxExclusive = true; }
  if (Object.keys(r).length && keys.every((k) => ['greater_than_or_equal_to', 'less_than_or_equal_to', 'less_than'].includes(k))) return { binding: b, range: r, dataType };
  return undefined;
}

function navM(pm, conn, rel, sel) {
  const base = pm.partitionM(conn, rel);
  if (!base.ok) return undefined;
  const lines = [...base.expression];
  const body = lines.slice(1, lines.lastIndexOf('in'));
  body[body.length - 1] = body[body.length - 1].replace(/,?$/, ',');
  const q = (s) => `"${String(s).replace(/"/g, '""')}"`;
  const steps = [`Selected = Table.SelectColumns(Data, {${sel.map(([p]) => q(p)).join(', ')}})`];
  const ren = sel.filter(([p, n]) => p !== n);
  if (ren.length) steps.push(`Renamed = Table.RenameColumns(Selected, {${ren.map(([p, n]) => `{${q(p)}, ${q(n)}}`).join(', ')}})`);
  return ['let', ...body, ...steps.map((s, k) => `    ${s}${k < steps.length - 1 ? ',' : ''}`), 'in', `    ${ren.length ? 'Renamed' : 'Selected'}`];
}

// Omni query rows (keyed view.field[tf]) -> plan captions; month timestamps -> dates
export function normalizeOmniRows(rows, plan) {
  const by = new Map([...plan.dimensions, ...plan.measures].filter((f) => f.sourceField).map((f) => [f.sourceField, f]));
  return rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => {
    const f = by.get(k);
    let val = v;
    if (f?.derivation === 'month' && /^\d{4}-\d{2}$/.test(String(v))) val = `${v}-01`;
    return [f ? f.sourceCaption : k, val];
  })));
}

export async function convertOmni(inputs, opts = {}) {
  const proj = loadOmni(inputs);
  const conv = new OmniConverter(proj, opts);
  conv.pm = await import('../../../../lib/powerbi/mquery.mjs');
  conv.build();
  const name = opts.name || proj.dashboards[0]?.document?.name || [...proj.topics.values()][0]?.label || 'Omni Migration';
  return { ...conv.result(name), proj, conv };
}
