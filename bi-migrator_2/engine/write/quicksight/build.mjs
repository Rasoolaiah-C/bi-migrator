// bi-summary.json -> Amazon QuickSight datasets + analysis / dashboard definition, deterministically.
//
// The QuickSight counterpart of write/powerbi/build.mjs: it reads any summary (whatever the source tool),
// translates the neutral formulas (parsed with write-powerbi's sqlexpr.mjs) into QuickSight calculated-field
// expressions, wraps grain / filters / window / time intelligence in QuickSight's idioms
// (write-quicksight/refs/from-bi-summary.md), and builds with QsKit (vendor/quicksight/qskit.mjs, ATA's
// canonical shared/lib/quicksight copy: the write-quicksight copy imports a ../powerbi/daxfmt.mjs that isn't there).
//
// Model: a QuickSight dataset is one flat LEFT-joined table, so (as ATA's powerbi-to-quicksight converter does)
// every table with no incoming many-to-one relationship, and every table a metric lives on, roots a dataset with
// its many-to-one tables joined in. Calculated fields and metrics become analysis calculated fields on every
// dataset that can host them faithfully; a visual reads one dataset (QuickSight can't mix datasets in a visual).
//
//   const { res, items } = summaryToQuickSight(summary, { name, connections });

import { QsKit, qsName, qsStr, paren, TranslationGap as QsGap } from '../../../skills/write/write-quicksight/scripts/lib/quicksight/qskit.mjs';
import { parseSql, refsOf, TranslationGap as SqlGap } from '../../lib/powerbi/sqlexpr.mjs';
import { parseM } from '../../lib/powerbi/mparse.mjs';
import { REF } from '../../summary/validate.mjs';
import { withSqlParams } from '../../summary/sqlparams.mjs';

const QS_TYPE = { text: 'STRING', number: 'DECIMAL', integer: 'INTEGER', date: 'DATETIME', timestamp: 'DATETIME', boolean: 'BIT' };
const KIND = { STRING: 'str', INTEGER: 'int', DECIMAL: 'num', DATETIME: 'date', BIT: 'int' };
const UNIT = { YEAR: 'YYYY', QUARTER: 'Q', MONTH: 'MM', WEEK: 'WK', DAY: 'DD', HOUR: 'HH', MINUTE: 'MI', SECOND: 'SS' };
const PERIOD = { year: 'YEAR', quarter: 'QUARTER', month: 'MONTH', week: 'WEEK', day: 'DAY' };
const AGG = { SUM: 'sum', AVG: 'avg', AVERAGE: 'avg', MIN: 'min', MAX: 'max', COUNT: 'count', COUNT_DISTINCT: 'distinct_count', COUNTD: 'distinct_count', MEDIAN: 'median', STDDEV: 'stdev', STDDEV_SAMP: 'stdev', STDEV: 'stdev', STDDEV_POP: 'stdevp', VARIANCE: 'var', VAR_SAMP: 'var', VAR_POP: 'varp', PERCENTILE: 'percentileCont' };
const OVER = { sum: 'sumOver', avg: 'avgOver', min: 'minOver', max: 'maxOver', count: 'countOver', distinct_count: 'distinctCountOver', stdev: 'stdevOver', stdevp: 'stdevpOver', var: 'varOver', varp: 'varpOver' };
// aggregates that repeat a joined (one-side) table's value once per row of the dataset's root
const FANS_OUT = new Set(['sum', 'avg', 'count', 'median', 'stdev', 'stdevp', 'var', 'varp', 'percentileCont']);
const ZERO_BASED_DOW = new Set(['snowflake', 'postgres', 'redshift', 'databricks']);
const GEO = [[/^(country|country name|country\/region|country region)$/i, 'COUNTRY'], [/^(state|province|state\/province|state or province)$/i, 'STATE'], [/^county$/i, 'COUNTY'], [/^city$/i, 'CITY'],
  [/^(postal code|postcode|zip|zip code|zipcode)$/i, 'POSTCODE'], [/^(lat|latitude)$/i, 'LATITUDE'], [/^(lon|lng|long|longitude)$/i, 'LONGITUDE']];
const isGap = (e) => e instanceof QsGap || e instanceof SqlGap;
const gapErr = (m) => { throw new QsGap(m); };
const parse = (text) => parseSql(text, { refs: [REF] });
const lc = (s) => String(s).toLowerCase();
const fref = (n) => `{${n}}`;

function summaryToQuickSightUnbound(summary, { name, connections } = {}) {
  const title = name || summary.source.object_name;
  const kit = new QsKit({ tool: 'bi-migrator-compile', name: title, prefix: `bim-${title}` });
  const items = [];
  const item = (id, kind, status, target_name, target_expression, note) => items.push({ id, kind, status, target_name, ...(target_expression ? { target_expression } : {}), ...(note ? { note } : {}) });
  const dsById = new Map((summary.data_sources || []).map((d) => [d.id, withConnection(d, connections?.[d.id])]));
  const dialect = summary.data_sources?.[0]?.type;
  const calcByName = new Map(); for (const c of summary.calculated_fields || []) if (!calcByName.has(c.name)) calcByName.set(c.name, c);
  const calcByRef = new Map((summary.calculated_fields || []).map((c) => [`${c.table}.${c.name}`, c]));
  const metricByName = new Map((summary.metrics || []).map((m) => [m.name, m]));
  const tableByName = new Map(summary.tables.map((t) => [t.name, t]));
  const sortedTables = summary.tables.map((t) => t.name).sort((a, b) => b.length - a.length);
  const splitRef = (ref) => { const t = sortedTables.find((n) => ref.startsWith(`${n}.`)); return t ? { table: t, column: ref.slice(t.length + 1) } : null; };
  const calcsReport = [];
  // the tables a metric reads, through the metrics and fields it references
  function metricTables(m, seen = new Set()) {
    if (seen.has(m.name)) return []; seen.add(m.name);
    const out = [];
    for (const text of [m.formula, ...(m.filters || [])].filter(Boolean)) {
      let rs; try { rs = refsOf(parse(text)).filter((r) => r.t === 'ref'); } catch { continue; }
      for (const r of rs) {
        if (r.name.startsWith('metric:')) { const x = (summary.metrics || []).find((y) => y.name === r.name.slice(7)); if (x) out.push(...metricTables(x, seen)); }
        else if (r.name.startsWith('field:')) { const c = (summary.calculated_fields || []).find((y) => y.name === r.name.slice(6)); if (c) out.push(c.table); }
        else if (!r.name.includes(':')) { const t = splitRef(r.name)?.table; if (t) out.push(t); }
      }
    }
    return [...new Set(out)];
  }

  // ------------------------------------------------------------------ tables: where each one is
  const T = new Map(); // table name -> { t, src, cols, problems, skipped, connKey }
  for (const t of summary.tables) {
    const { src, problems, notes } = sourceOf(t, dsById);
    const cols = t.columns.map((c) => ({ name: c.name, physical: src?.renames?.[c.physical_name || c.name] || c.physical_name || c.name, type: QS_TYPE[c.type] || 'STRING', geo: geoRole(c.name, c.type) }));
    const rec = { t, src, cols, problems, notes, skipped: !src };
    // tables join within one warehouse connection (same class / server / database); inline rows join anywhere
    rec.connKey = !src ? null : src.inline ? '*' : [src.conn?.class, src.conn?.server, src.conn?.database].map((x) => String(x || '').toLowerCase()).join('|');
    T.set(t.name, rec);
    if (!src) { kit.gap('table', `${t.name}: ${problems.join('; ')}`, { table: t.name }); item(t.id, 'table', 'skipped', '', null, problems.join('; ')); }
    else {
      for (const p of problems) kit.gap('connection', `${t.name}: ${p}`, { table: t.name });
      for (const n of notes) kit.warn(`${t.name}: ${n}`);
      rec.itemNote = [...problems, ...notes].join('; ') || undefined;
    }
  }

  // ------------------------------------------------------------------ relationships -> many-to-one edges
  const edges = []; const calendarLinks = [];
  for (const r of summary.relationships || []) {
    const id = `rel:${r.from}->${r.to}`;
    const pairs = (Array.isArray(r.from) ? r.from : [r.from]).map((f, k) => [splitRef(f), splitRef((Array.isArray(r.to) ? r.to : [r.to])[k])]);
    if (pairs.some(([a, b]) => !a || !b) || new Set(pairs.map(([a]) => a.table)).size > 1 || new Set(pairs.map(([, b]) => b.table)).size > 1) { item(id, 'relationship', 'skipped', '', null, 'unknown table'); continue; }
    let from = T.get(pairs[0][0].table); let to = T.get(pairs[0][1].table);
    let keys = pairs.map(([a, b]) => [a.column, b.column]);
    if (r.cardinality === 'one_to_many') { [from, to] = [to, from]; keys = keys.map(([a, b]) => [b, a]); }
    if (r.active === false) { item(id, 'relationship', 'skipped', '', null, 'inactive: not joined (add a second dataset with this join if a visual needs it)'); kit.gap('relationship', `inactive relationship ${r.from} -> ${r.to} not joined`); continue; }
    if (from && to && !from.skipped && to.skipped && keys.length === 1) {
      // a generated (DAX) calendar: its join key stands for the fact's own date column
      calendarLinks.push({ from, fromCol: keys[0][0], to, toCol: keys[0][1] });
      item(id, 'relationship', 'adapted', `${to.t.name}.${keys[0][1]} read as ${from.t.name}.${keys[0][0]}`, null, `${to.t.name} has no warehouse table: its other columns are not available`);
      continue;
    }
    if (!from || !to || from.skipped || to.skipped) { item(id, 'relationship', 'skipped', '', null, 'a side has no warehouse table'); kit.gap('relationship', `${r.from} -> ${r.to}: a side has no warehouse table`); continue; }
    if (from.connKey !== to.connKey && from.connKey !== '*' && to.connKey !== '*') { item(id, 'relationship', 'skipped', '', null, 'tables on different connections'); kit.gap('relationship', `${r.from} -> ${r.to}: the tables come from different connections; a QuickSight dataset joins within one data source`); continue; }
    const notes = [];
    if (r.cardinality === 'many_to_many') notes.push('many-to-many joined as a LEFT join: rows repeat per match, verify totals');
    const e = { from, to, keys, join: r.join === 'inner' ? 'inner' : 'left', id, notes };
    edges.push(e);
    for (const n of notes) kit.warn(`${r.from} -> ${r.to}: ${n}`);
  }

  // ------------------------------------------------------------------ datasets
  // a table roots its own dataset when it has no many-to-one parent, or when a metric lives on it / aggregates its
  // columns (in a dataset rooted elsewhere its rows would repeat per root row)
  const homeTables = new Set((summary.metrics || []).flatMap((m) => [m.home_table, ...metricTables(m)]).filter(Boolean));
  const live = [...T.values()].filter((x) => !x.skipped);
  const hasIn = (x) => edges.some((e) => e.to === x);
  const roots = [...live.filter((x) => !hasIn(x)), ...live.filter((x) => hasIn(x) && homeTables.has(x.t.name))];
  const recs = [];
  const joinedBy = new Map(); // edge -> datasets that joined it
  for (const root of roots) {
    const order = [root]; const via = new Map(); const seen = new Set([root]);
    for (let i = 0; i < order.length; i++) {
      for (const e of edges.filter((x) => x.from === order[i])) {
        if (seen.has(e.to)) { kit.warn(`${root.t.name}: ${e.to.t.name} is reachable by two relationship paths; QuickSight joins it once (via ${via.get(e.to)?.from.t.name})`); continue; }
        seen.add(e.to); order.push(e.to); via.set(e.to, e);
      }
    }
    const conn = root.src.conn || {};
    const ds = kit.dataset({ key: root.t.name, name: title === root.t.name ? root.t.name : `${title} - ${root.t.name}`, connection: { key: conn.key, class: conn.class, server: conn.server, database: conn.database } });
    const rec = { ds, root, tables: new Set(order.map((x) => x.t.name)), colOut: new Map(), types: new Map(), alias: new Map(), via, memoC: new Map(), memoM: new Map(), busy: new Set(), rows: null };
    const taken = new Set(root.cols.map((c) => qsName(c.name)));
    let acc = null;
    try {
      for (const x of order) {
        const renames = {};
        for (const c of x.cols) {
          let out = qsName(c.name);
          if (x !== root && taken.has(out)) out = qsName(`${c.name} (${x.t.name})`);
          taken.add(out);
          if (out !== c.physical) renames[c.physical] = out;
          rec.colOut.set(`${x.t.name}|${c.name}`, out);
          rec.types.set(out, c.type);
        }
        const s = x.src;
        const pid = kit.physical(ds, s.kind === 'sql' ? { kind: 'sql', name: x.t.name, sql: s.sql, columns: x.cols.map((c) => ({ name: c.physical, type: c.type })) }
          : { kind: 'table', schema: s.schema, table: s.table, columns: x.cols.map((c) => ({ name: c.physical, type: c.type })) });
        const leaf = kit.leaf(ds, pid, x.t.name, renames);
        for (const c of x.cols.filter((y) => y.geo)) { kit.geoTag(ds, leaf, rec.colOut.get(`${x.t.name}|${c.name}`), c.geo); kit.warnOnce(`geo:${x.t.name}.${c.name}`, `${x.t.name}.${c.name} tagged as a ${c.geo} geographic role from its name (maps need one); check it in the dataset`); }
        if (!acc) { acc = leaf; continue; }
        const e = via.get(x);
        const pairs = e.keys.map(([a, b]) => [rec.colOut.get(`${e.from.t.name}|${a}`), rec.colOut.get(`${x.t.name}|${b}`)]);
        if (pairs.some(([a, b]) => !a || !b) || !rec.tables.has(e.from.t.name)) {
          // this join can't be made: leave the table (and what hangs off it) out of this dataset
          kit.gap('relationship', `${rec.ds.name}: join ${e.keys.map(([a, b]) => `${e.from.t.name}.${a} = ${x.t.name}.${b}`).join(', ')}: a key is not a data column; ${x.t.name} left out`);
          rec.tables.delete(x.t.name); for (const c of x.cols) rec.colOut.delete(`${x.t.name}|${c.name}`);
          delete ds.logical[leaf.lid]; delete ds.phys[pid];
          continue;
        }
        acc = kit.join(ds, acc, leaf, e.join, pairs, `${e.from.t.name} to ${x.t.name}`);
        (joinedBy.get(e) || joinedBy.set(e, []).get(e)).push(rec);
      }
    } catch (err) {
      if (!isGap(err)) throw err;
      kit.gap('dataset', `${root.t.name}: ${err.message}`, { table: root.t.name });
      continue;
    }
    kit.finish(ds, acc);
    for (const l of calendarLinks.filter((x) => rec.tables.has(x.from.t.name))) {
      const out = rec.colOut.get(`${l.from.t.name}|${l.fromCol}`);
      if (out && !rec.alias.has(`${l.to.t.name}|${l.toCol}`)) rec.alias.set(`${l.to.t.name}|${l.toCol}`, out);
    }
    recs.push(rec);
  }
  for (const x of live) {
    const inAny = recs.some((r) => r.tables.has(x.t.name));
    item(x.t.id, 'table', !inAny ? 'skipped' : x.problems.length || x.notes.length ? 'adapted' : 'built', inAny ? recs.filter((r) => r.tables.has(x.t.name)).map((r) => r.ds.name).join(', ') : '', null, inAny ? x.itemNote : 'in no dataset');
  }
  for (const e of edges) item(e.id, 'relationship', joinedBy.has(e) ? (e.notes.length ? 'adapted' : 'built') : 'skipped', joinedBy.has(e) ? `LEFT join ${e.from.t.name} -> ${e.to.t.name}`.replace('LEFT', e.join.toUpperCase()) : '', null, e.notes.join('; ') || (joinedBy.has(e) ? undefined : 'in no dataset'));

  // ------------------------------------------------------------------ parameters
  const params = new Map(); const paramControls = [];
  for (const p of summary.parameters || []) {
    const a = p.allowed || {};
    const ints = [p.default, a.min, a.max, a.step, ...(a.values || [])].filter((v) => v !== undefined && v !== null).every((v) => Number.isInteger(Number(v)));
    const type = p.type === 'text' ? 'STRING' : p.type === 'date' || p.type === 'timestamp' ? 'DATETIME' : p.type === 'integer' || (p.type === 'number' && ints) ? 'INTEGER' : 'DECIMAL';
    try {
      const n = kit.param(p.name, { type, defaults: p.default !== undefined && p.default !== null ? [p.default] : [] });
      params.set(p.name, { name: n, kind: { STRING: 'str', INTEGER: 'int', DECIMAL: 'num', DATETIME: 'date' }[type] });
      paramControls.push({ name: n, title: p.name, kind: a.kind === 'list' ? 'dropdown' : a.kind === 'range' ? 'slider' : type === 'DATETIME' ? 'date' : 'text', values: a.values, min: a.min, max: a.max, step: a.step });
      item(p.id, 'parameter', 'built', `\${${n}}`, null, `control on the first sheet`);
    } catch (e) { if (!isGap(e)) throw e; item(p.id, 'parameter', 'skipped', '', null, e.message); kit.gap('parameter', `${p.name}: ${e.message}`); }
  }

  // ------------------------------------------------------------------ expressions (one dataset at a time)
  const keyOf = (rec, tname) => {
    // the column the dataset's join path reaches this table by (rows of a joined table repeat per root row)
    const e = rec.via.get(T.get(tname));
    if (!e || e.keys.length !== 1) gapErr(`counting rows of ${tname}, a joined table with no single join key`);
    return rec.colOut.get(`${tname}|${e.keys[0][1]}`);
  };
  const rowsField = (rec) => {
    if (!rec.rows) {
      const first = [...rec.ds.columns.keys()][0];
      rec.rows = kit.calc(rec.ds, 'Row count (1 per row)', `ifelse(isNull(${fref(first)}), 1, 1)`, { kind: 'int', agg: false });
    }
    return rec.rows;
  };
  const col = (rec, ref, sc) => {
    const at = splitRef(ref);
    if (!at) gapErr(`unknown field ${ref}`);
    const al = rec.alias.get(`${at.table}|${at.column}`);
    if (al) { sc?.tables.add(rec.root.t.name); return { e: fref(al), k: KIND[rec.types.get(al)] || 'date', agg: false, name: al }; }
    const out = rec.colOut.get(`${at.table}|${at.column}`);
    if (out) { sc?.tables.add(at.table); const ty = rec.types.get(out); return { e: fref(out), k: KIND[ty] || 'str', bit: ty === 'BIT', agg: false, name: out }; }
    const cf = calcByRef.get(ref);
    if (cf && rec.tables.has(cf.table)) { const c = calcIn(rec, cf); sc?.tables.add(cf.table); for (const t of c.tables) sc?.tables.add(t); return { e: fref(c.name), k: c.kind, agg: false, name: c.name }; }
    if (!rec.tables.has(at.table)) gapErr(`${at.table} is not joined into dataset ${rec.ds.name}`);
    gapErr(`unknown field ${ref}`);
  };

  // a calculated field (row level) on one dataset
  function calcIn(rec, cf) {
    const k = `${cf.table}.${cf.name}`;
    if (rec.memoC.has(k)) { const m = rec.memoC.get(k); if (m instanceof Error) throw m; return m; }
    if (rec.busy.has(k)) gapErr(`circular reference through ${k}`);
    rec.busy.add(k);
    try {
      if (!cf.formula) gapErr(`unresolved: ${cf.source_expression || 'no formula'}`);
      const sc = scope(rec, { home: cf.table });
      const ast = parse(cf.formula);
      if (refsOf(ast).some((r) => r.t === 'ref' && r.name.startsWith('metric:'))) gapErr('a row-level field that reads a metric (a per-row level of detail): QuickSight level-aware results can\'t be used as row values');
      const v = emit(ast, sc);
      if (v.agg) gapErr('an aggregate in a row-level field');
      const expr = v.k === 'bool' ? `ifelse(${v.e}, 1, 0)` : v.e;
      if (v.k === 'bool') sc.notes.push('true/false shown as 1/0 (QuickSight calculated fields have no boolean type)');
      const nm = kit.calc(rec.ds, cf.name, expr, { kind: v.k === 'bool' ? 'int' : v.k, agg: false, source: cf.source_expression });
      const out = { name: nm, expr, kind: v.k === 'bool' ? 'int' : v.k, tables: sc.tables, notes: sc.notes };
      rec.memoC.set(k, out);
      return out;
    } catch (e) { if (isGap(e)) rec.memoC.set(k, e); throw e; } finally { rec.busy.delete(k); }
  }

  // a metric (aggregate level) on one dataset
  function metricIn(rec, m) {
    const k = m.name;
    if (rec.memoM.has(k)) { const r = rec.memoM.get(k); if (r instanceof Error) throw r; return r; }
    if (rec.busy.has(`m|${k}`)) gapErr(`circular reference through metric ${k}`);
    rec.busy.add(`m|${k}`);
    try {
      if (!m.formula) gapErr(`unresolved: ${m.source_expression || 'no formula'}`);
      for (const ft of m.filter_tables || []) if (!rec.tables.has(ft)) gapErr(`counts only rows related to ${ft}, which is not in dataset ${rec.ds.name}`);
      const v = metricExpr(rec, m);
      const nm = kit.calc(rec.ds, m.name, v.e, { kind: v.k === 'bool' ? 'int' : v.k, agg: true, source: m.source_expression });
      const out = { name: nm, expr: v.e, kind: v.k, notes: v.notes };
      rec.memoM.set(k, out);
      return out;
    } catch (e) { if (isGap(e)) rec.memoM.set(k, e); throw e; } finally { rec.busy.delete(`m|${k}`); }
  }

  const scope = (rec, extra = {}) => ({ rec, tables: new Set(), notes: [], cond: null, grain: null, home: null, inAgg: false, ...extra });

  function metricExpr(rec, m) {
    const g = m.grain || {};
    const sc = scope(rec, { home: m.home_table || null, filterTables: m.filter_tables || [] });
    const structured = (m.filters?.length || (g.type && g.type !== 'view') || g.ignore_filters_on?.length);
    let ast = parse(m.formula);
    if (structured) ast = inline(ast, new Set([m.name]));
    if (m.filters?.length) {
      const conds = m.filters.map((f) => {
        const a = parse(f);
        if (refsOf(a).some((r) => r.t === 'ref' && r.name.startsWith('metric:'))) gapErr(`metric filter that reads a metric (${f})`);
        const v = emit(a, scope(rec));
        if (v.agg) gapErr(`aggregate in a metric filter (${f})`);
        for (const t of refsOf(a).filter((r) => r.t === 'ref' && !r.name.includes(':')).map((r) => splitRef(r.name)?.table)) if (t) sc.tables.add(t);
        return cond(v);
      });
      sc.cond = conds.length === 1 ? conds[0] : conds.map((c) => `(${c})`).join(' AND ');
    }
    const ignore = g.ignore_filters_on || [];
    if (ignore.length && !(g.type === 'fixed' && !g.keep_selections)) {
      if (ignore.includes('*') && (!g.type || g.type === 'view')) {
        // every filter removed (as the Power BI writer's REMOVEFILTERS()): the grand total, before report filters
        sc.grain = { type: 'prefilter', dims: [] };
        sc.notes.push('every filter ignored: the grand total before report filters (PRE_FILTER), the same on every row of a visual');
      } else sc.notes.push(`report filters on ${ignore.join(', ')} still apply in QuickSight (the source ignores them${m.filters?.length ? ' and its own filter replaces them' : ''}); scope those filters away from visuals showing this metric`);
    }
    if (g.type === 'fixed') {
      const dims = (g.dimensions || []).map((d) => col(rec, d, sc));
      if (!g.keep_selections) { sc.grain = { type: 'prefilter', dims }; sc.notes.push(`computed per ${dims.length ? g.dimensions.join(', ') : 'everything'} before report filters (PRE_FILTER); exact on visuals grouped by ${dims.length ? 'those dimensions' : 'anything'}`); }
      else if (dims.length) { sc.grain = { type: 'laca', dims }; sc.notes.push(`level-aware aggregation per ${g.dimensions.join(', ')}; exact on visuals grouped by those dimensions`); }
      else { sc.grain = { type: 'total' }; sc.notes.push('total of the visual\'s rows (a table calculation): exact while the visual shows every row'); }
    } else if (g.type === 'include') gapErr(`grain "include ${(g.dimensions || []).join(', ')}" (the visual's grouping plus more dimensions) has no QuickSight form`);
    else if (g.type === 'exclude') gapErr(`grain "exclude ${(g.dimensions || []).join(', ')}" (the visual's grouping minus dimensions) has no QuickSight form`);
    let v = emit(ast, { ...sc, inAgg: false });
    if (!v.agg && !(v.lit)) gapErr('a row-level expression used as a metric (no aggregate)');
    if (m.time_intelligence) v = timeIntel(rec, m, ast, v, sc);
    if (m.window) v = windowOf(rec, m.window, v, sc);
    return { e: v.e, k: v.k, notes: sc.notes };
  }

  // ${metric:X} -> X's own formula, for metrics wrapped in filters / grain (X must be plain)
  function inline(ast, seen) {
    const rep = (n) => {
      if (!n || typeof n !== 'object') return n;
      if (n.t === 'ref' && n.name.startsWith('metric:')) {
        const x = metricByName.get(n.name.slice(7));
        if (!x || !x.formula) gapErr(`metric ${n.name.slice(7)} is not built`);
        if (seen.has(x.name)) gapErr(`circular reference through ${x.name}`);
        if (x.filters?.length || x.grain || x.window || x.time_intelligence || x.filter_tables?.length) gapErr(`reads metric ${x.name}, which has its own filters / grain / window (QuickSight can't nest them)`);
        return { t: 'paren', a: inline(parse(x.formula), new Set([...seen, x.name])) };
      }
      const out = Array.isArray(n) ? [] : {};
      for (const [k, v] of Object.entries(n)) out[k] = Array.isArray(v) ? v.map(rep) : v && typeof v === 'object' ? rep(v) : v;
      return out;
    };
    return rep(ast);
  }

  function timeIntel(rec, m, ast, v, sc) {
    const ti = m.time_intelligence;
    const d = col(rec, ti.date, sc);
    if (d.k !== 'date') gapErr(`time intelligence over ${ti.date}, which is not a date`);
    switch (ti.type) {
      case 'prior_year': sc.notes.push('periodOverPeriodLastValue: needs the date on the visual'); return { ...v, e: `periodOverPeriodLastValue(${v.e}, ${d.e}, YEAR, 1)` };
      case 'prior_period': {
        const p = PERIOD[ti.unit]; if (!p) gapErr(`prior period in ${ti.unit}`);
        sc.notes.push('periodOverPeriodLastValue: needs the date on the visual');
        return { ...v, e: `periodOverPeriodLastValue(${v.e}, ${d.e}, ${p}, ${ti.n || 1})` };
      }
      case 'ytd': case 'qtd': case 'mtd': {
        const a = single(inline(ast, new Set([m.name])));
        const fn = { sum: 'periodToDateSum', avg: 'periodToDateAvg', min: 'periodToDateMin', max: 'periodToDateMax', count: 'periodToDateCount' }[a?.fn];
        if (!fn || sc.cond || sc.grain) gapErr(`${ti.type.toUpperCase()} of anything but one plain SUM / AVG / MIN / MAX / COUNT`);
        sc.notes.push(`${fn} totals up to today (QuickSight's to-date functions take an end date, default now), not up to each row's date; verify in parity`);
        return { ...v, e: `${fn}(${a.arg}, ${d.e}, ${{ ytd: 'YEAR', qtd: 'QUARTER', mtd: 'MONTH' }[ti.type]})` };
      }
      case 'rolling': {
        const a = single(inline(ast, new Set([m.name])));
        if (!a || !['sum', 'count'].includes(a.fn)) gapErr('rolling window of a non-additive metric');
        sc.notes.push(`windowSum over the last ${ti.n} rows: exact when the visual shows one row per ${ti.unit}`);
        return { ...v, e: `windowSum(${v.e}, [${d.e} ASC], ${Math.max(0, (ti.n || 1) - 1)}, 0)` };
      }
      default: gapErr(`time intelligence ${ti.type}`);
    }
    // one aggregate of a row expression -> { fn, arg }
    function single(a) {
      let n = a; while (n?.t === 'paren') n = n.a;
      if (n?.t !== 'call' || !AGG[n.fn] || n.args.length !== 1 || n.star || n.distinct) return null;
      const r = emit(n.args[0], { ...scope(rec), inAgg: true });
      return { fn: AGG[n.fn], arg: r.e };
    }
  }

  function windowOf(rec, w, v, sc) {
    const ord = (w.order_by || []).map((o) => `${col(rec, o, sc).e} ASC`);
    const part = (w.partition_by || []).map((p) => col(rec, p, sc).e);
    const P = part.length ? `, [${part.join(', ')}]` : '';
    const need = () => { if (!ord.length) gapErr(`window ${w.type} without order_by`); };
    sc.notes.push(`table calculation along ${(w.order_by || []).join(', ') || 'the visual rows'}: needs those fields on the visual`);
    switch (w.type) {
      case 'running_total': need(); return { ...v, e: `runningSum(${v.e}, [${ord.join(', ')}]${P})` };
      case 'rank': case 'dense_rank': return { ...v, k: 'int', e: `${w.type === 'rank' ? 'rank' : 'denseRank'}([${v.e} ${w.direction === 'asc' ? 'ASC' : 'DESC'}]${P})` };
      case 'percent_of_total': return { ...v, e: `percentOfTotal(${v.e}${P})` };
      case 'moving_average': { need(); const f = w.frame || {}; return { ...v, e: `windowAvg(${v.e}, [${ord.join(', ')}], ${f.preceding ?? 0}, ${f.following ?? 0}${P})` }; }
      case 'lookup': { need(); const o = w.offset ?? -1; return { ...v, e: `${o < 0 ? 'lag' : 'lead'}(${v.e}, [${ord.join(', ')}], ${Math.abs(o)}${P})` }; }
      case 'difference': need(); return { ...v, e: `difference(${v.e}, [${ord.join(', ')}], ${w.offset ?? -1}${P})` };
      case 'percent_difference': need(); return { ...v, e: `percentDifference(${v.e}, [${ord.join(', ')}], ${w.offset ?? -1}${P})` };
      default: gapErr(`window ${w.type}`);
    }
  }

  // neutral AST -> { e, k: str|int|num|date|bool, agg, lit? }
  function emit(n, sc) {
    const rec = sc.rec;
    const E = (x, s = sc) => emit(x, s);
    switch (n.t) {
      case 'num': return { e: String(n.v), k: Number.isInteger(Number(n.v)) ? 'int' : 'num', agg: false, lit: true, v: Number(n.v) };
      case 'str': return { e: qsStr(n.v), k: 'str', agg: false, lit: true, v: n.v };
      case 'null': return { e: 'NULL', k: 'null', agg: false, lit: true, v: null };
      case 'bool': return { e: n.v ? '1 = 1' : '1 = 0', k: 'bool', agg: false, lit: true, bv: n.v };
      case 'paren': { const r = E(n.a); return { ...r, e: paren(r.e) }; }
      case 'ref': return ref(n.name, sc);
      case 'id': gapErr(`bare identifier ${n.name}`); break;
      case 'un': {
        if (n.op === 'NOT') { const r = E(n.a); return { e: `NOT(${cond(r)})`, k: 'bool', agg: r.agg }; }
        const r = E(n.a); return { ...r, e: `-${paren(r.e)}`, lit: false };
      }
      case 'bin': return bin(n, sc);
      case 'isnull': { const r = E(n.a); return { e: `${n.not ? 'isNotNull' : 'isNull'}(${r.e})`, k: 'bool', agg: r.agg }; }
      case 'in': {
        const a = E(n.a); const list = n.list.map((x) => E(x));
        const txt = (x) => x.k === 'str'; const nums = (x) => x.k === 'int' || x.k === 'num';
        if (list.some((x) => (txt(a) && nums(x)) || (nums(a) && txt(x)))) gapErr('IN list mixing text and numbers');
        if (list.every((x) => x.lit && x.k !== 'null')) return { e: `${n.not ? 'notIn' : 'in'}(${a.e}, [${list.map((x) => x.e).join(', ')}])`, k: 'bool', agg: a.agg };
        const ors = list.map((x) => `${paren(a.e)} = ${paren(x.e)}`).join(' OR ');
        return { e: n.not ? `NOT(${ors})` : `(${ors})`, k: 'bool', agg: a.agg || list.some((x) => x.agg) };
      }
      case 'between': { const a = E(n.a); const lo = E(n.lo); const hi = E(n.hi); const e = `(${paren(a.e)} >= ${paren(lo.e)} AND ${paren(a.e)} <= ${paren(hi.e)})`; return { e: n.not ? `NOT${e}` : e, k: 'bool', agg: a.agg || lo.agg || hi.agg }; }
      case 'like': {
        const a = E(n.a); const p = n.pat.t === 'str' ? n.pat.v : gapErr('LIKE with a non-literal pattern');
        const body = p.replace(/^%|%$/g, '');
        if (/[%_]/.test(body)) gapErr(`LIKE pattern '${p}'`);
        const s = n.ci ? `toLower(${a.e})` : a.e; const lit = qsStr(n.ci ? body.toLowerCase() : body);
        const e = p.startsWith('%') && p.endsWith('%') && p.length > 1 ? `contains(${s}, ${lit})` : p.endsWith('%') ? `startsWith(${s}, ${lit})` : p.startsWith('%') ? `endsWith(${s}, ${lit})` : `${s} = ${lit}`;
        return { e: n.not ? `NOT(${e})` : e, k: 'bool', agg: a.agg };
      }
      case 'case': {
        const parts = []; let agg = false;
        const subj = n.subject ? E(n.subject) : null;
        const outs = [];
        for (const [c, v] of n.whens) {
          const cr = E(c);
          const cv = subj ? `${paren(subj.e)} = ${paren(cr.e)}` : cond(cr);
          const vv = val(E(v)); agg ||= vv.agg || cr.agg || !!subj?.agg;
          parts.push(cv); outs.push(vv);
        }
        const el = n.else ? val(E(n.else)) : { e: 'NULL', k: 'null' };
        agg ||= !!el.agg; outs.push(el);
        // QuickSight's ifelse needs one result type: text wins over numbers (as the warehouse would coerce)
        const ks = new Set(outs.map((o) => o.k).filter((x) => x !== 'null'));
        const k = ks.has('str') ? 'str' : ks.has('date') ? 'date' : ks.has('num') ? 'num' : ks.has('int') ? 'int' : 'str';
        if (ks.has('date') && ks.size > 1) gapErr('CASE mixing dates with other types');
        const ev = (o) => (k === 'str' && o.k !== 'str' && o.k !== 'null' ? `toString(${o.e})` : o.e);
        const body = parts.flatMap((c, i) => [c, ev(outs[i])]);
        return { e: `ifelse(${body.join(', ')}, ${ev(el)})`, k, agg };
      }
      case 'cast': return cast(E(n.a), String(n.type).toUpperCase());
      case 'call': return call(n, sc);
      default: gapErr(`expression ${n.t}`);
    }
  }

  function ref(name, sc) {
    const rec = sc.rec;
    if (name.startsWith('param:')) { const p = params.get(name.slice(6)); if (!p) gapErr(`parameter ${name.slice(6)} is not built`); return { e: `\${${p.name}}`, k: p.kind, agg: false, lit: true }; }
    if (name.startsWith('metric:')) {
      const m = metricByName.get(name.slice(7)); if (!m) gapErr(`unknown metric ${name.slice(7)}`);
      if (sc.inAgg) gapErr(`metric ${m.name} inside an aggregate`);
      const r = metricIn(rec, m);
      return { e: fref(r.name), k: r.kind === 'bool' ? 'int' : r.kind, agg: true };
    }
    if (name.startsWith('field:')) { const c = calcByName.get(name.slice(6)); if (!c) gapErr(`unknown field ${name}`); return col(rec, `${c.table}.${c.name}`, sc); }
    if (name.startsWith('user:')) gapErr(`${name} (the signed-in user) in a formula: use QuickSight row-level security`);
    const r = col(rec, name, sc);
    if (r.bit) return { ...r, bit: true };
    return r;
  }

  function bin(n, sc) {
    const a = emit(n.a, sc); const b = emit(n.b, sc);
    const agg = a.agg || b.agg;
    if (a.agg !== b.agg && !(a.lit || b.lit) && !(a.k === 'null' || b.k === 'null')) {
      // QuickSight can't mix aggregated and row-level operands
      if (!(sc.inAgg)) gapErr('an expression mixing aggregated and row-level values');
    }
    switch (n.op) {
      case 'AND': case 'OR': return { e: `${paren(cond(a))} ${n.op} ${paren(cond(b))}`, k: 'bool', agg };
      case '=': case '<>': case '<': case '<=': case '>': case '>=': return { e: `${paren(val(a).e)} ${n.op} ${paren(val(b).e)}`, k: 'bool', agg };
      case '||': return { e: `concat(${str(a)}, ${str(b)})`, k: 'str', agg };
      case '%': return { e: `mod(${a.e}, ${b.e})`, k: a.k === 'int' && b.k === 'int' ? 'int' : 'num', agg };
      case '/': {
        const safe = typeof b.v === 'number' && b.v !== 0;
        return { e: safe ? `${paren(a.e)} / ${paren(b.e)}` : `ifelse(${paren(b.e)} <> 0, ${paren(a.e)} / ${paren(b.e)}, NULL)`, k: 'num', agg };
      }
      case '+': case '-': case '*': {
        const num = (x) => x.k === 'int' || x.k === 'num';
        // SQL date arithmetic in days: date ± n, date - date
        if (a.k === 'date' && num(b) && n.op !== '*') return { e: `addDateTime(${n.op === '-' ? `-${paren(b.e)}` : b.e}, 'DD', ${a.e})`, k: 'date', agg };
        if (b.k === 'date' && num(a) && n.op === '+') return { e: `addDateTime(${a.e}, 'DD', ${b.e})`, k: 'date', agg };
        if (a.k === 'date' && b.k === 'date' && n.op === '-') return { e: `dateDiff(${b.e}, ${a.e}, 'DD')`, k: 'int', agg };
        if (a.k === 'date' || b.k === 'date') gapErr(`date arithmetic with ${n.op}`);
        if (a.k === 'str' || b.k === 'str') gapErr(`text ${n.op} (use || to join text)`);
        return { e: `${paren(val(a).e)} ${n.op} ${paren(val(b).e)}`, k: a.k === 'int' && b.k === 'int' ? 'int' : 'num', agg };
      }
      default: gapErr(`operator ${n.op}`);
    }
  }

  function call(n, sc) {
    const rec = sc.rec;
    const fn = n.fn;
    const A = (s = sc) => n.args.map((x) => emit(x, s));
    const any = (rs) => rs.some((r) => r.agg);
    const U = (x) => { const u = String(x?.t === 'str' ? x.v : x?.name || '').toUpperCase().replace(/S$/, ''); return { YY: 'YEAR', YYYY: 'YEAR', MM: 'MONTH', DD: 'DAY', D: 'DAY', QQ: 'QUARTER', Q: 'QUARTER', WK: 'WEEK', HH: 'HOUR', MI: 'MINUTE', SS: 'SECOND', DOW: 'DAYOFWEEK', DAYOFWEEK: 'DAYOFWEEK', DAYOFYEAR: 'DAYOFYEAR', DOY: 'DAYOFYEAR' }[u] || u; };
    const fmt = (rs, f) => ({ e: `formatDate(${rs[0].e}, '${f}')`, k: 'str', agg: any(rs) });
    if (AGG[fn]) return aggregate(n, sc);
    let rs;
    switch (fn) {
      case 'COALESCE': case 'IFNULL': case 'NVL': rs = A(); return { e: `coalesce(${rs.map((r) => val(r).e).join(', ')})`, k: rs.find((r) => r.k !== 'null')?.k || 'num', agg: any(rs) };
      case 'NULLIF': rs = A(); return { e: `ifelse(${paren(rs[0].e)} = ${paren(rs[1].e)}, NULL, ${rs[0].e})`, k: rs[0].k, agg: any(rs) };
      case 'ZEROIFNULL': rs = A(); return { e: `coalesce(${rs[0].e}, 0)`, k: rs[0].k, agg: any(rs) };
      case 'NULLIFZERO': rs = A(); return { e: `ifelse(${paren(rs[0].e)} = 0, NULL, ${rs[0].e})`, k: rs[0].k, agg: any(rs) };
      case 'IFF': case 'IF': rs = A(); return { e: `ifelse(${cond(rs[0])}, ${val(rs[1]).e}, ${rs[2] ? val(rs[2]).e : 'NULL'})`, k: rs[1].k !== 'null' ? rs[1].k : rs[2]?.k || 'str', agg: any(rs) };
      case 'ABS': case 'SQRT': case 'EXP': case 'LN': case 'FLOOR': case 'CEIL': case 'CEILING': rs = A(); return { e: `${{ CEILING: 'ceil' }[fn] || fn.toLowerCase()}(${rs[0].e})`, k: ['FLOOR', 'CEIL', 'CEILING'].includes(fn) ? 'int' : rs[0].k === 'int' && fn === 'ABS' ? 'int' : 'num', agg: any(rs) };
      case 'LOG10': rs = A(); return { e: `log(${rs[0].e})`, k: 'num', agg: any(rs) };
      case 'LOG': rs = A(); if (rs.length !== 2) gapErr('LOG with one argument (base differs by warehouse)'); return { e: `ln(${rs[1].e}) / ln(${rs[0].e})`, k: 'num', agg: any(rs) };
      case 'ROUND': rs = A(); return { e: `round(${rs[0].e}, ${rs[1] ? rs[1].e : 0})`, k: rs[1] && rs[1].v > 0 ? 'num' : 'int', agg: any(rs) };
      case 'TRUNC': case 'TRUNCATE': rs = A(); if (rs.length > 1) gapErr('TRUNC to decimal places'); if (rs[0].k === 'date') return { e: `truncDate('DD', ${rs[0].e})`, k: 'date', agg: any(rs) }; return { e: `ifelse(${paren(rs[0].e)} < 0, ceil(${rs[0].e}), floor(${rs[0].e}))`, k: 'int', agg: any(rs) };
      case 'MOD': rs = A(); return { e: `mod(${rs[0].e}, ${rs[1].e})`, k: rs[0].k === 'int' && rs[1].k === 'int' ? 'int' : 'num', agg: any(rs) };
      case 'POWER': case 'POW': rs = A(); return { e: `${paren(rs[0].e)} ^ ${paren(rs[1].e)}`, k: 'num', agg: any(rs) };
      case 'SIGN': rs = A(); return { e: `ifelse(${paren(rs[0].e)} > 0, 1, ${paren(rs[0].e)} < 0, -1, ${paren(rs[0].e)} = 0, 0, NULL)`, k: 'int', agg: any(rs) };
      case 'GREATEST': case 'LEAST': {
        rs = A(); const op = fn === 'GREATEST' ? '>=' : '<=';
        sc.notes?.push(`${fn}: a NULL argument is skipped in QuickSight (most warehouses return NULL)`);
        return { e: rs.slice(1).reduce((acc, r) => `ifelse(${paren(acc)} ${op} ${paren(r.e)}, ${acc}, ${r.e})`, rs[0].e), k: rs.some((r) => r.k === 'num') ? 'num' : rs[0].k, agg: any(rs) };
      }
      case 'UPPER': rs = A(); return { e: `toUpper(${rs[0].e})`, k: 'str', agg: any(rs) };
      case 'LOWER': rs = A(); return { e: `toLower(${rs[0].e})`, k: 'str', agg: any(rs) };
      case 'TRIM': case 'LTRIM': case 'RTRIM': rs = A(); return { e: `${fn.toLowerCase()}(${rs[0].e})`, k: 'str', agg: any(rs) };
      case 'LENGTH': case 'LEN': rs = A(); return { e: `strlen(${rs[0].e})`, k: 'int', agg: any(rs) };
      case 'LEFT': case 'RIGHT': rs = A(); return { e: `${fn.toLowerCase()}(${str(rs[0])}, ${rs[1].e})`, k: 'str', agg: any(rs) };
      case 'SUBSTR': case 'SUBSTRING': rs = A(); return { e: `substring(${str(rs[0])}, ${rs[1].e}, ${rs[2] ? rs[2].e : `strlen(${str(rs[0])})`})`, k: 'str', agg: any(rs) };
      case 'REPLACE': rs = A(); return { e: `replace(${rs[0].e}, ${rs[1].e}, ${rs[2] ? rs[2].e : '""'})`, k: 'str', agg: any(rs) };
      case 'CONCAT': rs = A(); return { e: `concat(${rs.map(str).join(', ')})`, k: 'str', agg: any(rs) };
      case 'CONTAINS': rs = A(); return { e: `contains(${rs[0].e}, ${rs[1].e})`, k: 'bool', agg: any(rs) };
      case 'STARTSWITH': rs = A(); return { e: `startsWith(${rs[0].e}, ${rs[1].e})`, k: 'bool', agg: any(rs) };
      case 'ENDSWITH': rs = A(); return { e: `endsWith(${rs[0].e}, ${rs[1].e})`, k: 'bool', agg: any(rs) };
      case 'POSITION': case 'STRPOS': case 'CHARINDEX': case 'INSTR': { rs = A(); const [needle, hay] = fn === 'STRPOS' || fn === 'INSTR' ? [rs[1], rs[0]] : [rs[0], rs[1]]; return { e: `locate(${hay.e}, ${needle.e}, 1)`, k: 'int', agg: any(rs) }; }
      case 'SPLIT_PART': rs = A(); return { e: `split(${rs[0].e}, ${rs[1].e}, ${rs[2].e})`, k: 'str', agg: any(rs) };
      case 'CURRENT_DATE': case 'TODAY': return { e: `truncDate('DD', now())`, k: 'date', agg: false };
      case 'CURRENT_TIMESTAMP': case 'NOW': case 'GETDATE': case 'SYSDATE': case 'SYSTIMESTAMP': return { e: 'now()', k: 'date', agg: false };
      case 'YEAR': case 'QUARTER': case 'MONTH': case 'DAY': case 'HOUR': case 'MINUTE': case 'SECOND': case 'DAYOFWEEK': case 'DOW': case 'DAYOFYEAR': case 'WEEK': case 'WEEKOFYEAR':
        rs = A(); return part(fn === 'DOW' ? 'DAYOFWEEK' : fn === 'WEEKOFYEAR' ? 'WEEK' : fn, rs[0]);
      case 'EXTRACT': case 'DATE_PART': case 'DATEPART': { const d = emit(n.args[1], sc); return part(U(n.args[0]), d); }
      case 'DATE_TRUNC': case 'DATETRUNC': { const [u, x] = dialect === 'bigquery' ? [n.args[1], n.args[0]] : [n.args[0], n.args[1]]; const d = emit(x, sc); return { e: trunc(U(u), d.e), k: 'date', agg: d.agg }; }
      case 'DATEADD': case 'DATE_ADD': case 'TIMESTAMPADD': case 'ADD_MONTHS': {
        if (fn === 'ADD_MONTHS') { rs = A(); return { e: `addDateTime(${rs[1].e}, 'MM', ${rs[0].e})`, k: 'date', agg: any(rs) }; }
        const [u, k, d] = n.args; const rk = emit(k, sc); const rd = emit(d, sc); const unit = U(u);
        if (!UNIT[unit]) gapErr(`DATEADD ${unit}`);
        return { e: `addDateTime(${rk.e}, '${UNIT[unit]}', ${rd.e})`, k: 'date', agg: rk.agg || rd.agg };
      }
      case 'DATEDIFF': case 'DATE_DIFF': case 'TIMESTAMPDIFF': {
        let [u, a, b] = n.args;
        if (dialect === 'bigquery') [a, b, u] = [n.args[1], n.args[0], n.args[2]];
        const unit = U(u); if (!UNIT[unit] || unit === 'SECOND') gapErr(`DATEDIFF ${unit}`);
        const ra = emit(a, sc); const rb = emit(b, sc);
        // SQL counts unit boundaries crossed: compare the truncated dates (Monday weeks as the warehouses do)
        return { e: `dateDiff(${trunc(unit, ra.e)}, ${trunc(unit, rb.e)}, '${UNIT[unit] === 'WK' ? 'DD' : UNIT[unit]}')${UNIT[unit] === 'WK' ? ' / 7' : ''}`, k: 'int', agg: ra.agg || rb.agg };
      }
      case 'DATE': case 'TO_DATE': {
        if (n.args.length === 3) {
          const [y, mo, d] = n.args; const base = (x, f) => x.t === 'call' && x.fn === f && x.args.length === 1 ? x.args[0] : null;
          const by = base(y, 'YEAR'); const same = (x) => x && by && JSON.stringify(x) === JSON.stringify(by);
          const lit1 = (x) => x.t === 'num' && Number(x.v) === 1;
          if (same(base(mo, 'MONTH')) && same(base(d, 'DAY'))) { const r = emit(by, sc); return { e: `truncDate('DD', ${r.e})`, k: 'date', agg: r.agg }; }
          if (same(base(mo, 'MONTH')) && lit1(d)) { const r = emit(by, sc); return { e: `truncDate('MM', ${r.e})`, k: 'date', agg: r.agg }; }
          if (by && lit1(mo) && lit1(d)) { const r = emit(by, sc); return { e: `truncDate('YYYY', ${r.e})`, k: 'date', agg: r.agg }; }
          // DATE(YEAR(a), (QUARTER(a) - 1) * 3 + 1, 1): the quarter's first day
          const strip = (x) => JSON.stringify(x, (k, v) => (v && v.t === 'paren' ? v.a : v));
          if (by && lit1(d) && strip(mo) === strip({ t: 'bin', op: '+', a: { t: 'bin', op: '*', a: { t: 'bin', op: '-', a: { t: 'call', fn: 'QUARTER', args: [by] }, b: { t: 'num', v: 1 } }, b: { t: 'num', v: 3 } }, b: { t: 'num', v: 1 } })) {
            const r = emit(by, sc); return { e: `truncDate('Q', ${r.e})`, k: 'date', agg: r.agg };
          }
          rs = A(); return { e: `parseDate(concat(toString(${rs[0].e}), "-", toString(${rs[1].e}), "-", toString(${rs[2].e})), 'yyyy-M-d')`, k: 'date', agg: any(rs) };
        }
        if (n.args.length > 1) gapErr(`${fn} with a format string`);
        rs = A(); return cast(rs[0], 'DATE');
      }
      case 'MONTHNAME': rs = A(); return fmt(rs, 'MMM');
      case 'MONTHNAME_FULL': rs = A(); return fmt(rs, 'MMMM');
      case 'DAYNAME': rs = A(); return fmt(rs, 'EEE');
      case 'DAYNAME_FULL': rs = A(); return fmt(rs, 'EEEE');
      case 'TO_CHAR': case 'TO_VARCHAR': rs = A(); if (rs.length > 1) gapErr(`${fn} with a format string`); return { e: `toString(${rs[0].e})`, k: 'str', agg: any(rs) };
      case 'TO_NUMBER': case 'TO_DECIMAL': case 'TO_DOUBLE': rs = A(); return cast(rs[0], 'NUMBER');
      case 'LOOKUP': gapErr('LOOKUP into a mapping table: join the mapping table into the dataset (or a warehouse view) instead');
      default: gapErr(`function ${fn}()`);
    }
  }

  function part(unit, d) {
    switch (unit) {
      case 'YEAR': case 'QUARTER': case 'MONTH': case 'DAY': case 'HOUR': case 'MINUTE': case 'SECOND': return { e: `extract('${UNIT[unit]}', ${d.e})`, k: 'int', agg: d.agg };
      case 'DAYOFWEEK': return { e: ZERO_BASED_DOW.has(dialect) ? `extract('WD', ${d.e}) - 1` : `extract('WD', ${d.e})`, k: 'int', agg: d.agg }; // WD: 1 = Sunday
      case 'DAYOFYEAR': return { e: `dateDiff(truncDate('YYYY', ${d.e}), truncDate('DD', ${d.e}), 'DD') + 1`, k: 'int', agg: d.agg };
      default: gapErr(`date part ${unit} (QuickSight's extract() has no week number)`);
    }
  }
  function trunc(unit, d) {
    if (unit === 'WEEK') return `addDateTime(-mod(extract('WD', ${d}) + 5, 7), 'DD', truncDate('DD', ${d}))`; // Monday-start weeks (Snowflake / Postgres default)
    if (!UNIT[unit]) gapErr(`date truncation to ${unit}`);
    return `truncDate('${UNIT[unit]}', ${d})`;
  }

  function aggregate(n, sc) {
    const rec = sc.rec;
    if (sc.inAgg) gapErr(`aggregate ${n.fn} inside an aggregate`);
    let fn = AGG[n.fn];
    if (n.fn === 'COUNT' && n.distinct) fn = 'distinct_count';
    const inner = { ...sc, inAgg: true, tables: new Set() };
    let arg; let p;
    if (n.fn === 'COUNT' && (n.star || !n.args.length || (n.args.length === 1 && n.args[0].t === 'num'))) {
      // rows: the dataset root's rows, or a joined table's distinct join key
      const home = sc.home && rec.tables.has(sc.home) ? sc.home : rec.root.t.name;
      if (home === rec.root.t.name) { arg = fref(rowsField(rec)); fn = 'sum'; }
      else { arg = fref(keyOf(rec, home)); fn = 'distinct_count'; }
      inner.tables.add(home);
    } else {
      const rs = n.args.map((x) => emit(x, inner));
      if (fn === 'percentileCont') {
        if (rs.length !== 2 || !rs[1].lit) gapErr('PERCENTILE with a non-literal fraction');
        p = rs[1].v <= 1 ? rs[1].v * 100 : rs[1].v;
      }
      arg = val(rs[0]).e;
      if ((fn === 'min' || fn === 'max') && rs[0].k === 'str') gapErr(`${n.fn} of text`);
    }
    for (const t of inner.tables) sc.tables.add(t);
    if (sc.cond) arg = `ifelse(${sc.cond}, ${arg}, NULL)`;
    // a one-side table's value repeats per root row: SUM / AVG / COUNT over it would count it many times, so take
    // it once per row of that table (its join key) with a level-aware min, then aggregate (Looker's symmetric aggregates)
    const joined = [...inner.tables].filter((t) => t !== rec.root.t.name);
    // a joined table only shows its rows that have root rows (a LEFT join from the root)
    if (joined.length && !inner.tables.has(rec.root.t.name) && !(sc.filterTables || []).includes(rec.root.t.name)) sc.notes?.push(`${n.fn} over ${joined.join(', ')} sees only its rows that have ${rec.root.t.name} rows (dataset ${rec.ds.name})`);
    // (a row expression that also reads the root's own columns is evaluated once per root row: no repeat)
    if (FANS_OUT.has(fn) && joined.length && !inner.tables.has(rec.root.t.name)) {
      if (joined.length > 1 || sc.grain) gapErr(`${n.fn} over ${joined.join(', ')}, which repeats per ${rec.root.t.name} row in dataset ${rec.ds.name}`);
      arg = `min(${arg}, [${fref(keyOf(rec, joined[0]))}])`;
      sc.notes?.push(`${n.fn} over ${joined[0]} taken once per ${joined[0]} row (level-aware min per its key, then ${fn}); exact while that key is unique`);
    }
    const lvl = (dims) => `[${dims.map((d) => d.e).join(', ')}]`;
    const g = sc.grain;
    const k = fn === 'count' || fn === 'distinct_count' ? 'int' : 'num';
    const base = fn === 'percentileCont' ? `percentileCont(${arg}, ${p})` : `${fn}(${arg})`;
    if (!g) return { e: base, k, agg: true };
    if (g.type === 'laca') return { e: fn === 'percentileCont' ? `percentileCont(${arg}, ${p}, ${lvl(g.dims)})` : `${fn}(${arg}, ${lvl(g.dims)})`, k, agg: true };
    if (g.type === 'prefilter') { const o = OVER[fn]; if (!o) gapErr(`${n.fn} at a fixed level ignoring filters`); return { e: `min(${o}(${arg}, ${lvl(g.dims)}, PRE_FILTER))`, k, agg: true }; }
    if (g.type === 'total') {
      const o = { sum: 'sumOver', count: 'sumOver', min: 'minOver', max: 'maxOver' }[fn];
      if (!o) gapErr(`grand total of ${n.fn} over the selection (not additive across the visual's rows)`);
      return { e: `${o}(${base}, [], POST_AGG_FILTER)`, k, agg: true };
    }
    gapErr('grain');
  }

  function cast(r, ty) {
    if (/^(NUMBER|NUMERIC|DECIMAL|DOUBLE|FLOAT|REAL|FLOAT64)$/.test(ty)) return { ...r, e: r.k === 'str' ? `parseDecimal(${r.e})` : r.k === 'int' ? `intToDecimal(${r.e})` : r.e, k: 'num', lit: false };
    if (/^(INTEGER|INT|BIGINT|SMALLINT|INT64)$/.test(ty)) { if (r.k === 'num') kit.warnOnce('cast-int', 'CAST of a decimal to integer truncates in QuickSight (decimalToInt); some warehouses round'); return { ...r, e: r.k === 'str' ? `parseInt(${r.e})` : r.k === 'num' ? `decimalToInt(${r.e})` : r.e, k: 'int', lit: false }; }
    if (/^(TEXT|VARCHAR|STRING|CHAR|NVARCHAR)$/.test(ty)) return { ...r, e: r.k === 'str' ? r.e : `toString(${r.e})`, k: 'str', lit: false };
    if (ty === 'DATE') return { ...r, e: r.k === 'str' ? `parseDate(${r.e}, 'yyyy-MM-dd')` : `truncDate('DD', ${r.e})`, k: 'date', lit: false };
    if (/^(TIMESTAMP|DATETIME|TIMESTAMP_NTZ)$/.test(ty)) return { ...r, e: r.k === 'str' ? `parseDate(${r.e}, 'yyyy-MM-dd HH:mm:ss')` : r.e, k: 'date', lit: false };
    gapErr(`CAST to ${ty}`);
  }

  // ------------------------------------------------------------------ calculated fields + metrics, on every dataset that can host them
  const hostsFor = (tables) => recs.filter((r) => tables.every((t) => r.tables.has(t)));
  for (const c of summary.calculated_fields || []) {
    const errs = []; let ok = null; let host = null;
    for (const rec of recs.filter((r) => r.tables.has(c.table))) {
      try { const r = calcIn(rec, c); if (!ok) { ok = r; host = rec; } } catch (e) { if (!isGap(e)) throw e; errs.push(e.message); }
    }
    const notes = [...(ok?.notes || []), ...(c.notes ? [c.notes] : [])];
    if (ok) item(c.id, 'calculated_field', c.confidence === 'exact' && !ok.notes.length ? 'built' : 'adapted', `${host.ds.name} / ${ok.name}`, ok.expr, notes.join('; ') || undefined);
    else {
      const why = errs[0] || (T.get(c.table)?.skipped ? `${c.table} has no warehouse table` : `${c.table} is in no dataset`);
      item(c.id, 'calculated_field', 'placeholder', '', null, why);
      kit.gap('calc', why, { table: c.table, field: c.name, formula: c.source_expression || c.formula });
    }
    calcsReport.push({ where: c.table, name: c.name, source: c.formula || c.source_expression || '', expr: ok?.expr, status: ok ? 'translated' : `gap: ${errs[0] || 'no dataset'}` });
  }
  const metricHosts = new Map();
  for (const m of summary.metrics || []) {
    const need = [...new Set([...metricTables(m), ...(m.filter_tables || [])])];
    const pref = (r) => (r.root.t.name === m.home_table ? 2 : need.includes(r.root.t.name) ? 1 : 0);
    const hosts = hostsFor(need).sort((x, y) => pref(y) - pref(x));
    const errs = []; let ok = null; let host = null;
    for (const rec of hosts) {
      try { const r = metricIn(rec, m); if (!ok) { ok = r; host = rec; } } catch (e) { if (!isGap(e)) throw e; errs.push(e.message); }
    }
    metricHosts.set(m.name, hosts.filter((r) => r.memoM.get(m.name) && !(r.memoM.get(m.name) instanceof Error)));
    const notes = [...(ok?.notes || []), ...(m.notes ? [m.notes] : [])];
    if (ok) item(m.id, 'metric', m.confidence === 'exact' && !ok.notes.length ? 'built' : 'adapted', `${host.ds.name} / ${ok.name}`, ok.expr, notes.join('; ') || undefined);
    else {
      const why = !m.formula ? `unresolved: ${m.source_expression || ''}` : errs[0] || `its tables (${need.join(', ') || m.home_table}) are in no one dataset`;
      item(m.id, 'metric', 'placeholder', '', null, why);
      kit.gap('calc', why, { table: m.home_table, field: m.name, formula: m.source_expression || m.formula });
    }
    calcsReport.push({ where: m.home_table || '', name: m.name, source: m.formula || m.source_expression || '', expr: ok?.expr, status: ok ? 'translated' : `gap: ${errs[0] || 'no dataset'}` });
  }

  // ------------------------------------------------------------------ pages + visuals
  const sheetW = 1280; const colW = sheetW / 12;
  const boxOf = (p) => (p ? { x: (p.col || 0) * colW, y: (p.row || 0) * 40, w: (p.width || 6) * colW, h: (p.height || 8) * 40 } : undefined);
  const filterById = new Map((summary.filters || []).map((f) => [f.id, f]));
  const pageSheets = new Map(); // page id -> { sheet, visuals: [{ id, rec, VisualId }] }
  const visualRec = new Map(); // summary visual id -> { rec, VisualId, sheet }
  const wantsCross = (summary.interactions || []).some((i) => i.kind === 'cross_filter');
  const fieldTables = (ref) => {
    if (ref.startsWith('metric:')) return [];
    if (ref.startsWith('field:')) { const c = calcByName.get(ref.slice(6)); return c ? [c.table] : []; }
    const at = splitRef(ref); return at ? [at.table] : [];
  };
  const bindable = (rec, ref) => {
    try {
      if (ref.startsWith('metric:')) { const m = metricByName.get(ref.slice(7)); if (!m) return false; metricIn(rec, m); return true; }
      col(rec, ref.startsWith('field:') ? `${calcByName.get(ref.slice(6))?.table}.${ref.slice(6)}` : ref); return true;
    } catch (e) { if (isGap(e)) return false; throw e; }
  };
  const pickRec = (refs) => {
    const scored = recs.map((r) => ({ r, n: refs.filter((x) => bindable(r, x)).length }));
    const best = Math.max(0, ...scored.map((x) => x.n));
    if (!best) return null;
    const ok = scored.filter((x) => x.n === best).map((x) => x.r);
    const homes = refs.filter((x) => x.startsWith('metric:')).map((x) => metricByName.get(x.slice(7))?.home_table);
    const dimTables = new Set(refs.flatMap(fieldTables));
    return ok.find((r) => homes.includes(r.root.t.name)) || ok.find((r) => dimTables.has(r.root.t.name)) || ok[0];
  };
  const bind = (rec, ref, role) => {
    const where = ref.startsWith('field:') ? `${calcByName.get(ref.slice(6))?.table}.${ref.slice(6)}` : ref;
    if (ref.startsWith('metric:')) { const r = metricIn(rec, metricByName.get(ref.slice(7))); return { f: kit.field(rec.ds, r.name, 'measure'), ref, isM: true }; }
    const c = col(rec, where);
    if (role === 'measure') return { f: kit.field(rec.ds, c.name, 'measure', { agg: c.k === 'str' || c.k === 'date' ? 'COUNT' : 'SUM' }), ref, isM: true };
    return { f: kit.field(rec.ds, c.name, 'dim'), ref, isM: false };
  };

  const sheets = [];
  if (!summary.pages.length) {
    // no report in the source (a model only): one sheet with every built metric as totals, per dataset, so the model can be checked
    const sheet = kit.sheet('Measures', { width: sheetW });
    sheets.push(sheet);
    for (const pc of paramControls) { try { kit.paramControl(sheet, pc.name, { kind: pc.kind, title: pc.title, values: pc.values, min: pc.min, max: pc.max, step: pc.step }); } catch (e) { if (!isGap(e)) throw e; } }
    kit.warn('no pages in the summary: built a "Measures" sheet (every metric as a total per dataset) so the model can be checked');
    let y = 0;
    for (const rec of recs) {
      const ms = (summary.metrics || []).filter((m) => !m.hidden && rec.memoM.get(m.name) && !(rec.memoM.get(m.name) instanceof Error) && (metricHosts.get(m.name) || [])[0] === rec);
      for (let i = 0; i < ms.length; i += 20) {
        const chunk = ms.slice(i, i + 20);
        kit.visual(sheet, 'table', { title: `${rec.root.t.name} metrics${ms.length > 20 ? ` (${i / 20 + 1})` : ''}`, values: chunk.map((m) => kit.field(rec.ds, rec.memoM.get(m.name).name, 'measure')) }, { x: 0, y, w: sheetW, h: 200 });
        y += 210;
      }
    }
  }
  for (const p of summary.pages) {
    const sheet = kit.sheet(p.name, { width: sheetW });
    sheets.push(sheet);
    if (sheets.length === 1) for (const pc of paramControls) {
      try { kit.paramControl(sheet, pc.name, { kind: pc.kind, title: pc.title, values: pc.values, min: pc.min, max: pc.max, step: pc.step }); } catch (e) { if (!isGap(e)) throw e; kit.gap('parameter', `${pc.title}: control not built: ${e.message}`); }
    }
    const ps = { sheet, visuals: [] };
    pageSheets.set(p.id, ps);
    for (const v of p.visuals) {
      const box = boxOf(v.position);
      const label = `${p.name} / ${v.title || v.kind}`;
      if (v.kind === 'text') { kit.textBox(sheet, String(v.text || v.title || v.english || '').trim() || ' ', box); item(v.id, 'visual', 'built', `${p.name} / text box`); continue; }
      if (v.kind === 'image' || v.kind === 'button') { item(v.id, 'visual', 'skipped', '', null, `${v.kind}: not converted (decoration / navigation)`); kit.gap('visual', `${label}: ${v.kind} not converted`, { page: p.name }); continue; }
      if (v.kind === 'filter_control') { ps.controls ||= []; ps.controls.push(v); continue; } // built with its filter below
      try {
        const r = visual(sheet, v, box, label, p);
        ps.visuals.push({ id: v.id, ...r });
        visualRec.set(v.id, { ...r, sheet });
        item(v.id, 'visual', r.adapted.length ? 'adapted' : 'built', `${p.name} / ${r.kind}`, null, r.adapted.join('; ') || undefined);
      } catch (e) {
        if (!isGap(e)) throw e;
        item(v.id, 'visual', 'skipped', '', null, e.message);
        kit.gap('visual', `${label}: ${e.message}`, { page: p.name });
      }
    }
  }

  function visual(sheet, v, box, label, page) {
    const f = v.fields || {};
    const all = [...new Set(Object.entries(f).filter(([k]) => k !== 'tooltip').flatMap(([, x]) => x || []))];
    if (!all.length) gapErr('no fields');
    const rec = pickRec(all);
    if (!rec) gapErr(`its fields (${all.join(', ')}) are not all in one dataset`);
    const adapted = [];
    const isMetric = (r) => r.startsWith('metric:');
    const dropped = [];
    const B = (list, role) => (list || []).map((r) => {
      try { return bind(rec, r, role === 'auto' ? (isMetric(r) ? 'measure' : 'dim') : role); } catch (e) { if (!isGap(e)) throw e; dropped.push(`${r} (${e.message})`); return null; }
    }).filter(Boolean);
    if ((f.tooltip || []).length) adapted.push('tooltip fields dropped');
    const dims = (list) => B((list || []).filter((r) => !isMetric(r)), 'dim');
    const meas = (list) => B(list, 'measure');
    const F = (xs) => xs.map((x) => x.f);
    let kind; let spec;
    const vals = f.values || []; const ys = f.y || [];
    switch (v.kind) {
      case 'kpi': case 'gauge': {
        const m = meas([...vals, ...ys].filter(isMetric).length ? [...vals, ...ys].filter(isMetric) : [...vals, ...ys]);
        if (v.kind === 'kpi' && m.length > 1) { kind = 'table'; spec = { values: F(m) }; adapted.push('several values: a table'); } else { kind = v.kind; spec = { values: F(m).slice(0, 1) }; }
        break;
      }
      case 'bar': case 'column': case 'stacked_bar': case 'stacked_column': {
        kind = 'bar';
        spec = { category: F(dims(f.x)), colors: F(dims(f.color)), values: F(meas(ys.length ? ys : vals.filter(isMetric))), orientation: v.kind.endsWith('bar') || v.format?.horizontal ? 'HORIZONTAL' : 'VERTICAL', arrangement: v.format?.percent ? 'STACKED_PERCENT' : v.kind.startsWith('stacked') || v.format?.stacked ? 'STACKED' : 'CLUSTERED' };
        break;
      }
      case 'line': case 'area': kind = 'line'; spec = { category: F(dims(f.x)), colors: F(dims(f.color)), values: F(meas(ys.length ? ys : vals.filter(isMetric))), lineType: v.kind === 'area' ? (v.format?.stacked ? 'STACKED_AREA' : 'AREA') : 'LINE' }; break;
      case 'combo': {
        const types = v.format?.measure_series || [];
        const known = types.length && types.every(Boolean);
        const bars = known ? ys.filter((_, k) => types[k] === 'bar') : ys.slice(0, 1);
        const lines = known ? ys.filter((_, k) => types[k] !== 'bar') : ys.slice(1);
        if (!known) adapted.push('first metric as columns, the rest as lines');
        kind = 'combo'; spec = { category: F(dims(f.x)), colors: F(dims(f.color)), barValues: F(meas(bars)), lineValues: F(meas(lines)) };
        break;
      }
      case 'pie': case 'donut': kind = 'pie'; spec = { category: F(dims([...(f.x || []), ...(f.color || [])])).slice(0, 1), values: F(meas(ys.length ? ys : vals.filter(isMetric))).slice(0, 1), donut: v.kind === 'donut' }; break;
      case 'table': kind = 'table'; spec = { groupBy: F(dims([...vals, ...(f.x || []), ...(f.rows || []), ...(f.color || [])])), values: F(meas([...vals, ...ys].filter(isMetric))) }; break;
      case 'pivot': kind = 'pivot'; spec = { rows: F(dims([...(f.rows || []), ...(f.x || [])])), columns: F(dims([...(f.columns || []), ...(f.color || [])])), values: F(meas([...vals, ...ys].filter(isMetric))) }; break;
      case 'scatter': case 'bubble': { const d = dims([...(f.detail || []), ...(f.color || []), ...(f.label || [])]); kind = 'scatter'; spec = { x: F(meas(f.x)).slice(0, 1), y: F(meas(ys)).slice(0, 1), size: F(meas(f.size)).slice(0, 1), category: F(d).slice(0, 1), label: F(d).slice(1, 2) }; break; }
      case 'map_point': case 'map_filled': {
        const d = dims([...(f.x || []), ...(f.detail || []), ...(f.color || [])]);
        const geo = d.filter((b) => kit.geoRole(rec.ds, b.f.col) && (v.kind === 'map_point' || kit.filledMapOk(rec.ds, b.f.col)));
        const m = meas([...ys, ...(f.size || []), ...vals.filter(isMetric)]);
        if (!geo.length) { kind = 'table'; spec = { groupBy: F(d), values: F(m) }; adapted.push('map shown as a table: no country / state / city / postal code / latitude-longitude column'); kit.gap('visual', `${label}: map shown as a table (no geographic column)`, { page: page.name }); break; }
        const ll = geo.filter((b) => ['LATITUDE', 'LONGITUDE'].includes(kit.geoRole(rec.ds, b.f.col)));
        if (v.kind === 'map_filled') { kind = 'filledMap'; spec = { geo: [geo[0].f], values: F(m).slice(0, 1) }; } else { kind = 'geoMap'; spec = { geo: F(ll.length === 2 ? ll : geo.slice(0, 1)), values: F(m) }; }
        break;
      }
      case 'heatmap': { const d = dims([...(f.x || []), ...(f.y || []).filter((r) => !isMetric(r)), ...(f.color || []).filter((r) => !isMetric(r)), ...(f.rows || []), ...(f.columns || [])]); kind = 'heatmap'; spec = { rows: F(d).slice(0, 1), columns: F(d).slice(1, 2), values: F(meas([...vals, ...ys, ...(f.color || [])].filter(isMetric))).slice(0, 1) }; break; }
      case 'treemap': kind = 'treemap'; spec = { groups: F(dims([...(f.x || []), ...(f.detail || [])])).slice(0, 1), sizes: F(meas(ys.length ? ys : vals.filter(isMetric))).slice(0, 1), colors: [] }; break;
      case 'funnel': kind = 'funnel'; spec = { category: F(dims(f.x)), values: F(meas(ys.length ? ys : vals.filter(isMetric))).slice(0, 1) }; break;
      case 'waterfall': kind = 'waterfall'; spec = { category: F(dims(f.x)), values: F(meas(ys.length ? ys : vals.filter(isMetric))).slice(0, 1), breakdowns: F(dims(f.color)) }; break;
      default:
        kind = 'table'; spec = { groupBy: F(dims(all)), values: F(meas(all.filter(isMetric))) };
        adapted.push(`${v.kind} shown as a table`); kit.gap('visual', `${label}: ${v.kind} has no QuickSight builder here: shown as a table`, { page: page.name });
    }
    if (dropped.length) { adapted.push(`left out: ${dropped.join('; ')}`); kit.gap('visual', `${label}: ${dropped.join('; ')} left out of the visual`, { page: page.name }); }
    if (!Object.values(spec).some((x) => Array.isArray(x) && x.length)) gapErr('no field converted');
    // sort
    const placed = Object.values(spec).filter(Array.isArray).flat();
    const sort = (v.sort || []).map((s) => { const hit = placed.find((x) => x.col === bindName(rec, s.by)); return hit ? { f: hit, desc: s.direction !== 'asc' } : null; }).filter(Boolean);
    const out = kit.visual(sheet, kind, { title: v.title || '', sort, ...spec }, box);
    if (wantsCross && !['kpi', 'gauge'].includes(kind)) {
      const body = Object.values(sheet.Visuals[sheet.Visuals.length - 1])[0];
      body.Actions.push({ CustomActionId: kit.uid(`act-${out.VisualId}`), Name: 'Filter same-sheet visuals', Status: 'ENABLED', Trigger: 'DATA_POINT_CLICK',
        ActionOperations: [{ FilterOperation: { SelectedFieldsConfiguration: { SelectedFieldOptions: 'ALL_FIELDS' }, TargetVisualsConfiguration: { SameSheetTargetVisualConfiguration: { TargetVisualOptions: 'ALL_VISUALS' } } } }] });
    }
    // top N
    if (v.top_n?.n && v.top_n.field && v.top_n.by) {
      try {
        const c = col(rec, v.top_n.field); const by = v.top_n.by.startsWith('metric:') ? metricIn(rec, metricByName.get(v.top_n.by.slice(7))).name : col(rec, v.top_n.by).name;
        kit.filterGroup(sheet, [kit.topBottom(rec.ds, c.name, { limit: v.top_n.n, byCol: by, top: v.top_n.direction !== 'asc' })], { visualIds: [out.VisualId] });
      } catch (e) { if (!isGap(e)) throw e; adapted.push(`top ${v.top_n.n} not built: ${e.message}`); kit.gap('filter', `${label}: top ${v.top_n.n}: ${e.message}`, { page: page.name }); }
    }
    // parity plan
    const ms = placed.filter((x) => x.role === 'measure'); const ds = placed.filter((x) => x.role === 'dim');
    kit.planVisual({ page: page.name, title: v.title || v.kind, visualId: out.VisualId, sheetId: sheet.SheetId, visualType: kind, summaryVisual: v.id,
      dimensions: ds.map((x) => ({ sourceCaption: x.col, qs: [x.header] })), measures: ms.map((x) => ({ sourceCaption: x.col, qs: [x.header] })) });
    return { rec, VisualId: out.VisualId, kind, adapted };
  }
  function bindName(rec, ref) {
    try {
      if (ref.startsWith('metric:')) return metricIn(rec, metricByName.get(ref.slice(7))).name;
      return col(rec, ref.startsWith('field:') ? `${calcByName.get(ref.slice(6))?.table}.${ref.slice(6)}` : ref).name;
    } catch (e) { if (isGap(e)) return null; throw e; }
  }

  // ------------------------------------------------------------------ filters
  const fieldOf = (rec, ref) => (ref.startsWith('metric:') ? { metric: true, ...metricIn(rec, metricByName.get(ref.slice(7))), k: 'num' } : col(rec, ref.startsWith('field:') ? `${calcByName.get(ref.slice(6))?.table}.${ref.slice(6)}` : ref));
  let nFilterCalc = 0;
  // a summary filter on one dataset -> a QsKit filter (+ how far it is from the source)
  function filterFor(rec, fl) {
    const c = fieldOf(rec, fl.field);
    const kindC = fl.control?.kind || 'none';
    if (!fl.condition) {
      const def = fl.control?.default; const vals = def === undefined || def === null ? undefined : (Array.isArray(def) ? def : [def]).map(String);
      if (c.metric) gapErr('a user filter on a metric value (QuickSight filters aggregates by range: add it by hand)');
      if (c.k === 'str') return { filter: kit.categoryFilter(rec.ds, c.name, { values: vals }), control: 'dropdown' };
      if (c.k === 'date') return { filter: kit.timeRange(rec.ds, c.name, {}), control: kindC === 'relative_date' ? 'date' : 'date', note: kindC === 'relative_date' ? 'relative-date control shown as a date range' : undefined };
      if (fl.control?.min !== undefined && fl.control?.max !== undefined) return { filter: kit.numericRange(rec.ds, c.name, {}), control: 'slider', min: fl.control.min, max: fl.control.max };
      if (kindC === 'range') gapErr(`a range control on the number ${fl.field} needs a minimum and maximum for a QuickSight slider`);
      // pick-a-value on a number: QuickSight dropdowns list text values, so filter a text copy of the column
      const k = `text|${c.name}`;
      if (!rec.memoC.has(k)) rec.memoC.set(k, kit.calc(rec.ds, `${c.name} (text)`, `toString(${c.e})`, { kind: 'str' }));
      return { filter: kit.categoryFilter(rec.ds, rec.memoC.get(k), { values: vals }), control: 'dropdown', note: `${fl.field} picked from its values as text` };
    }
    const ast = parse(fl.condition);
    const lit = (x) => (x.t === 'str' || x.t === 'num' ? x.v : x.t === 'un' && x.op === '-' && x.a.t === 'num' ? -x.a.v : undefined);
    const isF = (x) => x.t === 'ref' && x.name === fl.field;
    try {
      if (c.metric) {
        const r = rangeOf(ast, isF, lit); if (!r) gapErr('a condition on a metric other than a range');
        return { filter: kit.numericRange(rec.ds, c.name, r) };
      }
      if (ast.t === 'in' && isF(ast.a) && ast.list.every((x) => lit(x) !== undefined)) {
        const vs = ast.list.map(lit);
        if (c.k === 'str') return { filter: kit.categoryFilter(rec.ds, c.name, { values: vs.map(String), exclude: ast.not }) };
        if ((c.k === 'int' || c.k === 'num') && vs.length === 1 && !ast.not) return { filter: kit.numericEquals(rec.ds, c.name, vs[0]) };
      }
      if (ast.t === 'bin' && ast.op === '=' && isF(ast.a) && lit(ast.b) !== undefined) {
        if (c.k === 'str') return { filter: kit.categoryFilter(rec.ds, c.name, { values: [String(lit(ast.b))] }) };
        if (c.k === 'int' || c.k === 'num') return { filter: kit.numericEquals(rec.ds, c.name, lit(ast.b)) };
      }
      if (ast.t === 'isnull' && ast.not && isF(ast.a)) {
        if (c.k === 'str') return { filter: kit.categoryFilter(rec.ds, c.name, { nulls: 'NON_NULLS_ONLY' }) };
        return { filter: c.k === 'date' ? kit.timeRange(rec.ds, c.name, {}) : kit.numericRange(rec.ds, c.name, {}) };
      }
      const rel = relWindow(ast, isF);
      if (rel && c.k === 'date') return { filter: kit.relativeWindow(rec.ds, c.name, rel), control: 'relative', note: 'relative to today' };
      const r = rangeOf(ast, isF, lit);
      if (r && (c.k === 'int' || c.k === 'num')) return { filter: kit.numericRange(rec.ds, c.name, r) };
      if (r && c.k === 'date' && [r.min, r.max].every((x) => x === undefined || typeof x === 'string')) return { filter: kit.timeRange(rec.ds, c.name, r) };
    } catch (e) { if (!isGap(e)) throw e; }
    // any row-level condition: a 1 / 0 calculated field, filtered to 1 (exact)
    const v = emit(ast, scope(rec));
    if (v.agg) gapErr('a filter condition with an aggregate');
    const nm = kit.calc(rec.ds, `Filter ${++nFilterCalc}: ${fl.english || fl.field}`.slice(0, 120), `ifelse(${cond(v)}, 1, 0)`, { kind: 'int' });
    return { filter: kit.numericEquals(rec.ds, nm, 1) };
  }
  function rangeOf(ast, isF, lit) {
    const parts = ast.t === 'bin' && ast.op === 'AND' ? [ast.a, ast.b] : [ast];
    const r = {};
    for (let p of parts) {
      while (p.t === 'paren') p = p.a;
      if (p.t === 'between' && isF(p.a) && !p.not) { r.min = lit(p.lo); r.max = lit(p.hi); continue; }
      if (p.t !== 'bin' || !['>', '>=', '<', '<='].includes(p.op)) return null;
      let [f, x, op] = [p.a, p.b, p.op];
      if (!isF(f)) { [f, x] = [p.b, p.a]; op = { '>': '<', '>=': '<=', '<': '>', '<=': '>=' }[op]; }
      if (!isF(f) || lit(x) === undefined) return null;
      if (op[0] === '>') { r.min = lit(x); r.includeMin = op === '>='; } else { r.max = lit(x); r.includeMax = op === '<='; }
    }
    return Object.keys(r).length ? r : null;
  }
  // F >= DATEADD(unit, a, DATE_TRUNC(unit, CURRENT_DATE)) AND F < DATEADD(unit, b, DATE_TRUNC(unit, CURRENT_DATE)) -> window a .. b-1
  function relWindow(ast, isF) {
    if (!(ast.t === 'bin' && ast.op === 'AND')) return null;
    const bound = (x) => {
      while (x.t === 'paren') x = x.a;
      const today = (t) => t.t === 'call' && /^(DATE_TRUNC|DATETRUNC)$/.test(t.fn) && t.args[0].t === 'str' && t.args[1].t === 'call' && /^(CURRENT_DATE|TODAY)$/.test(t.args[1].fn) ? t.args[0].v.toLowerCase() : null;
      if (today(x)) return { unit: today(x), n: 0 };
      if (x.t === 'call' && x.fn === 'DATEADD' && x.args[0].t === 'str' && today(x.args[2]) === x.args[0].v.toLowerCase()) { const k = x.args[1]; const n = k.t === 'num' ? Number(k.v) : k.t === 'un' && k.a.t === 'num' ? -Number(k.a.v) : NaN; return Number.isFinite(n) ? { unit: x.args[0].v.toLowerCase(), n } : null; }
      return null;
    };
    const lo = ast.a.t === 'bin' && ast.a.op === '>=' && isF(ast.a.a) ? bound(ast.a.b) : null;
    const hi = ast.b.t === 'bin' && ast.b.op === '<' && isF(ast.b.a) ? bound(ast.b.b) : null;
    if (!lo || !hi || lo.unit !== hi.unit) return null;
    return { unit: lo.unit, first: lo.n, last: hi.n - 1 };
  }

  const controlsBuilt = new Set(); // `${filter id}|${page id}`
  for (const fl of summary.filters || []) {
    const notes = []; let built = 0; let failed = 0;
    const apply = (rec, sheet, visualIds, wantControl) => {
      try {
        const r = filterFor(rec, fl);
        kit.filterGroup(sheet, [r.filter], { visualIds });
        if (r.note) notes.push(r.note);
        const ck = fl.control?.kind;
        if (wantControl && ck && ck !== 'none') {
          const kind = ck === 'range' ? 'slider' : ck === 'date_range' ? 'date' : ck === 'relative_date' ? (r.filter.RelativeDatesFilter ? 'relative' : 'date') : r.control === 'slider' ? 'slider' : r.filter.TimeRangeFilter ? 'date' : r.filter.RelativeDatesFilter ? 'relative' : 'dropdown';
          if (kind === 'dropdown' && !r.filter.CategoryFilter) notes.push(`${ck} control not built (QuickSight dropdowns filter text fields)`);
          else { kit.filterControl(sheet, r.filter, { kind, title: fl.field.split('.').pop(), multi: ck !== 'single_select', min: r.min, max: r.max }); if (ck === 'search' || ck === 'toggle') notes.push(`${ck} control shown as a dropdown`); return true; }
        }
        built++;
        return false;
      } catch (e) { if (!isGap(e)) throw e; failed++; notes.push(e.message); return false; }
    };
    if (fl.scope === 'visual') {
      for (const vid of fl.applies_to || []) {
        const vr = visualRec.get(vid);
        if (!vr) continue; // the visual itself wasn't built (reported there)
        apply(vr.rec, vr.sheet, [vr.VisualId], false);
      }
    } else {
      const pages = fl.scope === 'global' || !(fl.applies_to || []).length ? summary.pages.map((p) => p.id) : fl.applies_to;
      for (const pid of pages) {
        const ps = pageSheets.get(pid); if (!ps) continue;
        const byRec = new Map(); for (const v of ps.visuals) (byRec.get(v.rec) || byRec.set(v.rec, []).get(v.rec)).push(v.VisualId);
        const tables = fieldTables(fl.field);
        const cands = [...byRec.keys()].filter((r) => (fl.field.startsWith('metric:') ? bindName(r, fl.field) : tables.every((t) => r.tables.has(t))));
        if (!cands.length) { if (byRec.size || ps.controls?.some((c) => (c.filters || []).includes(fl.id))) { notes.push(`${pid}: no visual's dataset has ${fl.field}`); failed++; } continue; }
        if (!fl.condition) {
          // a user-driven control: one filter on the dataset with most visuals; it filters the page's other datasets
          // too (a cross-dataset filter) when they all have the field under the same name and type
          const rec = cands.sort((a, b) => byRec.get(b).length - byRec.get(a).length)[0];
          const others = [...byRec.keys()].filter((r) => r !== rec);
          const nm = bindName(rec, fl.field);
          const same = (r) => { const x = bindName(r, fl.field); return x === nm && r.ds.columns.get(x)?.type === rec.ds.columns.get(nm)?.type && rec.ds.columns.has(nm); };
          const cross = others.length && others.every(same);
          const before = kit.filterGroups.length;
          if (apply(rec, ps.sheet, cross ? null : byRec.get(rec), true)) { controlsBuilt.add(`${fl.id}|${pid}`); built++; }
          if (cross && kit.filterGroups.length > before) kit.filterGroups[kit.filterGroups.length - 1].CrossDataset = 'ALL_DATASETS';
          else if (others.length) notes.push(`its control filters the visuals of dataset ${rec.ds.name} only`);
        } else {
          let first = true;
          for (const rec of cands) if (apply(rec, ps.sheet, byRec.get(rec), first)) { controlsBuilt.add(`${fl.id}|${pid}`); built++; first = false; }
        }
      }
    }
    const status = failed && !built ? 'skipped' : failed || notes.length ? 'adapted' : 'built';
    if (failed) kit.gap('filter', `filter on ${fl.field}: ${notes.join('; ')}`);
    item(fl.id, 'filter', status, fl.scope === 'visual' ? 'visual filter' : 'filter group' + (fl.control?.kind && fl.control.kind !== 'none' ? ' + control' : ''), fl.condition || undefined, notes.join('; ') || undefined);
  }
  for (const p of summary.pages) for (const v of pageSheets.get(p.id)?.controls || []) {
    const ok = (v.filters || []).some((id) => controlsBuilt.has(`${id}|${p.id}`));
    item(v.id, 'visual', ok ? 'built' : 'skipped', ok ? `${p.name} / filter control` : '', null, ok ? undefined : 'its filter has no control here (see the filter)');
  }
  for (const i of summary.interactions || []) item(`int:${i.kind}`, 'interaction', i.kind === 'cross_filter' ? 'built' : 'skipped', i.kind === 'cross_filter' ? 'filter action on every chart (same sheet)' : '', null, i.kind === 'cross_filter' ? undefined : `${i.kind}: not built`);
  for (const s of summary.security || []) {
    item(s.id || 'security', 'security', 'skipped', '', null, `${s.english} Rebuild as QuickSight row-level security (a permissions dataset or tag rules).`);
    kit.gap('security', `${s.english}${s.rule ? ` Rule: ${s.rule}.` : ''} Not converted: rebuild as QuickSight row-level security on the datasets.`);
  }

  // ------------------------------------------------------------------ outputs
  const built = kit.build({ sources: {} });
  for (const e of built.errors) kit.warn(`validation: ${e}`);
  const def = built.analysis.Definition;
  const parityPlan = [];
  for (const pc of summary.parity_checks || []) {
    const hosts = metricHosts.get(pc.metric) || [];
    const rec = hosts.find((r) => (pc.by || []).every((b) => bindName(r, b))) || hosts[0];
    if (!rec) continue;
    parityPlan.push({ id: pc.id, kind: 'metric', title: pc.english, dataset: rec.ds.identifier, metric: rec.memoM.get(pc.metric).name, by: (pc.by || []).map((b) => bindName(rec, b)), filters: pc.filters || [], expected: pc.expected, sourceVisual: pc.source_ref });
  }
  parityPlan.push(...kit.plan.map((p) => ({ kind: 'visual', ...p })));
  const counts = {
    tables: summary.tables.length, datasets: built.datasets.length, measures: (def.CalculatedFields || []).filter((c) => recs.some((r) => r.ds.identifier === c.DataSetIdentifier && r.ds.calcs.get(c.Name)?.agg)).length,
    relationships: edges.filter((e) => joinedBy.has(e)).length, pages: def.Sheets.length, visuals: def.Sheets.reduce((s, x) => s + (x.Visuals || []).length, 0),
    calculatedFields: (def.CalculatedFields || []).length, filterGroups: (def.FilterGroups || []).length, validationErrors: built.errors.length,
  };
  const j = (o) => JSON.stringify(o, null, 2) + '\n';
  const files = {
    'quicksight/analysis.json': j(built.analysis),
    'quicksight/dashboard.json': j(built.dashboard),
    'quicksight/datasources-needed.json': j({ dataSources: built.dataSourcesNeeded }),
    'validation.json': j({ errors: built.errors }),
    'calcs.json': j({ calcs: calcsReport }),
    'README.md': readme(title, built, counts),
  };
  for (const d of built.datasets) files[`quicksight/datasets/${d.DataSetId}.json`] = j(d);
  const res = {
    name: title, files, gaps: kit.gaps, warnings: [...new Set(kit.warnings)], parityPlan, summary: counts, built,
    entry: 'quicksight/analysis.json', label: 'Amazon QuickSight', validationErrors: built.errors,
    nextSteps: [
      'Create (or pick) a QuickSight data source for each connection in build/quicksight/datasources-needed.json, then map them: {"<data source id in the summary>": "<QuickSight data source id or ARN>"}.',
      'Deploy with ATA\'s qsdeploy.mjs (skills/write/write-quicksight/scripts/lib/quicksight; deploy({ work: <build folder>, account, region, owner })): it creates the datasets, analysis and dashboard (README.md in build/ has the command).',
      'Fix every placeholder and gap (gaps.json / calcs.json), then run parity: export each visual to CSV and compare with the summary\'s parity checks (parity-plan.json).',
    ],
  };
  return { res, items };
}

// ------------------------------------------------------------------------ helpers

const cond = (r) => (r.k === 'bool' ? r.e : r.bit || r.k === 'int' || r.k === 'num' ? `${paren(r.e)} = 1` : gapErr(`'${r.e}' used as a condition`));
const val = (r) => (r.k !== 'bool' ? r : r.bv !== undefined ? { ...r, e: r.bv ? '1' : '0', k: 'int' } : { ...r, e: `ifelse(${r.e}, 1, 0)`, k: 'int' });
const str = (r) => (r.k === 'str' || r.k === 'null' ? r.e : `toString(${r.e})`);

function geoRole(name, type) {
  const n = String(name).replace(/_/g, ' ').trim();
  for (const [re, role] of GEO) if (re.test(n)) return (role === 'LATITUDE' || role === 'LONGITUDE') ? (type === 'number' || type === 'integer' ? role : null) : type === 'text' || role === 'POSTCODE' ? role : null;
  return null;
}

const KIND_TO_CLASS = { sqlserver: 'sqlserver', snowflake: 'snowflake', postgres: 'postgres', oracle: 'oracle', databricks: 'databricks', mysql: 'mysql', redshift: 'redshift', bigquery: 'bigquery', teradata: 'teradata' };
// the summary's data source + BI Migrator's resolved details (connections.json), as write/powerbi does
function withConnection(d, r) {
  if (!r || !r.complete) return d;
  const base = d.connection || {};
  const conn = {
    ...base, class: base.class || KIND_TO_CLASS[r.type] || r.type,
    ...(r.host ? { server: r.host } : {}), ...(r.port ? { port: r.port } : {}), ...(r.database ? { dbname: r.database } : {}), ...(r.schema ? { schema: r.schema } : {}),
    ...(r.warehouse ? { warehouse: r.warehouse } : {}), ...(r.httpPath ? { httpPath: r.httpPath } : {}), ...(r.path && !r.host ? { filename: r.path } : {}),
  };
  return { ...d, connection: conn, ...(r.host ? { host: r.host } : {}), ...(r.database ? { database: r.database } : {}), ...(r.schema && !d.schema ? { schema: r.schema } : {}) };
}

const sqlLit = (v) => (v === null || v === undefined || v === '' ? 'NULL' : /^-?\d+(\.\d+)?$/.test(String(v).trim()) ? String(v).trim() : `'${String(v).replace(/'/g, "''")}'`);

// where one summary table's rows come from -> { src: { kind: table|sql, schema, table, sql, conn, renames }, problems, notes }
function sourceOf(t, dsById) {
  const problems = []; const notes = [];
  const load = t.physical?.load?.length ? t.physical.load : [{ kind: 'warehouse', data_source: t.data_source, relation: t.physical?.sql ? { kind: 'sql', sql: t.physical.sql } : { kind: 'table', database: t.physical?.database, schema: t.physical?.schema, table: t.physical?.table } }];
  const connOf = (dsId, fallback = {}) => {
    const d = dsById.get(dsId) || [...dsById.values()][0] || null;
    const c = d?.connection || {};
    return { key: d?.id || fallback.key || fallback.class || '*', class: c.class || d?.type || fallback.class, server: c.server || d?.host || fallback.server, database: c.dbname || d?.database || fallback.database, schema: c.schema || d?.schema };
  };
  const placeholder = (why) => { problems.push(`${why}; the dataset reads a placeholder table named '${t.name}': point it at the warehouse table`); return { kind: 'table', table: t.name, conn: connOf(t.data_source) }; };
  if (load.length > 1) {
    const rels = load.map((s) => (s.kind === 'warehouse' ? s.relation : null));
    if (rels.every((r) => r && (r.kind === 'table' ? r.table : r.sql))) {
      notes.push(`${load.length} sources stacked with UNION ALL in custom SQL (columns must line up)`);
      const sql = rels.map((r) => (r.kind === 'sql' ? `SELECT * FROM (${r.sql}) s` : `SELECT * FROM ${[r.schema, r.table].filter(Boolean).join('.')}`)).join('\nUNION ALL\n');
      return { src: { kind: 'sql', sql, conn: connOf(load[0].data_source) }, problems, notes };
    }
    return { src: placeholder(`${load.length} stacked sources that aren't all warehouse tables`), problems, notes };
  }
  const s = load[0];
  if (s.kind === 'warehouse') {
    const r = s.relation || {};
    const conn = connOf(s.data_source);
    if (r.kind === 'sql' && r.sql) return { src: { kind: 'sql', sql: r.sql, conn }, problems, notes };
    if (r.table) return { src: { kind: 'table', schema: r.schema || conn.schema, table: r.table, conn }, problems, notes };
    return { src: placeholder('no table or SQL named for it'), problems, notes };
  }
  if (s.kind === 'power_query') {
    const m = parseM(Array.isArray(s.m) ? s.m.join('\n') : String(s.m || ''));
    if (m.kind === 'table' || m.kind === 'sql') {
      if (m.steps?.length) notes.push(`Power Query steps not carried into QuickSight (the dataset reads the source as is): ${m.steps.join(', ')}`);
      const conn = { key: `${m.class}:${m.server || ''}/${m.database || ''}`, class: m.class, server: m.server, database: m.database };
      return { src: { kind: m.kind, schema: m.schema, table: m.table, sql: m.sql, conn, renames: Object.fromEntries(Object.entries(m.renames || {}).map(([nw, old]) => [nw, old])) }, problems, notes };
    }
    const err = /error "([^"]*)"/.exec(Array.isArray(s.m) ? s.m.join(' ') : String(s.m || ''));
    return { src: placeholder(m.kind === 'file' ? `reads a ${m.detail} file: QuickSight datasets here read a database (land it in the warehouse, or S3 + Athena)` : err ? `no warehouse location (${err[1]})` : `no warehouse location (${m.detail})`), problems, notes };
  }
  if (s.kind === 'inline' && s.data?.header?.length) {
    const rows = s.data.rows || [];
    if (!rows.length) return { src: placeholder('an empty inline table'), problems, notes };
    notes.push('inline rows written as custom SQL (SELECT … UNION ALL)');
    const sql = rows.map((r) => `SELECT ${s.data.header.map((h, k) => `${sqlLit(r[k])} AS "${String(h).replace(/"/g, '""')}"`).join(', ')}`).join('\nUNION ALL\n');
    return { src: { kind: 'sql', sql, conn: connOf(t.data_source), inline: true }, problems, notes };
  }
  if (s.kind === 'dax_table') return { src: null, problems: ['a DAX-generated table (calendar / series) has no warehouse table: build it as a warehouse view, or use QuickSight date granularity on the fact\'s date'], notes };
  if (s.kind === 'file' || s.kind === 'unreadable') return { src: placeholder(`reads ${s.path || 'a file'}: QuickSight datasets here read a database (land it in the warehouse, or S3 + Athena)`), problems, notes };
  return { src: placeholder(`source step ${s.kind}`), problems, notes };
}

function readme(title, built, counts) {
  return [`# ${title} → Amazon QuickSight`, '', 'Built by BI Migrator\'s compiler (engine/write/quicksight) from the approved BI summary.', '',
    `- ${counts.datasets} dataset(s) in \`quicksight/datasets/\`, the analysis in \`quicksight/analysis.json\`, the dashboard in \`quicksight/dashboard.json\`.`,
    `- Validation: ${built.errors.length ? `${built.errors.length} error(s) in validation.json` : 'no structural errors'}.`, '',
    '## Data sources', '', 'Each dataset reads a QuickSight data source. Create one per connection below (QuickSight console → Datasets → New data source), then map its id in `sources.json` and rebuild, or replace `REPLACE-WITH-DATA-SOURCE-ID` in the dataset files.', '',
    '| Dataset | Connection | Class | Server | Database |', '|---|---|---|---|---|',
    ...built.dataSourcesNeeded.map((d) => `| ${d.dataset} | ${d.key || ''} | ${d.class || ''} | ${d.server || ''} | ${d.database || ''} |`), '',
    '## Deploy', '', 'With the AWS CLI signed in:', '', '```sh',
    'node -e "import(\'<project>/skills/write/write-quicksight/scripts/lib/quicksight/qsdeploy.mjs\').then((m) => m.deploy({ work: \'<this build folder>\', account: \'<AWS account id>\', region: \'<region>\', owner: \'<QuickSight user or group ARN>\', log: console.log }))"',
    '```', ''].join('\n');
}


// ${param:X} in table SQL -> the parameter's default (summary/sqlparams.mjs)
export const summaryToQuickSight = withSqlParams(summaryToQuickSightUnbound);
