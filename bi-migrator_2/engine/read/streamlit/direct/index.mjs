// Streamlit app (Python source folder) -> bi-summary.json, read directly: no Power BI model, no DAX in between.
//
//   const { summary, residue } = await streamlitDirectToSummary(input, { sources, name, dialect, entry, extract });
//
// The Python is read statically and never executed (no Python runtime is needed):
//
//   files     ATA's app loader (read/streamlit/via-powerbi/vendor/streamlit.mjs loadApp, unchanged) and entry discovery
//             (read/streamlit/via-powerbi locateApp); the SQL output columns from ATA's SQL reader (vendor sqlreport.mjs)
//   parse     py.mjs: statements and Python expressions
//   values    the app is walked like an interpreter that only knows what a BI tool can carry: SQL loaders
//             (st.connection(...).query, session.sql, pd.read_sql, .sql files) -> tables running the same SQL;
//             df["x"] = ..., assign, np.where -> calculated fields; reductions, groupby / agg / pivot_table,
//             st.metric -> metrics (lower.mjs); st.bar_chart / line_chart / area_chart / scatter_chart, plotly
//             express, altair, st.dataframe -> visuals; st widgets feeding row filters -> filter controls, or
//             parameters (${param:X}) when the widget's value is used in a condition or a query; st.navigation /
//             pages/ / st.tabs -> pages; user functions (lib/*.py helpers, loaders, KPI dicts, if / return chains)
//             are followed through their bodies
//   residue   anything without an exact neutral form is an unresolved item with a gap (and listed in residue[] for
//             summary/fallback.mjs); an approximation is marked interpreted with a note
//
// `input`: the app folder (streamlit_app.py / app.py / main.py / Home.py, pages/, sql/, lib/ ...), the entry .py file
// itself, or an upload folder holding the app in a sub-folder. `sources` maps st.connection names (or "*") to warehouses
// (the same file as ATA's --sources); `entry` overrides the entry script; `dialect` the warehouse's SQL dialect.
// source_expression keeps the app's Python (source_language "python").

import path from 'node:path';
import { createHash } from 'node:crypto';
import { loadApp } from '../via-powerbi/vendor/streamlit.mjs';
import { selectOutputColumns, warehouseName, inferType } from '../../../lib/powerbi/sqlreport.mjs';
import { parseCsv } from '../../../lib/powerbi/parity.mjs';
import { locateApp } from '../via-powerbi/index.mjs';
import { lowerSql } from '../../looker/direct/sql.mjs';
import { N, Residue, render, tidy, english, pretty, refsIn } from '../../../summary/neutral.mjs';
import { parseModule, parseExpr, srcOf } from './py.mjs';
import { AGG, LABEL, lit, isLit, isRow, isScalar, litN, typeOf, series, scalar, leaf, astOf, arith, compare, boolify, asCond, logic, negate, choose, valueMethod, strMethod, dtMember, windowOf } from './lower.mjs';

const SRC = 'python';
const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'x';
const hash = (...p) => createHash('sha1').update(p.join('|')).digest('hex').slice(0, 8);
const PBI_TYPE = { int64: 'integer', double: 'number', dateTime: 'timestamp', string: 'text', boolean: 'boolean' };
const CHART = { bar_chart: 'column', line_chart: 'line', area_chart: 'area', scatter_chart: 'scatter', bar: 'column', line: 'line', area: 'area', pie: 'pie', scatter: 'scatter', histogram: 'histogram', funnel: 'funnel', treemap: 'treemap', box: 'box', density_heatmap: 'heatmap', sunburst: 'treemap' };
const MARK = { bar: 'column', line: 'line', area: 'area', point: 'scatter', circle: 'scatter', square: 'scatter', arc: 'pie', rect: 'heatmap', tick: 'scatter', boxplot: 'box' };
const KIND_EN = { kpi: 'KPI', gauge: 'Gauge', column: 'Column chart', bar: 'Bar chart', stacked_column: 'Stacked column chart', stacked_bar: 'Stacked bar chart', line: 'Line chart', area: 'Area chart', pie: 'Pie chart', donut: 'Donut chart', table: 'Table', pivot: 'Pivot table', scatter: 'Scatter plot', treemap: 'Treemap', heatmap: 'Heatmap', funnel: 'Funnel', box: 'Box plot', histogram: 'Histogram', filter_control: 'Filter control', text: 'Text' };
const CTL_KIND = new Set(['multiselect', 'selectbox', 'radio', 'select_slider', 'pills', 'segmented_control']);
const WIDGETS = new Set([...CTL_KIND, 'date_input', 'slider', 'text_input', 'number_input', 'checkbox', 'toggle', 'text_area', 'time_input']);
const SKIP_ST = new Set(['set_page_config', 'cache_data', 'cache_resource', 'divider', 'spinner', 'empty', 'balloons', 'snow', 'toast', 'rerun', 'stop', 'button', 'form_submit_button', 'json', 'code', 'latex', 'info', 'warning', 'success', 'error', 'exception', 'echo', 'help', 'logo', 'page_link', 'switch_page', 'link_button', 'status', 'experimental_rerun', 'html', 'badge', 'feedback']);
const DEFAULT_ALIAS = { st: 'streamlit', pd: 'pandas', np: 'numpy', px: 'plotly.express', alt: 'altair', go: 'plotly.graph_objects', os: 'os' };

export async function streamlitDirectToSummary(input, { sources = {}, name, dialect, entry, extract } = {}) {
  const app = locateApp(path.resolve(input), entry);
  const { files } = loadApp(path.resolve(app.dir));
  const r = new StreamlitReader({ dir: app.dir, files, sources, dialect, entry: app.entry });
  r.build();
  return r.summary(name || r.appTitle || path.basename(path.resolve(app.dir)), path.resolve(input), extract);
}

class Stop extends Error {}

export class StreamlitReader {
  constructor({ dir, files, sources = {}, dialect, entry }) {
    this.dir = dir; this.files = files; this.sources = sources; this.dialectOpt = dialect;
    this.entry = entry || ['streamlit_app.py', 'app.py', 'main.py', 'Home.py'].find((f) => files.has(f)) || [...files.keys()].find((f) => f.endsWith('.py'));
    this.mods = new Map(); this.defs = new Map(); this.globals = new Map(); this.aliases = new Map();
    this.gaps = []; this.notes = []; this.questions = []; this.residue = [];
    this.dataSources = []; this.dsKey = new Map(); this.tables = []; this.tableBySql = new Map(); this.relationships = [];
    this.calcFields = []; this.metrics = []; this.metricKey = new Map(); this.metricNames = new Set();
    this.parameters = []; this.filters = []; this.filterKey = new Map(); this.pages = []; this.parity = [];
    this.widgets = new Map(); this.session = new Map(); this.charts = 0; this.depth = 0;
  }

  // ---------------------------------------------------------------- bookkeeping
  gap(item, text, severity = 'degraded', suggestion) {
    if (this.gaps.some((g) => g.item === item && g.english === text)) return;
    this.gaps.push({ item, english: text, severity, ...(suggestion ? { suggestion } : {}) });
  }
  note(s) { if (!this.notes.includes(s)) this.notes.push(s); }
  where(cx, node) { return `${cx.file}:${node?.line ?? cx.line ?? '?'}`; }

  mod(file) {
    if (!this.mods.has(file)) {
      const m = parseModule(this.files.get(file) || '', file);
      this.mods.set(file, m);
      const al = new Map(Object.entries(DEFAULT_ALIAS));
      for (const s of m.body) if (s.t === 'import') for (const n of s.names) al.set(n.as, n.name ? `${n.module}.${n.name}` : n.module);
      this.aliases.set(file, al);
    }
    return this.mods.get(file);
  }
  indexDefs() {
    for (const f of this.files.keys()) {
      if (!f.endsWith('.py')) continue;
      for (const s of this.mod(f).body) if (s.t === 'def') { if (!this.defs.has(s.name)) this.defs.set(s.name, []); this.defs.get(s.name).push({ def: s, file: f }); }
    }
  }
  fnNamed(name, file) {
    const all = this.defs.get(name);
    if (!all) return null;
    return all.find((d) => d.file === file) || all[0];
  }
  glob(file) { if (!this.globals.has(file)) this.globals.set(file, new Map()); return this.globals.get(file); }

  // ---------------------------------------------------------------- build
  build() {
    this.indexDefs();
    const entrySrc = this.files.get(this.entry) || '';
    this.appTitle = (/st\.set_page_config\([^)]*page_title\s*=\s*["']([^"']+)["']/.exec(entrySrc) || /st\.title\(\s*["']([^"']+)["']/.exec(entrySrc) || [])[1];
    const entryMod = this.mod(this.entry);
    // pages: st.navigation([st.Page(...)]) runs the entry before every page; a pages/ folder makes the entry the home page
    this.navPages = [];
    const home = this.page(this.appTitle || pretty(path.basename(this.entry, '.py')), this.entry);
    const cx = this.cx(this.entry, home);
    this.run(entryMod.body, cx);
    const nav = this.navPages.length > 0;
    const later = nav ? this.navPages : [...this.files.keys()].filter((f) => /^pages\/[^/]+\.py$/.test(f)).sort().map((f) => ({ file: f, title: path.basename(f, '.py').replace(/^\d+[_\s-]*/, '').replace(/_/g, ' ') }));
    for (const p of later) {
      if (p.fn) { const pg = this.page(p.title, `${this.entry}#${p.fn.def.name}`); this.runFnBody(p.fn, [], {}, this.cx(p.fn.file, pg)); continue; }
      const f = String(p.file).replace(/^\.\//, '');
      if (!this.files.has(f)) { this.gap(`page:${p.file}`, `Page ${p.file} isn't in the app folder.`, 'degraded'); continue; }
      const pg = this.page(p.title, f);
      this.run(this.mod(f).body, this.cx(f, pg));
    }
    for (const w of this.widgets.values()) if (!w.used) this.gap(`widget:${w.label}`, `Widget "${w.label}" (st.${w.kind}) on ${w.page.name} isn't tied to the data (its value isn't used in a row filter, a query or a calculation the reader can follow); it isn't migrated.`, 'cosmetic', 'Add the control by hand if it matters.');
    this.finish();
    return this;
  }

  cx(file, page) { return { file, page, env: this.glob(file), slot: null, guards: [], fn: null, line: 0 }; }

  page(name, file) {
    let n = name || 'Page'; let k = 2;
    while (this.pages.some((p) => p.name === n)) n = `${name} ${k++}`;
    const p = { id: `p-${slug(n)}-${hash(file, n)}`, name: n, english: '', visuals: [], source_ref: file };
    this.pages.push(p);
    return p;
  }

  // ---------------------------------------------------------------- statements
  run(body, cx) {
    for (const st of body || []) {
      cx.line = st.line;
      try { this.exec(st, cx); } catch (e) {
        if (e instanceof Stop) throw e;
        if (!(e instanceof Residue) && !e.py) throw e;
        this.gap(`code:${cx.file}:${st.line}`, `${cx.file}:${st.line}: \`${st.text.replace(/\s+/g, ' ').slice(0, 120)}\` isn't carried over (${e.message}).`, 'degraded');
      }
    }
  }

  exec(st, cx) {
    switch (st.t) {
      case 'assign': return this.assign(st, cx);
      case 'expr': { this.ev(st.value, cx); return; }
      case 'if': return this.ifStmt(st, cx);
      case 'with': return this.withStmt(st, cx);
      case 'for': return this.forStmt(st, cx);
      case 'try': { this.run(st.body, cx); return; }
      case 'def': { if (cx.fn) cx.env.set(st.name, { k: 'fn', def: st, file: cx.file }); return; }
      default: return;
    }
  }

  assign(st, cx) {
    const target0 = st.targets[st.targets.length - 1];
    const hint = target0.t === 'name' ? target0.id : target0.t === 'sub' && isLit(this.tryEv(target0.idx, cx)) ? String(this.tryEv(target0.idx, cx).v) : null;
    let v;
    if (st.op) v = this.binop(st.op, this.ev(st.targets[0], cx), this.ev(st.value, cx), st.value);
    else v = this.evSafe(st.value, cx, hint);
    if (v?.k === 'scalar' && hint && !v.hint) v = { ...v, hint };
    if (v?.k === 'scalar' && hint && v.ast?.t === 'leaf' && !v.ast.hint) v.ast.hint = hint;
    for (const t of st.targets) this.bind(t, v, cx, st);
  }

  // evaluate; a Residue becomes an opaque value carrying its reason (used later or reported where it matters)
  evSafe(node, cx, hint) {
    try { return this.ev(node, cx, hint); } catch (e) { if (!(e instanceof Residue)) throw e; return { k: 'opaque', py: srcOf(node), why: e.message }; }
  }
  tryEv(node, cx) { try { return this.ev(node, cx); } catch (e) { if (e instanceof Stop) throw e; return null; } }

  bind(t, v, cx, st) {
    if (t.t === 'name') { cx.env.set(t.id, v); return; }
    if (t.t === 'tuple' || t.t === 'list') {
      const items = v?.k === 'tuple' || v?.k === 'list' ? v.items : v?.k === 'widget' && v.w.range ? [{ k: 'wbound', w: v.w, i: 0 }, { k: 'wbound', w: v.w, i: 1 }] : null;
      t.items.forEach((x, i) => this.bind(x, items?.[i] ?? { k: 'opaque', py: srcOf(st?.value), why: 'unpacking a value the reader can\'t follow' }, cx, st));
      return;
    }
    if (t.t === 'sub') {
      const obj = this.ev(t.obj, cx);
      const key = this.tryEv(t.idx, cx);
      if (obj?.k === 'session') { if (isLit(key)) this.setSession(key.v, v); return; }
      if (obj?.k === 'dict' && isLit(key)) { obj.map.set(String(key.v), v); obj.keys.set(String(key.v), key.v); return; }
      if (obj?.k === 'frame' && isLit(key)) { this.deriveColumn(obj, String(key.v), v, cx, st); return; }
      if (obj?.k === 'agg' && isLit(key)) { this.aggColumn(obj, String(key.v), v, cx, st); return; }
      if (obj?.k === 'loc') throw new Residue('assignment through .loc (a conditional update of some rows)');
      return;
    }
    if (t.t === 'attr') {
      const obj = this.ev(t.obj, cx);
      if (obj?.k === 'session') { this.setSession(t.name, v); return; }
      if (obj?.k === 'frame' && t.name === 'columns') { this.relabel(obj, st, cx); return; }
    }
  }

  setSession(key, v) {
    const score = (x, d = 0) => (!x || d > 4 ? 0 : x.k === 'widget' || x.k === 'wbound' ? 1 : x.k === 'dict' ? [...x.map.values()].reduce((n, y) => n + score(y, d + 1), 0) : x.k === 'list' || x.k === 'tuple' ? x.items.reduce((n, y) => n + score(y, d + 1), 0) : 0);
    const have = this.session.get(String(key));
    if (!have || have.k === 'opaque' || (v?.k !== 'opaque' && score(v) >= score(have))) this.session.set(String(key), v);
  }

  ifStmt(st, cx) {
    // a branch that only stops the script (no data / empty selection) is the app's own guard: not a page of its own
    const stops = (b) => b.some((s) => s.t === 'expr' && /^st\.stop\(\)$/.test(s.text.replace(/\s/g, '')));
    for (const br of st.branches) {
      const c = this.tryEv(br.cond, cx);
      if (isLit(c) && typeof c.v === 'boolean') { if (c.v) { this.run(br.body, cx); return; } continue; }
      if (stops(br.body)) continue;
      this.run(br.body, { ...cx, guards: [...cx.guards, { node: br.cond, neg: false }] });
    }
    if (st.else && !stops(st.else)) this.run(st.else, { ...cx, guards: [...cx.guards, { node: st.branches[0].cond, neg: true }] });
  }

  withStmt(st, cx) {
    const inner = { ...cx };
    for (const it of st.items) {
      const v = this.tryEv(it.expr, cx);
      if (v?.k === 'layout') {
        if (v.kind === 'tab') inner.page = v.page;
        if (v.kind === 'column') inner.slot = v;
        if (v.kind === 'sidebar') inner.sidebar = true;
      }
      if (it.as?.t === 'name') inner.env.set(it.as.id, v || { k: 'opaque', py: srcOf(it.expr), why: 'a context the reader can\'t follow' });
    }
    this.run(st.body, inner);
    cx.line = inner.line;
  }

  forStmt(st, cx) {
    const it = this.tryEv(st.iter, cx);
    const items = it?.k === 'list' || it?.k === 'tuple' ? it.items : it?.k === 'zip' ? it.items : null;
    const shows = JSON.stringify(st.body).match(/st\.|\.metric\(|_chart\(/);
    if (!items) { if (shows) this.gap(`code:${cx.file}:${st.line}`, `${cx.file}:${st.line}: a loop over ${srcOf(st.iter)} draws content; the loop isn't followed, so its visuals aren't migrated.`, 'degraded', 'Rebuild those visuals by hand.'); return; }
    for (const x of items) { this.bind(st.target, x, cx, st); this.run(st.body, cx); }
  }

  // ---------------------------------------------------------------- functions
  callFn(fv, args, kw, cx, node) {
    if (this.depth > 12) throw new Residue('functions nest too deeply');
    const d = fv.def;
    const env = new Map(this.glob(fv.file));
    if (fv.closure) for (const [k, v] of fv.closure) env.set(k, v);
    const ps = d.params.filter((p) => !p.star);
    ps.forEach((p, i) => {
      let v = i < args.length ? args[i] : kw[p.name];
      if (v === undefined && p.def) v = this.tryEv(p.def, this.cx(fv.file, cx.page)) || { k: 'opaque', py: srcOf(p.def) };
      env.set(p.name, v ?? { k: 'opaque', py: p.name, why: `argument ${p.name} isn't passed` });
    });
    const fcx = { ...cx, file: fv.file, env, fn: d.name, guards: [...cx.guards] };
    this.depth++;
    try { const r = this.runFnBody(fv, args, kw, fcx, true); return r && (isScalar(r) || isRow(r)) && !r.py ? { ...r, py: node?.py } : r; } finally { this.depth--; }
  }

  // run a function body; returns its value (a chain of `if cond: return x` folds into a CASE)
  runFnBody(fv, args, kw, fcx, bound) {
    if (!bound) { fcx = { ...fcx, env: new Map(this.glob(fv.file)), fn: fv.def.name }; }
    const arms = [];
    const out = this.block(fv.def.body, fcx, arms);
    if (out.done && !arms.length) return out.v;
    if (arms.length) {
      if (!out.done) throw new Residue(`${fv.def.name}() returns only under some conditions`);
      return choose(arms, out.v);
    }
    return { k: 'lit', v: null };
  }

  block(body, cx, arms) {
    const returns = (b) => (b || []).some((s) => s.t === 'return' || ((s.t === 'with' || s.t === 'try') && returns(s.body)));
    for (const st of body) {
      cx.line = st.line;
      if (st.t === 'return') return { done: true, v: st.value ? this.ev(st.value, cx) : lit(null) };
      if (st.t === 'with' || st.t === 'try') {
        if (st.t === 'with') {
          const inner = { ...cx };
          for (const it of st.items) { const v = this.tryEv(it.expr, cx); if (v?.k === 'layout') { if (v.kind === 'tab') inner.page = v.page; if (v.kind === 'column') inner.slot = v; } if (it.as?.t === 'name') cx.env.set(it.as.id, v || { k: 'opaque', py: srcOf(it.expr) }); }
          const r = this.block(st.body, inner, arms); if (r.done) return r; continue;
        }
        const r = this.block(st.body, cx, arms); if (r.done) return r; continue;
      }
      if (st.t === 'if' && (st.branches.some((b) => returns(b.body)) || returns(st.else))) {
        let finished = null;
        for (const br of st.branches) {
          const c = this.tryEv(br.cond, cx);
          if (isLit(c) && typeof c.v === 'boolean') { if (c.v) { const r = this.block(br.body, cx, arms); if (r.done) return r; } continue; }
          if (!returns(br.body)) { this.run(br.body, { ...cx, guards: [...cx.guards, { node: br.cond, neg: false }] }); continue; }
          const r = this.block(br.body, { ...cx, env: cx.env }, []);
          if (!r.done) continue;
          if (c && (isScalar(c) || isRow(c)) && c.ast && r.v && (isScalar(r.v) || isRow(r.v) || isLit(r.v))) arms.push([c, r.v]);
          // a guard the reader can't express (`if f is None: return df`): the branch is taken as not run
        }
        if (st.else && returns(st.else)) { const r = this.block(st.else, cx, []); if (r.done) finished = r; }
        if (finished) return finished;
        continue;
      }
      try { this.exec(st, cx); } catch (e) {
        if (e instanceof Stop || !(e instanceof Residue)) throw e;
        this.gap(`code:${cx.file}:${st.line}`, `${cx.file}:${st.line}: \`${st.text.replace(/\s+/g, ' ').slice(0, 120)}\` isn't carried over (${e.message}).`, 'degraded');
      }
    }
    return { done: false };
  }

  callLambda(lv, args) {
    const env = new Map(lv.env);
    lv.node.params.forEach((p, i) => env.set(p.name, args[i] ?? (p.def ? this.ev(p.def, lv.cx) : lit(null))));
    return this.ev(lv.node.body, { ...lv.cx, env });
  }
  call(fnv, args, kw, cx, node) {
    if (fnv?.k === 'fn') return this.callFn(fnv, args, kw, cx, node);
    if (fnv?.k === 'lambda') return this.callLambda(fnv, args);
    throw new Residue(`a call of ${srcOf(node?.fn) || 'a function'} the reader can't follow`);
  }

  // ---------------------------------------------------------------- expressions
  ev(node, cx, hint) {
    if (!node) return lit(null);
    switch (node.t) {
      case 'num': return lit(node.v);
      case 'str': return lit(node.v);
      case 'const': return lit(node.v);
      case 'fstr': return { k: 'fstr', parts: node.parts, py: node.py, cx };
      case 'bad': throw new Residue(`Python the reader can't parse (${node.why})`);
      case 'name': return this.name(node.id, cx);
      case 'list': case 'tuple': case 'set': return { k: node.t === 'set' ? 'list' : node.t, items: node.items.map((x) => (x.t === 'star' ? this.evSafe(x.e1, cx) : this.evSafe(x, cx))).flatMap((x) => (x.k === 'list' && node.items.some((y) => y.t === 'star') ? x.items : [x])), py: node.py };
      case 'dict': {
        const d = { k: 'dict', map: new Map(), keys: new Map(), py: node.py };
        for (const [k, v] of node.items) {
          if (!k) { const o = this.tryEv(v, cx); if (o?.k === 'dict') for (const [a, b] of o.map) { d.map.set(a, b); d.keys.set(a, o.keys.get(a)); } continue; }
          const kv = this.ev(k, cx);
          if (!isLit(kv)) throw new Residue('a dict with computed keys');
          d.map.set(String(kv.v), this.evSafe(v, cx, String(kv.v))); d.keys.set(String(kv.v), kv.v);
        }
        return d;
      }
      case 'comp': return this.comp(node, cx);
      case 'lambda': return { k: 'lambda', node, env: cx.env, cx, py: node.py };
      case 'ifexp': {
        const c = this.ev(node.cond, cx);
        if (isLit(c)) return c.v ? this.ev(node.a, cx, hint) : this.ev(node.b, cx, hint);
        return { ...choose([[c, this.ev(node.a, cx)]], this.ev(node.b, cx)), py: node.py };
      }
      case 'boolop': {
        const a = this.ev(node.l, cx); const b = this.ev(node.r, cx);
        if (isLit(a) && isLit(b)) return lit(node.op === 'and' ? a.v && b.v : a.v || b.v);
        if (isLit(a)) return node.op === 'and' ? (a.v ? b : a) : (a.v ? a : b);
        return { ...logic(node.op, this.truth(a), this.truth(b)), py: node.py };
      }
      case 'not': { const a = this.ev(node.e1, cx); if (isLit(a)) return lit(!a.v); return { ...negate(this.truth(a)), py: node.py }; }
      case 'unary': {
        const a = this.ev(node.e1, cx);
        if (node.op === '~') { if (isRow(a)) return { ...negate(a), py: node.py }; throw new Residue('~ on a value that isn\'t a row condition'); }
        if (isLit(a)) return lit(node.op === '-' ? -a.v : a.v);
        if (node.op === '-') return { ...arith('*', lit(-1), a), py: node.py };
        return a;
      }
      case 'bin': return { ...this.binop(node.op, this.ev(node.l, cx), this.ev(node.r, cx), node), py: node.py };
      case 'cmp': {
        let out = null;
        for (let i = 0; i < node.ops.length; i++) {
          const r = this.cmp(node.ops[i], this.ev(node.items[i], cx), this.ev(node.items[i + 1], cx), cx);
          out = out ? (isLit(out) && isLit(r) ? lit(out.v && r.v) : logic('and', out, r)) : r;
        }
        return out?.k ? { ...out, py: node.py } : out;
      }
      case 'attr': return this.attr(this.ev(node.obj, cx), node.name, node, cx);
      case 'sub': return this.sub(this.ev(node.obj, cx), node.idx, node, cx);
      case 'call': return this.callNode(node, cx, hint);
      case 'star': return this.ev(node.e1, cx);
      case 'walrus': { const v = this.ev(node.value, cx); if (node.target.t === 'name') cx.env.set(node.target.id, v); return v; }
      case 'slice': return { k: 'slice', lo: node.lo && this.ev(node.lo, cx), hi: node.hi && this.ev(node.hi, cx) };
      default: throw new Residue(`Python ${node.t}`);
    }
  }

  // a value used as a condition: widget truthiness, a frame's emptiness ...
  truth(v) {
    if (isRow(v) || isScalar(v)) return v;
    throw new Residue(`a condition on ${v?.k === 'widget' ? `widget "${v.w.label}"` : v?.py || v?.k || 'a value'} the reader can't express`);
  }

  name(id, cx) {
    if (cx.env.has(id)) return cx.env.get(id);
    const g = this.glob(cx.file);
    if (g.has(id)) return g.get(id);
    const al = this.aliases.get(cx.file) || new Map(Object.entries(DEFAULT_ALIAS));
    if (al.has(id)) {
      const target = al.get(id);
      const last = target.split('.').pop();
      const fn = this.fnNamed(last, null);
      if (fn && !/^(streamlit|pandas|numpy|plotly|altair|os|pathlib|datetime|snowflake)/.test(target)) return { k: 'fn', def: fn.def, file: fn.file };
      return { k: 'mod', name: target };
    }
    const fn = this.fnNamed(id, cx.file);
    if (fn) return { k: 'fn', def: fn.def, file: fn.file };
    if (id === '__file__') return { k: 'path', p: cx.file };
    if (['len', 'max', 'min', 'abs', 'round', 'sorted', 'list', 'float', 'int', 'str', 'sum', 'zip', 'open', 'set', 'tuple', 'dict', 'bool', 'print', 'range', 'enumerate', 'isinstance'].includes(id)) return { k: 'builtin', name: id };
    return { k: 'opaque', py: id, why: `${id} isn't defined in the app` };
  }

  comp(node, cx) {
    // [c.lower() for c in df.columns] and friends: recognised by their text
    const t = (node.py || node.text).replace(/\s+/g, ' ');
    const m = /^\[\s*(\w+)\.(lower|upper)\(\)\s+for\s+\1\s+in\s+[\w.]+\.columns\s*\]$/.exec(t);
    if (m) return { k: 'colcase', how: m[2] };
    return { k: 'opaque', py: node.py, why: 'a comprehension' };
  }

  binop(op, a, b, node) {
    if (op === '&' || op === '|') {
      if (isLit(a) && isLit(b)) return lit(op === '&' ? a.v && b.v : a.v || b.v);
      return logic(op, a, b);
    }
    if ((a?.k === 'list' || a?.k === 'tuple') && (b?.k === 'list' || b?.k === 'tuple' || b?.k === 'options') && op === '+') return b.k === 'options' ? { ...b, extra: [...(b.extra || []), ...a.items] } : { k: 'list', items: [...a.items, ...b.items] };
    if (b?.k === 'list' && a?.k === 'options' && op === '+') return { ...a, extra: [...(a.extra || []), ...b.items] };
    if (a?.k === 'path' || b?.k === 'path') { if (op === '/') return { k: 'path', p: path.posix.join(a.p ?? String(a.v), b.p ?? String(b.v)) }; }
    if (a?.k === 'scalar' && a.agg && b?.k === 'scalar' && b.agg && a.agg !== b.agg) throw new Residue('columns of two grouped tables combined');
    if (a?.k === 'widget' || b?.k === 'widget' || a?.k === 'wbound' || b?.k === 'wbound') {
      // a widget's value in arithmetic: a parameter
      const pa = a?.k === 'widget' || a?.k === 'wbound' ? this.paramValue(a) : a;
      const pb = b?.k === 'widget' || b?.k === 'wbound' ? this.paramValue(b) : b;
      if (isLit(pa) || isLit(pb) || pa.k === 'param' || pb.k === 'param') return this.paramArith(op, pa, pb);
      return arith(op, pa, pb);
    }
    if (a?.k === 'param' || b?.k === 'param') return this.paramArith(op, a, b);
    return arith(op, a, b);
  }

  // ---------------------------------------------------------------- widgets in conditions
  cmp(op, a, b, cx) {
    if (op === 'in' || op === 'not in') {
      if (isLit(a) && b?.k === 'session') return lit(op === 'in' ? this.session.has(String(a.v)) : !this.session.has(String(a.v)));
      if (isLit(a) && (b?.k === 'list' || b?.k === 'tuple')) { const r = b.items.some((x) => isLit(x) && x.v === a.v); return lit(op === 'in' ? r : !r); }
      throw new Residue(`'${op}' test`);
    }
    if (isLit(a) && isLit(b)) {
      const f = { '==': (x, y) => x === y, '!=': (x, y) => x !== y, '<': (x, y) => x < y, '>': (x, y) => x > y, '<=': (x, y) => x <= y, '>=': (x, y) => x >= y, is: (x, y) => x === y, 'is not': (x, y) => x !== y }[op];
      return lit(f(a.v, b.v));
    }
    const wv = (v) => v?.k === 'widget' || v?.k === 'wbound';
    if (wv(a) || wv(b)) {
      const [s, w, flip] = wv(b) ? [a, b, false] : [b, a, true];
      const o = flip ? { '<': '>', '>': '<', '<=': '>=', '>=': '<=' }[op] || op : op;
      if (isRow(s)) return this.widgetCond(s, w, o, cx);
      // `category != "All"`, `if submitted`, `x is None` on a widget: a guard on the widget itself
      return { k: 'wguard', w: w.w, op: o, other: s };
    }
    if (a?.k === 'param' || b?.k === 'param') return this.paramCmp(op, a, b);
    if ((a?.k === 'opaque' || b?.k === 'opaque') && (op === 'is' || op === 'is not')) throw new Residue(`${srcOf} test on a value the reader can't follow`);
    return compare(op, a, b);
  }

  // row filter on a widget: a filter control (multi / single select, date / number range), else a parameter
  widgetCond(s, wvv, op, cx) {
    const w = wvv.w;
    const field = baseRef(s.ast);
    const ctl = (kind) => {
      if (!field) throw new Residue(`widget "${w.label}" filters a computed value (${s.py || 'an expression'}), not a column`);
      w.used = true;
      return series(s.frame, null, 'boolean', { ctl: [{ w, field, kind, op, bound: wvv.i }], cond: true });
    };
    if (wvv.k === 'wbound') {
      if (!w.range) throw new Residue(`widget "${w.label}" indexed like a range`);
      if (!['>=', '<=', '>', '<'].includes(op)) throw new Residue(`widget "${w.label}"'s bound compared with ${op}`);
      if (w.kind === 'date_input') {
        if ((wvv.i === 0 && op !== '>=') || (wvv.i === 1 && op !== '<=')) return this.paramCond(s, wvv, op);
        return ctl('date_range');
      }
      return ctl('range');
    }
    if (op === 'in') { if (!(CTL_KIND.has(w.kind) || w.multi)) throw new Residue(`isin over widget "${w.label}"`); return ctl(w.multi ? 'multi_select' : 'single_select'); }
    if (CTL_KIND.has(w.kind) && !w.multi && op === '==') return ctl('single_select');
    if (w.kind === 'multiselect' || w.multi) throw new Residue(`multi-select widget "${w.label}" compared with ${op}`);
    if (w.range && w.kind === 'slider') throw new Residue(`range slider "${w.label}" compared as one value`);
    return this.paramCond(s, wvv, op);
  }
  paramCond(s, wvv, op) {
    const p = this.paramValue(wvv);
    return compare(op, s, toPv(p));
  }

  // a widget's current value as a parameter reference
  paramValue(wvv) {
    const w = wvv.w;
    if (w.range && wvv.k !== 'wbound') throw new Residue(`range widget "${w.label}" used as one value`);
    if (w.multi) throw new Residue(`multi-select widget "${w.label}" used as one value`);
    const key = wvv.k === 'wbound' ? `${w.id}#${wvv.i}` : w.id;
    let p = this.parameters.find((x) => x.key === key);
    if (!p) {
      const base = wvv.k === 'wbound' ? `${w.label} (${wvv.i ? 'to' : 'from'})` : w.label;
      let name = base; let k = 2;
      while (this.parameters.some((x) => x.name === name)) name = `${base} ${k++}`;
      const type = w.kind === 'checkbox' || w.kind === 'toggle' ? 'boolean' : w.kind === 'date_input' ? 'date' : ['slider', 'number_input', 'select_slider'].includes(w.kind) ? (Number.isInteger(w.def?.v ?? w.min ?? 0) && Number.isInteger(w.step ?? 1) ? 'integer' : 'number') : 'text';
      let def = wvv.k === 'wbound' ? (w.def?.items?.[wvv.i]?.v ?? null) : (isLit(w.def) ? w.def.v : null);
      if (type === 'text' && def === null && /text_input|text_area/.test(w.kind)) def = '';
      if (type === 'boolean' && def === null) def = false;
      const allowed = w.opts?.length ? { kind: 'list', values: w.opts } : w.min !== undefined && w.max !== undefined ? { kind: 'range', min: w.min, max: w.max, ...(w.step !== undefined ? { step: w.step } : {}) } : { kind: 'any' };
      p = { key, item: { id: `prm-${slug(name)}-${hash(w.id, key)}`, name, english: `Parameter ${name}: the value of the "${w.label}" ${w.kind.replace(/_/g, ' ')} (${type}).`, type, default: def, allowed, used_by: [], source_ref: `${w.file}:${w.line}` }, w };
      this.parameters.push(p);
    }
    w.used = true; w.param = p;
    return { k: 'param', p, type: p.item.type, ast: N.ref(`param:${p.item.name}`) };
  }
  paramArith(op, a, b) { return arith(op, toPv(a), toPv(b)); }
  paramCmp(op, a, b) { return compare(op, toPv(a), toPv(b)); }

  // a guard (`if search:`, `if show_big:`, `if category != "All":`) -> neutral condition over parameters, or a kind
  guardCond(g, cx) {
    let v;
    try { v = this.ev(g.node, cx); } catch (e) { if (!(e instanceof Residue)) throw e; return { kind: 'unknown' }; }
    const NEG = { '=': '<>', '<>': '=' };
    const flip = (ast) => (ast.t === 'bin' && NEG[ast.op] && ast.r.t !== 'null' ? N.bin(NEG[ast.op], ast.l, ast.r) : ast.t === 'bin' && ast.op === '=' && ast.r.t === 'bool' ? N.bin('=', ast.l, N.bool(!ast.r.v)) : N.not(boolify(ast)));
    const wrap = (ast) => ({ kind: 'param', ast: g.neg ? flip(ast) : ast, neg: g.neg ? ast : flip(ast) });
    if (v?.k === 'widget') {
      const w = v.w;
      if (CTL_KIND.has(w.kind) || w.range || w.multi) return { kind: 'control' };
      const p = this.paramValue(v);
      const ast = p.type === 'boolean' ? N.bin('=', p.ast, N.bool(true)) : p.type === 'text' ? N.bin('<>', p.ast, N.str('')) : N.bin('<>', p.ast, N.num(0));
      return wrap(ast);
    }
    if (v?.k === 'wguard') {
      if (CTL_KIND.has(v.w.kind) || v.w.range || v.w.multi) return { kind: 'control' };
      const p = this.paramValue({ k: 'widget', w: v.w });
      if (!isLit(v.other)) return { kind: 'unknown' };
      return wrap(N.bin({ '==': '=', '!=': '<>' }[v.op] || v.op, p.ast, litN(v.other.v)));
    }
    if ((isScalar(v) || isRow(v)) && v.ast && refsIn(v.ast).some((r) => r.startsWith('param:')) && !v.ast.leaves) return wrap(v.ast);
    if (isLit(v)) return { kind: 'static', v: g.neg ? !v.v : !!v.v };
    return { kind: 'unknown' };
  }

  // ---------------------------------------------------------------- attributes / subscripts
  attr(o, name, node, cx) {
    if (!o) throw new Residue(`${node.py}`);
    switch (o.k) {
      case 'mod': { const full = `${o.name}.${name}`; if (full === 'streamlit.session_state') return { k: 'session' }; if (full === 'streamlit.sidebar') return { k: 'layout', kind: 'sidebar' }; if (/^numpy.nan$/.test(full)) return lit(null); return { k: 'mod', name: full }; }
      case 'frame':
        if (name === 'loc') return { k: 'loc', frame: o };
        if (name === 'columns') return { k: 'columns', frame: o };
        if (name === 'empty' || name === 'shape' || name === 'index' || name === 'dtypes') return { k: 'opaque', py: node.py, why: `the dataframe's ${name}` };
        if (name === 'style') return o;
        if (o.cols.has(name) && !['T', 'size'].includes(name)) return this.column(o, name, node);
        return { k: 'method', of: o, name, py: node.py };
      case 'agg': if (name === 'columns') return { k: 'opaque', py: node.py }; if (name === 'style') return o; if (o.cols.has(name)) return this.aggCol(o, name); return { k: 'method', of: o, name, py: node.py };
      case 'series':
        if (name === 'dt' || name === 'str') return { k: 'acc', kind: name, of: o };
        if (['empty', 'values', 'index', 'name', 'dtype'].includes(name)) return { k: 'opaque', py: node.py, why: `the column's ${name}` };
        return { k: 'method', of: o, name, py: node.py };
      case 'acc':
        if (o.kind === 'dt' && ['year', 'month', 'day', 'quarter', 'hour', 'minute', 'date', 'dayofweek', 'weekday', 'day_of_week', 'days', 'start_time'].includes(name)) return { ...dtMember(o.of, name), py: node.py };
        return { k: 'method', of: o, name, py: node.py };
      case 'layout': if (o.kind === 'sidebar' || o.kind === 'column' || o.kind === 'tab' || o.kind === 'container') return { k: 'stns', layout: o, name }; return { k: 'opaque', py: node.py };
      case 'stns': return { ...o, name: `${o.name}.${name}` };
      case 'session': if (['get', 'setdefault', 'keys', 'items', 'pop'].includes(name)) return { k: 'method', of: o, name, py: node.py }; return this.session.get(name) || { k: 'opaque', py: node.py, why: `st.session_state.${name} isn't set` };
      case 'path': return { k: 'method', of: o, name, py: node.py };
      case 'conn': case 'file': case 'groupby': case 'scalar': case 'chart': case 'dict': case 'options': case 'list': case 'lit': case 'widget': case 'tuple': case 'fstr': case 'loc': case 'columns':
        if (o.k === 'path' && name === 'parent') return { k: 'path', p: path.posix.dirname(o.p) };
        if (o.k === 'widget' && name === 'value') return o;
        return { k: 'method', of: o, name, py: node.py };
      case 'opaque': return { ...o, py: node.py };
      default: return { k: 'opaque', py: node.py, why: `${o.py || o.k}.${name}` };
    }
  }

  sub(o, idxNode, node, cx) {
    if (o?.k === 'session') { const k = this.ev(idxNode, cx); return this.session.get(String(k.v)) || { k: 'opaque', py: node.py, why: `st.session_state["${k.v}"] isn't set where the reader can see it` }; }
    if (o?.k === 'dict') { const k = this.ev(idxNode, cx); if (!isLit(k)) throw new Residue('a dict looked up by a computed key'); const v = o.map.get(String(k.v)); if (!v) throw new Residue(`key "${k.v}" isn't in the dict`); return v; }
    if (o?.k === 'list' || o?.k === 'tuple') { const k = this.ev(idxNode, cx); if (isLit(k) && typeof k.v === 'number') return o.items[k.v < 0 ? o.items.length + k.v : k.v] ?? lit(null); return { k: 'opaque', py: node.py }; }
    if (o?.k === 'widget') { const k = this.ev(idxNode, cx); if (isLit(k) && (k.v === 0 || k.v === 1 || k.v === -1)) return { k: 'wbound', w: o.w, i: k.v === -1 ? 1 : k.v }; throw new Residue(`widget "${o.w.label}" indexed by ${idxNode.py}`); }
    if (o?.k === 'frame') {
      const k = this.ev(idxNode, cx);
      if (isLit(k)) return this.column(o, String(k.v), node);
      if (k?.k === 'list' || k?.k === 'tuple') { const cols = new Map(); for (const x of k.items) { if (!isLit(x)) throw new Residue('columns picked by computed names'); const c = this.colInfo(o, String(x.v)); cols.set(String(x.v), c); } return { ...o, cols, picked: true, py: node.py }; }
      if (isRow(k)) return this.filterFrame(o, k, cx, node);
      if (k?.k === 'slice') return { ...o, head: k, py: node.py };
      throw new Residue(`rows picked by ${idxNode.py}`);
    }
    if (o?.k === 'agg') {
      const k = this.ev(idxNode, cx);
      if (isLit(k)) return this.aggCol(o, String(k.v));
      if (k?.k === 'list') { const cols = new Map(); for (const x of k.items) cols.set(String(x.v), o.cols.get(String(x.v)) || (() => { throw new Residue(`column ${x.v} isn't in the grouped table`); })()); return { ...o, cols, py: node.py }; }
      if (isScalar(k)) return this.aggFilter(o, k, node);
      throw new Residue(`grouped rows picked by ${idxNode.py}`);
    }
    if (o?.k === 'groupby') {
      const k = this.ev(idxNode, cx);
      const sel = isLit(k) ? [String(k.v)] : k?.k === 'list' ? k.items.map((x) => String(x.v)) : null;
      if (!sel) throw new Residue('a groupby selection the reader can\'t follow');
      return { ...o, sel, single: isLit(k) };
    }
    if (o?.k === 'loc') {
      const k = this.ev(idxNode, cx);
      const [rows, cols] = k?.k === 'tuple' ? k.items : [k, null];
      let f = o.frame;
      if (isRow(rows)) f = this.filterFrame(f, rows, cx, node);
      else if (!(rows?.k === 'slice' && !rows.lo && !rows.hi)) throw new Residue(`.loc rows picked by ${srcOf(idxNode)}`);
      if (cols && isLit(cols)) return this.column(f, String(cols.v), node);
      if (cols?.k === 'list') return { ...f, cols: new Map(cols.items.map((x) => [String(x.v), this.colInfo(f, String(x.v))])) };
      return f;
    }
    if (o?.k === 'series' || o?.k === 'acc') {
      const k = this.ev(idxNode, cx);
      if (o.k === 'acc' && o.kind === 'str' && k?.k === 'slice') return strMethod(o.of, 'slice', [k.lo || lit(0), ...(k.hi ? [k.hi] : [])], {});
      throw new Residue(`a column indexed by ${idxNode.py}`);
    }
    if (o?.k === 'columns') return { k: 'opaque', py: node.py };
    if (o?.k === 'opaque') throw new Residue(o.why || `${o.py} isn't a value the reader can follow`);
    throw new Residue(`${node.py}`);
  }

  // ---------------------------------------------------------------- frames
  colInfo(f, name) {
    if (f.cols.has(name)) return f.cols.get(name);
    if (f.t.open) { const c = this.openColumn(f.t, name); f.cols.set(name, c); return c; }
    throw new Residue(`column ${name} isn't in the query of ${f.t.name}`);
  }
  column(f, name, node) {
    const c = this.colInfo(f, name);
    if (c.unresolved) throw new Residue(`column ${name} isn't converted (${c.unresolved})`);
    return series(f, N.ref(c.ref), c.type, { name, py: node?.py });
  }
  aggCol(a, name) {
    const c = a.cols.get(name);
    if (!c) throw new Residue(`column ${name} isn't in the grouped table`);
    if (c.kind === 'dim') return series(a.base, N.ref(c.ref), c.type, { name, dimOf: a });
    if (c.s.k === 'opaque') throw new Residue(c.s.why || 'a column the reader can\'t follow');
    return { ...c.s, agg: a, hint: c.s.hint || name };
  }

  filterFrame(f, cond, cx, node) {
    const out = { ...f, cols: new Map(f.cols), conds: [...f.conds], py: node?.py };
    for (const c of cond.ctl || []) out.conds.push({ kind: 'filter', filter: this.controlFilter(c, cx) });
    if (cond.ast) {
      if (cond.frame && cond.frame.t !== f.t) throw new Residue(`a condition on ${cond.frame.t.name} used to filter ${f.t.name}`);
      let ast = asCond(cond.ast);
      const params = refsIn(ast).some((r) => r.startsWith('param:'));
      const gs = cx.guards.map((g) => this.guardCond(g, cx));
      const pg = gs.filter((g) => g.kind === 'param');
      if (pg.length) ast = N.bin('OR', pg.length === 1 ? pg[0].neg : N.not(boolify(pg.map((g) => g.ast).reduce((x, y) => N.bin('AND', x, y)))), ast);
      if (params || pg.length) out.conds.push({ kind: 'filter', filter: this.paramFilter(ast, cond, cx) });
      else {
        if (gs.some((g) => g.kind === 'unknown')) this.note(`${cx.file}:${cx.line}: the row filter ${node?.py || ''} runs only under a condition the reader can't express; it's applied always.`);
        out.conds.push({ kind: 'fixed', ast, py: cond.py || node?.py, notes: cond.notes || [] });
      }
    }
    return out;
  }

  // a calculated column: df["x"] = <row expression>
  deriveColumn(f, name, v, cx, st) {
    const t = f.t;
    const py = srcOf(st.value);
    if (v?.k === 'opaque' || !(isRow(v) || isLit(v))) {
      const why = v?.k === 'opaque' ? v.why || 'Python the reader can\'t follow' : isScalar(v) ? 'an aggregate broadcast to every row' : `a ${v?.k || 'value'} the reader can't follow`;
      const cname = this.uniqueField(t, name);
      const id = `cf-${slug(t.name)}-${slug(cname)}-${hash(cx.file, st.line, name)}`;
      this.calcFields.push({ id, name: cname, table: t.name, type: 'text', english: `Not converted automatically: ${why}.`, formula: null, confidence: 'unresolved', source_expression: py, source_language: SRC, source_ref: `${cx.file}:${st.line}` });
      this.residue.push({ id, kind: 'calculated_field', name: cname, table: t.name, source_expression: py, reason: why });
      this.gap(id, `Calculated field "${cname}" (${py.replace(/\s+/g, ' ').slice(0, 160)}) has no automatic translation: ${why}.`, 'degraded', 'Fill the formula by hand or let the fallback lane propose one; the target gets a named placeholder until then.');
      f.cols.set(name, { ref: `${t.name}.${cname}`, type: 'text', unresolved: why });
      return;
    }
    if (v.frame && v.frame.t !== t) throw new Residue(`a column of ${v.frame.t.name} assigned to ${t.name}`);
    if (v.ctl?.length) throw new Residue('a widget selection stored as a column');
    let ast = isLit(v) ? litN(v.v) : v.ast;
    const type = typeOf(v) || 'text';
    if (type === 'boolean') ast = boolify(ast);
    // re-typing a column in place (pd.to_datetime(df["d"])): the same column
    const own = f.cols.get(name);
    if (own && ast.t === 'ref' && ast.name === own.ref) { own.type = type; this.retype(t, name, type); return; }
    if (own && ast.t === 'cast' && ast.e.t === 'ref' && ast.e.name === own.ref) { own.type = type; this.retype(t, name, type); if (v.notes?.length) this.note(`${t.name}.${name}: ${v.notes.join('; ')}.`); return; }
    const rec = this.calcField(t, name, ast, type, py, `${cx.file}:${st.line}`, v.notes || []);
    f.cols.set(name, { ref: `${t.name}.${rec.name}`, type });
  }

  calcField(t, name, ast, type, py, ref, notes = [], hidden = false) {
    const formula = tidy(render(ast));
    const same = this.calcFields.find((c) => c.table === t.name && c.formula === formula);
    if (same) return same;
    const cname = this.uniqueField(t, name);
    const rec = {
      id: `cf-${slug(t.name)}-${slug(cname)}-${hash(ref, cname)}`, name: cname, table: t.name, type,
      english: `${pretty(cname)}: ${english(ast)}, per ${t.name} row.`, formula,
      confidence: notes.length ? 'interpreted' : 'exact', ...(notes.length ? { notes: [...new Set(notes)].join('; ') } : {}),
      ...(hidden ? { hidden: true } : {}),
      source_expression: py, source_language: SRC, source_ref: ref,
    };
    this.calcFields.push(rec);
    for (const p of refsIn(ast).filter((x) => x.startsWith('param:'))) this.parameters.find((q) => q.item.name === p.slice(6))?.item.used_by.push(cname);
    return rec;
  }
  uniqueField(t, base) {
    const taken = (n) => t.item.columns.some((c) => c.name.toLowerCase() === n.toLowerCase()) || this.calcFields.some((c) => c.table === t.name && c.name.toLowerCase() === n.toLowerCase());
    let n = base; let k = 2;
    if (taken(n)) n = `${base} (calc)`;
    const b = n;
    while (taken(n)) n = `${b} ${k++}`;
    return n;
  }
  retype(t, name, type) { const c = t.item.columns.find((x) => x.name === name); if (c) { c.type = type; c.role = roleOf(name, type); } }

  // df.columns = [c.lower() for c in df.columns] in a loader: the table's column names as pandas sees them
  relabel(f, st, cx) {
    const v = this.tryEv(st.value, cx);
    if (v?.k !== 'colcase') throw new Residue('renaming the dataframe\'s columns');
    for (const c of f.t.item.columns) { const n = v.how === 'lower' ? c.name.toLowerCase() : c.name.toUpperCase(); if (n !== c.name) { c.physical_name ||= c.name; c.name = n; } }
    f.cols = new Map(f.t.item.columns.map((c) => [c.name, { ref: `${f.t.name}.${c.name}`, type: c.type }]));
    f.t.cols = f.cols;
  }

  // ---------------------------------------------------------------- tables
  connFor(name) {
    const pick = this.sources[name] || this.sources['*'];
    if (!pick) { this.gap(`connection:${name}`, `Connection '${name}': no warehouse given for it (pass sources with { "${name}": { "class": "snowflake", "server": "...", "warehouse": "...", "dbname": "..." } }); the tables keep their SQL but have no data source.`, 'degraded', 'Pick the connection at Pre-check.'); return null; }
    return { ...pick, class: pick.class || (name === 'snowflake' ? 'snowflake' : undefined) };
  }
  dataSource(conn, cname) {
    if (!this.dsKey.has(cname)) {
      const c = { class: conn.class, ...(conn.server ? { server: conn.server } : {}), ...(conn.warehouse ? { warehouse: conn.warehouse } : {}), ...(conn.dbname ? { dbname: conn.dbname } : {}), ...(conn.httpPath ? { httpPath: conn.httpPath } : {}), ...(conn.port ? { port: conn.port } : {}) };
      const id = `ds-${this.dataSources.length + 1}`;
      this.dsKey.set(cname, id);
      this.dataSources.push({ id, type: conn.class, ...(conn.server ? { host: conn.server } : {}), ...(conn.dbname ? { database: conn.dbname } : {}), ...(conn.schema ? { schema: conn.schema } : {}), ...(conn.warehouse ? { warehouse: conn.warehouse } : {}), english: `${conn.class} connection '${cname}'${conn.server ? ` to ${conn.server}` : ''}${conn.dbname ? `, database ${conn.dbname}` : ''}`, connection: c });
    }
    return this.dsKey.get(cname);
  }

  // SQL run by the app -> a table that runs the same SQL
  table(sql, { conn, cx, label, params = [] }) {
    const key = sql.trim();
    if (this.tableBySql.has(key)) return this.tableBySql.get(key);
    const cname = conn?.name || 'snowflake';
    const c = this.connFor(cname);
    const dialect = String(this.dialectOpt || c?.class || 'snowflake').toLowerCase();
    let name = label || 'query'; let k = 2;
    while (this.tables.some((t) => t.name === name)) name = `${label || 'query'} ${k++}`;
    const sel = selectOutputColumns(sql);
    const csv = this.files.get(`${name}.csv`) || this.files.get(`${label}.csv`);
    const rows = csv ? csvRows(csv) : [];
    const columns = (sel || []).map((col) => {
      const n = warehouseName(col, dialect);
      const type = PBI_TYPE[inferType(n, rows.slice(0, 200).map((r) => r[n]))] || 'text';
      return { name: n, type, role: roleOf(n, type) };
    });
    const ds = c ? this.dataSource(c, cname) : null;
    const item = {
      id: `t-${slug(name)}-${hash(key)}`, name,
      english: `Table ${name}: the rows of the app's query${params.length ? ` (it reads ${params.map((p) => `parameter ${p}`).join(', ')})` : ''}.`,
      ...(ds ? { data_source: ds } : {}),
      physical: { sql: key, ...(ds ? { load: [{ kind: 'warehouse', data_source: ds, relation: { kind: 'sql', sql: key } }] } : {}) },
      columns, source_ref: `${cx.file}:${cx.line}`,
    };
    const t = { item, name, sql: key, open: !sel, cols: null };
    // a column whose type was guessed from its name and is aggregated as a number: retyped
    t.retype = (ref, type) => { const n = ref.slice(name.length + 1); const c = item.columns.find((x) => x.name === n); if (c && c.type === 'text') { c.type = type; c.role = roleOf(n, type); for (const m of [t.cols]) if (m.get(n)) m.get(n).type = type; } };
    t.cols = new Map(columns.map((x) => [x.name, { ref: `${name}.${x.name}`, type: x.type }]));
    if (!sel) this.gap(`table:${name}`, `Table ${name}: the query's output columns aren't listed (SELECT * or an expression without an alias); the columns the app reads are listed instead and their types guessed.`, 'degraded', 'List the columns in the query, or check the column types at Pre-check.');
    this.tables.push(t); this.tableBySql.set(key, t);
    return t;
  }
  openColumn(t, name) {
    const type = PBI_TYPE[inferType(name, [])] || 'text';
    t.item.columns.push({ name, type, role: roleOf(name, type), english: 'Read by the app (the query lists no columns).' });
    const c = { ref: `${t.name}.${name}`, type };
    t.cols.set(name, c);
    return c;
  }
  frameOf(t) { return { k: 'frame', t, cols: new Map(t.cols), conds: [] }; }

  // the SQL text an argument holds: a literal, an f-string over widgets / constants, the text of a .sql file
  sqlText(v, cx) {
    if (isLit(v) && typeof v.v === 'string') return { sql: v.v, params: [] };
    if (v?.k === 'file') return { sql: v.text, params: [] };
    if (v?.k === 'fstr') {
      let sql = ''; const params = [];
      for (const p of v.parts) {
        if (p.lit !== undefined) { sql += p.lit; continue; }
        const x = p.expr ? this.ev(p.expr, v.cx || cx) : null;
        if (isLit(x)) { sql += String(x.v); continue; }
        if (x?.k === 'widget' || x?.k === 'wbound') {
          const pv = this.paramValue(x);
          if (pv.p.item.default === null || pv.p.item.default === undefined) throw new Residue(`the query pastes widget "${x.w.label}" in, and it has no default value to run the query with`);
          sql += String(pv.p.item.default); params.push(pv.p.item.name); pv.p.item.used_by.push('a table query');
          continue;
        }
        throw new Residue(`the query is built from ${p.text}`);
      }
      return { sql, params };
    }
    throw new Residue(`the query's SQL comes from ${v?.py || v?.k || 'a value the reader can\'t follow'}`);
  }
  queryFrame(sqlV, cx, conn, paramsV) {
    const { sql, params } = this.sqlText(sqlV, cx);
    let text = sql.trim().replace(/;\s*$/, '');
    const bound = [...params];
    // conn.query(sql, params={"r": region}) / read_sql(sql, con, params=...): the parameter's default runs the query
    if (paramsV?.k === 'dict') {
      for (const [k, x] of paramsV.map) {
        if (!(x?.k === 'widget' || x?.k === 'wbound')) { if (isLit(x)) { text = text.replace(new RegExp(`:${k}\\b|%\\(${k}\\)s`, 'g'), sqlLit(x.v)); continue; } throw new Residue(`query parameter ${k} isn't a widget or a constant`); }
        const pv = this.paramValue(x);
        if (pv.p.item.default === null || pv.p.item.default === undefined) throw new Residue(`query parameter ${k} comes from widget "${x.w.label}", which has no default to run the query with`);
        text = text.replace(new RegExp(`:${k}\\b|%\\(${k}\\)s`, 'g'), sqlLit(pv.p.item.default));
        bound.push(pv.p.item.name); pv.p.item.used_by.push('a table query');
      }
    } else if (paramsV && paramsV.k !== 'lit') throw new Residue('query parameters the reader can\'t follow');
    const label = (cx.fn ? cx.fn.replace(/^_+/, '').replace(/^(load|get|fetch|read|query|run)_/, '') : null) || cx.assignHint || 'query';
    const t = this.table(text, { conn, cx, label, params: bound });
    if (bound.length) this.gap(`table:${t.name}`, `Table ${t.name}: its query reads ${bound.map((b) => `parameter ${b}`).join(', ')} (a widget's value pasted into the SQL); the query is written with the default value. Make it a query parameter in the target so the control drives it.`, 'degraded', 'Bind the parameter in the target\'s query.');
    return this.frameOf(t);
  }

  // ---------------------------------------------------------------- calls
  callNode(node, cx, hint) {
    const fnNode = node.fn;
    const args = node.args.map((a) => this.evSafe(a, cx));
    for (const s of node.stars || []) { const v = this.tryEv(s.e1, cx); if (s.kind === '*' && (v?.k === 'list' || v?.k === 'tuple')) args.push(...v.items); }
    const kw = {};
    for (const [k, v] of Object.entries(node.kw)) kw[k] = this.evSafe(v, cx, k);
    for (const s of node.stars || []) { const v = this.tryEv(s.e1, cx); if (s.kind === '**' && v?.k === 'dict') for (const [k, x] of v.map) kw[k] = x; }
    const f = this.ev(fnNode, cx);
    const ccx = { ...cx, assignHint: hint };
    if (f?.k === 'mod') return this.lib(f.name, args, kw, ccx, node);
    if (f?.k === 'stns') return this.st(f.name, args, kw, { ...ccx, ...(f.layout.kind === 'column' ? { slot: f.layout } : {}), ...(f.layout.kind === 'tab' ? { page: f.layout.page } : {}), ...(f.layout.kind === 'sidebar' ? { sidebar: true } : {}) }, node);
    if (f?.k === 'method') return this.method(f.of, f.name, args, kw, ccx, node);
    if (f?.k === 'builtin') return this.builtin(f.name, args, kw, ccx, node);
    if (f?.k === 'fn' || f?.k === 'lambda') {
      // a page function given to st.Page is a page, not a call
      return this.call(f, args, kw, ccx, node);
    }
    if (f?.k === 'opaque') throw new Residue(f.why || `${f.py}() isn't something the reader can follow`);
    throw new Residue(`${srcOf(fnNode)}() isn't something the reader can follow`);
  }

  builtin(name, args, kw, cx, node) {
    const a = args[0];
    switch (name) {
      case 'len':
        if (a?.k === 'frame') return leaf('ROWS', { frame: a }, this.fixedConds(a), node.py, a);
        if (a?.k === 'list' || a?.k === 'tuple') return lit(a.items.length);
        if (a?.k === 'widget' && a.w.range) return lit(2);
        throw new Residue(`len() of ${a?.py || a?.k}`);
      case 'max': case 'min': {
        if (args.length === 1) { if (isRow(a)) throw new Residue(`${name}() over a column (use .${name}())`); throw new Residue(`${name}() of one value`); }
        if (args.every(isLit)) return lit(Math[name](...args.map((x) => x.v)));
        const vs = args.map((x) => (x.k === 'widget' || x.k === 'wbound' ? this.paramValue(x) : x));
        const ast = N.call(name === 'max' ? 'GREATEST' : 'LEAST', vs.map(astOf));
        if (vs.some(isRow)) return series(vs.find(isRow).frame, ast, 'number');
        return scalar(ast, { frame: vs.find((x) => x.frame)?.frame, notes: vs.flatMap((x) => x.notes || []), py: node.py });
      }
      case 'abs': return isLit(a) ? lit(Math.abs(a.v)) : valueMethod(a, 'abs', [], {});
      case 'round': return isLit(a) ? lit(Number(a.v.toFixed(args[1]?.v || 0))) : valueMethod(a, 'round', args.slice(1), {});
      case 'float': case 'int': case 'bool': return a?.k === 'opaque' ? a : (isLit(a) ? lit(name === 'bool' ? !!a.v : Number(a.v)) : a);
      case 'str': return isLit(a) ? lit(String(a.v)) : { k: 'opaque', py: node.py };
      case 'sorted': case 'list': case 'set': case 'tuple': return a?.k === 'tuple' && name === 'list' ? { k: 'list', items: a.items } : a || { k: 'list', items: [] };
      case 'zip': { const ls = args.map((x) => (x?.k === 'list' || x?.k === 'tuple' ? x.items : null)); if (ls.some((x) => !x)) return { k: 'opaque', py: node.py }; const n = Math.min(...ls.map((x) => x.length)); return { k: 'zip', items: Array.from({ length: n }, (_, i) => ({ k: 'tuple', items: ls.map((l) => l[i]) })) }; }
      case 'enumerate': { if (a?.k !== 'list' && a?.k !== 'tuple') return { k: 'opaque', py: node.py }; return { k: 'list', items: a.items.map((x, i) => ({ k: 'tuple', items: [lit(i), x] })) }; }
      case 'open': { const p = a?.k === 'path' ? a.p : isLit(a) ? String(a.v) : null; return this.fileValue(p, cx, node); }
      case 'isinstance': return lit(false);
      case 'print': return lit(null);
      case 'sum': throw new Residue('sum() over Python values');
      default: return { k: 'opaque', py: node.py, why: `${name}()` };
    }
  }

  fileValue(p, cx, node) {
    const rel = p && path.posix.normalize(String(p).replace(/\\/g, '/')).replace(/^(\.\/)+/, '');
    const hit = rel && (this.files.has(rel) ? rel : [...this.files.keys()].find((k) => k === rel || k.endsWith(`/${path.posix.basename(rel)}`) || k === path.posix.basename(rel)));
    if (hit) return { k: 'file', text: this.files.get(hit), name: hit };
    // the path is built in a way the reader can't follow: a .sql literal in the call
    const m = /["']([\w./-]+\.sql)["']/.exec(node.py || '');
    if (m) { const k = [...this.files.keys()].find((x) => x.endsWith(path.posix.basename(m[1]))); if (k) return { k: 'file', text: this.files.get(k), name: k }; }
    throw new Residue(`the file ${p || srcOf(node.args?.[0])} isn't in the app folder`);
  }

  fixedConds(f) { return f.conds.filter((c) => c.kind === 'fixed').map((c) => c.ast); }

  // library calls: streamlit, pandas, numpy, plotly express, altair, os.path, pathlib
  lib(name, args, kw, cx, node) {
    const n = name.replace(/^streamlit\./, 'st.').replace(/^pandas\./, 'pd.').replace(/^numpy\./, 'np.').replace(/^plotly\.express\./, 'px.').replace(/^altair\./, 'alt.').replace(/^plotly\.graph_objects\./, 'go.');
    if (n.startsWith('st.')) return this.st(n.slice(3), args, kw, cx, node);
    if (n.startsWith('px.')) return this.chartValue('px', n.slice(3), args, kw, node);
    if (n === 'alt.Chart') return { k: 'chart', lib: 'alt', data: args[0] ?? kw.data, enc: {}, py: node.py };
    if (/^alt\.(X|Y|Color|Size|Theta)$/.test(n)) return { k: 'altfield', field: args[0], kw };
    if (n.startsWith('go.')) return { k: 'opaque', py: node.py, why: 'a plotly graph_objects figure' };
    if (/^os\.path\.(join)$/.test(n) || n === 'pathlib.Path' || n === 'Path' || n === 'pathlib.Path.joinpath') {
      const parts = args.map((x) => (x?.k === 'path' ? x.p : isLit(x) ? String(x.v) : null));
      if (parts.some((x) => x === null)) return { k: 'opaque', py: node.py };
      return { k: 'path', p: path.posix.join(...parts) };
    }
    if (/^os\.path\.(dirname)$/.test(n)) return args[0]?.k === 'path' ? { k: 'path', p: path.posix.dirname(args[0].p) } : { k: 'opaque', py: node.py };
    if (/^os\.path\.(abspath|realpath|normpath)$/.test(n)) return args[0];
    if (/^os\.(getenv|environ\.get)$/.test(n)) return kw.default || args[1] || lit(null);
    if (/^snowflake\.snowpark\.context\.get_active_session$|get_active_session$/.test(n)) return { k: 'conn', name: 'snowflake', session: true };
    switch (n) {
      case 'pd.read_sql': case 'pd.read_sql_query': {
        const con = args[1] ?? kw.con;
        return this.queryFrame(args[0] ?? kw.sql, cx, con?.k === 'conn' ? con : { name: con?.k === 'conn' ? con.name : 'snowflake' }, kw.params);
      }
      case 'pd.read_csv': case 'pd.read_parquet': case 'pd.read_excel': throw new Residue(`${n}: the app reads a file, not the warehouse`);
      case 'pd.to_datetime': {
        const a = args[0];
        if (isRow(a)) { if (a.type === 'timestamp' || a.type === 'date') return { ...a, type: 'timestamp' }; if (kw.format) throw new Residue('pd.to_datetime with a format pattern'); return series(a.frame, N.cast(a.ast, 'TIMESTAMP'), 'timestamp', { name: a.name, notes: ['text read as a timestamp (pandas guesses the format)'] }); }
        if (isLit(a) && typeof a.v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(a.v)) return { k: 'lit', v: a.v, date: true };
        return a;
      }
      case 'pd.Timestamp': case 'pd.to_numeric': case 'np.datetime64': return args[0];
      case 'pd.Series': return args[0];
      case 'pd.DataFrame': throw new Residue('a dataframe built in Python');
      case 'pd.concat': throw new Residue('pd.concat (rows of several dataframes)');
      case 'pd.Grouper': return { k: 'grouper', key: kw.key, freq: kw.freq };
      case 'pd.isna': case 'pd.isnull': return isRow(args[0]) ? valueMethod(args[0], 'isna', [], {}) : lit(false);
      case 'pd.notna': case 'pd.notnull': return isRow(args[0]) ? valueMethod(args[0], 'notna', [], {}) : lit(true);
      case 'np.where': return choose([[this.condOf(args[0]), args[1]]], args[2]);
      case 'np.select': {
        const cs = args[0]?.items; const vs = args[1]?.items;
        if (!cs || !vs) throw new Residue('np.select with computed lists');
        return choose(cs.map((c, i) => [this.condOf(c), vs[i]]), args[2] ?? kw.default ?? lit(0));
      }
      case 'np.round': return valueMethod(args[0], 'round', args.slice(1), kw);
      case 'np.abs': return valueMethod(args[0], 'abs', [], {});
      case 'np.log': return { ...args[0], ast: N.call('LN', [astOf(args[0])]) };
      case 'np.sqrt': return { ...args[0], ast: N.call('SQRT', [astOf(args[0])]) };
      case 'np.nan': return lit(null);
      default:
        if (/^np\.(sum|mean|median|min|max|std|var|size)$/.test(n)) return { k: 'aggfn', fn: n.slice(3) };
        throw new Residue(`${n}()`);
    }
  }
  condOf(v) { if (isRow(v) || isScalar(v)) { if (v.ctl?.length) throw new Residue('a widget selection inside np.where'); return v; } throw new Residue('a condition the reader can\'t express'); }

  // ---------------------------------------------------------------- methods on values
  method(o, name, args, kw, cx, node) {
    switch (o.k) {
      case 'frame': return this.frameMethod(o, name, args, kw, cx, node);
      case 'agg': return this.aggMethod(o, name, args, kw, cx, node);
      case 'groupby': return this.groupMethod(o, name, args, kw, cx, node);
      case 'series': return this.seriesMethod(o, name, args, kw, cx, node);
      case 'scalar': return this.scalarMethod(o, name, args, kw, cx, node);
      case 'acc':
        if (o.kind === 'str') return { ...strMethod(o.of, name, args.map((x) => (x?.k === 'widget' || x?.k === 'wbound' ? this.paramValue(x) : x)), kw), py: node.py };
        return { ...dtMember(o.of, name, args), py: node.py };
      case 'conn':
        if (name === 'query' || name === 'sql' || name === 'execute') return this.queryFrame(args[0] ?? kw.sql, cx, o, kw.params);
        if (name === 'table') { const tn = isLit(args[0]) ? args[0].v : null; if (!tn) throw new Residue('session.table of a computed name'); return this.queryFrame(lit(`SELECT * FROM ${tn}`), { ...cx, assignHint: cx.assignHint || String(tn).split('.').pop().toLowerCase() }, o); }
        if (name === 'session') return { ...o, session: true };
        if (name === 'cursor') return o;
        throw new Residue(`connection.${name}()`);
      case 'session':
        if (name === 'get' || name === 'pop') return this.session.get(String(args[0]?.v)) ?? args[1] ?? lit(null);
        if (name === 'setdefault') { if (!this.session.has(String(args[0]?.v))) this.setSession(args[0]?.v, args[1]); return this.session.get(String(args[0]?.v)); }
        return { k: 'opaque', py: node.py };
      case 'file': if (name === 'read' || name === 'read_text') return lit(o.text); throw new Residue(`file.${name}()`);
      case 'path':
        if (name === 'read_text') return this.fileValue(o.p, cx, node).text !== undefined ? lit(this.fileValue(o.p, cx, node).text) : null;
        if (name === 'joinpath') return { k: 'path', p: path.posix.join(o.p, ...args.map((x) => (x.k === 'path' ? x.p : String(x.v)))) };
        if (name === 'resolve' || name === 'absolute') return o;
        throw new Residue(`path.${name}()`);
      case 'options':
        if (['tolist', 'dropna', 'unique', 'to_list', 'sort_values'].includes(name)) return o;
        throw new Residue(`${name}() of a column's values`);
      case 'chart': return this.chartMethod(o, name, args, kw, node);
      case 'dict': if (name === 'get') return o.map.get(String(args[0]?.v)) ?? args[1] ?? lit(null); if (name === 'items') return { k: 'list', items: [...o.map].map(([k, v]) => ({ k: 'tuple', items: [lit(o.keys.get(k)), v] })) }; throw new Residue(`dict.${name}()`);
      case 'lit':
        if (typeof o.v === 'string' && name === 'format') throw new Residue('str.format()');
        if (typeof o.v === 'string' && ['strip', 'lower', 'upper'].includes(name)) return lit(o.v[name === 'strip' ? 'trim' : name === 'lower' ? 'toLowerCase' : 'toUpperCase']());
        return { k: 'opaque', py: node.py };
      case 'widget': return { k: 'opaque', py: node.py, why: `widget "${o.w.label}".${name}()` };
      case 'list': return name === 'copy' ? o : { k: 'opaque', py: node.py };
      case 'loc': case 'columns': return { k: 'opaque', py: node.py };
      default: return { k: 'opaque', py: node.py, why: `${o.py || o.k}.${name}()` };
    }
  }

  frameMethod(f, name, args, kw, cx, node) {
    const same = () => ({ ...f, cols: new Map(f.cols), conds: [...f.conds], py: node.py });
    switch (name) {
      case 'copy': case 'reset_index': case 'to_pandas': case 'infer_objects': case 'convert_dtypes': return same();
      case 'sort_values': { if ((args[0] ?? kw.by)?.k === 'widget') { const w = (args[0] ?? kw.by).w; w.used = true; this.gap(`widget:${w.label}`, `${w.page.name}: the rows are sorted by the column the "${w.label}" ${w.kind} picks; the choice of sort column isn't migrated.`, 'cosmetic', 'Let people sort the table in the target.'); return same(); } const by = this.names(args[0] ?? kw.by); const asc = kw.ascending; return { ...same(), sort: by.map((c, i) => ({ col: c, dir: isLit(asc) ? (asc.v ? 'asc' : 'desc') : asc?.k === 'list' && isLit(asc.items[i]) && !asc.items[i].v ? 'desc' : 'asc' })) }; }
      case 'head': case 'tail': return { ...same(), head: { n: isLit(args[0]) ? args[0].v : 5, tail: name === 'tail' } };
      case 'dropna': {
        const sub = kw.subset ? this.names(kw.subset) : null;
        if (!sub) throw new Residue('dropna() over every column');
        let g = same();
        for (const c of sub) g = this.filterFrame(g, series(f, N.isnull(N.ref(this.colInfo(f, c).ref), true), 'boolean'), cx, node);
        return g;
      }
      case 'query': {
        const q = isLit(args[0]) ? String(args[0].v) : null;
        if (!q) throw new Residue('query() with a computed string');
        const env = new Map(cx.env);
        let text = q.replace(/@(\w+)/g, (_, v) => `__at_${v}`);
        for (const [k, v] of cx.env) env.set(`__at_${k}`, v);
        for (const c of f.cols.keys()) if (/^\w+$/.test(c)) env.set(c, this.column(f, c, { py: c }));
        text = text.replace(/`([^`]+)`/g, (_, c) => { const id = `__col_${slug(c).replace(/-/g, '_')}`; env.set(id, this.column(f, c, { py: c })); return id; });
        const cond = this.ev(parseExpr(text), { ...cx, env });
        if (!isRow(cond)) throw new Residue(`query("${q}") isn't a row condition`);
        return this.filterFrame(f, cond, cx, node);
      }
      case 'assign': {
        let g = same();
        for (const [k, v] of Object.entries(kw)) {
          const val = v?.k === 'lambda' ? this.callLambda(v, [g]) : v;
          this.deriveColumn(g, k, val, cx, { value: { py: `${k}=${val?.py || ''}` }, line: cx.line });
        }
        return g;
      }
      case 'groupby': return this.groupby(f, args[0] ?? kw.by, kw, cx, node);
      case 'pivot_table': return this.pivot(f, args, kw, cx, node);
      case 'rename': {
        const m = kw.columns;
        if (m?.k === 'dict') { const cols = new Map(); for (const [k, v] of f.cols) cols.set(m.map.has(k) && isLit(m.map.get(k)) ? String(m.map.get(k).v) : k, v); return { ...same(), cols, renamed: true }; }
        if (m?.k === 'mod' || m?.k === 'opaque') throw new Residue('renaming columns with a function');
        return same();
      }
      case 'merge': return this.merge(f, args[0] ?? kw.right, kw, cx, node);
      case 'set_index': return same();
      case 'drop': return same();
      case 'nlargest': case 'nsmallest': throw new Residue(`${name}() over rows (not groups)`);
      case 'apply': {
        if (!(isLit(kw.axis) && kw.axis.v === 1)) throw new Residue('apply() over columns');
        const fnv = args[0];
        const row = { k: 'frame', ...f, rowView: true };
        return this.call(fnv, [row], {}, cx, node);
      }
      case 'value_counts': {
        const cols = this.names(args[0] ?? kw.subset);
        return this.groupby(f, { k: 'list', items: cols.map(lit) }, {}, cx, node, 'size');
      }
      case 'to_csv': case 'to_dict': case 'to_json': case 'to_excel': return { k: 'opaque', py: node.py, why: `${name}()` };
      case 'filter': {
        // Snowpark: df.filter("SQL") / df.filter(col("X") > 1)
        if (isLit(args[0]) && typeof args[0].v === 'string') return this.filterFrame(f, this.sqlCond(f, args[0].v), cx, node);
        if (isRow(args[0])) return this.filterFrame(f, args[0], cx, node);
        throw new Residue('filter() the reader can\'t follow');
      }
      case 'where': return isRow(args[0]) ? this.filterFrame(f, args[0], cx, node) : (() => { throw new Residue('where()'); })();
      case 'sum': case 'mean': case 'count': case 'max': case 'min': throw new Residue(`${name}() over every column of a dataframe`);
      default: throw new Residue(`dataframe.${name}()`);
    }
  }

  // a SQL condition string over a frame's columns (Snowpark filter("...")): lowered with the Looker reader's SQL lowering
  sqlCond(f, sqlText) {
    // column names (bare or "quoted") -> ${column} references; string literals, keywords and function names stay
    const KW = /^(and|or|not|in|is|null|like|ilike|between|true|false|case|when|then|else|end|as|date|timestamp|interval|distinct)$/i;
    const find = (n, quoted) => [...f.cols.keys()].find((c) => c === n) || (!quoted && [...f.cols.keys()].find((c) => c.toUpperCase() === n.toUpperCase())) || (f.t.open ? (quoted ? n : n.toUpperCase()) : null);
    let text = ''; let i = 0; const s = String(sqlText);
    while (i < s.length) {
      const c = s[i];
      if (c === "'") { let j = i + 1; while (j < s.length && !(s[j] === "'" && s[j + 1] !== "'")) j += s[j] === "'" ? 2 : 1; text += s.slice(i, j + 1); i = j + 1; continue; }
      const q = /^"([^"]+)"/.exec(s.slice(i));
      if (q) { const n = find(q[1], true); if (!n) throw new Residue(`column ${q[1]} isn't in ${f.t.name}`); text += `\${${n}}`; i += q[0].length; continue; }
      const m = /^[A-Za-z_][\w$]*/.exec(s.slice(i));
      if (m) {
        const after = s.slice(i + m[0].length);
        if (KW.test(m[0]) || /^\s*\(/.test(after)) text += m[0];
        else { const n = find(m[0], false); if (!n) throw new Residue(`column ${m[0]} isn't in ${f.t.name}`); text += `\${${n}}`; }
        i += m[0].length; continue;
      }
      text += c; i++;
    }
    const ast = lowerSql(text, { dialect: this.dialectOpt || 'snowflake', mode: 'row', ref: (n) => N.ref(this.colInfo(f, n).ref), tableCol: () => { throw new Residue('${TABLE}'); } });
    return series(f, ast, 'boolean', { cond: true, py: sqlText });
  }

  names(v) {
    if (isLit(v)) return [String(v.v)];
    if (v?.k === 'list' || v?.k === 'tuple') return v.items.map((x) => { if (!isLit(x)) throw new Residue('a column list with computed names'); return String(x.v); });
    if (v?.k === 'widget') { v.w.used = true; throw new Residue(`sorted by the column widget "${v.w.label}" picks`); }
    throw new Residue(`a column list the reader can't follow (${v?.py || v?.k})`);
  }

  // groupby keys -> [{ name, ref, type }]
  groupby(f, by, kw, cx, node, sizeOnly) {
    const keys = [];
    const items = by?.k === 'list' || by?.k === 'tuple' ? by.items : [by];
    for (const k of items) {
      if (isLit(k)) { const c = this.colInfo(f, String(k.v)); keys.push({ name: String(k.v), ref: c.ref, type: c.type }); continue; }
      if (isRow(k)) {
        if (k.frame.t !== f.t) throw new Residue('grouped by a column of another table');
        if (k.ast.t === 'ref') { keys.push({ name: k.name || k.ast.name.split('.').pop(), ref: k.ast.name, type: k.type }); continue; }
        // a computed key (df["d"].dt.to_period("W").dt.start_time): a hidden field named after its source column
        const nm = k.name || 'key';
        const unit = k.ast.t === 'call' && k.ast.fn === 'DATE_TRUNC' ? k.ast.args[0].v : null;
        const rec = this.calcField(f.t, unit ? `${nm} (${unit})` : `${nm} (group)`, k.ast, k.type || 'text', k.py || node.py, `${cx.file}:${cx.line}`, k.notes || []);
        keys.push({ name: nm, ref: `${f.t.name}.${rec.name}`, type: k.type });
        continue;
      }
      if (k?.k === 'grouper') {
        const key = String(k.key?.v ?? ''); const fr = String(k.freq?.v ?? '');
        const s = dtMember(this.column(f, key, node), 'to_period', [lit(fr)]);
        const rec = this.calcField(f.t, `${key} (${s.period})`, N.call('DATE_TRUNC', [N.str(s.period), s.base]), 'timestamp', node.py, `${cx.file}:${cx.line}`);
        keys.push({ name: key, ref: `${f.t.name}.${rec.name}`, type: 'timestamp' });
        continue;
      }
      throw new Residue(`grouped by ${k?.py || k?.k}`);
    }
    const g = { k: 'groupby', frame: f, keys, dropna: !(isLit(kw.dropna) && kw.dropna.v === false), sel: null, py: node.py };
    if (sizeOnly) return this.groupMethod(g, 'size', [], {}, cx, node, 'count');
    return g;
  }

  // the group frame: the same rows; its own fixed conditions belong to the visual, not to each metric
  gframe(g) { return { ...g.frame, conds: [] }; }

  groupMethod(g, name, args, kw, cx, node, sizeName) {
    const mkAgg = (cols) => {
      const all = new Map(g.keys.map((k) => [k.name, { kind: 'dim', ref: k.ref, type: k.type }]));
      for (const [k, v] of cols) all.set(k, v);
      return { k: 'agg', base: g.frame, dims: g.keys.map((k) => k.name), cols: all, dropna: g.dropna, sort: [], py: node.py };
    };
    const gf = this.gframe(g);
    const red = (col, fn, py) => {
      if (fn === 'ROWS') return leaf('ROWS', { frame: gf }, [], py, gf);
      return leaf(fn, this.column(gf, col, { py: col }), [], py);
    };
    const fnOf = (v) => {
      if (isLit(v) && AGG[String(v.v)]) return AGG[String(v.v)];
      if (v?.k === 'aggfn' && AGG[v.fn]) return AGG[v.fn];
      if (v?.k === 'mod' && AGG[v.name.split('.').pop()]) return AGG[v.name.split('.').pop()];
      return null;
    };
    if (AGG[name] && name !== 'len') {
      const fn = AGG[name];
      if (fn === 'ROWS') return mkAgg([[sizeName || 'size', { kind: 'metric', s: { ...red(null, 'ROWS', node.py), hint: sizeName || 'size' } }]]);
      const sel = g.sel || [];
      if (!sel.length) throw new Residue(`groupby().${name}() over every column`);
      return mkAgg(sel.map((c) => [c, { kind: 'metric', s: red(c, fn, `${g.py}.${name}()`) }]));
    }
    if (name === 'agg' || name === 'aggregate') {
      const cols = [];
      const one = args[0];
      if (Object.keys(kw).length) {
        for (const [k, v] of Object.entries(kw)) {
          let s;
          try {
            if (v?.k === 'tuple' && v.items.length === 2) {
              const col = String(v.items[0].v); const fn = fnOf(v.items[1]);
              if (!fn) throw new Residue(`aggregation ${v.items[1].py || v.items[1].v} of ${col}`);
              s = red(col, fn, `${k}=("${col}", ${isLit(v.items[1]) ? `"${v.items[1].v}"` : v.items[1].py || '?'})`);
            } else if (g.sel?.length === 1 && fnOf(v)) s = red(g.sel[0], fnOf(v), `${k}=${v.py || v.v}`);
            else throw new Residue(`aggregation ${k}=${v?.py || v?.k}`);
          } catch (e) { if (!(e instanceof Residue)) throw e; s = { k: 'opaque', py: `${k}=${v?.py || ''}`, why: e.message }; }
          cols.push([k, { kind: 'metric', s: s.k === 'opaque' ? s : { ...s, hint: k } }]);
        }
        return mkAgg(cols);
      }
      if (one?.k === 'dict') {
        for (const [col, v] of one.map) {
          const fns = v?.k === 'list' ? v.items : [v];
          for (const fv of fns) { const fn = fnOf(fv); cols.push([fns.length > 1 ? `${col}_${fv.v}` : col, { kind: 'metric', s: fn ? red(col, fn, `{"${col}": "${fv.v}"}`) : { k: 'opaque', py: `${col}: ${fv?.py || fv?.v}`, why: `aggregation ${fv?.py || fv?.v}` } }]); }
        }
        return mkAgg(cols);
      }
      const fn = fnOf(one);
      if (fn && g.sel?.length) return mkAgg(g.sel.map((c) => [c, { kind: 'metric', s: red(c, fn, node.py) }]));
      if (one?.k === 'list' && g.sel?.length === 1) { for (const fv of one.items) { const f2 = fnOf(fv); cols.push([String(fv.v), { kind: 'metric', s: f2 ? red(g.sel[0], f2, node.py) : { k: 'opaque', py: node.py, why: `aggregation ${fv.v}` } }]); } return mkAgg(cols); }
      throw new Residue(`agg(${one?.py || ''})`);
    }
    if (name === 'apply') {
      const fnv = args[0];
      const out = this.call(fnv, [gf], {}, cx, node);
      if (out?.k === 'dict') return mkAgg([...out.map].map(([k, v]) => [k, { kind: 'metric', s: isScalar(v) ? { ...v, hint: k } : { k: 'opaque', py: v?.py || k, why: v?.why || `${k} isn't an aggregate` } }]));
      if (isScalar(out)) return mkAgg([[sizeName || 0, { kind: 'metric', s: out }]]);
      throw new Residue('groupby().apply() returning rows');
    }
    if (name === 'size' || name === 'count') {
      if (name === 'count' && g.sel?.length) return mkAgg(g.sel.map((c) => [c, { kind: 'metric', s: red(c, 'COUNT', node.py) }]));
      return mkAgg([[sizeName || 'size', { kind: 'metric', s: { ...red(null, 'ROWS', node.py), hint: 'count' } }]]);
    }
    if (['cumsum', 'rank', 'shift', 'diff', 'pct_change', 'transform', 'fillna', 'first', 'last', 'nth'].includes(name)) throw new Residue(`groupby().${name}()`);
    throw new Residue(`groupby().${name}()`);
  }

  pivot(f, args, kw, cx, node) {
    const rows = this.names(kw.index ?? args[1] ?? kw.rows);
    const cols = kw.columns ? this.names(kw.columns) : [];
    const vals = this.names(kw.values ?? args[0]);
    const af = kw.aggfunc;
    const fn = af ? (isLit(af) ? AGG[String(af.v)] : af.k === 'aggfn' ? AGG[af.fn] : null) : 'AVG';
    if (!fn) throw new Residue(`pivot_table aggfunc ${af?.py || af?.v}`);
    const g = this.groupby(f, { k: 'list', items: [...rows, ...cols].map(lit) }, {}, cx, node);
    const a = this.groupMethod({ ...g, sel: vals }, Object.keys(AGG).find((k) => AGG[k] === fn), [], {}, cx, node);
    return { ...a, pivot: cols };
  }

  // df.merge(other, on=...): a relationship; the other side's columns join the grouped table
  merge(f, other, kw, cx, node) {
    const on = this.names(kw.on ?? kw.left_on);
    const how = isLit(kw.how) ? kw.how.v : 'inner';
    if (other?.k !== 'frame') throw new Residue('merge with a dataframe the reader can\'t follow');
    if (f.t === other.t) throw new Residue('a self-merge');
    const rcols = kw.right_on ? this.names(kw.right_on) : on;
    const fromRefs = rcols.map((c) => this.colInfo(other, c).ref);
    const toRefs = on.map((c) => this.colInfo(f, c).ref);
    const key = JSON.stringify([fromRefs, toRefs]);
    if (!this.relationships.some((r) => JSON.stringify([[r.from].flat(), [r.to].flat()]) === key)) {
      this.relationships.push({ from: fromRefs.length === 1 ? fromRefs[0] : fromRefs, to: toRefs.length === 1 ? toRefs[0] : toRefs, cardinality: 'many_to_many', join: how === 'left' ? 'left' : how === 'outer' ? 'full' : 'inner', active: true, english: `${other.t.name} rows match ${f.t.name} rows on ${on.join(', ')} (the app's merge, how="${how}").` });
      this.note(`${cx.file}:${cx.line}: ${f.t.name} and ${other.t.name} are related on ${on.join(', ')} as many-to-many (the app merges them in pandas); if ${other.t.name} has one row per ${on.join(', ')} after its own filter, make it many-to-one.`);
    }
    return { k: 'merged', left: f, right: other, on, how, py: node.py };
  }

  aggMethod(a, name, args, kw, cx, node) {
    const same = (x = {}) => ({ ...a, cols: new Map(a.cols), py: node.py, ...x });
    switch (name) {
      case 'reset_index': { if (isLit(kw.name) && a.cols.has(0)) { const cols = new Map(a.cols); cols.set(String(kw.name.v), cols.get(0)); cols.delete(0); return same({ cols }); } return same(); }
      case 'copy': case 'round': case 'to_frame': case 'set_index': case 'dropna': return same();
      case 'fillna': this.note(`${a.py?.slice(0, 60) || 'a grouped table'}: fillna() on the grouped values isn't applied (empty groups stay empty).`); return same();
      case 'sort_values': {
        const by = this.names(args[0] ?? kw.by); const asc = kw.ascending;
        return same({ sort: by.map((c, i) => ({ col: c, dir: isLit(asc) ? (asc.v ? 'asc' : 'desc') : asc?.k === 'list' && isLit(asc.items[i]) && !asc.items[i].v ? 'desc' : 'asc' })) });
      }
      case 'head': case 'nlargest': case 'nsmallest': case 'tail': {
        const n = isLit(args[0] ?? kw.n) ? (args[0] ?? kw.n).v : 5;
        if (name === 'head' || name === 'tail') {
          const s = a.sort?.[0];
          if (!s || !a.cols.get(s.col) || a.cols.get(s.col).kind !== 'metric') throw new Residue(`${name}(${n}) of groups not sorted by a value`);
          return same({ top: { n, by: s.col, dir: name === 'tail' ? (s.dir === 'desc' ? 'asc' : 'desc') : s.dir } });
        }
        const by = String((args[1] ?? kw.columns)?.v ?? '');
        if (!a.cols.has(by)) throw new Residue(`${name} by ${by}`);
        return same({ top: { n, by, dir: name === 'nlargest' ? 'desc' : 'asc' }, sort: [{ col: by, dir: name === 'nlargest' ? 'desc' : 'asc' }] });
      }
      case 'rename': {
        const m = kw.columns; if (m?.k !== 'dict') return same();
        const cols = new Map(); for (const [k, v] of a.cols) cols.set(m.map.has(String(k)) && isLit(m.map.get(String(k))) ? String(m.map.get(String(k)).v) : k, v);
        const rn = (d) => (m.map.has(String(d)) && isLit(m.map.get(String(d))) ? String(m.map.get(String(d)).v) : d);
        return same({ cols, dims: a.dims.map(rn), sort: (a.sort || []).map((s) => ({ ...s, col: rn(s.col) })), ...(a.top ? { top: { ...a.top, by: rn(a.top.by) } } : {}), pivot: a.pivot?.map(rn) });
      }
      case 'assign': {
        const g = same();
        for (const [k, v] of Object.entries(kw)) this.aggColumn(g, k, v?.k === 'lambda' ? this.evSafeFn(() => this.callLambda(v, [g])) : v, cx, { value: { py: `${k}=${v?.py || ''}` }, line: cx.line });
        return g;
      }
      case 'merge': {
        const other = args[0] ?? kw.right;
        const m = this.merge(a.base, other, kw, cx, node);
        const g = same();
        for (const [k, c] of m.right.cols) if (!g.cols.has(k)) g.cols.set(k, { kind: 'metric', s: { ...leaf('SUM', series(m.right, N.ref(c.ref), c.type, { name: k }), this.fixedConds(m.right), `${k} (merged from ${m.right.t.name})`, m.right), hint: k, merged: true } });
        g.merged = m;
        return g;
      }
      case 'query': {
        const q = isLit(args[0]) ? String(args[0].v) : null;
        if (!q) throw new Residue('query() with a computed string');
        const env = new Map(cx.env);
        for (const k of a.cols.keys()) if (/^\w+$/.test(String(k))) { try { env.set(String(k), this.aggCol(a, String(k))); } catch { /* skipped */ } }
        const c = this.ev(parseExpr(q.replace(/@(\w+)/g, '$1')), { ...cx, env });
        return this.aggFilter(a, c, node);
      }
      case 'pivot': case 'pivot_table': case 'melt': case 'unstack': case 'stack': throw new Residue(`${name}() of a grouped table`);
      case 'apply': throw new Residue('apply() over a grouped table');
      default: throw new Residue(`grouped table .${name}()`);
    }
  }
  evSafeFn(f) { try { return f(); } catch (e) { if (!(e instanceof Residue)) throw e; return { k: 'opaque', why: e.message }; } }

  // a condition over a grouped table's values: a filter on the metric (HAVING)
  aggFilter(a, c, node) {
    if (!isScalar(c) || !c.ast) throw new Residue('grouped rows picked by a condition the reader can\'t express');
    return { ...a, cols: new Map(a.cols), having: [...(a.having || []), c], py: node.py };
  }

  // agg["x"] = <aggregate expression> (a new value column of the grouped table)
  aggColumn(a, name, v, cx, st) {
    if (isRow(v) && v.dimOf === a) { a.cols.set(name, { kind: 'dim', ref: v.ast.name || null, type: v.type }); if (v.ast.t !== 'ref') throw new Residue(`a computed grouping column ${name}`); return; }
    if (isScalar(v) || v?.k === 'opaque') { a.cols.set(name, { kind: 'metric', s: v.k === 'opaque' ? { ...v, py: srcOf(st.value) || v.py } : { ...v, hint: name, py: srcOf(st.value) || v.py } }); return; }
    if (isLit(v)) throw new Residue(`a constant column ${name}`);
    throw new Residue(`column ${name} of a grouped table from ${v?.py || v?.k}`);
  }

  seriesMethod(s, name, args, kw, cx, node) {
    if (AGG[name] && name !== 'len' && name !== 'size') {
      if (s.ctl?.length) throw new Residue('an aggregate of a widget selection');
      const conds = this.fixedConds(s.frame);
      return { ...leaf(AGG[name], s, s.frame.group ? [] : conds, node.py, s.frame), hint: null };
    }
    if (name === 'size') return leaf('ROWS', { frame: s.frame }, this.fixedConds(s.frame), node.py, s.frame);
    // a column's distinct values (widget options); dropna / sort keep the column
    if (name === 'dropna' || name === 'sort_values') return { ...s, py: node.py };
    if (['unique', 'tolist', 'to_list', 'drop_duplicates'].includes(name)) {
      if (s.ast?.t === 'ref') return { k: 'options', frame: s.frame, ref: s.ast.name, col: s.name, py: node.py };
      throw new Residue(`the values of ${s.py}`);
    }
    if (name === 'value_counts') return this.groupby(s.frame, s.ast.t === 'ref' ? lit(s.name) : s, {}, cx, node, 'count');
    if (name === 'apply' || (name === 'map' && (args[0]?.k === 'fn' || args[0]?.k === 'lambda'))) return this.call(args[0], [s], {}, cx, node);
    if (name === 'isin') {
      const v = args[0];
      if (v?.k === 'widget') return this.widgetCond(s, v, 'in', cx);
      // x.isin(x.unique()): every row
      if (v?.k === 'options' && v.ref === s.ast?.name) return series(s.frame, N.bool(true), 'boolean', { cond: true });
      if (v?.k === 'options') throw new Residue('isin over the values of another column');
    }
    if (['cumsum', 'rank', 'diff', 'pct_change', 'shift'].includes(name)) throw new Residue(`${name}() of rows (a running calculation over the app's rows)`);
    const r = valueMethod(s, name, args, kw);
    if (r) return { ...r, py: node.py };
    throw new Residue(`column.${name}()`);
  }

  scalarMethod(s, name, args, kw, cx, node) {
    if (['cumsum', 'rank', 'diff', 'pct_change', 'shift'].includes(name)) return { ...windowOf(s, name, args, kw), py: node.py, hint: s.hint };
    if (name === 'apply' || name === 'map') return this.call(args[0], [s], {}, cx, node);
    if (name === 'item' || name === 'iloc') return s;
    const r = valueMethod(s, name, args, kw);
    if (r) return { ...r, py: node.py, hint: s.hint, agg: s.agg };
    throw new Residue(`${name}() of an aggregate`);
  }

  // ---------------------------------------------------------------- streamlit
  st(name, args, kw, cx, node) {
    const parts = name.split('.');
    if (parts[0] === 'sidebar') return this.st(parts.slice(1).join('.'), args, kw, { ...cx, sidebar: true }, node);
    const fn = parts[parts.length - 1];
    if (parts[0] === 'session_state') {
      if (fn === 'get') return this.session.get(String(args[0]?.v)) ?? args[1] ?? lit(null);
      if (fn === 'setdefault') { if (!this.session.has(String(args[0]?.v))) this.setSession(args[0]?.v, args[1]); return this.session.get(String(args[0]?.v)); }
      return { k: 'opaque', py: node.py };
    }
    if (parts[0] === 'column_config') return { k: 'opaque', py: node.py };
    if (name === 'connection' || name === 'experimental_connection') return { k: 'conn', name: isLit(args[0]) ? String(args[0].v) : 'snowflake' };
    if (WIDGETS.has(fn)) return this.widget(fn, args, kw, cx, node);
    switch (fn) {
      case 'columns': {
        const spec = args[0] ?? kw.spec;
        const weights = isLit(spec) ? Array(Number(spec.v)).fill(1) : spec?.k === 'list' ? spec.items.map((x) => Number(x.v) || 1) : [1];
        const grp = { id: hash(cx.file, cx.line, this.charts++), weights, page: cx.page };
        return { k: 'list', items: weights.map((_, i) => ({ k: 'layout', kind: 'column', grp, idx: i })) };
      }
      case 'tabs': {
        const labels = (args[0]?.items || []).map((x) => String(x.v ?? 'Tab'));
        return { k: 'list', items: labels.map((l) => ({ k: 'layout', kind: 'tab', page: this.page(cx.page.name === this.appTitle || this.pages.length > 1 ? `${cx.page.name}: ${l}` : l, `${cx.file}#${l}`) })) };
      }
      case 'container': case 'expander': case 'popover': case 'form': case 'spinner': case 'status': case 'empty': case 'chat_message': return { k: 'layout', kind: 'container' };
      case 'sidebar': return { k: 'layout', kind: 'sidebar' };
      case 'navigation': {
        const ps = args[0]?.k === 'list' ? args[0].items : args[0]?.k === 'dict' ? [...args[0].map.values()].flatMap((x) => x.items || []) : [];
        for (const p of ps) if (p?.k === 'page') this.navPages.push(p);
        return lit(null);
      }
      case 'Page': {
        const a = args[0] ?? kw.page;
        if (a?.k === 'fn') return { k: 'page', fn: a, title: String(kw.title?.v ?? pretty(a.def.name)) };
        const file = isLit(a) ? String(a.v) : a?.k === 'path' ? a.p : null;
        return { k: 'page', file, title: String(kw.title?.v ?? (file ? path.basename(file, '.py').replace(/^\d+[_\s-]*/, '').replace(/_/g, ' ') : 'Page')) };
      }
      case 'title': case 'header': case 'subheader': case 'markdown': case 'write': case 'caption': case 'text':
        return this.text(fn, args, kw, cx, node);
      case 'metric': return this.metricVisual(args, kw, cx, node);
      case 'bar_chart': case 'line_chart': case 'area_chart': case 'scatter_chart': return this.stChart(fn, args, kw, cx, node);
      case 'plotly_chart': case 'altair_chart': case 'vega_lite_chart': {
        const ch = args[0] ?? kw.figure_or_data ?? kw.altair_chart ?? kw.figure;
        if (fn === 'vega_lite_chart') return this.vegaLite(args[0], args[1] ?? kw.spec, cx, node);
        if (ch?.k !== 'chart') { this.gap(`visual:${cx.page.name}/${cx.line}`, `${cx.page.name}: the ${fn.replace('_', ' ')} at ${cx.file}:${cx.line} (${ch?.why || ch?.py?.slice(0, 80) || 'a figure the reader can\'t follow'}) isn't migrated.`, 'degraded', 'Rebuild the visual by hand.'); return lit(null); }
        return this.drawChart(ch, cx, node);
      }
      case 'dataframe': case 'table': case 'data_editor': return this.tableVisual(args[0] ?? kw.data, cx, node);
      case 'progress': return this.progress(args, kw, cx, node);
      case 'map': case 'pydeck_chart': case 'pyplot': case 'bokeh_chart': case 'graphviz_chart': case 'image': case 'audio': case 'video': case 'file_uploader': case 'camera_input': case 'chat_input': case 'download_button': case 'map_chart': {
        const sev = ['download_button', 'image', 'file_uploader'].includes(fn) ? 'cosmetic' : 'degraded';
        this.gap(`visual:${cx.page.name}/${fn}/${cx.line}`, `${cx.page.name}: st.${fn} at ${cx.file}:${cx.line} has no neutral visual; it isn't migrated.`, sev, 'Rebuild it in the target if it matters.');
        return lit(null);
      }
      default:
        if (SKIP_ST.has(fn)) { if (fn === 'stop') return lit(null); return fn === 'button' || fn === 'form_submit_button' ? { k: 'opaque', py: node.py, why: 'a button' } : lit(null); }
        if (/^cache/.test(fn)) return { k: 'opaque', py: node.py };
        return { k: 'opaque', py: node.py, why: `st.${name}` };
    }
  }

  widget(kind, args, kw, cx, node) {
    const key = `${cx.file}:${node.s}:${cx.line}:${kind}`;
    if (this.widgets.has(key)) return { k: 'widget', w: this.widgets.get(key) };
    const label = isLit(args[0] ?? kw.label) ? String((args[0] ?? kw.label).v) : kind;
    const w = { id: `w-${hash(key)}`, kind, label, file: cx.file, line: cx.line, page: cx.page, used: false, sidebar: !!cx.sidebar };
    const optV = ['multiselect', 'selectbox', 'radio', 'select_slider', 'pills', 'segmented_control'].includes(kind) ? (kw.options ?? args[1]) : null;
    if (optV) {
      w.optV = optV;
      const items = optV.k === 'list' || optV.k === 'tuple' ? optV.items : optV.k === 'options' ? optV.extra || [] : [];
      w.opts = items.filter(isLit).map((x) => x.v);
      if (optV.k === 'options') w.optsFrom = optV.ref;
      if (optV.k === 'options' || optV.k === 'list' || optV.k === 'tuple') { /* fine */ }
    }
    if (kind === 'multiselect' || (kind === 'pills' && isLit(kw.selection_mode) && kw.selection_mode.v === 'multi')) w.multi = true;
    if (kind === 'multiselect') { const d = kw.default ?? args[2]; w.def = d; }
    else if (['selectbox', 'radio'].includes(kind)) { const i = isLit(kw.index) ? kw.index.v : 0; w.def = optV?.k === 'list' && optV.items[i] ? optV.items[i] : null; }
    else if (kind === 'slider' || kind === 'number_input' || kind === 'select_slider') {
      const g = (i, k) => (kw[k] ?? args[i]);
      const mn = g(1, 'min_value'); const mx = g(2, 'max_value'); const v = g(3, 'value'); const step = g(4, 'step');
      if (isLit(mn)) w.min = mn.v; if (isLit(mx)) w.max = mx.v; if (isLit(step)) w.step = step.v;
      w.def = v ?? mn;
      if (v?.k === 'tuple' || v?.k === 'list') w.range = true;
    } else if (kind === 'date_input') {
      const v = kw.value ?? args[1];
      w.def = v;
      if (v?.k === 'tuple' || v?.k === 'list') w.range = true;
    } else if (kind === 'text_input' || kind === 'text_area') w.def = kw.value ?? args[1] ?? lit('');
    else if (kind === 'checkbox' || kind === 'toggle') w.def = kw.value ?? args[1] ?? lit(false);
    this.widgets.set(key, w);
    return { k: 'widget', w };
  }

  // a filter control from a widget-driven row filter (one per widget and column)
  controlFilter(c, cx) {
    const key = `${c.w.id}|${c.field}`;
    if (this.filterKey.has(key)) return this.filterKey.get(key);
    const w = c.w;
    const label = pretty(c.field.split('.').slice(1).join('.'));
    const def = w.multi ? (w.def?.k === 'list' && w.def.items.length ? w.def.items.filter(isLit).map((x) => x.v) : undefined) : c.kind === 'single_select' ? (isLit(w.def) && !/^(all|any|\(all\)|everything|-)$/i.test(String(w.def.v)) ? w.def.v : undefined) : undefined;
    const kind = w.multi || w.kind === 'multiselect' ? 'multi_select' : c.kind;
    const control = { kind, ...(def !== undefined && def !== null ? { default: def } : {}), ...(c.kind === 'range' && w.min !== undefined ? { min: w.min, max: w.max } : {}) };
    const f = {
      id: `f-${slug(w.label)}-${hash(key)}`, scope: 'page', applies_to: [], field: c.field,
      english: `People pick ${label} ${kind === 'multi_select' ? 'values' : kind === 'single_select' ? 'value' : 'range'} with the "${w.label}" ${w.kind.replace(/_/g, ' ')}${w.multi && !this.guardedMulti(cx) ? ' (Streamlit shows no rows when nothing is picked; the target shows all)' : ''}.`,
      condition: null, control, source_ref: `${w.file}:${w.line}`, _carriers: new Set(), _title: w.label,
    };
    this.filters.push(f); this.filterKey.set(key, f);
    return f;
  }
  guardedMulti(cx) { return cx.guards.length > 0; }

  // a row filter reading a parameter (slider / number / text / checkbox): a filter with a fixed condition over ${param:...}
  paramFilter(ast, cond, cx) {
    const condition = tidy(render(ast));
    const key = `cond|${condition}`;
    if (this.filterKey.has(key)) return this.filterKey.get(key);
    const refs = refsIn(ast);
    const field = refs.find((r) => !r.startsWith('param:') && !r.startsWith('metric:'));
    const f = { id: `f-${slug(field || 'condition')}-${hash(key)}`, scope: 'page', applies_to: [], field: field || refs[0], english: `Only rows where ${english(ast)}.`, condition, control: { kind: 'none' }, source_ref: `${cx.file}:${cx.line}`, _carriers: new Set() };
    for (const p of refs.filter((r) => r.startsWith('param:'))) this.parameters.find((q) => q.item.name === p.slice(6))?.item.used_by.push(`filter ${f.id}`);
    if (cond.notes?.length) this.note(`${f.english} ${cond.notes.join('; ')}.`);
    this.filters.push(f); this.filterKey.set(key, f);
    return f;
  }

  // ---------------------------------------------------------------- metrics
  // a scalar -> a metric name (leaves become their own metrics; a composite references them)
  metricOf(s, nameHint, opts = {}) {
    if (s?.k === 'opaque' || !isScalar(s)) return this.unresolvedMetric(nameHint || s?.hint || 'Metric', s?.py || '', s?.why || `${s?.py || 'the value'} isn't an aggregate the reader can follow`, opts.home);
    if (s.ast?.t === 'leaf' && !s.window) return this.leafMetric(s.ast, s.ast.conds.length || (!s.ast.argName && s.ast.fn !== 'ROWS' && s.ast.arg?.t !== 'ref') ? nameHint || (s.hint ? label(s.hint) : null) : null, s);
    const sub = (n) => {
      if (n?.t === 'leaf') return N.ref(`metric:${this.leafMetric(n, null, s)}`);
      if (!n || typeof n !== 'object') return n;
      const out = Array.isArray(n) ? [] : {};
      for (const [k, v] of Object.entries(n)) out[k] = Array.isArray(v) ? v.map((x) => (Array.isArray(x) ? x.map(sub) : sub(x))) : v && typeof v === 'object' && v.t ? sub(v) : v;
      return out;
    };
    let ast;
    if (s.window && s.ast?.t === 'leaf') ast = this.leafAst(s.ast);
    else ast = sub(s.ast);
    if (!s.window && ast.t === 'ref' && ast.name.startsWith('metric:')) return ast.name.slice(7);
    const formula = tidy(render(ast));
    const filters = s.window && s.ast?.t === 'leaf' ? s.ast.conds.map((c) => tidy(render(c))) : [];
    const key = JSON.stringify([formula, filters, s.window || null]);
    if (this.metricKey.has(key)) return this.metricKey.get(key);
    const base = nameHint || (s.hint ? label(s.hint) : null) || (s.window ? `${s.window.type.replace(/_/g, ' ')} of ${english(ast)}` : 'Metric');
    const name = this.uniqueMetric(base, s.frame?.t?.name);
    const notes = [...new Set(s.notes || [])];
    const m = {
      id: `m-${slug(name)}-${hash(key)}`, name, home_table: homeOf(ast, this) || s.frame?.t?.name,
      english: `${english(ast).replace(/^./, (c) => c.toUpperCase())}${s.window ? `, ${windowEnglish(s.window)}` : ''}.`,
      formula, ...(filters.length ? { filters } : {}), ...(s.window ? { window: s.window } : {}),
      ...(opts.format ? { format: opts.format } : {}),
      confidence: notes.length ? 'interpreted' : 'exact', ...(notes.length ? { notes: notes.join('; ') } : {}),
      source_expression: s.py || formula, source_language: SRC, source_ref: `${opts.ref || s.frame?.t?.item?.source_ref || ''}`,
    };
    if (!m.home_table) delete m.home_table;
    this.metrics.push(m); this.metricKey.set(key, name);
    return name;
  }
  leafAst(l) { return l.fn === 'ROWS' ? N.call('COUNT', [N.num(1)]) : N.call(l.fn, [l.arg]); }
  leafMetric(l, preferName, s) {
    const ast = this.leafAst(l);
    const formula = tidy(render(ast));
    const filters = l.conds.map((c) => tidy(render(asCond(c))));
    const key = JSON.stringify([formula, filters, null]);
    if (this.metricKey.has(key)) return this.metricKey.get(key);
    const argName = l.argName || (l.arg?.t === 'ref' ? l.arg.name.split('.').pop() : null);
    let base = preferName || (l.fn === 'ROWS' ? `Row count (${l.table})` : argName ? `${LABEL[l.fn]} ${argName}` : l.hint ? label(l.hint) : s?.hint ? label(s.hint) : `${LABEL[l.fn]} ${english(l.arg)}`);
    if (!preferName && filters.length) base = `${base} where ${l.conds.map((c) => english(c)).join(' and ')}`;
    const name = this.uniqueMetric(base, l.table);
    const m = {
      id: `m-${slug(name)}-${hash(key)}`, name, home_table: l.table,
      english: `${english(ast).replace(/^./, (c) => c.toUpperCase())}${filters.length ? `, only where ${l.conds.map((c) => english(c)).join(' and ')}` : ''}.`,
      formula, ...(filters.length ? { filters } : {}),
      confidence: 'exact', source_expression: l.py || formula, source_language: SRC, source_ref: this.tables.find((t) => t.name === l.table)?.item.source_ref || '',
    };
    this.metrics.push(m); this.metricKey.set(key, name);
    return name;
  }
  uniqueMetric(base, table) {
    let n = String(base).trim() || 'Metric';
    if (this.metricNames.has(n.toLowerCase()) && table && !n.endsWith(`(${table})`)) n = `${base} (${table})`;
    let k = 2; const b = n;
    while (this.metricNames.has(n.toLowerCase())) n = `${b} ${k++}`;
    this.metricNames.add(n.toLowerCase());
    return n;
  }
  unresolvedMetric(name0, py, why, home) {
    const key = `unres|${name0}|${py}`;
    if (this.metricKey.has(key)) return this.metricKey.get(key);
    const name = this.uniqueMetric(name0, home);
    const id = `m-${slug(name)}-${hash(key)}`;
    this.metrics.push({ id, name, english: `Not converted automatically: ${why}.`, formula: null, confidence: 'unresolved', ...(home ? { home_table: home } : {}), source_expression: py, source_language: SRC, source_ref: '' });
    this.residue.push({ id, kind: 'metric', name, source_expression: py, reason: why });
    this.gap(id, `Metric "${name}" (${String(py).replace(/\s+/g, ' ').slice(0, 160)}) has no automatic translation: ${why}.`, 'degraded', 'Fill the formula by hand or let the fallback lane propose one; the target gets a named placeholder until then.');
    this.metricKey.set(key, name);
    return name;
  }

  // ---------------------------------------------------------------- visuals
  addVisual(cx, v, carriers = {}) {
    const page = cx.page;
    const id = `v-${slug(v.title || v.kind)}-${hash(page.id, cx.file, cx.line, page.visuals.length, this.charts++)}`;
    const out = { id, title: v.title || '', kind: v.kind, english: v.english || visualEnglish(v.kind, v.fields || {}), fields: v.fields || {}, ...(v.sort?.length ? { sort: v.sort } : {}), ...(v.top_n ? { top_n: v.top_n } : {}), ...(v.format ? { format: v.format } : {}), ...(v.text ? { text: v.text } : {}), source_ref: `${cx.file}:${cx.line}` };
    Object.defineProperty(out, '_slot', { value: cx.slot || null, enumerable: false });
    // filters the visual's rows carry: widget controls / parameter conditions; fixed conditions -> visual filters
    for (const fr of carriers.frames || []) {
      for (const c of fr.conds) {
        if (c.kind === 'filter') { c.filter._carriers.add(out.id); continue; }
        if (carriers.fixedAsVisual !== false) this.visualFilter(out, c.ast, c.py, cx, c.notes);
      }
    }
    for (const f of carriers.notNull || []) this.visualFilter(out, N.isnull(N.ref(f), true), null, cx, [], true);
    for (const h of carriers.having || []) this.visualFilter(out, h.ast, h.py, cx, h.notes || []);
    page.visuals.push(out);
    return out;
  }
  visualFilter(v, ast, py, cx, notes = [], nullKey = false) {
    const condition = tidy(render(asCond(ast)));
    if ((v.filters || []).some((id) => this.filters.find((f) => f.id === id)?.condition === condition)) return;
    const refs = refsIn(ast);
    const field = refs.find((r) => !r.startsWith('param:')) || refs[0];
    const f = { id: `f-${slug(v.id)}-${hash(v.id, condition)}`, scope: 'visual', applies_to: [v.id], field, english: nullKey ? `${pretty(field.split('.').slice(1).join('.'))} is not empty (pandas groupby leaves out empty keys).` : `Only rows where ${english(ast)}.`, condition, control: { kind: 'none' }, source_ref: `${cx.file}:${cx.line}` };
    if (notes.length) this.note(`${v.title || v.kind}: ${notes.join('; ')}.`);
    this.filters.push(f);
    (v.filters ||= []).push(f.id);
  }

  text(fn, args, kw, cx, node) {
    const a = args[0] ?? kw.body;
    if (fn === 'write' && (a?.k === 'frame' || a?.k === 'agg')) return this.tableVisual(a, cx, node);
    if (fn === 'write' && isScalar(a)) return this.kpi(this.lastTitle(cx) || 'Value', a, cx, node);
    if (!isLit(a) || typeof a.v !== 'string') return lit(null);
    const txt = a.v.trim();
    if (fn === 'title') { if (!this.appTitle) this.appTitle = txt; if (cx.page.source_ref === cx.file && /^(Page|App|.+\.py)$/.test(cx.page.name)) cx.page.name = txt; return lit(null); }
    if (fn === 'header' || fn === 'subheader') { this.pendingTitle = { page: cx.page, text: txt.replace(/[#*_`]/g, '') }; return lit(null); }
    if (fn === 'markdown' || fn === 'write' || fn === 'text') {
      if (isLit(kw.unsafe_allow_html) && kw.unsafe_allow_html.v && /<[a-z]/i.test(txt)) return lit(null);
      const plain = txt.replace(/^#+\s*/gm, '').replace(/[*_`]/g, '').trim();
      if (!plain) return lit(null);
      if (/^#{1,4}\s/.test(txt) && plain.split('\n').length === 1) { this.pendingTitle = { page: cx.page, text: plain }; return lit(null); }
      this.addVisual(cx, { kind: 'text', title: '', text: plain, english: 'Text block.' });
    }
    return lit(null);
  }
  lastTitle(cx) { const t = this.pendingTitle; if (t && t.page === cx.page) { this.pendingTitle = null; return t.text; } return null; }

  metricVisual(args, kw, cx, node) {
    const label = isLit(args[0] ?? kw.label) ? String((args[0] ?? kw.label).v) : 'Metric';
    let v = args[1] ?? kw.value;
    let format;
    if (v?.k === 'fstr') { const r = this.fstrValue(v, cx); v = r.v; format = r.format; }
    if (kw.delta && kw.delta.k !== 'lit') this.gap(`visual:${cx.page.name}/${label}`, `${cx.page.name}: the metric "${label}" shows a change (delta=${node.kw.delta?.py?.slice(0, 80) || ''}); the change isn't migrated.`, 'cosmetic', 'Add a comparison to the KPI in the target.');
    return this.kpi(label, v, cx, node, format);
  }
  kpi(label, v, cx, node, format, kind = 'kpi') {
    if (v?.k === 'widget' || v?.k === 'wbound') v = { k: 'opaque', py: node.py, why: `it shows widget "${v.w.label}"'s value` };
    if (isLit(v)) { this.gap(`visual:${cx.page.name}/${label}`, `${cx.page.name}: the metric "${label}" shows a constant (${v.v}); it isn't migrated.`, 'cosmetic'); return lit(null); }
    const mname = this.metricOf(v, label, { format, ref: `${cx.file}:${cx.line}` });
    const frames = isScalar(v) ? framesOf(v) : [];
    const out = this.addVisual(cx, { kind, title: label, fields: kind === 'gauge' ? { y: [`metric:${mname}`] } : { values: [`metric:${mname}`] } }, { frames, fixedAsVisual: false });
    if (format) { const m = this.metrics.find((x) => x.name === mname); if (m && !m.format) m.format = format; }
    this.parityFor(out);
    return lit(null);
  }
  // f"${x:,.0f}" -> the value of its one placeholder and a display format
  fstrValue(v, cx) {
    const ph = v.parts.filter((p) => p.lit === undefined);
    if (ph.length !== 1 || !ph[0].expr) return { v: { k: 'opaque', py: v.py, why: 'a text built from several values' } };
    const val = this.evSafe(ph[0].expr, v.cx || cx);
    const pre = v.parts[0]?.lit ?? ''; const post = v.parts[v.parts.length - 1]?.lit ?? '';
    const m = /^(,)?(?:\.(\d+))?([f%d])?$/.exec(ph[0].spec || '');
    let format;
    if (m) {
      const dec = m[2] ? Number(m[2]) : m[3] === 'd' ? 0 : null;
      const body = `${m[1] ? '#,##0' : '0'}${dec ? `.${'0'.repeat(dec)}` : ''}`;
      if (m[3] === '%') format = `${body}%`;
      else if (dec !== null || m[1]) format = `${/^[$€£¥₹]$/.test(pre.trim()) ? pre.trim() : ''}${body}${post.trim() === '%' ? '"%"' : ''}`;
    }
    return { v: val, format };
  }

  progress(args, kw, cx, node) {
    let v = args[0] ?? kw.value;
    const t = kw.text;
    let title = this.lastTitle(cx) || '';
    if (t?.k === 'fstr') { const r = this.fstrValue(t, cx); if (isScalar(r.v)) v = r.v; }
    if (!isScalar(v)) { this.gap(`visual:${cx.page.name}/progress/${cx.line}`, `${cx.page.name}: the progress bar at ${cx.file}:${cx.line} isn't tied to an aggregate; it isn't migrated.`, 'cosmetic'); return lit(null); }
    return this.kpi(title || pretty(v.hint || 'Progress'), v, cx, node, undefined, 'gauge');
  }

  // the data a chart / table is drawn from
  dataOf(d) {
    if (d?.k === 'frame' || d?.k === 'agg') return d;
    if (d?.k === 'merged') throw new Residue('a merged dataframe (rows of two tables side by side)');
    throw new Residue(d?.why || `data the reader can't follow (${d?.py?.slice(0, 80) || d?.k})`);
  }

  stChart(fn, args, kw, cx, node) {
    const title = this.lastTitle(cx) || '';
    try {
      const data = this.dataOf(args[0] ?? kw.data);
      const enc = { x: strOf(kw.x), y: listOf(kw.y), color: strOf(kw.color), size: strOf(kw.size) };
      let kind = CHART[fn];
      if (fn === 'bar_chart' && isLit(kw.horizontal) && kw.horizontal.v) kind = 'bar';
      const stack = isLit(kw.stack) ? kw.stack.v : undefined;
      return this.chart(kind, data, enc, title, cx, node, { stDefault: true, stacked: (fn === 'bar_chart' || fn === 'area_chart') && enc.color && stack !== false });
    } catch (e) {
      if (!(e instanceof Residue)) throw e;
      this.gap(`visual:${cx.page.name}/${title || fn}/${cx.line}`, `${cx.page.name}: st.${fn}${title ? ` "${title}"` : ''} at ${cx.file}:${cx.line} isn't migrated: ${e.message}.`, 'degraded', 'Rebuild the visual by hand.');
      return lit(null);
    }
  }

  chartValue(lib, fn, args, kw, node) {
    return { k: 'chart', lib, fn, data: args[0] ?? kw.data_frame, kw, py: node.py };
  }
  chartMethod(ch, name, args, kw, node) {
    if (ch.lib === 'alt') {
      if (/^mark_/.test(name)) return { ...ch, mark: name.slice(5), markKw: kw };
      if (name === 'encode') {
        const enc = { ...ch.enc };
        const fieldOf = (v) => { if (isLit(v)) return String(v.v); if (v?.k === 'altfield') return isLit(v.field) ? String(v.field.v) : null; return null; };
        for (const [k, v] of Object.entries(kw)) { const f = fieldOf(v); if (f) enc[k] = f; }
        if (args[0] && !enc.x) enc.x = fieldOf(args[0]); if (args[1] && !enc.y) enc.y = fieldOf(args[1]);
        return { ...ch, enc };
      }
      if (['properties', 'interactive', 'configure_axis', 'configure', 'configure_view', 'configure_legend', 'resolve_scale'].includes(name)) return { ...ch, title: ch.title || (isLit(kw.title) ? String(kw.title.v) : undefined) };
      if (['transform_filter', 'transform_calculate', 'transform_aggregate', 'transform_fold', 'transform_window'].includes(name)) return { ...ch, bad: `altair ${name}` };
      return ch;
    }
    if (['update_layout', 'update_traces', 'update_xaxes', 'update_yaxes', 'add_hline', 'add_vline'].includes(name)) return { ...ch, title: ch.title || (isLit(kw.title_text) ? String(kw.title_text.v) : isLit(kw.title) ? String(kw.title.v) : undefined) };
    return ch;
  }

  drawChart(ch, cx, node) {
    const title0 = this.lastTitle(cx);
    try {
      if (ch.bad) throw new Residue(ch.bad);
      if (ch.lib === 'px') {
        const k = ch.kw;
        const title = isLit(k.title) ? String(k.title.v) : ch.title || title0 || '';
        let kind = CHART[ch.fn];
        if (!kind) throw new Residue(`plotly px.${ch.fn}`);
        if (ch.fn === 'bar' && isLit(k.orientation) && /^h/.test(k.orientation.v)) kind = 'bar';
        if (ch.fn === 'pie' && isLit(k.hole) && k.hole.v > 0) kind = 'donut';
        const enc = ch.fn === 'pie' ? { x: strOf(k.names), y: listOf(k.values), color: undefined } : { x: strOf(k.x), y: listOf(k.y), color: strOf(k.color), size: strOf(k.size) };
        if (ch.fn === 'histogram') return this.histogram(this.dataOf(ch.data), enc, k, title, cx, node);
        if (['treemap', 'sunburst'].includes(ch.fn)) { enc.x = listOf(k.path)[0] || strOf(k.names); enc.y = listOf(k.values); }
        const stacked = ['bar'].includes(ch.fn) && enc.color && !(isLit(k.barmode) && /group|overlay|relative/.test(k.barmode.v) && k.barmode.v !== 'relative');
        return this.chart(kind, this.dataOf(ch.data), enc, title, cx, node, { stacked, px: ch.fn });
      }
      if (ch.lib === 'alt') {
        const title = ch.title || title0 || '';
        const kind = MARK[ch.mark] || null;
        if (!kind) throw new Residue(`altair mark_${ch.mark}`);
        const e = ch.enc;
        const parse = (s) => { if (!s) return { f: undefined }; const m = /^(?:(sum|mean|average|count|min|max|median|distinct|values)\()?([^():]*)\)?(?::[NOQT])?$/.exec(s); return m ? { f: m[2] || undefined, agg: m[1] } : { f: s }; };
        const x = parse(e.x); const y = parse(e.y); const th = parse(e.theta);
        const isPie = ch.mark === 'arc';
        const enc = isPie ? { x: e.color && parse(e.color).f, y: [th.f].filter(Boolean), yAgg: th.agg } : { x: x.f, y: [y.f].filter(Boolean), yAgg: y.agg, xAgg: x.agg, color: e.color && parse(e.color).f, size: e.size && parse(e.size).f };
        if (enc.xAgg && !enc.yAgg && !isPie) { const t = enc.x; enc.x = enc.y[0]; enc.y = [t]; enc.yAgg = enc.xAgg; return this.chart(kind === 'column' ? 'bar' : kind, this.dataOf(ch.data), enc, title, cx, node, { alt: true, stacked: kind === 'column' && !!enc.color }); }
        return this.chart(kind, this.dataOf(ch.data), enc, title, cx, node, { alt: true, stacked: kind === 'column' && !!enc.color });
      }
      throw new Residue('a chart the reader can\'t follow');
    } catch (e) {
      if (!(e instanceof Residue)) throw e;
      const t = title0 || ch.title || '';
      this.gap(`visual:${cx.page.name}/${t || ch.fn || ch.mark}/${cx.line}`, `${cx.page.name}: the chart${t ? ` "${t}"` : ''} at ${cx.file}:${cx.line} isn't migrated: ${e.message}.`, 'degraded', 'Rebuild the visual by hand.');
      return lit(null);
    }
  }

  vegaLite(data, spec, cx, node) {
    const title = this.lastTitle(cx) || '';
    try {
      if (spec?.k !== 'dict') throw new Residue('a Vega-Lite spec the reader can\'t follow');
      const mark = spec.map.get('mark'); const m = isLit(mark) ? mark.v : mark?.k === 'dict' ? mark.map.get('type')?.v : null;
      const enc = spec.map.get('encoding');
      const f = (k) => enc?.map?.get(k)?.map?.get('field')?.v;
      const a = (k) => enc?.map?.get(k)?.map?.get('aggregate')?.v;
      const kind = MARK[m];
      if (!kind) throw new Residue(`Vega-Lite mark ${m}`);
      return this.chart(kind, this.dataOf(data), { x: f('x'), y: [f('y')].filter(Boolean), yAgg: a('y'), color: f('color') }, title, cx, node, { alt: true });
    } catch (e) {
      if (!(e instanceof Residue)) throw e;
      this.gap(`visual:${cx.page.name}/${title || 'vega'}/${cx.line}`, `${cx.page.name}: the Vega-Lite chart at ${cx.file}:${cx.line} isn't migrated: ${e.message}.`, 'degraded');
      return lit(null);
    }
  }

  histogram(data, enc, k, title, cx, node) {
    if (data.k !== 'frame') throw new Residue('a histogram of grouped data');
    const x = this.colInfo(data, enc.x);
    const ys = enc.y || [];
    const fn = isLit(k.histfunc) ? AGG[k.histfunc.v === 'avg' ? 'mean' : k.histfunc.v] : ys.length ? 'SUM' : 'ROWS';
    const gf = { ...data, conds: [] };
    const m = ys.length ? this.metricOf(leaf(fn, this.column(gf, ys[0]), [], node.py, gf)) : this.metricOf(leaf('ROWS', { frame: gf }, [], node.py, gf));
    const out = this.addVisual(cx, { kind: 'histogram', title, fields: { x: [x.ref], y: [`metric:${m}`] } }, { frames: [data] });
    this.gap(`visual:${cx.page.name}/${title || 'histogram'}`, `${cx.page.name}: the histogram${title ? ` "${title}"` : ''} bins ${enc.x}${isLit(k.nbins) ? ` into ${k.nbins.v} bins` : ' automatically'}; set the bin size in the target.`, 'cosmetic');
    this.parityFor(out);
    return lit(null);
  }

  // one chart over a dataframe (rows: SUM per category, as Streamlit / plotly draw them) or a grouped table
  chart(kind, data, enc, title, cx, node, o = {}) {
    let dims = []; let ms = []; let color = null; let size = null; let sort = []; let top; const notNull = []; const notes = [];
    let detail = [];
    const fieldNotes = [];
    if (data.k === 'agg') {
      const col = (n) => { const c = data.cols.get(n); if (!c) throw new Residue(`column ${n} isn't in the grouped table`); return c; };
      const dimRef = (n) => { const c = col(n); if (c.kind !== 'dim') throw new Residue(`${n} is a value, not a category`); return c.ref; };
      const metRef = (n) => { const c = col(n); if (c.kind !== 'metric') throw new Residue(`${n} is a category, not a value`); return `metric:${this.metricOf(c.s.k === 'opaque' ? c.s : { ...c.s, hint: c.s.hint || n }, c.s.hint && !isScalar(c.s) ? label(c.s.hint) : (c.s.ast?.t === 'leaf' ? null : label(String(n))), { home: data.base.t.name })}`; };
      if (kind === 'scatter') {
        const xs = enc.x ? col(enc.x) : null;
        if (xs?.kind === 'dim') { dims = [xs.ref]; ms = enc.y.map(metRef); } else {
          ms = [enc.x, ...(enc.y || [])].filter(Boolean).map(metRef);
          detail = data.dims.filter((d) => d !== enc.color).map(dimRef);
        }
      } else {
        const x = enc.x || data.dims[0];
        if (!x) throw new Residue('a chart with no category');
        dims = [dimRef(x)];
        const ys = enc.y?.length ? enc.y : [...data.cols].filter(([, c]) => c.kind === 'metric').map(([k]) => k);
        ms = ys.map(metRef);
        const rest = data.dims.filter((d) => d !== x && d !== enc.color);
        if (rest.length && !['table'].includes(kind)) fieldNotes.push(`the grouped data also splits by ${rest.join(', ')}; the chart adds those rows up per ${x}`);
      }
      if (enc.color) { const c = col(enc.color); color = c.kind === 'dim' ? c.ref : null; if (!color) fieldNotes.push(`colour by the value ${enc.color} isn't carried`); }
      if (enc.size) { const c = col(enc.size); size = c.kind === 'metric' ? metRef(enc.size) : null; }
      if (data.dropna) for (const d of new Set([...dims, ...(color ? [color] : []), ...detail])) notNull.push(d);
      for (const s of data.sort || []) { const c = data.cols.get(s.col); if (!c) continue; sort.push({ by: c.kind === 'dim' ? c.ref : metRef(s.col), direction: s.dir }); }
      if (data.top) top = { n: data.top.n, by: metRef(data.top.by), field: (dims[0] || detail[0]), ...(data.top.dir === 'asc' ? { direction: 'asc' } : {}) };
    } else {
      const f = data;
      const gf = { ...f, conds: [] };
      const fn = o.yAgg ? { sum: 'SUM', mean: 'AVG', average: 'AVG', count: 'COUNT', min: 'MIN', max: 'MAX', median: 'MEDIAN', distinct: 'COUNT_DISTINCT' }[enc.yAgg] : 'SUM';
      const yAggFn = enc.yAgg ? { sum: 'SUM', mean: 'AVG', average: 'AVG', count: 'COUNT', min: 'MIN', max: 'MAX', median: 'MEDIAN', distinct: 'COUNT_DISTINCT' }[enc.yAgg] : null;
      if (enc.yAgg && !yAggFn) throw new Residue(`altair aggregate ${enc.yAgg}`);
      const met = (n) => `metric:${this.metricOf(leaf(yAggFn || fn || 'SUM', this.column(gf, n), [], `${n} (${o.alt ? 'altair' : o.px ? `px.${o.px}` : 'chart'} values)`, gf))}`;
      if (kind === 'scatter') {
        if (!enc.x || !enc.y?.length) throw new Residue('a scatter without x and y');
        ms = [met(enc.x), met(enc.y[0])];
        fieldNotes.push(`Streamlit draws one point per row; the target draws one per ${enc.color || 'everything'} (the values summed)`);
        if (o.alt && !enc.yAgg) { /* same */ }
      } else {
        if (!enc.x) throw new Residue('a chart over raw rows with no x column (it plots the row index)');
        dims = [this.colInfo(f, enc.x).ref];
        const ys = enc.y?.length ? enc.y : null;
        if (!ys) throw new Residue('a chart over raw rows with no y column (it plots every numeric column)');
        ms = ys.map(met);
        if (!yAggFn && (kind === 'line' || (o.alt && !['column', 'bar', 'area'].includes(kind)) || (o.stDefault && kind === 'area' && !enc.color))) fieldNotes.push(`the rows aren't grouped in the app; the chart draws every row and the target sums them per ${enc.x}${enc.color ? ` and ${enc.color}` : ''}`);
      }
      if (enc.color) color = this.colInfo(f, enc.color).ref;
      if (enc.size) size = met(enc.size);
      for (const s of f.sort || []) sort.push({ by: this.colInfo(f, s.col).ref, direction: s.dir });
    }
    if (o.stacked && ['column', 'bar'].includes(kind) && color) kind = kind === 'column' ? 'stacked_column' : 'stacked_bar';
    const fields = {};
    switch (kind) {
      case 'scatter': fields.x = ms.slice(0, 1); fields.y = ms.slice(1, 2); if (size) fields.size = [size]; if (color) fields.color = [color]; if (detail.length) fields.detail = detail; else if (dims.length) fields.detail = dims; break;
      case 'pie': case 'donut': case 'funnel': case 'treemap': case 'box': fields.x = dims; fields.y = ms.slice(0, 1); break;
      case 'heatmap': fields.x = dims; fields.y = color ? [color] : []; fields.values = ms.slice(0, 1); break;
      default: fields.x = dims; fields.y = ms; if (color) fields.color = [color];
    }
    for (const k of Object.keys(fields)) if (!fields[k]?.length) delete fields[k];
    const title2 = title || `${(enc.y || []).join(', ')}${enc.x ? ` by ${enc.x}` : ''}`;
    const base = data.k === 'agg' ? data.base : data;
    const v = this.addVisual(cx, { kind, title: title2, fields, sort, top_n: top }, { frames: [base], notNull, having: data.having });
    if (fieldNotes.length) this.gap(`visual:${v.id}`, `${cx.page.name} / ${title2 || kind}: ${fieldNotes.join('; ')}.`, 'cosmetic');
    if (data.k === 'frame' && data.head) this.gap(`visual:${v.id}`, `${cx.page.name} / ${title2 || kind}: the app shows only the ${data.head.tail ? 'last' : 'first'} ${data.head.n ?? ''} rows; not migrated.`, 'cosmetic');
    this.parityFor(v);
    return lit(null);
  }

  tableVisual(d, cx, node) {
    const title = this.lastTitle(cx) || '';
    try {
      const data = this.dataOf(d);
      if (data.k === 'agg') {
        const ms = []; const dims = [];
        for (const [n, c] of data.cols) {
          if (c.kind === 'dim') { dims.push(c.ref); continue; }
          ms.push(`metric:${this.metricOf(c.s.k === 'opaque' ? c.s : { ...c.s, hint: c.s.hint || String(n) }, c.s.ast?.t === 'leaf' ? null : label(String(n)), { home: data.base.t.name })}`);
        }
        const piv = data.pivot?.length ? data.pivot.map((p) => data.cols.get(p).ref) : [];
        const fields = piv.length ? { rows: dims.filter((x) => !piv.includes(x)), columns: piv, values: ms } : { values: [...dims, ...ms] };
        const sort = (data.sort || []).map((s) => { const c = data.cols.get(s.col); return c ? { by: c.kind === 'dim' ? c.ref : `metric:${this.metricOf({ ...c.s, hint: c.s.hint || s.col }, c.s.ast?.t === 'leaf' ? null : label(s.col))}`, direction: s.dir } : null; }).filter(Boolean);
        const top = data.top ? { n: data.top.n, by: `metric:${this.metricOf({ ...data.cols.get(data.top.by).s, hint: data.top.by }, data.cols.get(data.top.by).s.ast?.t === 'leaf' ? null : label(data.top.by))}`, field: dims[0], ...(data.top.dir === 'asc' ? { direction: 'asc' } : {}) } : undefined;
        const v = this.addVisual(cx, { kind: piv.length ? 'pivot' : 'table', title: title || (data.dims.length ? `By ${data.dims.join(', ')}` : 'Table'), fields, sort, top_n: top }, { frames: [data.base], notNull: data.dropna ? dims : [], having: data.having });
        this.parityFor(v);
        return lit(null);
      }
      const cols = [...data.cols.entries()].filter(([, c]) => !c.unresolved);
      const v = this.addVisual(cx, { kind: 'table', title: title || data.t.name, fields: { values: cols.map(([, c]) => c.ref) }, sort: (data.sort || []).map((s) => ({ by: this.colInfo(data, s.col).ref, direction: s.dir })) }, { frames: [data] });
      if (data.head) this.gap(`visual:${v.id}`, `${cx.page.name} / ${v.title}: the app shows only the ${data.head.tail ? 'last' : 'first'} ${data.head.n ?? ''} rows; the target shows them all.`, 'cosmetic');
      this.gap(`visual:${v.id}`, `${cx.page.name} / ${v.title}: a table of rows (not grouped); identical rows show once in targets that group a table's fields.`, 'cosmetic');
      return lit(null);
    } catch (e) {
      if (!(e instanceof Residue)) throw e;
      this.gap(`visual:${cx.page.name}/${title || 'table'}/${cx.line}`, `${cx.page.name}: the table${title ? ` "${title}"` : ''} at ${cx.file}:${cx.line} isn't migrated: ${e.message}.`, 'degraded', 'Rebuild it by hand.');
      return lit(null);
    }
  }

  parityFor(v) {
    const ms = Object.entries(v.fields || {}).flatMap(([, l]) => l).filter((r) => r.startsWith('metric:'));
    if (!ms.length) return;
    const by = [...new Set(['x', 'rows', 'columns', 'color', 'detail'].flatMap((k) => v.fields[k] || []).filter((r) => !r.startsWith('metric:')))];
    this.parity.push({ id: `pc-${slug(v.id)}`, english: `${v.title || v.kind}: ${[...new Set(ms.map((r) => r.slice(7)))].join(', ')}${by.length ? ` by ${by.map((d) => pretty(d.split('.').slice(1).join('.'))).join(', ')}` : ''}.`, metric: ms[0].slice(7), by, source_ref: v.id, _v: v });
  }

  // ---------------------------------------------------------------- finish: filters, controls, layout
  finish() {
    // pages with nothing on them (the navigation entry, an empty tab) go
    this.pages = this.pages.filter((p) => p.visuals.length);
    const pageOf = new Map(); for (const p of this.pages) for (const v of p.visuals) pageOf.set(v.id, p);
    const dataVisual = (v) => !['text', 'filter_control', 'image'].includes(v.kind);
    for (const f of this.filters.filter((x) => x._carriers)) {
      const carriers = [...f._carriers].filter((id) => pageOf.has(id));
      if (!carriers.length) { this.gap(`filter:${f.id}`, `The filter "${f._title || f.english}" applies to nothing that was migrated.`, 'cosmetic'); continue; }
      const pages = [...new Set(carriers.map((id) => pageOf.get(id)))];
      const whole = pages.every((p) => p.visuals.filter(dataVisual).every((v) => f._carriers.has(v.id)));
      if (whole) { f.scope = 'page'; f.applies_to = pages.map((p) => p.id); } else { f.scope = 'visual'; f.applies_to = carriers; for (const id of carriers) { const v = pageOf.get(id).visuals.find((x) => x.id === id); (v.filters ||= []).push(f.id); } }
      if (f.control.kind !== 'none') for (const p of pages) {
        p.visuals.unshift({ id: `v-control-${slug(f._title || f.field)}-${hash(p.id, f.id)}`, title: f._title || pretty(f.field.split('.').pop()), kind: 'filter_control', english: `Filter control on ${pretty(f.field.split('.').slice(1).join('.'))}.`, fields: { values: [f.field] }, filters: [f.id], source_ref: f.source_ref, _ctl: true });
      }
    }
    this.filters = this.filters.filter((f) => !f._carriers || f.applies_to.length);
    for (const f of this.filters) { delete f._carriers; delete f._title; }
    for (const pc of this.parity) { const own = (pc._v.filters || []).map((id) => this.filters.find((f) => f.id === id)).filter((f) => f?.condition); if (own.length) pc.filters = own.map((f) => f.condition); delete pc._v; }
    this.parity = this.parity.filter((pc) => this.pages.some((p) => p.visuals.some((v) => v.id === pc.source_ref)));
    for (const p of this.pages) layout(p);
    for (const p of this.pages) {
      const titled = p.visuals.filter((x) => x.title && x.kind !== 'filter_control').map((x) => x.title);
      p.english = `${p.visuals.length} visual(s)${titled.length ? `: ${titled.slice(0, 6).join(', ')}${titled.length > 6 ? ', …' : ''}` : ''}.`;
    }
    for (const p of this.parameters) p.item.used_by = [...new Set(p.item.used_by)];
  }

  // ---------------------------------------------------------------- the summary
  summary(name, input, extract) {
    const visible = this.metrics.filter((m) => !m.hidden).length;
    const s = {
      summary_version: '1.0',
      source: { tool: 'streamlit', object_type: 'app', object_name: name, extract: input },
      purpose: { english: `Streamlit app "${name}": ${this.pages.length} page(s)${this.pages.length ? ` (${this.pages.map((p) => p.name).slice(0, 8).join(', ')})` : ''} over ${this.tables.length} table(s), with ${visible} metric(s).`, audience: '' },
      data_sources: this.dataSources,
      tables: this.tables.map((t) => t.item), relationships: this.relationships,
      calculated_fields: this.calcFields,
      metrics: this.metrics, parameters: this.parameters.map((p) => p.item), filters: this.filters, pages: this.pages,
      interactions: [],
      security: [],
      parity_checks: this.parity,
      gaps: this.gaps,
      open_questions: this.questions,
      review_notes: this.notes,
    };
    if (extract) reconcile(s, extract);
    return { summary: s, residue: this.residue };
  }
}

// ------------------------------------------------------------------ helpers

const label = (h) => pretty(h).replace(/(^|\s)([a-z])/g, (_, a, c) => a + c.toUpperCase());
const sqlLit = (v) => (typeof v === 'number' ? String(v) : typeof v === 'boolean' ? (v ? 'TRUE' : 'FALSE') : `'${String(v).replace(/'/g, "''")}'`);
const strOf = (v) => (isLit(v) && v.v !== null ? String(v.v) : undefined);
const listOf = (v) => (isLit(v) && v.v !== null ? [String(v.v)] : v?.k === 'list' || v?.k === 'tuple' ? v.items.filter(isLit).map((x) => String(x.v)) : []);
function roleOf(name, type) { if (type === 'date' || type === 'timestamp') return 'date'; if (/(^|_)id$|^id$|_key$/i.test(name)) return 'key'; if (type === 'number' || type === 'integer') return 'measure_base'; return 'dimension'; }
function csvRows(text) { const rows = parseCsv(text); if (!rows.length) return []; const [h, ...rest] = rows; return rest.map((r) => Object.fromEntries(h.map((k, i) => [k, r[i]]))); }
const toPv = (v) => v;

// the column a widget filters: the expression's own column (a cast / truncation of it compares the same values)
function baseRef(ast) {
  if (!ast) return null;
  if (ast.t === 'ref' && !ast.name.startsWith('param:') && !ast.name.startsWith('metric:')) return ast.name;
  if (ast.t === 'cast') return baseRef(ast.e);
  if (ast.t === 'call' && ['DATE_TRUNC', 'LOWER', 'UPPER', 'TRIM'].includes(ast.fn)) return baseRef(ast.args[ast.args.length - 1]);
  return null;
}

// the frames a scalar's leaves read (their widget filters apply to the KPI showing it)
function framesOf(s) {
  const out = new Set();
  if (s.frame) out.add(s.frame);
  return [...out];
}

function homeOf(ast, r) {
  const ms = refsIn(ast).filter((x) => x.startsWith('metric:')).map((x) => r.metrics.find((m) => m.name === x.slice(7))?.home_table).filter(Boolean);
  return ms[0];
}

function windowEnglish(w) {
  const along = (w.order_by || []).map((x) => pretty(x.split('.').slice(1).join('.'))).join(', ');
  return { running_total: `as a running total along ${along}`, rank: `ranked across ${along}`, dense_rank: `ranked across ${along} without gaps`, difference: `minus its value for the previous ${along}`, percent_difference: `as the change from the previous ${along}, as a share of it`, lookup: `for the ${w.offset < 0 ? 'previous' : 'next'} ${along}` }[w.type] || w.type;
}

function visualEnglish(kind, fields) {
  const all = Object.entries(fields).filter(([r]) => r !== 'tooltip').flatMap(([, l]) => l);
  const ms = [...new Set(all.filter((r) => r.startsWith('metric:')))].map((m) => `"${m.slice(7)}"`);
  const ds = [...new Set(all.filter((r) => !r.startsWith('metric:')))].map((d) => pretty(d.split('.').slice(1).join('.')));
  return `${KIND_EN[kind] || kind}${ms.length ? ` of ${ms.join(', ')}` : ''}${ds.length ? ` by ${ds.join(' and ')}` : ''}.`;
}

// positions on the 12-column grid: filter controls in a band at the top, st.columns side by side, the rest full width
function layout(p) {
  const H = { kpi: 3, gauge: 3, text: 2, filter_control: 2, table: 8, pivot: 8 };
  const controls = p.visuals.filter((v) => v.kind === 'filter_control');
  const per = Math.min(4, controls.length || 1); const w = Math.floor(12 / per);
  controls.forEach((v, k) => { v.position = { col: (k % per) * w, row: Math.floor(k / per) * 2, width: w, height: 2 }; });
  let row = controls.length ? Math.ceil(controls.length / per) * 2 : 0;
  let grp = null; let colY = []; let grpTop = 0;
  const flush = () => { if (grp) { row = Math.max(grpTop, ...colY); grp = null; } };
  for (const v of p.visuals) {
    if (v.kind === 'filter_control') continue;
    const h = H[v.kind] || 8;
    const s = v._slot;
    if (s && s.kind === 'column') {
      if (grp !== s.grp) { flush(); grp = s.grp; grpTop = row; colY = s.grp.weights.map(() => row); }
      const tot = s.grp.weights.reduce((a, b) => a + b, 0);
      let col = 0; for (let i = 0; i < s.idx; i++) col += Math.round((12 * s.grp.weights[i]) / tot);
      const width = Math.max(1, Math.min(12 - col, Math.round((12 * s.grp.weights[s.idx]) / tot)));
      v.position = { col: Math.min(col, 11), row: colY[s.idx], width, height: h };
      colY[s.idx] += h;
      continue;
    }
    flush();
    v.position = { col: 0, row, width: 12, height: h };
    row += h;
  }
}

// every item a Read agent's 01-read/source-extract.json lists is accounted for in the summary
function reconcile(s, ex) {
  const text = JSON.stringify(s);
  const seen = (id) => text.includes(JSON.stringify(String(id)).slice(1, -1));
  const tag = (item, id) => { if (item) { (item.source_refs ||= []).push(String(id)); return true; } return false; };
  const lc = (x) => String(x ?? '').toLowerCase();
  const byName = (list, n, key = 'name') => list.find((x) => lc(x[key]) === lc(n));
  const lost = (id, what) => s.gaps.push({ item: String(id), english: `Source ${what} has no counterpart in this summary.`, severity: 'degraded', suggestion: 'Rebuild it by hand if it matters, or sign the gap off.' });
  const visuals = s.pages.flatMap((p) => p.visuals);
  for (const t of ex.tables || []) if (!seen(t.id) && !tag(byName(s.tables, t.name), t.id)) lost(t.id, `table ${t.name}`);
  for (const c of ex.calculations || []) if (!seen(c.id) && !tag(byName(s.metrics, c.name) || byName(s.calculated_fields, c.name), c.id)) lost(c.id, `calculation ${c.name}`);
  for (const p of ex.parameters || []) if (!seen(p.id) && !tag(byName(s.parameters || [], p.name), p.id)) lost(p.id, `parameter ${p.name}`);
  for (const f of ex.filters || []) if (!seen(f.id)) lost(f.id, `filter ${f.name || f.id}`);
  for (const pg of ex.pages || []) {
    if (!seen(pg.id) && !tag(byName(s.pages, pg.name || pg.title), pg.id)) lost(pg.id, `page ${pg.name || pg.title || pg.id}`);
    for (const v of pg.visuals || []) if (!seen(v.id) && !tag(byName(visuals, v.title || v.name, 'title'), v.id)) lost(v.id, `visual ${v.title || v.name || v.id}`);
  }
}
