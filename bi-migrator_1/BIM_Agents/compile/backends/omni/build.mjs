// bi-summary.json -> Omni model files (views, relationships, topics) + dashboard documents, deterministically.
//
// The write-omni agent's job (write/write-omni/refs/from-bi-summary.md), written once. Omni dimensions and
// measures are SQL on the warehouse, so neutral formulas become warehouse SQL (sql.mjs); the structured fields
// become Omni measure features, with the shapes ATA's powerbi-to-omni converter writes (vendor/omni-model.mjs:
// YAML writer, names, topics):
//
//   one aggregate (SUM/AVG/MIN/MAX/COUNT/COUNT_DISTINCT/MEDIAN/PERCENTILE)  aggregate_type + sql
//   anything over aggregates / other metrics                                  derived measure: sql over ${view.measure},
//                                                                             each inner aggregate a hidden "<name>_part_n"
//   metric filters (column vs literal)                                        measure filters (cancel_query_filter when the
//                                                                             filter replaces the selection on that column)
//   metric filters (any other condition)                                      CASE WHEN … THEN x END inside the aggregate
//   grain ignore_filters_on ['*']                                             level_of_detail { fixed: [], cancel_query_filters }
//   grain fixed [dims] (keep_selections)                                      level_of_detail { fixed: [dims], cancel_query_filters: !keep }
//   grain include [dims] + aggregate                                          level_of_detail { always_include: [dims] }
//   a metric with filters / grain over other metrics                          the other metrics inlined, the filters / grain
//                                                                             applied to every aggregate inside (CALCULATE)
//   window, time_intelligence, exclude grain, ignoring one column's filter,
//   parameters, a calculated field reading a metric                           placeholder (sql: NULL) + gap: no Omni model form
//   security rule `${T.C} = ${user:attribute:x}` / `${user:email}`            topic access_filters
//
// Pages -> one dashboard per page (Omni's import document, 24-column grid = 2 x the summary's 12, plus the v2
// document); visuals -> tiles with fields, sorts, filters, limit and the chart type. It never sees the source tool.
// vendor/ = ATA/plugins/powerbi-to-omni/skills/powerbi-to-omni/scripts/lib/omni-model.mjs (+ its powerbi/ deps), unchanged.

import { createHash } from 'node:crypto';
import { OmniModel, snake, toYaml } from './vendor/omni-model.mjs';
import { parseSql, refsOf } from '../../../write/write-powerbi/scripts/lib/powerbi/sqlexpr.mjs';
import { REF } from '../../core/validate.mjs';
import { OmniSql, TranslationGap, AGG_FNS, dialectOf, quoteIdent, sqlStr } from './sql.mjs';
import { withSqlParams } from '../../core/sqlparams.mjs';

const parse = (text) => parseSql(text, { refs: [REF] });
const hash = (...p) => createHash('sha1').update(p.join('|')).digest('hex').slice(0, 12);
const OMNI_AGG = { SUM: 'sum', AVG: 'average', AVERAGE: 'average', MIN: 'min', MAX: 'max', COUNT: 'count', COUNT_DISTINCT: 'count_distinct', COUNTD: 'count_distinct', MEDIAN: 'median', PERCENTILE: 'percentile' };
const CUSTOM_AGG = new Set(['STDDEV', 'STDDEV_SAMP', 'STDEV', 'STDDEV_POP', 'VARIANCE', 'VAR_SAMP', 'VAR_POP']);
const OUTER = { sum: 'sum', avg: 'average', average: 'average', min: 'min', max: 'max', median: 'median' };
const OPS = { '=': 'is', '<>': 'not', '>': 'greater_than', '>=': 'greater_than_or_equal_to', '<': 'less_than', '<=': 'less_than_or_equal_to' };
const FLIP = { '>': '<', '<': '>', '>=': '<=', '<=': '>=', '=': '=', '<>': '<>' };
const CHART = {
  kpi: 'kpi', gauge: 'kpi', bar: 'bar', column: 'column', stacked_bar: 'barStacked', stacked_column: 'columnStacked',
  line: 'line', area: 'area', combo: 'barLine', pie: 'pie', donut: 'pie', scatter: 'point', bubble: 'point',
  map_point: 'map', map_filled: 'regionMap', table: 'table', pivot: 'table', treemap: 'treemap', funnel: 'funnel',
  heatmap: 'table', histogram: 'column', box: 'table', waterfall: 'column',
};
const APPROX = new Set(['gauge', 'heatmap', 'histogram', 'box', 'waterfall']);
const NO_TILE = new Set(['text', 'image', 'button', 'filter_control']);
const FIELD_ROLES = ['x', 'y', 'color', 'size', 'detail', 'rows', 'columns', 'values', 'tooltip', 'label'];
const oneLine = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

// Excel-style summary formats -> Omni named formats
function omniFormatOf(f) {
  if (!f) return undefined;
  const s = String(f);
  const dec = (s.match(/\.(0+)/) || [, ''])[1].length;
  if (/%/.test(s)) return `percent_${dec}`;
  if (/[$]/.test(s)) return `usdcurrency_${dec}`;
  if (/€/.test(s)) return `eurcurrency_${dec}`;
  if (/[#0]/.test(s)) return `number_${dec}`;
  return undefined;
}

// the summary's data source + BI Migrator's resolved details (connections.json), as backends/powerbi does
function withConnection(d, r) {
  if (!r || !r.complete) return d;
  const base = d.connection || {};
  return {
    ...d,
    type: r.type || d.type,
    connection: { ...base, ...(r.host ? { server: r.host } : {}), ...(r.database ? { dbname: r.database } : {}), ...(r.schema ? { schema: r.schema } : {}), ...(r.warehouse ? { warehouse: r.warehouse } : {}) },
    ...(r.host ? { host: r.host } : {}), ...(r.database ? { database: r.database } : {}), ...(r.schema && !d.schema ? { schema: r.schema } : {}),
  };
}

// topological order by references; cycles keep source order
function order(list, keyOf, depsOf) {
  const byKey = new Map(list.map((x) => [keyOf(x), x]));
  const out = []; const seen = new Set(); const stack = new Set();
  const visit = (x) => {
    const k = keyOf(x);
    if (seen.has(k) || stack.has(k)) return;
    stack.add(k);
    for (const d of depsOf(x)) if (byKey.has(d)) visit(byKey.get(d));
    stack.delete(k); seen.add(k); out.push(x);
  };
  list.forEach(visit);
  return out;
}

const safeRefs = (text) => { try { return refsOf(parse(text)).filter((r) => r.t === 'ref').map((r) => r.name); } catch { return []; } };

function summaryToOmniUnbound(summary, { name, connections } = {}) {
  const modelName = name || summary.source?.object_name || 'Omni Migration';
  const items = [];
  const item = (id, kind, status, target_name, target_expression, note) => items.push({ id, kind, status, target_name: target_name || '', ...(target_expression ? { target_expression } : {}), ...(note ? { note } : {}) });
  const gaps = []; const warnings = [];
  const gap = (kind, detail, extra = {}) => gaps.push({ kind, detail, ...extra });
  const warn = (w) => { if (!warnings.includes(w)) warnings.push(w); };

  const dsById = new Map((summary.data_sources || []).map((d) => [d.id, withConnection(d, connections?.[d.id])]));
  const firstDs = [...dsById.values()][0];
  const dialect = dialectOf(firstDs?.type);
  if (!firstDs) gap('connection', 'the summary names no data source: the views assume Snowflake SQL; set the Omni connection and check the SQL dialect');
  const kinds = new Set([...dsById.values()].map((d) => dialectOf(d.type)));
  if (kinds.size > 1) gap('connection', `data sources of several warehouse types (${[...kinds].join(', ')}): an Omni model has one connection; split the model or consolidate the data`);
  const q = (c) => quoteIdent(dialect, c);

  // ------------------------------------------------------------------ views (one per summary table)
  const views = new Map();   // summary table name -> view
  const cols = new Map();    // 'T.C' (columns and calculated fields) -> { view, field, type }
  const byFieldName = new Map(); // calculated field name -> 'T.C'
  const usedViews = new Set();
  const newView = (t) => {
    let vn = snake(t.name); let k = 2;
    while (usedViews.has(vn)) vn = `${snake(t.name)}_${k++}`;
    usedViews.add(vn);
    return { name: vn, table: t, dims: new Map(), measures: new Map(), fieldNames: new Set(), placeholder: false, src: null, notes: [] };
  };
  const fieldName = (v, base) => { let n = snake(base); let k = 2; while (v.fieldNames.has(n)) n = `${snake(base)}_${k++}`; v.fieldNames.add(n); return n; };

  for (const t of summary.tables) {
    const v = newView(t);
    views.set(t.name, v);
    const ph = t.physical || {};
    const load = ph.load?.length ? ph.load : (ph.sql || ph.table) ? [{ kind: 'warehouse', data_source: t.data_source, relation: ph.sql ? { kind: 'sql', sql: ph.sql } : { kind: 'table', database: ph.database, schema: ph.schema, table: ph.table } }] : [];
    const ds = dsById.get(load[0]?.data_source || t.data_source) || firstDs;
    const why = [];
    if (load.length === 1 && load[0].kind === 'warehouse' && !load[0].filter && !load[0].unpivot) {
      const r = load[0].relation || {};
      if (r.kind === 'sql' && r.sql) v.src = { sql: r.sql };
      else if (r.table) v.src = { schema: r.schema || ds?.schema || ds?.connection?.schema, table: r.table, database: r.database || ds?.database };
      else why.push('no warehouse table or SQL');
    } else if (load.length === 1 && load[0].kind === 'inline' && load[0].data?.header?.length) {
      const { header, rows } = load[0].data;
      const lit = (x) => (x === null || x === undefined || x === '' ? 'NULL' : /^-?\d+(\.\d+)?$/.test(String(x).trim()) ? String(x).trim() : sqlStr(x));
      const sel = (r) => `SELECT ${header.map((h, k) => `${lit(r[k])} AS ${q(h)}`).join(', ')}`;
      v.src = { sql: rows.length ? rows.map(sel).join('\nUNION ALL\n') : `${sel(header.map(() => null))} WHERE 1 = 0` };
    } else if (!load.length) why.push('no physical source in the summary');
    else {
      const k = load.map((s) => s.kind);
      if (load.length > 1) why.push(`${load.length} load steps (${k.join(', ')}) combined`);
      else if (load[0].kind === 'warehouse') why.push(`a load step with ${load[0].filter ? 'a filter' : 'an unpivot'} applied`);
      else why.push(`a ${k[0]} source (${k[0] === 'power_query' || k[0] === 'dax_table' ? 'Power BI-only logic' : load[0].path || load[0].format || 'not in the warehouse'})`);
    }
    if (!v.src) {
      v.placeholder = true;
      v.src = { table: ph.table || t.source_ref || t.name, placeholder: true };
      v.notes.push(why.join('; '));
      gap('table', `${t.name}: ${why.join('; ')}: Omni reads tables in the warehouse; land the data there (or write a view) and set schema / table_name in ${v.name}.view`, { table: t.name });
    }
    for (const c of t.columns) {
      const f = fieldName(v, c.name);
      const d = { sql: q(c.physical_name || c.name) };
      if (snake(c.name) !== c.name) d.label = c.name;
      if (c.hidden) d.hidden = true;
      if (c.english && !/^Column /.test(c.english)) d.description = c.english;
      const fmt = omniFormatOf(c.format);
      if (fmt) d.format = fmt;
      v.dims.set(f, d);
      cols.set(`${t.name}.${c.name}`, { view: v, field: f, type: c.type });
    }
    item(t.id, 'table', v.placeholder ? 'placeholder' : 'built', `${v.name}.view`, v.src.sql ? undefined : [v.src.schema, v.src.table].filter(Boolean).join('.'), v.placeholder ? v.notes.join('; ') : undefined);
  }
  const keyOf = (c) => `${c.view.name}.${c.field}`;
  const colOf = (ref) => { const c = cols.get(ref); if (!c) throw new TranslationGap(`unknown field ${ref}`); return c; };
  const firstView = [...views.values()][0];

  // calculated fields: allocate names first (formulas reference each other)
  for (const c of summary.calculated_fields) {
    const v = views.get(c.table);
    if (!v) continue;
    const f = fieldName(v, c.name);
    cols.set(`${c.table}.${c.name}`, { view: v, field: f, type: c.type, calc: c });
    byFieldName.set(c.name, `${c.table}.${c.name}`);
  }
  const resolveName = (name) => (name.startsWith('field:') ? byFieldName.get(name.slice(6)) || name : name);

  // ------------------------------------------------------------------ SQL renderer
  const lookup = (vRef, kRef) => {
    const a = colOf(resolveName(vRef)); const b = colOf(resolveName(kRef));
    if (a.view !== b.view || a.calc || b.calc) throw new TranslationGap('LOOKUP over two columns of one table');
    if (a.view.placeholder) throw new TranslationGap(`LOOKUP table ${a.view.table.name} has no warehouse source`);
    const s = a.view.src;
    const phys = (c) => q(a.view.table.columns.find((x) => cols.get(`${a.view.table.name}.${x.name}`) === c)?.physical_name || a.view.table.columns.find((x) => cols.get(`${a.view.table.name}.${x.name}`) === c)?.name);
    return { from: s.sql ? `(${s.sql})` : [s.schema, s.table].filter(Boolean).map(q).join('.'), value: phys(a), key: phys(b) };
  };
  const rowSql = (extraRef) => new OmniSql(dialect, {
    ref: (name) => {
      if (extraRef) { const x = extraRef(name); if (x) return x; }
      if (name.startsWith('metric:')) throw new TranslationGap(`metric ${name.slice(7)} inside a row-level expression`);
      if (name.startsWith('param:')) throw new TranslationGap(`parameter ${name.slice(6)}: Omni models have no parameters`);
      if (name.startsWith('user:')) throw new TranslationGap(`${name} outside a security rule`);
      const c = colOf(resolveName(name));
      return `\${${keyOf(c)}}`;
    },
    typeOf: (name) => cols.get(resolveName(name))?.type || null,
    lookup,
  });
  const take = (S) => { for (const w of S.warnings) warn(w); };

  // ------------------------------------------------------------------ calculated fields -> dimensions
  const metricReaders = new Set();
  for (const c of summary.calculated_fields) {
    const cc = cols.get(`${c.table}.${c.name}`);
    if (!cc) { item(c.id, 'calculated_field', 'skipped', '', null, `table ${c.table} is not in the summary`); continue; }
    const d = { label: c.name };
    if (c.hidden) d.hidden = true;
    const fmt = omniFormatOf(c.format); if (fmt) d.format = fmt;
    let status = c.confidence === 'exact' ? 'built' : 'adapted'; let note = c.notes; let sql;
    try {
      if (!c.formula) throw new TranslationGap(`unresolved: ${oneLine(c.source_expression)}`);
      const S = rowSql();
      sql = S.row(parse(c.formula));
      take(S);
      if (S.warnings.length) { status = 'adapted'; note = [note, ...S.warnings].filter(Boolean).join('; '); }
      d.description = oneLine(`${c.english || ''}${c.source_expression ? ` Source: ${c.source_expression}` : ''}`) || undefined;
    } catch (e) {
      if (!(e instanceof TranslationGap)) throw e;
      if (/metric .* inside a row-level/.test(e.message)) metricReaders.add(`${c.table}.${c.name}`);
      status = 'placeholder'; note = e.message.startsWith('unresolved') ? e.message : `Omni: ${e.message}`; sql = 'NULL';
      d.description = oneLine(`UNTRANSLATED — ${note}.${c.source_expression ? ` Source: ${c.source_expression}` : ''}${c.formula ? ` Neutral: ${c.formula}` : ''}`);
      gap('calc', note, { table: c.table, field: c.name, formula: c.source_expression || c.formula });
    }
    d.sql = sql;
    if (!d.description) delete d.description;
    cc.view.dims.set(cc.field, d);
    if (status === 'placeholder') cc.placeholder = true;
    item(c.id, 'calculated_field', status, `${keyOf(cc)}`, sql === 'NULL' ? undefined : sql, note);
  }

  // ------------------------------------------------------------------ relationships
  const relationships = [];
  for (const r of summary.relationships || []) {
    const id = `rel:${r.from}->${r.to}`;
    // a join on several columns: [from] / [to] lists, ANDed in on_sql
    const pairs = [r.from].flat().map((f, k) => [cols.get(f), cols.get([r.to].flat()[k])]);
    const [a, b] = pairs[0];
    if (pairs.some(([x, y]) => !x || !y || x.view !== a.view || y.view !== b.view)) { item(id, 'relationship', 'skipped', '', null, 'unknown column'); continue; }
    if (r.active === false) {
      item(id, 'relationship', 'skipped', '', null, 'inactive relationship: an Omni topic joins along one path');
      gap('relationship', `inactive relationship ${r.from} -> ${r.to} not created: add it as an aliased join in a topic if a metric needs it`);
      continue;
    }
    const card = { many_to_one: 'many_to_one', one_to_one: 'one_to_one', many_to_many: 'many_to_many', one_to_many: 'one_to_many' }[r.cardinality] || 'many_to_one';
    const on = pairs.map(([x, y]) => `\${${keyOf(x)}} = \${${keyOf(y)}}`).join(' AND ');
    relationships.push({ fromView: a.view.name, toView: b.view.name, on, card });
    // one primary key per view: only a single-column key marks it (a composite key has no single primary-key dimension)
    if ((card === 'many_to_one' || card === 'one_to_one') && pairs.length === 1) { const pk = b.view.dims.get(b.field); if (pk && !b.calc) pk.primary_key = true; }
    item(id, 'relationship', 'built', `${a.view.name} -> ${b.view.name}`, on, pairs.length > 1 ? 'composite key: no primary_key set on the one side, so Omni cannot de-duplicate fan-out on it' : undefined);
  }

  // ------------------------------------------------------------------ parameters (no Omni model equivalent)
  for (const p of summary.parameters || []) {
    item(p.id, 'parameter', 'skipped', '', null, 'Omni models have no parameters: use a dashboard filter / control, or a templated filter in a view');
    gap('parameter', `parameter ${p.name} (${p.english || p.type}) not built: Omni has no model parameter; metrics that read it are placeholders`);
  }

  // ------------------------------------------------------------------ metrics
  const metricByName = new Map(summary.metrics.map((m) => [m.name, m]));
  const built = new Map(); // metric name -> { view, field, placeholder, single? }
  const homeView = (m) => views.get(m.home_table) || null;

  // the metric's formula as a tree whose aggregates are { t: 'agg' } nodes carrying modifiers
  const modsOf = (m) => {
    const g = m.grain || {};
    const ignore = g.ignore_filters_on || [];
    const all = ignore.includes('*');
    const filters = (m.filters || []).map((f) => {
      const ast = parse(f);
      const fc = safeRefs(f).filter((r) => !r.includes(':'));
      return { ast, text: f, replace: all || (fc.length > 0 && fc.every((c) => ignore.includes(c))) };
    });
    const overridden = new Set(filters.filter((f) => f.replace).flatMap((f) => safeRefs(f.text)));
    return {
      filters, ignoreAll: all, ignoreCols: ignore.filter((c) => c !== '*' && !overridden.has(c)),
      grain: ['fixed', 'include', 'exclude'].includes(g.type) ? { type: g.type, dims: g.dimensions || [], keep: !!g.keep_selections, aggregate: g.aggregate } : null,
      filterTables: m.filter_tables || [],
    };
  };
  const hasMods = (md) => md.filters.length || md.ignoreAll || md.ignoreCols.length || md.grain || md.filterTables.length;
  const applyMods = (node, md) => {
    const cur = node.mods;
    if (md.grain && cur.grain) throw new TranslationGap('a level of detail over a metric that has its own level of detail');
    if (md.grain && md.grain.type === 'include' && (cur.filters.length || cur.ignoreAll)) throw new TranslationGap('include grain over a filtered metric');
    for (const f of md.filters) {
      const cs = safeRefs(f.text);
      if (cur.filters.some((x) => safeRefs(x.text).some((c) => cs.includes(c)))) throw new TranslationGap(`two filters on ${cs.join(', ')} (outer metric over a filtered metric)`);
    }
    node.mods = { filters: [...cur.filters, ...md.filters], ignoreAll: cur.ignoreAll || md.ignoreAll, ignoreCols: [...new Set([...cur.ignoreCols, ...md.ignoreCols])], grain: cur.grain || md.grain, filterTables: [...cur.filterTables, ...md.filterTables] };
  };
  const emptyMods = () => ({ filters: [], ignoreAll: false, ignoreCols: [], grain: null, filterTables: [] });
  const mapTree = (n, fn) => {
    const r = fn(n);
    if (r !== undefined) return r;
    if (!n || typeof n !== 'object') return n;
    const out = Array.isArray(n) ? [] : {};
    for (const [k, v] of Object.entries(n)) {
      if (Array.isArray(v)) out[k] = v.map((x) => (Array.isArray(x) ? x.map((y) => mapTree(y, fn)) : mapTree(x, fn)));
      else if (v && typeof v === 'object') out[k] = mapTree(v, fn);
      else out[k] = v;
    }
    return out;
  };
  const walkAgg = (n, fn) => { if (!n || typeof n !== 'object') return; if (n.t === 'agg') { fn(n); return; } for (const v of Object.values(n)) { if (Array.isArray(v)) v.forEach((x) => (Array.isArray(x) ? x.forEach((y) => walkAgg(y, fn)) : walkAgg(x, fn))); else if (v && typeof v === 'object') walkAgg(v, fn); } };
  // aggregates -> agg nodes; metric refs -> inlined (inline) or kept as { t: 'mref' }
  const tree = (m, inline, stack = []) => {
    if (stack.includes(m.name)) throw new TranslationGap(`circular reference through ${m.name}`);
    if (!m.formula) throw new TranslationGap(stack.length ? `depends on unresolved metric ${m.name}` : `unresolved: ${oneLine(m.source_expression)}`);
    if (m.window) throw new TranslationGap(`${stack.length ? `depends on ${m.name}: ` : ''}window ${m.window.type} has no Omni model form (add an Omni table calculation on the tile)`);
    if (m.time_intelligence) throw new TranslationGap(`${stack.length ? `depends on ${m.name}: ` : ''}time intelligence ${m.time_intelligence.type} has no Omni model form (use period-over-period settings or a filtered tile)`);
    const t = mapTree(parse(m.formula), (n) => {
      if (n?.t === 'call' && AGG_FNS.has(n.fn)) {
        if (n.fn === 'COUNTIF' || n.fn === 'SUMIF' || n.fn === 'ANY_VALUE' || n.fn === 'APPROX_COUNT_DISTINCT') throw new TranslationGap(`aggregate ${n.fn}`);
        const star = n.star || (n.fn === 'COUNT' && !n.distinct && n.args.length === 1 && ['num', 'str'].includes(n.args[0].t));
        const fn = n.fn === 'COUNT' && n.distinct ? 'COUNT_DISTINCT' : n.fn;
        return { t: 'agg', fn, arg: star ? null : n.args[0], p: fn === 'PERCENTILE' ? n.args[1] : undefined, home: m.home_table, mods: emptyMods() };
      }
      if (n?.t === 'ref' && n.name.startsWith('metric:')) {
        const x = metricByName.get(n.name.slice(7));
        if (!x) throw new TranslationGap(`unknown metric ${n.name.slice(7)}`);
        if (!inline) return { t: 'mref', name: x.name };
        return { t: 'paren', a: tree(x, true, [...stack, m.name]) };
      }
      return undefined;
    });
    const md = modsOf(m);
    if (hasMods(md)) walkAgg(t, (a) => applyMods(a, md));
    return t;
  };
  const unparen = (n) => (n?.t === 'paren' ? unparen(n.a) : n);

  // simple column-vs-literal predicate -> Omni measure / query filter conditions
  const litOf = (x) => { x = unparen(x); if (x.t === 'num') return Number(x.v); if (x.t === 'str') return x.v; if (x.t === 'bool') return x.v; return undefined; };
  const simplePred = (n) => {
    n = unparen(n);
    if (n.t === 'bin' && n.op === 'AND') { const a = simplePred(n.a); const b = simplePred(n.b); return a && b ? [...a, ...b] : null; }
    const colRef = (x) => { x = unparen(x); if (x.t !== 'ref' || x.name.includes(':') && !x.name.startsWith('field:')) return null; const c = cols.get(resolveName(x.name)); return c && !c.placeholder ? c : null; };
    if (n.t === 'bin' && OPS[n.op]) {
      let c = colRef(n.a); let v = litOf(n.b); let op = n.op;
      if (!c) { c = colRef(n.b); v = litOf(n.a); op = FLIP[n.op]; }
      return c && v !== undefined ? [{ key: keyOf(c), cond: { [OPS[op]]: v } }] : null;
    }
    if (n.t === 'in') { const c = colRef(n.a); const vals = n.list.map(litOf); return c && !vals.some((x) => x === undefined) ? [{ key: keyOf(c), cond: { [n.not ? 'not' : 'is']: vals } }] : null; }
    if (n.t === 'between' && !n.not) { const c = colRef(n.a); const lo = litOf(n.lo); const hi = litOf(n.hi); return c && lo !== undefined && hi !== undefined ? [{ key: keyOf(c), cond: { between: [lo, hi] } }] : null; }
    const c = colRef(n);
    if (c && c.type === 'boolean') return [{ key: keyOf(c), cond: { is: true } }];
    return null;
  };
  const mergeConds = (preds) => {
    const out = {};
    for (const p of preds) {
      if (!out[p.key]) { out[p.key] = { ...p.cond }; continue; }
      const cur = out[p.key];
      const lo = cur.greater_than_or_equal_to ?? p.cond.greater_than_or_equal_to; const hi = cur.less_than_or_equal_to ?? p.cond.less_than_or_equal_to;
      if (Object.keys(cur).length === 1 && Object.keys(p.cond).length === 1 && lo !== undefined && hi !== undefined) out[p.key] = { between: [lo, hi] };
      else return null;
    }
    return out;
  };

  // one aggregate -> { view, spec, notes }
  const aggSpec = (a, measureName) => {
    const notes = [];
    const S = rowSql();
    const mods = a.mods;
    let arg = a.arg ? S.row(a.arg) : null;
    const viewsIn = a.arg ? [...new Set(refsOf(a.arg).filter((r) => r.t === 'ref').map((r) => cols.get(resolveName(r.name))?.view).filter(Boolean))] : [];
    const home = views.get(a.home) || null;
    const view = (home && viewsIn.includes(home) ? home : viewsIn[0]) || home || firstView;
    // filters
    const spec = {};
    const simple = []; const complex = [];
    for (const f of mods.filters) {
      const refs = safeRefs(f.text);
      if (refs.some((r) => r.startsWith('metric:'))) throw new TranslationGap(`filter ${f.text} compares with a metric`);
      if (refs.some((r) => r.startsWith('param:'))) throw new TranslationGap(`filter ${f.text} reads a parameter: Omni models have no parameters`);
      const p = simplePred(f.ast);
      if (p) simple.push(...p.map((x) => ({ ...x, replace: f.replace })));
      else if (f.replace) throw new TranslationGap(`filter ${f.text} replaces the report's selection but is not a column-vs-value condition`);
      else complex.push(S.row(f.ast));
    }
    if (simple.length) {
      const merged = mergeConds(simple);
      if (!merged) throw new TranslationGap('two filters on one column that do not combine');
      for (const [k, c] of Object.entries(merged)) { if (simple.some((x) => x.key === k && x.replace)) c.cancel_query_filter = true; }
      spec.filters = merged;
    }
    if (complex.length) {
      const cond = complex.join(' AND ');
      arg = arg === null ? `CASE WHEN ${cond} THEN 1 END` : `CASE WHEN ${cond} THEN ${arg} END`;
      if (a.arg === null && a.fn === 'COUNT') notes.push('a filtered row count became a count of CASE WHEN … THEN 1 END (non-null values)');
    }
    if (mods.ignoreCols.length) throw new TranslationGap(`ignores the report's filter on ${mods.ignoreCols.join(', ')}: an Omni measure can only drop every query filter`);
    // aggregate
    if (CUSTOM_AGG.has(a.fn)) {
      if (mods.grain || mods.ignoreAll) throw new TranslationGap(`${a.fn} with a level of detail`);
      Object.assign(spec, { sql: S.aggregate(a.fn, arg) });
      notes.push(`${a.fn} written as a SQL aggregate (Omni has no aggregate_type for it)`);
    } else {
      const at = OMNI_AGG[a.fn];
      if (!at) throw new TranslationGap(`aggregate ${a.fn}`);
      spec.aggregate_type = at;
      if (arg !== null) spec.sql = arg;
      if (at === 'percentile') {
        const p = a.p && litOf(a.p);
        if (typeof p !== 'number' || p < 0 || p > 1) throw new TranslationGap('PERCENTILE needs a literal fraction');
        spec.percentile = Math.round(p * 10000) / 100;
        notes.push('PERCENTILE -> aggregate_type percentile (Omni interpolation; verify with parity)');
      }
      if (a.fn === 'COUNT' && a.arg) warn(`COUNT(${oneLine(a.arg.raw || 'x')}) -> Omni count of the SQL's non-null values`);
      const g = mods.grain;
      const dimKeys = (ds) => ds.map((d) => keyOf(colOf(resolveName(d))));
      if (g?.type === 'exclude') throw new TranslationGap('exclude grain (one dimension removed from the view) has no Omni measure form');
      if (g?.type === 'include') {
        const outer = OUTER[g.aggregate || 'sum'];
        if (!outer) throw new TranslationGap(`include grain re-aggregated with ${g.aggregate}`);
        if (mods.ignoreAll) throw new TranslationGap('include grain that also ignores the report filters');
        spec.level_of_detail = { aggregate_type: at, always_include: dimKeys(g.dims) };
        spec.aggregate_type = outer;
      } else if (g?.type === 'fixed') {
        spec.level_of_detail = { aggregate_type: at, fixed: dimKeys(g.dims), ...(!g.keep || mods.ignoreAll ? { cancel_query_filters: true } : {}) };
        if (at === 'percentile') spec.level_of_detail.percentile = spec.percentile;
      } else if (mods.ignoreAll) {
        spec.level_of_detail = { aggregate_type: at, fixed: [], cancel_query_filters: true };
      }
    }
    if (mods.filterTables.length) {
      notes.push(`counts only rows related to ${mods.filterTables.join(', ')}: tiles use a topic based on that table`);
    }
    take(S); notes.push(...S.warnings);
    return { view, spec, notes, preferView: mods.filterTables.map((t) => views.get(t)?.name).find(Boolean) };
  };

  // allocate metric fields on their home view first (derived measures reference each other by name)
  for (const m of summary.metrics) {
    const v = homeView(m) || (() => {
      try { const t = m.formula && safeRefs(m.formula).map((r) => cols.get(resolveName(r))?.view).find(Boolean); return t; } catch { return null; }
    })() || firstView;
    if (!v) continue;
    built.set(m.name, { view: v, field: fieldName(v, m.name), placeholder: true });
  }
  const ms = order(summary.metrics, (m) => `metric:${m.name}`, (m) => [m.formula, ...(m.filters || [])].filter(Boolean).flatMap(safeRefs));
  for (const m of ms) {
    const b = built.get(m.name);
    if (!b) { item(m.id, 'metric', 'skipped', '', null, 'no table to hold it'); continue; }
    const desc = oneLine(`${m.english || ''}${m.source_expression ? ` Source: ${m.source_expression}` : ''}`);
    let status = m.confidence === 'exact' ? 'built' : 'adapted'; let note = m.notes; let measure; let expr;
    const notes = [];
    try {
      const own = modsOf(m);
      const t = unparen(tree(m, !!hasMods(own)));
      if (t.t === 'agg') {
        const r = aggSpec(t, m.name);
        notes.push(...r.notes); b.preferView = r.preferView;
        measure = { ...r.spec };
        if (r.view !== b.view) {
          // the measure belongs where its columns are: move it there
          b.view.fieldNames.delete(b.field);
          b.view = r.view; b.field = fieldName(r.view, m.name);
        }
      } else {
        // derived: aggregates -> hidden helpers, metric refs -> ${view.measure}
        const subs = new Map(); let k = 0;
        const t2 = mapTree(t, (n) => {
          if (n?.t === 'agg') {
            const r = aggSpec(n, m.name);
            notes.push(...r.notes); b.preferView ||= r.preferView;
            const hf = fieldName(r.view, `${m.name}_part_${++k}`);
            r.view.measures.set(hf, { ...r.spec, hidden: true, description: `part of "${m.name}"` });
            const tok = `__omni:${subs.size}`; subs.set(tok, `\${${r.view.name}.${hf}}`);
            return { t: 'ref', name: tok };
          }
          if (n?.t === 'mref') {
            const x = built.get(n.name);
            if (!x || x.placeholder) throw new TranslationGap(`depends on ${n.name}, which is a placeholder`);
            b.preferView ||= x.preferView;
            const tok = `__omni:${subs.size}`; subs.set(tok, `\${${x.view.name}.${x.field}}`);
            return { t: 'ref', name: tok };
          }
          return undefined;
        });
        const S = rowSql((nm) => subs.get(nm));
        let sql;
        try { sql = S.row(t2); } catch (e) {
          if (e instanceof TranslationGap && /^unknown field|^bare/.test(e.message)) throw new TranslationGap(`a column outside an aggregate (${e.message})`);
          throw e;
        }
        take(S); notes.push(...S.warnings);
        measure = { sql };
      }
      expr = measure.sql || measure.aggregate_type;
      if (notes.length) { status = 'adapted'; note = [note, ...notes].filter(Boolean).join('; '); }
      b.placeholder = false;
    } catch (e) {
      if (!(e instanceof TranslationGap)) throw e;
      status = 'placeholder'; note = e.message.startsWith('unresolved') ? e.message : `Omni: ${e.message}`;
      measure = { sql: 'NULL' };
      gap('calc', note, { table: b.view.table.name, field: m.name, formula: m.source_expression || m.formula });
    }
    const d = { label: m.name, ...measure };
    if (status === 'placeholder') d.description = oneLine(`UNTRANSLATED — ${note}.${m.source_expression ? ` Source: ${m.source_expression}` : ''}${m.formula ? ` Neutral: ${m.formula}` : ''}`);
    else if (desc) d.description = desc;
    const fmt = omniFormatOf(m.format); if (fmt) d.format = fmt;
    if (m.hidden) d.hidden = true;
    b.view.measures.set(b.field, d);
    item(m.id, 'metric', status, `${b.view.name}.${b.field}`, status === 'placeholder' ? undefined : (typeof expr === 'string' ? expr : JSON.stringify(measure)), note);
  }
  if (metricReaders.size) warn(`calculated fields reading a metric (${[...metricReaders].join(', ')}) are placeholders: in Omni, build them as a query view aggregated at the metric's grain and join it back`);

  // ------------------------------------------------------------------ topics (ATA's rule: one per fact, loner and measured dimension view)
  const vlist = [...views.values()];
  const T = { views: new Map(vlist.map((v) => [v.name, { name: v.name, skipped: false, pbi: { name: v.table.name, measures: [...v.measures.keys()] } }])), relationships, topics: [] };
  OmniModel.prototype.addTopics.call(T);
  const topicFor = (viewNames, preferred) => OmniModel.prototype.topicFor.call(T, viewNames, preferred);

  // ------------------------------------------------------------------ security -> access_filters
  const accessFilters = []; // { view, field: key, user_attribute }
  for (const [k, s] of (summary.security || []).entries()) {
    const id = s.id || 'security';
    let done = null;
    try {
      if (!s.rule) throw new TranslationGap('no neutral rule');
      const n = unparen(parse(s.rule));
      if (n.t !== 'bin' || n.op !== '=') throw new TranslationGap('only `column = user attribute` rules map to access filters');
      const side = (x) => unparen(x);
      let [c, u] = [side(n.a), side(n.b)];
      if (c.t === 'ref' && c.name.startsWith('user:')) [c, u] = [u, c];
      if (c.t !== 'ref' || u.t !== 'ref' || !u.name.startsWith('user:')) throw new TranslationGap('the rule compares a column with a fixed value: Omni access filters need a user attribute (give the role\'s users an attribute and filter on it)');
      const cc = colOf(resolveName(c.name));
      const attr = u.name === 'user:email' ? 'omni_user_email' : u.name.replace(/^user:attribute:/, '');
      accessFilters.push({ view: cc.view.name, field: keyOf(cc), user_attribute: attr });
      done = { status: u.name === 'user:email' ? 'adapted' : 'built', note: u.name === 'user:email' ? 'access filter on the user\'s email attribute (omni_user_email); check the attribute in Omni' : undefined, target: `access_filters ${keyOf(cc)} = ${attr}` };
    } catch (e) {
      if (!(e instanceof TranslationGap)) throw e;
      done = { status: 'skipped', note: e.message, target: '' };
      gap('security', `${s.english}: ${e.message}`);
    }
    if (!items.some((i) => i.id === id)) item(id, 'security', done.status, done.target, null, done.note);
    void k;
  }

  // ------------------------------------------------------------------ dashboards
  const filterById = new Map((summary.filters || []).map((f) => [f.id, f]));
  const filterState = new Map(); // filter id -> { status, note }
  const fieldRef = (ref) => {
    if (ref.startsWith('metric:')) { const b = built.get(ref.slice(7)); return b ? { key: `${b.view.name}.${b.field}`, view: b.view.name, measure: true, placeholder: b.placeholder, prefer: b.preferView } : null; }
    const c = cols.get(resolveName(ref));
    return c ? { key: keyOf(c), view: c.view.name, measure: false, placeholder: c.placeholder } : null;
  };
  const dashboards = []; const files = {}; const parityPlan = [];
  let tileCount = 0;
  for (const p of summary.pages || []) {
    const tiles = [];
    for (const v of p.visuals || []) {
      const notes = [];
      if (NO_TILE.has(v.kind)) {
        const what = v.kind === 'filter_control' ? `filter control on ${(v.fields?.values || []).join(', ')}: add an Omni dashboard filter on that field` : v.kind === 'text' ? `text "${oneLine(v.text).slice(0, 80)}": add a markdown tile` : `${v.kind}: not carried to Omni`;
        item(v.id, 'visual', 'skipped', '', null, what);
        gap('dashboard', `${p.name}: ${what}`, { page: p.name });
        continue;
      }
      const chartType = CHART[v.kind] || 'table';
      if (!CHART[v.kind] || APPROX.has(v.kind)) notes.push(`${v.kind} shown as Omni ${chartType}`);
      const dims = []; const meas = []; const pivots = [];
      for (const role of FIELD_ROLES) {
        for (const ref of v.fields?.[role] || []) {
          const r = fieldRef(ref);
          if (!r) { notes.push(`field ${ref} not in the model`); continue; }
          if (r.placeholder) notes.push(`${ref} is a placeholder (shows NULL)`);
          (r.measure ? meas : dims).push(r);
          if (role === 'columns' && v.kind === 'pivot' && !r.measure) pivots.push(r.key);
        }
      }
      if (!dims.length && !meas.length) { item(v.id, 'visual', 'skipped', '', null, 'no fields in the model'); continue; }
      const topic = topicFor([...dims, ...meas].map((x) => x.view), meas.find((x) => x.prefer)?.prefer || meas[0]?.view);
      if (!topic) {
        const why = `its fields span views no single topic joins (${[...new Set([...dims, ...meas].map((x) => x.view))].join(', ')})`;
        item(v.id, 'visual', 'skipped', '', null, why); gap('dashboard', `${p.name} / ${v.title || v.kind}: ${why}`, { page: p.name });
        continue;
      }
      // filters: visual filters, plus fixed page / global conditions
      const tileFilters = {};
      const fixed = (summary.filters || []).filter((f) => f.condition && (!f.control || f.control.kind === 'none') && f.scope !== 'visual' && (f.scope === 'global' || (f.applies_to || []).includes(p.id)));
      for (const f of [...(v.filters || []).map((id) => filterById.get(id)).filter((f) => f && f.scope === 'visual'), ...fixed]) {
        let ok = false;
        if (f.condition) {
          try {
            const preds = simplePred(parse(f.condition));
            const merged = preds && mergeConds(preds);
            if (merged && Object.keys(merged).every((k) => !tileFilters[k])) { Object.assign(tileFilters, merged); ok = true; }
          } catch { /* not simple */ }
        }
        const prev = filterState.get(f.id);
        if (ok) filterState.set(f.id, prev?.status === 'skipped' ? prev : { status: 'built', target: `tile filter on ${v.title || v.id}` });
        else {
          const why = f.condition ? `condition ${f.condition} is not a column-vs-value filter Omni tiles take` : 'no fixed condition';
          filterState.set(f.id, { status: 'skipped', note: why });
          notes.push(`filter ${f.english || f.id} not applied: add it in Omni`);
          gap('dashboard', `${p.name} / ${v.title || v.kind}: filter "${f.english || f.condition}" not applied (${why})`, { page: p.name });
        }
      }
      const fields = [...new Set([...dims, ...meas].map((x) => x.key))];
      let sorts = (v.sort || []).map((s) => { const r = fieldRef(s.by); return r && fields.includes(r.key) ? { column_name: r.key, sort_descending: s.direction !== 'asc' } : null; }).filter(Boolean);
      let limit = chartType === 'kpi' ? 1 : 1000;
      if (v.top_n?.n) {
        const by = v.top_n.by && fieldRef(v.top_n.by); const f = v.top_n.field && fieldRef(v.top_n.field);
        if (by?.measure && fields.includes(by.key) && dims.length === 1 && (!f || f.key === dims[0].key)) { sorts = [{ column_name: by.key, sort_descending: true }]; limit = v.top_n.n; }
        else notes.push(`top ${v.top_n.n} not applied (Omni limits the whole query: the tile must show one dimension and the ranking metric)`);
      }
      if (!sorts.length && meas.length && dims.length && !/line|area/.test(chartType)) sorts = [{ column_name: meas[0].key, sort_descending: true }];
      const query = { table: topic.base_view, fields, sorts, filters: tileFilters, limit, pivots, calculations: [], join_paths_from_topic_name: topic.name };
      const key = hash(p.id, v.id);
      const pos = v.position || { col: 0, row: tiles.length * 6, width: 6, height: 6 };
      tiles.push({ key, name: v.title || meas.map((x) => x.key).join(', ') || v.kind, topicName: topic.name, chartType, query,
        lg: { i: key, x: Math.max(0, Math.min(23, pos.col * 2)), y: Math.round(pos.row * 4 / 3), w: Math.max(2, pos.width * 2), h: Math.max(2, Math.round(pos.height * 4 / 3)) } });
      item(v.id, 'visual', notes.length ? 'adapted' : 'built', `${p.name} / ${chartType}`, null, notes.join('; ') || undefined);
    }
    if (!tiles.length) { gap('dashboard', `${p.name}: no visual became a tile`, { page: p.name }); continue; }
    tileCount += tiles.length;
    const dname = (summary.pages.length > 1 ? `${modelName} - ${p.name}` : modelName);
    const identifier = snake(dname).replace(/_/g, '-').slice(0, 48).replace(/^-+|-+$/g, '') || undefined;
    const qp = (t) => ({ type: 'query', name: t.name.slice(0, 144), topicName: t.topicName, prefersChart: true, automaticVis: false, isSql: false, query: { ...t.query, visConfig: { chartType: t.chartType } }, visConfig: { chartType: t.chartType } });
    const v2 = { modelId: '<OMNI_SHARED_MODEL_ID>', name: dname, description: `Migrated by BI Migrator from page "${p.name}"`, queryPresentations: { data: Object.fromEntries(tiles.map((t) => [t.key, qp(t)])), order: tiles.map((t) => t.key) } };
    const imp = {
      baseModelId: '<OMNI_SHARED_MODEL_ID>', exportVersion: '0.1', document: { name: dname }, ...(identifier ? { identifier } : {}), workbookModel: {}, queryModels: {},
      dashboard: {
        metadataVersion: 2,
        metadata: { hiddenTiles: [], layouts: { lg: tiles.map((t) => t.lg) }, textTiles: [], tileControlMap: {}, tileFilterMap: {}, tileSettings: {} },
        queryPresentationCollection: { filterOrder: [], queryPresentationCollectionMemberships: tiles.map((t) => ({ queryPresentation: { id: t.key, miniUuid: t.key, queryIdentifierMapKey: t.key, name: t.name, topicName: t.topicName, prefersChart: true, automaticVis: false, isSql: false, query: { ...t.query, visConfig: { chartType: t.chartType } }, visConfig: { chartType: t.chartType } } })) },
      },
    };
    const safe = snake(p.name) || 'page';
    files[`dashboards/${safe}.import.json`] = JSON.stringify(imp, null, 2) + '\n';
    files[`dashboards/${safe}.v2.json`] = JSON.stringify(v2, null, 2) + '\n';
    dashboards.push({ page: p.name, name: dname, tiles: tiles.length });
  }
  for (const f of summary.filters || []) {
    const s = filterState.get(f.id);
    if (s) { item(f.id, 'filter', s.status, s.target || '', f.condition || undefined, s.note); continue; }
    if (f.control && f.control.kind !== 'none') {
      item(f.id, 'filter', 'skipped', '', f.condition || undefined, `user control (${f.control.kind}) on ${f.field}: add an Omni dashboard filter on that field`);
      gap('dashboard', `filter control on ${f.field} (${f.control.kind}): add an Omni dashboard filter`);
    } else item(f.id, 'filter', 'skipped', '', f.condition || undefined, 'applies to no tile that was built');
  }
  for (const i of summary.interactions || []) {
    const id = i.id || `int:${i.kind}`;
    if (i.kind === 'cross_filter') item(id, 'interaction', 'adapted', 'dashboard cross-filtering', null, 'turn on cross-filtering in the Omni dashboard settings');
    else { item(id, 'interaction', 'skipped', '', null, `${i.kind}: not built`); gap('dashboard', `interaction ${i.kind} (${i.english || ''}) not built`); }
  }

  // ------------------------------------------------------------------ parity plan: each check as an Omni query
  for (const pc of summary.parity_checks || []) {
    const m = built.get(pc.metric);
    if (!m || m.placeholder) continue;
    const by = (pc.by || []).map((r) => fieldRef(r)).filter(Boolean);
    const topic = topicFor([m.view.name, ...by.map((x) => x.view)], m.preferView || m.view.name);
    if (!topic) continue;
    parityPlan.push({ kind: by.length ? 'visual' : 'measure', id: pc.id, title: pc.english, omniQuery: { table: topic.base_view, fields: [...by.map((x) => x.key), `${m.view.name}.${m.field}`], sorts: [], filters: {}, limit: by.length ? 1000 : 1, pivots: [], calculations: [], join_paths_from_topic_name: topic.name }, ...(pc.expected ? { expected: pc.expected } : {}) });
  }

  // ------------------------------------------------------------------ files
  for (const v of vlist) {
    const doc = {};
    if (v.src.sql) doc.sql = { __block: v.src.sql };
    else { if (v.src.schema) doc.schema = v.src.schema; doc.table_name = v.src.table; }
    if (snake(v.table.name) !== v.table.name) doc.label = v.table.name;
    if (v.table.hidden) doc.hidden = true;
    if (v.table.english) doc.description = oneLine(v.table.english);
    doc.dimensions = Object.fromEntries(v.dims);
    if (v.measures.size) doc.measures = Object.fromEntries(v.measures);
    const header = [`# Generated by BI Migrator (compile/backends/omni) from summary table '${v.table.name}'`,
      v.src.database ? `# warehouse database: ${v.src.database} (the Omni connection's default database must be it, or qualify the schema)` : null,
      v.placeholder ? `# TODO: ${v.notes.join('; ')}: point schema / table_name at the warehouse copy of this data` : null].filter(Boolean).join('\n');
    files[`model/${v.name}.view`] = `${header}\n${toYaml(doc)}`;
  }
  files['model/relationships.yaml'] = toYaml(relationships.map((r) => ({ join_from_view: r.fromView, join_to_view: r.toView, join_type: 'always_left', on_sql: r.on, relationship_type: r.card })));
  for (const t of T.topics) {
    const af = accessFilters.filter((a) => t.views.has(a.view)).map((a) => ({ field: a.field, user_attribute: a.user_attribute }));
    files[`model/${t.name}.topic`] = toYaml({ base_view: t.base_view, label: t.label, joins: t.joins, ...(af.length ? { access_filters: af } : {}) });
  }
  if (!T.topics.length) gap('model', 'no topic: the model has no views with measures or joins');
  const conns = [...dsById.values()].map((d) => `- ${d.id}: ${d.type || 'unknown'}${d.host ? ` at ${d.host}` : ''}${d.database ? ` / ${d.database}` : ''}${d.schema ? ` / ${d.schema}` : ''}${d.connection?.warehouse ? ` (warehouse ${d.connection.warehouse})` : ''}`);
  const visibleMeasures = vlist.reduce((s, v) => s + [...v.measures.values()].filter((m) => !m.hidden).length, 0);
  const summaryCounts = { tables: vlist.length, measures: visibleMeasures, relationships: relationships.length, pages: dashboards.length, visuals: tileCount, topics: T.topics.length, dialect };
  files['README.md'] = [
    `# ${modelName}: Omni model and dashboards`, '',
    'Built by BI Migrator\'s compiler from the approved BI summary (no agent).', '',
    '## Connection', '', `SQL dialect: **${dialect}**. In Omni, create (or pick) the connection to:`, '', ...(conns.length ? conns : ['- (the summary names no data source)']), '',
    'Omni stores no credentials in the model: sign in on the connection in Omni.', '',
    '## Files', '',
    '- `model/*.view`, `model/relationships.yaml`, `model/*.topic`: the shared model (Git-synced layout). Publish to a **new branch** (write-omni `omni-api.mjs` `publishModel`), review it in Omni, then merge.',
    '- `dashboards/<page>.import.json`: `POST /api/unstable/documents/import` (keeps the layout); `dashboards/<page>.v2.json`: `POST /api/v2/documents`. Replace `<OMNI_SHARED_MODEL_ID>` with the model id.', '',
    '## Counts', '', ...Object.entries(summaryCounts).map(([k, v]) => `- ${k}: ${v}`), '',
    '## Gaps', '', ...(gaps.length ? gaps.map((g) => `- ${g.kind}${g.table ? ` (${g.table}${g.field ? ` / ${g.field}` : ''})` : g.page ? ` (${g.page})` : ''}: ${g.detail}`) : ['None.']), '',
    '## Warnings (built; verify with parity)', '', ...(warnings.length ? warnings.map((w) => `- ${w}`) : ['None.']), '',
  ].join('\n');

  const entry = T.topics[0] ? `model/${T.topics[0].name}.topic` : 'README.md';
  const res = {
    name: modelName, label: 'Omni', entry, files, gaps, warnings, parityPlan, summary: summaryCounts, dashboards,
    nextSteps: [
      `Create or pick the Omni connection (${dialect}) to the warehouse in README.md; check each view's schema / table_name.`,
      'Publish model/ to a new branch (write-omni scripts/lib/omni-api.mjs publishModel), review it in Omni, then merge.',
      'Import dashboards/*.import.json with the model id, then fix every placeholder (sql: NULL measures keep the source expression in their description) and every gap.',
      'Run parity: each parity-plan.json query through omni-api.mjs runQuery against the source numbers.',
    ],
  };
  return { res, items };
}

// ${param:X} in table SQL -> the parameter's default (core/sqlparams.mjs)
export const summaryToOmni = withSqlParams(summaryToOmniUnbound);
