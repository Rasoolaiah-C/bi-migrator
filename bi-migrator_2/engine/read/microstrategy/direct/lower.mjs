// MicroStrategy expression tree (expr.mjs) -> neutral formula AST + grain / filters / window.
//
//   row level   fact and attribute-form expressions, aggregate arguments: columns, arithmetic, scalar functions
//   aggregate   metric expressions: Sum / Avg / Count<Distinct=True> / … over facts and attributes, metric references,
//               arithmetic and scalar functions over them
//   level       {~} -> as the visual groups; {~+, !Region} -> exclude Region; {Region+} / {Region} -> fixed Region
//               (keeping the user's selections); {} -> the grand total; ignore filtering (*) -> ignore_filters_on;
//               everything else (absolute filtering, beginning / ending grouping, report level plus an attribute) is
//               residue
//   condition   <[Filter]> / conditionality.filter -> metric filters (the filter object's qualification, qualify.mjs)
//   OLAP        RunningSum / Rank / Lag / Lead / MovingAvg with SortBy (and BreakBy) -> window
//   residue     Apply* (warehouse SQL passed through), transformations, unknown functions, anything not exact
//
// A level or condition on part of a larger expression becomes a hidden helper metric "<metric> (part n)".

import { N, Residue } from '../../../summary/neutral.mjs';
import { paramNames, mstrText } from './expr.mjs';

export const AGG = { sum: 'SUM', avg: 'AVG', min: 'MIN', max: 'MAX', count: 'COUNT', median: 'MEDIAN', stdev: 'STDDEV', stdevp: 'STDDEV_POP', var: 'VARIANCE', varp: 'VAR_POP' };
const OLAP = new Set(['runningsum', 'runningavg', 'runningmax', 'runningmin', 'runningcount', 'runningstdev', 'movingavg', 'movingsum', 'movingmax', 'movingmin', 'movingcount', 'movingstdev', 'movingdifference', 'rank', 'ntile', 'ntilevalue', 'percentrank', 'lag', 'lead', 'olapsum', 'olapavg', 'olapmax', 'olapmin', 'olapcount', 'olaprank', 'firstinrange', 'lastinrange', 'exceptions']);
const UNARY = { abs: 'ABS', ceiling: 'CEIL', floor: 'FLOOR', sqrt: 'SQRT', exp: 'EXP', ln: 'LN', log10: 'LOG10', upper: 'UPPER', lower: 'LOWER', trim: 'TRIM', length: 'LENGTH', year: 'YEAR', month: 'MONTH', quarter: 'QUARTER', dayofmonth: 'DAY', day: 'DAY', hour: 'HOUR', minute: 'MINUTE' };
const DATE_START = { monthstartdate: 'month', yearstartdate: 'year', quarterstartdate: 'quarter' };

export class Lower {
  // env: ref(name, mode, form) -> { kind: 'metric', name } | { kind: 'col', ref, type } | { kind: 'attr', attr };
  //      attrCol(attr, form, purpose) -> { ref, type }; attr(name) -> attr record; metricOut(name) -> lowered metric;
  //      helper(result, node) -> metric name; filter(name) -> { cond, attrs }; hierarchy(attr) -> attr records
  constructor(env, mode = 'agg') { this.env = env; this.mode = mode; this.notes = []; }
  note(t) { if (!this.notes.includes(t)) this.notes.push(t); }
  row() { const r = new Lower(this.env, 'row'); r.notes = this.notes; return r; }
  agg() { const r = new Lower(this.env, 'agg'); r.notes = this.notes; return r; }

  L(n) {
    switch (n.t) {
      case 'num': return N.num(n.v);
      case 'str': return N.str(n.v);
      case 'bool': return N.bool(n.v);
      case 'null': return N.null();
      case 'ref': return this.ref(n);
      case 'bin': {
        const l = this.L(n.l); const r = this.L(n.r);
        return N.bin(n.op, l, r);
      }
      case 'un': return n.op === 'NOT' ? N.not(this.L(n.e)) : N.neg(this.L(n.e));
      case 'in': return N.in(this.L(n.e), n.list.map((x) => this.L(x)), n.not);
      case 'between': { const e = this.L(n.e); return N.bin('AND', N.bin('>=', e, this.L(n.lo)), N.bin('<=', e, this.L(n.hi))); }
      case 'like': return N.like(this.L(n.e), this.likePattern(n.pat));
      case 'call': return this.call(n);
      case 'lvl': case 'cond': case 'xform': {
        if (n.t === 'lvl' && !n.e) throw new Residue(`a level ${n.text || `{${n.raw}}`} with no metric or aggregate before it`);
        if (this.mode === 'row') throw new Residue(`a ${n.t === 'lvl' ? 'level' : n.t === 'cond' ? 'condition' : 'transformation'} inside a row-level expression`);
        // part of a larger metric: a hidden helper metric with its own grain / filters
        const s = this.part(n);
        return N.ref(`metric:${this.env.helper(s, n)}`);
      }
      default: throw new Residue(`unknown expression node ${n.t}`);
    }
  }

  // MicroStrategy's Like uses SQL wildcards (% and _), as the neutral LIKE does
  likePattern(p) { if (p.t !== 'str') throw new Residue('Like with a pattern that is not a literal'); return N.str(p.v); }

  ref(n) {
    const r = this.env.ref(n.name, this.mode, n.form);
    if (r.kind === 'metric') {
      if (this.mode === 'row') throw new Residue(`the metric ${n.name} inside a row-level expression`);
      return N.ref(`metric:${r.name}`);
    }
    if (this.mode === 'agg') throw new Residue(`${n.name} is used outside an aggregation`);
    if (r.kind === 'attr') return N.ref(this.env.attrCol(r.attr, n.form, 'row').ref);
    return N.ref(r.ref);
  }

  // a node with a level / condition / transformation wrapper -> { ast, grain?, filters?, notes }
  part(n) {
    let lvl = null; let cond = null; let e = n;
    for (;;) {
      if (e.t === 'xform') throw new Residue(`the transformation |${e.text}| (period comparisons through a transformation table have no neutral form without its definition)`);
      if (e.t === 'cond') { if (cond) throw new Residue('two conditions on one metric'); cond = e; e = e.e; continue; }
      if (e.t === 'lvl') { if (!e.e) throw new Residue(`a level {${e.raw}} with no metric or aggregate before it`); if (lvl) throw new Residue('two levels on one metric'); lvl = e; e = e.e; continue; }
      break;
    }
    return this.structured(e, { level: lvl, cond: cond ? { name: cond.filter, options: cond.options } : null });
  }

  // base expression + level + condition -> { ast, grain?, filters? }
  structured(base, { level, cond, dimty, conditionality } = {}) {
    const inner = new Lower(this.env, 'agg');
    inner.notes = this.notes;
    let ast = inner.L(base);
    let filters = [];
    let grain = null;
    const lv = level || dimty;
    if (lv) grain = this.levelGrain(lv);
    const cd = cond || conditionality;
    if (cd) {
      const f = this.env.filter(cd.name, cd);
      filters.push(f.cond);
      if (cd.embed === 'metric_filter_only') grain = { ...(grain || { type: 'view' }), ignore_filters_on: ['*'] };
      else if (cd.removeElements !== false && f.attrs.length) {
        // "remove related report filter elements": the report's filters on the attributes the condition qualifies
        // (and their hierarchy) give way to it
        const cols = [...new Set(f.attrs.flatMap((a) => this.env.hierarchy(a)).map((a) => this.env.attrCol(a, null, 'grain').ref))];
        if (!grain?.ignore_filters_on?.includes('*')) grain = { ...(grain || { type: 'view' }), ignore_filters_on: [...new Set([...(grain?.ignore_filters_on || []), ...cols])] };
        this.note(`the metric's condition replaces any selection on ${f.attrs.map((a) => a.name).join(', ')} (MicroStrategy removes related report filter elements)`);
      }
      if (cd.options?.length) this.note(`the condition's embedding options (${cd.options.join('; ')}) are read as MicroStrategy's default (the report filter and the condition both apply)`);
    }
    if ((grain || filters.length) && refsMetric(ast)) ast = this.inline(ast);
    return { ast, ...(grain && (grain.type !== 'view' || grain.ignore_filters_on?.length) ? { grain } : {}), ...(filters.length ? { filters } : {}) };
  }

  // a grain / condition over a formula that reads other metrics: their formulas in its place (they must be plain)
  inline(ast) {
    const walk = (n) => {
      if (!n || typeof n !== 'object') return n;
      if (n.t === 'ref' && n.name.startsWith('metric:')) {
        const m = this.env.metricOut(n.name.slice(7));
        if (!m || m.unresolved) throw new Residue(`it reads ${n.name.slice(7)}, which isn't converted`);
        if (m.grain || m.filters?.length || m.window) throw new Residue(`a level or condition over ${n.name.slice(7)}, which has its own level, condition or window`);
        return walk(m.ast);
      }
      const out = Array.isArray(n) ? [] : {};
      for (const [k, v] of Object.entries(n)) out[k] = Array.isArray(v) ? v.map((x) => (Array.isArray(x) ? x.map(walk) : walk(x))) : v && typeof v === 'object' ? walk(v) : v;
      return out;
    };
    return walk(ast);
  }

  // level -> grain (null: as the visual groups)
  levelGrain(lv) {
    if (lv.unsupported) throw new Residue(`the level ${lv.unsupported}`);
    const units = lv.units.map((u) => {
      if (!['standard', 'none'].includes(u.grouping)) throw new Residue(`the level ${u.grouping.replace('_', ' ')} grouping on ${u.name} (a non-aggregatable level) has no neutral form`);
      if (u.filtering === 'absolute') throw new Residue(`the level's absolute filtering on ${u.name} (the filter is raised to ${u.name}) has no neutral form`);
      const attr = this.env.attr(u.name);
      if (!attr) throw new Residue(`the level reads ${u.name}, which isn't an attribute of the export`);
      return { ...u, attr, col: this.env.attrCol(attr, null, 'grain').ref };
    });
    const ignore = [];
    for (const u of units) {
      if (u.filtering === 'ignore') {
        const hier = this.env.hierarchy(u.attr);
        ignore.push(...hier.map((a) => this.env.attrCol(a, null, 'grain').ref));
        this.note(`filters on ${u.name}'s hierarchy are ignored (MicroStrategy's ignore filtering); the summary lists the attributes of that hierarchy in the export: ${hier.map((a) => a.name).join(', ')}`);
      }
      if (u.filtering === 'none') this.note(`the level's filtering on ${u.name} is "none"; the summary applies the filters as MicroStrategy's standard filtering does`);
    }
    const withIgnore = (g) => (ignore.length ? { ...g, ignore_filters_on: [...new Set(ignore)] } : g);
    if (lv.report) {
      if (lv.reportFilter && !['standard', 'none'].includes(lv.reportFilter)) throw new Residue(`report level with ${lv.reportFilter} filtering`);
      if (!units.length) return null;
      if (units.every((u) => u.grouping === 'none')) return withIgnore({ type: 'exclude', dimensions: units.map((u) => u.col) });
      throw new Residue(`the level {${lv.raw}} adds ${units.filter((u) => u.grouping === 'standard').map((u) => u.name).join(', ')} to the report level: MicroStrategy's result depends on whether it is above or below the visual's attributes`);
    }
    const dims = units.filter((u) => u.grouping === 'standard').map((u) => u.col);
    if (units.some((u) => u.grouping === 'none')) this.note(`${units.filter((u) => u.grouping === 'none').map((u) => u.name).join(', ')} in the level ${dims.length ? 'is' : 'are'} not grouped by (grouping "none"): the metric is computed ${dims.length ? 'per the other level attributes' : 'as one total'}`);
    return withIgnore({ type: 'fixed', dimensions: dims, keep_selections: true });
  }

  call(n) {
    const f = n.fn.toLowerCase();
    const a = n.args;
    const need = (k) => { if (a.length < k) throw new Residue(`${n.fn}() needs ${k} argument(s)`); };
    if (/^apply/.test(f)) throw new Residue(`${n.fn} passes warehouse SQL through (${mstrText(n).slice(0, 80)}); it has no neutral form`);
    if (AGG[f] || ['percentile'].includes(f)) {
      if (this.mode === 'row') throw new Residue(`the aggregate ${n.fn} inside a row-level expression`);
      return this.aggregate(n);
    }
    if (OLAP.has(f)) throw new Residue(`${n.fn} (an OLAP function) inside a larger expression`);
    const A = (k) => this.L(a[k]);
    if (UNARY[f]) { need(1); return N.call(UNARY[f], [A(0)]); }
    switch (f) {
      case 'round': need(1); return N.call('ROUND', a.length > 1 ? [A(0), A(1)] : [A(0)]);
      case 'truncate': need(1); return N.call('TRUNC', a.length > 1 ? [A(0), A(1)] : [A(0)]);
      case 'power': need(2); return N.call('POWER', [A(0), A(1)]);
      case 'mod': need(2); return N.call('MOD', [A(0), A(1)]);
      case 'greatest': case 'least': need(1); return N.call(f.toUpperCase(), a.map((_, k) => A(k)));
      case 'nulltozero': need(1); return N.call('COALESCE', [A(0), N.num(0)]);
      case 'zerotonull': need(1); return N.call('NULLIF', [A(0), N.num(0)]);
      case 'isnull': need(1); return N.isnull(A(0));
      case 'isnotnull': need(1); return N.isnull(A(0), true);
      case 'if': need(2); return N.case([[A(0), A(1)]], a.length > 2 ? A(2) : null);
      case 'case': {
        need(2);
        const whens = []; let k = 0;
        for (; k + 1 < a.length; k += 2) whens.push([A(k), A(k + 1)]);
        return N.case(whens, k < a.length ? A(k) : null);
      }
      case 'casev': {
        need(3);
        const subject = A(0); const whens = []; let k = 1;
        for (; k + 1 < a.length; k += 2) whens.push([A(k), A(k + 1)]);
        return N.case(whens, k < a.length ? A(k) : null, subject);
      }
      case 'concat': need(1); return a.slice(1).reduce((acc, _, k) => N.bin('||', acc, A(k + 1)), A(0));
      case 'concatblank': need(1); return a.slice(1).reduce((acc, _, k) => N.bin('||', N.bin('||', acc, N.str(' ')), A(k + 1)), A(0));
      case 'leftstr': need(2); return N.call('LEFT', [A(0), A(1)]);
      case 'rightstr': need(2); return N.call('RIGHT', [A(0), A(1)]);
      case 'substr': need(3); return N.call('SUBSTR', [A(0), A(1), A(2)]);
      case 'position': need(2); return N.call('POSITION', [A(0), A(1)]);
      case 'currentdate': return N.call('CURRENT_DATE', []);
      case 'currentdatetime': return N.call('CURRENT_TIMESTAMP', []);
      case 'dayofweek':
        need(1);
        this.note('DayOfWeek: Sunday = 1 … Saturday = 7 (MicroStrategy\'s default week start); check the project\'s week-start setting');
        return N.bin('+', N.call('DAYOFWEEK', [A(0)]), N.num(1));
      case 'week':
        need(1);
        this.note('Week: week numbers follow the warehouse\'s week rules in the target; MicroStrategy uses its own calendar setting');
        return N.call('WEEK', [A(0)]);
      case 'daysbetween': need(2); return N.call('DATEDIFF', [N.str('day'), A(0), A(1)]);
      case 'adddays': need(2); return N.call('DATEADD', [N.str('day'), A(1), A(0)]);
      case 'addmonths': need(2); return N.call('DATEADD', [N.str('month'), A(1), A(0)]);
      default:
        if (DATE_START[f]) { need(1); return N.call('DATE_TRUNC', [N.str(DATE_START[f]), A(0)]); }
        throw new Residue(`${n.fn}() has no neutral form`);
    }
  }

  aggregate(n) {
    const f = n.fn.toLowerCase();
    const p = n.params || {};
    const distinct = /^true$/i.test(String(p.distinct ?? '').trim());
    for (const k of Object.keys(p)) if (!['distinct', 'uselookupforattributes'].includes(k)) throw new Residue(`${n.fn}<${k}=…> has no neutral form`);
    if (distinct && f !== 'count') throw new Residue(`${n.fn}<Distinct=True> (an aggregate over distinct values) has no neutral form`);
    if (!n.args.length) throw new Residue(`${n.fn}() needs an argument`);
    const lookup = /^true$/i.test(String(p.uselookupforattributes ?? '').trim());
    const row = this.row();
    const arg = n.args[0];
    let x;
    if (arg.t === 'ref') {
      const r = this.env.ref(arg.name, 'row', arg.form);
      if (r.kind === 'metric') throw new Residue(`${n.fn} over the metric ${arg.name} (an aggregate of an aggregate needs a level)`);
      if (r.kind === 'attr') {
        // an attribute in an aggregate is its ID, read from the fact table the metric's rows come from
        const c = this.env.attrCol(r.attr, arg.form, lookup ? 'lookup' : 'count');
        if (c.note) this.note(c.note);
        x = N.ref(c.ref);
      } else x = N.ref(r.ref);
    } else x = row.L(arg);
    if (f === 'percentile') {
      if (n.args.length < 2 || n.args[1].t !== 'num') throw new Residue('Percentile() with a percentile that is not a number');
      this.note('Percentile: read as the inclusive percentile (PERCENTILE.INC)');
      return N.call('PERCENTILE', [x, N.num(n.args[1].v)]);
    }
    if (n.args.length > 1) throw new Residue(`${n.fn}() with ${n.args.length} arguments`);
    return N.call(f === 'count' && distinct ? 'COUNT_DISTINCT' : AGG[f], [x]);
  }
}

const refsMetric = (ast) => JSON.stringify(ast).includes('"metric:');

// strip wrappers to the top-level call of a metric
const top = (n) => n;

// a whole metric expression -> { ast, grain?, filters?, window?, notes }
export function lowerMetric(ast, env, { dimty, conditionality } = {}) {
  const lo = new Lower(env, 'agg');
  const usedLevel = has(ast, 'lvl'); const usedCond = has(ast, 'cond');
  const extra = { ...(dimty && !usedLevel ? { dimty } : {}), ...(conditionality && !usedCond ? { conditionality } : {}) };
  let base = top(ast);
  // the whole metric carries the level / condition / OLAP function
  let level = null; let cond = null;
  for (;;) {
    if (base.t === 'xform') throw new Residue(`the transformation |${base.text}| (period comparisons through a transformation table have no neutral form without its definition)`);
    if (base.t === 'cond' && !cond) { cond = { name: base.filter, options: base.options }; base = base.e; continue; }
    if (base.t === 'lvl' && base.e && !level) { level = base; base = base.e; continue; }
    break;
  }
  if (base.t === 'call' && OLAP.has(base.fn.toLowerCase())) {
    if (level || cond || extra.conditionality || (extra.dimty && (extra.dimty.units.length))) throw new Residue(`${base.fn} with its own level or condition`);
    const s = olap(base, lo);
    return { ...s, notes: lo.notes };
  }
  const s = lo.structured(base, { level, cond, ...extra });
  return { ...s, notes: lo.notes };
}

function has(n, t) {
  let found = false;
  const walk = (x) => { if (!x || typeof x !== 'object' || found) return; if (x.t === t) { found = true; return; } for (const v of Object.values(x)) if (Array.isArray(v)) v.forEach(walk); else if (v && typeof v === 'object') walk(v); };
  walk(n);
  return found;
}

// RunningSum / Rank / Lag / Lead / MovingAvg -> window
function olap(n, lo) {
  const f = n.fn.toLowerCase();
  const p = n.params || {};
  const known = new Set(['sortby', 'breakby', 'asc', 'byvalue']);
  for (const k of Object.keys(p)) if (!known.has(k)) throw new Residue(`${n.fn}<${k}=…> has no neutral form`);
  if (!n.args.length) throw new Residue(`${n.fn}() needs a metric`);
  const measure = () => {
    const s = lo.part(n.args[0]);
    if (s.grain || s.filters?.length) throw new Residue(`${n.fn} over a metric with its own level or condition`);
    return s.ast;
  };
  const dims = (v, what) => paramNames(v).map((nm) => {
    const a = lo.env.attr(nm.replace(/\s+(asc|desc)$/i, ''));
    if (!a) throw new Residue(`${n.fn}'s ${what} ${nm} isn't an attribute of the export (sorting by a metric has no neutral form)`);
    if (/\s+desc$/i.test(nm)) throw new Residue(`${n.fn} sorted descending by ${nm}`);
    return lo.env.attrCol(a, null, 'grain').ref;
  });
  const partition = p.breakby ? dims(p.breakby, 'BreakBy') : [];
  const sortBy = () => { if (!p.sortby) throw new Residue(`${n.fn} without SortBy runs in the order of the grid's rows, which has no neutral form`); return dims(p.sortby, 'SortBy'); };
  switch (f) {
    case 'runningsum': return { ast: measure(), window: { type: 'running_total', order_by: sortBy(), partition_by: partition } };
    case 'movingavg': {
      if (n.args.length < 2 || n.args[1].t !== 'num' || !Number.isInteger(n.args[1].v) || n.args[1].v < 1) throw new Residue('MovingAvg() with a window size that is not a whole number');
      return { ast: measure(), window: { type: 'moving_average', order_by: sortBy(), partition_by: partition, frame: { preceding: n.args[1].v - 1, following: 0 } } };
    }
    case 'lag': case 'lead': {
      const k = n.args[1] ? n.args[1] : { t: 'num', v: 1 };
      if (k.t !== 'num' || !Number.isInteger(k.v)) throw new Residue(`${n.fn}() with an offset that is not a whole number`);
      if (n.args.length > 2) throw new Residue(`${n.fn}() with a default value`);
      return { ast: measure(), window: { type: 'lookup', order_by: sortBy(), partition_by: partition, offset: f === 'lag' ? -k.v : k.v } };
    }
    case 'rank': {
      if (p.byvalue !== undefined && !/^true$/i.test(String(p.byvalue).trim())) throw new Residue('Rank<ByValue=False> (a percent rank) has no neutral form');
      if (p.asc === undefined) throw new Residue('Rank without ASC= (its order then follows the project default)');
      if (p.sortby) throw new Residue('Rank with SortBy');
      lo.note('MicroStrategy ranks across the rows of the grid that shows it; the window has no order_by, so the target ranks across the visual\'s rows');
      return { ast: measure(), window: { type: 'rank', order_by: [], partition_by: partition, direction: /^true$/i.test(String(p.asc).trim()) ? 'asc' : 'desc' } };
    }
    default: throw new Residue(`${n.fn} has no neutral window type`);
  }
}
