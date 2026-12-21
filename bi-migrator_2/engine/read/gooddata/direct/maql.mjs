// MAQL (GoodData's metric language) -> a MAQL syntax tree. No lowering here: lower.mjs turns the tree into neutral.
//
//   SELECT expr [BY by-list] [FOR PREVIOUS(attr[, n])] [WHERE cond] [HAVING cond] [WITH|WITHOUT PF]
//
// Nodes: num str null ref{kind,id} bin{op,l,r} not neg call{fn,args,order?,within?} in{e,list,not} between{e,lo,hi,not}
// like{e,pat,not,ci} isnull{e,not} case{whens,else} rel{offset} (THIS / PREVIOUS / NEXT, ± n) select{expr,by,for,where,having,pf}.
// A parse failure is a Residue (the metric goes to the fallback lane with the reason).

import { Residue } from '../../../summary/neutral.mjs';

const KW = new Set(['SELECT', 'BY', 'FOR', 'WHERE', 'HAVING', 'WITH', 'WITHOUT', 'AND', 'OR', 'NOT', 'IN', 'BETWEEN', 'LIKE', 'ILIKE', 'IS', 'NULL', 'IF', 'THEN', 'ELSE', 'END', 'CASE', 'WHEN', 'ALL', 'OTHER', 'EXCEPT', 'THIS', 'PREVIOUS', 'NEXT', 'ASC', 'DESC', 'WITHIN', 'DIMENSIONS', 'PF', 'PARENT', 'FILTER']);

export function tokenize(src) {
  const s = String(src ?? '');
  const out = [];
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (/\s/.test(c)) { i++; continue; }
    if (c === '#') { while (i < s.length && s[i] !== '\n') i++; continue; } // comment to end of line
    if (c === '{') {
      const j = s.indexOf('}', i);
      if (j < 0) throw new Residue('an unclosed {reference}');
      const body = s.slice(i + 1, j).trim();
      const k = body.indexOf('/');
      out.push({ t: 'ref', kind: k < 0 ? 'unknown' : body.slice(0, k).toLowerCase(), id: k < 0 ? body : body.slice(k + 1) });
      i = j + 1; continue;
    }
    if (c === '"' || c === "'") {
      let j = i + 1; let v = '';
      for (; j < s.length; j++) {
        if (s[j] === '\\' && j + 1 < s.length) { v += s[++j]; continue; }
        if (s[j] === c) { if (s[j + 1] === c) { v += c; j++; continue; } break; }
        v += s[j];
      }
      if (j >= s.length) throw new Residue('an unclosed string');
      out.push({ t: 'str', v }); i = j + 1; continue;
    }
    const num = /^(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?/.exec(s.slice(i));
    if (num) { out.push({ t: 'num', v: Number(num[0]) }); i += num[0].length; continue; }
    const id = /^[A-Za-z_][A-Za-z0-9_]*/.exec(s.slice(i));
    if (id) { const u = id[0].toUpperCase(); out.push(KW.has(u) ? { t: 'kw', v: u } : { t: 'id', v: id[0] }); i += id[0].length; continue; }
    const op = /^(<>|!=|<=|>=|[-+*/=<>(),])/.exec(s.slice(i));
    if (op) { out.push({ t: 'op', v: op[0] }); i += op[0].length; continue; }
    throw new Residue(`an unexpected character '${c}'`);
  }
  return out;
}

class Parser {
  constructor(toks) { this.toks = toks; this.i = 0; }
  peek(k = 0) { return this.toks[this.i + k]; }
  next() { return this.toks[this.i++]; }
  isKw(v, k = 0) { const t = this.peek(k); return t?.t === 'kw' && t.v === v; }
  isOp(v, k = 0) { const t = this.peek(k); return t?.t === 'op' && t.v === v; }
  eatKw(v) { if (this.isKw(v)) { this.i++; return true; } return false; }
  eatOp(v) { if (this.isOp(v)) { this.i++; return true; } return false; }
  expectKw(v) { if (!this.eatKw(v)) throw new Residue(`expected ${v} ${this.where()}`); }
  expectOp(v) { if (!this.eatOp(v)) throw new Residue(`expected '${v}' ${this.where()}`); }
  where() { const t = this.peek(); return t ? `near '${t.v ?? `{${t.kind}/${t.id}}`}'` : 'at the end'; }

  // SELECT body and its clauses, up to ')' or the end
  select() {
    this.eatKw('SELECT');
    const node = { t: 'select', expr: this.expr(), by: null, for: null, where: null, having: null, pf: null };
    for (;;) {
      if (this.eatKw('BY')) { if (node.by) throw new Residue('two BY clauses'); node.by = this.byList(); continue; }
      if (this.eatKw('FOR')) { if (node.for) throw new Residue('two FOR clauses'); node.for = this.forClause(); continue; }
      if (this.eatKw('WHERE')) { node.where = node.where ? { t: 'bin', op: 'AND', l: node.where, r: this.expr() } : this.expr(); continue; }
      if (this.eatKw('HAVING')) { node.having = this.expr(); continue; }
      if (this.isKw('WITH') || this.isKw('WITHOUT')) {
        const w = this.next().v;
        if (this.eatKw('PF')) { /* short form */ } else { this.expectKw('PARENT'); this.expectKw('FILTER'); }
        node.pf = { mode: w, except: [] };
        if (this.eatKw('EXCEPT')) { do node.pf.except.push(this.primary()); while (this.eatOp(',')); }
        continue;
      }
      break;
    }
    return node;
  }

  // BY a, b | BY ALL a, b | BY ALL IN ALL OTHER DIMENSIONS [EXCEPT FOR a] | BY a, ALL OTHER | BY ALL OTHER [EXCEPT] a
  byList() {
    const by = { items: [], allOther: false, allOtherDims: false, except: [] };
    let all = false;
    do {
      if (this.eatKw('ALL')) {
        if (this.eatKw('IN')) {
          this.expectKw('ALL'); this.expectKw('OTHER'); this.expectKw('DIMENSIONS');
          by.allOtherDims = true;
          if (this.eatKw('EXCEPT')) { if (this.peek()?.t === 'kw' && this.peek().v === 'FOR') this.next(); do by.except.push(this.primary()); while (this.eatOp(',')); }
          continue;
        }
        if (this.eatKw('OTHER')) {
          by.allOther = true;
          if (this.eatKw('EXCEPT')) { do by.except.push(this.primary()); while (this.eatOp(',')); }
          continue;
        }
        all = true;
        by.items.push({ all: true, e: this.primary() });
        continue;
      }
      by.items.push({ all, e: this.primary() });
    } while (this.eatOp(','));
    return by;
  }

  // FOR PREVIOUS(attr[, n]) | FOR NEXT(attr[, n]) | FOR PreviousPeriod(attr[, n]) | FOR NextPeriod(...)
  forClause() {
    const t = this.next();
    const fn = String(t?.v ?? '').toUpperCase();
    this.expectOp('(');
    const args = [this.expr()];
    while (this.eatOp(',')) args.push(this.expr());
    this.expectOp(')');
    return { fn, args };
  }

  expr() { return this.or(); }
  or() { let l = this.and(); while (this.eatKw('OR')) l = { t: 'bin', op: 'OR', l, r: this.and() }; return l; }
  and() { let l = this.not(); while (this.eatKw('AND')) l = { t: 'bin', op: 'AND', l, r: this.not() }; return l; }
  not() { if (this.eatKw('NOT')) return { t: 'not', e: this.not() }; return this.cmp(); }
  cmp() {
    const l = this.add();
    const t = this.peek();
    if (t?.t === 'op' && ['=', '<>', '!=', '<', '>', '<=', '>='].includes(t.v)) { this.i++; return { t: 'bin', op: t.v === '!=' ? '<>' : t.v, l, r: this.add() }; }
    let not = false;
    if (this.isKw('NOT') && (this.isKw('IN', 1) || this.isKw('BETWEEN', 1) || this.isKw('LIKE', 1) || this.isKw('ILIKE', 1))) { this.i++; not = true; }
    if (this.eatKw('IN')) {
      this.expectOp('(');
      const list = [this.add()];
      while (this.eatOp(',')) list.push(this.add());
      this.expectOp(')');
      return { t: 'in', e: l, list, not };
    }
    if (this.eatKw('BETWEEN')) { const lo = this.add(); this.expectKw('AND'); return { t: 'between', e: l, lo, hi: this.add(), not }; }
    if (this.isKw('LIKE') || this.isKw('ILIKE')) { const ci = this.next().v === 'ILIKE'; return { t: 'like', e: l, pat: this.add(), not, ci }; }
    if (this.eatKw('IS')) { const n = this.eatKw('NOT'); this.expectKw('NULL'); return { t: 'isnull', e: l, not: n }; }
    if (not) throw new Residue(`NOT ${this.where()}`);
    return l;
  }
  add() {
    let l = this.mul();
    for (;;) { const t = this.peek(); if (t?.t === 'op' && (t.v === '+' || t.v === '-')) { this.i++; l = { t: 'bin', op: t.v, l, r: this.mul() }; } else return l; }
  }
  mul() {
    let l = this.unary();
    for (;;) { const t = this.peek(); if (t?.t === 'op' && (t.v === '*' || t.v === '/')) { this.i++; l = { t: 'bin', op: t.v, l, r: this.unary() }; } else return l; }
  }
  unary() { if (this.eatOp('-')) return { t: 'neg', e: this.unary() }; if (this.eatOp('+')) return this.unary(); return this.primary(); }

  primary() {
    const t = this.next();
    if (!t) throw new Residue('the expression ends early');
    if (t.t === 'num') return { t: 'num', v: t.v };
    if (t.t === 'str') return { t: 'str', v: t.v };
    if (t.t === 'ref') return { t: 'ref', kind: t.kind, id: t.id };
    if (t.t === 'op' && t.v === '(') {
      if (this.isKw('SELECT')) { const s = this.select(); this.expectOp(')'); return s; }
      const e = this.expr(); this.expectOp(')'); return e;
    }
    if (t.t === 'kw') {
      switch (t.v) {
        case 'NULL': return { t: 'null' };
        case 'THIS': return { t: 'rel', offset: 0 };
        case 'PREVIOUS': return { t: 'rel', offset: -1 };
        case 'NEXT': return { t: 'rel', offset: 1 };
        case 'IF': {
          const whens = [[this.expr(), (this.expectKw('THEN'), this.expr())]];
          let otherwise = null;
          if (this.eatKw('ELSE')) otherwise = this.expr();
          this.expectKw('END');
          return { t: 'case', whens, else: otherwise };
        }
        case 'CASE': {
          const whens = [];
          while (this.eatKw('WHEN')) { const c = this.expr(); this.expectKw('THEN'); whens.push([c, this.expr()]); }
          if (!whens.length) throw new Residue('CASE without WHEN');
          let otherwise = null;
          if (this.eatKw('ELSE')) otherwise = this.expr();
          this.expectKw('END');
          return { t: 'case', whens, else: otherwise };
        }
        default: throw new Residue(`unexpected ${t.v}`);
      }
    }
    if (t.t === 'id') {
      if (!this.isOp('(')) throw new Residue(`unknown word ${t.v}`);
      this.i++;
      const args = [];
      if (!this.isOp(')')) { do args.push(this.expr()); while (this.eatOp(',')); }
      this.expectOp(')');
      const call = { t: 'call', fn: t.v.toUpperCase(), args };
      // RANK(x) DESC WITHIN (a, b) / RUNSUM(x) WITHIN (...)
      if (this.isKw('ASC') || this.isKw('DESC')) call.order = this.next().v;
      if (this.eatKw('WITHIN')) { this.expectOp('('); call.within = []; if (!this.isOp(')')) { do call.within.push(this.expr()); while (this.eatOp(',')); } this.expectOp(')'); }
      return call;
    }
    throw new Residue(`unexpected '${t.v}'`);
  }
}

// MAQL text -> select node (Residue when it doesn't parse)
export function parseMaql(src) {
  const p = new Parser(tokenize(src));
  const node = p.select();
  if (p.peek()) throw new Residue(`unexpected ${p.where()}`);
  return node;
}

// a MAQL sub-tree back to MAQL text (for a helper metric's source_expression)
export function maqlText(n) {
  switch (n?.t) {
    case 'num': return String(n.v);
    case 'str': return `"${String(n.v).replace(/"/g, '\\"')}"`;
    case 'null': return 'NULL';
    case 'ref': return `{${n.kind}/${n.id}}`;
    case 'bin': return `${maqlText(n.l)} ${n.op} ${maqlText(n.r)}`;
    case 'not': return `NOT ${maqlText(n.e)}`;
    case 'neg': return `-${maqlText(n.e)}`;
    case 'rel': return n.offset === 0 ? 'THIS' : `THIS ${n.offset < 0 ? '-' : '+'} ${Math.abs(n.offset)}`;
    case 'in': return `${maqlText(n.e)}${n.not ? ' NOT' : ''} IN (${n.list.map(maqlText).join(', ')})`;
    case 'between': return `${maqlText(n.e)}${n.not ? ' NOT' : ''} BETWEEN ${maqlText(n.lo)} AND ${maqlText(n.hi)}`;
    case 'like': return `${maqlText(n.e)}${n.not ? ' NOT' : ''} ${n.ci ? 'ILIKE' : 'LIKE'} ${maqlText(n.pat)}`;
    case 'isnull': return `${maqlText(n.e)} IS${n.not ? ' NOT' : ''} NULL`;
    case 'case': return `CASE ${n.whens.map(([c, v]) => `WHEN ${maqlText(c)} THEN ${maqlText(v)}`).join(' ')}${n.else ? ` ELSE ${maqlText(n.else)}` : ''} END`;
    case 'call': return `${n.fn}(${n.args.map(maqlText).join(', ')})${n.order ? ` ${n.order}` : ''}${n.within ? ` WITHIN (${n.within.map(maqlText).join(', ')})` : ''}`;
    case 'select': {
      const by = n.by ? ` BY ${[...n.by.items.map((x) => `${x.all ? 'ALL ' : ''}${maqlText(x.e)}`), ...(n.by.allOther ? ['ALL OTHER'] : []), ...(n.by.allOtherDims ? ['ALL IN ALL OTHER DIMENSIONS'] : [])].join(', ')}` : '';
      const fr = n.for ? ` FOR ${n.for.fn}(${n.for.args.map(maqlText).join(', ')})` : '';
      return `SELECT ${maqlText(n.expr)}${by}${fr}${n.where ? ` WHERE ${maqlText(n.where)}` : ''}${n.having ? ` HAVING ${maqlText(n.having)}` : ''}${n.pf ? ` ${n.pf.mode} PF` : ''}`;
    }
    default: return '';
  }
}
