// Streamlit app (Python source) -> Power BI model + report, by static recognition of the
// common patterns; anything else is reported as a gap, never guessed.
//
//   SQL loaders      conn.query("""…"""), session.sql("…"), pd.read_sql("…", …), SQL read from a .sql file
//   dataframes       df = load_x(...); filtered = df[df["c"].isin(sel)]; df.assign(m=df["d"].dt.to_period("M")…)
//   aggregations     df.groupby("a", as_index=False).agg(n=("c", "sum")); df.groupby("a")["c"].sum().reset_index()
//   charts           st.bar_chart / line_chart / area_chart / scatter_chart (data, x=, y=, color=); px.bar / line / area / pie / scatter
//   metrics          st.metric("Label", var) with var = df["c"].sum() | .nunique() | .mean() | len(df) | helper()["key"]
//   widgets          st.multiselect / selectbox / date_input / slider over df["c"] values -> slicers
//   layout           st.navigation([st.Page("p.py", title=…)]), pages/ folder, st.tabs -> report pages

import fs from 'node:fs';
import path from 'node:path';
import { PbiKit, daxCol, daxTable, hid } from '../../../../lib/powerbi/kit.mjs';
import { selectOutputColumns, warehouseName, inferType, addQueryTable } from '../../../../lib/powerbi/sqlreport.mjs';
import { parseCsv } from '../../../../lib/powerbi/parity.mjs';

const AGG = { sum: 'sum', mean: 'avg', average: 'avg', avg: 'avg', min: 'min', max: 'max', median: 'median', count: 'count', nunique: 'countd', size: 'rows' };
const LABEL = { sum: 'Sum of', avg: 'Average of', min: 'Min of', max: 'Max of', median: 'Median of', count: 'Count of', countd: 'Distinct count of' };
const CHART = { bar_chart: 'column', line_chart: 'line', area_chart: 'area', scatter_chart: 'scatter', bar: 'column', line: 'line', area: 'area', pie: 'pie', scatter: 'scatter', histogram: 'column', funnel: 'funnel', treemap: 'treemap' };

// ------------------------------------------------------------------ source reading
function statements(src) {
  // logical lines: join continuation lines while brackets / triple quotes are open
  const out = []; let cur = ''; let depth = 0; let tq = null; let lineNo = 0; let start = 0;
  for (const raw of String(src).replace(/\r\n?/g, '\n').split('\n')) {
    lineNo++;
    if (!cur) start = lineNo;
    let line = raw;
    if (!tq) { const h = hashAt(line); if (h >= 0) line = line.slice(0, h); }
    cur += (cur ? '\n' : '') + line;
    for (let i = 0; i < raw.length; i++) {
      const c = raw[i];
      if (tq) { if (raw.startsWith(tq, i)) { tq = null; i += 2; } continue; }
      if (raw.startsWith('"""', i) || raw.startsWith("'''", i)) { tq = raw.slice(i, i + 3); i += 2; continue; }
      if (c === '"' || c === "'") { const j = raw.indexOf(c, i + 1); i = j < 0 ? raw.length : j; continue; }
      if (c === '#') break;
      if ('([{'.includes(c)) depth++; else if (')]}'.includes(c)) depth--;
    }
    if (!tq && depth <= 0 && !/\\$/.test(raw)) { if (cur.trim()) out.push({ text: cur, line: start, indent: cur.match(/^ */)[0].length }); cur = ''; depth = 0; }
  }
  if (cur.trim()) out.push({ text: cur, line: start, indent: 0 });
  return out;
}
function hashAt(line) { let q = null; for (let i = 0; i < line.length; i++) { const c = line[i]; if (q) { if (c === q) q = null; continue; } if (c === '"' || c === "'") q = c; else if (c === '#') return i; } return -1; }
const strLit = (s) => { const m = /^\s*[rfbu]*("""|'''|"|')([\s\S]*?)\1\s*$/i.exec(s); return m ? m[2] : null; };
// top-level comma split of an argument string
function args(s) {
  const out = []; let cur = ''; let d = 0; let q = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) { cur += c; if (s.startsWith(q, i) && q.length === 3) { cur += s.slice(i + 1, i + 3); i += 2; q = null; } else if (q.length === 1 && c === q) q = null; continue; }
    if (s.startsWith('"""', i) || s.startsWith("'''", i)) { q = s.slice(i, i + 3); cur += s.slice(i, i + 3); i += 2; continue; }
    if (c === '"' || c === "'") { q = c; cur += c; continue; }
    if ('([{'.includes(c)) d++; else if (')]}'.includes(c)) d--;
    if (c === ',' && d === 0) { out.push(cur.trim()); cur = ''; continue; }
    cur += c;
  }
  if (cur.trim()) out.push(cur.trim());
  const pos = []; const kw = {};
  for (const a of out) { const m = /^([A-Za-z_]\w*)\s*=(?!=)\s*([\s\S]*)$/.exec(a); if (m) kw[m[1]] = m[2]; else pos.push(a); }
  return { pos, kw };
}
// "name(args)" call text after a prefix match -> inner args text
function callArgs(text, at) {
  let d = 0; let q = null;
  for (let i = at; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === q) q = null; continue; }
    if (c === '"' || c === "'") { q = c; continue; }
    if (c === '(') d++;
    if (c === ')') { d--; if (d === 0) return text.slice(at + 1, i); }
  }
  return null;
}
const strList = (s) => { if (!s) return []; const one = strLit(s); if (one !== null) return [one]; const m = /^\s*\[([\s\S]*)\]\s*$/.exec(s); return m ? args(m[1]).pos.map(strLit).filter((x) => x !== null) : []; };

export function loadApp(dir) {
  const files = new Map();
  const walk = (p) => { for (const f of fs.readdirSync(p)) { const q = path.join(p, f); if (f.startsWith('.') || f === '__pycache__' || f === 'node_modules') continue; if (fs.statSync(q).isDirectory()) walk(q); else if (/\.(py|sql|csv)$/.test(f)) files.set(path.relative(dir, q).replace(/\\/g, '/'), fs.readFileSync(q, 'utf8')); } };
  walk(dir);
  return { dir, files };
}

// ------------------------------------------------------------------ converter
export class StreamlitConverter {
  constructor(app, { sources = {}, dialect, entry } = {}) {
    this.app = app;
    this.kit = new PbiKit('streamlit-to-powerbi');
    this.sources = sources;
    this.dialectOpt = dialect;
    this.entry = entry || ['streamlit_app.py', 'app.py', 'main.py', 'Home.py'].find((f) => app.files.has(f)) || [...app.files.keys()].find((f) => f.endsWith('.py'));
    this.loaders = new Map();  // function name -> { sql, lower }
    this.helpers = new Map();  // function name -> { param, assigns: Map(key -> expr) }
    this.tables = new Map();   // sql -> table record
    this.slicers = [];         // global widgets -> { label, binding }
    this.checks = new Map();
  }
  warn(m) { this.kit.warn(m); }

  connFor(name) {
    const pick = this.sources[name] || this.sources['*'];
    if (!pick) { this.kit.gapOnce(`conn:${name}`, 'connection', `connection '${name}': pass --sources with { "${name}": { "class": "snowflake", "server": "...", "warehouse": "...", "dbname": "..." } }`); return null; }
    const conn = { class: name === 'snowflake' ? 'snowflake' : pick.class, ...pick };
    if (!conn.server) { this.kit.gapOnce(`srv:${name}`, 'connection', `connection '${name}': no server in --sources`); conn.server = '<server>'; }
    if (!conn.dbname && ['snowflake', 'postgres', 'redshift', 'sqlserver', 'mysql'].includes(conn.class)) { this.kit.gapOnce(`db:${name}`, 'connection', `connection '${name}': add "dbname" to --sources`); conn.dbname = '<DATABASE>'; }
    return conn;
  }

  // pass 1: functions that return SQL results / dicts of aggregates
  scanFunctions() {
    for (const [file, src] of this.app.files) {
      if (!file.endsWith('.py')) continue;
      const st = statements(src);
      for (let k = 0; k < st.length; k++) {
        const m = /^\s*def\s+(\w+)\s*\(([^)]*)\)/.exec(st[k].text);
        if (!m) continue;
        (this.defs ||= new Set()).add(m[1]);
        const body = []; for (let j = k + 1; j < st.length && st[j].indent > st[k].indent; j++) body.push(st[j]);
        const text = body.map((b) => b.text).join('\n');
        const sql = this.sqlIn(text, file);
        if (sql) { this.loaders.set(m[1], { sql: sql.sql, conn: sql.conn, lower: /\.columns\s*=\s*\[\s*c\.lower\(\)/.test(text), upper: /\.columns\s*=\s*\[\s*c\.upper\(\)/.test(text) }); continue; }
        const params = m[2].split(',').map((p) => p.trim().split(/[:=]/)[0].trim()).filter(Boolean);
        const assigns = new Map();
        for (const b of body) { const a = /^\s*(\w+)\s*=\s*([\s\S]+)$/.exec(b.text); if (a) assigns.set(a[1], a[2].trim()); }
        const ret = body.find((b) => /^\s*return\s+\{/.test(b.text));
        if (ret) {
          const dict = new Map();
          for (const mm of ret.text.matchAll(/["'](\w+)["']\s*:\s*([^,}\n]+)/g)) dict.set(mm[1], mm[2].trim());
          this.helpers.set(m[1], { param: params[0], assigns, dict });
        } else {
          const r1 = body.find((b) => /^\s*return\s+/.test(b.text));
          if (r1) this.helpers.set(m[1], { param: params[0], assigns, ret: r1.text.replace(/^\s*return\s+/, '').trim() });
        }
      }
    }
  }

  // SQL literal / variable / .sql file inside text
  sqlIn(text, file) {
    const m = /(\w+)\.(query|sql)\s*\(|pd\.read_sql(?:_query)?\s*\(|read_sql\s*\(/.exec(text);
    if (!m) return null;
    const inner = callArgs(text, text.indexOf('(', m.index));
    if (inner === null) return null;
    const a0 = args(inner).pos[0] ?? args(inner).kw.sql;
    let sql = a0 && strLit(a0);
    if (sql === null || sql === undefined) {
      // sql variable read from a file
      const f = /open\s*\(\s*[^)]*?["']([^"']+\.sql)["']/.exec(text) || /["']([\w./-]+\.sql)["']/.exec(text);
      if (f) { const key = [...this.app.files.keys()].find((k) => k.endsWith(f[1].replace(/^\.\.?\//, '')) || k.endsWith(path.basename(f[1]))); if (key) sql = this.app.files.get(key); }
      const v = a0 && new RegExp(`\\b${a0}\\s*=\\s*([rfbu]*(?:"""|'''|"|')[\\s\\S]*?(?:"""|'''|"|'))`).exec(text);
      if (!sql && v) sql = strLit(v[1]);
    }
    if (!sql) return null;
    if (/\{[^}]*\}/.test(sql) && /^\s*f/i.test(a0 || '')) return { sql, conn: 'snowflake', fstring: true };
    return { sql: sql.trim().replace(/;\s*$/, ''), conn: 'snowflake' };
  }

  table(loader, label) {
    const key = loader.sql;
    if (this.tables.has(key)) return this.tables.get(key);
    const conn = this.connFor(this.connName || 'snowflake');
    const dialect = this.dialectOpt || conn?.class || 'snowflake';
    const res = this.app.files.get(`${label}.csv`);
    const sel = selectOutputColumns(loader.sql);
    if (!sel) { this.kit.gap('model', `query for ${label}: output columns unknown (SELECT *) — rewrite with explicit columns or add the result as ${label}.csv`, { formula: loader.sql.slice(0, 300) }); this.tables.set(key, null); return null; }
    const rows = res ? parseCsv(res) : [];
    const cols = sel.map((c) => { const src = warehouseName(c, dialect); const name = loader.lower ? src.toLowerCase() : loader.upper ? src.toUpperCase() : c.quoted ? c.name : src; return { name: src, label: name, dataType: inferType(name, rows.slice(0, 200).map((r) => r[name] ?? r[src])) }; });
    const t = addQueryTable(this.kit, { name: label, conn, sql: loader.sql, columns: cols });
    const rec = { ...t, label, cols: new Map(cols.map((c) => [c.label, t.cols.get(c.name)])), types: new Map(cols.map((c) => [c.label, c.dataType])), sql: loader.sql, derived: new Map() };
    this.tables.set(key, rec);
    return rec;
  }

  build() {
    this.scanFunctions();
    const entry = this.app.files.get(this.entry) || '';
    const cn = /st\.connection\(\s*["']([^"']+)["']/.exec([...this.app.files.values()].join('\n'));
    this.connName = cn ? cn[1] : 'snowflake';
    // pages
    const pages = [];
    const nav = /st\.navigation\s*\(/.exec(entry);
    if (nav) for (const m of entry.matchAll(/st\.Page\(/g)) {
      const a = args(callArgs(entry, m.index + 'st.Page'.length) || '');
      const file = strLit(a.pos[0] || a.kw.page || '');
      if (file) pages.push({ file, title: strLit(a.kw.title || '') || path.basename(file, '.py') });
    }
    for (const f of this.app.files.keys()) if (/^pages\/.+\.py$/.test(f) && !pages.some((p) => p.file === f)) pages.push({ file: f, title: path.basename(f, '.py').replace(/^\d+_/, '').replace(/_/g, ' ') });
    // the entry runs first: its dataframes and sidebar widgets are global
    const env = { vars: new Map(), groups: new Map(), scalars: new Map(), widgets: new Map() };
    const mainPage = this.kit.page(this.title(entry) || 'App', { id: hid('page', this.entry) });
    this.run(entry, this.entry, env, mainPage);
    for (const p of pages) {
      const src = this.app.files.get(p.file.replace(/^\.\//, ''));
      if (!src) { this.kit.gap('report', `page ${p.file} not found`); continue; }
      const page = this.kit.page(p.title, { id: hid('page', p.file) });
      this.run(src, p.file, { ...env, vars: new Map(env.vars), groups: new Map(env.groups), scalars: new Map(env.scalars), widgets: new Map(env.widgets) }, page);
    }
    // global slicers on every page that shows that table
    for (const page of this.kit.pages) {
      const tablesHere = new Set(page.visuals.map((v) => Object.values(v.query || {}).flat().map((b) => b.table)).flat());
      let k = 0;
      for (const s of this.slicers) if (tablesHere.has(s.binding.table) && !page.visuals.some((v) => v.visualType === 'slicer' && v.title === s.label)) this.kit.visual(page, { kind: 'slicer', title: s.label, category: [s.binding], dropdown: s.binding.type !== 'dateTime', position: { x: 4 + (k++) * 252, y: 4, width: 244, height: 62 } });
    }
    this.kit.pages = this.kit.pages.filter((p) => p.visuals.length);
    if (this.slicers.length) this.warn('sidebar widgets -> slicers on each page that shows their table (sync the slicers across pages in Power BI: View -> Sync slicers)');
    return this;
  }

  title(src) { const m = /st\.(?:title|set_page_config\([^)]*page_title)\s*\(?\s*=?\s*["']([^"']+)["']/.exec(src); return m && m[1]; }

  // dataframe expression -> { t: table record, filters: [...] } | null
  frame(expr, env) {
    const e = String(expr).trim();
    let m;
    if ((m = /^(\w+)\s*\(([\s\S]*)\)$/.exec(e)) && this.loaders.has(m[1])) { const t = this.table(this.loaders.get(m[1]), m[1].replace(/^(load|get|fetch|read)_/, '')); return t ? { t, filters: [] } : null; }
    if ((m = /^(\w+)\s*\(([\s\S]*)\)$/.exec(e)) && this.defs?.has(m[1]) && !this.helpers.get(m[1])?.dict) {
      const inner = this.frame(args(m[2]).pos[0] || '', env);
      if (inner) { this.warnFilter(m[1]); return inner; }
    }
    if ((m = /^st\.session_state\[\s*["'](\w+)["']\s*\]/.exec(e)) && env.vars.has(`ss:${m[1]}`)) return env.vars.get(`ss:${m[1]}`);
    const head = /^(\w+)/.exec(e);
    if (head && env.vars.has(head[1])) {
      const base = env.vars.get(head[1]);
      const out = { t: base.t, filters: [...base.filters] };
      // df[df["c"].isin(sel)]
      for (const f of e.matchAll(/\[\s*\w+\s*\[\s*["']([^"']+)["']\s*\]\s*\.isin\(\s*(\w+)\s*\)\s*\]/g)) { out.filters.push({ col: f[1], widget: f[2] }); this.bindWidget(env, f[2], base.t, f[1], 'in'); }
      let masks = e.replace(/\[\s*\w+\s*\[\s*["'][^"']+["']\s*\]\s*\.isin\(\s*\w+\s*\)\s*\]/g, '');
      // df["c"] == widget / >= widget / <= widget, df["d"] >= pd.Timestamp(rng[0]) & df["d"] <= pd.Timestamp(rng[1]): the widget slices that column
      let wm;
      const cmpRe = /\w+\s*\[\s*["']([^"']+)["']\s*\]\s*(==|>=|<=|>|<)\s*(?:pd\.Timestamp\(\s*|pd\.to_datetime\(\s*)?(\w+)(?:\s*\[\s*[01]\s*\])?\s*\)?/g;
      while ((wm = cmpRe.exec(masks))) {
        if (this.bindWidget(env, wm[3], base.t, wm[1], wm[2] === '==' ? 'in' : 'between')) { out.filters.push({ col: wm[1], widget: wm[3], op: wm[2] }); masks = masks.replace(wm[0], ''); cmpRe.lastIndex = 0; }
      }
      if ((wm = /\w+\s*\[\s*["']([^"']+)["']\s*\]\s*\.str\.contains\(\s*(\w+)/.exec(masks)) && env.widgets.has(`w:${wm[2]}`)) {
        const w = env.widgets.get(`w:${wm[2]}`); env.widgets.delete(`w:${wm[2]}`);
        this.warn(`text search '${w.label}' on ${wm[1]} has no Power BI slicer — use the table's search / a text filter visual`);
        masks = masks.replace(wm[0], '');
      }
      if (/\[\s*\(?\s*\w+\s*\[\s*["'][^"']+["']\s*\]\s*(?:[<>=!]=?|\.str\.|\.between|\.notna|\.isna|&|\|)/.test(masks) || /\.query\(/.test(masks) || /\[\s*\w+\s*\[\s*["'][^"']+["']\s*\]\s*\]\s*$/.test(masks)) out.lossy = e.replace(/\s+/g, ' ').slice(0, 160);
      if (/\.merge\(/.test(e)) this.warn(`${e.slice(0, 60)}: .merge() with another dataframe is not applied — only the left side's columns are available (land the join in the query)`);
      if (/\.(sort_values|head|tail|reset_index|dropna|drop_duplicates)\(/.test(e) && !out.lossy) { /* ordering / limits do not change the aggregates */ }
      // .assign(name=df["c"].dt.to_period("M").dt.to_timestamp()) / dt.year / dt.month
      for (const f of e.matchAll(/(\w+)\s*=\s*\w+\s*\[\s*["']([^"']+)["']\s*\]\.dt\.(to_period\(\s*["'](\w+)["']\s*\)|year|month|quarter|date)/g)) this.derive(out.t, f[1], f[2], f[4] || f[3]);
      return out;
    }
    return null;
  }

  warnFilter(fn) { this.warn(`dataframe passed through ${fn}(): its row filtering is not converted — the visuals use the full table and the sidebar slicers`); }

  derive(t, name, col, unit) {
    if (t.cols.has(name)) return;
    const src = t.cols.get(col);
    if (!src) return;
    const c = daxCol(t.table, src);
    const U = { M: ['dateTime', `DATE(YEAR(${c}), MONTH(${c}), 1)`], Q: ['dateTime', `DATE(YEAR(${c}), (QUARTER(${c}) - 1) * 3 + 1, 1)`], Y: ['dateTime', `DATE(YEAR(${c}), 1, 1)`], D: ['dateTime', `DATE(YEAR(${c}), MONTH(${c}), DAY(${c}))`], W: ['dateTime', `DATE(YEAR(${c}), MONTH(${c}), DAY(${c})) - WEEKDAY(${c}, 3)`], year: ['int64', `YEAR(${c})`], month: ['int64', `MONTH(${c})`], quarter: ['int64', `QUARTER(${c})`], date: ['dateTime', `DATE(YEAR(${c}), MONTH(${c}), DAY(${c}))`] };
    const u = U[unit];
    if (!u) { this.kit.gap('calc', `${t.label}.${name}: date part ${unit} not converted`); return; }
    if (unit === 'W') this.warn(`${name}: pandas weekly periods end on Sunday (start Monday) — Monday-start week column`);
    t.cols.set(name, this.kit.addCalcColumn(t.table, { name, dax: `IF(ISBLANK(${c}), BLANK(), ${u[1]})`, dataType: u[0] }));
    t.types.set(name, u[0]);
  }

  measure(t, col, agg) {
    if (agg === 'rows') return this.rowsMeasure(t);
    const c = t.cols.get(col);
    if (!c) return null;
    const base = `${LABEL[agg]} ${col}`;
    return this.kit.aggMeasure(t.table, c, agg, { name: this.kit.measureNames.has(base.toLowerCase()) ? `${base} (${t.label})` : base });
  }
  rowsMeasure(t) { t.rows ||= this.kit.addMeasure(t.table, { name: `Row count (${t.label})`, dax: `COUNTROWS(${daxTable(t.table)})` }); return t.rows; }

  // scalar expression -> { measure, src } | null
  scalar(expr, env) {
    const e = String(expr).trim();
    let m;
    if ((m = /^len\(\s*(\w+)\s*\)$/.exec(e)) && env.vars.has(m[1])) { const f = env.vars.get(m[1]); return { f, measure: this.rowsMeasure(f.t), src: { col: '*', agg: 'rows' } }; }
    if ((m = /^(\w+)\s*\[\s*["']([^"']+)["']\s*\]\s*\.\s*(sum|mean|nunique|count|min|max|median)\s*\(\s*\)$/.exec(e)) && env.vars.has(m[1])) {
      const f = env.vars.get(m[1]); const agg = AGG[m[3]];
      const meas = this.measure(f.t, m[2], agg);
      return meas ? { f, measure: meas, src: { col: m[2], agg } } : null;
    }
    if ((m = /^(\w+)\s*\[\s*["'](\w+)["']\s*\]$/.exec(e)) && env.scalars.has(`${m[1]}.${m[2]}`)) return env.scalars.get(`${m[1]}.${m[2]}`);
    if (env.scalars.has(e)) return env.scalars.get(e);
    // a / b (each a scalar), optionally guarded with max(b, 1): DIVIDE of the two measures
    if ((m = /^(.+?)\s*\/\s*(.+)$/.exec(e)) && !/^\w+\[["'][^"']+["']\]\.\w+\(\s*\)$/.test(e)) {
      const unwrap = (x) => (/^\(.*\)$/.test(x) ? x.slice(1, -1).trim() : x);
      const num = this.scalar(unwrap(m[1]), env);
      const denExpr = unwrap(m[2].replace(/^max\(\s*(.+?)\s*,\s*[\d.]+\s*\)$/, '$1'));
      const den = this.scalar(denExpr, env);
      if (num && den && !num.gap && !den.gap) {
        const name = this.kit.addMeasure(num.f.t.table, { name: `${num.measure} / ${den.measure}`, dax: `DIVIDE([${num.measure}], [${den.measure}])`, source: e });
        return { f: num.f, measure: name, src: { col: e, agg: 'ratio' } };
      }
    }
    return null;
  }

  // run one module's statements against the environment, emitting visuals on `page`
  run(src, file, env, page) {
    const st = statements(src);
    let tab = null;
    for (const s of st) {
      const t = s.text.trim();
      let m;
      if ((m = /^(?:\w+\s*=\s*)?px\.(\w+)\s*\(/.exec(t))) { this.plotly(m[1], t, env, page); continue; }
      // df["name"] = df["col"].dt.to_period("M")... / df["a"] >= 500 / df["a"] / df["b"]: calculated columns
      if ((m = /^(\w+)\s*\[\s*["']([^"']+)["']\s*\]\s*=\s*([\s\S]+)$/.exec(t)) && env.vars.has(m[1])) { this.derivedColumn(env.vars.get(m[1]).t, m[2], m[3].trim(), file, s.line); continue; }
      if ((m = /^(\w+)\s*=\s*([\s\S]+)$/.exec(t)) && !/^st\./.test(m[2])) {
        const [, name, rhs] = m;
        // a query run inline: df = conn.query("..."), session.sql("..."), pd.read_sql(...)
        if (/^(?:\w+\.(?:query|sql)|pd\.read_sql(?:_query)?|read_sql)\s*\(/.test(rhs)) {
          const q = this.sqlIn(rhs, file);
          if (q && !q.fstring) { const tb = this.table(q, name); if (tb) env.vars.set(name, { t: tb, filters: [] }); continue; }
          this.kit.gap('model', `${file}:${s.line}: query for ${name} is built dynamically — land it as a view or add ${name}.csv`); continue;
        }
        // helper returning a dict of aggregates
        const call = /^(\w+)\s*\(\s*(\w+)/.exec(rhs);
        if (call && this.helpers.get(call[1])?.dict && env.vars.has(call[2])) {
          const h = this.helpers.get(call[1]);
          const local = { ...env, vars: new Map(env.vars) }; local.vars.set(h.param, env.vars.get(call[2]));
          for (const [k, v] of h.dict) { const ex = h.assigns.get(v) || v; const sc = this.scalar(ex, local); if (sc) env.scalars.set(`${name}.${k}`, { ...sc, f: env.vars.get(call[2]) }); else env.scalars.set(`${name}.${k}`, { gap: `${call[1]}()['${k}'] = ${ex}` }); }
          continue;
        }
        if (call && this.helpers.get(call[1])?.ret && env.vars.has(call[2])) {
          const h = this.helpers.get(call[1]);
          const local = { ...env, vars: new Map(env.vars) }; local.vars.set(h.param, env.vars.get(call[2]));
          const sc = this.scalar(h.assigns.get(h.ret) || h.ret, local);
          env.scalars.set(name, sc || { gap: `${call[1]}() = ${h.ret}` });
          continue;
        }
        // options lists for widgets: sorted(df["c"].dropna().unique()...)
        const opt = /(\w+)\s*\[\s*["']([^"']+)["']\s*\]\s*\.(?:dropna\(\)\.)?unique\(/.exec(rhs);
        if (opt && env.vars.has(opt[1])) { env.widgets.set(`opts:${name}`, { f: env.vars.get(opt[1]), col: opt[2] }); continue; }
        const g = this.groupby(rhs, env) || this.pivot(rhs, env);
        if (g) { env.groups.set(name, g); continue; }
        const sc = this.scalar(rhs, env);
        if (sc) { env.scalars.set(name, sc); continue; }
        const f = /\.(sum|mean|nunique|count|min|max|median)\(\s*\)\s*$/.test(rhs) ? null : this.frame(rhs, env);
        if (f) {
          if (f.lossy) this.kit.gap('calc', `${file}:${s.line} row filter ${name} = ${f.lossy} not converted — visuals over ${name} show unfiltered rows; add the condition as a visual / page filter`, { page: page.name, formula: f.lossy });
          env.vars.set(name, f);
        }
        continue;
      }
      if ((m = /^st\.session_state\[\s*["'](\w+)["']\s*\]\s*=\s*(\w+)\s*$/.exec(t)) && env.vars.has(m[2])) { env.vars.set(`ss:${m[1]}`, env.vars.get(m[2])); continue; }
      if ((m = /^(\w+)\s*=\s*(?:st\.sidebar\.|st\.|\w+\.)(checkbox|toggle|text_input|number_input)\s*\(/.exec(t))) { this.widget(m[1], m[2], t, env); continue; }
      // widgets (assignment form)
      if ((m = /^(\w+)\s*=\s*(?:st\.sidebar\.|st\.|\w+\.)(multiselect|selectbox|radio|date_input|slider|select_slider)\s*\(/.exec(t))) { this.widget(m[1], m[2], t, env); continue; }
      // functions rendering sidebar widgets
      if ((m = /^(\w+)\s*\(\s*(\w+)\s*\)\s*$/.exec(t)) && /sidebar/.test(m[1]) && env.vars.has(m[2])) { this.sidebarFn(m[1], env.vars.get(m[2])); continue; }
      if ((m = /^(?:with\s+)?(\w+)\s*(?:,\s*\w+\s*)*=\s*st\.tabs\(\s*\[([^\]]*)\]/.exec(t))) { this.warn(`${page.name}: tabs ${strList(`[${m[2]}]`).join(', ')} -> one page (visuals in tab order)`); continue; }
      if ((m = /(?:^|\.)(metric)\s*\(/.exec(t)) && /^(st|\w+)\.metric\(/.test(t)) { this.metric(t, env, page); continue; }
      if ((m = /^(?:st|\w+)\.(bar_chart|line_chart|area_chart|scatter_chart)\s*\(/.exec(t))) { this.chart(m[1], t, env, page); continue; }
      if ((m = /^(?:fig\w*\s*=\s*)?px\.(\w+)\s*\(/.exec(t))) { this.plotly(m[1], t, env, page); continue; }
      if ((m = /^(?:st|\w+)\.plotly_chart\(\s*px\.(\w+)\s*\(/.exec(t))) { const at = t.indexOf('px.'); this.plotly(m[1], t.slice(at), env, page); continue; }
      if ((m = /^(?:st|\w+)\.(dataframe|table|data_editor)\s*\(/.exec(t))) { this.tableVis(t, env, page); continue; }
      if (/^(?:st|\w+)\.(altair_chart|pyplot|vega_lite_chart|map|pydeck_chart|bokeh_chart|graphviz_chart)\s*\(/.test(t)) { this.kit.gap('visual', `${/\.(\w+)\(/.exec(t)[1]} in ${file}:${s.line} not converted (rebuild the visual in Power BI)`, { page: page.name }); continue; }
      if ((m = /^(?:st|\w+)\.(?:subheader|header)\(\s*["']([^"']+)["']/.exec(t))) { this.lastTitle = m[1]; continue; }
      if (/^(?:st|\w+)\.(markdown|write|caption|header|subheader|info)\s*\(/.test(t)) {
        const a = callArgs(t, t.indexOf('('));
        const txt = a && strLit(args(a).pos[0] || '');
        if (txt && !/\{/.test(txt) && /^(?:st|\w+)\.(markdown|header|subheader)/.test(t)) this.kit.visual(page, { kind: 'text', title: '', text: txt.replace(/[#*_`]/g, '').trim() });
      }
    }
    this.flushWidgets(env);
  }

  // df["name"] = <expression over df columns> -> calculated column
  derivedColumn(t, name, rhs, file, line) {
    let m;
    if ((m = /^\w+\s*\[\s*["']([^"']+)["']\s*\]\.dt\.(to_period\(\s*["'](\w+)["']\s*\)|year|month|quarter|date)/.exec(rhs))) { this.derive(t, name, m[1], m[3] || m[2]); return; }
    const col = (x) => { const c = /^\w+\s*\[\s*["']([^"']+)["']\s*\]$/.exec(x.trim()); return c && t.cols.has(c[1]) ? daxCol(t.table, t.cols.get(c[1])) : null; };
    const lit = (x) => { const v = x.trim(); if (/^-?\d+(\.\d+)?$/.test(v)) return v; const str = strLit(v); return str !== null ? `"${str.replace(/"/g, '""')}"` : null; };
    if ((m = /^(.+?)\s*(==|!=|>=|<=|>|<|\+|-|\*|\/)\s*(.+)$/.exec(rhs)) && !/[()]/.test(rhs)) {
      const a = col(m[1]) || lit(m[1]); const b = col(m[3]) || lit(m[3]);
      if (a && b) {
        const op = { '==': '=', '!=': '<>' }[m[2]] || m[2];
        const bool = /^(=|<>|>=|<=|>|<)$/.test(op);
        const dax = op === '/' ? `DIVIDE(${a}, ${b})` : bool ? `IF(ISBLANK(${a}) || ISBLANK(${b}), BLANK(), ${a} ${op} ${b})` : `${a} ${op} ${b}`;
        t.cols.set(name, this.kit.addCalcColumn(t.table, { name, dax, dataType: bool ? 'boolean' : 'double' }));
        t.types.set(name, bool ? 'boolean' : 'double');
        return;
      }
    }
    this.kit.gap('calc', `${file}:${line} column ${name} = ${rhs.slice(0, 80)} not converted (rebuild it as a calculated column)`, { formula: rhs });
  }

  groupby(rhs, env) {
    let r = rhs.replace(/\s+/g, ' ').trim();
    while (/^\(.*\)$/.test(r) && callArgs(r, 0) === r.slice(1, -1)) r = r.slice(1, -1).trim();
    const at = r.indexOf('.groupby(');
    if (at < 0) return null;
    const prefix = r.slice(0, at);
    const f = this.frame(prefix, env);
    if (!f) return null;
    const gargs = callArgs(r, at + '.groupby'.length);
    const ga = args(gargs || '');
    let dims = strList(ga.pos[0] || ga.kw.by);
    // groupby(df["d"].dt.to_period("W").dt.start_time) / .dt.year: a derived date column
    const dk = /^\w+\s*\[\s*["']([^"']+)["']\s*\]\.dt\.(to_period\(\s*["'](\w+)["']\s*\)|year|month|quarter|date)/.exec(ga.pos[0] || ga.kw.by || '');
    let alias = null;
    if (!dims.length && dk) { const unit = dk[3] || dk[2]; const name = `${dk[1]} (${unit})`; this.derive(f.t, name, dk[1], unit); dims = [name]; alias = { [dk[1]]: name }; }   // pandas names the key after the source column
    const rest = r.slice(at + '.groupby'.length + gargs.length + 2).trim();
    const meas = [];
    let mm;
    if (rest.startsWith('.agg(')) {
      for (const [k, v] of Object.entries(args(callArgs(rest, 4) || '').kw)) {
        const tup = /^\(\s*["']([^"']+)["']\s*,\s*["'](\w+)["']\s*\)$/.exec(v);
        if (tup && AGG[tup[2]]) meas.push({ as: k, col: tup[1], agg: AGG[tup[2]] });
        else this.kit.gap('calc', `aggregation ${k}=${v} not converted`);
      }
    } else if ((mm = /^\[\s*["']([^"']+)["']\s*\]\s*\.\s*(\w+)\(\s*\)/.exec(rest)) && AGG[mm[2]]) meas.push({ as: mm[1], col: mm[1], agg: AGG[mm[2]] });
    else if (/^\.size\(\)/.test(rest)) meas.push({ as: 'size', col: '*', agg: 'rows' });
    else return null;
    const g = { f, dims, meas, alias };
    const nl = /\.nlargest\(\s*(\d+)\s*,\s*["']([^"']+)["']\s*\)/.exec(rest) || /\.nsmallest\(\s*(\d+)\s*,\s*["']([^"']+)["']\s*\)/.exec(rest);
    if (nl) g.top = { n: Number(nl[1]), by: nl[2], direction: /nsmallest/.test(rest) ? 'Ascending' : 'Descending' };
    return g;
  }

  // df.pivot_table(index=, columns=, values=, aggfunc=) -> a group with rows / columns
  pivot(rhs, env) {
    const r = rhs.replace(/\s+/g, ' ').trim();
    const at = r.indexOf('.pivot_table(');
    if (at < 0) return null;
    const f = this.frame(r.slice(0, at), env);
    if (!f) return null;
    const a = args(callArgs(r, at + '.pivot_table'.length) || '');
    const rows = strList(a.kw.index || a.pos[0]); const cols = strList(a.kw.columns || a.pos[2]); const vals = strList(a.kw.values || a.pos[1]);
    const agg = AGG[strLit(a.kw.aggfunc || '') || 'mean'] || 'avg';
    if (!rows.length || !vals.length) return null;
    return { f, dims: [...rows, ...cols], meas: vals.map((v) => ({ as: v, col: v, agg })), pivotCols: cols };
  }

  widget(name, kind, text, env) {
    const a = args(callArgs(text, text.indexOf('(')) || '');
    const label = strLit(a.pos[0] || '') || name;
    const optsVar = a.kw.options || a.pos[1];
    let o = optsVar && env.widgets.get(`opts:${String(optsVar).trim()}`);
    // options written inline: sorted(df["c"].dropna().unique()), ["All"] + sorted(...)
    if (!o && optsVar) { const im = /(\w+)\s*\[\s*["']([^"']+)["']\s*\]\s*\.(?:dropna\(\)\.)?unique\(/.exec(String(optsVar)); if (im && env.vars.has(im[1])) o = { f: env.vars.get(im[1]), col: im[2] }; }
    let binding = null;
    if (o) { const c = o.f.t.cols.get(o.col); if (c) binding = { kind: 'column', table: o.f.t.table, column: c, label: o.col, type: o.f.t.types.get(o.col) }; }
    if (!binding && kind === 'date_input') {
      const f = [...env.vars.values()][0];
      const dateCol = f && [...f.t.types].find(([, ty]) => ty === 'dateTime');
      if (dateCol) binding = { kind: 'column', table: f.t.table, column: f.t.cols.get(dateCol[0]), label: dateCol[0], type: 'dateTime' };
    }
    if (binding && !this.slicers.some((s) => s.label === label)) this.slicers.push({ label, binding });
    env.widgets.set(`w:${name}`, { kind, label, name, bound: !!binding });   // a row filter reading the widget confirms / supplies the column (frame())
  }

  // a row filter comparing a column with a widget variable ties that widget to the column
  bindWidget(env, widgetVar, t, col, op) {
    const w = env.widgets.get(`w:${widgetVar}`);
    if (!w) return false;
    const c = t.cols.get(col);
    if (!c) return w.bound;
    const binding = { kind: 'column', table: t.table, column: c, label: col, type: t.types.get(col) };
    const have = this.slicers.find((x) => x.label === w.label);
    if (!have) this.slicers.push({ label: w.label, binding, between: op === 'between' || w.kind === 'date_input' || w.kind === 'slider' });
    else if (have.binding.column !== c && !w.bound) have.binding = binding;
    env.widgets.set(`w:${widgetVar}`, { ...w, bound: true });
    return true;
  }

  // unbound widgets at the end of a run are reported once
  flushWidgets(env) {
    for (const [k, w] of env.widgets) if (k.startsWith('w:')) { if (!w.bound) this.kit.gap('visual', `widget '${w.label}' (${w.kind}) not tied to a dataframe column — not converted`); env.widgets.delete(k); }
  }

  sidebarFn(fn, f) {
    const src = [...this.app.files.values()].join('\n');
    const env = { vars: new Map([['df', f]]), widgets: new Map(), groups: new Map(), scalars: new Map() };
    const st = statements(src);
    let inFn = false; let indent = 0;
    for (const s of st) {
      const d = /^\s*def\s+(\w+)\s*\((\w+)/.exec(s.text);
      if (d) { inFn = d[1] === fn; indent = s.indent; if (inFn) env.vars.set(d[2], f); continue; }
      if (!inFn || s.indent <= indent) continue;
      const t = s.text.trim(); let m;
      if ((m = /^(\w+)\s*=\s*([\s\S]+)$/.exec(t))) {
        const opt = /(\w+)\s*\[\s*["']([^"']+)["']\s*\]\s*\.(?:dropna\(\)\.)?unique\(/.exec(m[2]);
        if (opt && env.vars.has(opt[1])) env.widgets.set(`opts:${m[1]}`, { f, col: opt[2] });
      }
      if ((m = /^(\w+)\s*=\s*(?:st\.sidebar\.|st\.|\w+\.)(multiselect|selectbox|radio|date_input|slider|select_slider)\s*\(/.exec(t))) this.widget(m[1], m[2], t, env);
    }
  }

  metric(text, env, page) {
    const a = args(callArgs(text, text.indexOf('(')) || '');
    const label = strLit(a.pos[0] || a.kw.label || '') || 'Metric';
    const v = (a.pos[1] || a.kw.value || '').trim();
    // f"${x:,.0f}" / x / kpis['k']
    const inner = /^[rfbu]*["'][^{]*\{([^}:!]+)/.exec(v);
    const expr = (inner ? inner[1] : v).trim();
    const sc = this.scalar(expr, env);
    if (!sc || sc.gap) { this.kit.gap('visual', `metric '${label}' = ${sc?.gap || expr} not converted (derived metric)`, { page: page.name, title: label }); return; }
    if (/[*/]\s*100|%\}/.test(v)) this.warn(`${label}: Streamlit shows a percentage — set the measure's format to a percent`);
    const vis = this.kit.visual(page, { kind: 'card', title: label, values: [{ kind: 'measure', table: sc.f.t.table, measure: sc.measure, label: sc.measure }] });
    if (vis) this.checks.set(vis.id, { table: sc.f.t.label, dims: [], measures: [{ ...sc.src, as: sc.measure }] });
  }

  dataOf(expr, env) {
    const e = String(expr || '').trim();
    if (env.groups.has(e)) return { group: env.groups.get(e) };
    const f = this.frame(e, env);
    return f ? { f } : null;
  }

  visualFrom(kind, data, x, ys, color, title, page, sizes = []) {
    let f; let dims; let meas;
    if (data.group && kind === 'scatter') {
      f = data.group.f;
      const alias = (n) => data.group.meas.find((m) => m.as === n);
      dims = [...new Set([...data.group.dims, ...(color ? [color] : [])])].filter((d) => !alias(d));
      meas = [x, ...ys, ...(sizes || [])].filter(Boolean).map(alias).filter(Boolean);
      if (meas.length < 2) meas = data.group.meas.slice(0, 2);
    } else if (data.group) {
      f = data.group.f;
      if (x && data.group.alias?.[x]) x = data.group.alias[x];
      dims = [...new Set([...(x ? [x] : data.group.dims.slice(0, 1)), ...(color ? [color] : [])])];
      meas = (ys.length ? ys : data.group.meas.map((m) => m.as)).map((y) => data.group.meas.find((m) => m.as === y)).filter(Boolean);
      for (const d of data.group.dims) if (!dims.includes(d)) dims.push(d);
    } else {
      f = data.f;
      dims = [x, color].filter(Boolean);
      meas = ys.map((y) => ({ as: `Sum of ${y}`, col: y, agg: 'sum' }));
      if (kind !== 'scatter') this.warn(`${title || 'chart'}: un-aggregated dataframe -> SUM of ${ys.join(', ')} per ${dims.join(' / ') || 'total'} (what Streamlit's chart draws)`);
    }
    const t = f.t;
    const dimB = dims.map((d) => (t.cols.has(d) ? { kind: 'column', table: t.table, column: t.cols.get(d), label: d, type: t.types.get(d) } : null));
    if (dimB.some((d) => !d)) { this.kit.gap('visual', `${title}: column ${dims[dimB.indexOf(null)]} not in the query`, { page: page.name, title }); return; }
    const mB = meas.map((m) => { const name = m.agg === 'rows' ? this.rowsMeasure(t) : this.measure(t, m.col, m.agg); return name && { kind: 'measure', table: t.table, measure: name, label: m.as, src: { col: m.col, agg: m.agg, as: m.as } }; });
    if (!mB.length || mB.some((m) => !m)) { this.kit.gap('visual', `${title}: value columns not converted`, { page: page.name, title }); return; }
    // pandas groupby drops NULL keys (dropna=True): keep that in Power BI
    const filters = data.group ? dimB.map((d) => ({ binding: d, notBlank: true })) : [];
    const spec = { kind, title, filters };
    if (data.group?.top) { const by = mB.find((m) => m.label === data.group.top.by) || mB[0]; if (by && dimB[0]) spec.topN = { binding: dimB[0], by, n: data.group.top.n, direction: data.group.top.direction }; }
    if (data.group?.pivotCols?.length && kind === 'table') { kind = 'matrix'; spec.kind = 'matrix'; spec.rows = dimB.slice(0, dims.length - data.group.pivotCols.length); spec.columns = dimB.slice(dims.length - data.group.pivotCols.length); spec.values = mB; }
    else if (kind === 'scatter') { spec.details = dimB; spec.x = mB.slice(0, 1); spec.y = mB.slice(1, 2); if (sizes?.length && mB[2]) spec.size = mB.slice(2, 3); }
    else if (kind === 'pie') { spec.category = dimB.slice(0, 1); spec.values = mB.slice(0, 1); }
    else { spec.category = dimB.slice(0, 1); spec.series = color ? dimB.slice(1, 2) : []; spec.values = mB; if (this.horizontalNext) { spec.kind = 'bar'; this.horizontalNext = false; } }
    if (this.stackedNext) { spec.stacked = true; this.stackedNext = false; }
    const v = this.kit.visual(page, spec);
    if (v) this.checks.set(v.id, { table: t.label, dims: dims.map((d) => ({ col: d, as: d })), measures: mB.map((m) => m.src), dropNullKeys: !!data.group });
  }

  chart(fn, text, env, page) {
    const a = args(callArgs(text, text.indexOf('(')) || '');
    const data = this.dataOf(a.pos[0] || a.kw.data, env);
    const title = this.lastTitle || '';
    if (!data) { this.kit.gap('visual', `st.${fn} over a dataframe that was not traced to a query`, { page: page.name }); return; }
    const x = strLit(a.kw.x || '') || undefined;
    const ys = strList(a.kw.y);
    const color = strLit(a.kw.color || '') || undefined;
    if (fn === 'bar_chart' && /horizontal\s*=\s*True/.test(text)) this.horizontalNext = true;
    // no heading before the chart: name it after what it shows, as a report reader would
    const auto = ys.length ? `${ys.join(', ')}${x ? ` by ${x}` : ''}` : data.group ? `${data.group.meas.map((m) => m.as).join(', ')} by ${data.group.dims.join(', ')}` : '';
    this.visualFrom(CHART[fn], data, x, ys, color, title || auto, page, strList(a.kw.size));
    this.lastTitle = null;
  }

  plotly(fn, text, env, page) {
    const a = args(callArgs(text, text.indexOf('(')) || '');
    const data = this.dataOf(a.pos[0] || a.kw.data_frame, env);
    const title = strLit(a.kw.title || '') || this.lastTitle || '';
    this.lastTitle = null;
    if (!CHART[fn]) { this.kit.gap('visual', `plotly px.${fn} not converted`, { page: page.name, title }); return; }
    if (!data) { this.kit.gap('visual', `px.${fn} over a dataframe that was not traced to a query`, { page: page.name, title }); return; }
    const x = strLit(a.kw.x || a.kw.names || '') || undefined;
    const ys = strList(a.kw.y || a.kw.values);
    const color = strLit(a.kw.color || '') || undefined;
    let kind = CHART[fn];
    if (fn === 'bar' && /orientation\s*=\s*["']h/.test(text)) kind = 'bar';
    if (fn === 'pie' && /\bhole\s*=\s*0?\.\d+/.test(text)) kind = 'donut';
    if (fn === 'bar' && /barmode\s*=\s*["']stack/.test(text)) this.stackedNext = true;
    this.visualFrom(kind, data, x, ys, color && color !== x ? color : undefined, title, page);
  }

  tableVis(text, env, page) {
    const a = args(callArgs(text, text.indexOf('(')) || '');
    const expr = (a.pos[0] || a.kw.data || '').trim();
    const data = this.dataOf(expr.replace(/\.rename\([\s\S]*$/, '').replace(/\.(sort_values|head|tail|reset_index)\([^)]*\)/g, '').replace(/\[\s*\[[^\]]*\]\s*\]\s*$/, '').replace(/\[\s*\w+\s*\]$/, ''), env);
    if (!data) { this.kit.gap('visual', `${this.lastTitle || 'table'}: dataframe ${expr.slice(0, 60)} was not traced to a query`, { page: page.name }); return; }
    if (data.group) { this.visualFrom('table', data, undefined, [], undefined, this.lastTitle || 'Table', page); this.lastTitle = null; return; }
    const t = data.f.t;
    const cols = [...t.cols.keys()].filter((c) => !/\(raw\)$/.test(c));
    const title = this.lastTitle || t.label || 'Data';
    this.lastTitle = null;
    this.kit.visual(page, { kind: 'table', title, category: cols.map((c) => ({ kind: 'column', table: t.table, column: t.cols.get(c), label: c })) });
    this.warn(`${page.name}: raw dataframe -> table visual (identical rows collapse; add an index column if that matters)`);
  }

  result(name) {
    const res = this.kit.result(name, { queries: [...this.tables.values()].filter(Boolean).length });
    for (const v of res.parityPlan) v.streamlit = this.checks.get(v.visualId);
    return res;
  }
}

export async function convertStreamlit(dir, opts = {}) {
  const app = loadApp(path.resolve(dir));
  const conv = new StreamlitConverter(app, opts);
  conv.build();
  const name = opts.name || conv.title(app.files.get(conv.entry) || '') || path.basename(dir);
  return { ...conv.result(name), app, conv };
}
