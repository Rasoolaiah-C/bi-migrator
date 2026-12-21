// bi-summary.json -> Tableau workbook (.twb), deterministically.
//
// The write-tableau agent's job (write/write-tableau/refs/from-bi-summary.md), written once. It reads any
// summary, whatever the source tool:
//   tables + relationships   -> logical tables related on the object model (one datasource per connected group;
//                               a relationship that would close a loop, or an inactive one, is a gap)
//   calculated fields        -> row-level calcs;  metrics -> aggregate calcs (formula.mjs) with
//     filters  -> SUM(IF cond THEN x END)        grain fixed / include / exclude -> {FIXED / INCLUDE / EXCLUDE}
//     ignore_filters_on '*'  -> {FIXED : ...}    window -> RUNNING_SUM / RANK / RANK_DENSE / WINDOW_AVG / LOOKUP / TOTAL
//     time intelligence      -> as of the latest date in the data (ytd / qtd / mtd) or along the date (prior period)
//   parameters               -> Tableau parameters;  pages / visuals / filters -> worksheets + dashboards
//   security (user email)    -> a USERNAME() datasource filter
// The XML is written with ATA's powerbi-to-tableau writer (vendor/: xmlw, tds datasourceEl, sheets SheetBuilder,
// unchanged); the summary is presented to it in the shape it reads. Anything with no faithful Tableau form becomes a
// NULL placeholder calc that keeps the neutral formula as // comments, and a gap.

import { parseSql, refsOf, TranslationGap } from '../../lib/powerbi/sqlexpr.mjs';
import { REF } from '../../summary/validate.mjs';
import { el, render, br, hash } from '../../../skills/write/write-tableau/scripts/lib/xmlw.mjs';
import { datasourceEl, paramColumnEl, tableauFormat } from './vendor/tds.mjs';
import { SheetBuilder } from './vendor/sheets.mjs';
import { TableauFormula, tstr, unparen } from './formula.mjs';
import { withSqlParams } from '../../summary/sqlparams.mjs';

const parse = (text) => parseSql(text, { refs: [REF] });
const TYPE = { text: 'string', integer: 'integer', number: 'real', date: 'date', timestamp: 'datetime', datetime: 'datetime', boolean: 'boolean' };
const DT = { string: 'string', integer: 'number', real: 'number', date: 'date', datetime: 'date', boolean: 'bool' };
const TO_TYPE = { string: 'string', number: 'real', bool: 'boolean', date: 'date' };
const CLASS = { snowflake: 'snowflake', sqlserver: 'sqlserver', 'azure-sql': 'sqlserver', azure_sqldb: 'sqlserver', synapse: 'azure_sql_dw', postgres: 'postgres', postgresql: 'postgres',
  redshift: 'redshift', bigquery: 'bigquery', databricks: 'databricks', oracle: 'oracle', mysql: 'mysql', teradata: 'teradata' };
const PORTS = { postgres: '5432', redshift: '5439', mysql: '3306', oracle: '1521', teradata: '1025' };
const MANIFEST = ['ObjectModelEncapsulateLegacy', 'ObjectModelTableType', 'SchemaViewerObjectModel'];
// summary visual kind -> the Power BI visual type ATA's SheetBuilder lays out (and whether the result is exact)
const KIND = {
  bar: 'clusteredBarChart', stacked_bar: 'barChart', column: 'clusteredColumnChart', stacked_column: 'columnChart', line: 'lineChart', area: 'areaChart',
  combo: 'lineClusteredColumnComboChart', pie: 'pieChart', donut: 'donutChart', scatter: 'scatterChart', treemap: 'treemap', kpi: 'card', gauge: 'gauge',
  table: 'tableEx', pivot: 'pivotTable', map_point: 'map', map_filled: 'filledMap', funnel: 'funnel', waterfall: 'waterfallChart', text: 'textbox', filter_control: 'slicer',
};
const EXACT = new Set(['bar', 'stacked_bar', 'column', 'stacked_column', 'line', 'area', 'pie', 'scatter', 'treemap', 'kpi', 'table', 'pivot', 'text', 'filter_control']);
const OUTER = { sum: 'SUM', avg: 'AVG', min: 'MIN', max: 'MAX', median: 'MEDIAN', count: 'COUNT' };
const PAGE_W = 1280; const ROW_H = 40;

function summaryToTableauUnbound(summary, { name, connections } = {}) {
  name ||= summary.source.object_name;
  const items = [];
  const gaps = []; const warnings = [];
  const item = (id, kind, status, target_name, target_expression, note) => items.push({ id, kind, status, target_name, ...(target_expression ? { target_expression } : {}), ...(note ? { note } : {}) });
  const gap = (kind, detail, extra = {}) => gaps.push({ kind, detail, ...extra });
  const warn = (w) => { if (!warnings.includes(w)) warnings.push(w); };
  const dialect = summary.data_sources?.[0]?.type;
  const dsById = new Map((summary.data_sources || []).map((d) => [d.id, withConnection(d, connections?.[d.id])]));

  // ------------------------------------------------------------------ logical tables, grouped into datasources
  const tables = new Map(); // summary table -> { t, src, connKey, columns: Map(name -> field) }
  for (const t of summary.tables) {
    const { src, conn, problem } = sourceOf(t, dsById);
    tables.set(t.name, { t, src, conn, problem });
  }
  const parent = new Map([...tables.keys()].map((k) => [k, k]));
  const find = (x) => { while (parent.get(x) !== x) x = parent.get(x); return x; };
  const splitRef = (ref) => {
    const t = [...tables.keys()].sort((a, b) => b.length - a.length).find((n) => ref.startsWith(`${n}.`));
    return t ? { table: t, column: ref.slice(t.length + 1) } : null;
  };
  const physicalCol = (ref) => { const s = splitRef(ref); return s && tables.get(s.table).t.columns.some((c) => c.name === s.column) ? s : null; };
  const tree = []; const relStatus = new Map();
  const multiClause = []; // relationships on several columns: ATA's tds writes one '=' clause, widened to an AND after rendering
  for (const r of summary.relationships) {
    const id = `rel:${r.from}->${r.to}`;
    // a join on several columns ([from], [to] lists): one Tableau relationship whose clauses are ANDed
    const fromList = [r.from].flat(); const toList = [r.to].flat();
    const ends = fromList.map((f, k) => [physicalCol(f), physicalCol(toList[k])]);
    const a = ends.every(([x, y]) => x && y) && ends.every(([x, y]) => x.table === ends[0][0].table && y.table === ends[0][1].table) ? ends[0][0] : null;
    const b = a ? ends[0][1] : null;
    if (!a || !b) { relStatus.set(id, ['skipped', 'a key is not a column of a summary table (Tableau relates on table columns)']); continue; }
    if (r.active === false) { relStatus.set(id, ['skipped', 'inactive relationship: Tableau has none; add a second copy of the table related on this key if it is needed']); continue; }
    if (find(a.table) === find(b.table)) { relStatus.set(id, ['skipped', 'would close a loop; a Tableau logical model is a tree (duplicate the table if both paths are needed)']); continue; }
    parent.set(find(a.table), find(b.table));
    tree.push({ r, a, b, id });
  }
  const groups = new Map();
  for (const k of tables.keys()) { const g = find(k); if (!groups.has(g)) groups.set(g, []); groups.get(g).push(k); }
  const ordered = [...groups.values()].sort((x, y) => y.length - x.length);
  const datasources = [];
  const tableDs = new Map();
  const fields = new Map(); // 'T.C' -> field (physical column or calculated field)
  for (const [gi, group] of ordered.entries()) {
    const caption = ordered.length === 1 ? name : gi === 0 ? name : `${name} (${group[0]})`;
    const ds = { name: `federated.${hash(`${name}|${group.join('|')}`, 28).toLowerCase()}`, caption, connections: [], tables: [], rels: [], calcs: [], usedLocals: new Set(), filters: [] };
    const keys = new Set(summary.relationships.flatMap((r) => [r.from, r.to].flat()));
    for (const tn of group) {
      const { t, src, conn } = tables.get(tn);
      const c = connectionOf(ds, conn);
      const obj = { pbi: tn, relName: tn, objectId: `${tn.replace(/[^\w]/g, '_')}_${hash(`${name}|${tn}`)}`, conn: c.name, src, columns: [] };
      t.columns.forEach((col, ord) => {
        const remote = col.physical_name || col.name;
        let local = remote;
        if (ds.usedLocals.has(local.toLowerCase())) local = `${remote} (${tn})`;
        ds.usedLocals.add(local.toLowerCase());
        const datatype = TYPE[col.type] || 'string';
        const isKey = keys.has(`${tn}.${col.name}`);
        const role = datatype === 'string' || datatype === 'boolean' ? { role: 'dimension', type: 'nominal' }
          : datatype === 'date' || datatype === 'datetime' ? { role: 'dimension', type: 'ordinal' }
          : col.role === 'measure' && !isKey ? { role: 'measure', type: 'quantitative' } : { role: 'dimension', type: 'ordinal' };
        const f = { ds, table: tn, pbi: col.name, local, remote, caption: col.name, datatype, ...role, hidden: !!col.hidden, fmt: tableauFormat(col.format), ordinal: ord, description: col.english, dt: DT[datatype] };
        obj.columns.push(f);
        fields.set(`${tn}.${col.name}`, f);
      });
      ds.tables.push(obj);
      tableDs.set(tn, ds);
    }
    datasources.push(ds);
  }
  for (const { r, a, b, id } of tree) {
    const ds = tableDs.get(a.table);
    const toList = [r.to].flat();
    const pairs = [r.from].flat().map((f, k) => [fields.get(f), fields.get(toList[k])]);
    const [fa, fb] = pairs[0];
    // the second end point is the unique (one) side
    const flip = r.cardinality === 'one_to_many';
    const [x, y] = flip ? [fb, fa] : [fa, fb];
    const rel = { from: x, to: y, fromObj: ds.tables.find((o) => o.pbi === x.table).objectId, toObj: ds.tables.find((o) => o.pbi === y.table).objectId };
    ds.rels.push(rel);
    const oriented = pairs.map(([p, q]) => (flip ? [q, p] : [p, q]));
    if (pairs.length > 1) multiClause.push({ rel, pairs: oriented });
    if (r.cardinality === 'many_to_many') warn(`relationship ${r.from} → ${r.to} is many-to-many: Tableau evaluates each table at its native grain; verify totals with parity`);
    relStatus.set(id, ['built', oriented.map(([p, q]) => `${br(p.local)} = ${br(q.local)}`).join(' AND ')]);
  }
  for (const r of summary.relationships) {
    const id = `rel:${r.from}->${r.to}`; const [st, note] = relStatus.get(id);
    if (st !== 'built') gap('relationship', `${r.from} → ${r.to}: ${note}`);
    item(id, 'relationship', st, st === 'built' ? `${r.from} ↔ ${r.to}` : '', st === 'built' ? note : null, st === 'built' ? undefined : note);
  }
  for (const t of summary.tables) {
    const { problem, t: tt } = tables.get(t.name);
    if (problem) { gap('connection', `${t.name}: ${problem}`, { table: t.name }); warn(`${t.name}: ${problem}`); }
    item(tt.id, 'table', problem ? 'adapted' : 'built', `${tableDs.get(t.name).caption} / ${t.name}`, null, problem || undefined);
  }
  if (datasources.length > 1) warn(`the tables form ${datasources.length} unrelated groups, so the workbook has ${datasources.length} datasources; a metric or visual mixing them needs data blending (reported as a gap)`);

  const calcName = (ds, base) => {
    let i = ds.calcs.length + 1; let n;
    do { n = `Calculation_${hash(`${ds.name}|${base}|${i}`, 16).replace(/[A-F]/g, (x) => String(x.charCodeAt(0) % 10))}`; i++; } while (ds.usedLocals.has(n.toLowerCase()));
    ds.usedLocals.add(n.toLowerCase());
    return n;
  };
  const firstDs = datasources[0];

  // ------------------------------------------------------------------ parameters
  const params = new Map(); // name -> tableau param
  const tparams = [];
  for (const p of summary.parameters || []) {
    const datatype = { text: 'string', integer: 'integer', number: 'real', date: 'date', boolean: 'boolean' }[p.type] || 'real';
    const a = p.allowed || {};
    const tp = { name: `Parameter ${tparams.length + 1}`, caption: p.name, datatype, value: p.default ?? (a.kind === 'list' ? a.values?.[0] : a.min) ?? (datatype === 'string' ? '' : 0) };
    if (a.kind === 'range') Object.assign(tp, { domain: 'range', min: a.min, max: a.max, step: a.step || 1 });
    else if (a.kind === 'list' && a.values?.length) Object.assign(tp, { domain: 'list', members: a.values });
    else Object.assign(tp, { domain: 'any', members: [] }); // free entry: ATA's sheet writer lists members for every parameter a view uses, so give it none (the empty element is removed below)
    tparams.push(tp);
    params.set(p.name, tp);
    item(p.id, 'parameter', 'built', `[Parameters].[${tp.caption}]`, `${tp.domain}${tp.domain === 'range' ? ` ${tp.min}..${tp.max} step ${tp.step}` : tp.domain === 'list' ? ` ${tp.members.length} values` : ''}`);
  }

  // ------------------------------------------------------------------ calculated fields + metrics, in dependency order
  const metricByName = new Map(summary.metrics.map((m) => [m.name, m]));
  const calcByName = new Map(summary.calculated_fields.map((c) => [c.name, c]));
  const built = new Map(); // 'metric:X' / 'T.C' -> { f, dt, ds, local, tc, rowForm, simple }
  const keyOf = (x) => (x.table ? `${x.table}.${x.name}` : `metric:${x.name}`);
  const depsOf = (x) => [x.formula, ...(x.filters || [])].filter(Boolean).flatMap((s) => { try { return refsOf(parse(s)).filter((r) => r.t === 'ref').map((r) => (r.name.startsWith('field:') ? keyOf(calcByName.get(r.name.slice(6)) || {}) : r.name)); } catch { return []; } });
  const all = order([...summary.calculated_fields, ...summary.metrics], keyOf, depsOf);

  const env = (home) => ({
    field: (ref) => {
      if (ref.startsWith('field:')) { const c = calcByName.get(ref.slice(6)); return c ? env(home).field(`${c.table}.${c.name}`) : null; }
      const f = fields.get(ref);
      if (f) return f;
      if (summary.calculated_fields.some((c) => `${c.table}.${c.name}` === ref)) throw new TranslationGap(`calculated field ${ref} has no Tableau translation`);
      return null;
    },
    param: (n) => {
      const p = params.get(n);
      if (!p) throw new TranslationGap(`parameter ${n} is not built`);
      return { f: `[Parameters].${br(p.name)}`, dt: DT[p.datatype] };
    },
    metric: (n, ctx) => {
      const m = metricByName.get(n);
      const b = built.get(`metric:${n}`);
      if (!m) throw new TranslationGap(`unknown metric ${n}`);
      // under this metric's own filters / time window, a referenced metric is inlined so the conditions reach its aggregates
      if (ctx.conds.length) {
        if (!b?.simple) throw new TranslationGap(`metric ${n} has a level of detail, window or period, so the filters can't be pushed into it`);
        const inner = new TableauFormula(env(m.home_table || home), { ...ctx, conds: [...ctx.conds, ...b.conds] });
        const r = inner.emit(parse(m.formula));
        ctx.notes.push(...inner.ctx.notes.filter((x) => !ctx.notes.includes(x)));
        return { f: r.lit ? r.f : `(${unparen(r.f)})`, dt: r.dt, ds: b.ds };
      }
      if (!b || b.placeholder) throw new TranslationGap(`metric ${n} has no Tableau translation`);
      return { f: br(b.local), dt: b.dt, ds: b.ds, tc: b.tc, rowForm: b.rowForm };
    },
    rowCount: (ctx) => {
      const t = home && tables.get(home) ? home : null;
      if (!t) throw new TranslationGap('COUNT(*) needs the metric\'s home table');
      const k = rowKey(t);
      if (!k) throw new TranslationGap(`COUNT(*) on ${t}: the table has no column to count`);
      if (!k.exact) ctx.notes.push(`counting ${t} rows counts non-NULL ${k.f.caption} values`);
      ctx.ds.add(k.f.ds);
      return { f: br(k.f.local) };
    },
  });
  const rowKey = (t) => {
    const one = summary.relationships.filter((r) => r.active !== false && typeof r.to === 'string' && r.to.startsWith(`${t}.`)).map((r) => fields.get(r.to)).find(Boolean);
    if (one) return { f: one, exact: true };
    const cols = tables.get(t).t.columns;
    const id = cols.find((c) => /(^|[\s_])(id|key)$/i.test(c.name) || /(Id|Key)$/.test(c.name)) || cols[0];
    return id ? { f: fields.get(`${t}.${id.name}`), exact: false } : null;
  };

  const placeholderFormula = (why, text) => `// UNTRANSLATED (${String(why).replace(/\n/g, ' ')}):\n${String(text || '').split('\n').map((l) => `// ${l}`).join('\n')}\nNULL`;
  // captions are unique in a datasource, whatever the case ("Target" the metric next to the TARGET column -> "Target (metric)")
  const captionFor = (ds, caption, kind) => {
    const taken = new Set([...ds.tables.flatMap((o) => o.columns.map((f) => f.caption)), ...ds.calcs.map((c) => c.caption)].map((x) => String(x).toLowerCase()));
    if (!taken.has(String(caption).toLowerCase())) return caption;
    const base = `${caption} (${kind === 'measure' ? 'metric' : 'field'})`; let n = base; let i = 2;
    while (taken.has(n.toLowerCase())) n = `${base.slice(0, -1)} ${i++})`;
    return n;
  };
  const addCalc = (ds, base, def) => { const local = calcName(ds, base); const c = { ds, local, ...def, caption: captionFor(ds, def.caption, def.kind) }; ds.calcs.push(c); return c; };

  const buildCalcField = (c) => {
    const key = `${c.table}.${c.name}`;
    const ds = tableDs.get(c.table) || firstDs;
    let status = c.confidence === 'exact' ? 'built' : 'adapted'; let note = c.notes; let formula; let dt = DT[TYPE[c.type]] || 'string';
    try {
      if (!c.formula) throw new TranslationGap(`unresolved: ${c.source_expression}`);
      const ctx = { mode: 'row', dialect, notes: [] };
      const fx = new TableauFormula(env(c.table), ctx);
      const r = fx.emit(parse(c.formula));
      if ([...fx.ctx.ds].some((d) => d !== ds)) throw new TranslationGap('reads fields from an unrelated table group (needs data blending)');
      if ([...fx.ctx.ds].length && !fx.ctx.ds.has(ds)) throw new TranslationGap('reads fields from another datasource');
      formula = unparen(r.f); dt = r.dt || dt;
      if (fx.ctx.notes.length) { note = [note, ...fx.ctx.notes].filter(Boolean).join('; '); if (status === 'built') status = 'adapted'; }
    } catch (e) {
      if (!(e instanceof TranslationGap)) throw e;
      status = 'placeholder'; note = e.message.startsWith('unresolved') ? e.message : `Tableau: ${e.message}`;
      formula = placeholderFormula(note, c.formula || c.source_expression);
      gap('calc', note, { table: c.table, field: c.name, formula: c.formula || c.source_expression });
    }
    const datatype = status === 'placeholder' ? TO_TYPE[DT[TYPE[c.type]] || 'string'] : TO_TYPE[dt] || 'string';
    const role = datatype === 'string' || datatype === 'boolean' ? { role: 'dimension', type: 'nominal' } : datatype === 'date' ? { role: 'dimension', type: 'ordinal' } : { role: 'dimension', type: 'ordinal' };
    const calc = addCalc(ds, `c|${key}`, { caption: c.name, datatype, ...role, formula, fmt: tableauFormat(c.format), hidden: !!c.hidden, description: c.english, kind: 'column', dt: DT[datatype] });
    if (status !== 'placeholder') fields.set(key, { ds, local: calc.local, caption: calc.caption, datatype, dt: DT[datatype], table: c.table, calc: true });
    built.set(key, { placeholder: status === 'placeholder' });
    item(c.id, 'calculated_field', status, `${ds.caption} / ${calc.caption}`, formula, note);
  };

  const buildMetric = (m) => {
    const key = `metric:${m.name}`;
    let status = m.confidence === 'exact' ? 'built' : 'adapted'; let note = m.notes; let formula; let dt = 'number'; let tc = null; let rowForm = null; let ds = null;
    const notes = [];
    const simple = !m.grain?.type || m.grain.type === 'view' ? !(m.grain?.ignore_filters_on?.length) && !m.window && !m.time_intelligence && !m.filter_tables?.length : false;
    let conds = [];
    try {
      if (!m.formula) throw new TranslationGap(`unresolved: ${m.source_expression}`);
      const home = m.home_table;
      // the metric's own filters (and period windows) become conditions inside every aggregate
      const ctx = { mode: 'measure', dialect, notes, conds: [], ds: new Set() };
      for (const fl of m.filters || []) {
        const fx = new TableauFormula(env(home), { mode: 'measure', dialect, notes, ds: ctx.ds });
        const r = fx.emit(parse(fl), { inAgg: true });
        if (r.agg) throw new TranslationGap(`metric filter reads an aggregate: ${fl}`);
        conds.push(P1(r.f));
      }
      const ti = m.time_intelligence;
      let tiConds = [];
      if (ti && ['ytd', 'qtd', 'mtd'].includes(ti.type)) {
        const d = fields.get(ti.date);
        if (!d) throw new TranslationGap(`period date ${ti.date} is not a table column`);
        const u = { ytd: 'year', qtd: 'quarter', mtd: 'month' }[ti.type];
        const last = `{FIXED : MAX(${br(d.local)})}`;
        tiConds = [`${br(d.local)} >= DATETRUNC('${u}', ${last})`, `${br(d.local)} <= ${last}`];
        notes.push(`${ti.type.toUpperCase()} as of the latest ${d.caption} in the data (Tableau has no date-table time intelligence; for a running ${u}-to-date along the view use a RUNNING_SUM table calc restarting every ${u})`);
        ctx.ds.add(d.ds);
      }
      ctx.conds = [...conds, ...tiConds];
      const fx = new TableauFormula(env(home), ctx);
      const r = fx.emit(parse(m.formula));
      if (!r.agg && !r.lit) throw new TranslationGap('a row-level field used as a metric (no aggregate)');
      tc = ctx.tc || null;
      let f = unparen(r.f); dt = r.dt || 'number';
      if (m.filter_tables?.length) notes.push(`counts every row, not only rows related to ${m.filter_tables.join(', ')} (Tableau relationships only drop unmatched rows when a field of that table is on the sheet)`);
      // level of detail
      const g = m.grain || {};
      const dimsOf = (list) => (list || []).map((x) => { const d = fields.get(x); if (!d) throw new TranslationGap(`grain dimension ${x} is not a table column`); ctx.ds.add(d.ds); return br(d.local); });
      const ignore = g.ignore_filters_on || [];
      if (tc && (g.type && g.type !== 'view' || ignore.length)) throw new TranslationGap('a level of detail over a table calculation');
      let lod = null;
      if (g.type === 'include') {
        const outer = OUTER[g.aggregate || 'sum'];
        if (!outer) throw new TranslationGap(`include grain with aggregate ${g.aggregate}`);
        f = `${outer}({INCLUDE ${dimsOf(g.dimensions).join(', ')} : ${f}})`;
      } else if (g.type === 'fixed') {
        if (g.keep_selections && !(g.dimensions || []).length) {
          f = `TOTAL(${f})`; tc = { kind: 'total', addressing: [] };
          notes.push('total over the current selections: a TOTAL() table calc, computed across the whole sheet');
        } else {
          lod = `{FIXED ${dimsOf(g.dimensions).join(', ')} : ${f}}`.replace('{FIXED  :', '{FIXED :');
          if (g.keep_selections) notes.push('fixed level of detail that keeps the report selections: add the sheet filters to context so the FIXED calc sees them');
        }
      } else if (g.type === 'exclude') {
        lod = `{EXCLUDE ${dimsOf(g.dimensions).join(', ')} : ${f}}`;
        notes.push('EXCLUDE removes the dimensions from the view grain, but sheet filters on them still apply (make them context filters to ignore them)');
      }
      if (!lod && ignore.includes('*') && g.type !== 'fixed') lod = `{FIXED : ${f}}`;
      else if (!lod && ignore.length && !g.type?.match(/fixed|include/)) {
        const cols = ignore.filter((x) => x !== '*');
        lod = `{EXCLUDE ${dimsOf(cols).join(', ')} : ${f}}`;
        notes.push(`ignores the report filters on ${cols.join(', ')}: EXCLUDE drops them from the view grain; sheet filters on them still apply unless they are context filters`);
      }
      if (lod) {
        if (ignore.includes('*') || g.type === 'fixed') notes.push('FIXED ignores sheet filters except context and data source filters');
        rowForm = lod; f = `MIN(${lod})`;
      }
      // windows (table calculations, addressed along order_by on the sheet)
      const w = m.window;
      const period = ti && !['ytd', 'qtd', 'mtd'].includes(ti.type) ? ti : null;
      if (w || period) {
        if (lod) rowForm = null;
        const along = w ? w.order_by || [] : [period.date];
        const addr = along.map((x) => { const s = splitRef(x); if (!s || !fields.get(x)) throw new TranslationGap(`window ordered by ${x}, not a table column`); return { table: s.table, column: s.column }; });
        if (w) {
          switch (w.type) {
            case 'running_total': f = `RUNNING_SUM(${f})`; break;
            case 'rank': case 'dense_rank': f = `${w.type === 'rank' ? 'RANK' : 'RANK_DENSE'}(${f}, '${w.direction === 'asc' ? 'asc' : 'desc'}')`; break;
            case 'percent_of_total': f = `${P1(f)} / TOTAL(${f})`; break;
            case 'moving_average': { const fr = w.frame || {}; f = `WINDOW_AVG(${f}, -${fr.preceding ?? 0}, ${fr.following ?? 0})`; break; }
            case 'lookup': f = `LOOKUP(${f}, ${w.offset ?? -1})`; break;
            case 'difference': f = `${P1(f)} - LOOKUP(${f}, -1)`; break;
            default: throw new TranslationGap(`window ${w.type}`);
          }
          if (w.partition_by?.length) notes.push(`table calculation restarts for every ${w.partition_by.join(', ')}: keep those on the sheet and compute along ${along.join(', ') || 'the table'}`);
          else notes.push(`table calculation computed along ${along.join(', ') || 'the table (across)'}`);
        } else {
          const n = (period.unit === 'week' ? 7 : 1) * (period.n || 1);
          switch (period.type) {
            case 'prior_year': f = `LOOKUP(${f}, -1)`; notes.push(`prior year: LOOKUP(-1) along ${period.date}; the sheet must show ${period.date} by year`); break;
            case 'prior_period': f = `LOOKUP(${f}, -${period.n || 1})`; notes.push(`prior ${period.unit}: LOOKUP along ${period.date} at ${period.unit} level on the sheet`); break;
            case 'rolling': f = `WINDOW_SUM(${f}, -${(period.n || 1) - 1}, 0)`; notes.push(`rolling ${period.n} ${period.unit}(s): WINDOW_SUM along ${period.date} at ${period.unit} level on the sheet`); break;
            default: throw new TranslationGap(`time intelligence ${period.type}`);
          }
          void n;
        }
        tc = { kind: w ? w.type : period.type, addressing: addr };
      }
      formula = f;
      const dss = [...ctx.ds];
      if (new Set(dss).size > 1) throw new TranslationGap('reads fields from unrelated table groups (needs data blending)');
      ds = dss[0] || tableDs.get(home) || firstDs;
      if (notes.length && status === 'built') status = 'adapted';
      if (notes.length) note = [note, ...notes].filter(Boolean).join('; ');
    } catch (e) {
      if (!(e instanceof TranslationGap)) throw e;
      status = 'placeholder'; note = e.message.startsWith('unresolved') ? e.message : `Tableau: ${e.message}`;
      formula = placeholderFormula(note, m.formula || m.source_expression); tc = null; rowForm = null;
      ds = tableDs.get(m.home_table) || firstDs;
      gap('calc', note, { table: m.home_table, field: m.name, formula: m.formula || m.source_expression });
    }
    if (!ds) { item(m.id, 'metric', 'skipped', '', null, 'no table to hold it'); return; }
    const datatype = status === 'placeholder' ? 'real' : TO_TYPE[dt] || 'real';
    const calc = addCalc(ds, `m|${m.name}`, { caption: m.name, datatype, role: 'measure', type: datatype === 'string' || datatype === 'boolean' ? 'nominal' : 'quantitative', formula, fmt: tableauFormat(m.format), hidden: !!m.hidden, description: m.english, kind: 'measure', dt: DT[datatype] });
    built.set(key, { placeholder: status === 'placeholder', local: calc.local, ds, dt: DT[datatype], tc, rowForm, simple: simple && status !== 'placeholder', conds });
    item(m.id, 'metric', status, `${ds.caption} / ${calc.caption}`, formula, note);
  };
  for (const x of all) (x.table ? buildCalcField(x) : buildMetric(x));

  // ------------------------------------------------------------------ security
  for (const s of summary.security || []) {
    const ds = (s.applies_to || []).map((t) => tableDs.get(t)).find(Boolean) || firstDs;
    try {
      if (!s.rule) throw new TranslationGap('no neutral rule');
      const ctx = { mode: 'row', dialect, notes: [] };
      const fx = new TableauFormula(env((s.applies_to || [])[0]), ctx);
      const r = fx.emit(parse(s.rule));
      const c = addCalc(ds, `sec|${s.rule}`, { caption: `Security: ${s.source_ref || s.english}`.slice(0, 100), datatype: 'boolean', role: 'dimension', type: 'nominal', formula: unparen(r.f), hidden: true, description: s.english, kind: 'column' });
      ds.filters.push(el('filter', { class: 'categorical', column: br(c.local) }, [el('groupfilter', { function: 'member', level: br(c.local), member: 'true', 'user:ui-domain': 'database', 'user:ui-enumeration': 'inclusive', 'user:ui-marker': 'enumerate' })]));
      item(s.id || 'security', 'security', 'adapted', `${ds.caption} data source filter`, unparen(r.f), ['a data source filter on a USERNAME() calc (a user filter; publish with it so viewers cannot edit it)', ...ctx.notes].join('; '));
    } catch (e) {
      if (!(e instanceof TranslationGap)) throw e;
      item(s.id || 'security', 'security', 'skipped', '', null, `${s.english} (${e.message})`);
      gap('security', `${s.english}: ${e.message} — recreate it as a Tableau user filter / entitlement table`);
    }
  }

  // ------------------------------------------------------------------ pages, visuals, filters (ATA's SheetBuilder)
  for (const ds of datasources) {
    ds.byLocal = new Map();
    for (const o of ds.tables) for (const f of o.columns) ds.byLocal.set(f.local, f);
    for (const c of ds.calcs) ds.byLocal.set(c.local, c);
  }
  const metricRef = new Map(); // name -> SheetBuilder measure state
  for (const m of summary.metrics) {
    const b = built.get(`metric:${m.name}`);
    if (b && !b.placeholder) metricRef.set(m.name, { state: 'done', ds: b.ds, local: b.local, dt: b.dt === 'bool' ? 'bool' : b.dt, tableCalc: b.tc });
  }
  const ct = {
    columns: new Map(),
    measures: new Map(summary.metrics.map((m) => [m.name, metricRef.get(m.name) || { dt: 'number' }])),
    measure: (n) => { const m = metricRef.get(n); if (!m) throw new TranslationGap(built.has(`metric:${n}`) ? 'it is a placeholder' : 'unknown metric'); return m; },
  };
  const filterById = new Map((summary.filters || []).map((f) => [f.id, f]));
  const conditionCalc = new Map(); // filter id -> boolean calc field
  const vfield = (ref) => {
    if (!ref) return null;
    if (ref.startsWith('metric:')) return { kind: 'measure', name: ref.slice(7) };
    if (ref.startsWith('field:')) { const c = calcByName.get(ref.slice(6)); return c ? { kind: 'column', table: c.table, name: c.name } : null; }
    const s = splitRef(ref);
    return s ? { kind: 'column', table: s.table, name: s.column } : null;
  };
  // a numeric column where a measure goes is summed (Tableau's default aggregation)
  const asMeasure = (ref) => { const f = vfield(ref); if (f?.kind === 'column' && ['number'].includes(fields.get(ref)?.dt)) return { kind: 'aggregation', func: 0, table: f.table, name: f.name }; return f; };
  const conditionFilter = (fl) => {
    // a fixed condition (no picked values): a boolean calc, kept on TRUE
    if (conditionCalc.has(fl.id)) return conditionCalc.get(fl.id);
    let out = null;
    try {
      const fx = new TableauFormula(env(null), { mode: 'row', dialect, notes: [] });
      const r = fx.emit(parse(fl.condition));
      const ds = [...fx.ctx.ds][0];
      if (!ds || fx.ctx.ds.size > 1) throw new TranslationGap('condition over unrelated tables');
      const c = addCalc(ds, `flt|${fl.id}`, { caption: `Filter: ${fl.english || fl.condition}`.slice(0, 100), datatype: 'boolean', role: 'dimension', type: 'nominal', formula: unparen(r.f), hidden: true, description: fl.english, kind: 'column' });
      ds.byLocal.set(c.local, c);
      const key = `__filter__.${fl.id}`;
      fields.set(key, { ds, local: c.local, caption: c.caption, datatype: 'boolean', dt: 'bool' });
      out = { field: { kind: 'column', table: '__filter__', name: fl.id }, include: [true], expr: unparen(r.f) };
    } catch (e) {
      if (!(e instanceof TranslationGap)) throw e;
      out = { error: e.message };
    }
    conditionCalc.set(fl.id, out);
    return out;
  };
  const filterSpec = (fl) => {
    const f = vfield(fl.field);
    if (fl.values?.length && f?.kind === 'column') return { field: f, [fl.exclude ? 'exclude' : 'include']: fl.values };
    if (fl.condition) return conditionFilter(fl);
    return null;
  };
  const filterStatus = new Map();
  const pages = []; const pageOf = new Map(); const visualMeta = new Map();
  for (const p of summary.pages) {
    const visuals = []; let bottom = 0;
    for (const v of p.visuals) {
      const pos = v.position || { col: 0, row: bottom, width: 6, height: 6 };
      bottom = Math.max(bottom, pos.row + pos.height);
      const type = KIND[v.kind] || 'tableEx';
      const f = v.fields || {};
      const D = (list) => (list || []).map(vfield).filter(Boolean);
      const M = (list) => (list || []).map(asMeasure).filter(Boolean);
      let roles;
      switch (v.kind) {
        case 'bar': case 'stacked_bar': case 'column': case 'stacked_column': case 'line': case 'area': case 'combo': case 'funnel': case 'waterfall':
          roles = { Category: D(f.x), Series: D(f.color), Y: M(f.y), Tooltips: M(f.tooltip) }; break;
        case 'pie': case 'donut': roles = { Category: D(f.x?.length ? f.x : f.color), Y: M(f.y?.length ? f.y : f.values) }; break;
        case 'scatter': roles = { X: M(f.x), Y: M(f.y), Size: M(f.size), Details: D(f.detail), Series: D(f.color) }; break;
        case 'treemap': roles = { Group: D(f.x?.length ? f.x : f.color), Details: D(f.detail), Values: M(f.y?.length ? f.y : f.values) }; break;
        case 'kpi': case 'gauge': roles = { Values: M(f.values?.length ? f.values : f.y) }; break;
        case 'pivot': roles = { Rows: D(f.rows), Columns: D(f.columns), Values: M(f.values) }; break;
        case 'map_point': case 'map_filled': roles = { Category: D(f.x?.length ? f.x : f.detail), Values: M(f.y?.length ? f.y : f.size) }; break;
        case 'filter_control': roles = { Values: D(f.values?.length ? f.values : f.x) }; break;
        case 'text': roles = {}; break;
        default: {
          // table and anything else: every field as a column (measures summed)
          const list = [...(f.values || []), ...(f.rows || []), ...(f.x || []), ...(f.color || []), ...(f.columns || []), ...(f.y || [])];
          roles = { Values: [...new Set(list)].map((r) => (r.startsWith('metric:') ? vfield(r) : vfield(r))).filter(Boolean) };
        }
      }
      const vfilters = [];
      for (const id of v.filters || []) {
        const fl = filterById.get(id);
        if (!fl || fl.scope !== 'visual') continue;
        const spec = filterSpec(fl);
        if (spec && !spec.error) { vfilters.push(spec); filterStatus.set(fl.id, ['built', 'sheet filter']); } else filterStatus.set(fl.id, ['skipped', spec?.error || 'no picked values or condition to apply']);
      }
      if (v.top_n?.n) {
        const by = vfield(v.top_n.by); const fld = vfield(v.top_n.field || (f.x || [])[0]);
        if (fld?.kind === 'column' && by) vfilters.push({ field: fld, topN: { n: v.top_n.n, desc: true, by: by.kind === 'measure' ? by : { ...by, kind: 'aggregation', func: 0 } } });
      }
      const sv = {
        id: v.id, type: v.kind === 'filter_control' ? 'slicer' : type, title: v.title || '', text: v.text,
        x: Math.round((pos.col / 12) * PAGE_W), y: pos.row * ROW_H, w: Math.round((pos.width / 12) * PAGE_W), h: pos.height * ROW_H,
        roles, filters: vfilters, sort: v.sort?.length ? v.sort.map((s) => ({ field: { name: s.by }, desc: s.direction !== 'asc' })) : undefined,
      };
      if (!KIND[v.kind] && !['table', 'heatmap', 'histogram'].includes(v.kind)) { visualMeta.set(v.id, { skip: `${v.kind} has no Tableau equivalent` }); continue; }
      if (v.kind === 'percent' || v.format?.percent) sv.type = { bar: 'hundredPercentStackedBarChart', stacked_bar: 'hundredPercentStackedBarChart', column: 'hundredPercentStackedColumnChart', stacked_column: 'hundredPercentStackedColumnChart' }[v.kind] || sv.type;
      visuals.push(sv); visualMeta.set(v.id, { page: p.name, kind: v.kind });
    }
    // page / global filters: picked values or a fixed condition on every sheet of the page; user-driven ones need a control
    const pfilters = [];
    for (const fl of summary.filters || []) {
      if (fl.scope === 'visual') continue;
      if (fl.scope === 'page' && !(fl.applies_to || []).includes(p.id)) continue;
      const spec = filterSpec(fl);
      if (spec?.error) { filterStatus.set(fl.id, ['skipped', spec.error]); continue; }
      if (spec) { pfilters.push(spec); filterStatus.set(fl.id, ['built', fl.scope === 'global' ? 'sheet filter on every page' : 'sheet filter on the page']); continue; }
      const control = p.visuals.find((v) => v.kind === 'filter_control' && ((v.filters || []).includes(fl.id) || (v.fields?.values || [])[0] === fl.field));
      if (!filterStatus.has(fl.id) || filterStatus.get(fl.id)[0] !== 'built') filterStatus.set(fl.id, control ? ['built', 'filter card'] : ['adapted', 'no filter control on the page: show the field\'s filter card on the dashboard']);
    }
    const height = Math.max(bottom * ROW_H, 400);
    const page = { name: p.name, width: PAGE_W, height, visuals, filters: pfilters };
    pages.push(page); pageOf.set(p.id, page);
  }

  const tm = {
    pbi: { name, report: { pages } },
    params: tparams, paramByColumn: new Map(), skippedTables: new Set(), datasources,
    key: (t, c) => `${t}.${c}`,
    field: (t, c) => fields.get(`${t}.${c}`) || null,
  };
  const sb = new SheetBuilder(tm, ct, {}).build();
  gaps.push(...sb.gaps.map((g) => ({ ...g, kind: g.kind === 'slicer' ? 'filter' : g.kind })));
  sb.warnings.forEach(warn);

  // visual statuses
  const sheetByVisual = new Map(sb.worksheets.map((w) => [w.visualId, w]));
  const dashByPage = new Map(sb.dashboards.map((d) => [d.page, d]));
  for (const p of summary.pages) {
    for (const v of p.visuals) {
      const meta = visualMeta.get(v.id);
      if (meta?.skip) { item(v.id, 'visual', 'skipped', '', null, meta.skip); gap('visual', `${p.name} / ${v.title || v.kind}: ${meta.skip}`, { page: p.name }); continue; }
      if (v.kind === 'text') { item(v.id, 'visual', v.text?.trim() ? 'built' : 'skipped', v.text?.trim() ? `${p.name} / text` : '', null, v.text?.trim() ? undefined : 'empty text'); continue; }
      if (v.kind === 'filter_control') {
        const fld = vfield((v.fields?.values || v.fields?.x || [])[0]);
        const f = fld && tm.field(fld.table, fld.name);
        const d = dashByPage.get(p.name);
        const zones = d ? JSON.stringify(d.node) : '';
        const ok = f && d && zones.includes(`:${f.local.replace(/\]/g, ']]')}:`) && zones.includes('"type-v2":"filter"');
        item(v.id, 'visual', ok ? 'built' : 'skipped', ok ? `${p.name} / filter card ${fld.name}` : '', null, ok ? undefined : 'the filter card has no sheet on the page to filter');
        continue;
      }
      const ws = sheetByVisual.get(v.id);
      if (!ws) { item(v.id, 'visual', 'skipped', '', null, sb.gaps.filter((g) => g.page === p.name && g.detail.includes(v.title || '\u0000')).map((g) => g.detail).join('; ') || 'no field converted'); continue; }
      const adapted = !EXACT.has(v.kind) || sb.warnings.some((w) => w.startsWith(`${p.name} / ${ws.name}:`) && !/visual sort/.test(w));
      item(v.id, 'visual', adapted ? 'adapted' : 'built', `${ws.name} (${ws.spec.mark})`, null, adapted ? (sb.warnings.filter((w) => w.startsWith(`${p.name} / ${ws.name}:`)).map((w) => w.split(': ').slice(1).join(': ')).join('; ') || `${v.kind} drawn as a ${ws.spec.mark} mark`) : undefined);
    }
  }
  for (const fl of summary.filters || []) {
    const [st, note] = filterStatus.get(fl.id) || ['skipped', 'not on any built page'];
    if (st === 'skipped') gap('filter', `${fl.english || fl.field}: ${note}`);
    item(fl.id, 'filter', st, st === 'skipped' ? '' : note, fl.condition || undefined, st === 'built' ? undefined : note);
  }
  // interactions: selecting marks filters the other sheets of the dashboard
  const actions = [];
  for (const i of summary.interactions || []) {
    if (i.kind === 'cross_filter' && sb.dashboards.length) {
      for (const d of sb.dashboards) actions.push(el('action', { caption: `Filter (${d.name})`, name: `[Action_${hash(`cf|${d.name}`, 12)}]` }, [
        el('activation', { 'auto-clear': 'true', type: 'on-select' }),
        el('source', { dashboard: d.name, type: 'sheet' }),
        el('command', { command: 'tsc:tsl-filter' }, [el('param', { name: 'special-fields', value: 'all' }), el('param', { name: 'target', value: d.name })]),
      ]));
      item(`int:${i.kind}`, 'interaction', 'built', 'dashboard filter actions (select)');
    } else {
      item(`int:${i.kind}`, 'interaction', 'skipped', '', null, i.kind === 'cross_filter' ? 'no dashboard' : `${i.kind}: add it as a dashboard action by hand`);
      if (i.kind !== 'cross_filter') gap('interaction', `${i.english || i.kind}: add it as a dashboard action by hand`);
    }
  }

  // ------------------------------------------------------------------ the workbook
  const sheets = sb.worksheets.map((ws) => sb.worksheetEl(ws));
  if (!sheets.length && datasources.length) {
    const ds = datasources[0];
    sheets.push(el('worksheet', { name: 'Sheet 1' }, [el('table', {}, [
      el('view', {}, [el('datasources', {}, [el('datasource', { caption: ds.caption, name: ds.name })]), el('aggregation', { value: 'true' })]),
      el('style'), el('panes', {}, [el('pane', {}, [el('view', {}, [el('breakdown', { value: 'auto' })]), el('mark', { class: 'Automatic' })])]), el('rows'), el('cols'),
    ])]));
  }
  const sheetNames = sb.worksheets.length ? sb.worksheets.map((w) => w.name) : sheets.length ? ['Sheet 1'] : [];
  const dsEls = datasources.map((ds) => {
    const node = datasourceEl(ds);
    // data source filters (security) go after the columns, before <layout>
    if (ds.filters.length) { const at = node.children.findIndex((c) => c.name === 'layout'); node.children.splice(at < 0 ? node.children.length : at, 0, ...ds.filters); }
    return node;
  });
  const wb = el('workbook', { locale: 'en_US', 'original-version': '18.1', version: '18.1', 'xmlns:user': 'http://www.tableausoftware.com/xml/user' }, [
    el('document-format-change-manifest', {}, MANIFEST.map((n) => el(n))),
    el('preferences'),
    el('datasources', {}, [tparams.length ? el('datasource', { hasconnection: 'false', inline: 'true', name: 'Parameters', version: '18.1' }, tparams.map(paramEl)) : null, ...dsEls]),
    actions.length ? el('actions', {}, actions) : null,
    sheets.length ? el('worksheets', {}, sheets) : null,
    sb.dashboards.length ? el('dashboards', {}, sb.dashboards.map((d) => d.node)) : null,
    el('windows', { 'source-height': '30' }, [
      ...sheetNames.map((n) => el('window', { class: 'worksheet', name: n })),
      ...sb.dashboards.map((d, i) => el('window', { class: 'dashboard', maximized: i === 0 ? 'true' : undefined, name: d.name })),
    ]),
  ]);
  const file = `${safe(name)}.twb`;
  let xml = render(wb).replace(/\s*<members \/>/g, ''); // a free-entry parameter has no member list
  const reEsc = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const clause = (p, q) => el('expression', { op: '=' }, [el('expression', { op: br(p.local) }), el('expression', { op: br(q.local) })]);
  for (const { rel, pairs } of multiClause) {
    // the clause ATA's tds wrote for the first pair, found next to this relationship's first end point
    const first = reEsc(render(clause(rel.from, rel.to)).trim()).replace(/\s*\n\s*/g, '\\s*');
    const re = new RegExp(`${first}(\\s*<first-end-point object-id='${reEsc(rel.fromObj)}')`);
    xml = xml.replace(re, (_, tail) => render(el('expression', { op: 'AND' }, pairs.map(([p, q]) => clause(p, q)))).trim() + tail);
  }
  const twb = `<?xml version='1.0' encoding='utf-8' ?>\n\n<!-- generated by BI Migrator's compiler from the BI summary of '${String(name).replace(/--/g, '- -')}' -->\n${xml}\n`;

  const parityPlan = (summary.parity_checks || []).map((pc) => {
    const b = built.get(`metric:${pc.metric}`);
    const ws = pc.source_ref && sheetByVisual.get(pc.source_ref);
    return { id: pc.id, title: pc.english, metric: pc.metric, calc: b?.local, by: pc.by || [], worksheet: ws?.name, expected: pc.expected };
  });
  const measures = summary.metrics.filter((m) => built.get(`metric:${m.name}`) && !built.get(`metric:${m.name}`).placeholder).length;
  const res = {
    name: safe(name), label: 'Tableau', entry: file, files: { [file]: twb }, gaps, warnings, parityPlan,
    summary: { tables: summary.tables.length, measures, relationships: tree.length, pages: sb.dashboards.length, visuals: sb.worksheets.length, datasources: datasources.length, parameters: tparams.length },
    nextSteps: [
      `Open build/${file} in Tableau Desktop and sign in to each data source (credentials are never carried over); check server, database and warehouse.`,
      'Fix every placeholder calc (it returns NULL; its formula keeps the neutral formula as // comments) and review the adapted items in write-report.md.',
      'Publish (Server → Publish Workbook) and run parity against the source (parity-plan.json).',
    ],
  };
  return { res, items };
}

// a Tableau parameter (range / list through ATA's paramColumnEl; free entry and dates written here)
function paramEl(p) {
  const lit = (v) => (p.datatype === 'string' ? tstr(v ?? '') : p.datatype === 'date' ? `#${String(v ?? '').slice(0, 10)}#` : String(v ?? 0));
  if (p.domain !== 'any' && p.datatype !== 'date') return paramColumnEl(p);
  const nominal = p.datatype === 'string' || p.datatype === 'boolean';
  return el('column', { caption: p.caption, datatype: p.datatype, name: br(p.name), 'param-domain-type': p.domain === 'any' ? 'any' : p.domain, role: 'measure', type: nominal ? 'nominal' : 'quantitative', value: lit(p.value) }, [
    el('calculation', { class: 'tableau', formula: lit(p.value) }),
    p.domain === 'range' ? el('range', { max: lit(p.max), min: lit(p.min) }) : p.domain === 'list' ? el('members', {}, p.members.map((m) => el('member', { value: lit(m) }))) : null,
  ]);
}

// where a table's rows come from -> { src: { kind: table | sql, schema, table, sql }, conn, problem }
function sourceOf(t, dsById) {
  const load = t.physical?.load?.length ? t.physical.load : [{ kind: 'warehouse', data_source: t.data_source, relation: t.physical?.sql ? { kind: 'sql', sql: t.physical.sql } : { kind: 'table', database: t.physical?.database, schema: t.physical?.schema, table: t.physical?.table } }];
  const placeholder = (problem) => ({ src: { kind: 'table', schema: t.physical?.schema, table: t.physical?.table || t.name }, conn: null, problem });
  const wh = load.filter((s) => s.kind === 'warehouse');
  if (wh.length === load.length) {
    const ds = dsById.get(wh[0].data_source) || (dsById.size === 1 ? [...dsById.values()][0] : null);
    if (!ds) return placeholder('the source names no connection: point this table at its warehouse table in Tableau (Data Source → Edit connection)');
    if (wh.length > 1) {
      if (!wh.every((s) => s.data_source === wh[0].data_source)) return placeholder('rows come from several connections: land them in one table first');
      const parts = wh.map((s) => (s.relation?.kind === 'sql' ? `SELECT * FROM (${s.relation.sql}) q` : `SELECT * FROM ${[s.relation?.schema, s.relation?.table].filter(Boolean).join('.')}`));
      return { src: { kind: 'sql', sql: parts.join('\nUNION ALL\n') }, conn: ds, problem: 'rows of several sources appended with custom SQL UNION ALL; check the columns line up' };
    }
    const rel = wh[0].relation || { kind: 'table' };
    if (wh[0].filter || wh[0].unpivot) return { src: rel.kind === 'sql' ? { kind: 'sql', sql: rel.sql } : { kind: 'table', schema: rel.schema, table: rel.table }, conn: ds, problem: `the load also ${wh[0].filter ? 'filters rows' : 'unpivots columns'}: add it as a data source filter / pivot in Tableau` };
    if (rel.kind === 'sql') return { src: { kind: 'sql', sql: rel.sql }, conn: ds };
    const conn = ds.connection || {};
    const dbDiffers = rel.database && (conn.dbname || ds.database) && String(rel.database).toLowerCase() !== String(conn.dbname || ds.database).toLowerCase();
    return { src: { kind: 'table', schema: rel.schema, table: rel.table || t.name }, conn: ds, ...(dbDiffers ? { problem: `the table is in database ${rel.database}, not the connection's ${conn.dbname || ds.database}: switch the database in Tableau` } : {}) };
  }
  if (load.length === 1 && load[0].kind === 'inline') return placeholder('inline data (typed into the source): land it in the warehouse or a CSV and connect it');
  if (load.length === 1 && load[0].kind === 'file') return placeholder(`file source ${load[0].connection?.filename || load[0].relation?.table || ''}: connect Tableau to the file (or land it in the warehouse)`);
  if (load.some((s) => s.kind === 'unreadable')) return placeholder(`${load.find((s) => s.kind === 'unreadable').path} can only be read by the source tool: land it in a warehouse first`);
  if (load.some((s) => s.kind === 'power_query' || s.kind === 'dax_table')) return placeholder('the source computes this table itself (no warehouse table or SQL): point it at a warehouse table or view in Tableau');
  return placeholder('no warehouse source');
}

function connectionOf(ds, conn) {
  const c0 = conn?.connection || {};
  const cls = CLASS[String(conn?.type || c0.class || '').toLowerCase()] || c0.class || conn?.type || 'genericodbc';
  const server = c0.server || conn?.host; const db = c0.dbname || conn?.database;
  const k = conn ? [cls, server, db, c0.warehouse, c0.httpPath].join('|') : 'placeholder';
  let c = ds.connections.find((x) => x.key === k);
  if (c) return c;
  const attrs = conn ? { class: cls, server, dbname: db, warehouse: c0.warehouse, port: c0.port ? String(c0.port) : PORTS[cls], schema: c0.schema || conn.schema } : { class: 'genericodbc', server: '' };
  if (cls === 'bigquery') { attrs.project = db; attrs.CATALOG = db; }
  if (cls === 'databricks') attrs['v-http-path'] = c0.httpPath;
  for (const key of Object.keys(attrs)) if (attrs[key] === undefined || attrs[key] === null) delete attrs[key];
  c = { key: k, name: `${conn ? cls : 'genericodbc'}.${hash(`${ds.name}|${k}`, 26).toLowerCase()}`, caption: conn ? server || cls : 'set the connection', attrs };
  ds.connections.push(c);
  return c;
}

// the summary's data source + BI Migrator's resolved details (connections.json), as the Power BI backend does
function withConnection(d, r) {
  if (!r || !r.complete) return d;
  const base = d.connection || {};
  const conn = {
    ...base,
    class: base.class || CLASS[r.type] || r.type,
    ...(r.host ? { server: r.host } : {}), ...(r.port ? { port: r.port } : {}), ...(r.database ? { dbname: r.database } : {}),
    ...(r.schema ? { schema: r.schema } : {}), ...(r.warehouse ? { warehouse: r.warehouse } : {}), ...(r.httpPath ? { httpPath: r.httpPath } : {}),
  };
  return { ...d, type: d.type || r.type, connection: conn, ...(r.host ? { host: r.host } : {}), ...(r.database ? { database: r.database } : {}) };
}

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

const P1 = (f) => (/^[\w.]+$|^\[[^\]]*\]$|^[A-Z_]+\(.*\)$/s.test(f) && balanced(f) ? f : `(${f})`);
function balanced(f) { let n = 0; for (const ch of f) { if (ch === '(') n++; else if (ch === ')') { n--; if (n < 0) return false; } } return n === 0; }
const safe = (s) => String(s).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim().slice(0, 100) || 'Tableau Migration';

// ${param:X} in table SQL -> the parameter's default (summary/sqlparams.mjs)
export const summaryToTableau = withSqlParams(summaryToTableauUnbound);
