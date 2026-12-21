// MAQL syntax tree (maql.mjs) -> neutral formula + structure (filters, grain, time_intelligence), or a Residue.
//
//   SUM / AVG / MIN / MAX / MEDIAN / STDEV / VAR / PERCENTILE(fact expr)   -> the same aggregate over the column(s)
//   COUNT(attribute)                    -> COUNT_DISTINCT (MAQL counts distinct attribute values)
//   COUNT(attribute, dataset)           -> COUNT_DISTINCT + filter_tables (only values with rows in that dataset)
//   {metric/x}                          -> ${metric:X};  IFNULL -> COALESCE;  IF / CASE -> CASE
//   WHERE cond                          -> metric filters (one per AND-ed condition); THIS / PREVIOUS / NEXT on a date
//                                          attribute -> CURRENT_DATE arithmetic
//   BY ALL a, b                         -> grain view + ignore_filters_on [a, b] (a and b removed from the split and filters)
//   BY a                                -> grain fixed [a], keeping the selections (interpreted: see the note)
//   BY ALL IN ALL OTHER DIMENSIONS      -> grain fixed [], keeping the selections
//   FOR PREVIOUS(date attr[, n])        -> time_intelligence prior_year / prior_period
//   (SELECT … BY / WHERE / FOR …) inside a larger expression -> a hidden helper metric "<metric> (part n)"
// Running totals, RANK, FOR NEXT / PreviousPeriod, HAVING, WITHOUT PF, BY … ALL OTHER: Residue (no exact neutral form).
//
// env: { col(kind, id) -> { ref, type, table, gran? }, metric(id) -> name, datasetTable(id) -> table,
//        helper(result, node) -> name, dateRaw(dateInstanceId, tables) -> 'Table.Column', tableOf(ref) -> table }

import { N, Residue, refsIn } from '../../../summary/neutral.mjs';

const AGG = { SUM: 'SUM', AVG: 'AVG', MIN: 'MIN', MAX: 'MAX', MEDIAN: 'MEDIAN', STDEV: 'STDDEV', STDDEV: 'STDDEV', STDEVP: 'STDDEV_POP', VAR: 'VARIANCE', VARP: 'VAR_POP', COUNT: 'COUNT', APPROXIMATE_COUNT: 'COUNT', PERCENTILE: 'PERCENTILE' };
const MATH = { ABS: 'ABS', SQRT: 'SQRT', LN: 'LN', LOG: 'LOG10', EXP: 'EXP', POWER: 'POWER', ROUND: 'ROUND', FLOOR: 'FLOOR', CEILING: 'CEIL', CEIL: 'CEIL', TRUNC: 'TRUNC', SIGN: 'SIGN', GREATEST: 'GREATEST', LEAST: 'LEAST' };
const WINDOW = /^(RUNSUM|RUNAVG|RUNMIN|RUNMAX|RUNSTDEV|RUNSTDEVP|RUNVAR|RUNVARP|RANK|PERCENT_RANK|ROW_NUMBER|DENSE_RANK|NTILE|FORECAST|OUTLIERS|CORREL|COVAR|COVARP|RSQ|SLOPE|INTERCEPT|LAG|LEAD|FIRST_VALUE|LAST_VALUE)$/;
// date granularity -> DATE_TRUNC unit (truncating buckets) / neutral function (cyclic ones)
export const TRUNC = { minute: 'minute', hour: 'hour', day: 'day', week: 'week', month: 'month', quarter: 'quarter' };
export const CYCLIC = { monthOfYear: 'MONTH', quarterOfYear: 'QUARTER', dayOfWeek: 'DAYOFWEEK', dayOfMonth: 'DAY', weekOfYear: 'WEEK', hourOfDay: 'HOUR', minuteOfHour: 'MINUTE' };

const isCmp = (op) => ['=', '<>', '<', '>', '<=', '>='].includes(op);

export function splitAnd(n) { return n?.t === 'bin' && n.op === 'AND' ? [...splitAnd(n.l), ...splitAnd(n.r)] : [n]; }

// select node -> { ast, filters, grain, time_intelligence, filter_tables, notes }
export function lowerMetric(sel, env) {
  return lowerSelect(sel, env);
}

function lowerSelect(sel, env) {
  const ctx = { env, notes: [], filterTables: [], inAgg: false, rel: null };
  if (sel.having) throw new Residue('HAVING (a filter on aggregated values) has no neutral metric form');
  if (sel.pf?.mode === 'WITHOUT') throw new Residue('WITHOUT PARENT FILTER (ignore the insight and dashboard filters but keep the split) has no neutral grain');
  if (sel.pf?.except?.length) throw new Residue('WITH PARENT FILTER EXCEPT has no neutral grain');
  const ast = lowerX(sel.expr, ctx);
  if (ctx.filterTables.length && !(ast.t === 'call' && ast.fn === 'COUNT_DISTINCT')) throw new Residue('COUNT(attribute, dataset) inside a larger expression');
  const filters = sel.where ? splitAnd(sel.where).map((c) => lowerRow(c, { ...ctx, where: true })) : [];
  const grain = sel.by ? lowerBy(sel.by, ctx) : undefined;
  const time_intelligence = sel.for ? lowerFor(sel.for, ctx, [ast, ...filters]) : undefined;
  return { ast, filters, ...(grain ? { grain } : {}), ...(time_intelligence ? { time_intelligence } : {}), ...(ctx.filterTables.length ? { filter_tables: [...new Set(ctx.filterTables)] } : {}), notes: [...new Set(ctx.notes)] };
}

const structured = (r) => r.filters.length || r.grain || r.time_intelligence || r.filter_tables;

// ------------------------------------------------------------------ metric level (aggregates, metrics, arithmetic)
function lowerX(n, ctx) {
  switch (n.t) {
    case 'num': return N.num(n.v);
    case 'str': return N.str(n.v);
    case 'null': return N.null();
    case 'ref':
      if (n.kind === 'metric') return N.ref(`metric:${ctx.env.metric(n.id)}`);
      if (['fact', 'attribute', 'label'].includes(n.kind)) throw new Residue(`{${n.kind}/${n.id}} is read outside an aggregation`);
      throw new Residue(`{${n.kind}/${n.id}} is not a metric, fact or attribute`);
    case 'select': {
      const r = lowerSelect(n, ctx.env);
      ctx.notes.push(...r.notes);
      if (!structured(r)) return r.ast;
      return N.ref(`metric:${ctx.env.helper(r, n)}`);
    }
    case 'bin': return N.bin(n.op, lowerX(n.l, ctx), lowerX(n.r, ctx));
    case 'not': return N.not(lowerX(n.e, ctx));
    case 'neg': return N.neg(lowerX(n.e, ctx));
    case 'case': return N.case(n.whens.map(([c, v]) => [lowerX(c, ctx), lowerX(v, ctx)]), n.else ? lowerX(n.else, ctx) : null);
    case 'in': return N.in(lowerX(n.e, ctx), n.list.map((x) => lowerX(x, ctx)), n.not);
    case 'between': return between(lowerX(n.e, ctx), lowerX(n.lo, ctx), lowerX(n.hi, ctx), n.not);
    case 'isnull': return N.isnull(lowerX(n.e, ctx), n.not);
    case 'like': return like(lowerX(n.e, ctx), lowerX(n.pat, ctx), n);
    case 'call': return call(n, ctx, lowerX);
    case 'rel': throw new Residue('THIS / PREVIOUS / NEXT outside a date condition');
    default: throw new Residue(`unsupported ${n.t}`);
  }
}

function call(n, ctx, self) {
  const fn = n.fn;
  if (WINDOW.test(fn)) throw new Residue(`${fn} (a running / ranking / statistical calculation along the visual's rows) has no neutral form without a fixed order`);
  if (n.within || n.order) throw new Residue(`${fn} … ${n.order || ''}${n.within ? ' WITHIN' : ''}`);
  if (AGG[fn]) {
    if (ctx.inAgg) throw new Residue(`${fn} inside another aggregation`);
    return aggregate(n, ctx);
  }
  if (fn === 'IFNULL') { if (n.args.length !== 2) throw new Residue('IFNULL takes two arguments'); return N.call('COALESCE', n.args.map((a) => self(a, ctx))); }
  if (MATH[fn]) return N.call(MATH[fn], n.args.map((a) => self(a, ctx)));
  throw new Residue(`the MAQL function ${fn} isn't converted`);
}

function aggregate(n, ctx) {
  const fn = n.fn;
  const inner = { ...ctx, inAgg: true, rel: null };
  if (!n.args.length) throw new Residue(`${fn}() without an argument`);
  const a0 = n.args[0];
  if (a0.t === 'ref' && a0.kind === 'metric') throw new Residue(`${fn} of a metric (an aggregation over another metric's values)`);
  if (a0.t === 'select') throw new Residue(`${fn} of a sub-select`);
  if (fn === 'COUNT' || fn === 'APPROXIMATE_COUNT') {
    if (a0.t !== 'ref') throw new Residue('COUNT of an expression');
    const c = ctx.env.col(a0.kind, a0.id);
    if (fn === 'APPROXIMATE_COUNT') ctx.notes.push('APPROXIMATE_COUNT is an estimate in GoodData; the summary counts distinct values exactly');
    if (n.args[1]) {
      const b = n.args[1];
      if (b.t !== 'ref') throw new Residue('COUNT(attribute, …) whose second argument is not a dataset or attribute');
      const t = b.kind === 'dataset' ? ctx.env.datasetTable(b.id) : ctx.env.col(b.kind, b.id).table;
      if (t !== c.table) { ctx.filterTables.push(t); ctx.notes.push(`counts only the ${a0.id} values that have rows in ${t} (filter_tables)`); }
    }
    return N.call(a0.kind === 'fact' ? 'COUNT' : 'COUNT_DISTINCT', [N.ref(c.ref)]);
  }
  if (fn === 'PERCENTILE') {
    if (n.args.length !== 2 || n.args[1].t !== 'num') throw new Residue('PERCENTILE without a constant percentile');
    return N.call('PERCENTILE', [lowerRow(a0, inner), N.num(n.args[1].v)]);
  }
  if (n.args.length !== 1) throw new Residue(`${fn} with ${n.args.length} arguments`);
  return N.call(AGG[fn], [lowerRow(a0, inner)]);
}

// ------------------------------------------------------------------ row level (inside aggregates, WHERE conditions)
function granOf(n, ctx) { return n?.t === 'ref' && ['attribute', 'label', 'date'].includes(n.kind) ? ctx.env.col(n.kind, n.id).gran || null : null; }

function lowerRow(n, ctx) {
  switch (n.t) {
    case 'num': return N.num(n.v);
    case 'str': return N.str(n.v);
    case 'null': return N.null();
    case 'ref':
      if (['fact', 'attribute', 'label', 'date'].includes(n.kind)) return N.ref(ctx.env.col(n.kind, n.id).ref);
      if (n.kind === 'metric') throw new Residue(ctx.where ? 'a WHERE condition on a metric value (it filters attribute values by an aggregate)' : 'a metric inside an aggregation');
      throw new Residue(`{${n.kind}/${n.id}} in a row-level expression`);
    case 'rel': return relValue(ctx, n.offset);
    case 'bin': {
      // THIS - 1, PREVIOUS + 2 on the date side of a comparison
      if ((n.op === '+' || n.op === '-') && n.l.t === 'rel' && n.r.t === 'num') return relValue(ctx, n.l.offset + (n.op === '-' ? -n.r.v : n.r.v));
      if (isCmp(n.op)) { const rel = granOf(n.l, ctx) || granOf(n.r, ctx); const c2 = { ...ctx, rel }; return N.bin(n.op, lowerRow(n.l, c2), lowerRow(n.r, c2)); }
      return N.bin(n.op, lowerRow(n.l, ctx), lowerRow(n.r, ctx));
    }
    case 'not': return N.not(lowerRow(n.e, ctx));
    case 'neg': return N.neg(lowerRow(n.e, ctx));
    case 'case': return N.case(n.whens.map(([c, v]) => [lowerRow(c, ctx), lowerRow(v, ctx)]), n.else ? lowerRow(n.else, ctx) : null);
    case 'in': { const c2 = { ...ctx, rel: granOf(n.e, ctx) }; return N.in(lowerRow(n.e, c2), n.list.map((x) => lowerRow(x, c2)), n.not); }
    case 'between': { const c2 = { ...ctx, rel: granOf(n.e, ctx) }; return between(lowerRow(n.e, c2), lowerRow(n.lo, c2), lowerRow(n.hi, c2), n.not); }
    case 'isnull': return N.isnull(lowerRow(n.e, ctx), n.not);
    case 'like': return like(lowerRow(n.e, ctx), lowerRow(n.pat, ctx), n);
    case 'call':
      if (AGG[n.fn]) throw new Residue(`${n.fn} inside ${ctx.where ? 'a WHERE condition' : 'another aggregation'}`);
      return call(n, ctx, lowerRow);
    case 'select': throw new Residue(`a sub-select inside ${ctx.where ? 'a WHERE condition' : 'an aggregation'}`);
    default: throw new Residue(`unsupported ${n.t}`);
  }
}

function between(e, lo, hi, not) { const b = N.bin('AND', N.bin('>=', e, lo), N.bin('<=', e, hi)); return not ? N.not(b) : b; }
function like(e, pat, n) { return n.ci ? N.like(N.call('LOWER', [e]), N.call('LOWER', [pat]), n.not) : N.like(e, pat, n.not); }

// THIS (+/- k) for the date granularity on the other side of the comparison
function relValue(ctx, k) {
  const g = ctx.rel;
  if (!g) throw new Residue('THIS / PREVIOUS / NEXT compared with something that is not a date attribute');
  ctx.notes.push("THIS / PREVIOUS / NEXT are read from the warehouse's current date; GoodData uses the workspace time zone");
  if (g === 'week') ctx.notes.push('weeks start on Monday in the summary; GoodData uses the workspace week start');
  const now = TRUNC[g] === 'hour' || TRUNC[g] === 'minute' ? N.call('CURRENT_TIMESTAMP', []) : N.call('CURRENT_DATE', []);
  if (TRUNC[g]) { const base = N.call('DATE_TRUNC', [N.str(TRUNC[g]), now]); return k ? N.call('DATEADD', [N.str(TRUNC[g]), N.num(k), base]) : base; }
  if (g === 'year') { const y = N.call('YEAR', [now]); return k ? N.bin(k < 0 ? '-' : '+', y, N.num(Math.abs(k))) : y; }
  if (CYCLIC[g] && !k) return N.call(CYCLIC[g], [now]);
  throw new Residue(`THIS ${k < 0 ? '-' : '+'} ${Math.abs(k)} on the cyclic date attribute ${g} (it wraps around)`);
}

// ------------------------------------------------------------------ BY -> grain
function byRef(e, ctx) {
  if (e?.t !== 'ref' || !['attribute', 'label', 'date'].includes(e.kind)) throw new Residue(`BY on ${e?.t === 'ref' ? `{${e.kind}/${e.id}}` : 'an expression'} (only attributes set a grain)`);
  return ctx.env.col(e.kind, e.id).ref;
}

function lowerBy(by, ctx) {
  if (by.except.length) throw new Residue('BY … EXCEPT has no neutral grain');
  if (by.allOther) throw new Residue('BY … ALL OTHER (lock the metric to the listed attributes, ignoring the others and their filters) has no exact neutral grain');
  const all = by.items.filter((x) => x.all).map((x) => byRef(x.e, ctx));
  const plain = by.items.filter((x) => !x.all).map((x) => byRef(x.e, ctx));
  if (all.length && (plain.length || by.allOtherDims)) throw new Residue('BY mixing ALL and plain attributes');
  if (all.length) return { type: 'view', ignore_filters_on: [...new Set(all)] };
  if (by.allOtherDims && !plain.length) return { type: 'fixed', dimensions: [], keep_selections: true };
  if (!by.allOtherDims) ctx.notes.push(`BY ${plain.join(', ')}: computed per ${plain.join(', ')} whatever the visual shows; GoodData still splits it by visual attributes of other, unrelated datasets — check with parity`);
  return { type: 'fixed', dimensions: [...new Set(plain)], keep_selections: true };
}

// ------------------------------------------------------------------ FOR PREVIOUS -> time_intelligence
function lowerFor(f, ctx, asts) {
  if (f.fn === 'NEXT' || f.fn === 'NEXTPERIOD') throw new Residue(`FOR ${f.fn} (a later period) has no neutral period comparison`);
  if (f.fn === 'PREVIOUSPERIOD') throw new Residue('FOR PreviousPeriod (shifted by the length of the dashboard date filter) has no neutral period comparison');
  if (f.fn !== 'PREVIOUS') throw new Residue(`FOR ${f.fn}`);
  const a = f.args[0];
  const n = f.args[1] === undefined ? 1 : f.args[1].t === 'num' && Number.isInteger(f.args[1].v) ? f.args[1].v : NaN;
  if (!Number.isFinite(n) || n < 1) throw new Residue('FOR PREVIOUS with a period count that is not a positive whole number');
  const c = a?.t === 'ref' ? ctx.env.col(a.kind, a.id) : null;
  if (!c?.gran || !c.instance) throw new Residue('FOR PREVIOUS on something that is not a date attribute');
  const unit = c.gran === 'year' ? 'year' : TRUNC[c.gran] && c.gran !== 'hour' && c.gran !== 'minute' ? c.gran : null;
  if (!unit) throw new Residue(`FOR PREVIOUS on the date attribute ${c.gran}`);
  const tables = asts.flatMap((x) => refsIn(x)).filter((r) => !r.includes(':')).map((r) => r.split('.')[0]);
  const date = ctx.env.dateRaw(c.instance, tables, asts);
  ctx.notes.push(`FOR PREVIOUS: the value ${n} ${unit}${n > 1 ? 's' : ''} before the dates the visual shows; GoodData needs a ${unit} (or finer) date attribute in the visual — check with parity`);
  if (unit === 'year' && n === 1) return { type: 'prior_year', date };
  return { type: 'prior_period', date, n, unit };
}
