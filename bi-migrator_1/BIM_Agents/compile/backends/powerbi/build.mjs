// bi-summary.json -> Power BI project (PBIP), deterministically.
//
// This is the `build/driver.mjs` that write-powerbi/refs/from-bi-summary.md asks the write
// agent to author on every run, written once: it reads any summary (whatever the source tool),
// translates neutral formulas with sqlexpr.mjs, wraps grain / filters / window in DAX per the
// table in from-bi-summary.md, and builds with PbiKit. It never sees the source tool.

import { PbiKit, daxCol, daxTable, daxStr } from '../../../write/write-powerbi/scripts/lib/powerbi/kit.mjs';
import { parseSql, toDax, refsOf, TranslationGap } from '../../../write/write-powerbi/scripts/lib/powerbi/sqlexpr.mjs';
import { partitionM, M_TYPE } from '../../../write/write-powerbi/scripts/lib/powerbi/mquery.mjs';
import { REF } from '../../core/validate.mjs';
import { withSqlParams } from '../../core/sqlparams.mjs';

const DATA_TYPE = { text: 'string', number: 'double', integer: 'int64', date: 'dateTime', timestamp: 'dateTime', boolean: 'boolean' };
const SQL_TY = { string: 'str', double: 'num', decimal: 'num', int64: 'int', dateTime: 'date', boolean: 'bool' };
const ITER = { sum: 'SUMX', avg: 'AVERAGEX', min: 'MINX', max: 'MAXX', median: 'MEDIANX' };
const pbiFormat = (f) => { if (!f) return undefined; const s = String(f).trim(); if (!s || /^#+$/.test(s)) return undefined; return s.replace(/\\?\$/g, '\\$'); };
const parse = (text) => parseSql(text, { refs: [REF] });

function summaryToPowerBiUnbound(summary, { name, connections } = {}) {
  const kit = new PbiKit('bi-migrator-compile');
  const items = [];
  const item = (id, kind, status, target_name, target_expression, note) => items.push({ id, kind, status, target_name, ...(target_expression ? { target_expression } : {}), ...(note ? { note } : {}) });
  const tableNames = new Map(); // summary table -> kit table
  const colNames = new Map();   // 'T.C' -> { table, column, dataType }
  const metricNames = new Map(); // summary metric -> { table, measure }
  const dsById = new Map((summary.data_sources || []).map((d) => [d.id, withConnection(d, connections?.[d.id])]));
  const dialect = summary.data_sources?.[0]?.type;
  const sorted = [...summary.tables].map((t) => t.name).sort((a, b) => b.length - a.length);

  // 'Orders.ORDER_DATE.autoCalendar.Year' -> table 'Orders' (longest table-name prefix wins)
  const splitRef = (ref) => {
    const t = sorted.find((n) => ref.startsWith(`${n}.`));
    return t ? { table: t, column: ref.slice(t.length + 1) } : null;
  };
  const col = (ref) => {
    const c = colNames.get(ref);
    if (!c) throw new TranslationGap(`unknown field ${ref}`);
    return c;
  };

  // ------------------------------------------------------------------ tables
  for (const t of summary.tables) {
    const columns = t.columns.map((c) => ({ name: c.name, dataType: DATA_TYPE[c.type] || 'string', sourceColumn: c.physical_name || c.name, hidden: c.hidden }));
    // a DAX-generated table (contract extension: Power BI date / series tables kept as DAX when no warehouse can generate them)
    const daxTableStep = t.physical?.load?.length === 1 && t.physical.load[0].kind === 'dax_table' ? t.physical.load[0] : null;
    const { m, problems } = daxTableStep ? { m: undefined, problems: [] } : mFor(t, columns, dsById);
    const kt = kit.addTable({ name: t.name, m, hidden: t.hidden, description: t.english, ...(daxTableStep ? { calc: daxTableStep.dax } : {}) });
    tableNames.set(t.name, kt.name);
    for (const c of columns) {
      const n = kit.addColumn(kt.name, { ...c, summarizeBy: 'none' });
      if (daxTableStep) Object.assign(kt.columns.find((x) => x.name === n), { type: 'calculatedTableColumn', sourceColumn: `[${c.sourceColumn}]`, isNameInferred: true });
      colNames.set(`${t.name}.${c.name}`, { table: kt.name, column: n, dataType: c.dataType });
    }
    for (const p of problems) kit.gap('connection', `${t.name}: ${p}`, { table: t.name });
    item(t.id, 'table', problems.length ? 'adapted' : 'built', kt.name, null, problems.join('; ') || undefined);
  }

  // ------------------------------------------------------------------ relationships
  for (const r of summary.relationships) {
    const fromList = [r.from].flat(); const toList = [r.to].flat();
    const a = splitRef(fromList[0]); const b = splitRef(toList[0]);
    const id = `rel:${r.from}->${r.to}`;
    if (!a || !b) { item(id, 'relationship', 'skipped', '', null, 'unknown table'); continue; }
    let fromCol = colNames.get(fromList[0])?.column || a.column; let toCol = colNames.get(toList[0])?.column || b.column;
    if (fromList.length > 1) {
      // a join on several columns: Power BI relationships take one column, so each side gets a hidden key that
      // concatenates them (what ATA's converters build)
      const keyOf = (list, table, other) => {
        const cs = list.map((x) => colNames.get(x));
        if (cs.some((c) => !c || c.table !== tableNames.get(table))) return null;
        return kit.addCalcColumn(tableNames.get(table), { name: `${other} key`, dax: cs.map((c) => daxCol(c.table, c.column)).join(' & "|" & '), hidden: true });
      };
      const fk = keyOf(fromList, a.table, b.table); const tk = keyOf(toList, b.table, a.table);
      if (!fk || !tk) { item(id, 'relationship', 'skipped', '', null, 'a key column is not a column of its table'); kit.gap('relationship', `${r.from} -> ${r.to}: a key column is not a column of its table`); continue; }
      fromCol = typeof fk === 'string' ? fk : fk.name; toCol = typeof tk === 'string' ? tk : tk.name;
    }
    const rel = kit.addRelationship({ from: [tableNames.get(a.table), fromCol], to: [tableNames.get(b.table), toCol], active: r.active !== false, bothDirections: r.cardinality === 'many_to_many' });
    item(id, 'relationship', rel ? (rel.isActive === false && r.active !== false ? 'adapted' : 'built') : 'skipped', rel ? `${rel.fromTable}[${rel.fromColumn}] -> ${rel.toTable}[${rel.toColumn}]` : '', null, rel?.isActive === false ? 'inactive' : undefined);
  }

  const pickHome = (tables) => {
    if (!tables.length) return null;
    if (tables.length === 1) return tables[0];
    const oneSide = (t) => kit.relationships.some((r) => r.toTable === t && tables.includes(r.fromTable) && r.isActive !== false);
    return tables.find((t) => !oneSide(t)) || tables[0];
  };
  const ctx = (mode, home) => ({
    mode, home, dialect, pickHome, reaches: (a, b) => kit.reaches(a, b), warn: (w) => kit.warn(w),
    resolve: (n) => {
      if (n.t !== 'ref') return null;
      if (n.name.startsWith('param:')) { const p = paramNames.get(n.name.slice(6)); if (!p) throw new TranslationGap(`parameter ${n.name.slice(6)} is not built`); return { kind: 'measure', measure: p.measure, type: p.type }; }
      if (n.name.startsWith('metric:')) { const m = metricNames.get(n.name.slice(7)); if (!m) throw new TranslationGap(`metric ${n.name.slice(7)} is not built`); return { kind: 'measure', measure: m.measure, type: 'num' }; }
      const c = colNames.get(n.name);
      return c ? { kind: 'column', table: c.table, column: c.column, type: SQL_TY[c.dataType] } : null;
    },
    fns: FNS,
  });
  const tablesOf = (texts) => [...new Set(texts.flatMap((t) => refsOf(parse(t)).filter((r) => r.t === 'ref' && !r.name.includes(':')).map((r) => colNames.get(r.name)?.table).filter(Boolean)))];

  // ------------------------------------------------------------------ parameters -> what-if / list tables + "<name> Value"
  const paramNames = new Map();
  for (const p of summary.parameters || []) {
    const dataType = p.type === 'text' ? 'string' : p.type === 'integer' ? 'int64' : p.type === 'date' ? 'dateTime' : 'double';
    const a = p.allowed || {};
    const free = a.kind !== 'list' && a.kind !== 'range';
    if (free && (p.default === undefined || p.default === null)) { item(p.id, 'parameter', 'skipped', '', null, 'free-entry parameter with no default: Power BI has no free-text parameter'); kit.gap('model', `parameter ${p.name}: free entry has no Power BI equivalent`); continue; }
    // free entry: Power BI has no typed-in parameter, so it holds its default (one value); the metrics that read it still build
    const r = kit.addParameter({ name: p.name, dataType, values: free ? [p.default] : a.kind === 'list' ? a.values : undefined, min: a.min, max: a.max, step: a.step || 1, current: p.default });
    paramNames.set(p.name, { measure: r.measure, type: SQL_TY[dataType] });
    if (free) kit.gap('model', `parameter ${p.name}: free entry has no Power BI equivalent; fixed at its default ${JSON.stringify(p.default)} (change the value in the ${r.table} table)`);
    item(p.id, 'parameter', free ? 'adapted' : 'built', `${r.table} / [${r.measure}]`, null, free ? `free entry: fixed at its default ${JSON.stringify(p.default)}` : undefined);
  }

  // ------------------------------------------------------------------ calculated fields (dependency order)
  const calcs = order(summary.calculated_fields, (c) => `${c.table}.${c.name}`, (c) => (c.formula ? refsOf(parse(c.formula)).map((r) => r.name) : []));
  // a calculated field that reads a metric (a fixed level of detail per row) is built after the metrics
  const readsMetric = new Set();
  for (const c of calcs) if (c.formula && refsOf(parse(c.formula)).some((r) => r.t === 'ref' && (r.name.startsWith('metric:') || readsMetric.has(r.name)))) readsMetric.add(`${c.table}.${c.name}`);
  const buildCalc = (c) => {
    const table = tableNames.get(c.table);
    const dataType = DATA_TYPE[c.type] || 'string';
    let status = c.confidence === 'exact' ? 'built' : 'adapted'; let dax = 'BLANK()'; let note = c.notes;
    if (!c.formula) { status = 'placeholder'; note = `unresolved: ${c.source_expression}`; }
    else {
      try { dax = toDax(parse(c.formula), ctx('row', table)).dax; }
      catch (e) { if (!(e instanceof TranslationGap)) throw e; status = 'placeholder'; note = `DAX: ${e.message}`; dax = 'BLANK()'; }
    }
    if (status === 'placeholder') kit.gap('calc', note, { table, field: c.name, formula: c.source_expression });
    const n = kit.addCalcColumn(table, { name: c.name, dax, dataType: status === 'placeholder' ? 'string' : dataType, hidden: c.hidden, description: `${c.english}${c.source_expression ? ` Source: ${c.source_expression}` : ''}` });
    colNames.set(`${c.table}.${c.name}`, { table, column: n, dataType });
    item(c.id, 'calculated_field', status, `${table}[${n}]`, dax, note);
  };
  for (const c of calcs) if (!readsMetric.has(`${c.table}.${c.name}`)) buildCalc(c);
  const sortBy = () => { for (const c of summary.calculated_fields) {
    if (!c.sort_by) continue;
    const a = colNames.get(`${c.table}.${c.name}`); const b = colNames.get(`${c.table}.${c.sort_by}`);
    const colObj = a && kit.table(a.table).columns.find((x) => x.name === a.column);
    if (colObj && b) colObj.sortByColumn = b.column;
  } };
  sortBy(); // windows order by the sort column, so set it before the metrics

  // ------------------------------------------------------------------ metrics (dependency order)
  const ms = order(summary.metrics, (m) => `metric:${m.name}`, (m) => (m.formula ? refsOf(parse(m.formula)).map((r) => r.name) : []));
  const firstTable = [...kit.tables.values()].find((t) => !t.hidden)?.name || [...kit.tables.keys()][0];
  // a metric over a calculated field that itself reads a metric waits until that field is built
  const deferred = new Set();
  const refsOfMetric = (m) => [m.formula, ...(m.filters || [])].filter(Boolean).flatMap((t) => refsOf(parse(t)).filter((r) => r.t === 'ref').map((r) => r.name));
  for (const m of ms) if (refsOfMetric(m).some((r) => readsMetric.has(r) || deferred.has(r))) deferred.add(`metric:${m.name}`);
  const buildMetric = (m) => {
    let home = m.home_table && tableNames.get(m.home_table);
    let dax = 'BLANK()'; let status = m.confidence === 'exact' ? 'built' : 'adapted'; let note = m.notes;
    try {
      if (!m.formula) throw new TranslationGap(`unresolved: ${m.source_expression}`);
      home ||= pickHome(tablesOf([m.formula, ...(m.filters || [])])) || firstTable;
      const base = toDax(parse(m.formula), ctx('measure', home)).dax;
      dax = wrap(base, m, home);
    } catch (e) {
      if (!(e instanceof TranslationGap)) throw e;
      status = 'placeholder'; note = e.message.startsWith('unresolved') ? e.message : `DAX: ${e.message}`; dax = 'BLANK()';
      home ||= firstTable;
    }
    const desc = `${m.english}${m.source_expression ? ` Source: ${m.source_expression}` : ''}`;
    // a measure may not share a name with a column of its table: "Target" next to [TARGET] -> "Target (measure)"
    const mname = kit.table(home).columns.some((c) => c.name.toLowerCase() === m.name.toLowerCase()) ? `${m.name} (measure)` : m.name;
    const measure = status === 'placeholder' ? kit.addPlaceholder(home, { name: mname, source: m.source_expression || '', reason: note, format: pbiFormat(m.format) }) : kit.addMeasure(home, { name: mname, dax, format: pbiFormat(m.format), hidden: m.hidden, description: desc, source: m.source_expression });
    metricNames.set(m.name, { table: home, measure });
    item(m.id, 'metric', status, `[${measure}]`, dax, note);
  };
  for (const m of ms) if (!deferred.has(`metric:${m.name}`)) buildMetric(m);

  function wrap(base, m, home) {
    let dax = base;
    const g = m.grain || {};
    if (g.type === 'include') {
      const it = ITER[g.aggregate || 'sum'];
      if (!it) throw new TranslationGap(`include grain with aggregate ${g.aggregate}`);
      const dims = (g.dimensions || []).map(col);
      const tbl = dims.length === 1 ? `VALUES(${daxCol(dims[0].table, dims[0].column)})` : `SUMMARIZE(${daxTable(pickHome([...new Set(dims.map((d) => d.table))]))}, ${dims.map((d) => daxCol(d.table, d.column)).join(', ')})`;
      dax = `${it}(${tbl}, CALCULATE(${dax}))`;
    }
    const args = [];
    const ignore = g.ignore_filters_on || [];
    const all = ignore.includes('*');
    const ignored = ignore.filter((x) => x !== '*');
    const overridden = new Set();
    const vars = [];
    if (all) args.push('REMOVEFILTERS()');
    for (const f of m.filters || []) {
      const ast = parse(f);
      const cols = refsOf(ast).filter((r) => r.t === 'ref' && !r.name.includes(':')).map((r) => r.name);
      const tables = [...new Set(cols.map((c) => col(c).table))];
      if (tables.length !== 1) throw new TranslationGap(`metric filter over several tables: ${f}`);
      // a metric inside a filter (e.g. Year = last year) is evaluated before CALCULATE: hoist it into a VAR
      const fc = ctx('row', tables[0]);
      const base0 = fc.resolve;
      fc.resolve = (n, sc) => {
        const b = base0(n, sc);
        if (b?.kind !== 'measure') return b;
        const v = `__v${vars.length + 1}`;
        vars.push(`VAR ${v} = [${b.measure.replace(/]/g, ']]')}]`);
        return { kind: 'dax', dax: v, type: 'num', nn: false };
      };
      const fd = toDax(ast, fc).dax;
      // a filter on a column whose selection is ignored replaces it (Qlik `=`); otherwise it intersects
      if (all || cols.every((c) => ignored.includes(c))) { args.push(fd); cols.forEach((c) => overridden.add(c)); } else args.push(`KEEPFILTERS(${fd})`);
    }
    for (const c of ignored) if (!overridden.has(c)) { const x = col(c); args.push(`REMOVEFILTERS(${daxCol(x.table, x.column)})`); }
    if (g.type === 'fixed') {
      const dims = (g.dimensions || []).map(col);
      if (g.keep_selections) args.push('ALLSELECTED()', ...dims.map((d) => `VALUES(${daxCol(d.table, d.column)})`));
      else args.push(`ALLEXCEPT(${daxTable(home)}${dims.map((d) => `, ${daxCol(d.table, d.column)}`).join('')})`);
    }
    if (g.type === 'exclude') for (const d of (g.dimensions || []).map(col)) args.push(`REMOVEFILTERS(${daxCol(d.table, d.column)})`);
    // rows related to another table only (contract extension: Looker's measure over the explore's rows)
    for (const t of m.filter_tables || []) {
      const kt = tableNames.get(t);
      if (!kt) throw new TranslationGap(`filter table ${t} is not in the model`);
      args.push(daxTable(kt));
    }
    if (m.time_intelligence) args.push(tiDax(m.time_intelligence));
    if (args.length) dax = `CALCULATE(${dax}, ${args.join(', ')})`;
    if (m.window) dax = windowDax(dax, m.window);
    return vars.length ? `${vars.join('\n')}\nRETURN ${dax}` : dax;
  }

  function tiDax(ti) {
    const d = col(ti.date); const c = daxCol(d.table, d.column);
    const U = { day: 'DAY', week: 'DAY', month: 'MONTH', quarter: 'QUARTER', year: 'YEAR' };
    const n = (ti.unit === 'week' ? 7 : 1) * (ti.n || 1);
    switch (ti.type) {
      case 'prior_year': return `SAMEPERIODLASTYEAR(${c})`;
      case 'prior_period': if (!U[ti.unit]) throw new TranslationGap(`prior period in ${ti.unit}`); return `DATEADD(${c}, -${n}, ${U[ti.unit]})`;
      case 'ytd': return `DATESYTD(${c})`;
      case 'qtd': return `DATESQTD(${c})`;
      case 'mtd': return `DATESMTD(${c})`;
      case 'rolling': if (!U[ti.unit]) throw new TranslationGap(`rolling ${ti.unit}`); return `DATESINPERIOD(${c}, MAX(${c}), -${n}, ${U[ti.unit]})`;
      default: throw new TranslationGap(`time intelligence ${ti.type}`);
    }
  }

  function windowDax(dax, w) {
    const dims = (w.order_by || []).map(col);
    if (!dims.length) throw new TranslationGap(`window ${w.type} without order_by`);
    if (new Set(dims.map((d) => d.table)).size > 1) throw new TranslationGap(`window ${w.type} over dimensions from several tables`);
    const cols = dims.map((d) => daxCol(d.table, d.column));
    const sortCols = dims.map((d) => daxCol(d.table, kit.table(d.table).columns.find((c) => c.name === d.column)?.sortByColumn || d.column));
    const part = `ALLSELECTED(${[...new Set([...cols, ...sortCols])].join(', ')})`;
    const ord = `ORDERBY(${sortCols.map((c) => `${c}, ASC`).join(', ')})`;
    kit.warn(`window ${w.type} addressed along ${cols.join(', ')} in ascending order; verify with parity`);
    switch (w.type) {
      case 'moving_average': { const f = w.frame || {}; return `AVERAGEX(WINDOW(-${f.preceding ?? 0}, REL, ${f.following ?? 0}, REL, ${part}, ${ord}), CALCULATE(${dax}))`; }
      case 'running_total': return `SUMX(WINDOW(1, ABS, 0, REL, ${part}, ${ord}), CALCULATE(${dax}))`;
      case 'lookup': return `CALCULATE(${dax}, OFFSET(${w.offset ?? -1}, ${part}, ${ord}))`;
      case 'rank': case 'dense_rank': return `RANKX(${part}, CALCULATE(${dax}), , ${w.direction === 'asc' ? 'ASC' : 'DESC'}, ${w.type === 'dense_rank' ? 'Dense' : 'Skip'})`;
      default: throw new TranslationGap(`window ${w.type}`);
    }
  }

  for (const c of calcs) if (readsMetric.has(`${c.table}.${c.name}`)) buildCalc(c);
  for (const m of ms) if (deferred.has(`metric:${m.name}`)) buildMetric(m);
  sortBy();

  // ------------------------------------------------------------------ pages + visuals
  const filterById = new Map((summary.filters || []).map((f) => [f.id, f]));
  const bind = (ref, label) => {
    if (ref.startsWith('metric:')) { const m = metricNames.get(ref.slice(7)); return m ? { kind: 'measure', table: m.table, measure: m.measure, label: label || ref.slice(7) } : null; }
    const c = colNames.get(ref);
    return c ? { kind: 'column', table: c.table, column: c.column, label: label || c.column } : null;
  };
  const B = (list) => (list || []).map((r) => bind(r)).filter(Boolean);
  for (const p of summary.pages) {
    const page = kit.page(p.name);
    for (const v of p.visuals) {
      const f = v.fields || {};
      const spec = { title: v.title, position: v.position ? PbiKit.grid(v.position, { cols: 12, rowH: 40 }) : undefined, sourceId: v.source_ref, text: v.text };
      const x = B(f.x); const y = B(f.y); const color = B(f.color); const values = B(f.values);
      switch (v.kind) {
        case 'kpi': Object.assign(spec, { kind: 'card', values: values.length ? values : y }); break;
        case 'column': case 'bar': case 'stacked_column': case 'stacked_bar':
          Object.assign(spec, { kind: v.kind.endsWith('bar') ? 'bar' : 'column', stacked: v.kind.startsWith('stacked'), percent: !!v.format?.percent, category: x, values: y, series: color }); break;
        case 'line': case 'area': Object.assign(spec, { kind: v.kind, category: x, values: y, series: color }); break;
        case 'combo': {
          const types = v.format?.measure_series || [];
          const known = types.length && types.every(Boolean);
          const ys = (f.y || []).map((r, k) => ({ b: bind(r), t: types[k] })).filter((z) => z.b);
          const bars = known ? ys.filter((z) => z.t === 'bar').map((z) => z.b) : ys.slice(0, 1).map((z) => z.b);
          const lines = known ? ys.filter((z) => z.t !== 'bar').map((z) => z.b) : ys.slice(1).map((z) => z.b);
          if (!known) kit.warn(`${v.title}: combo chart -> first metric as columns, the rest as lines`);
          Object.assign(spec, !lines.length ? { kind: 'column', category: x, values: bars } : !bars.length ? { kind: 'line', category: x, values: lines } : { kind: 'combo', category: x, y: bars, y2: lines });
          break;
        }
        case 'pie': case 'donut': case 'funnel': case 'waterfall': case 'treemap': Object.assign(spec, { kind: v.kind, category: x, values: y }); break;
        case 'scatter': Object.assign(spec, { kind: 'scatter', details: B(f.detail), x, y, size: B(f.size) }); break;
        case 'map_point': Object.assign(spec, { kind: 'map', category: x, values: B(f.size) }); break;
        case 'map_filled': Object.assign(spec, { kind: 'filledMap', category: x, values: y }); break;
        case 'pivot': Object.assign(spec, { kind: 'matrix', rows: B(f.rows), columns: B(f.columns), values }); break;
        case 'gauge': Object.assign(spec, { kind: 'gauge', values: y }); break;
        case 'text': Object.assign(spec, { kind: 'text' }); break;
        case 'filter_control': Object.assign(spec, { kind: 'slicer', category: values }); break;
        default: Object.assign(spec, { kind: 'table', values: [...values, ...x, ...color, ...y] });
      }
      if (v.kind === 'table') spec.values = values;
      // visual-level value filters
      spec.filters = (v.filters || []).map((id) => filterById.get(id)).filter((x) => x?.scope === 'visual' && x.values).map((x) => { const b = bind(x.field); return b && { binding: b, dataType: colNames.get(x.field)?.dataType, [x.exclude ? 'exclude' : 'include']: x.values }; }).filter(Boolean);
      if (v.top_n?.n) { const b = bind(v.top_n.field); const by = bind(v.top_n.by); if (b && by) spec.topN = { binding: b, by, n: v.top_n.n, direction: 'Descending' }; }
      const out = kit.visual(page, spec);
      if (out && v.sort?.length) { const b = bind(v.sort[0].by); if (b) out.sort = [{ binding: b, direction: v.sort[0].direction === 'asc' ? 'Ascending' : 'Descending' }]; }
      item(v.id, 'visual', out ? (out.visualType === 'tableEx' && v.kind !== 'table' ? 'adapted' : 'built') : 'skipped', out ? `${p.name} / ${out.visualType}` : '', null, out ? undefined : 'no bindable fields');
    }
  }
  for (const fl of summary.filters || []) item(fl.id, 'filter', fl.scope === 'visual' ? 'built' : 'built', fl.scope === 'visual' ? 'visual filter' : 'slicer', fl.condition || undefined);
  for (const i of summary.interactions || []) item(`int:${i.kind}`, 'interaction', i.kind === 'cross_filter' ? 'built' : 'skipped', i.kind === 'cross_filter' ? 'default cross-filtering' : '', null, i.kind === 'cross_filter' ? undefined : 'not built by this prototype');
  for (const s of summary.security || []) { item(s.id || 'security', 'security', 'skipped', '', null, s.english); kit.gap('security', s.english); }

  const res = kit.result(name || summary.source.object_name);
  // parity checks with expected values (e.g. Qlik's KPI snapshot)
  for (const pc of summary.parity_checks.filter((x) => x.expected?.length)) {
    const m = metricNames.get(pc.metric);
    if (m) res.parityPlan.push({ kind: 'kpi', title: pc.english, measure: m.measure, expected: pc.expected[0].value, dax: `EVALUATE ROW("value", [${m.measure.replace(/]/g, ']]')}])` });
  }
  Object.assign(res, { label: 'Power BI', entry: `${res.name}.pbip` });
  return { res, items };
}

// --------------------------------------------------------------------- custom neutral functions

const FNS = {
  // LOOKUP(${Map.Value}, ${Map.Key}, key [, default]) -> LOOKUPVALUE
  LOOKUP(n, sc, e) {
    const [v, k, key, def] = n.args;
    const cv = e.ctx.resolve(v, sc); const ck = e.ctx.resolve(k, sc);
    if (cv?.kind !== 'column' || ck?.kind !== 'column') throw new TranslationGap('LOOKUP needs two column references');
    const kd = e.emit(key, sc); const dd = def ? e.emit(def, sc) : null;
    return { d: `LOOKUPVALUE(${daxCol(cv.table, cv.column)}, ${daxCol(ck.table, ck.column)}, ${kd.d}${dd ? `, ${dd.d}` : ''})`, ty: cv.type, agg: kd.agg };
  },
  MONTHNAME(n, sc, e) { const a = e.emit(n.args[0], sc); return { d: `FORMAT(${a.d}, "MMM")`, ty: 'str', agg: a.agg }; },
  DAYNAME(n, sc, e) { const a = e.emit(n.args[0], sc); return { d: `FORMAT(${a.d}, "ddd")`, ty: 'str', agg: a.agg }; },
  MONTHNAME_FULL(n, sc, e) { const a = e.emit(n.args[0], sc); return { d: `FORMAT(${a.d}, "MMMM")`, ty: 'str', agg: a.agg }; },
  DAYNAME_FULL(n, sc, e) { const a = e.emit(n.args[0], sc); return { d: `FORMAT(${a.d}, "dddd")`, ty: 'str', agg: a.agg }; },
  // PERCENTILE(x, p): inclusive percentile of x over the metric's home table
  PERCENTILE(n, sc, e) {
    if (sc.agg) throw new TranslationGap('nested aggregate PERCENTILE');
    if (e.ctx.mode === 'row') throw new TranslationGap('PERCENTILE in a row-level expression');
    const home = e.ctx.home;
    if (!home) throw new TranslationGap('PERCENTILE without a base table');
    const x = e.emit(n.args[0], { agg: true, home }); const p = e.emit(n.args[1], sc);
    return { d: `PERCENTILEX.INC(${daxTable(home)}, ${x.d}, ${p.d})`, ty: 'num', agg: true };
  },
};

// --------------------------------------------------------------------- where the data is

const KIND_TO_CLASS = { sqlserver: 'sqlserver', snowflake: 'snowflake', postgres: 'postgres', oracle: 'oracle', databricks: 'databricks', mysql: 'mysql', redshift: 'redshift', bigquery: 'bigquery', teradata: 'teradata' };
// the summary's data source + BI Migrator's resolved details (connections.json) -> the connection Power Query reads
function withConnection(d, r) {
  if (!r || !r.complete) return d;
  const base = d.connection || {};
  const conn = {
    ...base,
    class: base.class || KIND_TO_CLASS[r.type] || r.type,
    ...(r.host ? { server: r.host } : {}),
    ...(r.port ? { port: r.port } : {}),
    ...(r.database ? { dbname: r.database } : {}),
    ...(r.schema ? { schema: r.schema } : {}),
    ...(r.warehouse ? { warehouse: r.warehouse } : {}),
    ...(r.httpPath ? { httpPath: r.httpPath } : {}),
    ...(r.path && !r.host ? { filename: r.path } : {}),
  };
  return { ...d, connection: conn, ...(r.host ? { host: r.host } : {}), ...(r.database ? { database: r.database } : {}), ...(r.schema && !d.schema ? { schema: r.schema } : {}) };
}

// --------------------------------------------------------------------- M (Power Query) per table

function inlineM(data) {
  if (!data) return ['let', '    Data = error "empty inline table"', 'in', '    Data'];
  const q = (v) => `"${String(v).replace(/"/g, '""')}"`;
  const val = (v) => (/^-?\d+(\.\d+)?$/.test(String(v ?? '').trim()) ? String(v).trim() : q(v ?? ''));
  return ['let', `    Data = #table({${data.header.map(q).join(', ')}}, {${data.rows.map((r) => `{${data.header.map((_, k) => val(r[k])).join(', ')}}`).join(', ')}})`, 'in', '    Data'];
}

function mFor(t, columns, dsById) {
  const problems = [];
  const load = t.physical?.load?.length ? t.physical.load : [{ kind: 'warehouse', data_source: t.data_source, relation: t.physical?.sql ? { kind: 'sql', sql: t.physical.sql } : { kind: 'table', database: t.physical?.database, schema: t.physical?.schema, table: t.physical?.table } }];
  const exprs = load.map((s) => {
    if (s.kind === 'inline') return inlineM(s.data);
    // contract extension: the source's own Power Query, kept as is for a Power BI target
    if (s.kind === 'power_query') return Array.isArray(s.m) ? s.m : String(s.m).split('\n');
    if (s.kind === 'unreadable') { problems.push(`${s.path} must be landed in a warehouse first`); return ['let', `    Data = error "bi-migrator: ${s.format} source ${String(s.path).replace(/"/g, '')} must be landed first"`, 'in', '    Data']; }
    const conn = dsById.get(s.data_source)?.connection || null;
    const types = s.kind === 'file' ? columns.filter((c) => c.dataType !== 'string').map((c) => [c.sourceColumn, M_TYPE[c.dataType]]) : null;
    const pm = partitionM(conn, s.relation || { kind: 'table' }, null, types, { filter: s.filter, unpivot: s.unpivot, matchNames: s.matchNames });
    if (!pm.ok) problems.push(pm.note);
    return pm.expression;
  });
  if (exprs.length === 1) return { m: exprs[0], problems };
  return { m: ['let', ...exprs.map((e, k) => `    S${k + 1} = ${e.join('\n        ')},`), `    Data = Table.Combine({${exprs.map((_, k) => `S${k + 1}`).join(', ')}})`, 'in', '    Data'], problems };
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

export { daxStr };

// ${param:X} in table SQL -> the parameter's default (core/sqlparams.mjs)
export const summaryToPowerBi = withSqlParams(summaryToPowerBiUnbound);
