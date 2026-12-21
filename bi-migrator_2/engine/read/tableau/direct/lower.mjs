// Tableau syntax tree (calc.mjs) -> neutral formula + structured fields, with no target in between.
//
//   [Sales]                              ${Orders.Sales}
//   COUNTD([Customer])                   COUNT_DISTINCT(${Orders.Customer})
//   ZN(x) / IFNULL(a, b) / ISNULL(x)     COALESCE(x, 0) / COALESCE(a, b) / x IS NULL
//   IIF(c, a, b)                         CASE WHEN c THEN a WHEN NOT c THEN b END   (NULL when c is NULL, as Tableau)
//   "a" + [Text]                         'a' || ${T.Text}
//   SUM(IF c THEN x END)                 SUM(x) + filters [c]
//   {FIXED d : SUM(x)}                   hidden metric SUM(x), grain fixed [d]; the field reads it per row
//   AVG({INCLUDE d : SUM(x)})            SUM(x) + grain include [d], aggregate avg
//   {EXCLUDE d : SUM(x)}                 SUM(x) + grain exclude [d]
//   RUNNING_SUM(SUM(x))                  SUM(x) + window running_total, ordered by the view's addressing
//   RANK / RANK_DENSE / LOOKUP(x, -1)    window rank / dense_rank / lookup offset -1
//   WINDOW_AVG(SUM(x), -2, 0)            window moving_average, frame 2 preceding .. 0 following
//   SUM(x) / TOTAL(SUM(x))               SUM(x) / ${metric:part} where part = SUM(x), grain exclude [addressing]
//
// A structure inside a bigger expression becomes a hidden "(part n)" metric the parent references.
// Anything with no faithful neutral form throws Residue: it goes to the fallback lane, never approximated.

import { N, Residue, render, tidy, english, structureEnglish, pretty } from '../../../summary/neutral.mjs';
import { parseCalc, isAggregate, isAggCall, TABLE_CALCS, CalcSyntaxError } from './calc.mjs';
import { TYPE, hash, slug } from './model.mjs';

const AGG = { SUM: 'SUM', AVG: 'AVG', MIN: 'MIN', MAX: 'MAX', COUNT: 'COUNT', COUNTD: 'COUNT_DISTINCT', MEDIAN: 'MEDIAN', STDEV: 'STDDEV', STDEVP: 'STDDEV_POP', VAR: 'VARIANCE', VARP: 'VAR_POP' };
const OUTER = { SUM: 'sum', AVG: 'avg', MIN: 'min', MAX: 'max' };
const UNITS = new Set(['year', 'quarter', 'month', 'week', 'day', 'hour', 'minute', 'second']);
const PART = { year: 'YEAR', quarter: 'QUARTER', month: 'MONTH', day: 'DAY', hour: 'HOUR', minute: 'MINUTE', week: 'WEEK' };
const STR_FNS = new Set(['LEFT', 'RIGHT', 'MID', 'UPPER', 'LOWER', 'TRIM', 'LTRIM', 'RTRIM', 'REPLACE', 'STR', 'DATENAME', 'SPLIT', 'USERNAME', 'FULLNAME', 'SPACE', 'CHAR']);
const NUM_FNS = new Set(['LEN', 'FIND', 'ABS', 'ROUND', 'CEILING', 'FLOOR', 'POWER', 'SQRT', 'EXP', 'LN', 'LOG', 'SIGN', 'DIV', 'INT', 'FLOAT', 'YEAR', 'MONTH', 'DAY', 'QUARTER', 'WEEK', 'DATEPART', 'DATEDIFF', 'ZN', 'PI', 'SQUARE', 'MOD', 'COUNT', 'COUNTD', 'SUM', 'AVG', 'MEDIAN', 'STDEV', 'STDEVP', 'VAR', 'VARP', 'PERCENTILE', 'RANK', 'RANK_DENSE', 'INDEX', 'SIZE', 'RUNNING_SUM', 'RUNNING_AVG', 'WINDOW_SUM', 'WINDOW_AVG', 'TOTAL']);
const DATE_FNS = new Set(['TODAY', 'NOW', 'DATE', 'DATETIME', 'DATETRUNC', 'DATEADD', 'MAKEDATE', 'MAKEDATETIME']);
const BOOL_FNS = new Set(['CONTAINS', 'STARTSWITH', 'ENDSWITH', 'ISNULL', 'ISDATE', 'ISMEMBEROF']);

// date parts used on shelves (Tableau "derivations") -> a calculated field per date column
export const DATE_DERIV = {
  yr: { suffix: 'Year', type: 'integer', f: (d) => N.call('YEAR', [d]) },
  qr: { suffix: 'Quarter', type: 'text', f: (d) => N.bin('||', N.str('Q'), N.cast(N.call('QUARTER', [d]), 'TEXT')) },
  mn: { suffix: 'Month', type: 'text', f: (d) => N.call('MONTHNAME_FULL', [d]), sort: { suffix: 'Month Number', f: (d) => N.call('MONTH', [d]) } },
  dy: { suffix: 'Day', type: 'integer', f: (d) => N.call('DAY', [d]) },
  wk: { suffix: 'Week', type: 'integer', f: (d) => N.call('WEEK', [d]), note: 'week numbers: Tableau counts weeks from Sunday by default; the target uses its own week numbering' },
  wd: { suffix: 'Weekday', type: 'text', f: (d) => N.call('DAYNAME_FULL', [d]), sort: { suffix: 'Weekday Number', f: (d) => N.bin('+', N.call('DAYOFWEEK', [d]), N.num(1)) } },
  hr: { suffix: 'Hour', type: 'integer', f: (d) => N.call('HOUR', [d]) },
  tyr: { suffix: 'Year Start', type: 'date', f: (d) => N.call('DATE_TRUNC', [N.str('year'), d]) },
  tqr: { suffix: 'Quarter Start', type: 'date', f: (d) => N.call('DATE_TRUNC', [N.str('quarter'), d]) },
  tmn: { suffix: 'Month Start', type: 'date', f: (d) => N.call('DATE_TRUNC', [N.str('month'), d]) },
  twk: { suffix: 'Week Start', type: 'date', f: (d) => sundayWeek(d), note: 'weeks start on Sunday (Tableau\'s default week start)' },
  tdy: { suffix: 'Date', type: 'date', f: (d) => N.call('DATE_TRUNC', [N.str('day'), d]) },
};
DATE_DERIV.mdy = DATE_DERIV.tdy; DATE_DERIV.my = DATE_DERIV.tmn; DATE_DERIV.qy = DATE_DERIV.tqr;
// the Sunday a date's week starts on (neutral DAYOFWEEK: 0 = Sunday)
const sundayWeek = (d) => N.call('DATEADD', [N.str('day'), N.neg(N.call('DAYOFWEEK', [d])), N.call('DATE_TRUNC', [N.str('day'), d])]);

export const SHELF_AGG = { sum: 'SUM', avg: 'AVG', min: 'MIN', max: 'MAX', cnt: 'COUNT', ctd: 'COUNT_DISTINCT', cntd: 'COUNT_DISTINCT', med: 'MEDIAN', std: 'STDDEV', stp: 'STDDEV_POP', var: 'VARIANCE', vrp: 'VAR_POP' };
const AGG_LABEL = { SUM: 'Sum', AVG: 'Average', MIN: 'Min', MAX: 'Max', COUNT: 'Count', COUNT_DISTINCT: 'Distinct Count', MEDIAN: 'Median', STDDEV: 'Std Dev', STDDEV_POP: 'Std Dev (population)', VARIANCE: 'Variance', VAR_POP: 'Variance (population)' };

const typeName = (t) => (t === 'str' ? 'text' : t === 'date' ? 'date' : t === 'bool' ? 'boolean' : t === 'int' ? 'integer' : 'number');

export class TableauLowering {
  constructor(model, { addressing, shelfAggs, gap }) {
    this.m = model;
    this.addressing = addressing;   // calc key -> { order_by: [refs], note? }
    this.shelfAggs = shelfAggs;     // calc key -> Set of shelf aggregations it is used with
    this.gapFn = gap;
    this.memo = new Map();          // calc key -> result
    this.inProgress = new Set();
    this.metrics = []; this.calcFields = []; this.residue = [];
    this.metricNames = new Set();
    this.implicit = new Map();      // 'AGG|ref' -> metric name
    this.derived = new Map();       // 'deriv|ref' -> field ref
  }

  // ------------------------------------------------------------------ naming
  uniqueMetric(base) {
    let n = String(base || 'Metric').replace(/[[\]{}$]/g, '').trim() || 'Metric'; const b = n; let k = 2;
    while (this.metricNames.has(n.toLowerCase())) n = `${b} (${k++})`;
    this.metricNames.add(n.toLowerCase());
    return n;
  }
  uniqueField(table, base) {
    const t = this.m.tables.get(table);
    const clean = String(base || 'Field').replace(/[[\]{}$]/g, '').trim() || 'Field';
    const taken = (x) => t?.columns.some((c) => c.name.toLowerCase() === x.toLowerCase()) || this.calcFields.some((f) => f.table === table && f.name.toLowerCase() === x.toLowerCase());
    let n = clean; let k = 2;
    while (taken(n)) n = `${clean} (${k++})`;
    return n;
  }

  // ------------------------------------------------------------------ classification
  key(ds, name) { return `${ds}|${name}`; }
  ast(c) {
    if (c._ast === undefined) { try { c._ast = parseCalc(c.calc.formula); } catch (e) { c._ast = null; c._parseError = e.message; } }
    return c._ast;
  }
  isAgg(ds, name, seen = new Set()) {
    const c = this.m.calc(ds, name);
    if (!c?.calc) return false;
    if (c._isAgg !== undefined) return c._isAgg;
    const k = this.key(ds, name);
    if (seen.has(k)) return false;
    seen.add(k);
    const ast = this.ast(c);
    if (!ast) return c.role === 'measure' && c.type === 'quantitative' && !c.auto && /\b(SUM|AVG|COUNTD?|MIN|MAX|MEDIAN|ATTR|RUNNING_\w+|WINDOW_\w+|RANK\w*|LOOKUP|TOTAL|INDEX|SCRIPT_\w+|RAWSQLAGG_\w+)\s*\(/i.test(c.calc.formula);
    c._isAgg = isAggregate(ast, (f) => { const r = this.m.resolve(ds, f.name, f.ds); return r?.kind === 'calc' && this.isAgg(r.ds, r.name, seen); });
    return c._isAgg;
  }
  // does this calc (or a calc it reads) contain a table calculation?
  isTableCalc(ds, name, seen = new Set()) {
    const c = this.m.calc(ds, name);
    const k = this.key(ds, name);
    if (!c?.calc || seen.has(k)) return false;
    seen.add(k);
    const ast = this.ast(c);
    if (!ast) return false;
    let found = false;
    const visit = (n) => {
      if (!n || found) return;
      if (n.t === 'call' && TABLE_CALCS.has(n.fn)) { found = true; return; }
      if (n.t === 'field') { const r = this.m.resolve(ds, n.name, n.ds); if (r?.kind === 'calc' && this.isTableCalc(r.ds, r.name, seen)) found = true; return; }
      for (const v of Object.values(n)) {
        if (Array.isArray(v)) v.forEach((x) => (Array.isArray(x) ? x.forEach((y) => (Array.isArray(y) ? y.forEach(visit) : visit(y))) : visit(x)));
        else if (v && typeof v === 'object' && v.t) visit(v);
      }
    };
    visit(ast);
    return found;
  }

  // ------------------------------------------------------------------ one calculated field of the workbook
  // -> { kind: 'metric', name } | { kind: 'field', table, name, type } | { kind: 'unresolved', ... }
  lowerCalc(ds, name) {
    const k = this.key(ds, name);
    if (this.memo.has(k)) return this.memo.get(k);
    const c = this.m.calc(ds, name);
    if (!c) return null;
    if (this.inProgress.has(k)) throw new Residue(`circular reference through [${c.caption || c.name}]`);
    this.inProgress.add(k);
    const outer = this.cx; // a calc read by another one is lowered on its own, then the outer one resumes
    let res;
    try { res = this.build(c, ds, k); } finally { this.inProgress.delete(k); this.cx = outer; }
    this.memo.set(k, res);
    return res;
  }

  build(c, ds, k) {
    const label = c.caption || c.name;
    const source = c.calc?.formula ?? (c.group ? `group on [${c.group.source}]` : c.bin ? `bin of [${c.bin.source}] size ${c.bin.size}` : c.unsupportedCalc ? `${c.unsupportedCalc} calculation` : '');
    const base = { source_expression: source, source_language: 'tableau', source_ref: `${this.m.dsInfo.get(ds)?.caption || ds}.${c.name}` };
    const info = this.m.dsInfo.get(ds);
    if (c.auto) {
      // Tableau's automatic "Number of Records": one per row, summed on shelves
      const table = info.primary;
      const fname = this.uniqueField(table, 'Number of Records');
      this.calcFields.push({ id: this.fieldId(table, fname), name: fname, table, type: 'integer', english: 'One for every row (Tableau\'s automatic Number of Records).', formula: '1', confidence: 'exact', ...base, source_expression: '1', hidden: true });
      return { kind: 'field', table, name: fname, type: 'integer', auto: true };
    }
    const isAgg = !c.group && !c.bin && this.isAgg(ds, c.name);
    this.begin(k, label, ds);
    try {
      if (c.unsupportedCalc) throw new Residue(`Tableau ${c.unsupportedCalc} calculation`);
      if (c.group) return this.groupField(c, ds, label, base);
      if (c.bin) return this.binField(c, ds, label, base);
      const ast = this.ast(c);
      if (!ast) throw new Residue(`the formula can't be read: ${c._parseError}`);
      if (isAgg) return this.metricCalc(ast, c, ds, label, base);
      return this.fieldCalc(ast, c, ds, label, base);
    } catch (e) {
      if (!(e instanceof Residue)) throw e;
      return this.unresolved(c, ds, label, base, e.message, isAgg);
    }
  }

  begin(key, label, ds) { this.cx = { key, label, ds, notes: [], parts: 0, tables: new Set(), params: new Set() }; }
  note(t) { if (!this.cx.notes.includes(t)) this.cx.notes.push(t); }
  conf() { return this.cx.notes.length ? { confidence: 'interpreted', notes: this.cx.notes.join('; ') } : { confidence: 'exact' }; }
  fieldId(table, name) { return `cf-${slug(table)}-${slug(name)}-${hash(table, name)}`; }
  metricId(name) { return `m-${slug(name)}-${hash(name)}`; }
  usedBy(name) { for (const p of this.cx.params) if (!p.used_by.includes(name)) p.used_by.push(name); }

  unresolved(c, ds, label, base, reason, isAgg) {
    const gap = (id, kind) => {
      this.residue.push({ id, kind, name: label, source_expression: base.source_expression, reason });
      this.gapFn(id, `${kind === 'metric' ? 'Metric' : 'Calculated field'} "${label}" (${base.source_expression}) has no automatic translation: ${reason}.`, 'degraded', 'Fill the formula by hand or let the fallback lane propose one; the target gets a named placeholder until then.');
    };
    if (isAgg || (c.role === 'measure' && c.type === 'quantitative' && !c.group && !c.bin)) {
      const name = this.uniqueMetric(label);
      const id = this.metricId(name);
      this.metrics.push({ id, name, english: `Not converted automatically: ${reason}.`, formula: null, home_table: this.m.dsInfo.get(ds)?.primary, confidence: 'unresolved', ...base });
      gap(id, 'metric');
      return { kind: 'metric', name, unresolved: true };
    }
    const table = this.m.dsInfo.get(ds)?.primary;
    const name = this.uniqueField(table, label);
    const id = this.fieldId(table, name);
    this.calcFields.push({ id, name, table, type: TYPE[c.datatype] || 'text', english: `Not converted automatically: ${reason}.`, formula: null, confidence: 'unresolved', ...base });
    gap(id, 'field');
    return { kind: 'field', table, name, type: TYPE[c.datatype] || 'text', unresolved: true };
  }

  // ------------------------------------------------------------------ row-level calc -> calculated field
  fieldCalc(ast, c, ds, label, base) {
    const cx = { ds, mode: 'row' };
    // a calc that is one FIXED level of detail: the hidden metric at that grain, read per row
    if (ast.t === 'lod' && ast.kind === 'FIXED') {
      const helper = this.fixedHelper(ast, cx, label);
      const table = this.homeOf(ds);
      const name = this.uniqueField(table, label);
      this.calcFields.push({ id: this.fieldId(table, name), name, table, type: TYPE[c.datatype] || helper.type || 'number', english: `${pretty(name)}: "${helper.name}", the value per ${helper.dimsEnglish}, on every row.`, formula: `\${metric:${helper.name}}`, ...this.conf(), ...base, ...(c.hidden ? { hidden: true } : {}) });
      return { kind: 'field', table, name, type: TYPE[c.datatype] || 'number' };
    }
    const n = this.L(ast, cx);
    const table = this.homeOf(ds);
    const name = this.uniqueField(table, label);
    const type = TYPE[c.datatype] || typeName(this.typeOf(ast, ds));
    this.usedBy(name);
    this.calcFields.push({ id: this.fieldId(table, name), name, table, type, english: `${pretty(name)}: ${english(n)}.`, formula: tidy(render(n)), ...this.conf(), ...base, ...(c.hidden ? { hidden: true } : {}) });
    return { kind: 'field', table, name, type };
  }
  homeOf(ds) { return this.m.pickHome([...this.cx.tables], ds); }

  groupField(c, ds, label, base) {
    const src = this.refOf({ t: 'field', name: c.group.source }, { ds, mode: 'row' });
    const srcType = this.typeOf({ t: 'field', name: c.group.source }, ds);
    const lit = (v) => (srcType === 'num' || srcType === 'int') && /^-?\d+(\.\d+)?$/.test(String(v)) ? N.num(v) : N.str(v);
    const whens = []; let other = null;
    for (const b of c.group.bins) {
      if (b.others) { other = N.str(b.value); continue; }
      if (b.members.length) whens.push([N.in(src, b.members.map(lit)), N.str(b.value)]);
    }
    if (!other) other = c.group.default != null ? N.str(c.group.default) : srcType === 'str' ? src : N.cast(src, 'TEXT');
    const n = whens.length ? N.case(whens, other) : other;
    const table = this.homeOf(ds);
    const name = this.uniqueField(table, label);
    this.calcFields.push({ id: this.fieldId(table, name), name, table, type: 'text', english: `${pretty(name)}: groups ${pretty(c.group.source)} into ${c.group.bins.map((b) => `"${b.value}"`).slice(0, 6).join(', ')}.`, formula: tidy(render(n)), ...this.conf(), ...base, source_expression: `group of [${c.group.source}]: ${c.group.bins.map((b) => `${b.value} = ${b.others ? '(others)' : b.members.join(', ')}`).join('; ')}` });
    return { kind: 'field', table, name, type: 'text' };
  }

  binField(c, ds, label, base) {
    const srcName = String(c.bin.source || '').replace(/^\[|\]$/g, '');
    const src = this.refOf({ t: 'field', name: srcName }, { ds, mode: 'row' });
    let size;
    const sp = /\[Parameters\]\.\[([^\]]+)\]/.exec(String(c.bin.size || ''));
    if (sp) { const p = this.m.resolve(ds, sp[1], 'Parameters'); if (!p) throw new Residue(`bin size parameter ${sp[1]} not found`); this.cx.params.add(p.param); size = N.ref(`param:${p.param.name}`); }
    else if (Number.isFinite(Number(c.bin.size)) && Number(c.bin.size) > 0) size = N.num(Number(c.bin.size));
    else throw new Residue(`bin size ${c.bin.size || '(none)'}`);
    const n = N.bin('*', N.call('FLOOR', [N.bin('/', src, size)]), size);
    const table = this.homeOf(ds);
    const name = this.uniqueField(table, label);
    this.usedBy(name);
    this.calcFields.push({ id: this.fieldId(table, name), name, table, type: 'number', english: `${pretty(name)}: ${pretty(srcName)} in bins of ${render(size)} (each value rounded down to its bin's start).`, formula: tidy(render(n)), ...this.conf(), ...base });
    return { kind: 'field', table, name, type: 'number' };
  }

  // ------------------------------------------------------------------ aggregate calc -> metric
  metricCalc(ast, c, ds, label, base) {
    const cx = { ds, mode: 'agg' };
    const s = this.topLevel(ast, cx, label);
    const name = this.uniqueMetric(label);
    const home = this.m.pickHome([...this.cx.tables], ds);
    this.usedBy(name);
    const metric = { id: this.metricId(name), name, english: metricEnglish(s), formula: tidy(render(s.ast)), ...(home ? { home_table: home } : {}), ...struct(s), ...this.conf(), ...base, ...(c.hidden ? { hidden: true } : {}) };
    const fmt = c.defaultFormat && formatFor(c.defaultFormat);
    if (fmt) metric.format = fmt;
    this.metrics.push(metric);
    return { kind: 'metric', name };
  }

  // the structures Tableau expresses at the top of a calculation
  topLevel(n, cx, label) {
    // AGG(IF c THEN x END) / AGG(IIF(c, x, NULL)): a filter on the metric
    if (isAggCall(n) && AGG[n.fn] && n.args.length === 1) {
      const f = condOnly(n.args[0]);
      if (f && !isAggregate(f.cond, () => false) && !this.readsAgg(f.cond, cx) && !this.readsAgg(f.value, cx)) {
        const cond = this.L(f.cond, { ...cx, mode: 'row' });
        const value = this.L(f.value, { ...cx, mode: 'row' });
        const ast = N.call(AGG[n.fn], [value]);
        return { ast, filters: [tidy(render(cond))], filterAsts: [cond] };
      }
      // AGG over an INCLUDE / EXCLUDE level of detail
      if (n.args[0].t === 'lod' && n.args[0].kind !== 'FIXED') return this.lodStruct(n.args[0], cx, OUTER[n.fn] || null, n.fn);
    }
    if (n.t === 'lod' && n.kind !== 'FIXED') return this.lodStruct(n, cx, null);
    if (n.t === 'call' && TABLE_CALCS.has(n.fn)) { const w = this.tableCalc(n, cx); if (w) return w; }
    return { ast: this.L(n, cx) };
  }

  lodStruct(lod, cx, outer, outerFn) {
    const dims = lod.dims.map((d) => this.dimRef(d, cx));
    const inner = this.L(lod.expr, { ...cx, mode: 'agg' });
    if (lod.kind === 'INCLUDE') {
      let agg = outer;
      if (!agg) {
        // re-aggregated with the view's aggregation: the shelves say which
        const used = [...(this.shelfAggs.get(this.cx.key) || [])].map((a) => OUTER[a]).filter(Boolean);
        agg = used.length === 1 ? used[0] : 'sum';
        if (used.length !== 1) this.note(`Tableau re-aggregates an INCLUDE calculation with the view's aggregation; ${used.length ? 'it is used with several' : 'SUM assumed'}`);
      }
      if (outerFn && !outer) throw new Residue(`${outerFn} over an INCLUDE level of detail`);
      return { ast: inner, grain: { type: 'include', dimensions: dims, aggregate: agg } };
    }
    if (outerFn && !outer) throw new Residue(`${outerFn} over an EXCLUDE level of detail`);
    return { ast: inner, grain: { type: 'exclude', dimensions: dims } };
  }

  // table calculation at the top of a metric -> window / grain on it; null when it isn't one of those
  tableCalc(n, cx) {
    const fn = n.fn; const a = n.args;
    const addr = () => {
      const ad = this.addressing.get(this.cx.key);
      if (!ad?.order_by?.length) throw new Residue(`${fn}() is a table calculation, and no view in the workbook shows which fields it is computed along (Compute Using)`);
      if (ad.note) this.note(ad.note);
      return ad.order_by;
    };
    const baseOf = (x) => this.L(x, { ...cx, mode: 'agg' });
    switch (fn) {
      case 'RUNNING_SUM': return { ast: baseOf(a[0]), window: { type: 'running_total', order_by: addr(), partition_by: [] } };
      case 'RANK': case 'RANK_DENSE': {
        const dir = a[1]?.t === 'str' ? a[1].v.toLowerCase() : 'desc';
        if (a.length > 2 || !['asc', 'desc'].includes(dir)) throw new Residue(`${fn} with these arguments`);
        return { ast: baseOf(a[0]), window: { type: fn === 'RANK' ? 'rank' : 'dense_rank', order_by: addr(), partition_by: [], direction: dir } };
      }
      case 'LOOKUP': {
        const k = intOf(a[1] ?? { t: 'num', v: 0 });
        if (k === null) throw new Residue('LOOKUP with an offset that is not a whole number');
        if (k === 0) return { ast: baseOf(a[0]) };
        return { ast: baseOf(a[0]), window: { type: 'lookup', offset: k, order_by: addr(), partition_by: [] } };
      }
      case 'WINDOW_AVG': {
        if (a.length !== 3) return null;
        const from = intOf(a[1]); const to = intOf(a[2]);
        if (from === null || to === null || from > 0 || to < 0) throw new Residue('WINDOW_AVG with this frame');
        return { ast: baseOf(a[0]), window: { type: 'moving_average', order_by: addr(), partition_by: [], frame: { preceding: -from, following: to } } };
      }
      case 'TOTAL': case 'WINDOW_SUM': {
        if (fn === 'WINDOW_SUM' && a.length > 1) throw new Residue('WINDOW_SUM over a moving frame');
        const inner = a[0];
        if (fn === 'WINDOW_SUM' && !(isAggCall(inner) && inner.fn === 'SUM')) throw new Residue('WINDOW_SUM of something other than a SUM');
        return { ast: baseOf(inner), grain: this.totalGrain() };
      }
      default: return null;
    }
  }
  // TOTAL(): the aggregate over the whole partition, i.e. without the fields the calculation is computed along
  totalGrain() {
    const ad = this.addressing.get(this.cx.key);
    if (ad?.order_by?.length) { if (ad.note) this.note(ad.note); return { type: 'exclude', dimensions: ad.order_by }; }
    this.note('TOTAL() is computed over everything in the view (no view shows its Compute Using)');
    return { type: 'fixed', dimensions: [], keep_selections: true };
  }

  // a structure inside a bigger expression -> hidden "(part n)" metric
  part(s, src) {
    const name = this.uniqueMetric(`${this.cx.label} (part ${++this.cx.parts})`);
    const home = this.m.pickHome([...this.cx.tables], this.cx.ds);
    this.metrics.push({ id: this.metricId(name), name, hidden: true, english: metricEnglish(s), formula: tidy(render(s.ast)), ...(home ? { home_table: home } : {}), ...struct(s), confidence: 'exact', source_expression: src, source_language: 'tableau', source_ref: this.cx.label, notes: `part of ${this.cx.label}` });
    return N.ref(`metric:${name}`);
  }

  // {FIXED dims : agg} -> hidden metric at that grain
  fixedHelper(lod, cx, label) {
    if (!isAggregate(lod.expr, (f) => { const r = this.m.resolve(cx.ds, f.name, f.ds); return r?.kind === 'calc' && this.isAgg(r.ds, r.name); })) throw new Residue('a FIXED level of detail over a row value (Tableau needs an aggregate inside)');
    const dims = lod.dims.map((d) => this.dimRef(d, cx));
    const s = { ast: this.L(lod.expr, { ...cx, mode: 'agg' }), grain: { type: 'fixed', dimensions: dims } };
    const dimsEnglish = dims.length ? dims.map((d) => pretty(d.split('.').slice(1).join('.'))).join(', ') : 'everything (the whole table)';
    const name = this.uniqueMetric(`${label} (per ${dims.length ? dims.map((d) => d.split('.').slice(1).join('.')).join(', ') : 'all rows'})`);
    const home = this.m.pickHome([...this.cx.tables], cx.ds);
    this.metrics.push({ id: this.metricId(name), name, hidden: true, english: metricEnglish(s), formula: tidy(render(s.ast)), ...(home ? { home_table: home } : {}), ...struct(s), confidence: 'exact', source_expression: srcOf(lod), source_language: 'tableau', source_ref: label, notes: `the level of detail inside ${label}; FIXED ignores the view's filters except context filters` });
    return { name, dimsEnglish, type: 'number' };
  }

  // ------------------------------------------------------------------ expressions
  // cx.mode: 'row' (a row-level value, also inside an aggregate's argument) | 'agg' (outside aggregates in a metric)
  L(n, cx) {
    switch (n.t) {
      case 'num': return N.num(n.v);
      case 'str': return N.str(n.v);
      case 'bool': return N.bool(n.v);
      case 'null': return N.null();
      case 'date': {
        const v = String(n.v).trim();
        if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return N.cast(N.str(v), 'DATE');
        if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2})?$/.test(v)) return N.cast(N.str(v.replace('T', ' ')), 'TIMESTAMP');
        throw new Residue(`date literal #${v}# in a locale format`);
      }
      case 'field': return this.refOf(n, cx);
      case 'un':
        if (n.op === 'NOT') return N.not(this.L(n.e, cx));
        return N.neg(this.L(n.e, cx));
      case 'bin': {
        if (n.op === '+' && (this.typeOf(n.l, cx.ds) === 'str' || this.typeOf(n.r, cx.ds) === 'str')) return N.bin('||', this.L(n.l, cx), this.L(n.r, cx));
        if (n.op === '%') return N.call('MOD', [this.L(n.l, cx), this.L(n.r, cx)]);
        if ((n.op === '+' || n.op === '-') && this.typeOf(n.l, cx.ds) === 'date' && ['num', 'int'].includes(this.typeOf(n.r, cx.ds))) {
          const k = this.L(n.r, cx);
          return N.call('DATEADD', [N.str('day'), n.op === '-' ? N.neg(k) : k, this.L(n.l, cx)]);
        }
        if (n.op === '-' && this.typeOf(n.l, cx.ds) === 'date' && this.typeOf(n.r, cx.ds) === 'date') return N.call('DATEDIFF', [N.str('day'), this.L(n.r, cx), this.L(n.l, cx)]);
        return N.bin(n.op, this.L(n.l, cx), this.L(n.r, cx));
      }
      case 'in': return N.in(this.L(n.e, cx), n.list.map((x) => this.L(x, cx)), !!n.not);
      case 'if': return N.case(n.branches.map(([c, v]) => [this.L(c, cx), this.L(v, cx)]), n.else ? this.L(n.else, cx) : null);
      case 'case': {
        const subject = this.L(n.subject, cx);
        if (n.whens.every(([vs]) => vs.length === 1)) return N.case(n.whens.map(([vs, r]) => [this.L(vs[0], cx), this.L(r, cx)]), n.else ? this.L(n.else, cx) : null, subject);
        return N.case(n.whens.map(([vs, r]) => [N.in(subject, vs.map((v) => this.L(v, cx))), this.L(r, cx)]), n.else ? this.L(n.else, cx) : null);
      }
      case 'lod': return this.lodNode(n, cx);
      case 'call': return this.call(n, cx);
      default: throw new Residue(`unsupported formula element ${n.t}`);
    }
  }

  lodNode(n, cx) {
    if (n.kind === 'FIXED') {
      const h = this.fixedHelper(n, cx, this.cx.label);
      if (cx.mode === 'row' && cx.inAgg) {
        // an aggregate over a FIXED value: aggregate its per-row value
        const table = this.m.pickHome([...this.cx.tables], cx.ds);
        const fname = this.uniqueField(table, `${h.name} (row value)`);
        this.calcFields.push({ id: this.fieldId(table, fname), name: fname, table, type: 'number', hidden: true, english: `"${h.name}" on every row.`, formula: `\${metric:${h.name}}`, confidence: 'exact', source_expression: srcOf(n), source_language: 'tableau', source_ref: this.cx.label, notes: `part of ${this.cx.label}` });
        return N.ref(`${table}.${fname}`);
      }
      return N.ref(`metric:${h.name}`);
    }
    if (cx.mode !== 'agg') throw new Residue(`an ${n.kind} level of detail inside a row-level expression`);
    return this.part(this.lodStruct(n, cx, null), srcOf(n));
  }

  dimRef(d, cx) {
    if (d.t !== 'field') throw new Residue('a level of detail over an expression (only fields are supported)');
    const r = this.refOf(d, { ...cx, mode: 'row' });
    if (r.t !== 'ref' || r.name.startsWith('metric:') || r.name.startsWith('param:')) throw new Residue(`level of detail over [${d.name}], which is not a row-level field`);
    return r.name;
  }

  refOf(n, cx) {
    const r = this.m.resolve(cx.ds, n.name, n.ds);
    if (!r) throw new Residue(`unknown field [${n.ds ? `${n.ds}].[` : ''}${n.name}]`);
    if (r.kind === 'param') { this.cx.params.add(r.param); return N.ref(`param:${r.param.name}`); }
    if (r.kind === 'column') { this.cx.tables.add(r.table); return N.ref(`${r.table}.${r.column}`); }
    const res = this.lowerCalc(r.ds, r.name);
    if (!res) throw new Residue(`unknown calculation [${n.name}]`);
    // reading a calculation that isn't converted yet: the dependency stays explicit (its placeholder until it is)
    if (res.unresolved) {
      if (res.kind !== 'metric' && cx.mode !== 'row') throw new Residue(`it reads [${this.m.calc(r.ds, r.name)?.caption || n.name}], which isn't converted`);
      this.note(`reads "${res.name}", which isn't converted yet`);
    }
    if (res.kind === 'metric') {
      if (cx.mode === 'row') throw new Residue(`the aggregate [${res.name}] inside a row-level expression`);
      return N.ref(`metric:${res.name}`);
    }
    this.cx.tables.add(res.table);
    return N.ref(`${res.table}.${res.name}`);
  }

  readsAgg(n, cx) {
    let hit = false;
    const visit = (x) => {
      if (!x || hit) return;
      if (x.t === 'field') { const r = this.m.resolve(cx.ds, x.name, x.ds); if (r?.kind === 'calc' && this.isAgg(r.ds, r.name)) hit = true; return; }
      if (x.t === 'call' && (isAggCall(x) || TABLE_CALCS.has(x.fn))) { hit = true; return; }
      if (x.t === 'lod') { hit = true; return; }
      for (const v of Object.values(x)) {
        if (Array.isArray(v)) v.forEach((y) => (Array.isArray(y) ? y.forEach((z) => (Array.isArray(z) ? z.forEach(visit) : visit(z))) : visit(y)));
        else if (v && typeof v === 'object' && v.t) visit(v);
      }
    };
    visit(n);
    return hit;
  }

  unit(a, fn) {
    if (a?.t !== 'str') throw new Residue(`${fn} with a date part that is not written out`);
    const u = a.v.toLowerCase();
    return u;
  }

  call(n, cx) {
    const fn = n.fn; const a = n.args;
    const A = (i, c2 = cx) => this.L(a[i], c2);
    const need = (k) => { if (a.length < k) throw new Residue(`${fn}() needs ${k} argument(s)`); };
    // aggregates
    if (isAggCall(n)) {
      if (cx.mode !== 'agg') throw new Residue(`${fn}() inside another aggregate or a row-level expression`);
      const inner = { ...cx, mode: 'row', inAgg: true };
      // SUM([an aggregate calculation]): Tableau shows the calculation itself
      if (a[0]?.t === 'field') {
        const r = this.m.resolve(cx.ds, a[0].name, a[0].ds);
        if (r?.kind === 'calc' && this.isAgg(r.ds, r.name)) { this.note(`${fn}() over the aggregate calculation [${this.m.calc(r.ds, r.name)?.caption || a[0].name}] reads it as it is`); return this.refOf(a[0], cx); }
      }
      if (AGG[fn]) { need(1); return N.call(AGG[fn], [A(0, inner)]); }
      if (fn === 'ATTR') { need(1); this.note('ATTR shows * when a mark has several values; the neutral form shows the lowest (MIN)'); return N.call('MIN', [A(0, inner)]); }
      if (fn === 'PERCENTILE') { need(2); return N.call('PERCENTILE', [A(0, inner), A(1, { ...cx, mode: 'row' })]); }
      throw new Residue(`${fn}() has no neutral form`);
    }
    if (TABLE_CALCS.has(fn)) {
      if (cx.mode !== 'agg') throw new Residue(`table calculation ${fn}() inside an aggregate`);
      const s = this.tableCalc(n, cx);
      if (!s) throw new Residue(`table calculation ${fn}()`);
      if (!s.window && !s.grain) return s.ast;
      return this.part(s, srcOf(n));
    }
    if (/^RAWSQL/.test(fn)) throw new Residue(`${fn}() passes SQL straight to the database`);
    if (/^SCRIPT_/.test(fn)) throw new Residue(`${fn}() runs an external script (R / Python)`);
    if (/^REGEXP_/.test(fn)) throw new Residue(`${fn}() (regular expressions) has no neutral form`);
    switch (fn) {
      case 'ABS': case 'SQRT': case 'EXP': case 'LN': case 'SIGN': need(1); return N.call(fn, [A(0)]);
      case 'ROUND': need(1); return N.call('ROUND', a.length > 1 ? [A(0), A(1)] : [A(0), N.num(0)]);
      case 'CEILING': need(1); if (a.length > 1) throw new Residue('CEILING with a step'); return N.call('CEIL', [A(0)]);
      case 'FLOOR': need(1); if (a.length > 1) throw new Residue('FLOOR with a step'); return N.call('FLOOR', [A(0)]);
      case 'POWER': need(2); return N.call('POWER', [A(0), A(1)]);
      case 'SQUARE': need(1); return N.call('POWER', [A(0), N.num(2)]);
      case 'LOG': need(1); return a.length > 1 ? N.bin('/', N.call('LN', [A(0)]), N.call('LN', [A(1)])) : N.call('LOG10', [A(0)]);
      case 'DIV': need(2); return N.call('TRUNC', [N.bin('/', A(0), A(1))]);
      case 'MOD': need(2); return N.call('MOD', [A(0), A(1)]);
      case 'INT': need(1); return N.call('TRUNC', [A(0)]);
      case 'PI': return N.num(Math.PI);
      case 'FLOAT': need(1); return N.cast(A(0), 'NUMBER');
      case 'STR': need(1); if (this.typeOf(a[0], cx.ds) === 'date') this.note('STR() of a date: the text format follows the target'); return N.cast(A(0), 'TEXT');
      case 'DATE': need(1); return N.cast(A(0), 'DATE');
      case 'DATETIME': need(1); return N.cast(A(0), 'TIMESTAMP');
      case 'MAKEDATE': need(3); return N.call('DATE', [A(0), A(1), A(2)]);
      case 'MIN': need(2); return N.call('LEAST', [A(0), A(1)]);
      case 'MAX': need(2); return N.call('GREATEST', [A(0), A(1)]);
      case 'ZN': need(1); return N.call('COALESCE', [A(0), N.num(0)]);
      case 'IFNULL': need(2); return N.call('COALESCE', [A(0), A(1)]);
      case 'ISNULL': need(1); return N.isnull(A(0));
      case 'IIF': {
        need(2);
        const c = A(0);
        const whens = [[c, A(1)]];
        if (a[2]) whens.push([N.not(c), A(2)]);
        return N.case(whens, a[3] ? A(3) : null);
      }
      case 'LEN': need(1); return N.call('LENGTH', [A(0)]);
      case 'LEFT': case 'RIGHT': need(2); return N.call(fn, [A(0), A(1)]);
      case 'MID': need(2); return N.call('SUBSTR', a.length > 2 ? [A(0), A(1), A(2)] : [A(0), A(1)]);
      case 'UPPER': case 'LOWER': case 'TRIM': need(1); return N.call(fn, [A(0)]);
      case 'REPLACE': need(3); return N.call('REPLACE', [A(0), A(1), A(2)]);
      case 'CONTAINS': case 'STARTSWITH': case 'ENDSWITH': need(2); return N.call(fn, [A(0), A(1)]);
      case 'FIND': need(2); if (a.length > 2) throw new Residue('FIND with a start position'); return N.call('POSITION', [A(1), A(0)]);
      case 'SPLIT': {
        need(3);
        const k = intOf(a[2]);
        if (k === null || k < 1) throw new Residue('SPLIT counting from the end (negative token number)');
        return N.call('SPLIT_PART', [A(0), A(1), N.num(k)]);
      }
      case 'TODAY': return N.call('CURRENT_DATE');
      case 'NOW': return N.call('CURRENT_TIMESTAMP');
      case 'YEAR': case 'QUARTER': case 'MONTH': case 'DAY': need(1); return N.call(fn, [A(0)]);
      case 'WEEK': need(1); this.note('week numbers: Tableau counts weeks from Sunday by default; the target uses its own week numbering'); return N.call('WEEK', [A(0)]);
      case 'DATETRUNC': {
        need(2);
        const u = this.unit(a[0], fn);
        if (u === 'week') {
          const start = a[2]?.t === 'str' ? a[2].v.toLowerCase() : 'sunday';
          if (start === 'monday') return N.call('DATE_TRUNC', [N.str('week'), A(1)]);
          if (start !== 'sunday') throw new Residue(`weeks starting on ${start}`);
          this.note('weeks start on Sunday (Tableau\'s default week start)');
          return sundayWeek(A(1));
        }
        if (!UNITS.has(u)) throw new Residue(`DATETRUNC by ${u}`);
        return N.call('DATE_TRUNC', [N.str(u), A(1)]);
      }
      case 'DATEPART': {
        need(2);
        const u = this.unit(a[0], fn);
        if (u === 'weekday') return N.bin('+', N.call('DAYOFWEEK', [A(1)]), N.num(1));
        if (u === 'week') this.note('week numbers: Tableau counts weeks from Sunday by default; the target uses its own week numbering');
        if (!PART[u]) throw new Residue(`DATEPART of ${u}`);
        return N.call(PART[u], [A(1)]);
      }
      case 'DATENAME': {
        need(2);
        const u = this.unit(a[0], fn);
        if (u === 'month') return N.call('MONTHNAME_FULL', [A(1)]);
        if (u === 'weekday') return N.call('DAYNAME_FULL', [A(1)]);
        if (u === 'week') this.note('week numbers: Tableau counts weeks from Sunday by default; the target uses its own week numbering');
        if (!PART[u]) throw new Residue(`DATENAME of ${u}`);
        return N.cast(N.call(PART[u], [A(1)]), 'TEXT');
      }
      case 'DATEADD': {
        need(3);
        const u = this.unit(a[0], fn);
        if (!UNITS.has(u)) throw new Residue(`DATEADD by ${u}`);
        return N.call('DATEADD', [N.str(u), A(1), A(2)]);
      }
      case 'DATEDIFF': {
        need(3);
        const u = this.unit(a[0], fn);
        if (!UNITS.has(u)) throw new Residue(`DATEDIFF in ${u}`);
        if (u === 'week') this.note('DATEDIFF in weeks counts week boundaries; Tableau\'s weeks start on Sunday by default');
        return N.call('DATEDIFF', [N.str(u), A(1), A(2)]);
      }
      default:
        throw new Residue(`function ${fn}() has no neutral form`);
    }
  }

  // ------------------------------------------------------------------ types (for + and dates)
  typeOf(n, ds) {
    if (!n) return null;
    switch (n.t) {
      case 'num': return Number.isInteger(n.v) ? 'int' : 'num';
      case 'str': return 'str';
      case 'date': return 'date';
      case 'bool': return 'bool';
      case 'field': {
        const r = this.m.resolve(ds, n.name, n.ds);
        if (!r) return null;
        if (r.kind === 'param') return { text: 'str', date: 'date', timestamp: 'date', boolean: 'bool', integer: 'int' }[r.param.type] || 'num';
        if (r.kind === 'column') return { text: 'str', date: 'date', timestamp: 'date', boolean: 'bool', integer: 'int' }[r.type] || 'num';
        const c = this.m.calc(r.ds, r.name);
        if (c?.group) return 'str';
        const t = TYPE[c?.datatype];
        if (t) return { text: 'str', date: 'date', timestamp: 'date', boolean: 'bool', integer: 'int' }[t] || 'num';
        const ast = c && this.ast(c);
        return ast ? this.typeOf(ast, r.ds) : null;
      }
      case 'bin':
        if (['=', '<>', '<', '>', '<=', '>=', 'AND', 'OR'].includes(n.op)) return 'bool';
        if (n.op === '+') { const l = this.typeOf(n.l, ds); const r = this.typeOf(n.r, ds); return l === 'str' || r === 'str' ? 'str' : l === 'date' ? 'date' : 'num'; }
        if (n.op === '-' && this.typeOf(n.l, ds) === 'date') return this.typeOf(n.r, ds) === 'date' ? 'int' : 'date';
        return 'num';
      case 'un': return n.op === 'NOT' ? 'bool' : 'num';
      case 'in': return 'bool';
      case 'if': return this.typeOf(n.branches[0][1], ds) || this.typeOf(n.else, ds);
      case 'case': return this.typeOf(n.whens[0][1], ds) || this.typeOf(n.else, ds);
      case 'lod': return this.typeOf(n.expr, ds);
      case 'call':
        if (STR_FNS.has(n.fn)) return 'str';
        if (DATE_FNS.has(n.fn)) return 'date';
        if (BOOL_FNS.has(n.fn)) return 'bool';
        if (['MIN', 'MAX', 'ATTR', 'IFNULL', 'IIF', 'LOOKUP', 'PREVIOUS_VALUE', 'WINDOW_MIN', 'WINDOW_MAX', 'RUNNING_MIN', 'RUNNING_MAX'].includes(n.fn)) return this.typeOf(n.fn === 'IIF' ? n.args[1] : n.args[0], ds);
        if (NUM_FNS.has(n.fn)) return 'num';
        return null;
      default: return null;
    }
  }

  // ------------------------------------------------------------------ fields used on shelves
  // a dimension on a shelf (date parts become calculated fields) -> 'Table.Column'
  dimension(ref) {
    const r = this.m.resolve(ref.ds, ref.field);
    if (!r) return { gap: `field [${ref.field}] not found` };
    if (r.kind === 'param') return { gap: `parameter [${ref.field}] used as a field` };
    let base;
    if (r.kind === 'column') base = { table: r.table, name: r.column, type: r.type };
    else {
      const c = this.lowerCalc(r.ds, r.name);
      if (!c) return { gap: `calculation [${ref.field}] not found` };
      if (c.kind === 'metric') return { metric: c.name };
      base = { table: c.table, name: c.name, type: c.type, unresolved: c.unresolved };
    }
    const deriv = (ref.derivations || []).find((d) => DATE_DERIV[d]);
    if (!deriv) return { ref: `${base.table}.${base.name}`, unresolved: base.unresolved };
    const k = `${deriv}|${base.table}.${base.name}`;
    if (this.derived.has(k)) return { ref: this.derived.get(k) };
    const spec = DATE_DERIV[deriv];
    const src = N.ref(`${base.table}.${base.name}`);
    const fname = this.uniqueField(base.table, `${base.name} (${spec.suffix})`);
    const entry = { id: this.fieldId(base.table, fname), name: fname, table: base.table, type: spec.type, english: `${pretty(base.name)}: ${spec.suffix.toLowerCase()}${spec.note ? ` (${spec.note})` : ''}.`, formula: tidy(render(spec.f(src))), confidence: spec.note ? 'interpreted' : 'exact', ...(spec.note ? { notes: spec.note } : {}), source_expression: `${deriv}:[${ref.field}]`, source_language: 'tableau', source_ref: `${ref.field} (${spec.suffix})` };
    if (spec.sort) {
      const sname = this.uniqueField(base.table, `${base.name} (${spec.sort.suffix})`);
      this.calcFields.push({ id: this.fieldId(base.table, sname), name: sname, table: base.table, type: 'integer', english: `Sort order for ${fname}.`, formula: tidy(render(spec.sort.f(src))), confidence: 'exact', hidden: true, source_expression: `${deriv}:[${ref.field}]`, source_language: 'tableau', source_ref: `${ref.field} (${spec.sort.suffix})` });
      entry.sort_by = sname;
    }
    this.calcFields.push(entry);
    this.derived.set(k, `${base.table}.${fname}`);
    return { ref: `${base.table}.${fname}` };
  }

  // a measure on a shelf -> 'metric:Name' (an implicit aggregation gets its own metric)
  measure(ref, aggOverride) {
    const internal = /^__tableau_internal_object_id__/.test(ref.field);
    const r = internal ? null : this.m.resolve(ref.ds, ref.field);
    const core = aggOverride || (ref.derivations || []).find((d) => SHELF_AGG[d] || d === 'usr' || d === 'none' || d === 'attr') || 'none';
    if (internal) {
      // "Orders (Count)": rows of one logical table
      const id = ref.field.replace(/^__tableau_internal_object_id__\.?\[?/, '').replace(/\]$/, '');
      const t = [...this.m.tables.values()].find((x) => x.source_ref === id || id.startsWith(x.source_ref)) || this.m.tables.get(this.m.dsInfo.get(ref.ds)?.primary);
      if (!t) return { gap: `row count of an unknown table` };
      return { metric: this.implicitMetric('COUNT', null, t.name, `Count of ${t.name}`, `COUNT(${ref.field})`) };
    }
    if (!r) return { gap: `field [${ref.field}] not found` };
    if (r.kind === 'param') return { gap: `parameter [${ref.field}] shown as a value` };
    if (r.kind === 'calc') {
      const c = this.lowerCalc(r.ds, r.name);
      if (!c) return { gap: `calculation [${ref.field}] not found` };
      if (c.kind === 'metric') return { metric: c.name, unresolved: c.unresolved };
      if (c.auto) return { metric: this.implicitMetric('COUNT', null, c.table, 'Number of Records', 'SUM([Number of Records])') };
      const agg = SHELF_AGG[core] || 'SUM';
      return { metric: this.implicitMetric(agg, `${c.table}.${c.name}`, c.table, `${AGG_LABEL[agg]} of ${c.name}`, `${agg}([${ref.field}])`), unresolved: c.unresolved };
    }
    const agg = SHELF_AGG[core] || (r.type === 'text' || r.type === 'date' || r.type === 'timestamp' ? 'COUNT' : 'SUM');
    return { metric: this.implicitMetric(agg, `${r.table}.${r.column}`, r.table, `${AGG_LABEL[agg]} of ${r.column}`, `${agg}([${ref.field}])`) };
  }

  implicitMetric(agg, ref, table, label, src) {
    const k = `${agg}|${ref || `rows:${table}`}`;
    if (this.implicit.has(k)) return this.implicit.get(k);
    const name = this.uniqueMetric(label);
    const ast = ref ? N.call(agg, [N.ref(ref)]) : N.call('COUNT', [N.num(1)]);
    this.metrics.push({ id: this.metricId(name), name, english: `${english(ast).replace(/^./, (x) => x.toUpperCase())}${ref ? '' : ` of ${table}`}.`, formula: tidy(render(ast)), home_table: table, confidence: 'exact', source_expression: src, source_language: 'tableau', source_ref: label });
    this.implicit.set(k, name);
    return name;
  }
}

// ------------------------------------------------------------------ helpers

// IF c THEN x END / IIF(c, x, NULL) / IIF(c, x) -> { cond, value }
function condOnly(n) {
  if (n.t === 'if' && n.branches.length === 1 && (!n.else || n.else.t === 'null')) return { cond: n.branches[0][0], value: n.branches[0][1] };
  if (n.t === 'call' && n.fn === 'IIF' && (n.args.length === 2 || (n.args.length === 3 && n.args[2].t === 'null'))) return { cond: n.args[0], value: n.args[1] };
  return null;
}
function intOf(n) {
  if (n?.t === 'num' && Number.isInteger(n.v)) return n.v;
  if (n?.t === 'un' && n.op === '-' && n.e.t === 'num' && Number.isInteger(n.e.v)) return -n.e.v;
  return null;
}
function struct(s) {
  return { ...(s.filters?.length ? { filters: s.filters } : {}), ...(s.grain ? { grain: s.grain } : {}), ...(s.window ? { window: s.window } : {}) };
}
function metricEnglish(s) {
  const e = english(s.ast);
  const st = structureEnglish({ filters: s.filters || [], grain: s.grain, window: s.window }, s.filterAsts || []);
  const extra = s.grain?.type === 'exclude' ? `, ignoring the view's split by ${s.grain.dimensions.map((d) => pretty(d.split('.').slice(1).join('.'))).join(', ')}` : s.window?.type === 'moving_average' ? `, averaged over the ${s.window.frame.preceding} previous and ${s.window.frame.following} next marks` : s.window?.type === 'dense_rank' ? ' (ranked without gaps)' : '';
  return `${e[0].toUpperCase()}${e.slice(1)}${st ? `, ${st}` : ''}${extra}.`;
}
function formatFor(code) {
  if (/^p/i.test(code)) return '0.0%';
  if (/^c/i.test(code)) return '$#,##0.00';
  if (/^n/i.test(code)) return '#,##0.##';
  return undefined;
}
// a readable rendering of a Tableau subtree, for source_expression of hidden parts
export function srcOf(n) {
  switch (n.t) {
    case 'num': return String(n.v);
    case 'str': return `"${n.v}"`;
    case 'date': return `#${n.v}#`;
    case 'bool': return n.v ? 'TRUE' : 'FALSE';
    case 'null': return 'NULL';
    case 'field': return `${n.ds ? `[${n.ds}].` : ''}[${n.name}]`;
    case 'bin': return `${srcOf(n.l)} ${n.op} ${srcOf(n.r)}`;
    case 'un': return n.op === 'NOT' ? `NOT ${srcOf(n.e)}` : `-${srcOf(n.e)}`;
    case 'in': return `${srcOf(n.e)}${n.not ? ' NOT' : ''} IN (${n.list.map(srcOf).join(', ')})`;
    case 'call': return `${n.fn}(${n.args.map(srcOf).join(', ')})`;
    case 'lod': return `{${n.kind}${n.dims.length ? ` ${n.dims.map(srcOf).join(', ')}` : ''} : ${srcOf(n.expr)}}`;
    case 'if': return `IF ${n.branches.map(([c, v]) => `${srcOf(c)} THEN ${srcOf(v)}`).join(' ELSEIF ')}${n.else ? ` ELSE ${srcOf(n.else)}` : ''} END`;
    case 'case': return `CASE ${srcOf(n.subject)} ${n.whens.map(([vs, r]) => `WHEN ${vs.map(srcOf).join(', ')} THEN ${srcOf(r)}`).join(' ')}${n.else ? ` ELSE ${srcOf(n.else)}` : ''} END`;
    default: return '?';
  }
}
export { CalcSyntaxError };
