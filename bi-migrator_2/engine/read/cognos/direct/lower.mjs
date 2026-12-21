// A Cognos syntax tree (expr.mjs) -> neutral formula AST (summary/neutral.mjs) + grain / window.
//
//   const out = lowerCognos(ast, cx);
//   cx = {
//     resolve(node)  -> a reference: { kind: 'col', ref: 'Table.Column', type, fact, agg, table }   (a column or a
//                       calculated field; agg = its default aggregate, fact = Cognos aggregates it on its own)
//                     | { kind: 'metric', name, agg }                                              (an aggregated item)
//                     throws Residue when it can't be bound
//     auto           a fact column outside any summary is aggregated with its default aggregate (Cognos's
//                    "calculated" / automatic aggregation: the operands are summarised first)
//     dims()         the dimensions a report query groups by (running totals and ranks follow them), or null
//     helper(spec)   adds a hidden metric for a part with its own grain / window; returns its name
//     param(name)    a ?prompt? the expression reads; returns the parameter's summary name
//     note(text)     an assumption behind the translation (makes it `interpreted`)
//   }
//   out = { node, type, measure }   measure: the expression aggregates (a metric), else it is row-level
//
// Anything without an exact neutral form throws Residue: never approximated.

import { N, Residue, render, tidy } from '../../../summary/neutral.mjs';

export const AGG = { total: 'SUM', sum: 'SUM', average: 'AVG', avg: 'AVG', minimum: 'MIN', min: 'MIN', maximum: 'MAX', max: 'MAX', count: 'COUNT',
  'count-distinct': 'COUNT_DISTINCT', median: 'MEDIAN', 'standard-deviation': 'STDDEV', stddev: 'STDDEV', 'standard-deviation-pop': 'STDDEV_POP', variance: 'VARIANCE', var: 'VARIANCE', 'variance-pop': 'VAR_POP' };
// Cognos regularAggregate / dataItem aggregate -> neutral aggregate
export const REG_AGG = { total: 'SUM', sum: 'SUM', average: 'AVG', minimum: 'MIN', maximum: 'MAX', count: 'COUNT', countDistinct: 'COUNT_DISTINCT', countdistinct: 'COUNT_DISTINCT',
  median: 'MEDIAN', standardDeviation: 'STDDEV', variance: 'VARIANCE' };
const WINDOWS = { 'running-total': 'running_total', rank: 'rank', 'moving-average': 'moving_average' };
const NO_NEUTRAL_WINDOW = new Set(['running-average', 'running-count', 'running-minimum', 'running-maximum', 'running-difference', 'moving-total', 'percentage', 'percentile', 'quantile', 'quartile', 'percent-rank', 'tertile']);
const SAME = { abs: 'ABS', floor: 'FLOOR', mod: 'MOD', power: 'POWER', sqrt: 'SQRT', exp: 'EXP', ln: 'LN', log10: 'LOG10', sign: 'SIGN',
  upper: 'UPPER', lower: 'LOWER', coalesce: 'COALESCE', nullif: 'NULLIF', concat: 'CONCAT', left: 'LEFT', right: 'RIGHT' };
const RENAME = { ceiling: 'CEIL', ceil: 'CEIL', round: 'ROUND', _round: 'ROUND', char_length: 'LENGTH', character_length: 'LENGTH', length: 'LENGTH',
  substring: 'SUBSTR', substr: 'SUBSTR', _year: 'YEAR', _month: 'MONTH', _day: 'DAY' };
const ADD_UNIT = { _add_days: 'day', _add_months: 'month', _add_years: 'year', _add_hours: 'hour', _add_minutes: 'minute', _add_seconds: 'second' };
const TEXT_FNS = new Set(['UPPER', 'LOWER', 'TRIM', 'SUBSTR', 'CONCAT', 'LEFT', 'RIGHT', 'REPLACE']);
const INT_FNS = new Set(['YEAR', 'QUARTER', 'MONTH', 'DAY', 'HOUR', 'MINUTE', 'LENGTH', 'COUNT', 'COUNT_DISTINCT', 'DATEDIFF']);
const CAST = [[/^(n?var)?char|^n?varchar|^string|^text|^character|^clob/, 'TEXT'], [/^(small|big|tiny)?int(eger)?\b|^int(16|32|64)/, 'INTEGER'],
  [/^(decimal|numeric|float|double|real|number|money)/, 'NUMBER'], [/^date$/, 'DATE'], [/^(timestamp|datetime)/, 'TIMESTAMP'], [/^bool/, 'BOOLEAN']];
const EXTRACT = { year: 'YEAR', quarter: 'QUARTER', month: 'MONTH', day: 'DAY', hour: 'HOUR', minute: 'MINUTE' };

export function lowerCognos(ast, cx) {
  const L = new Lower(cx);
  const [node, type] = L.e(ast, {});
  return { node, type, measure: L.measure };
}

export const fmt = (node) => tidy(render(node));

class Lower {
  constructor(cx) { this.cx = cx; this.measure = false; }

  e(n, st) {
    switch (n.t) {
      case 'num': return [N.num(n.v), 'number'];
      case 'str': return [N.str(n.v), 'text'];
      case 'null': return [N.null(), null];
      case 'bool': return [N.bool(n.v), 'boolean'];
      case 'date': {
        if (n.kind === 'date' && !/^\d{4}-\d{2}-\d{2}$/.test(n.v)) throw new Residue(`date literal '${n.v}'`);
        return [N.cast(N.str(n.v), n.kind === 'date' ? 'DATE' : 'TIMESTAMP'), n.kind];
      }
      case 'paren': return this.e(n.e, st);
      case 'param': return [N.ref(`param:${this.cx.param(n.name)}`), null];
      case 'macro': throw new Residue(`a runtime macro (${n.text.slice(0, 80)}) builds this expression when the report runs`);
      case 'star': throw new Residue('* outside count(*)');
      case 'path': case 'item': return this.ref(n, st);
      case 'ident': {
        const low = n.name.toLowerCase();
        if (low === 'current_date' || low === 'today') return [N.call('CURRENT_DATE'), 'date'];
        if (low === 'current_timestamp' || low === 'now' || low === 'localtimestamp') return [N.call('CURRENT_TIMESTAMP'), 'timestamp'];
        return this.ref(n, st);
      }
      case 'neg': { const [x] = this.e(n.e, st); return [N.neg(x), 'number']; }
      case 'not': { const [x] = this.e(n.e, st); return [N.not(x), 'boolean']; }
      case 'bin': return this.bin(n, st);
      case 'if': {
        const [c] = this.e(n.c, st); const [a, ta] = this.e(n.a, st); const b = n.b ? this.e(n.b, st) : null;
        return [N.case([[c, a]], b ? b[0] : null), ta || b?.[1] || null];
      }
      case 'case': {
        let ty = null;
        const subject = n.subject ? this.e(n.subject, st)[0] : null;
        const whens = n.whens.map(([c, v]) => { const [cc] = this.e(c, st); const [vv, tv] = this.e(v, st); ty ||= tv; return [cc, vv]; });
        const otherwise = n.else ? this.e(n.else, st) : null;
        ty ||= otherwise?.[1] || null;
        return [N.case(whens, otherwise ? otherwise[0] : null, subject), ty];
      }
      case 'in': {
        const [x] = this.e(n.e, st);
        if (n.macro) throw new Residue(`a runtime macro (${n.macro}) builds the value list`);
        if (n.param) throw new Residue(`"in ?${n.param}?" takes a list of values from the prompt`);
        return [N.in(x, n.list.map((v) => this.e(v, st)[0]), n.not), 'boolean'];
      }
      case 'between': {
        const [x] = this.e(n.e, st); const [lo] = this.e(n.lo, st); const [hi] = this.e(n.hi, st);
        const b = N.bin('AND', N.bin('>=', x, lo), N.bin('<=', x, hi));
        return [n.not ? N.not(b) : b, 'boolean'];
      }
      case 'like': { const [x] = this.e(n.e, st); const [p] = this.e(n.pat, st); return [N.like(x, p, n.not), 'boolean']; }
      case 'test': {
        const [x] = this.e(n.e, st); const [s] = this.e(n.s, st);
        const c = N.call({ contains: 'CONTAINS', startswith: 'STARTSWITH', endswith: 'ENDSWITH' }[n.fn], [x, s]);
        return [n.not ? N.not(c) : c, 'boolean'];
      }
      case 'isnull': { const [x] = this.e(n.e, st); return [N.isnull(x, n.not), 'boolean']; }
      case 'cast': {
        const [x] = this.e(n.e, st);
        const ty = CAST.find(([re]) => re.test(n.type.name))?.[1];
        if (!ty) throw new Residue(`cast to ${n.type.name}`);
        return [N.cast(x, ty), { TEXT: 'text', INTEGER: 'integer', NUMBER: 'number', DATE: 'date', TIMESTAMP: 'timestamp', BOOLEAN: 'boolean' }[ty]];
      }
      case 'extract': {
        const fn = EXTRACT[n.unit];
        if (!fn) throw new Residue(`extract(${n.unit}, …)`);
        return [N.call(fn, [this.e(n.e, st)[0]]), 'integer'];
      }
      case 'call': return this.call(n, st);
      default: throw new Residue(`${n.t} expression`);
    }
  }

  ref(n, st) {
    const r = this.cx.resolve(n);
    if (r.kind === 'metric') {
      if (st.inAgg) throw new Residue(`a summary over "${r.name}", which is already a summary`);
      this.measure = true;
      return [N.ref(`metric:${r.name}`), r.type || 'number'];
    }
    if (!st.inAgg && this.cx.auto && r.fact && !r.agg) throw new Residue(`the default summary of ${r.ref} is not known (its model is not in the upload)`);
    if (!st.inAgg && this.cx.auto && r.fact && r.agg) {
      this.measure = true;
      return [N.call(r.agg, [N.ref(r.ref)]), INT_FNS.has(r.agg) ? 'integer' : 'number'];
    }
    return [N.ref(r.ref), r.type || null];
  }

  bin(n, st) {
    const [l, tl] = this.e(n.l, st); const [r, tr] = this.e(n.r, st);
    if (['=', '<>', '<', '<=', '>', '>=', 'AND', 'OR'].includes(n.op)) return [N.bin(n.op, l, r), 'boolean'];
    if (n.op === '||') return [N.bin('||', l, r), 'text'];
    // Cognos `+` between strings concatenates
    if (n.op === '+' && (tl === 'text' || tr === 'text')) return [N.bin('||', l, r), 'text'];
    if (n.op === '^') return [N.call('POWER', [l, r]), 'number'];
    if (n.op === '%') return [N.call('MOD', [l, r]), 'number'];
    if ((tl === 'date' || tl === 'timestamp') && (n.op === '+' || n.op === '-')) throw new Residue('date arithmetic with + / -');
    return [N.bin(n.op, l, r), tl === 'integer' && tr === 'integer' && n.op !== '/' ? 'integer' : 'number'];
  }

  call(n, st) {
    const name = n.name;
    if (n.name in AGG || name === 'aggregate') return this.aggregate(n, st);
    if (name in WINDOWS) return this.window(n, st);
    if (NO_NEUTRAL_WINDOW.has(name)) throw new Residue(`${name}() has no neutral form`);
    if (n.scope || n.prefilter || n.at) throw new Residue(`${name}() with a for / at / prefilter clause`);
    const args = () => n.args.map((a) => this.e(a, st));
    if (SAME[name]) { const a = args(); return [N.call(SAME[name], a.map((x) => x[0])), TEXT_FNS.has(SAME[name]) ? 'text' : name === 'coalesce' || name === 'nullif' ? a[0][1] : 'number']; }
    if (RENAME[name]) {
      const a = args(); const fn = RENAME[name];
      if (fn === 'ROUND' && a.length > 2) throw new Residue(`${name}() with ${a.length} arguments`);
      return [N.call(fn, a.map((x) => x[0])), TEXT_FNS.has(fn) ? 'text' : INT_FNS.has(fn) ? 'integer' : 'number'];
    }
    if (name === 'trim') { if (n.args.length !== 1) throw new Residue('trim() with options'); return [N.call('TRIM', [this.e(n.args[0], st)[0]]), 'text']; }
    if (ADD_UNIT[name]) { const a = args(); if (a.length !== 2) throw new Residue(`${name}() arguments`); return [N.call('DATEADD', [N.str(ADD_UNIT[name]), a[1][0], a[0][0]]), a[0][1] || 'date']; }
    // _days_between(a, b) = a - b in days
    if (name === '_days_between') { const a = args(); return [N.call('DATEDIFF', [N.str('day'), a[1][0], a[0][0]]), 'integer']; }
    if (name === '_first_of_month') { const a = args(); return [N.call('DATE_TRUNC', [N.str('month'), a[0][0]]), a[0][1] || 'date']; }
    if (name === '_last_of_month') {
      const [d, ty] = args()[0];
      return [N.call('DATEADD', [N.str('day'), N.num(-1), N.call('DATEADD', [N.str('month'), N.num(1), N.call('DATE_TRUNC', [N.str('month'), d])])]), ty || 'date'];
    }
    if (name === 'current_date') return [N.call('CURRENT_DATE'), 'date'];
    if (name === 'current_timestamp' || name === 'now') return [N.call('CURRENT_TIMESTAMP'), 'timestamp'];
    throw new Residue(`function ${name}() has no neutral form`);
  }

  aggregate(n, st) {
    if (st.inAgg) throw new Residue(`${n.name}() inside another summary`);
    if (n.prefilter) throw new Residue(`${n.name}(… prefilter) is computed before the query's filters`);
    if (n.at) throw new Residue(`${n.name}(… at …)`);
    if (n.args.length !== 1) throw new Residue(`${n.name}() with ${n.args.length} arguments`);
    const arg = n.args[0];
    let node; let type = 'number';
    if (arg.t === 'star') {
      if (n.name !== 'count') throw new Residue(`${n.name}(*)`);
      node = N.call('COUNT', [N.num(1)]); type = 'integer';
    } else {
      const bare = arg.t === 'paren' ? arg.e : arg;
      const r = ['path', 'item', 'ident'].includes(bare.t) ? this.cx.resolve(bare) : null;
      if (r?.kind === 'metric') {
        // a summary of an already-summarised item at the same grain is the item itself
        if (n.scope && n.scope.kind !== 'auto') return this.scoped(N.ref(`metric:${r.name}`), n, `${n.name}(${r.name})`);
        const want = n.name === 'aggregate' ? r.agg : AGG[n.name];
        if (r.agg && want && want !== r.agg) throw new Residue(`${n.name}() over "${r.name}", which is summarised with ${r.agg} already`);
        this.measure = true;
        return [N.ref(`metric:${r.name}`), r.type || 'number'];
      }
      let fn = AGG[n.name];
      if (n.name === 'aggregate') {
        if (!r?.agg) throw new Residue('aggregate() of something with no default summary');
        fn = r.agg;
      }
      if (n.distinct) { if (fn !== 'COUNT') throw new Residue(`${n.name}(distinct …)`); fn = 'COUNT_DISTINCT'; }
      const [x] = this.e(arg, { inAgg: true });
      node = N.call(fn, [x]);
      type = INT_FNS.has(fn) ? 'integer' : 'number';
    }
    this.measure = true;
    if (!n.scope || n.scope.kind === 'auto') return [node, type];
    return this.scoped(node, n, n.name);
  }

  // total(x for a, b) / total(x for report): its own grain, as a hidden metric
  scoped(node, n, what) {
    const sc = n.scope;
    if (sc.kind === 'any') throw new Residue(`${what} for any …`);
    const dims = sc.kind === 'report' ? [] : sc.items.map((d) => this.dim(d));
    const grain = { type: 'fixed', dimensions: dims, keep_selections: true };
    const name = this.cx.helper({ formula: node, grain, what: sc.kind === 'report' ? `${what} for the whole report` : `${what} per ${dims.join(', ')}` });
    this.measure = true;
    return [N.ref(`metric:${name}`), 'number'];
  }

  dim(d) {
    const bare = d.t === 'paren' ? d.e : d;
    if (!['path', 'item', 'ident'].includes(bare.t)) throw new Residue('a summary scoped by an expression (not a data item)');
    const r = this.cx.resolve(bare);
    if (r.kind !== 'col') throw new Residue(`a summary scoped by "${r.name}", a measure`);
    return r.ref;
  }

  window(n, st) {
    if (st.inAgg) throw new Residue(`${n.name}() inside a summary`);
    if (n.prefilter || n.at) throw new Residue(`${n.name}() with prefilter / at`);
    const type = WINDOWS[n.name];
    if (type === 'rank' && n.dir === 'asc') throw new Residue('an ascending rank');
    const order = this.cx.dims?.();
    if (!order) throw new Residue(`${n.name}() follows the order of a report's rows; outside a report that order is not known`);
    if (n.scope && !['list', 'all'].includes(n.scope.kind)) throw new Residue(`${n.name}(… for ${n.scope.kind})`);
    const partition = n.scope ? n.scope.items.map((d) => this.dim(d)) : [];
    const orderBy = order.filter((d) => !partition.includes(d));
    if (!orderBy.length) throw new Residue(`${n.name}() over a query with no dimension to run along`);
    // the value it runs over: summarised the way the item is
    let base;
    const arg = n.args[0];
    const bare = arg?.t === 'paren' ? arg.e : arg;
    const r = bare && ['path', 'item', 'ident'].includes(bare.t) ? this.cx.resolve(bare) : null;
    if (r?.kind === 'metric') base = N.ref(`metric:${r.name}`);
    else {
      const sub = new Lower({ ...this.cx, auto: true });
      const [x] = sub.e(arg, {});
      if (!sub.measure) throw new Residue(`${n.name}() over a value with no summary`);
      base = x;
    }
    const win = { type, order_by: orderBy, partition_by: partition };
    if (type === 'moving_average') {
      const k = n.args[1]?.t === 'num' ? n.args[1].v : null;
      if (!Number.isInteger(k) || k < 1) throw new Residue('moving-average() without a whole number of rows');
      win.frame = { preceding: k - 1, following: 0 };
    }
    this.cx.note?.(`${n.name}() runs along ${orderBy.join(', ')}${partition.length ? `, restarting for each ${partition.join(', ')}` : ''}, in the order the report lists them`);
    if (type === 'rank') this.cx.note?.('ties share a rank, as in Cognos (check the target ranks ties the same way)');
    const name = this.cx.helper({ formula: base, window: win, what: `${n.name}()` });
    this.measure = true;
    return [N.ref(`metric:${name}`), type === 'rank' ? 'integer' : 'number'];
  }
}
