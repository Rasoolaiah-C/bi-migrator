// Cognos expression text -> a Cognos syntax tree (no target in between).
//
//   const ast = parseCognos("total([Revenue] for [Country]) / total([Revenue] for report)");
//
// Covers the expression language of report specifications, data modules and Framework Manager:
//   references   [A].[B].[C] (model path), [Name] (a data item of the same query), Sales.Revenue / Revenue
//                (data-module identifiers), ?param? (a prompt), #...# (a runtime macro: kept, never expanded)
//   operators    + - * / ^ ||, = <> != < <= > >=, and or not, in (...), between .. and .., like, contains,
//                starts with, ends with, is [not] null / missing
//   forms        if (c) then (a) else (b), case [x] when .. then .. [else ..] end, cast(x, type) / cast(x as type),
//                extract(unit, x), date 'yyyy-mm-dd', summaries total(x for a, b | for report | auto | prefilter),
//                count(distinct x), rank(x asc|desc for ..), running-total(x), moving-average(x, n)
//
// Nodes: num str null bool date param macro path{parts, bare} item{name} ident{name} bin{op,l,r} not neg paren
//        case{subject, whens, else} if{c, a, b} in{e, list|param, not} between{e, lo, hi, not} like{e, pat, not}
//        test{fn: contains|startswith|endswith, e, s, not} isnull{e, not} cast{e, type} extract{unit, e}
//        call{name, args, distinct, dir, scope: {kind: list|all|any|report|auto, items}, prefilter, at}

export class ParseError extends Error {}

const HYPHENATED = new Set(['running-total', 'running-average', 'running-count', 'running-minimum', 'running-maximum', 'running-difference',
  'moving-total', 'moving-average', 'standard-deviation', 'standard-deviation-pop', 'variance-pop', 'count-distinct', 'percent-rank']);

export function tokenize(src) {
  const s = String(src ?? '');
  const out = [];
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (/\s/.test(c)) { i++; continue; }
    if (s.startsWith('/*', i)) { const e = s.indexOf('*/', i + 2); i = e < 0 ? s.length : e + 2; continue; }
    if (s.startsWith('//', i)) { const e = s.indexOf('\n', i); i = e < 0 ? s.length : e + 1; continue; }
    if (c === '#') {
      const e = s.indexOf('#', i + 1);
      if (e < 0) throw new ParseError('unclosed macro (#)');
      out.push({ t: 'macro', v: s.slice(i, e + 1) }); i = e + 1; continue;
    }
    if (c === '?') {
      const e = s.indexOf('?', i + 1);
      if (e < 0) throw new ParseError('unclosed parameter (?)');
      out.push({ t: 'param', v: s.slice(i + 1, e).trim() }); i = e + 1; continue;
    }
    if (c === '[') {
      let j = i + 1; let v = '';
      while (j < s.length) { if (s[j] === ']') { if (s[j + 1] === ']') { v += ']'; j += 2; continue; } break; } v += s[j++]; }
      if (j >= s.length) throw new ParseError('unclosed [');
      out.push({ t: 'br', v }); i = j + 1; continue;
    }
    if (c === "'") {
      let j = i + 1; let v = '';
      while (j < s.length) { if (s[j] === "'") { if (s[j + 1] === "'") { v += "'"; j += 2; continue; } break; } v += s[j++]; }
      if (j >= s.length) throw new ParseError('unclosed string');
      out.push({ t: 'str', v }); i = j + 1; continue;
    }
    if (c === '"') { // a quoted identifier
      const e = s.indexOf('"', i + 1);
      if (e < 0) throw new ParseError('unclosed "');
      out.push({ t: 'id', v: s.slice(i + 1, e), quoted: true }); i = e + 1; continue;
    }
    const num = /^(\d+\.?\d*(?:[eE][+-]?\d+)?|\.\d+(?:[eE][+-]?\d+)?)/.exec(s.slice(i));
    if (num) { out.push({ t: 'num', v: num[1] }); i += num[1].length; continue; }
    const hy = /^[A-Za-z_][A-Za-z0-9_]*(?:-[A-Za-z]+)+(?=\s*\()/.exec(s.slice(i));
    if (hy && HYPHENATED.has(hy[0].toLowerCase())) { out.push({ t: 'id', v: hy[0] }); i += hy[0].length; continue; }
    const id = /^[A-Za-z_$][A-Za-z0-9_$]*/.exec(s.slice(i));
    if (id) { out.push({ t: 'id', v: id[0] }); i += id[0].length; continue; }
    const op = ['<>', '!=', '<=', '>=', '||'].find((o) => s.startsWith(o, i)) || (/[=<>+\-*/^(),.%:;{}]/.test(c) ? c : null);
    if (!op) throw new ParseError(`unexpected character ${c}`);
    out.push({ t: 'op', v: op }); i += op.length;
  }
  out.push({ t: 'eof' });
  return out;
}

export function parseCognos(src) {
  const p = new Parser(tokenize(src));
  const e = p.expr();
  if (p.peek().t !== 'eof') throw new ParseError(`unexpected ${p.peek().v ?? p.peek().t} after the expression`);
  return e;
}

class Parser {
  constructor(toks) { this.toks = toks; this.i = 0; }
  peek(k = 0) { return this.toks[this.i + k]; }
  next() { return this.toks[this.i++]; }
  isOp(v, k = 0) { const t = this.peek(k); return t.t === 'op' && t.v === v; }
  isKw(v, k = 0) { const t = this.peek(k); return t.t === 'id' && !t.quoted && t.v.toLowerCase() === v; }
  eatOp(v) { if (this.isOp(v)) { this.i++; return true; } return false; }
  eatKw(v) { if (this.isKw(v)) { this.i++; return true; } return false; }
  wantOp(v) { if (!this.eatOp(v)) throw new ParseError(`expected ${v} but found ${this.peek().v ?? this.peek().t}`); }
  wantKw(v) { if (!this.eatKw(v)) throw new ParseError(`expected ${v} but found ${this.peek().v ?? this.peek().t}`); }

  expr() { return this.or(); }
  or() { let l = this.and(); while (this.eatKw('or')) l = { t: 'bin', op: 'OR', l, r: this.and() }; return l; }
  and() { let l = this.not(); while (this.eatKw('and')) l = { t: 'bin', op: 'AND', l, r: this.not() }; return l; }
  not() { if (this.eatKw('not')) return { t: 'not', e: this.not() }; return this.cmp(); }
  cmp() {
    const l = this.concat();
    const t = this.peek();
    if (t.t === 'op' && ['=', '<>', '!=', '<', '<=', '>', '>='].includes(t.v)) { this.i++; return { t: 'bin', op: t.v === '!=' ? '<>' : t.v, l, r: this.concat() }; }
    let neg = false;
    if (this.isKw('not') && ['in', 'between', 'like', 'contains', 'starts', 'ends'].some((k) => this.isKw(k, 1))) { this.i++; neg = true; }
    if (this.eatKw('in')) {
      if (this.peek().t === 'param') return { t: 'in', e: l, param: this.next().v, not: neg };
      if (this.peek().t === 'macro') return { t: 'in', e: l, macro: this.next().v, not: neg };
      this.wantOp('(');
      const list = [];
      if (!this.isOp(')')) { do list.push(this.concat()); while (this.eatOp(',')); }
      this.wantOp(')');
      return { t: 'in', e: l, list, not: neg };
    }
    if (this.eatKw('between')) { const lo = this.concat(); this.wantKw('and'); return { t: 'between', e: l, lo, hi: this.concat(), not: neg }; }
    if (this.eatKw('like')) { const pat = this.concat(); if (this.eatKw('escape')) this.concat(); return { t: 'like', e: l, pat, not: neg }; }
    if (this.eatKw('contains')) return { t: 'test', fn: 'contains', e: l, s: this.concat(), not: neg };
    if (this.isKw('starts') && this.isKw('with', 1)) { this.i += 2; return { t: 'test', fn: 'startswith', e: l, s: this.concat(), not: neg }; }
    if (this.isKw('ends') && this.isKw('with', 1)) { this.i += 2; return { t: 'test', fn: 'endswith', e: l, s: this.concat(), not: neg }; }
    if (this.eatKw('is')) {
      const n = this.eatKw('not');
      if (!this.eatKw('null') && !this.eatKw('missing')) throw new ParseError('expected null or missing after is');
      return { t: 'isnull', e: l, not: n };
    }
    return l;
  }
  concat() { let l = this.add(); while (this.eatOp('||')) l = { t: 'bin', op: '||', l, r: this.add() }; return l; }
  add() {
    let l = this.mul();
    for (;;) { if (this.eatOp('+')) l = { t: 'bin', op: '+', l, r: this.mul() }; else if (this.eatOp('-')) l = { t: 'bin', op: '-', l, r: this.mul() }; else return l; }
  }
  mul() {
    let l = this.pow();
    for (;;) {
      if (this.eatOp('*')) l = { t: 'bin', op: '*', l, r: this.pow() };
      else if (this.eatOp('/')) l = { t: 'bin', op: '/', l, r: this.pow() };
      else if (this.eatOp('%')) l = { t: 'bin', op: '%', l, r: this.pow() };
      else return l;
    }
  }
  pow() { const l = this.unary(); if (this.eatOp('^')) return { t: 'bin', op: '^', l, r: this.pow() }; return l; }
  unary() {
    if (this.eatOp('-')) return { t: 'neg', e: this.unary() };
    if (this.eatOp('+')) return this.unary();
    return this.primary();
  }
  primary() {
    const t = this.peek();
    if (t.t === 'num') { this.i++; return { t: 'num', v: Number(t.v) }; }
    if (t.t === 'str') { this.i++; return { t: 'str', v: t.v }; }
    if (t.t === 'param') { this.i++; return { t: 'param', name: t.v }; }
    if (t.t === 'macro') { this.i++; return { t: 'macro', text: t.v }; }
    if (t.t === 'br') {
      const parts = [this.next().v];
      while (this.isOp('.') && this.peek(1).t === 'br') { this.i++; parts.push(this.next().v); }
      return parts.length === 1 ? { t: 'item', name: parts[0] } : { t: 'path', parts };
    }
    if (this.eatOp('(')) { const e = this.expr(); this.wantOp(')'); return { t: 'paren', e }; }
    if (t.t === 'op' && t.v === '{') { // {sql} pass-through
      throw new ParseError('database-specific {...} syntax');
    }
    if (t.t !== 'id') throw new ParseError(`unexpected ${t.v ?? t.t}`);
    const low = t.quoted ? null : t.v.toLowerCase();
    if (low === 'null') { this.i++; return { t: 'null' }; }
    if (low === 'true' || low === 'false') { this.i++; return { t: 'bool', v: low === 'true' }; }
    if ((low === 'date' || low === 'timestamp' || low === 'datetime') && this.peek(1).t === 'str') { this.i += 2; return { t: 'date', kind: low === 'date' ? 'date' : 'timestamp', v: this.toks[this.i - 1].v }; }
    if (low === 'case') return this.caseExpr();
    if (low === 'if') {
      this.i++;
      const c = this.ifPart(); this.wantKw('then'); const a = this.ifPart();
      const b = this.eatKw('else') ? this.ifPart() : null;
      return { t: 'if', c, a, b };
    }
    if (low === 'cast' && this.isOp('(', 1)) {
      this.i += 2;
      const e = this.expr();
      if (!this.eatOp(',')) this.wantKw('as');
      const type = this.typeName();
      this.wantOp(')');
      return { t: 'cast', e, type };
    }
    if (low === 'extract' && this.isOp('(', 1)) {
      this.i += 2;
      const unit = this.next().v.toLowerCase();
      if (!this.eatOp(',')) this.wantKw('from');
      const e = this.expr(); this.wantOp(')');
      return { t: 'extract', unit, e };
    }
    this.i++;
    if (this.isOp('(')) return this.call(t.v);
    // dotted data-module identifier: Sales.Revenue
    const parts = [t.v];
    while (this.isOp('.') && this.peek(1).t === 'id') { this.i++; parts.push(this.next().v); }
    if (parts.length > 1) return { t: 'path', parts, bare: true };
    return { t: 'ident', name: t.v };
  }
  // the condition / branches of if-then-else are normally parenthesised; a bare expression works too
  ifPart() { return this.expr(); }
  caseExpr() {
    this.i++;
    const subject = this.isKw('when') ? null : this.expr();
    const whens = [];
    while (this.eatKw('when')) { const c = this.expr(); this.wantKw('then'); whens.push([c, this.expr()]); }
    const otherwise = this.eatKw('else') ? this.expr() : null;
    this.wantKw('end');
    if (!whens.length) throw new ParseError('case without when');
    return { t: 'case', subject, whens, else: otherwise };
  }
  typeName() {
    const parts = [];
    while (this.peek().t === 'id') parts.push(this.next().v);
    if (!parts.length) throw new ParseError('expected a type name');
    let size = null;
    if (this.eatOp('(')) { size = []; while (!this.isOp(')') && this.peek().t !== 'eof') size.push(this.next().v); this.wantOp(')'); }
    return { name: parts.join(' ').toLowerCase(), size };
  }
  call(name) {
    this.wantOp('(');
    const node = { t: 'call', name: name.toLowerCase(), args: [] };
    if (this.eatOp(')')) return node;
    if (this.eatKw('distinct')) node.distinct = true;
    else this.eatKw('all');
    if (this.isOp('*') && this.isOp(')', 1)) { this.i++; node.args.push({ t: 'star' }); }
    else node.args.push(this.expr());
    for (;;) {
      if (this.eatKw('asc')) { node.dir = 'asc'; continue; }
      if (this.eatKw('desc')) { node.dir = 'desc'; continue; }
      if (this.eatKw('auto')) { node.scope = { kind: 'auto', items: [] }; continue; }
      if (this.eatKw('prefilter')) { node.prefilter = true; continue; }
      if (this.eatKw('at')) { node.at = [this.concat()]; while (this.eatOp(',')) node.at.push(this.concat()); continue; }
      if (this.eatKw('for')) {
        if (this.eatKw('report')) { node.scope = { kind: 'report', items: [] }; continue; }
        const kind = this.eatKw('all') ? 'all' : this.eatKw('any') ? 'any' : 'list';
        const items = [this.concat()];
        while (this.eatOp(',')) items.push(this.concat());
        node.scope = { kind, items };
        continue;
      }
      if (this.eatOp(',')) { node.args.push(this.expr()); continue; }
      break;
    }
    this.wantOp(')');
    return node;
  }
}

// every node below `n`
export function walkC(n, fn) {
  if (!n || typeof n !== 'object') return;
  if (Array.isArray(n)) { n.forEach((x) => walkC(x, fn)); return; }
  if (n.t) fn(n);
  for (const v of Object.values(n)) if (v && typeof v === 'object') walkC(v, fn);
}
