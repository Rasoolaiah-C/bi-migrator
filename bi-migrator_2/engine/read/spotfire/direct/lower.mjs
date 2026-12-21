// Spotfire expression syntax tree (expr.mjs) -> neutral formula + grain / window, with no Power BI model in between.
//
//   row mode  (a calculated column): row-level logic on one data table. An aggregation in a calculated column is
//             computed over the whole data table before any filtering (Spotfire's rule); with OVER ([Col], ...) it is
//             per those columns. Either becomes a hidden metric with a `fixed` grain, read on every row.
//   agg mode  (a custom expression on a visual axis): aggregations of the visual's data table. OVER navigates the
//             visual's axes: [Axis.X] / [Col] / Parent / All / Intersect -> a `fixed` grain that keeps the report
//             selections; Previous / Next / AllPrevious / PreviousPeriod / LastPeriods -> a `window` along that axis.
//
// What has no faithful neutral form throws Residue; the caller turns it into an unresolved item + gap + residue entry.

import crypto from 'node:crypto';
import { N, Residue, render, tidy, english, structureEnglish, pretty } from '../../../summary/neutral.mjs';
import { parseExpr, SpotfireSyntaxError, label } from './expr.mjs';

export const hash = (...p) => crypto.createHash('sha1').update(p.map(String).join('|')).digest('hex').slice(0, 8);
export const slug = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'x';

export const AGG = { SUM: 'SUM', AVG: 'AVG', MIN: 'MIN', MAX: 'MAX', COUNT: 'COUNT', UNIQUECOUNT: 'COUNT_DISTINCT', MEDIAN: 'MEDIAN', STDDEV: 'STDDEV', VAR: 'VARIANCE' };
// Spotfire aggregations with no neutral aggregate (row order, binned statistics, outliers ...)
const AGG_OTHER = new Set(['FIRST', 'LAST', 'COUNTBIG', 'PERCENTILE', 'P10', 'P90', 'Q1', 'Q3', 'IQR', 'LAV', 'UAV', 'LIF', 'UIF', 'LOF', 'UOF', 'L95', 'U95', 'MOSTCOMMON', 'MEANDEVIATION', 'MEDIANABSOLUTEDEVIATION', 'PRODUCT', 'RANGE', 'STDERR', 'OUTLIERS', 'PCTOUTLIERS', 'VALUEFORMAX', 'VALUEFORMIN', 'CONCATENATE_AGG', 'UNIQUECONCATENATE', 'AVGOFDISTINCT', 'SUMOFDISTINCT', 'CUMULATIVESUM', 'WEIGHTEDAVERAGE', 'GEOMETRICMEAN', 'CONCATENATEALL']);
const ROW_WINDOW = new Set(['RANK', 'DENSERANK', 'RANKREAL', 'ROWID', 'BASEROWID']);
const UNITS = { year: 'year', yy: 'year', yyyy: 'year', quarter: 'quarter', qq: 'quarter', q: 'quarter', month: 'month', mm: 'month', m: 'month', week: 'week', wk: 'week', ww: 'week', day: 'day', dd: 'day', d: 'day', hour: 'hour', hh: 'hour', minute: 'minute', mi: 'minute', n: 'minute', second: 'second', ss: 'second', s: 'second' };
const PART_FN = { year: 'YEAR', quarter: 'QUARTER', month: 'MONTH', week: 'WEEK', day: 'DAY', hour: 'HOUR', minute: 'MINUTE', weekday: 'DAYOFWEEK', dayofweek: 'DAYOFWEEK', dw: 'DAYOFWEEK' };
const SIMPLE = { UPPER: 'UPPER', LOWER: 'LOWER', TRIM: 'TRIM', LEN: 'LENGTH', LEFT: 'LEFT', RIGHT: 'RIGHT', ABS: 'ABS', CEILING: 'CEIL', FLOOR: 'FLOOR', SQRT: 'SQRT', EXP: 'EXP', LN: 'LN', LOG10: 'LOG10', SIGN: 'SIGN', POWER: 'POWER', MOD: 'MOD', YEAR: 'YEAR', QUARTER: 'QUARTER', MONTH: 'MONTH', DAY: 'DAY', DAYOFMONTH: 'DAY', HOUR: 'HOUR', MINUTE: 'MINUTE', DAYOFWEEK: 'DAYOFWEEK', SUBSTITUTE: 'REPLACE' };
const ARITY = { UPPER: 1, LOWER: 1, TRIM: 1, LEN: 1, LEFT: 2, RIGHT: 2, ABS: 1, CEILING: 1, FLOOR: 1, SQRT: 1, EXP: 1, LN: 1, LOG10: 1, SIGN: 1, POWER: 2, MOD: 2, YEAR: 1, QUARTER: 1, MONTH: 1, DAY: 1, DAYOFMONTH: 1, HOUR: 1, MINUTE: 1, DAYOFWEEK: 1, SUBSTITUTE: 3 };
const CAST = { STRING: 'TEXT', REAL: 'NUMBER', INTEGER: 'INTEGER', DATE: 'DATE', DATETIME: 'TIMESTAMP', BOOLEAN: 'BOOLEAN' };
const NAV = new Set(['PREVIOUS', 'NEXT', 'ALLPREVIOUS', 'ALLNEXT', 'PREVIOUSPERIOD', 'NEXTPERIOD', 'PARALLELPERIOD', 'LASTPERIODS', 'LASTVALUE', 'FIRSTVALUE']);

// Spotfire data type -> summary column type
export const TYPE = { string: 'text', integer: 'integer', int: 'integer', long: 'integer', longinteger: 'integer', real: 'number', singlereal: 'number', decimal: 'number', currency: 'number', double: 'number', datetime: 'timestamp', date: 'date', time: 'text', timespan: 'text', boolean: 'boolean', binary: 'text' };
export const typeOfData = (dt) => TYPE[String(dt || '').toLowerCase().replace(/\s+/g, '')] || 'text';

const isAggCall = (n) => n?.t === 'call' && (AGG[n.fn] || AGG_OTHER.has(n.fn));
export function hasAgg(n) {
  let found = false;
  const visit = (x) => {
    if (!x || typeof x !== 'object' || found) return;
    if (x.t === 'over' || isAggCall(x)) { found = true; return; }
    for (const v of Object.values(x)) { if (Array.isArray(v)) v.forEach((y) => (Array.isArray(y) ? y.forEach(visit) : visit(y))); else if (v && typeof v === 'object') visit(v); }
  };
  visit(n);
  return found;
}

// Spotfire syntax tree -> Spotfire text (for helper metrics' source_expression)
export function unparse(n) {
  const col = (x) => `[${String(x).replace(/]/g, ']]')}]`;
  switch (n.t) {
    case 'num': return String(n.v);
    case 'str': return `"${n.v.replace(/"/g, '\\"')}"`;
    case 'bool': return n.v ? 'true' : 'false';
    case 'null': return 'null';
    case 'col': return n.table ? `${col(n.table)}.${col(n.name)}` : col(n.name);
    case 'prop': return n.raw;
    case 'call': return `${n.name}(${n.args.map(unparse).join(', ')})`;
    case 'over': return `${unparse(n.agg)} OVER (${unparse(n.node)})`;
    case 'bin': return `${unparse(n.l)} ${n.op.length > 1 && /[A-Z]/.test(n.op) ? n.op.toLowerCase() : n.op} ${unparse(n.r)}`;
    case 'not': return `not ${unparse(n.e)}`;
    case 'neg': return `-${unparse(n.e)}`;
    case 'case': return `case${n.subject ? ` ${unparse(n.subject)}` : ''} ${n.whens.map(([c, v]) => `when ${unparse(c)} then ${unparse(v)}`).join(' ')}${n.else ? ` else ${unparse(n.else)}` : ''} end`;
    case 'in': return `${unparse(n.e)}${n.not ? ' not' : ''} in (${n.list.map(unparse).join(', ')})`;
    case 'isnull': return `${unparse(n.e)} is${n.not ? ' not' : ''} null`;
    case 'then': return `${unparse(n.l)} THEN ${unparse(n.r)}`;
    default: return '?';
  }
}

const cap = (s) => (s ? s[0].toUpperCase() + s.slice(1) : s);
const refWords = (r) => pretty(String(r).split('.').slice(1).join('.') || r);

export class SpotfireLowering {
  // model: { tableOf(name|source_id) -> rec, params: Map(name -> param) }, rec = { name, cols: Map(name -> { type }) }
  constructor(model, { gap }) {
    this.m = model; this.gapFn = gap;
    this.metrics = []; this.calcFields = []; this.residue = [];
    this.metricNames = new Set(); this.metricByKey = new Map(); this.derived = new Map();
  }

  // ------------------------------------------------------------------ naming / ids
  uniqueMetric(base) {
    let n = String(base || 'Metric').replace(/[{}$]/g, '').trim() || 'Metric'; const b = n; let k = 2;
    while (this.metricNames.has(n.toLowerCase())) n = `${b} (${k++})`;
    this.metricNames.add(n.toLowerCase());
    return n;
  }
  uniqueField(rec, base) {
    const clean = String(base || 'Field').replace(/[{}$]/g, '').trim() || 'Field';
    const taken = (x) => rec.cols.has(x) || [...rec.cols.keys()].some((c) => c.toLowerCase() === x.toLowerCase());
    let n = clean; let k = 2;
    while (taken(n)) n = `${clean} (${k++})`;
    return n;
  }
  fieldId(table, name) { return `cf-${slug(table)}-${slug(name)}-${hash(table, name)}`; }
  metricId(name) { return `m-${slug(name)}-${hash(name)}`; }

  // ------------------------------------------------------------------ columns
  column(n, cx) {
    let rec = cx.rec; let name = n.name;
    if (n.table) {
      rec = this.m.tableOf(n.table);
      if (!rec) throw new Residue(`data table [${n.table}] is not in the export`);
    } else if (!rec.cols.has(name) && name.includes('.')) {
      // `[Table.Column]` written as one name (an axis may carry it that way)
      const i = name.indexOf('.'); const r2 = this.m.tableOf(name.slice(0, i));
      if (r2?.cols.has(name.slice(i + 1))) { rec = r2; name = name.slice(i + 1); }
    }
    if (!rec.cols.has(name)) {
      const ci = [...rec.cols.keys()].find((c) => c.toLowerCase() === name.toLowerCase());
      if (!ci) throw new Residue(`column [${name}] is not in data table ${rec.name}`);
      name = ci;
    }
    if (rec !== cx.rec && cx.mode === 'row') throw new Residue(`a calculated column of ${cx.rec.name} reads [${rec.name}].[${name}] from another data table`);
    if (rec !== cx.rec && cx.mode === 'agg' && !cx.inAgg) throw new Residue(`[${rec.name}].[${name}] is read row by row from another data table`);
    if (rec !== cx.rec) cx.tables.add(rec.name);
    return { ref: `${rec.name}.${name}`, type: rec.cols.get(name).type };
  }

  // ------------------------------------------------------------------ types
  typeOf(n, cx) {
    const T = (x) => this.typeOf(x, cx);
    switch (n.t) {
      case 'num': return Number.isInteger(n.v) ? 'integer' : 'number';
      case 'str': return 'text';
      case 'bool': return 'boolean';
      case 'null': return null;
      case 'col': try { return this.column(n, { ...cx, mode: 'agg', inAgg: true, tables: new Set() }).type; } catch { return null; }
      case 'prop': return this.m.params.get(n.name)?.type || null;
      case 'over': return T(n.agg);
      case 'not': case 'in': case 'isnull': return 'boolean';
      case 'neg': return T(n.e);
      case 'case': return [...n.whens.map((w) => w[1]), n.else].filter(Boolean).map(T).find(Boolean) || null;
      case 'bin': {
        if (['=', '<>', '<', '<=', '>', '>=', 'AND', 'OR'].includes(n.op)) return 'boolean';
        if (n.op === '&') return 'text';
        if (n.op === '/' || n.op === '^') return 'number';
        const l = T(n.l); const r = T(n.r);
        if (['date', 'timestamp'].includes(l)) return l;
        return l === 'integer' && r === 'integer' ? 'integer' : 'number';
      }
      case 'call': {
        const f = n.fn; const a0 = n.args[0] && T(n.args[0]);
        if (['COUNT', 'UNIQUECOUNT', 'YEAR', 'QUARTER', 'MONTH', 'WEEK', 'DAY', 'DAYOFMONTH', 'HOUR', 'MINUTE', 'DAYOFWEEK', 'DATEDIFF', 'DATEPART', 'LEN', 'INTEGER'].includes(f)) return 'integer';
        if (['DATETRUNC', 'DATEADD'].includes(f)) return T(n.args[n.args.length - 1]);
        if (['MIN', 'MAX', 'SN', 'ABS', 'FIRST', 'LAST'].includes(f)) return a0;
        if (f === 'SUM') return a0 === 'integer' ? 'integer' : 'number';
        if (['IF'].includes(f)) return (n.args[1] && T(n.args[1])) || (n.args[2] && T(n.args[2]));
        if (f === 'TODAY' || f === 'DATE') return 'date';
        if (f === 'DATETIMENOW' || f === 'DATETIME') return 'timestamp';
        if (['STRING', 'UPPER', 'LOWER', 'TRIM', 'LEFT', 'RIGHT', 'MID', 'SUBSTITUTE', 'CONCATENATE'].includes(f)) return 'text';
        if (['ISNULL', 'BOOLEAN'].includes(f)) return 'boolean';
        if (f === 'DOCUMENTPROPERTY') return this.m.params.get(n.args[0]?.v)?.type || null;
        return 'number';
      }
      default: return null;
    }
  }

  // ------------------------------------------------------------------ the lowering
  L(n, cx) {
    const L = (x, c = cx) => this.L(x, c);
    switch (n.t) {
      case 'num': return N.num(n.v);
      case 'str': return N.str(n.v);
      case 'bool': return N.bool(n.v);
      case 'null': return N.null();
      case 'col': {
        if (cx.mode === 'agg' && !cx.inAgg && !cx.allowRow) throw new Residue(`[${n.name}] is used outside an aggregation in an aggregated expression`);
        return N.ref(this.column(n, cx).ref);
      }
      case 'prop': return this.param(n.name, n.raw, cx, true);
      case 'not': return N.not(L(n.e));
      case 'neg': return N.neg(L(n.e));
      case 'isnull': return N.isnull(L(n.e), n.not);
      case 'in': return N.in(L(n.e), n.list.map((x) => L(x)), n.not);
      case 'case': return N.case(n.whens.map(([c, v]) => [L(c), L(v)]), n.else ? L(n.else) : null, n.subject ? L(n.subject) : null);
      case 'then': throw new Residue('post-aggregation expression (THEN) — computed on the visual\'s aggregated values');
      case 'bin': {
        if (n.op === '&') return N.bin('||', L(n.l), L(n.r));
        if (n.op === '^') return N.call('POWER', [L(n.l), L(n.r)]);
        if (n.op === '%') return N.call('MOD', [L(n.l), L(n.r)]);
        return N.bin(n.op, L(n.l), L(n.r));
      }
      case 'over': return this.over(n, cx, false);
      case 'call': return this.call(n, cx);
      default: throw new Residue(`${n.t} expression`);
    }
  }

  param(name, raw, cx, substitution) {
    const p = this.m.params.get(name);
    if (!p) throw new Residue(`document property ${raw || name} is not in the export`);
    // ${Prop} pastes the property's text into the expression: a number / boolean pastes as that literal value
    if (substitution && !['number', 'integer', 'boolean'].includes(p.type)) throw new Residue(`${raw} pastes the text of the ${p.type} property ${name} into the expression (text substitution)`);
    cx.params?.add(p);
    return N.ref(`param:${p.name}`);
  }

  call(n, cx) {
    const f = n.fn; const a = n.args;
    const L = (x) => this.L(x, cx);
    const need = (k) => { if (a.length !== k) throw new Residue(`${n.name}() with ${a.length} argument(s)`); };
    const unit = (x) => {
      const u = x?.t === 'str' ? UNITS[x.v.toLowerCase()] : null;
      if (!u) throw new Residue(`${n.name}() unit ${x ? unparse(x) : '(none)'}`);
      return u;
    };
    if (AGG[f] || AGG_OTHER.has(f)) return this.aggregate(n, cx);
    if (ROW_WINDOW.has(f)) throw new Residue(`${n.name}() ranks or numbers rows (a cross-row calculation with no neutral row-level form)`);
    if (NAV.has(f) || f === 'ALL' || f === 'INTERSECT' || f === 'PARENT') throw new Residue(`${n.name}() outside an OVER expression`);
    if (SIMPLE[f]) { need(ARITY[f]); return N.call(SIMPLE[f], a.map(L)); }
    switch (f) {
      case 'IF':
        if (a.length < 2 || a.length > 3) throw new Residue(`If() with ${a.length} arguments`);
        return N.case([[L(a[0]), L(a[1])]], a[2] ? L(a[2]) : null);
      case 'SN': need(2); return N.call('COALESCE', a.map(L));
      case 'ISNULL': need(1); return N.isnull(L(a[0]));
      case 'ROUND': if (a.length !== 1 && a.length !== 2) need(2); return N.call('ROUND', a.length === 1 ? [L(a[0]), N.num(0)] : a.map(L));
      case 'MID': need(3); return N.call('SUBSTR', a.map(L));
      case 'CONCATENATE': { if (!a.length) throw new Residue('Concatenate() with no arguments'); const parts = a.map((x) => (['text', null].includes(this.typeOf(x, cx)) ? L(x) : N.cast(L(x), 'TEXT'))); return parts.slice(1).reduce((acc, x) => N.bin('||', acc, x), parts[0]); }
      case 'STRING': case 'REAL': case 'INTEGER': case 'DATETIME': case 'BOOLEAN': need(1); return N.cast(L(a[0]), CAST[f]);
      case 'DATE': if (a.length === 1) return N.cast(L(a[0]), 'DATE'); throw new Residue('Date() from year, month and day parts');
      case 'TODAY': need(0); return N.call('CURRENT_DATE');
      case 'DATETIMENOW': need(0); return N.call('CURRENT_TIMESTAMP');
      case 'WEEK': need(1); cx.notes.push('Week(): Spotfire numbers weeks by the analysis culture; the target uses its own week numbering'); return N.call('WEEK', [L(a[0])]);
      case 'DATETRUNC': {
        need(2); const u = unit(a[0]);
        if (u === 'week') cx.notes.push('DateTrunc("week"): Spotfire starts weeks by the analysis culture; the target uses its own week start');
        return N.call('DATE_TRUNC', [N.str(u), L(a[1])]);
      }
      case 'DATEDIFF': need(3); return N.call('DATEDIFF', [N.str(unit(a[0])), L(a[1]), L(a[2])]);
      case 'DATEADD': need(3); return N.call('DATEADD', [N.str(unit(a[0])), L(a[1]), L(a[2])]);
      case 'DATEPART': { need(2); const fn = a[0]?.t === 'str' && (PART_FN[a[0].v.toLowerCase()] || PART_FN[UNITS[a[0].v.toLowerCase()]]); if (!fn) throw new Residue(`DatePart() part ${unparse(a[0])}`); return N.call(fn, [L(a[1])]); }
      case 'DOCUMENTPROPERTY': if (a[0]?.t !== 'str') throw new Residue('DocumentProperty() with a computed name'); return this.param(a[0].v, `DocumentProperty("${a[0].v}")`, cx, false);
      default: throw new Residue(`function ${n.name}() has no neutral form`);
    }
  }

  aggregate(n, cx) {
    const f = n.fn;
    if (!AGG[f]) throw new Residue(`aggregation ${n.name}() has no neutral form`);
    if (cx.inAgg) throw new Residue(`${n.name}() inside another aggregation`);
    if (cx.mode === 'row') return this.rowAggregate({ t: 'over', agg: n, node: null }, cx);
    const inner = { ...cx, inAgg: true };
    if (f === 'COUNT' && n.args.length === 0) return N.call('COUNT', [N.num(1)]);
    if (n.args.length !== 1) throw new Residue(`${n.name}() with ${n.args.length} arguments (an aggregation over several columns)`);
    const arg = this.L(n.args[0], inner);
    return AGG[f] === 'COUNT_DISTINCT' ? N.call('COUNT_DISTINCT', [arg]) : N.call(AGG[f], [arg]);
  }

  // an aggregation in a calculated column: over the whole data table (before filtering), or per the OVER columns
  rowAggregate(o, cx) {
    const dims = [];
    if (o.node) {
      const add = (x) => {
        if (x.t === 'col' && /^Axis\./i.test(x.name) && !x.table) throw new Residue(`OVER refers to the visualization axis [${x.name}]; a calculated column has no axes`);
        if (x.t === 'col') { dims.push(this.column(x, { ...cx, mode: 'row' }).ref); return; }
        if (x.t === 'call' && x.fn === 'INTERSECT') { x.args.forEach(add); return; }
        if (x.t === 'call' && x.fn === 'ALL' && !x.args.length) return;
        if (x.t === 'call' && x.fn === 'ALL') { x.args.forEach((y) => { if (y.t === 'col' && /^Axis\./i.test(y.name)) throw new Residue(`OVER refers to the visualization axis [${y.name}]; a calculated column has no axes`); }); throw new Residue('All(...) over columns in a calculated column'); }
        throw new Residue(`OVER (${unparse(x)}) in a calculated column — a cross-row navigation with no neutral row-level form`);
      };
      add(o.node);
    }
    const aggCx = { ...cx, mode: 'agg', inAgg: false, tables: new Set(), notes: cx.notes };
    const n = this.aggregate(o.agg, aggCx);
    const grain = { type: 'fixed', dimensions: [...new Set(dims)] };
    const name = this.helper(cx, n, { grain }, unparse(o.node ? o : o.agg), dims.length
      ? `${cap(english(n))} per ${dims.map(refWords).join(', ')}, over the whole table (before any filtering), on every row.`
      : `${cap(english(n))} over the whole table (before any filtering), the same on every row.`);
    return N.ref(`metric:${name}`);
  }

  // a hidden metric for part of an expression (shared by identical parts)
  helper(cx, n, struct, source, englishText, notes = []) {
    const formula = tidy(render(n));
    const key = `${cx.rec.name}|${formula}|${JSON.stringify(struct)}`;
    if (this.metricByKey.has(key)) return this.metricByKey.get(key);
    const name = this.uniqueMetric(`${cx.label} (part ${++cx.parts})`);
    this.metricByKey.set(key, name);
    this.metrics.push({ id: this.metricId(name), name, hidden: true, english: englishText || `${cap(english(n))}${struct ? `, ${structureEnglish(struct)}` : ''}.`, formula, home_table: cx.rec.name, ...struct, ...(notes.length ? { confidence: 'interpreted', notes: notes.join('; ') } : { confidence: 'exact' }), source_expression: source, source_language: 'spotfire', source_ref: cx.sourceRef, notes: notes.length ? notes.join('; ') : `part of ${cx.label}` });
    return name;
  }

  // agg-mode OVER: the aggregation + a grain / window from the node expression. top: it is the whole expression
  over(o, cx, top) {
    if (cx.mode === 'row') return this.rowAggregate(o, cx);
    if (cx.inAgg) throw new Residue('OVER inside an aggregation');
    const n = this.aggregate(o.agg, cx);
    const notes = [];
    const struct = this.node(o.node, cx, o.agg, notes);
    if (top) return { n, struct, notes };
    const name = this.helper(cx, n, struct, unparse(o), null, notes);
    return N.ref(`metric:${name}`);
  }

  axisDims(name, cx) {
    const key = String(name).replace(/^Axis\./i, '').toLowerCase().replace(/[^a-z]/g, '');
    const ax = cx.axes?.get(key) || (key === 'x' && cx.axes?.get('category')) || (key === 'category' && cx.axes?.get('x'));
    if (!ax) throw new Residue(`OVER refers to [${name}], an axis the export doesn't describe for this visual`);
    if (!ax.length) throw new Residue(`OVER refers to [${name}], which has no column on it`);
    return ax;
  }

  node(node, cx, agg, notes) {
    const sets = []; let nav = null;
    const isAxis = (x) => x?.t === 'col' && !x.table && /^Axis\./i.test(x.name);
    const navAxis = (x, fn) => { if (!isAxis(x)) throw new Residue(`${fn}() over ${x ? unparse(x) : 'nothing'} (only an axis can be navigated)`); return this.axisDims(x.name, cx); };
    const visit = (x) => {
      if (isAxis(x)) { sets.push(...this.axisDims(x.name, cx)); return; }
      if (x.t === 'col') { sets.push(this.column(x, { ...cx, inAgg: true }).ref); return; }
      if (x.t !== 'call') throw new Residue(`OVER (${unparse(x)})`);
      const f = x.fn;
      if (f === 'INTERSECT') { x.args.forEach(visit); return; }
      if (f === 'ALL') { for (const y of x.args) if (isAxis(y)) this.axisDims(y.name, cx); return; }
      if (f === 'PARENT') { const d = navAxis(x.args[0], 'Parent'); sets.push(...d.slice(0, -1)); return; }
      if (nav) throw new Residue('OVER with two navigations');
      if (f === 'PREVIOUS' || f === 'NEXT') { if (x.args.length !== 1) throw new Residue(`${x.name}() with an offset`); nav = { type: 'lookup', order_by: navAxis(x.args[0], x.name), offset: f === 'PREVIOUS' ? -1 : 1 }; return; }
      if (f === 'ALLPREVIOUS') { nav = { type: 'running_total', order_by: navAxis(x.args[0], x.name) }; if (agg.fn !== 'SUM') throw new Residue(`AllPrevious() over ${agg.name}() (a running ${agg.name.toLowerCase()}, not a running total)`); return; }
      if (f === 'PREVIOUSPERIOD' || f === 'NEXTPERIOD') {
        nav = { type: 'lookup', order_by: navAxis(x.args[0], x.name), offset: f === 'PREVIOUSPERIOD' ? -1 : 1 };
        notes.push(`${x.name}() takes the ${f === 'PREVIOUSPERIOD' ? 'previous' : 'next'} calendar period even when it has no rows; here it is the ${f === 'PREVIOUSPERIOD' ? 'previous' : 'next'} value shown along the axis`);
        return;
      }
      if (f === 'LASTPERIODS') {
        const k = x.args[0]?.t === 'num' ? x.args[0].v : NaN;
        if (!Number.isInteger(k) || k < 1 || agg.fn !== 'AVG') throw new Residue(`LastPeriods(${x.args.map(unparse).join(', ')}) over ${agg.name}() (only a moving average has a neutral form)`);
        nav = { type: 'moving_average', order_by: navAxis(x.args[1], x.name), frame: { preceding: k - 1, following: 0 } };
        return;
      }
      throw new Residue(`OVER (${x.name}(...)) has no neutral form`);
    };
    visit(node);
    const dims = [...new Set(sets)];
    if (!nav) return { grain: { type: 'fixed', dimensions: dims, keep_selections: true } };
    const others = [...new Set([...(cx.visualDims || [])])].filter((d) => !nav.order_by.includes(d) && !dims.includes(d));
    if (others.length) notes.push(`Spotfire moves along ${nav.order_by.map(refWords).join(', ')} across every ${others.map(refWords).join(', ')} at once (they are not in the OVER); a target that restarts the calculation for each ${others.map(refWords).join(', ')} differs`);
    const w = { type: nav.type, order_by: nav.order_by, partition_by: dims, ...(nav.offset !== undefined ? { offset: nav.offset } : {}), ...(nav.frame ? { frame: nav.frame } : {}) };
    return { window: w };
  }

  // ------------------------------------------------------------------ entry points
  ctx(rec, mode, extra = {}) { return { rec, mode, notes: [], params: new Set(), tables: new Set(), parts: 0, label: extra.label || '', sourceRef: extra.sourceRef, axes: extra.axes, visualDims: extra.visualDims, allowRow: !!extra.allowRow }; }

  // a calculated column of a data table -> calculated field (or an unresolved one)
  calcColumn(rec, c) {
    const cx = this.ctx(rec, 'row', { label: c.name, sourceRef: c.source_id });
    const type = typeOfData(c.data_type);
    const base = { source_expression: c.expression, source_language: 'spotfire', source_ref: c.source_id || `${rec.name}.${c.name}` };
    const snap = this.snapshot();
    try {
      const ast = parseExpr(c.expression);
      const n = this.L(ast, cx);
      this.usedBy(cx, c.name);
      this.calcFields.push({ id: this.fieldId(rec.name, c.name), name: c.name, table: rec.name, type, english: `${pretty(c.name)}: ${english(n)}.`, formula: tidy(render(n)), ...this.conf(cx), ...base });
      return true;
    } catch (e) {
      if (!(e instanceof Residue) && !(e instanceof SpotfireSyntaxError)) throw e;
      this.rollback(snap);
      const id = this.fieldId(rec.name, c.name);
      this.calcFields.push({ id, name: c.name, table: rec.name, type, english: `Not converted automatically: ${e.message}.`, formula: null, confidence: 'unresolved', ...base });
      this.unresolved(id, 'field', `${rec.name}.${c.name}`, c.expression, e.message);
      return false;
    }
  }

  // a dimension expression on an axis (DateTrunc, BinByDateTime, Year ...) -> a calculated field on the visual's table
  dimension(rec, text, sourceRef) {
    const key = `${rec.name}|${text}`;
    if (this.derived.has(key)) return this.derived.get(key);
    let out;
    const cx = this.ctx(rec, 'row', { label: label(text), sourceRef });
    let ast; const snap = this.snapshot();
    try {
      ast = parseExpr(binByDateTime(text));
      if (ast.t === 'col') { const c = this.column(ast, { ...cx, mode: 'agg', inAgg: true }); out = { ref: c.ref, type: c.type }; this.derived.set(key, out); return out; }
      const n = this.L(ast, cx);
      // the same grouping written two ways (DateTrunc / BinByDateTime) is one field
      const same = this.calcFields.find((f) => f.table === rec.name && f.formula === tidy(render(n)) && rec.cols.get(f.name)?.derived);
      if (same) { out = { ref: `${rec.name}.${same.name}`, type: same.type }; this.derived.set(key, out); return out; }
      const name = this.uniqueField(rec, dimName(ast) || label(text));
      const type = this.typeOf(ast, cx) || 'text';
      rec.cols.set(name, { type, derived: true });
      this.calcFields.push({ id: this.fieldId(rec.name, name), name, table: rec.name, type, english: `${pretty(name)}: ${english(n)}.`, formula: tidy(render(n)), ...this.conf(cx), source_expression: text, source_language: 'spotfire', source_ref: sourceRef });
      out = { ref: `${rec.name}.${name}`, type };
    } catch (e) {
      if (!(e instanceof Residue) && !(e instanceof SpotfireSyntaxError)) throw e;
      this.rollback(snap);
      const name = this.uniqueField(rec, label(text));
      rec.cols.set(name, { type: 'text', derived: true });
      const id = this.fieldId(rec.name, name);
      this.calcFields.push({ id, name, table: rec.name, type: 'text', english: `Not converted automatically: ${e.message}.`, formula: null, confidence: 'unresolved', source_expression: text, source_language: 'spotfire', source_ref: sourceRef });
      this.unresolved(id, 'field', name, text, e.message);
      out = { ref: `${rec.name}.${name}`, type: 'text', unresolved: true };
    }
    this.derived.set(key, out);
    return out;
  }

  // an aggregated custom expression on an axis -> metric (shared by every visual that shows the same thing)
  metric(rec, text, { axes, visualDims, sourceRef, name: forced } = {}) {
    // an expression that navigates the visual's axes means something different on each visual
    const ax = /Axis\./i.test(text) ? JSON.stringify([...(axes || new Map())]) : '';
    const key = `${rec.name}|${text}|${ax}`;
    if (this.metricByKey.has(key)) return { name: this.metricByKey.get(key) };
    const isRows = /^\s*Count\s*\(\s*\)\s*$/i.test(text);
    const base = forced || (isRows ? `Row Count (${rec.name})` : label(text));
    const name = this.uniqueMetric(this.metricNames.has(base.toLowerCase()) ? `${base} (${rec.name})` : base);
    this.metricByKey.set(key, name);
    const cx = this.ctx(rec, 'agg', { label: name, sourceRef, axes, visualDims });
    const src = { source_expression: text, source_language: 'spotfire', source_ref: sourceRef };
    const snap = this.snapshot();
    try {
      const ast = parseExpr(text);
      let n; let struct = null;
      if (ast.t === 'over') { const r = this.over(ast, cx, true); n = r.n; struct = r.struct; cx.notes.push(...r.notes); } else n = this.L(ast, cx);
      this.usedBy(cx, name);
      this.metrics.push({ id: this.metricId(name), name, english: `${cap(english(n))}${struct ? `, ${structureEnglish(struct)}` : ''}.`, formula: tidy(render(n)), home_table: rec.name, ...(struct || {}), ...this.conf(cx), ...src });
      return { name };
    } catch (e) {
      if (!(e instanceof Residue) && !(e instanceof SpotfireSyntaxError)) throw e;
      this.rollback(snap);
      const id = this.metricId(name);
      this.metrics.push({ id, name, english: `Not converted automatically: ${e.message}.`, formula: null, home_table: rec.name, confidence: 'unresolved', ...src });
      this.unresolved(id, 'metric', name, text, e.message);
      return { name, unresolved: true };
    }
  }

  // a row-level boolean expression (a visual's filter expression) -> neutral condition text
  condition(rec, text) {
    const cx = this.ctx(rec, 'row', { label: 'filter' });
    const n = this.L(parseExpr(text), cx);
    return { condition: tidy(render(n)), notes: cx.notes };
  }

  // helper metrics made for an expression that then fails are taken back out
  snapshot() { return { n: this.metrics.length, keys: new Set(this.metricByKey.keys()) }; }
  rollback(snap) {
    for (const m of this.metrics.splice(snap.n)) this.metricNames.delete(m.name.toLowerCase());
    for (const k of [...this.metricByKey.keys()]) if (!snap.keys.has(k)) this.metricByKey.delete(k);
  }
  conf(cx) { return cx.notes.length ? { confidence: 'interpreted', notes: [...new Set(cx.notes)].join('; ') } : { confidence: 'exact' }; }
  usedBy(cx, name) { for (const p of cx.params) if (!p.used_by.includes(name)) p.used_by.push(name); }
  unresolved(id, kind, name, expr, reason) {
    this.residue.push({ id, kind, name, source_expression: expr, reason });
    this.gapFn(id, `${kind === 'metric' ? 'Metric' : 'Calculated field'} "${name}" (${expr}) has no automatic translation: ${reason}.`, 'degraded', 'Fill the formula by hand or let the fallback lane propose one; the target gets a named placeholder until then.');
  }
}

// BinByDateTime([D], "Year.Month", 1) -> DateTrunc("month", [D]) (the bin's finest level; the levels above it are implied)
const BIN_UNITS = { year: 'year', 'year.quarter': 'quarter', 'year.month': 'month', 'year.quarter.month': 'month', 'year.week': 'week', 'year.month.dayofmonth': 'day', 'year.month.day': 'day', 'year.quarter.month.dayofmonth': 'day', 'year.month.dayofmonth.hour': 'hour', 'year.month.dayofmonth.hour.minute': 'minute' };
export function binByDateTime(text) {
  return String(text).replace(/BinByDateTime\s*\(\s*(\[[^\]]+\](?:\s*\.\s*\[[^\]]+\])?)\s*,\s*"([^"]+)"\s*,\s*\d+\s*\)/gi, (m, col, lv) => { const u = BIN_UNITS[lv.toLowerCase()]; return u ? `DateTrunc("${u}", ${col})` : m; });
}

// DateTrunc("month", [Order Date]) -> Order Date (month); Year([Order Date]) -> Order Date (year)
function dimName(ast) {
  if (ast.t !== 'call') return null;
  const col = (x) => (x?.t === 'col' ? x.name : null);
  if (ast.fn === 'DATETRUNC' && ast.args[0]?.t === 'str' && col(ast.args[1])) return `${col(ast.args[1])} (${ast.args[0].v.toLowerCase()})`;
  if (['YEAR', 'QUARTER', 'MONTH', 'WEEK', 'DAY', 'HOUR', 'DAYOFWEEK', 'DAYOFMONTH'].includes(ast.fn) && col(ast.args[0])) return `${col(ast.args[0])} (${ast.name.toLowerCase()})`;
  return null;
}
