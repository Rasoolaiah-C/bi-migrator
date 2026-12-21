// SQL-style expression -> DAX. Parses the expression dialect most BI tools share for
// calculated fields (Looker / Omni `sql:`, Domo Beast Modes, Sisense / QuickSight /
// ThoughtSpot formulas after their own field syntax is mapped to refs) and emits DAX
// for a measure (aggregate context) or a calculated column (row context).
// Canonical copy: shared/lib/powerbi/ (vendored into every *-to-powerbi plugin).
//
//   const ast = parseSql(src, { refs: [/^\$\{([^}]+)\}/] });
//   const { dax } = toDax(ast, ctx);
//   ctx = { mode: 'measure'|'row', home, dialect, resolve(refNode) -> binding, reaches(a, b), pickHome(tables), warn(msg), fns }
//   binding = { kind: 'column', table, column, type } | { kind: 'measure', measure, type }
//           | { kind: 'dax', dax, type, agg } | { kind: 'ast', ast }      (inlined source expression)
//
// SQL NULL semantics are kept: + - || propagate NULL (DAX BLANK + 1 = 1, so the
// operands are guarded), comparisons with NULL are not TRUE (guarded with ISBLANK),
// `/` becomes DIVIDE. Anything without an exact equivalent throws TranslationGap.

import { TranslationGap, daxCol, daxMeasure, daxStr, daxTable } from './daxfmt.mjs';

export { TranslationGap };

// ------------------------------------------------------------------ tokenizer

const KEYWORDS = new Set(['AND', 'OR', 'NOT', 'IS', 'NULL', 'IN', 'BETWEEN', 'LIKE', 'ILIKE', 'CASE', 'WHEN', 'THEN', 'ELSE', 'END', 'TRUE', 'FALSE', 'DISTINCT', 'AS', 'OVER', 'INTERVAL', 'FROM', 'SELECT']);

export function tokenize(src, { refs = [] } = {}) {
  const toks = [];
  let i = 0;
  const s = String(src);
  outer: while (i < s.length) {
    const c = s[i];
    if (/\s/.test(c)) { i++; continue; }
    if (c === '-' && s[i + 1] === '-') { while (i < s.length && s[i] !== '\n') i++; continue; }
    if (c === '/' && s[i + 1] === '*') { const j = s.indexOf('*/', i + 2); i = j < 0 ? s.length : j + 2; continue; }
    for (const re of refs) {
      const m = re.exec(s.slice(i));
      if (m) { toks.push({ k: 'ref', v: m[1] ?? m[0], raw: m[0] }); i += m[0].length; continue outer; }
    }
    if (c === "'") {
      let j = i + 1; let v = '';
      while (j < s.length) { if (s[j] === "'") { if (s[j + 1] === "'") { v += "'"; j += 2; continue; } break; } if (s[j] === '\\' && s[j + 1] === "'") { v += "'"; j += 2; continue; } v += s[j++]; }
      toks.push({ k: 'str', v }); i = j + 1; continue;
    }
    if (c === '"' || c === '`') {
      const j = s.indexOf(c, i + 1);
      toks.push({ k: 'id', v: s.slice(i + 1, j < 0 ? s.length : j), quoted: true }); i = j < 0 ? s.length : j + 1; continue;
    }
    const num = /^(\d+\.?\d*(?:[eE][-+]?\d+)?|\.\d+(?:[eE][-+]?\d+)?)/.exec(s.slice(i));
    if (num) { toks.push({ k: 'num', v: Number(num[1]) }); i += num[1].length; continue; }
    const id = /^[A-Za-z_][A-Za-z0-9_$]*/.exec(s.slice(i));
    if (id) { const u = id[0].toUpperCase(); toks.push(KEYWORDS.has(u) ? { k: 'kw', v: u } : { k: 'id', v: id[0] }); i += id[0].length; continue; }
    const op = /^(<>|!=|<=|>=|\|\||::|=>|[-+*/%=<>(),.\[\]])/.exec(s.slice(i));
    if (op) { toks.push({ k: 'op', v: op[1] }); i += op[1].length; continue; }
    throw new TranslationGap(`unexpected character '${c}' in expression`);
  }
  return toks;
}

// ------------------------------------------------------------------ parser

export function parseSql(src, opts = {}) {
  const p = new P(tokenize(src, opts));
  const e = p.expr();
  if (p.peek()) throw new TranslationGap(`unexpected '${p.peek().v}' after the expression`);
  return e;
}

class P {
  constructor(t) { this.t = t; this.i = 0; }
  peek(o = 0) { return this.t[this.i + o]; }
  next() { return this.t[this.i++]; }
  is(k, v) { const x = this.peek(); return x && x.k === k && (v === undefined || x.v === v); }
  isKw(v) { return this.is('kw', v); }
  isOp(v) { return this.is('op', v); }
  eat(k, v) { if (!this.is(k, v)) throw new TranslationGap(`expected ${v || k} but found '${this.peek()?.v ?? 'end'}'`); return this.next(); }
  expr() { return this.or(); }
  or() { let a = this.and(); while (this.isKw('OR')) { this.next(); a = { t: 'bin', op: 'OR', a, b: this.and() }; } return a; }
  and() { let a = this.not(); while (this.isKw('AND')) { this.next(); a = { t: 'bin', op: 'AND', a, b: this.not() }; } return a; }
  not() { if (this.isKw('NOT')) { this.next(); return { t: 'un', op: 'NOT', a: this.not() }; } return this.cmp(); }
  cmp() {
    let a = this.concat();
    for (;;) {
      if (this.peek()?.k === 'op' && ['=', '<>', '!=', '<', '<=', '>', '>='].includes(this.peek().v)) { const op = this.next().v; a = { t: 'bin', op: op === '!=' ? '<>' : op, a, b: this.concat() }; continue; }
      if (this.isKw('IS')) {
        this.next(); const neg = this.isKw('NOT') ? (this.next(), true) : false;
        if (this.isKw('NULL')) { this.next(); a = { t: 'isnull', a, not: neg }; continue; }
        if (this.isKw('TRUE') || this.isKw('FALSE')) { const v = this.next().v === 'TRUE'; a = { t: 'bin', op: neg ? '<>' : '=', a, b: { t: 'bool', v } }; continue; }
        if (this.isKw('DISTINCT')) { this.next(); this.eat('kw', 'FROM'); a = { t: 'distinctfrom', a, b: this.concat(), not: neg }; continue; }
        throw new TranslationGap('unsupported IS expression');
      }
      const neg = this.isKw('NOT') && ['IN', 'BETWEEN', 'LIKE', 'ILIKE'].includes(this.peek(1)?.v) ? (this.next(), true) : false;
      if (this.isKw('IN')) {
        this.next(); this.eat('op', '(');
        if (this.isKw('SELECT')) throw new TranslationGap('IN (subquery) has no DAX equivalent');
        const list = [this.expr()]; while (this.isOp(',')) { this.next(); list.push(this.expr()); }
        this.eat('op', ')'); a = { t: 'in', a, list, not: neg }; continue;
      }
      if (this.isKw('BETWEEN')) { this.next(); const lo = this.concat(); this.eat('kw', 'AND'); a = { t: 'between', a, lo, hi: this.concat(), not: neg }; continue; }
      if (this.isKw('LIKE') || this.isKw('ILIKE')) { const ci = this.next().v === 'ILIKE'; a = { t: 'like', a, pat: this.concat(), ci, not: neg }; continue; }
      return a;
    }
  }
  concat() { let a = this.add(); while (this.isOp('||')) { this.next(); a = { t: 'bin', op: '||', a, b: this.add() }; } return a; }
  add() { let a = this.mul(); while (this.isOp('+') || this.isOp('-')) { const op = this.next().v; a = { t: 'bin', op, a, b: this.mul() }; } return a; }
  mul() { let a = this.unary(); while (this.isOp('*') || this.isOp('/') || this.isOp('%')) { const op = this.next().v; a = { t: 'bin', op, a, b: this.unary() }; } return a; }
  unary() {
    if (this.isOp('-')) { this.next(); const a = this.unary(); return a.t === 'num' ? { t: 'num', v: -a.v } : { t: 'un', op: '-', a }; }
    if (this.isOp('+')) { this.next(); return this.unary(); }
    return this.postfix();
  }
  postfix() {
    let a = this.primary();
    for (;;) {
      if (this.isOp('::')) { this.next(); a = { t: 'cast', a, type: this.typeName() }; continue; }
      if (this.isOp('.') && (a.t === 'ref' || a.t === 'id')) {
        this.next(); const n = this.next();
        if (!n || (n.k !== 'id' && n.k !== 'kw')) throw new TranslationGap('bad qualified name');
        a = { t: 'col', of: a, name: n.v, quoted: n.quoted }; continue;
      }
      if (this.isOp('.') && a.t === 'col') { this.next(); const n = this.next(); a = { t: 'col', of: a, name: n.v, quoted: n.quoted }; continue; }
      return a;
    }
  }
  typeName() {
    const n = this.next(); let ty = String(n.v).toUpperCase();
    if (this.isOp('(')) { this.next(); while (!this.isOp(')') && this.peek()) this.next(); this.eat('op', ')'); }
    if (ty === 'DOUBLE' && this.is('id') && /^precision$/i.test(this.peek().v)) this.next();
    return ty;
  }
  primary() {
    const x = this.next();
    if (!x) throw new TranslationGap('unexpected end of expression');
    if (x.k === 'num') return { t: 'num', v: x.v };
    if (x.k === 'str') return { t: 'str', v: x.v };
    if (x.k === 'ref') return { t: 'ref', name: x.v, raw: x.raw };
    if (x.k === 'kw') {
      if (x.v === 'NULL') return { t: 'null' };
      if (x.v === 'TRUE' || x.v === 'FALSE') return { t: 'bool', v: x.v === 'TRUE' };
      if (x.v === 'CASE') return this.caseExpr();
      if (x.v === 'INTERVAL') { const v = this.next(); return { t: 'interval', v: String(v.v) }; }
      if (x.v === 'SELECT') throw new TranslationGap('subqueries have no DAX equivalent');
      throw new TranslationGap(`unexpected keyword ${x.v}`);
    }
    if (x.k === 'op' && x.v === '(') {
      if (this.isKw('SELECT')) throw new TranslationGap('subqueries have no DAX equivalent');
      const e = this.expr(); this.eat('op', ')'); return { t: 'paren', a: e };
    }
    if (x.k === 'id') {
      if (!x.quoted && this.isOp('(')) return this.call(x.v.toUpperCase());
      if (!x.quoted && /^(CURRENT_DATE|CURRENT_TIMESTAMP|SYSDATE|SYSTIMESTAMP|GETDATE|NOW|TODAY)$/i.test(x.v)) return { t: 'call', fn: x.v.toUpperCase(), args: [] };
      return { t: 'id', name: x.v, quoted: !!x.quoted };
    }
    throw new TranslationGap(`unexpected '${x.v}'`);
  }
  call(fn) {
    this.eat('op', '(');
    const node = { t: 'call', fn, args: [] };
    if (fn === 'CAST' || fn === 'TRY_CAST') {
      const a = this.expr(); this.eat('kw', 'AS'); const type = this.typeName(); this.eat('op', ')');
      return { t: 'cast', a, type };
    }
    if (fn === 'EXTRACT' || fn === 'DATE_PART' && this.is('id') && this.peek(1)?.k === 'kw' && this.peek(1).v === 'FROM') {
      const part = String(this.next().v).toUpperCase(); this.eat('kw', 'FROM'); const a = this.expr(); this.eat('op', ')');
      return { t: 'call', fn: 'EXTRACT', args: [{ t: 'str', v: part }, a] };
    }
    if (this.isKw('DISTINCT')) { this.next(); node.distinct = true; }
    if (this.isOp('*')) { this.next(); node.star = true; }
    else if (!this.isOp(')')) {
      node.args.push(this.expr());
      while (this.isOp(',')) { this.next(); node.args.push(this.expr()); }
    }
    this.eat('op', ')');
    if (this.isKw('OVER')) throw new TranslationGap(`window function ${fn}(...) OVER (...) has no direct DAX measure equivalent`);
    if (this.is('id') && /^within$/i.test(this.peek().v)) throw new TranslationGap(`${fn} ... WITHIN GROUP has no DAX equivalent`);
    return node;
  }
  caseExpr() {
    const node = { t: 'case', whens: [], else: null };
    if (!this.isKw('WHEN')) node.subject = this.expr();
    while (this.isKw('WHEN')) { this.next(); const c = this.expr(); this.eat('kw', 'THEN'); node.whens.push([c, this.expr()]); }
    if (this.isKw('ELSE')) { this.next(); node.else = this.expr(); }
    this.eat('kw', 'END');
    return node;
  }
}

// ------------------------------------------------------------------ DAX emitter

const AGG = new Set(['SUM', 'AVG', 'AVERAGE', 'MIN', 'MAX', 'COUNT', 'COUNT_DISTINCT', 'COUNTD', 'MEDIAN', 'STDDEV', 'STDDEV_SAMP', 'STDDEV_POP', 'STDEV', 'VARIANCE', 'VAR_SAMP', 'VAR_POP', 'APPROX_COUNT_DISTINCT', 'ANY_VALUE', 'COUNTIF', 'SUMIF']);
const CASE_SENSITIVE = new Set(['snowflake', 'postgres', 'redshift', 'bigquery', 'databricks', 'oracle']);
const isLit = (r) => r.lit;
const paren = (d) => (/^[\w.'\[\]"]+$|^\(.*\)$|^[A-Z.]+\(.*\)$/s.test(d) && balancedParens(d) ? d : `(${d})`);
function balancedParens(d) { let n = 0; for (const c of d) { if (c === '(') n++; else if (c === ')') { n--; if (n < 0) return false; } } return n === 0; }

export function toDax(ast, ctx) {
  const e = new Emitter(ctx);
  const r = e.emit(ast, { agg: false });
  if (ctx.mode === 'measure' && !r.agg && !r.lit && r.kind === 'column') throw new TranslationGap('a row-level field used as a measure (no aggregate)');
  return { dax: r.d, type: r.ty, agg: r.agg };
}

class Emitter {
  constructor(ctx) {
    this.ctx = ctx;
    this.dialect = ctx.dialect || 'snowflake';
    this.warn = ctx.warn || (() => {});
  }

  // scope: { agg: inside an aggregate's row context, home: iterator table }
  emit(n, sc) {
    switch (n.t) {
      case 'num': return { d: String(n.v), ty: 'num', lit: true, nn: true };
      case 'str': return { d: daxStr(n.v), ty: 'str', lit: true, nn: true };
      case 'bool': return { d: n.v ? 'TRUE()' : 'FALSE()', ty: 'bool', lit: true, nn: true };
      case 'null': return { d: 'BLANK()', ty: null, lit: true, nn: false };
      case 'paren': { const r = this.emit(n.a, sc); return { ...r, d: r.lit ? r.d : `(${r.d})` }; }
      case 'ref': case 'id': case 'col': return this.field(n, sc);
      case 'un': {
        const a = this.emit(n.a, sc);
        if (n.op === 'NOT') return { ...a, d: `NOT ${paren(a.d)}`, ty: 'bool', lit: false };
        return { ...a, d: `-${paren(a.d)}`, lit: a.lit };
      }
      case 'bin': return this.bin(n, sc);
      case 'isnull': { const a = this.emit(n.a, sc); return { d: `${n.not ? 'NOT ' : ''}ISBLANK(${a.d})`, ty: 'bool', agg: a.agg, nn: true }; }
      case 'distinctfrom': {
        const a = this.emit(n.a, sc); const b = this.emit(n.b, sc);
        const same = `(ISBLANK(${a.d}) && ISBLANK(${b.d})) || (NOT ISBLANK(${a.d}) && NOT ISBLANK(${b.d}) && ${a.d} == ${b.d})`;
        return { d: n.not ? `(${same})` : `NOT (${same})`, ty: 'bool', agg: a.agg || b.agg, nn: true };
      }
      case 'in': {
        const a = this.emit(n.a, sc); const list = n.list.map((x) => this.emit(x, sc));
        if (list.some((x) => !x.lit)) {
          const ors = list.map((x) => this.cmpOp('=', a, x)).join(' || ');
          return { d: n.not ? `NOT (${ors})` : `(${ors})`, ty: 'bool', agg: a.agg, nn: true };
        }
        if (list.some((x) => x.ty === 'str')) this.caseWarn();
        const inner = `${a.d} IN {${list.map((x) => x.d).join(', ')}}`;
        const d = n.not ? `NOT ${inner}` : inner;
        return { d: a.nn ? d : `(NOT ISBLANK(${a.d}) && ${d})`, ty: 'bool', agg: a.agg, nn: true };
      }
      case 'between': {
        const a = this.emit(n.a, sc); const lo = this.emit(n.lo, sc); const hi = this.emit(n.hi, sc);
        const d = `${this.cmpOp('>=', a, lo)} && ${this.cmpOp('<=', a, hi)}`;
        return { d: n.not ? `NOT (${d})` : `(${d})`, ty: 'bool', agg: a.agg, nn: true };
      }
      case 'like': return this.like(n, sc);
      case 'case': return this.caseExpr(n, sc);
      case 'cast': return this.cast(n, sc);
      case 'call': return this.call(n, sc);
      case 'interval': throw new TranslationGap('INTERVAL arithmetic: use DATEADD-style functions');
      default: throw new TranslationGap(`unsupported expression node ${n.t}`);
    }
  }

  caseWarn() { this.warn('text comparisons in DAX are case-insensitive (SQL = / IN are case-sensitive on most warehouses); check values that differ only by case'); }

  field(n, sc) {
    const b = this.ctx.resolve(n, sc);
    if (!b) throw new TranslationGap(`unknown field ${n.raw || n.name}`);
    if (b.kind === 'ast') return this.emit(b.ast, sc);
    if (b.kind === 'dax') return { d: b.dax, ty: b.type || null, agg: !!b.agg, nn: !!b.nn, lit: !!b.lit };
    if (b.kind === 'measure') {
      if (sc.agg) throw new TranslationGap(`measure ${b.measure} used inside an aggregate (row context)`);
      return { d: daxMeasure(b.measure), ty: b.type || 'num', agg: true, kind: 'measure' };
    }
    // column
    const mode = this.ctx.mode;
    if (mode === 'measure' && !sc.agg) throw new TranslationGap(`column ${b.table}[${b.column}] used outside an aggregate in a measure`);
    const home = sc.agg ? sc.home : this.ctx.home;
    let d = daxCol(b.table, b.column);
    if (home && b.table !== home) {
      if (this.ctx.reaches && !this.ctx.reaches(home, b.table)) throw new TranslationGap(`${b.table}[${b.column}] is not reachable many-to-one from ${home}`);
      d = `RELATED(${d})`;
    }
    return { d, ty: b.type || null, kind: 'column', table: b.table, column: b.column, nn: false };
  }

  cmpOp(op, a, b) {
    const dop = op === '<>' ? '<>' : op;
    if ((a.ty === 'str' && b.lit) || (b.ty === 'str' && a.lit)) this.caseWarn();
    const core = `${a.d} ${dop} ${b.d}`;
    const guards = [a, b].filter((x) => !x.lit && !x.nn).map((x) => `NOT ISBLANK(${x.d})`);
    return guards.length ? `(${[...guards, core].join(' && ')})` : core;
  }

  bin(n, sc) {
    if (n.op === 'AND' || n.op === 'OR') {
      const a = this.emit(n.a, sc); const b = this.emit(n.b, sc);
      return { d: `${paren(a.d)} ${n.op === 'AND' ? '&&' : '||'} ${paren(b.d)}`, ty: 'bool', agg: a.agg || b.agg, nn: true };
    }
    // x / NULLIF(y, 0) -> DIVIDE(x, y)
    if (n.op === '/' && n.b.t === 'call' && n.b.fn === 'NULLIF' && n.b.args[1]?.t === 'num' && n.b.args[1].v === 0) {
      const a = this.emit(n.a, sc); const b = this.emit(n.b.args[0], sc);
      return { d: `DIVIDE(${a.d}, ${b.d})`, ty: 'num', agg: a.agg || b.agg };
    }
    const a = this.emit(n.a, sc); const b = this.emit(n.b, sc);
    const agg = a.agg || b.agg;
    if (['=', '<>', '<', '<=', '>', '>='].includes(n.op)) return { d: this.cmpOp(n.op, a, b), ty: 'bool', agg, nn: true };
    if (n.op === '/') {
      if (['postgres', 'redshift', 'sqlserver'].includes(this.dialect) && a.ty === 'int' && b.ty === 'int') return { d: `QUOTIENT(${a.d}, ${b.d})`, ty: 'num', agg };
      return { d: `DIVIDE(${a.d}, ${b.d})`, ty: 'num', agg };
    }
    if (n.op === '%') { this.warn('MOD: DAX takes the sign of the divisor, SQL the sign of the dividend (differs for negative values)'); return { d: `MOD(${a.d}, ${b.d})`, ty: 'num', agg }; }
    if (n.op === '||') return this.concatAll([a, b], true);
    if (n.op === '*') return { d: `${paren(a.d)} * ${paren(b.d)}`, ty: 'num', agg, lit: a.lit && b.lit };
    // + and -: SQL NULL propagates, DAX BLANK acts as 0
    const date = a.ty === 'date' || b.ty === 'date';
    const core = `${paren(a.d)} ${n.op} ${paren(b.d)}`;
    const guards = [a, b].filter((x) => !x.lit && !x.nn).map((x) => `ISBLANK(${x.d})`);
    return { d: guards.length ? `IF(${guards.join(' || ')}, BLANK(), ${core})` : core, ty: date && n.op === '+' ? 'date' : date && a.ty === 'date' && b.ty === 'date' ? 'num' : date ? 'date' : 'num', agg, lit: a.lit && b.lit, nn: !guards.length && a.nn && b.nn };
  }

  // SQL || and Snowflake/MySQL CONCAT: NULL if any part is NULL; Postgres CONCAT skips NULLs
  concatAll(parts, nullProp) {
    const d = parts.map((p) => (p.ty === 'str' || p.lit ? p.d : `${paren(p.d)} & ""`)).join(' & ');
    const guards = nullProp ? parts.filter((x) => !x.lit && !x.nn).map((x) => `ISBLANK(${x.d})`) : [];
    return { d: guards.length ? `IF(${guards.join(' || ')}, BLANK(), ${d})` : d, ty: 'str', agg: parts.some((p) => p.agg) };
  }

  like(n, sc) {
    const a = this.emit(n.a, sc);
    if (n.pat.t !== 'str') throw new TranslationGap('LIKE with a non-literal pattern');
    const p = n.pat.v;
    const ci = n.ci || !CASE_SENSITIVE.has(this.dialect);
    if (/[_\\]/.test(p.replace(/%/g, ''))) throw new TranslationGap(`LIKE pattern '${p}' uses _ or escapes`);
    const parts = p.split('%');
    let d;
    const eq = (x, lit) => (ci ? `${x} = ${daxStr(lit)}` : `EXACT(${x}, ${daxStr(lit)})`);
    if (parts.length === 1) d = eq(a.d, p);
    else if (parts.length === 2 && parts[1] === '') d = eq(`LEFT(${a.d}, ${parts[0].length})`, parts[0]);
    else if (parts.length === 2 && parts[0] === '') d = eq(`RIGHT(${a.d}, ${parts[1].length})`, parts[1]);
    else if (parts.length === 3 && parts[0] === '' && parts[2] === '') d = `${ci ? 'CONTAINSSTRING' : 'CONTAINSSTRINGEXACT'}(${a.d}, ${daxStr(parts[1])})`;
    else throw new TranslationGap(`LIKE pattern '${p}'`);
    d = `NOT ISBLANK(${a.d}) && ${d}`;
    return { d: n.not ? `NOT (${d})` : `(${d})`, ty: 'bool', agg: a.agg, nn: true };
  }

  caseExpr(n, sc) {
    let agg = false;
    const pairs = n.whens.map(([c, v]) => {
      const cond = n.subject ? { t: 'bin', op: '=', a: n.subject, b: c } : c;
      const cr = this.emit(cond, sc); const vr = this.emit(v, sc);
      agg = agg || cr.agg || vr.agg;
      return [cr.d, vr];
    });
    const el = n.else ? this.emit(n.else, sc) : { d: 'BLANK()', ty: null, lit: true };
    agg = agg || el.agg;
    const ty = [...pairs.map((p) => p[1].ty), el.ty].find(Boolean) || null;
    const d = pairs.length === 1
      ? `IF(${pairs[0][0]}, ${pairs[0][1].d}${n.else ? `, ${el.d}` : ''})`
      : `SWITCH(TRUE(), ${pairs.map(([c, v]) => `${c}, ${v.d}`).join(', ')}${n.else ? `, ${el.d}` : ''})`;
    return { d, ty, agg };
  }

  cast(n, sc) {
    const a = this.emit(n.a, sc);
    const t = n.type;
    if (/^(VARCHAR|CHAR|TEXT|STRING|NVARCHAR|NCHAR|CHARACTER)$/.test(t)) return { ...a, d: a.ty === 'str' ? a.d : `CONVERT(${a.d}, STRING)`, ty: 'str' };
    if (/^(INT|INTEGER|BIGINT|SMALLINT|TINYINT|INT64|BYTEINT)$/.test(t)) {
      if (a.ty === 'str') return { ...a, d: `INT(VALUE(${a.d}))`, ty: 'int' };
      return { ...a, d: this.dialect === 'sqlserver' ? `TRUNC(${a.d})` : `ROUND(${a.d}, 0)`, ty: 'int' };
    }
    if (/^(FLOAT|DOUBLE|REAL|NUMBER|NUMERIC|DECIMAL|FLOAT64|FLOAT8|BIGNUMERIC)$/.test(t)) return { ...a, d: a.ty === 'str' ? `VALUE(${a.d})` : a.d, ty: 'num' };
    if (t === 'DATE') return { ...a, d: a.ty === 'str' ? `DATEVALUE(${a.d})` : `DATE(YEAR(${a.d}), MONTH(${a.d}), DAY(${a.d}))`, ty: 'date' };
    if (/^(TIMESTAMP|DATETIME|TIMESTAMP_NTZ|TIMESTAMP_LTZ|TIMESTAMP_TZ|TIMESTAMPTZ)$/.test(t)) return { ...a, d: a.ty === 'str' ? `CONVERT(${a.d}, DATETIME)` : a.d, ty: 'date' };
    if (/^(BOOLEAN|BOOL)$/.test(t)) return { ...a, d: `CONVERT(${a.d}, BOOLEAN)`, ty: 'bool' };
    throw new TranslationGap(`CAST to ${t}`);
  }

  dateUnit(x) {
    const u = String(x.t === 'str' ? x.v : x.name || '').toUpperCase().replace(/S$/, '');
    if (!u) throw new TranslationGap('date part must be a literal');
    return { YY: 'YEAR', YYYY: 'YEAR', MM: 'MONTH', DD: 'DAY', D: 'DAY', QQ: 'QUARTER', Q: 'QUARTER', WK: 'WEEK', HH: 'HOUR', MI: 'MINUTE', SS: 'SECOND', DAYOFWEEK: 'DOW', DOW: 'DOW', DAYOFYEAR: 'DOY', DOY: 'DOY' }[u] || u;
  }

  trunc(unit, d) {
    switch (unit) {
      case 'YEAR': return `DATE(YEAR(${d}), 1, 1)`;
      case 'QUARTER': return `DATE(YEAR(${d}), (QUARTER(${d}) - 1) * 3 + 1, 1)`;
      case 'MONTH': return `DATE(YEAR(${d}), MONTH(${d}), 1)`;
      case 'WEEK': this.warn('week truncation uses Monday as the first day (Snowflake / Postgres default); check WEEK_START'); return `DATE(YEAR(${d}), MONTH(${d}), DAY(${d})) - WEEKDAY(${d}, 3)`;
      case 'DAY': return `DATE(YEAR(${d}), MONTH(${d}), DAY(${d}))`;
      case 'HOUR': return `DATE(YEAR(${d}), MONTH(${d}), DAY(${d})) + TIME(HOUR(${d}), 0, 0)`;
      case 'MINUTE': return `DATE(YEAR(${d}), MONTH(${d}), DAY(${d})) + TIME(HOUR(${d}), MINUTE(${d}), 0)`;
      default: throw new TranslationGap(`date truncation to ${unit}`);
    }
  }

  part(unit, d) {
    switch (unit) {
      case 'YEAR': case 'MONTH': case 'DAY': case 'QUARTER': case 'HOUR': case 'MINUTE': case 'SECOND': return `${unit}(${d})`;
      case 'WEEK': this.warn('WEEK number: DAX WEEKNUM(d, 21) is ISO; source warehouses differ'); return `WEEKNUM(${d}, 21)`;
      case 'DOW':
        if (['snowflake', 'postgres', 'redshift', 'databricks'].includes(this.dialect)) return `WEEKDAY(${d}, 1) - 1`; // 0 = Sunday
        return `WEEKDAY(${d}, 1)`; // SQL Server / BigQuery / MySQL: 1 = Sunday
      case 'DOY': return `DATEDIFF(DATE(YEAR(${d}), 1, 1), ${d}, DAY) + 1`;
      default: throw new TranslationGap(`date part ${unit}`);
    }
  }

  dateAdd(unit, n, d) {
    switch (unit) {
      case 'DAY': return `${paren(d)} + ${paren(n)}`;
      case 'WEEK': return `${paren(d)} + 7 * ${paren(n)}`;
      case 'MONTH': return `EDATE(${d}, ${n})`;
      case 'QUARTER': return `EDATE(${d}, 3 * ${paren(n)})`;
      case 'YEAR': return `EDATE(${d}, 12 * ${paren(n)})`;
      case 'HOUR': return `${paren(d)} + ${paren(n)} / 24`;
      case 'MINUTE': return `${paren(d)} + ${paren(n)} / 1440`;
      case 'SECOND': return `${paren(d)} + ${paren(n)} / 86400`;
      default: throw new TranslationGap(`DATEADD ${unit}`);
    }
  }

  aggregate(n, fn, sc) {
    if (sc.agg) throw new TranslationGap(`nested aggregate ${fn}`);
    if (this.ctx.mode === 'row') throw new TranslationGap(`aggregate ${fn} in a row-level (calculated column) expression`);
    if (fn === 'COUNT' && (n.star || (n.args[0]?.t === 'num'))) {
      const home = this.ctx.home;
      if (!home) throw new TranslationGap('COUNT(*) without a base table');
      return { d: `COUNTROWS(${daxTable(home)})`, ty: 'int', agg: true };
    }
    const arg = n.args[0];
    if (!arg) throw new TranslationGap(`${fn}() without an argument`);
    // home table: the (many-most) table of the columns the argument reads
    const tables = new Set();
    const collect = (x) => {
      if (!x || typeof x !== 'object') return;
      if (x.t === 'ref' || x.t === 'id' || x.t === 'col') { const b = this.ctx.resolve(x, { agg: true, probe: true }); if (b?.kind === 'column') tables.add(b.table); if (b?.kind === 'ast') collect(b.ast); return; }
      for (const v of Object.values(x)) if (Array.isArray(v)) v.forEach((y) => (Array.isArray(y) ? y.forEach(collect) : collect(y))); else if (v && typeof v === 'object') collect(v);
    };
    collect(arg);
    const home = tables.size ? (this.ctx.pickHome ? this.ctx.pickHome([...tables]) : [...tables][0]) : this.ctx.home;
    const inner = this.emit(arg, { agg: true, home });
    const plainCol = inner.kind === 'column' && !inner.d.startsWith('RELATED');
    const X = (f, fx) => (plainCol ? `${f}(${inner.d})` : `${fx}(${daxTable(home)}, ${inner.d})`);
    const distinct = n.distinct || fn === 'COUNT_DISTINCT' || fn === 'COUNTD' || fn === 'APPROX_COUNT_DISTINCT';
    if (fn === 'APPROX_COUNT_DISTINCT') this.warn('APPROX_COUNT_DISTINCT became an exact DISTINCTCOUNTNOBLANK');
    if (distinct) {
      if (!['COUNT', 'COUNT_DISTINCT', 'COUNTD', 'APPROX_COUNT_DISTINCT'].includes(fn)) {
        if (fn === 'SUM' || fn === 'AVG' || fn === 'AVERAGE') throw new TranslationGap(`${fn}(DISTINCT ...)`);
      } else return { d: plainCol ? `DISTINCTCOUNTNOBLANK(${inner.d})` : `COUNTROWS(FILTER(DISTINCT(SELECTCOLUMNS(${daxTable(home)}, "v", ${inner.d})), NOT ISBLANK([v])))`, ty: 'int', agg: true };
    }
    switch (fn) {
      case 'SUM': return { d: X('SUM', 'SUMX'), ty: inner.ty === 'int' ? 'int' : 'num', agg: true };
      case 'AVG': case 'AVERAGE': return { d: X('AVERAGE', 'AVERAGEX'), ty: 'num', agg: true };
      case 'MIN': return { d: X('MIN', 'MINX'), ty: inner.ty, agg: true };
      case 'MAX': return { d: X('MAX', 'MAXX'), ty: inner.ty, agg: true };
      case 'COUNT': return { d: plainCol ? `COUNTA(${inner.d})` : `COUNTX(${daxTable(home)}, ${inner.d})`, ty: 'int', agg: true };
      case 'MEDIAN': return { d: X('MEDIAN', 'MEDIANX'), ty: 'num', agg: true };
      case 'STDDEV': case 'STDDEV_SAMP': case 'STDEV': return { d: X('STDEV.S', 'STDEVX.S'), ty: 'num', agg: true };
      case 'STDDEV_POP': return { d: X('STDEV.P', 'STDEVX.P'), ty: 'num', agg: true };
      case 'VARIANCE': case 'VAR_SAMP': return { d: X('VAR.S', 'VARX.S'), ty: 'num', agg: true };
      case 'VAR_POP': return { d: X('VAR.P', 'VARX.P'), ty: 'num', agg: true };
      default: throw new TranslationGap(`aggregate ${fn}`);
    }
  }

  call(n, sc) {
    const fn = n.fn;
    const custom = this.ctx.fns?.[fn];
    if (custom) {
      const r = custom(n, sc, this);
      if (r) return r;
    }
    if (AGG.has(fn) && !['COUNTIF', 'SUMIF', 'ANY_VALUE'].includes(fn)) return this.aggregate(n, fn, sc);
    const A = () => n.args.map((x) => this.emit(x, sc));
    const agg = (rs) => rs.some((r) => r.agg);
    const need = (k) => { if (n.args.length < k) throw new TranslationGap(`${fn} needs ${k} argument(s)`); };
    let rs;
    switch (fn) {
      case 'COALESCE': case 'IFNULL': case 'NVL': case 'ISNULL': {
        rs = A(); need(2);
        return { d: `COALESCE(${rs.map((r) => r.d).join(', ')})`, ty: rs.map((r) => r.ty).find(Boolean), agg: agg(rs), nn: rs.some((r) => r.nn) };
      }
      case 'ZEROIFNULL': rs = A(); return { d: `COALESCE(${rs[0].d}, 0)`, ty: 'num', agg: agg(rs), nn: true };
      case 'NULLIFZERO': rs = A(); return { d: `IF(${rs[0].d} = 0, BLANK(), ${rs[0].d})`, ty: 'num', agg: agg(rs) };
      case 'NULLIF': rs = A(); need(2); return { d: `IF(${this.cmpOp('=', rs[0], rs[1])}, BLANK(), ${rs[0].d})`, ty: rs[0].ty, agg: agg(rs) };
      case 'DIV0': rs = A(); need(2); return { d: `DIVIDE(${rs[0].d}, ${rs[1].d}, 0)`, ty: 'num', agg: agg(rs) };
      case 'DIV0NULL': rs = A(); need(2); return { d: `IF(ISBLANK(${rs[1].d}) || ${rs[1].d} = 0, 0, DIVIDE(${rs[0].d}, ${rs[1].d}))`, ty: 'num', agg: agg(rs) };
      case 'IFF': case 'IF': case 'IIF': {
        rs = A(); need(2);
        return { d: `IF(${rs[0].d}, ${rs[1].d}${rs[2] ? `, ${rs[2].d}` : ''})`, ty: rs[1].ty || rs[2]?.ty, agg: agg(rs) };
      }
      case 'ABS': case 'SQRT': case 'EXP': case 'LN': case 'SIGN': case 'LOG10': rs = A(); return { d: `${fn}(${rs[0].d})`, ty: 'num', agg: agg(rs) };
      case 'POWER': case 'POW': rs = A(); return { d: `POWER(${rs[0].d}, ${rs[1].d})`, ty: 'num', agg: agg(rs) };
      case 'LOG': rs = A();
        if (rs.length === 1) return { d: this.dialect === 'postgres' || this.dialect === 'redshift' ? `LOG10(${rs[0].d})` : `LN(${rs[0].d})`, ty: 'num', agg: agg(rs) };
        return { d: ['sqlserver', 'bigquery'].includes(this.dialect) ? `LOG(${rs[0].d}, ${rs[1].d})` : `LOG(${rs[1].d}, ${rs[0].d})`, ty: 'num', agg: agg(rs) };
      case 'ROUND': rs = A(); return { d: `ROUND(${rs[0].d}, ${rs[1]?.d ?? 0})`, ty: rs[1] ? 'num' : 'int', agg: agg(rs) };
      case 'TRUNC': case 'TRUNCATE':
        if (n.args[1]?.t === 'str') { rs = A(); return { d: this.trunc(this.dateUnit(n.args[1]), rs[0].d), ty: 'date', agg: agg(rs) }; }
        rs = A(); return { d: `TRUNC(${rs[0].d}${rs[1] ? `, ${rs[1].d}` : ''})`, ty: 'num', agg: agg(rs) };
      case 'FLOOR': rs = A(); return { d: `ROUNDDOWN(${rs[0].d}, 0) - IF(${rs[0].d} < 0 && ${rs[0].d} <> TRUNC(${rs[0].d}), 1, 0)`, ty: 'int', agg: agg(rs) };
      case 'CEIL': case 'CEILING': rs = A(); return { d: `ROUNDUP(${rs[0].d}, 0) - IF(${rs[0].d} < 0 && ${rs[0].d} <> TRUNC(${rs[0].d}), 1, 0)`, ty: 'int', agg: agg(rs) };
      case 'MOD': rs = A(); this.warn('MOD: DAX takes the sign of the divisor, SQL the sign of the dividend (differs for negative values)'); return { d: `MOD(${rs[0].d}, ${rs[1].d})`, ty: 'num', agg: agg(rs) };
      case 'GREATEST': case 'LEAST': {
        rs = A();
        if (this.dialect === 'postgres' || this.dialect === 'redshift') this.warn(`${fn}: Postgres ignores NULL arguments, DAX MAX/MIN treat BLANK as 0`);
        const f = fn === 'GREATEST' ? 'MAX' : 'MIN';
        const d = rs.map((r) => r.d).reduce((acc, x) => `${f}(${acc}, ${x})`);
        const guards = rs.filter((r) => !r.lit && !r.nn).map((r) => `ISBLANK(${r.d})`);
        return { d: guards.length && !['postgres', 'redshift'].includes(this.dialect) ? `IF(${guards.join(' || ')}, BLANK(), ${d})` : d, ty: rs[0].ty, agg: agg(rs) };
      }
      case 'UPPER': case 'LOWER': rs = A(); return { d: `${fn}(${rs[0].d})`, ty: 'str', agg: agg(rs) };
      case 'TRIM': case 'BTRIM': rs = A(); if (rs[1]) throw new TranslationGap('TRIM with characters'); this.warn('TRIM: DAX TRIM also collapses repeated inner spaces'); return { d: `TRIM(${rs[0].d})`, ty: 'str', agg: agg(rs) };
      case 'LENGTH': case 'LEN': case 'CHAR_LENGTH': rs = A(); return { d: `IF(ISBLANK(${rs[0].d}), BLANK(), LEN(${rs[0].d}))`, ty: 'int', agg: agg(rs) };
      case 'LEFT': case 'RIGHT': rs = A(); return { d: `${fn}(${rs[0].d}, ${rs[1].d})`, ty: 'str', agg: agg(rs) };
      case 'SUBSTR': case 'SUBSTRING': case 'MID': rs = A(); return { d: `MID(${rs[0].d}, ${rs[1].d}, ${rs[2] ? rs[2].d : `LEN(${rs[0].d})`})`, ty: 'str', agg: agg(rs) };
      case 'REPLACE': rs = A(); if (rs.length !== 3) throw new TranslationGap('REPLACE needs 3 arguments'); return { d: `SUBSTITUTE(${rs[0].d}, ${rs[1].d}, ${rs[2].d})`, ty: 'str', agg: agg(rs) };
      case 'CONCAT': rs = A(); return this.concatAll(rs, !['postgres', 'redshift', 'sqlserver'].includes(this.dialect));
      case 'CONTAINS': rs = A(); return { d: `CONTAINSSTRINGEXACT(${rs[0].d}, ${rs[1].d})`, ty: 'bool', agg: agg(rs) };
      case 'STARTSWITH': rs = A(); return { d: `EXACT(LEFT(${rs[0].d}, LEN(${rs[1].d})), ${rs[1].d})`, ty: 'bool', agg: agg(rs) };
      case 'ENDSWITH': rs = A(); return { d: `EXACT(RIGHT(${rs[0].d}, LEN(${rs[1].d})), ${rs[1].d})`, ty: 'bool', agg: agg(rs) };
      case 'POSITION': case 'STRPOS': case 'CHARINDEX': case 'INSTR': {
        rs = A();
        const [needle, hay] = fn === 'STRPOS' || fn === 'INSTR' ? [rs[1], rs[0]] : [rs[0], rs[1]];
        return { d: `FIND(${needle.d}, ${hay.d}, 1, 0)`, ty: 'int', agg: agg(rs) };
      }
      case 'SPLIT_PART': {
        rs = A(); this.warn('SPLIT_PART became PATHITEM(SUBSTITUTE(...)); exact unless the text contains "|"');
        return { d: `PATHITEM(SUBSTITUTE(${rs[0].d}, ${rs[1].d}, "|"), ${rs[2].d})`, ty: 'str', agg: agg(rs) };
      }
      case 'CURRENT_DATE': case 'TODAY': case 'GETDATE_DATE': return { d: 'TODAY()', ty: 'date' };
      case 'CURRENT_TIMESTAMP': case 'NOW': case 'GETDATE': case 'SYSDATE': case 'SYSTIMESTAMP':
        this.warn('NOW(): Power BI uses the refresh machine / service clock (UTC in the service), not the warehouse session time zone');
        return { d: 'NOW()', ty: 'date' };
      case 'YEAR': case 'MONTH': case 'DAY': case 'QUARTER': case 'HOUR': case 'MINUTE': case 'SECOND': rs = A(); return { d: this.part(fn, rs[0].d), ty: 'int', agg: agg(rs) };
      case 'DAYOFWEEK': case 'DOW': rs = A(); return { d: this.part('DOW', rs[0].d), ty: 'int', agg: agg(rs) };
      case 'WEEK': case 'WEEKOFYEAR': rs = A(); return { d: this.part('WEEK', rs[0].d), ty: 'int', agg: agg(rs) };
      case 'EXTRACT': case 'DATE_PART': case 'DATEPART': { const u = this.dateUnit(n.args[0]); const d = this.emit(n.args[1], sc); return { d: this.part(u, d.d), ty: 'int', agg: d.agg }; }
      case 'DATE_TRUNC': case 'DATETRUNC': {
        const [u, x] = this.dialect === 'bigquery' ? [n.args[1], n.args[0]] : [n.args[0], n.args[1]];
        const d = this.emit(x, sc); return { d: this.trunc(this.dateUnit(u), d.d), ty: 'date', agg: d.agg };
      }
      case 'DATEDIFF': case 'DATE_DIFF': case 'TIMESTAMPDIFF': {
        let u; let a; let b;
        if (this.dialect === 'bigquery') [a, b, u] = n.args.map((x, k) => (k === 2 ? x : x)); else [u, a, b] = n.args;
        if (this.dialect === 'bigquery') { const t = a; a = b; b = t; }
        const unit = this.dateUnit(u); const ra = this.emit(a, sc); const rb = this.emit(b, sc);
        if (!['YEAR', 'QUARTER', 'MONTH', 'WEEK', 'DAY', 'HOUR', 'MINUTE', 'SECOND'].includes(unit)) throw new TranslationGap(`DATEDIFF ${unit}`);
        if (unit === 'WEEK') this.warn('DATEDIFF(week): DAX counts Sunday-start week boundaries');
        return { d: `DATEDIFF(${ra.d}, ${rb.d}, ${unit})`, ty: 'int', agg: ra.agg || rb.agg };
      }
      case 'DATEADD': case 'DATE_ADD': case 'TIMESTAMPADD': case 'ADD_MONTHS': {
        if (fn === 'ADD_MONTHS') { rs = A(); return { d: `EDATE(${rs[0].d}, ${rs[1].d})`, ty: 'date', agg: agg(rs) }; }
        const [u, k, d] = n.args; const rk = this.emit(k, sc); const rd = this.emit(d, sc);
        return { d: this.dateAdd(this.dateUnit(u), rk.d, rd.d), ty: 'date', agg: rk.agg || rd.agg };
      }
      case 'TO_DATE': case 'DATE': rs = A();
        if (rs.length === 3) return { d: `DATE(${rs[0].d}, ${rs[1].d}, ${rs[2].d})`, ty: 'date', agg: agg(rs) };
        if (rs.length > 1) throw new TranslationGap(`${fn} with a format string`);
        return { d: rs[0].ty === 'str' ? `DATEVALUE(${rs[0].d})` : `DATE(YEAR(${rs[0].d}), MONTH(${rs[0].d}), DAY(${rs[0].d}))`, ty: 'date', agg: agg(rs) };
      case 'TO_CHAR': case 'TO_VARCHAR': rs = A(); if (rs.length > 1) throw new TranslationGap(`${fn} with a format string (use a format string on the column)`); return { d: `CONVERT(${rs[0].d}, STRING)`, ty: 'str', agg: agg(rs) };
      case 'TO_NUMBER': case 'TO_DECIMAL': case 'TO_DOUBLE': rs = A(); return { d: `VALUE(${rs[0].d})`, ty: 'num', agg: agg(rs) };
      case 'COUNTIF': case 'SUMIF': throw new TranslationGap(`${fn}: write it as SUM(CASE WHEN ... THEN ... END)`);
      default: throw new TranslationGap(`function ${fn}()`);
    }
  }
}

// collect the refs an expression reads (for dependency ordering)
export function refsOf(ast, out = []) {
  if (!ast || typeof ast !== 'object') return out;
  if (ast.t === 'ref' || ast.t === 'id' || ast.t === 'col') out.push(ast);
  for (const v of Object.values(ast)) {
    if (Array.isArray(v)) for (const y of v) { if (Array.isArray(y)) y.forEach((z) => refsOf(z, out)); else refsOf(y, out); }
    else if (v && typeof v === 'object' && v !== ast) refsOf(v, out);
  }
  return out;
}
