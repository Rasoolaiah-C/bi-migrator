// Sisense JAQL (widget items, dashboard formulas, filters) -> neutral formula AST (summary/neutral.mjs), with no target in between.
//
//   const spec = lowerMeasure(jaql, ctx);   // { ast, filters?, grain?, window?, time_intelligence?, notes[] }
//   const f = lowerFilter(binding, jaql.filter, jaql.level);   // { cond } | { all } | { rank } | throws Residue
//
// Formulas (`SUM([R]) / COUNT([v])`, `([R] - [C]) / [R]`, `RSUM([R])` ...) are parsed with the expression parser of ATA's
// sisense-to-powerbi lib (vendor/powerbi/sqlexpr.mjs parseSql, used for parsing only), their [refs] looked up in the item's
// `context`, then every node is mapped to the neutral language here. Sisense COUNT is a distinct count, DUPCOUNT counts rows.
// Structure that a scalar formula can't say goes to structured fields: a measured value / filtered context item -> metric
// `filters`; RSUM / RANK / CONTRIBUTION -> `window`; PAST* / YTDSUM ... -> `time_intelligence`; SUM([dim], x) -> `grain` include.
// A structured call inside a larger formula becomes a hidden helper metric (ctx.helper). Anything without an exact neutral
// form throws Residue: never approximated.
//
//   ctx = {
//     dim(jaql)            -> { ref, type, raw, rawType, level }   a [Table.Column] (+ level) bound to the summary (throws Residue)
//     helper(spec, text)   -> metric name                         a hidden helper metric for a structured sub-expression
//     axis                 -> { dims: [ref], date: { raw, level } | null }   what the widget is split by (windows, periods)
//   }

import { parseSql } from '../../../lib/powerbi/sqlexpr.mjs';
import { N, Residue } from '../../../summary/neutral.mjs';

const REF = /^\[([^\]]+)\]/;
// widget item `agg` -> neutral aggregate (Sisense "count" is a distinct count, "countduplicates" counts rows)
export const AGG = { sum: 'SUM', avg: 'AVG', average: 'AVG', min: 'MIN', max: 'MAX', count: 'COUNT_DISTINCT', countdistinct: 'COUNT_DISTINCT', countduplicates: 'COUNT', dupcount: 'COUNT', median: 'MEDIAN', stdev: 'STDDEV', stdevp: 'STDDEV_POP', var: 'VARIANCE', varp: 'VAR_POP' };
// formula aggregate functions -> neutral
const FAGG = { SUM: 'SUM', AVG: 'AVG', MIN: 'MIN', MAX: 'MAX', MEDIAN: 'MEDIAN', COUNT: 'COUNT_DISTINCT', DUPCOUNT: 'COUNT', STDEV: 'STDDEV', STDEVP: 'STDDEV_POP', VAR: 'VARIANCE', VARP: 'VAR_POP' };
// scalar functions with the same meaning (Sisense name -> neutral name)
const SCALAR = { ABS: 'ABS', ROUND: 'ROUND', CEILING: 'CEIL', FLOOR: 'FLOOR', SQRT: 'SQRT', EXP: 'EXP', LN: 'LN', LOG10: 'LOG10', POWER: 'POWER', MOD: 'MOD', SIGN: 'SIGN' };
export const LEVEL_UNIT = { years: 'year', quarters: 'quarter', months: 'month', weeks: 'week', days: 'day' };
const PAST = { PASTYEAR: 'year', PASTQUARTER: 'quarter', PASTMONTH: 'month', PASTWEEK: 'week', PASTDAY: 'day' };
const TODATE = { YTDSUM: 'ytd', QTDSUM: 'qtd', MTDSUM: 'mtd' };
const STRUCT = new Set(['RSUM', 'RAVG', 'RANK', 'CONTRIBUTION', 'PREV', 'NEXT', 'PASTPERIOD', 'DIFFPASTPERIOD', 'GROWTH', 'GROWTHPASTPERIOD', 'GROWTHRATE']);

// ------------------------------------------------------------------ parsing

// measured values `([Total], [Filter dim], ...)` aren't SQL: each tuple becomes a synthetic [__mv<k>] ref first
export function parseFormula(text) {
  let src = String(text ?? '');
  const tuples = [];
  for (;;) {
    const at = findTuple(src);
    if (at < 0) break;
    const end = matchParen(src, at);
    if (end < 0) break;
    const parts = splitTop(src.slice(at + 1, end));
    const name = `__mv${tuples.length + 1}`;
    tuples.push({ name, measure: parts[0].trim(), args: parts.slice(1).map((x) => x.trim()), text: src.slice(at, end + 1) });
    src = `${src.slice(0, at)}[${name}]${src.slice(end + 1)}`;
  }
  let ast;
  try { ast = parseSql(src, { refs: [REF] }); } catch (e) { throw new Residue(`the formula doesn't parse (${e.message})`); }
  return { ast, tuples };
}

// '(' that opens a tuple: not a function call's, followed by [ref] and a top-level comma
function findTuple(s) {
  for (let i = 0; i < s.length; i++) {
    if (s[i] !== '(') continue;
    let j = i - 1; while (j >= 0 && /\s/.test(s[j])) j--;
    if (j >= 0 && /[A-Za-z0-9_]/.test(s[j])) continue;
    const end = matchParen(s, i);
    if (end < 0) continue;
    const parts = splitTop(s.slice(i + 1, end));
    if (parts.length > 1 && /^\s*\[[^\]]+\]\s*$/.test(parts[0])) return i;
  }
  return -1;
}
function matchParen(s, i) {
  let d = 0; let q = null;
  for (let k = i; k < s.length; k++) {
    const c = s[k];
    if (q) { if (c === q) q = null; continue; }
    if (c === '"' || c === "'") q = c;
    else if (c === '[') { const e = s.indexOf(']', k); if (e < 0) return -1; k = e; }
    else if (c === '(') d++;
    else if (c === ')' && --d === 0) return k;
  }
  return -1;
}
function splitTop(s) {
  const out = []; let d = 0; let cur = ''; let q = null;
  for (let k = 0; k < s.length; k++) {
    const c = s[k];
    if (q) { cur += c; if (c === q) q = null; continue; }
    if (c === '"' || c === "'") q = c;
    if (c === '[') { const e = s.indexOf(']', k); cur += s.slice(k, e + 1); k = e; continue; }
    if (c === '(') d++;
    if (c === ')') d--;
    if (c === ',' && d === 0) { out.push(cur); cur = ''; continue; }
    cur += c;
  }
  out.push(cur);
  return out;
}

// ------------------------------------------------------------------ measures

// a widget value item (plain aggregation or formula) -> metric spec
export function lowerMeasure(j, ctx) {
  const notes = [];
  if (j.formula !== undefined && j.formula !== null && String(j.formula).trim() !== '') {
    const L = new Lower(j, ctx, notes);
    const spec = L.top(L.ast);
    return { ...spec, notes: [...new Set([...(spec.notes || []), ...notes])] };
  }
  return { ...plainItem(j, ctx, notes), notes };
}

// { dim, agg [, filter] } -> { ast [, filters] }
function plainItem(j, ctx, notes) {
  const a = AGG[String(j.agg ?? '').toLowerCase()];
  if (!a) throw new Residue(j.agg ? `aggregation "${j.agg}" has no neutral form` : `[${String(j.dim || '').replace(/^\[|\]$/g, '')}] has no aggregation`);
  const b = ctx.dim(j);
  if (a !== 'COUNT_DISTINCT' && a !== 'COUNT' && !['number', 'integer'].includes(b.type) && !(['MIN', 'MAX'].includes(a))) throw new Residue(`${a.toLowerCase()} of the non-numeric column ${b.ref}`);
  const ast = N.call(a, [N.ref(b.ref)]);
  const f = j.filter ? lowerFilter(b, j.filter, j.level, notes) : { all: true };
  if (f.rank) throw new Residue('a ranking filter on an aggregated item');
  return f.cond ? { ast, filters: [f.cond] } : { ast };
}

class Lower {
  constructor(j, ctx, notes) {
    this.j = j; this.ctx = ctx; this.notes = notes;
    const { ast, tuples } = parseFormula(j.formula);
    this.ast = ast; this.tuples = new Map(tuples.map((t) => [t.name, t]));
    this.context = j.context || {};
  }

  item(name) {
    const c = this.context;
    const k = `[${name}]`;
    if (c[k]) return c[k];
    const hit = Object.keys(c).find((x) => x.toLowerCase() === k.toLowerCase());
    return hit ? c[hit] : undefined;
  }

  // the whole formula: a structured call or a filtered item carries its structure on the metric itself
  top(n) {
    while (n.t === 'paren') n = n.a;
    if (n.t === 'call' && this.isStructured(n.fn)) return this.structured(n);
    if (n.t === 'call' && this.isMultiPass(n)) return this.multiPass(n);
    if (n.t === 'ref') {
      const t = this.tuples.get(n.name);
      if (t) return this.tuple(t);
      const it = this.item(n.name);
      if (it && !it.formula && it.agg) return plainItem(it, this.ctx, this.notes);
      if (it && it.formula) return lowerMeasure(it, this.ctx);
    }
    return { ast: this.agg(n) };
  }

  isStructured(fn) {
    return STRUCT.has(fn) || !!PAST[fn] || /^(DIFF|GROWTH)PAST(YEAR|QUARTER|MONTH|WEEK|DAY)$/.test(fn) || /^[YQMW]TD(SUM|AVG)$/.test(fn);
  }

  // a spec -> a node: inline when it has no structure, else a hidden helper metric
  asNode(spec, text) {
    const plain = !spec.filters?.length && !spec.grain && !spec.window && !spec.time_intelligence;
    if (plain) { for (const x of spec.notes || []) this.notes.push(x); return spec.ast; }
    return N.ref(`metric:${this.ctx.helper(spec, text)}`);
  }

  // aggregate-level expression
  agg(n) {
    switch (n.t) {
      case 'num': return N.num(n.v);
      case 'str': return N.str(n.v);
      case 'null': return N.null();
      case 'bool': return N.bool(n.v);
      case 'paren': return this.agg(n.a);
      case 'un': return n.op === 'NOT' ? N.not(this.agg(n.a)) : N.neg(this.agg(n.a));
      case 'bin': return this.bin(n, (x) => this.agg(x));
      case 'case': return N.case(n.whens.map(([c, v]) => [this.agg(c), this.agg(v)]), n.else ? this.agg(n.else) : null, n.subject ? this.agg(n.subject) : null);
      case 'isnull': return N.isnull(this.agg(n.a), n.not);
      case 'ref': {
        const t = this.tuples.get(n.name);
        if (t) return this.asNode(this.tuple(t), t.text);
        const it = this.item(n.name);
        if (!it) throw new Residue(`[${n.name}] isn't in the formula's context`);
        if (it.formula) return this.asNode(lowerMeasure(it, this.ctx), it.formula);
        if (it.agg) return this.asNode({ ...plainItem(it, this.ctx, this.notes) }, `[${n.name}]`);
        throw new Residue(`[${n.name}] is a column used outside an aggregation`);
      }
      case 'call': return this.call(n);
      default: throw new Residue(`${n.t === 'id' ? `"${n.name}"` : n.t} has no neutral form here`);
    }
  }

  // row-level expression (inside an aggregation)
  row(n) {
    switch (n.t) {
      case 'num': return N.num(n.v);
      case 'str': return N.str(n.v);
      case 'null': return N.null();
      case 'bool': return N.bool(n.v);
      case 'paren': return this.row(n.a);
      case 'un': return n.op === 'NOT' ? N.not(this.row(n.a)) : N.neg(this.row(n.a));
      case 'bin': return this.bin(n, (x) => this.row(x));
      case 'case': return N.case(n.whens.map(([c, v]) => [this.row(c), this.row(v)]), n.else ? this.row(n.else) : null, n.subject ? this.row(n.subject) : null);
      case 'isnull': return N.isnull(this.row(n.a), n.not);
      case 'ref': {
        const it = this.item(n.name);
        if (!it) throw new Residue(`[${n.name}] isn't in the formula's context`);
        if (it.formula || it.agg) throw new Residue(`[${n.name}] is aggregated inside another aggregation`);
        if (it.filter && !it.filter.all) throw new Residue(`[${n.name}] carries a filter inside an aggregation`);
        return N.ref(this.ctx.dim(it).ref);
      }
      case 'call': {
        if (FAGG[n.fn] || this.isStructured(n.fn)) throw new Residue(`${n.fn}() inside an aggregation`);
        return this.scalar(n, (x) => this.row(x));
      }
      default: throw new Residue(`${n.t === 'id' ? `"${n.name}"` : n.t} has no neutral form here`);
    }
  }

  bin(n, e) {
    const op = n.op;
    if (['+', '-', '*', '/', '=', '<>', '<', '<=', '>', '>=', 'AND', 'OR'].includes(op)) return N.bin(op, e(n.a), e(n.b));
    if (op === '%') return N.call('MOD', [e(n.a), e(n.b)]);
    throw new Residue(`operator ${op}`);
  }

  scalar(n, e) {
    const fn = n.fn; const args = n.args;
    if (SCALAR[fn]) {
      if (fn === 'ROUND' && args.length === 1) return N.call('ROUND', [e(args[0]), N.num(0)]);
      return N.call(SCALAR[fn], args.map(e));
    }
    if (fn === 'IF') {
      if (args.length !== 3) throw new Residue(`IF with ${args.length} argument(s)`);
      return N.case([[e(args[0]), e(args[1])]], e(args[2]));
    }
    if (fn === 'ISNULL' && args.length === 1) return N.isnull(e(args[0]));
    if (fn === 'LOG' && args.length === 1) return N.call('LN', [e(args[0])]);
    throw new Residue(`${fn}() has no neutral form`);
  }

  call(n) {
    const fn = n.fn; const args = n.args;
    if (this.isStructured(fn)) return this.asNode(this.structured(n), fnText(n));
    if (FAGG[fn]) {
      if (n.star) throw new Residue(`${fn}(*)`);
      if (this.isMultiPass(n)) return this.asNode(this.multiPass(n), fnText(n));
      if (args.length !== 1) throw new Residue(`${fn} with ${args.length} argument(s)`);
      return N.call(FAGG[fn], [this.row(args[0])]);
    }
    if (fn === 'PERCENTILE' && args.length === 2 && args[1].t === 'num') return N.call('PERCENTILE', [this.row(args[0]), N.num(args[1].v)]);
    return this.scalar(n, (x) => this.agg(x));
  }

  isMultiPass(n) { return n.args.length === 2 && ['SUM', 'AVG', 'MIN', 'MAX'].includes(n.fn); }

  // multi-pass: SUM([Dim], expr) -> expr per Dim, then summed (grain include)
  multiPass(n) {
    const fn = n.fn; const g = n.args[0];
    const it = g.t === 'ref' ? this.item(g.name) : null;
    if (!it || it.agg || it.formula) throw new Residue(`${fn}(group, expression) without a dimension to group by`);
    const inner = this.top(n.args[1]);
    if (inner.grain || inner.window || inner.time_intelligence) throw new Residue(`${fn}() over an expression that has its own level or window`);
    return { ...inner, grain: { type: 'include', dimensions: [this.ctx.dim(it).ref], aggregate: fn.toLowerCase() }, notes: inner.notes };
  }

  // a measured value ([M], [F1], ...): M restricted to the filters of F1..; ALL([F]) ignores the selections on F
  tuple(t) {
    const m = REF.exec(t.measure);
    if (!m) throw new Residue(`measured value ${t.text}`);
    const base = this.top({ t: 'ref', name: m[1] });
    if (base.grain || base.window || base.time_intelligence) throw new Residue(`measured value over a measure that has its own level or window (${t.text})`);
    const filters = [...(base.filters || [])]; const ignore = [];
    for (const a of t.args) {
      const all = /^ALL\s*\(\s*\[([^\]]+)\]\s*\)$/i.exec(a);
      const r = all || REF.exec(a);
      if (!r || (!all && r[0].length !== a.length)) throw new Residue(`measured value argument ${a}`);
      const it = this.item(r[1]);
      if (!it || it.agg || it.formula) throw new Residue(`measured value argument ${a} isn't a filtered dimension`);
      const b = this.ctx.dim(it);
      if (all) { ignore.push(b.raw || b.ref); continue; }
      const f = it.filter ? lowerFilter(b, it.filter, it.level, this.notes) : { all: true };
      if (f.rank) throw new Residue(`a ranking filter in the measured value ${t.text}`);
      if (f.all) throw new Residue(`measured value ${t.text}: [${r[1]}] has no filter`);
      filters.push(f.cond);
    }
    return { ast: base.ast, ...(filters.length ? { filters } : {}), ...(ignore.length ? { grain: { type: 'view', ignore_filters_on: ignore } } : {}), notes: base.notes || [] };
  }

  // the inner measure of a structured call: a plain aggregate expression (or a reference to a helper)
  inner(x, fn) {
    const s = this.top(x);
    if (!s.filters?.length && !s.grain && !s.window && !s.time_intelligence) { for (const y of s.notes || []) this.notes.push(y); return s.ast; }
    return N.ref(`metric:${this.ctx.helper(s, fnText(x) || fn)}`);
  }

  axisDims(fn) {
    const d = this.ctx.axis?.dims || [];
    if (!d.length) throw new Residue(`${fn}() needs the widget to be split by a dimension, and it isn't`);
    return d;
  }

  axisDate(fn) {
    const d = this.ctx.axis?.date;
    if (!d) throw new Residue(`${fn}() needs a date on the widget's axis, and there is none`);
    return d;
  }

  structured(n) {
    const fn = n.fn; const args = n.args;
    const str = (x) => (x?.t === 'str' ? x.v : x?.t === 'id' && x.quoted ? x.name : null);
    if (fn === 'RSUM') {
      if (args.length !== 1) throw new Residue('RSUM with a reset argument (a running total that restarts) has no neutral form');
      return { ast: this.inner(args[0], fn), window: { type: 'running_total', order_by: this.axisDims(fn), partition_by: [] } };
    }
    if (fn === 'CONTRIBUTION') {
      if (args.length !== 1) throw new Residue(`CONTRIBUTION with ${args.length} arguments`);
      return { ast: this.inner(args[0], fn), window: { type: 'percent_of_total', partition_by: [] } };
    }
    if (fn === 'RANK') {
      const dir = args[1] ? str(args[1]) : 'DESC';
      if (!dir || !/^(ASC|DESC)$/i.test(dir)) throw new Residue('RANK sort order');
      const type = args[2] ? str(args[2]) : '1224';
      const kind = { 1224: 'rank', 1223: 'dense_rank' }[type];
      if (!kind) throw new Residue(`RANK type "${type}" (only standard "1224" and dense "1223" ranks have a neutral form)`);
      const parts = args.slice(3).map((g) => {
        const it = g.t === 'ref' ? this.item(g.name) : null;
        if (!it || it.agg || it.formula) throw new Residue('RANK group-by argument is not a dimension');
        return this.ctx.dim(it).ref;
      });
      const notes = args[1] ? [] : ["RANK without a sort order: Sisense's default (DESC, the highest value ranks 1) is assumed"];
      return { ast: this.inner(args[0], fn), window: { type: kind, order_by: this.axisDims(fn).filter((d) => !parts.includes(d)), partition_by: parts, direction: dir.toLowerCase() }, notes };
    }
    if (fn === 'PREV' || fn === 'PASTPERIOD') {
      const k = fn === 'PREV' && args[1] ? (args[1].t === 'num' ? args[1].v : NaN) : 1;
      if (!Number.isInteger(k) || k < 1 || args.length > (fn === 'PREV' ? 2 : 1)) throw new Residue(`${fn} offset`);
      return this.prior(args[0], fn, k);
    }
    if (fn === 'DIFFPASTPERIOD' || fn === 'GROWTHPASTPERIOD' || fn === 'GROWTH') return this.compare(args, fn, () => this.priorSpec(args[0], fn, 1), fn === 'DIFFPASTPERIOD' ? 'diff' : 'growth');
    const pm = /^(DIFF|GROWTH)?PAST(YEAR|QUARTER|MONTH|WEEK|DAY)$/.exec(fn);
    if (pm) {
      const unit = PAST[`PAST${pm[2]}`];
      const spec = () => this.pastSpec(args[0], fn, unit);
      if (!pm[1]) { if (args.length !== 1) throw new Residue(`${fn} with ${args.length} arguments`); return spec(); }
      return this.compare(args, fn, spec, pm[1] === 'DIFF' ? 'diff' : 'growth');
    }
    const td = /^([YQMW]TD)(SUM|AVG)$/.exec(fn);
    if (td) {
      if (td[2] !== 'SUM' || !TODATE[fn]) throw new Residue(`${fn}() (a to-date ${td[2] === 'AVG' ? 'average' : 'total by week'}) has no neutral form`);
      if (args.length !== 1) throw new Residue(`${fn} with ${args.length} arguments`);
      const ast = this.inner(args[0], fn);
      if (!(ast.t === 'call' && ['SUM', 'COUNT'].includes(ast.fn))) throw new Residue(`${fn}() of something that isn't a plain sum or row count: Sisense adds the per-period values up, which only equals the period-to-date value for additive measures`);
      const d = this.axisDate(fn);
      return { ast, time_intelligence: { type: TODATE[fn], date: d.raw } };
    }
    if (fn === 'NEXT') throw new Residue('NEXT() (a later period) has no neutral form');
    if (fn === 'RAVG') throw new Residue('RAVG() (a running average) has no neutral form');
    if (fn === 'GROWTHRATE') throw new Residue('GROWTHRATE() has no neutral form');
    throw new Residue(`${fn}() has no neutral form`);
  }

  // x - prior  |  (x - prior) / prior
  compare(args, fn, priorSpec, how) {
    if (args.length !== 1) throw new Residue(`${fn} with ${args.length} arguments`);
    const x = this.inner(args[0], fn);
    const p = N.ref(`metric:${this.ctx.helper(priorSpec(), `${fn.replace(/^(DIFF|GROWTH)/, '') || 'PASTPERIOD'}(${fnText(args[0])})`)}`);
    const d = N.bin('-', x, p);
    return { ast: how === 'diff' ? d : N.bin('/', d, p) };
  }

  // the same measure one period of the axis' date level earlier (PREV / PASTPERIOD: calendar periods, not rows)
  priorSpec(x, fn, k) {
    const d = this.axisDate(fn);
    const unit = LEVEL_UNIT[d.level];
    if (!unit) throw new Residue(`${fn}() on a date axis at level "${d.level || 'none'}"`);
    return { ast: this.inner(x, fn), time_intelligence: unit === 'year' ? (k === 1 ? { type: 'prior_year', date: d.raw } : { type: 'prior_period', unit, n: k, date: d.raw }) : { type: 'prior_period', unit, n: k, date: d.raw } };
  }
  prior(x, fn, k) { return this.priorSpec(x, fn, k); }

  pastSpec(x, fn, unit) {
    const d = this.axisDate(fn);
    return { ast: this.inner(x, fn), time_intelligence: unit === 'year' ? { type: 'prior_year', date: d.raw } : { type: 'prior_period', unit, n: 1, date: d.raw } };
  }
}

// a parsed sub-expression back to (approximately) its Sisense text, for a helper's source_expression
export function fnText(n) {
  switch (n?.t) {
    case 'num': return String(n.v);
    case 'str': return `'${n.v}'`;
    case 'id': return n.quoted ? `"${n.name}"` : n.name;
    case 'null': return 'NULL';
    case 'bool': return n.v ? 'TRUE' : 'FALSE';
    case 'ref': return `[${n.name}]`;
    case 'paren': return `(${fnText(n.a)})`;
    case 'un': return n.op === 'NOT' ? `NOT ${fnText(n.a)}` : `-${fnText(n.a)}`;
    case 'bin': return `${fnText(n.a)} ${n.op} ${fnText(n.b)}`;
    case 'call': return `${n.fn}(${n.args.map(fnText).join(', ')})`;
    default: return '';
  }
}

// ------------------------------------------------------------------ filters

const IGNORE_KEYS = new Set(['explicit', 'multiSelection', 'userMultiSelection', 'custom', 'isAdvanced', 'rankingMessage', 'datatype', 'isCascading', 'disabled', 'locked']);

// a JAQL filter of binding b ({ ref, type, raw, rawType, level }) -> { cond } | { all: true } | { rank: { n, by, end } }; Residue when it has no exact form
export function lowerFilter(b, f, level, notes = []) {
  if (!f || typeof f !== 'object') return { all: true };
  if (f.all || f.turnedOff) return { all: true };
  const keys = Object.keys(f).filter((k) => !IGNORE_KEYS.has(k) && f[k] !== undefined);
  if (!keys.length) return { all: true };
  const x = N.ref(b.ref);
  const lit = (v) => literal(b, v, notes);
  // ranking (nested {top: {count, by}} or the flat dashboard-export form {top: N, by})
  for (const end of ['top', 'bottom']) {
    if (f[end] === undefined) continue;
    const s = f[end]; const n = Number(typeof s === 'object' ? s?.count : s); const by = typeof s === 'object' ? s?.by : f.by;
    if (!Number.isInteger(n) || n <= 0 || !by?.dim) throw new Residue(`${end}-N filter without a count and a ranking measure`);
    return { rank: { n, by, end } };
  }
  if (f.and || f.or) {
    const list = f.and || f.or;
    if (!Array.isArray(list) || !list.length) throw new Residue('an empty and / or filter');
    const parts = list.map((y) => lowerFilter(b, y, level, notes));
    if (parts.some((p) => !p.cond)) throw new Residue('an and / or filter with a part that is not a condition');
    return { cond: parts.map((p) => p.cond).reduce((a, c) => N.bin(f.and ? 'AND' : 'OR', a, c)) };
  }
  if (f.exclude) {
    const inner = lowerFilter(b, f.exclude, level, notes);
    if (!inner.cond) throw new Residue('an exclude filter that is not a condition');
    if (inner.cond.t === 'in') return { cond: { ...inner.cond, not: !inner.cond.not } };
    if (inner.cond.t === 'bin' && inner.cond.op === '=') return { cond: N.bin('<>', inner.cond.l, inner.cond.r) };
    return { cond: N.not(inner.cond) };
  }
  if (f.members) {
    if (!f.members.length) return { all: true };
    // members that aren't numbers on a numeric column: Sisense compares them as text (and none can match)
    if ((b.type === 'number' || b.type === 'integer') && b.level !== 'years' && f.members.some((v) => typeof v !== 'number' && !/^-?d+(.d+)?$/.test(String(v).trim()))) {
      notes.push(`The filter on ${b.ref} lists values that aren't numbers (${f.members.slice(0, 4).join(', ')}); they are compared with the column as text, as Sisense does, so no row matches them.`);
      const xs = N.cast(x, 'TEXT'); const ss = f.members.map((v) => N.str(String(v)));
      return { cond: ss.length === 1 ? N.bin('=', xs, ss[0]) : N.in(xs, ss) };
    }
    const ls = f.members.map(lit);
    return { cond: ls.length === 1 ? N.bin('=', x, ls[0]) : N.in(x, ls), values: f.members.map(String) };
  }
  for (const rel of ['last', 'next']) {
    if (!f[rel]) continue;
    const n = Number(f[rel].count); const off = Number(f[rel].offset || 0);
    const unit = LEVEL_UNIT[String(level || 'days').toLowerCase()];
    if (!unit || !Number.isInteger(n) || n < 1 || !Number.isInteger(off)) throw new Residue(`${rel} ${f[rel].count} ${level}: no relative-date form`);
    const [first, last] = rel === 'last' ? [-(n - 1) - off, -off] : [off, off + n - 1];
    const start = (k) => N.call('DATEADD', [N.str(unit), N.num(k + 0), N.call('DATE_TRUNC', [N.str(unit), N.call('CURRENT_DATE', [])])]);
    const raw = N.ref(b.raw || b.ref);
    if (unit === 'week') notes.push("A relative-date filter on weeks: the summary starts weeks on Monday; Sisense uses the server's week start (Sunday by default).");
    notes.push(`Sisense's "${rel} ${n} ${unit}s"${off ? ` (offset ${off})` : ''} is read as ${rel === 'last' ? `the ${n} ${unit}s up to and including the current one${off ? `, ending ${off} ${unit}(s) back` : ''}` : `the ${n} ${unit}s starting ${off ? `${off} ${unit}(s) after` : 'with'} the current one`}; confirm with parity.`);
    return { cond: N.bin('AND', N.bin('>=', raw, start(first)), N.bin('<', raw, start(last + 1))), relative: { unit, first, last } };
  }
  const conds = [];
  const cmp = { from: '>=', to: '<=', fromNotEqual: '>', toNotEqual: '<', equals: '=', doesntEqual: '<>' };
  for (const [k, op] of Object.entries(cmp)) if (f[k] !== undefined && f[k] !== null && f[k] !== '') conds.push(N.bin(op, x, lit(f[k])));
  const text = { contains: ['CONTAINS', false], doesntContain: ['CONTAINS', true], startsWith: ['STARTSWITH', false], doesntStartWith: ['STARTSWITH', true], endsWith: ['ENDSWITH', false], doesntEndWith: ['ENDSWITH', true] };
  for (const [k, [fn, neg]] of Object.entries(text)) {
    if (f[k] === undefined) continue;
    if (b.type !== 'text') throw new Residue(`a "${k}" filter on the non-text column ${b.ref}`);
    const c = N.call(fn, [N.call('LOWER', [x]), N.str(String(f[k]).toLowerCase())]);
    notes.push('Sisense text filters (contains / starts with / ends with) ignore case; the summary compares lower-cased text.');
    conds.push(neg ? N.not(c) : c);
  }
  const known = new Set([...Object.keys(cmp), ...Object.keys(text)]);
  const other = keys.filter((k) => !known.has(k));
  if (other.length || !conds.length) throw new Residue(`filter ${JSON.stringify(f).slice(0, 80)} has no neutral form`);
  return { cond: conds.reduce((a, c) => N.bin('AND', a, c)), ...(f.from !== undefined || f.to !== undefined ? { range: { min: f.from, max: f.to } } : {}) };
}

// a filter value as a literal of the column's type (Sisense members are the column's values as text)
function literal(b, v, notes) {
  const s = String(v);
  const iso = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}):(\d{2}))?/.exec(s);
  if (b.level === 'years' && b.type === 'integer') {
    if (iso) return N.num(Number(iso[1]));
    if (/^\d{4}$/.test(s)) return N.num(Number(s));
    throw new Residue(`year value ${s}`);
  }
  if (b.type === 'date' || b.type === 'timestamp') {
    if (!iso) throw new Residue(`date value ${s}`);
    const timed = iso[4] && `${iso[4]}${iso[5]}${iso[6]}` !== '000000';
    if (timed && b.type === 'timestamp') return N.cast(N.str(`${iso[1]}-${iso[2]}-${iso[3]} ${iso[4]}:${iso[5]}:${iso[6]}`), 'TIMESTAMP');
    if (timed) throw new Residue(`date-time value ${s} on a date column`);
    return N.cast(N.str(`${iso[1]}-${iso[2]}-${iso[3]}`), 'DATE');
  }
  if (b.type === 'number' || b.type === 'integer') {
    if (typeof v === 'number' || /^-?\d+(\.\d+)?$/.test(s.trim())) return N.num(Number(s));
    throw new Residue(`the value "${s}" isn't a number but ${b.ref} is numeric`);
  }
  if (b.type === 'boolean') {
    if (/^(true|false)$/i.test(s)) return N.bool(/^true$/i.test(s));
    throw new Residue(`boolean value ${s}`);
  }
  return N.str(s);
}
