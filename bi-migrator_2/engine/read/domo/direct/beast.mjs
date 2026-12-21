// Domo Beast Mode (MySQL-flavoured SQL) -> neutral formula AST (summary/neutral.mjs), with no target in between.
//
//   const p = parseBeast(sql);              // { kind: 'expr', ast } | { kind: 'window', fn, args, partition, order, frame }
//   isAggregate(p)                          // true when the Beast Mode aggregates (a metric), else row level (a field)
//   lowerRow(p, env)    -> { ast, notes }
//   lowerMetric(p, env) -> { ast, grain?, window?, notes }
//
//   env = {
//     ref(name)        -> { kind: 'col' | 'field' | 'metric', ref | name, type }   (throws Residue)
//     columns()        -> every column ref of the home table (for FILTER ALLOW)
//     helper(s, text)  -> name of a hidden helper metric holding the structured result s
//     cardDims()       -> the grouping refs of the card a card-scoped Beast Mode is on ([] when unknown)
//   }
//
// Parsing is ATA's (read/domo/via-powerbi/vendor: rewriteBeast for FIXED / DATE_ADD syntax, powerbi/sqlexpr.mjs parseSql);
// the mapping to the neutral language is this file's. MySQL semantics (Domo's dialect) are kept exactly or the
// expression throws Residue: never approximated without a note.

import { parseSql } from '../../../lib/powerbi/sqlexpr.mjs';
import { rewriteBeast } from '../via-powerbi/vendor/domo.mjs';
import { N, Residue } from '../../../summary/neutral.mjs';

const REF = /^`([^`]+)`/;
const AGG = { SUM: 'SUM', AVG: 'AVG', AVERAGE: 'AVG', MIN: 'MIN', MAX: 'MAX', MEDIAN: 'MEDIAN', STDDEV: 'STDDEV', STDDEV_SAMP: 'STDDEV', STD: 'STDDEV_POP', STDDEV_POP: 'STDDEV_POP', VARIANCE: 'VAR_POP', VAR_POP: 'VAR_POP', VAR_SAMP: 'VARIANCE' };
const AGG_FNS = new Set([...Object.keys(AGG), 'COUNT', 'COUNT_DISTINCT', 'APPROX_COUNT_DISTINCT', 'APPROXIMATE_COUNT_DISTINCT', 'DOMO_FIXED']);
const SAME = new Set(['COALESCE', 'NULLIF', 'ABS', 'ROUND', 'FLOOR', 'MOD', 'POWER', 'SQRT', 'EXP', 'LN', 'LOG10', 'SIGN', 'GREATEST', 'LEAST',
  'UPPER', 'LOWER', 'TRIM', 'LEFT', 'RIGHT', 'REPLACE', 'CONCAT', 'CONTAINS', 'YEAR', 'QUARTER', 'MONTH', 'DAY', 'HOUR', 'MINUTE']);
const RENAME = { CEILING: 'CEIL', CEIL: 'CEIL', POW: 'POWER', DAYOFMONTH: 'DAY', UCASE: 'UPPER', LCASE: 'LOWER', CHAR_LENGTH: 'LENGTH', CHARACTER_LENGTH: 'LENGTH', LENGTH: 'LENGTH', TRUNCATE: 'TRUNC' };
const UNIT = { YEAR: 'year', QUARTER: 'quarter', MONTH: 'month', WEEK: 'week', DAY: 'day', HOUR: 'hour', MINUTE: 'minute', SECOND: 'second' };
const CAST = { CHAR: 'TEXT', VARCHAR: 'TEXT', TEXT: 'TEXT', STRING: 'TEXT', SIGNED: 'INTEGER', UNSIGNED: 'INTEGER', INT: 'INTEGER', INTEGER: 'INTEGER', BIGINT: 'INTEGER', LONG: 'INTEGER',
  DECIMAL: 'NUMBER', DOUBLE: 'NUMBER', FLOAT: 'NUMBER', NUMERIC: 'NUMBER', REAL: 'NUMBER', DATE: 'DATE', DATETIME: 'TIMESTAMP', TIMESTAMP: 'TIMESTAMP', BOOLEAN: 'BOOLEAN' };

// ------------------------------------------------------------------ parsing

// comments out (string literals and `names` kept)
export function stripComments(sql) {
  let out = ''; const s = String(sql ?? '');
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "'" || c === '"' || c === '`') { let j = i + 1; while (j < s.length && !(s[j] === c && s[j + 1] !== c)) j += s[j] === c ? 2 : 1; out += s.slice(i, j + 1); i = j; continue; }
    if (c === '-' && s[i + 1] === '-') { while (i < s.length && s[i] !== '\n') i++; out += ' '; continue; }
    if (c === '#') { while (i < s.length && s[i] !== '\n') i++; out += ' '; continue; }
    if (c === '/' && s[i + 1] === '*') { const e = s.indexOf('*/', i + 2); i = e < 0 ? s.length : e + 1; out += ' '; continue; }
    out += c;
  }
  return out.trim();
}

// index of the ")" closing the "(" at i (-1 when unbalanced); quotes skipped
function closing(s, i) {
  let d = 0;
  for (let k = i; k < s.length; k++) {
    const c = s[k];
    if (c === "'" || c === '`' || c === '"') { k = s.indexOf(c, k + 1); if (k < 0) return -1; continue; }
    if (c === '(') d++; else if (c === ')' && --d === 0) return k;
  }
  return -1;
}
// split at top-level commas
function splitTop(s) {
  const out = []; let d = 0; let cur = '';
  for (let k = 0; k < s.length; k++) {
    const c = s[k];
    if (c === "'" || c === '`' || c === '"') { const e = s.indexOf(c, k + 1); cur += s.slice(k, e + 1); k = e; continue; }
    if (c === '(') d++; else if (c === ')') d--;
    if (c === ',' && d === 0) { out.push(cur.trim()); cur = ''; } else cur += c;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

const parse = (text) => {
  try { return parseSql(rewriteBeast(text), { refs: [REF] }); } catch (e) { throw new Residue(`the Beast Mode doesn't parse (${e.message})`); }
};

export function parseBeast(sql) {
  const s = stripComments(sql);
  if (!s) throw new Residue('the Beast Mode is empty');
  const over = /\bOVER\s*\(/i.exec(s);
  if (!over) return { kind: 'expr', ast: parse(s) };
  // a window function: the whole Beast Mode must be FN(args) OVER ( ... )
  const head = /^([A-Za-z_]+)\s*\(/.exec(s);
  const end = head ? closing(s, head[0].length - 1) : -1;
  const ov = end >= 0 ? /^\s*OVER\s*\(/i.exec(s.slice(end + 1)) : null;
  if (!ov) throw new Residue('a window function (OVER) inside a larger expression');
  const bodyStart = end + 1 + ov[0].length - 1;
  const bodyEnd = closing(s, bodyStart);
  if (bodyEnd < 0 || s.slice(bodyEnd + 1).trim()) throw new Residue('a window function (OVER) inside a larger expression');
  const fn = head[1].toUpperCase();
  const argText = s.slice(head[0].length, end).trim();
  const args = argText ? splitTop(argText).map(parse) : [];
  const body = s.slice(bodyStart + 1, bodyEnd).trim();
  const m = /^(?:PARTITION\s+BY\s+([\s\S]*?))?\s*(?:ORDER\s+BY\s+([\s\S]*?))?\s*((?:ROWS|RANGE)\s+[\s\S]*)?$/i.exec(body);
  if (!m) throw new Residue(`window clause OVER (${body})`);
  const partition = m[1] ? splitTop(m[1]).map(parse) : [];
  const order = m[2] ? splitTop(m[2]).map((x) => { const d = /\s+(ASC|DESC)$/i.exec(x); return { ast: parse(d ? x.slice(0, d.index) : x), dir: d ? d[1].toLowerCase() : 'asc' }; }) : [];
  return { kind: 'window', fn, args, partition, order, frame: m[3] ? m[3].trim() : null };
}

export function isAggregate(p) {
  if (p.kind === 'window') return true;
  let agg = false;
  const visit = (n) => {
    if (!n || typeof n !== 'object' || agg) return;
    if (n.t === 'call' && AGG_FNS.has(n.fn)) { agg = true; return; }
    for (const v of Object.values(n)) { if (Array.isArray(v)) v.forEach((x) => (Array.isArray(x) ? x.forEach(visit) : visit(x))); else if (v && typeof v === 'object') visit(v); }
  };
  visit(p.ast);
  return agg;
}

// the Beast Mode names a text reads (`name`)
export const namesIn = (sql) => [...new Set([...String(stripComments(sql)).matchAll(/`([^`]+)`/g)].map((m) => m[1]))];

// ------------------------------------------------------------------ lowering

const unparen = (n) => { while (n?.t === 'paren') n = n.a; return n; };

class Lower {
  constructor(env, mode) { this.env = env; this.mode = mode; this.notes = []; this.inAgg = false; }
  note(t) { if (!this.notes.includes(t)) this.notes.push(t); }

  ref(name) {
    const r = this.env.ref(name);
    if (r.kind === 'metric') {
      if (this.mode === 'row') throw new Residue(`it reads the aggregate Beast Mode \`${name}\` per row`);
      if (this.inAgg) throw new Residue(`the aggregate Beast Mode \`${name}\` inside another aggregate`);
      return N.ref(`metric:${r.name}`);
    }
    if (this.mode === 'agg' && !this.inAgg) throw new Residue(`it reads \`${name}\` outside an aggregate`);
    return N.ref(r.ref);
  }

  e(n) {
    switch (n.t) {
      case 'num': return N.num(n.v);
      case 'str': return N.str(n.v);
      case 'null': return N.null();
      case 'bool': return N.bool(n.v);
      case 'paren': return this.e(n.a);
      case 'ref': return this.ref(n.name);
      case 'id': return this.ref(n.name); // an unquoted column name
      case 'col': throw new Residue(`qualified name ${n.of?.name || '?'}.${n.name}`);
      case 'un': return n.op === 'NOT' ? N.not(this.e(n.a)) : N.neg(this.e(n.a));
      case 'bin': return this.bin(n);
      case 'isnull': return N.isnull(this.e(n.a), n.not);
      case 'in': return N.in(this.e(n.a), n.list.map((x) => this.e(x)), n.not);
      case 'between': { const a = this.e(n.a); const r = N.bin('AND', N.bin('>=', a, this.e(n.lo)), N.bin('<=', a, this.e(n.hi))); return n.not ? N.not(r) : r; }
      case 'like':
        // Domo compares text case-insensitively (MySQL collation): the pattern match is made case-insensitive
        return N.like(N.call('LOWER', [this.e(n.a)]), N.call('LOWER', [this.e(n.pat)]), n.not);
      case 'case': return N.case(n.whens.map(([c, v]) => [this.e(c), this.e(v)]), n.else ? this.e(n.else) : null, n.subject ? this.e(n.subject) : null);
      case 'cast': { const t = CAST[String(n.type).replace(/\(.*$/, '').trim().toUpperCase()]; if (!t) throw new Residue(`CAST to ${n.type}`); return N.cast(this.e(n.a), t); }
      case 'call': return this.call(n);
      case 'interval': throw new Residue('INTERVAL arithmetic');
      case 'distinctfrom': throw new Residue('IS DISTINCT FROM');
      default: throw new Residue(`SQL construct ${n.t}`);
    }
  }

  bin(n) {
    const op = n.op;
    if (op === '%') return N.call('MOD', [this.e(n.a), this.e(n.b)]);
    if (op === '||') throw new Residue('|| (MySQL reads it as OR, other databases as text concatenation)');
    if (['+', '-', '*', '/', '=', '<>', '<', '<=', '>', '>=', 'AND', 'OR'].includes(op)) return N.bin(op, this.e(n.a), this.e(n.b));
    throw new Residue(`operator ${op}`);
  }

  agg(fn, n) {
    if (this.mode === 'row') throw new Residue(`aggregate ${fn}() in a row-level Beast Mode`);
    if (this.inAgg) throw new Residue(`${fn}() inside another aggregate (only FIXED nests aggregates)`);
    this.inAgg = true;
    try { return n(); } finally { this.inAgg = false; }
  }

  call(n) {
    const fn = n.fn; const a = n.args;
    const A = (i) => this.e(a[i]);
    const want = (k) => { if (a.length !== k) throw new Residue(`${fn}() with ${a.length} argument(s)`); };
    if (fn === 'DOMO_FIXED') return this.fixedInside(n);
    if (fn === 'COUNT') {
      return this.agg(fn, () => {
        if (n.star || !a.length || (a.length === 1 && a[0].t === 'num')) return N.call('COUNT', [N.num(1)]);
        want(1);
        return n.distinct ? N.call('COUNT_DISTINCT', [A(0)]) : N.call('COUNT', [A(0)]);
      });
    }
    if (fn === 'COUNT_DISTINCT') return this.agg(fn, () => { want(1); return N.call('COUNT_DISTINCT', [A(0)]); });
    if (fn === 'APPROX_COUNT_DISTINCT' || fn === 'APPROXIMATE_COUNT_DISTINCT') {
      return this.agg(fn, () => { want(1); this.note('Domo estimates the distinct count (APPROXIMATE_COUNT_DISTINCT); the summary counts exactly, so large counts can differ slightly'); return N.call('COUNT_DISTINCT', [A(0)]); });
    }
    if (AGG[fn]) {
      return this.agg(fn, () => {
        want(1);
        if (n.distinct) throw new Residue(`${fn}(DISTINCT ...) has no neutral form`);
        return N.call(AGG[fn], [A(0)]);
      });
    }
    if (['CURRENT_DATE', 'CURDATE', 'TODAY'].includes(fn)) { if (a.length) throw new Residue(`${fn} with arguments`); return N.call('CURRENT_DATE', []); }
    if (['NOW', 'CURRENT_TIMESTAMP', 'SYSDATE', 'LOCALTIMESTAMP'].includes(fn)) { if (a.length) throw new Residue(`${fn} with arguments`); return N.call('CURRENT_TIMESTAMP', []); }
    if (fn === 'ROUND') { if (a.length < 1 || a.length > 2) want(1); return N.call('ROUND', a.map((_, i) => A(i))); }
    if (SAME.has(fn)) return N.call(fn, a.map((_, i) => A(i)));
    if (RENAME[fn]) return N.call(RENAME[fn], a.map((_, i) => A(i)));
    if (fn === 'LOG') { if (a.length === 1) return N.call('LN', [A(0)]); throw new Residue('LOG(base, x)'); }
    if (fn === 'SUBSTRING' || fn === 'SUBSTR' || fn === 'MID') {
      if (a.length < 2 || a.length > 3) throw new Residue(`${fn}() with ${a.length} argument(s)`);
      const p = unparen(a[1]);
      if (!(p.t === 'num' && p.v >= 1)) throw new Residue(`${fn}() with a start position that isn't a positive number (MySQL counts a negative one from the end)`);
      return N.call('SUBSTR', a.map((_, i) => A(i)));
    }
    if (fn === 'IFNULL') { want(2); return N.call('COALESCE', [A(0), A(1)]); }
    if (fn === 'ISNULL') { want(1); return N.isnull(A(0)); }
    if (fn === 'IF') { want(3); return N.case([[A(0), A(1)]], A(2)); }
    if (fn === 'DATEADD') {
      // rewriteBeast: DATE_ADD(d, INTERVAL n UNIT) / DATE_SUB -> DATEADD('UNIT', ±n, d)
      want(3);
      const u = UNIT[String(unparen(a[0])?.v || '').toUpperCase()];
      if (!u) throw new Residue(`DATE_ADD with unit ${unparen(a[0])?.v || '?'}`);
      return N.call('DATEADD', [N.str(u), A(1), A(2)]);
    }
    if (fn === 'DATE_ADD' || fn === 'ADDDATE' || fn === 'DATE_SUB' || fn === 'SUBDATE') {
      // DATE_ADD(d, n): n days
      want(2);
      const k = A(1);
      return N.call('DATEADD', [N.str('day'), /SUB/.test(fn) ? N.neg(k) : k, A(0)]);
    }
    if (fn === 'DATEDIFF') { want(2); return N.call('DATEDIFF', [N.str('day'), A(1), A(0)]); }
    if (fn === 'DAYOFWEEK') { want(1); return N.bin('+', N.call('DAYOFWEEK', [A(0)]), N.num(1)); } // MySQL 1 = Sunday, neutral 0 = Sunday
    if (fn === 'WEEKDAY') { want(1); return N.call('MOD', [N.bin('+', N.call('DAYOFWEEK', [A(0)]), N.num(6)), N.num(7)]); } // MySQL 0 = Monday
    if (fn === 'DAYOFYEAR') { want(1); const d = A(0); return N.bin('+', N.call('DATEDIFF', [N.str('day'), N.call('DATE_TRUNC', [N.str('year'), d]), d]), N.num(1)); }
    if (fn === 'MONTHNAME') { want(1); return N.call('MONTHNAME_FULL', [A(0)]); }
    if (fn === 'DAYNAME') { want(1); return N.call('DAYNAME_FULL', [A(0)]); }
    if (fn === 'LAST_DAY') { want(1); return N.call('DATEADD', [N.str('day'), N.num(-1), N.call('DATEADD', [N.str('month'), N.num(1), N.call('DATE_TRUNC', [N.str('month'), A(0)])])]); }
    if (fn === 'DATE') { want(1); return N.cast(A(0), 'DATE'); }
    if (fn === 'DATE_FORMAT') return this.dateFormat(n);
    if (fn === 'STR_TO_DATE') return this.strToDate(n);
    throw new Residue(`${fn}() has no neutral form`);
  }

  // DATE_FORMAT(d, '%Y-%m'): every token rebuilt from date parts (only tokens with an exact neutral form)
  dateFormat(n) {
    const f = unparen(n.args[1]);
    if (n.args.length !== 2 || f?.t !== 'str') throw new Residue('DATE_FORMAT with a format that isn\'t a literal');
    const d = this.e(n.args[0]);
    const txt = (x) => N.cast(x, 'TEXT');
    const pad = (x) => N.call('RIGHT', [N.call('CONCAT', [N.str('0'), txt(x)]), N.num(2)]);
    const TOK = {
      Y: () => txt(N.call('YEAR', [d])), m: () => pad(N.call('MONTH', [d])), c: () => txt(N.call('MONTH', [d])), d: () => pad(N.call('DAY', [d])), e: () => txt(N.call('DAY', [d])),
      H: () => pad(N.call('HOUR', [d])), k: () => txt(N.call('HOUR', [d])), i: () => pad(N.call('MINUTE', [d])), M: () => N.call('MONTHNAME_FULL', [d]), W: () => N.call('DAYNAME_FULL', [d]),
      y: () => N.call('RIGHT', [txt(N.call('YEAR', [d])), N.num(2)]), '%': () => N.str('%'),
    };
    const parts = []; let lit = '';
    const s = f.v;
    for (let k = 0; k < s.length; k++) {
      if (s[k] !== '%') { lit += s[k]; continue; }
      const t = s[++k];
      if (!TOK[t]) throw new Residue(`DATE_FORMAT token %${t ?? ''} has no exact neutral form`);
      if (t === '%') { lit += '%'; continue; }
      if (lit) { parts.push(N.str(lit)); lit = ''; }
      parts.push(TOK[t]());
    }
    if (lit) parts.push(N.str(lit));
    if (!parts.length) return N.str('');
    return parts.length === 1 ? parts[0] : N.call('CONCAT', parts);
  }

  // STR_TO_DATE(s, '%m/%d/%Y'): the date built from its numeric parts (one separator character between them)
  strToDate(n) {
    const f = unparen(n.args[1]);
    if (n.args.length !== 2 || f?.t !== 'str') throw new Residue('STR_TO_DATE with a format that isn\'t a literal');
    const m = /^%([YmdceY])(.)%([YmdceY])\2%([YmdceY])$/.exec(f.v);
    if (!m) throw new Residue(`STR_TO_DATE format '${f.v}' (only day / month / year numbers with one separator are rebuilt exactly)`);
    const sep = m[2]; const order = [m[1], m[3], m[4]].map((t) => ({ Y: 'y', m: 'm', c: 'm', d: 'd', e: 'd' }[t]));
    if (new Set(order).size !== 3) throw new Residue(`STR_TO_DATE format '${f.v}'`);
    const s = this.e(n.args[0]);
    const part = (k) => N.cast(N.call('SPLIT_PART', [s, N.str(sep), N.num(order.indexOf(k) + 1)]), 'INTEGER');
    // Jan 1 of the year, plus (month - 1) months, plus (day - 1) days
    const jan1 = N.call('DATEADD', [N.str('year'), N.bin('-', part('y'), N.num(2000)), N.cast(N.str('2000-01-01'), 'DATE')]);
    return N.call('DATEADD', [N.str('day'), N.bin('-', part('d'), N.num(1)), N.call('DATEADD', [N.str('month'), N.bin('-', part('m'), N.num(1)), jan1])]);
  }

  // a FIXED expression inside a larger aggregate formula -> a hidden helper metric
  fixedInside(n) {
    if (this.mode === 'row') throw new Residue('FIXED in a row-level Beast Mode');
    if (this.inAgg) throw new Residue('FIXED inside an aggregate whose argument has other terms');
    const s = fixed(n, this.env);
    for (const x of s.notes) this.note(x);
    return N.ref(`metric:${this.env.helper(s, n)}`);
  }
}

// DOMO_FIXED(inner, 'OUTER|MODE|FMODE|k', byCols..., filterCols...) (rewriteBeast) -> { ast, grain, notes }
function fixed(n, env) {
  const [outer, mode, fmode, kRaw] = String(unparen(n.args[1])?.v || '').split('|');
  const k = Number(kRaw || 0);
  const lo = new Lower(env, 'agg');
  const inner = lo.e(n.args[0]);
  if (!isAggregate({ kind: 'expr', ast: n.args[0] })) throw new Residue('FIXED over an expression that isn\'t aggregated');
  if (JSON.stringify(n.args[0]).includes('DOMO_FIXED')) throw new Residue('FIXED inside FIXED');
  const dim = (x) => {
    const u = unparen(x);
    if (u?.t !== 'ref' && u?.t !== 'id') throw new Residue('a FIXED column that isn\'t a column name');
    const r = env.ref(u.name);
    if (r.kind === 'metric') throw new Residue(`FIXED by the aggregate Beast Mode \`${u.name}\``);
    return r.ref;
  };
  const by = n.args.slice(2, 2 + k).map(dim);
  const fc = n.args.slice(2 + k).map(dim);
  const notes = [...lo.notes];
  let grain;
  if (mode === 'ADD') {
    const ag = { SUM: 'sum', AVG: 'avg', AVERAGE: 'avg', MIN: 'min', MAX: 'max', MEDIAN: 'median' }[outer];
    if (!ag) throw new Residue(`FIXED (ADD ...) ${outer ? `under ${outer}` : 'with no outer aggregate'}`);
    grain = { type: 'include', dimensions: by, aggregate: ag };
  } else if (mode === 'REMOVE') {
    grain = { type: 'exclude', dimensions: by };
  } else if (mode === 'BY' || mode === 'ALL') {
    grain = { type: 'fixed', dimensions: mode === 'ALL' ? [] : by };
    if (fmode !== 'NONE') grain.keep_selections = true;
    if (outer && outer !== 'SUM') notes.push(`Domo combines the per-${by.length ? by.map((d) => d.split('.').slice(1).join('.')).join(', ') : 'total'} values with ${outer} when a card is grouped more coarsely than that; the summary shows the value at that level, which is the same whenever the card is grouped by ${by.length ? 'those columns or finer' : 'anything'}`);
  } else throw new Residue(`FIXED mode ${mode}`);
  if (fmode === 'NONE') grain.ignore_filters_on = ['*'];
  if (fmode === 'DENY') grain.ignore_filters_on = fc;
  if (fmode === 'ALLOW') {
    grain.ignore_filters_on = env.columns().filter((c) => !fc.includes(c));
    notes.push(`FILTER ALLOW ${fc.map((c) => c.split('.').slice(1).join('.')).join(', ')}: written as ignoring the filters on every other column of the DataSet; a filter on another calculated field still applies`);
  }
  return { ast: inner, grain, notes };
}

export function lowerRow(p, env) {
  if (p.kind === 'window') throw new Residue('a window function in a row-level Beast Mode');
  const lo = new Lower(env, 'row');
  return { ast: lo.e(p.ast), notes: lo.notes };
}

export function lowerMetric(p, env) {
  if (p.kind === 'window') return lowerWindow(p, env);
  const top = unparen(p.ast);
  if (top.t === 'call' && top.fn === 'DOMO_FIXED') return fixed(top, env);
  const lo = new Lower(env, 'agg');
  return { ast: lo.e(p.ast), notes: lo.notes };
}

// FN(args) OVER (PARTITION BY .. ORDER BY ..) over the card's rows
function lowerWindow(p, env) {
  const notes = [];
  const dimOf = (x) => {
    const u = unparen(x);
    if (u?.t !== 'ref' && u?.t !== 'id') throw new Residue('a window PARTITION / ORDER BY that isn\'t a column');
    const r = env.ref(u.name);
    if (r.kind === 'metric') throw new Residue(`a window ordered by the aggregate Beast Mode \`${u.name}\``);
    return r.ref;
  };
  const partition = p.partition.map(dimOf);
  const measure = (x) => { const lo = new Lower(env, 'agg'); const ast = lo.e(x); notes.push(...lo.notes); if (!isAggregate({ kind: 'expr', ast: x })) throw new Residue('a window over a value that isn\'t aggregated'); return ast; };
  const along = (cols) => `Domo runs the window over the card's rows ordered by ${cols.map((c) => c.split('.').slice(1).join('.')).join(', ')}; the summary runs it along ${cols.length > 1 ? 'those columns' : 'that column'} (per value of the card's other groupings, if it has any)`;
  if (p.frame) throw new Residue(`window frame ${p.frame}`);
  const fn = p.fn;
  // an aggregate of an aggregate over the whole card (or per partition): the total at that level
  if (['SUM', 'MIN', 'MAX'].includes(fn) && !p.order.length) {
    if (p.args.length !== 1) throw new Residue(`${fn}() OVER with ${p.args.length} argument(s)`);
    const inner = unparen(p.args[0]);
    if (!(inner.t === 'call' && inner.fn === fn)) throw new Residue(`${fn}(...) OVER () over another aggregate`);
    return { ast: measure(inner), grain: { type: 'fixed', dimensions: partition, keep_selections: true }, notes };
  }
  if (fn === 'SUM') {
    if (p.args.length !== 1) throw new Residue(`SUM() OVER with ${p.args.length} argument(s)`);
    if (p.order.some((o) => o.dir === 'desc')) throw new Residue('a running total in descending order');
    const order = p.order.map((o) => dimOf(o.ast));
    notes.push(along(order));
    return { ast: measure(p.args[0]), window: { type: 'running_total', order_by: order, partition_by: partition }, notes };
  }
  if (fn === 'LAG' || fn === 'LEAD') {
    if (p.args.length < 1 || p.args.length > 2) throw new Residue(`${fn}() with ${p.args.length} argument(s)`);
    const k = p.args[1] ? unparen(p.args[1]) : { t: 'num', v: 1 };
    if (k.t !== 'num' || !Number.isInteger(k.v) || k.v < 1) throw new Residue(`${fn}() with an offset that isn't a positive whole number`);
    if (!p.order.length || p.order.some((o) => o.dir === 'desc')) throw new Residue(`${fn}() without an ascending ORDER BY`);
    const order = p.order.map((o) => dimOf(o.ast));
    notes.push(along(order));
    return { ast: measure(p.args[0]), window: { type: 'lookup', offset: fn === 'LAG' ? -k.v : k.v, order_by: order, partition_by: partition }, notes };
  }
  if (fn === 'RANK' || fn === 'DENSE_RANK') {
    if (p.args.length) throw new Residue(`${fn}() with arguments`);
    if (p.order.length !== 1) throw new Residue(`${fn}() ordered by ${p.order.length} expressions`);
    const dims = env.cardDims().filter((d) => !partition.includes(d));
    if (!dims.length) throw new Residue(`${fn}(): the card it ranks across isn't known (the Beast Mode isn't on one card)`);
    notes.push(`Domo ranks the card's rows; the summary ranks across ${dims.map((d) => d.split('.').slice(1).join('.')).join(', ')}, the card's grouping`);
    return { ast: measure(p.order[0].ast), window: { type: fn === 'RANK' ? 'rank' : 'dense_rank', order_by: dims, partition_by: partition, direction: p.order[0].dir }, notes };
  }
  throw new Residue(`${fn}() OVER (...) has no neutral form`);
}
