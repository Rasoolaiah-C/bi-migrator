// A static Python reader for Streamlit apps: logical lines -> statement tree -> expression AST. Nothing is executed.
//
//   const mod = parseModule(src, file);      // { body: [stmt] }
//   const ast = parseExpr('df["a"].sum()');  // expression AST
//
// Statements: def, class, if (branches + else), for, while, with, try, return, import, assign (targets, op), expr, pass.
// Expressions: the whole Python expression grammar a Streamlit app uses (lambda, conditional expressions, boolean /
// comparison / bitwise / arithmetic operators, calls with keyword and star arguments, attributes, subscripts and slices,
// list / tuple / dict / set displays, f-strings split into their parts). Comprehensions are kept as opaque nodes with
// their text. Every node carries its source offsets (s, e) so the reader can quote the Python it came from.
//
// The vendored ATA reader (read/streamlit/via-powerbi/vendor/streamlit.mjs) splits logical lines the same way but does not
// export its helpers and has no expression parser; this is the parse step the direct reader needs on top of it.

const OPS3 = ['**=', '//=', '>>=', '<<=', '...'];
const OPS2 = ['**', '//', '==', '!=', '<=', '>=', '->', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '@=', '<<', '>>', ':='];
const AUG = new Set(['+=', '-=', '*=', '/=', '//=', '%=', '**=', '&=', '|=', '^=', '@=']);
const KW_STMT = /^(def|class|if|elif|else|for|while|with|try|except|finally|return|import|from|pass|break|continue|raise|global|nonlocal|assert|del|async|yield|@)\b/;

export class PySyntax extends Error { constructor(m) { super(m); this.name = 'PySyntax'; } }

// ------------------------------------------------------------------ tokens
const ESC = { n: '\n', t: '\t', r: '\r', '\\': '\\', "'": "'", '"': '"', '0': '\0', a: '\x07', b: '\b', f: '\f', v: '\v' };

export function tokenize(src) {
  const s = String(src); const toks = []; let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (c === '\\' && (s[i + 1] === '\n' || s[i + 1] === '\r')) { i += 2; continue; }
    if (/\s/.test(c)) { i++; continue; }
    if (c === '#') { while (i < s.length && s[i] !== '\n') i++; continue; }
    const sm = /^([rRbBuUfF]{0,2})("""|'''|"|')/.exec(s.slice(i, i + 5));
    if (sm) {
      const pre = sm[1].toLowerCase(); const q = sm[2]; const raw = pre.includes('r');
      let j = i + sm[0].length; let body = ''; let rawBody = '';
      while (j < s.length && !s.startsWith(q, j)) {
        if (s[j] === '\\' && j + 1 < s.length) { rawBody += s[j] + s[j + 1]; body += raw ? s[j] + s[j + 1] : (ESC[s[j + 1]] ?? (s[j + 1] === '\n' ? '' : `\\${s[j + 1]}`)); j += 2; continue; }
        if (q.length === 1 && s[j] === '\n') break;
        body += s[j]; rawBody += s[j]; j++;
      }
      toks.push({ k: 'str', v: body, raw: rawBody, f: pre.includes('f'), s: i, e: j + q.length });
      i = j + q.length; continue;
    }
    const nm = /^(0[xX][0-9a-fA-F_]+|0[oO][0-7_]+|0[bB][01_]+|(?:\d[\d_]*\.?[\d_]*|\.\d[\d_]*)(?:[eE][+-]?\d+)?[jJ]?)/.exec(s.slice(i));
    if (nm && /[\d.]/.test(c) && !(c === '.' && !/\d/.test(s[i + 1] || ''))) {
      const t = nm[0].replace(/_/g, '');
      toks.push({ k: 'num', v: /^0[xob]/i.test(t) ? Number(t) : Number(t.replace(/[jJ]$/, '')), s: i, e: i + nm[0].length });
      i += nm[0].length; continue;
    }
    const id = /^[A-Za-z_À-￿][\wÀ-￿]*/.exec(s.slice(i));
    if (id) { toks.push({ k: 'name', v: id[0], s: i, e: i + id[0].length }); i += id[0].length; continue; }
    const op = OPS3.find((o) => s.startsWith(o, i)) || OPS2.find((o) => s.startsWith(o, i)) || c;
    toks.push({ k: 'op', v: op, s: i, e: i + op.length });
    i += op.length;
  }
  return toks;
}

// ------------------------------------------------------------------ expressions
const CMP = new Set(['<', '>', '==', '!=', '<=', '>=']);

class Parser {
  constructor(src, base = 0) { this.src = src; this.toks = tokenize(src); this.i = 0; this.base = base; }
  peek(o = 0) { return this.toks[this.i + o]; }
  isOp(v, o = 0) { const t = this.peek(o); return !!t && t.k === 'op' && t.v === v; }
  isName(v, o = 0) { const t = this.peek(o); return !!t && t.k === 'name' && t.v === v; }
  next() { const t = this.toks[this.i++]; if (!t) throw new PySyntax('unexpected end of expression'); return t; }
  expectOp(v) { const t = this.next(); if (t.k !== 'op' || t.v !== v) throw new PySyntax(`expected '${v}' near '${this.src.slice(t.s, t.s + 30)}'`); return t; }
  done() { return this.i >= this.toks.length; }
  mk(t, start, props) { const prev = this.toks[this.i - 1]; const end = prev ? prev.e : start; return { t, s: start + this.base, e: end + this.base, py: this.src.slice(start, end), ...props }; }
  startPos() { const t = this.peek(); return t ? t.s : this.src.length; }

  // a, b, c  (a tuple when there is a comma)
  exprList() {
    const s = this.startPos();
    const first = this.star();
    if (!this.isOp(',')) return first;
    const items = [first];
    while (this.isOp(',')) { this.next(); if (this.done() || this.isOp(')') || this.isOp('=') || this.isOp(']') || this.isOp(':')) break; items.push(this.star()); }
    return this.mk('tuple', s, { items });
  }
  star() { if (this.isOp('*')) { const s = this.startPos(); this.next(); return this.mk('star', s, { e1: this.or() }); } return this.expr(); }

  expr() {
    const s = this.startPos();
    if (this.isName('lambda')) {
      this.next();
      const params = [];
      while (!this.isOp(':')) {
        const t = this.next();
        if (t.k === 'name') { let def = null; if (this.isOp('=')) { this.next(); def = this.expr(); } params.push({ name: t.v, def }); }
        if (this.isOp(',')) this.next();
      }
      this.expectOp(':');
      const body = this.expr();
      return this.mk('lambda', s, { params, body });
    }
    const a = this.or();
    if (this.isName('if') && !this.noTernary) {
      this.next();
      const cond = this.or();
      if (!this.isName('else')) throw new PySyntax('conditional expression without else');
      this.next();
      const b = this.expr();
      return this.mk('ifexp', s, { cond, a, b });
    }
    if (this.isOp(':=')) { this.next(); const v = this.expr(); return this.mk('walrus', s, { target: a, value: v }); }
    return a;
  }
  or() { const s = this.startPos(); let a = this.and(); while (this.isName('or')) { this.next(); a = this.mk('boolop', s, { op: 'or', l: a, r: this.and() }); } return a; }
  and() { const s = this.startPos(); let a = this.not(); while (this.isName('and')) { this.next(); a = this.mk('boolop', s, { op: 'and', l: a, r: this.not() }); } return a; }
  not() { const s = this.startPos(); if (this.isName('not')) { this.next(); return this.mk('not', s, { e1: this.not() }); } return this.cmp(); }
  cmp() {
    const s = this.startPos();
    const first = this.bitor();
    const ops = []; const items = [first];
    for (;;) {
      const t = this.peek();
      if (!t) break;
      let op = null;
      if (t.k === 'op' && CMP.has(t.v)) { this.next(); op = t.v; } else if (this.isName('in')) { this.next(); op = 'in'; } else if (this.isName('not') && this.isName('in', 1)) { this.next(); this.next(); op = 'not in'; } else if (this.isName('is')) { this.next(); if (this.isName('not')) { this.next(); op = 'is not'; } else op = 'is'; }
      if (!op) break;
      ops.push(op); items.push(this.bitor());
    }
    return ops.length ? this.mk('cmp', s, { ops, items }) : first;
  }
  binLevel(next, ops) { const s = this.startPos(); let a = next(); while (this.peek()?.k === 'op' && ops.includes(this.peek().v)) { const op = this.next().v; a = this.mk('bin', s, { op, l: a, r: next() }); } return a; }
  bitor() { return this.binLevel(() => this.bitxor(), ['|']); }
  bitxor() { return this.binLevel(() => this.bitand(), ['^']); }
  bitand() { return this.binLevel(() => this.shift(), ['&']); }
  shift() { return this.binLevel(() => this.arith(), ['<<', '>>']); }
  arith() { return this.binLevel(() => this.term(), ['+', '-']); }
  term() { return this.binLevel(() => this.factor(), ['*', '/', '//', '%', '@']); }
  factor() {
    const s = this.startPos();
    const t = this.peek();
    if (t && t.k === 'op' && ['-', '+', '~'].includes(t.v)) { this.next(); return this.mk('unary', s, { op: t.v, e1: this.factor() }); }
    return this.power();
  }
  power() {
    const s = this.startPos();
    if (this.isName('await')) this.next();
    const a = this.primary();
    if (this.isOp('**')) { this.next(); return this.mk('bin', s, { op: '**', l: a, r: this.factor() }); }
    return a;
  }
  primary() {
    const s = this.startPos();
    let a = this.atom();
    for (;;) {
      if (this.isOp('.')) { this.next(); const n = this.next(); a = this.mk('attr', s, { obj: a, name: n.v }); continue; }
      if (this.isOp('(')) { this.next(); const { args, kw, stars } = this.callArgs(); a = this.mk('call', s, { fn: a, args, kw, stars }); continue; }
      if (this.isOp('[')) { this.next(); const idx = this.subscript(); this.expectOp(']'); a = this.mk('sub', s, { obj: a, idx }); continue; }
      return a;
    }
  }
  callArgs() {
    const args = []; const kw = {}; const stars = [];
    while (!this.isOp(')')) {
      if (this.isOp('**')) { this.next(); stars.push({ kind: '**', e1: this.expr() }); } else if (this.isOp('*')) { this.next(); stars.push({ kind: '*', e1: this.expr() }); } else if (this.peek()?.k === 'name' && this.isOp('=', 1)) { const n = this.next().v; this.next(); kw[n] = this.expr(); } else {
        const s = this.startPos();
        const e = this.expr();
        if (this.isName('for') || this.isName('async')) args.push(this.comp(e, s, ')', 'gen')); else args.push(e);
      }
      if (this.isOp(',')) this.next(); else break;
    }
    this.expectOp(')');
    return { args, kw, stars };
  }
  subscript() {
    const s = this.startPos();
    const items = [];
    for (;;) {
      items.push(this.sliceItem());
      if (this.isOp(',')) { this.next(); if (this.isOp(']')) break; continue; }
      break;
    }
    return items.length === 1 ? items[0] : this.mk('tuple', s, { items });
  }
  sliceItem() {
    const s = this.startPos();
    let lo = null; let hi = null; let step = null;
    if (!this.isOp(':')) { lo = this.expr(); if (!this.isOp(':')) return lo; }
    this.next();
    if (!this.isOp(']') && !this.isOp(',') && !this.isOp(':')) hi = this.expr();
    if (this.isOp(':')) { this.next(); if (!this.isOp(']') && !this.isOp(',')) step = this.expr(); }
    return this.mk('slice', s, { lo, hi, step });
  }
  // the rest of a comprehension: kept as text
  comp(elt, s, close, kind) {
    let d = 0;
    while (!this.done()) {
      const t = this.peek();
      if (t.k === 'op' && ['(', '[', '{'].includes(t.v)) d++;
      if (t.k === 'op' && [')', ']', '}'].includes(t.v)) { if (d === 0) break; d--; }
      this.next();
    }
    return this.mk('comp', s, { kind, elt, text: this.src.slice(s, this.toks[this.i - 1].e), close });
  }
  atom() {
    const s = this.startPos();
    const t = this.next();
    if (t.k === 'num') return this.mk('num', s, { v: t.v });
    if (t.k === 'str') {
      const parts = [t];
      while (this.peek()?.k === 'str') parts.push(this.next());
      if (parts.some((p) => p.f)) return this.mk('fstr', s, { parts: parts.flatMap((p) => (p.f ? fparts(p.raw, p.s + this.base + (this.src.slice(p.s).match(/^[rRbBuUfF]*("""|'''|"|')/)?.[0].length || 1)) : [{ lit: p.v }])) });
      return this.mk('str', s, { v: parts.map((p) => p.v).join('') });
    }
    if (t.k === 'name') {
      if (t.v === 'True' || t.v === 'False') return this.mk('const', s, { v: t.v === 'True' });
      if (t.v === 'None') return this.mk('const', s, { v: null });
      return this.mk('name', s, { id: t.v });
    }
    if (t.k === 'op') {
      if (t.v === '...') return this.mk('const', s, { v: '...' });
      if (t.v === '(') {
        if (this.isOp(')')) { this.next(); return this.mk('tuple', s, { items: [] }); }
        const first = this.star();
        if (this.isName('for') || this.isName('async')) { const c = this.comp(first, s, ')', 'gen'); this.expectOp(')'); return { ...c, e: this.toks[this.i - 1].e + this.base, py: this.src.slice(s, this.toks[this.i - 1].e) }; }
        if (this.isOp(')')) { this.next(); return { ...first, paren: true, py: this.src.slice(s, this.toks[this.i - 1].e) }; }
        const items = [first];
        while (this.isOp(',')) { this.next(); if (this.isOp(')')) break; items.push(this.star()); }
        this.expectOp(')');
        return this.mk('tuple', s, { items });
      }
      if (t.v === '[') {
        const items = [];
        if (!this.isOp(']')) {
          const first = this.star();
          if (this.isName('for') || this.isName('async')) { const c = this.comp(first, s, ']', 'list'); this.expectOp(']'); return { ...c, e: this.toks[this.i - 1].e + this.base, py: this.src.slice(s, this.toks[this.i - 1].e) }; }
          items.push(first);
          while (this.isOp(',')) { this.next(); if (this.isOp(']')) break; items.push(this.star()); }
        }
        this.expectOp(']');
        return this.mk('list', s, { items });
      }
      if (t.v === '{') {
        if (this.isOp('}')) { this.next(); return this.mk('dict', s, { items: [] }); }
        const items = []; let set = false;
        for (;;) {
          if (this.isOp('**')) { this.next(); items.push([null, this.expr()]); } else {
            const k = this.expr();
            if (this.isOp(':')) { this.next(); const v = this.expr(); if (this.isName('for')) { const c = this.comp(v, s, '}', 'dict'); this.expectOp('}'); return { ...c, e: this.toks[this.i - 1].e + this.base, py: this.src.slice(s, this.toks[this.i - 1].e) }; } items.push([k, v]); } else {
              set = true;
              if (this.isName('for')) { const c = this.comp(k, s, '}', 'set'); this.expectOp('}'); return { ...c, e: this.toks[this.i - 1].e + this.base, py: this.src.slice(s, this.toks[this.i - 1].e) }; }
              items.push([null, k]);
            }
          }
          if (this.isOp(',')) { this.next(); if (this.isOp('}')) break; continue; }
          break;
        }
        this.expectOp('}');
        return set ? this.mk('set', s, { items: items.map(([, v]) => v) }) : this.mk('dict', s, { items });
      }
    }
    throw new PySyntax(`unexpected '${t.v}'`);
  }
}

// f-string body -> [{ lit } | { expr, spec, conv, text }]
export function fparts(raw, base = 0) {
  const out = []; let lit = ''; let i = 0;
  while (i < raw.length) {
    const c = raw[i];
    if (c === '{' && raw[i + 1] === '{') { lit += '{'; i += 2; continue; }
    if (c === '}' && raw[i + 1] === '}') { lit += '}'; i += 2; continue; }
    if (c === '\\' && i + 1 < raw.length) { lit += ESC[raw[i + 1]] ?? raw.slice(i, i + 2); i += 2; continue; }
    if (c !== '{') { lit += c; i++; continue; }
    // the placeholder: up to its matching '}'
    let d = 0; let q = null; let j = i + 1; let cut = -1; let conv = null;
    for (; j < raw.length; j++) {
      const x = raw[j];
      if (q) { if (x === q) q = null; continue; }
      if (x === '"' || x === "'") { q = x; continue; }
      if ('([{'.includes(x)) d++;
      else if (')]'.includes(x)) d--;
      else if (x === '}') { if (d === 0) break; d--; } else if (d === 0 && cut < 0 && x === '!' && raw[j + 1] !== '=' ) { cut = j; conv = raw[j + 1]; } else if (d === 0 && cut < 0 && x === ':') cut = j;
    }
    if (lit) { out.push({ lit }); lit = ''; }
    const inner = raw.slice(i + 1, cut >= 0 ? cut : j);
    const spec = cut >= 0 ? raw.slice(cut + (conv ? 2 : 0) + 1 - (conv && raw[cut + 2] !== ':' ? 1 : 0), j).replace(/^:/, '') : '';
    let expr = null;
    try { const p = new Parser(inner.replace(/=\s*$/, ''), base + i + 1); expr = p.exprList(); } catch { expr = null; }
    out.push({ expr, spec, conv, text: inner });
    i = j + 1;
  }
  if (lit) out.push({ lit });
  return out;
}

export function parseExpr(src, base = 0) {
  const p = new Parser(src, base);
  const e = p.exprList();
  if (!p.done()) throw new PySyntax(`unexpected '${p.peek().v}' in ${src.slice(0, 60)}`);
  return e;
}

// ------------------------------------------------------------------ logical lines
export function logicalLines(src) {
  const out = []; let cur = ''; let depth = 0; let tq = null; let lineNo = 0; let start = 0;
  for (const raw of String(src).replace(/\r\n?/g, '\n').split('\n')) {
    lineNo++;
    if (!cur) start = lineNo;
    let line = raw;
    if (!tq) { const h = hashAt(line); if (h >= 0) line = line.slice(0, h); }
    cur += (cur ? '\n' : '') + line;
    for (let i = 0; i < raw.length; i++) {
      const c = raw[i];
      if (tq) { if (raw.startsWith(tq, i) && raw[i - 1] !== '\\') { tq = null; i += 2; } continue; }
      if (raw.startsWith('"""', i) || raw.startsWith("'''", i)) { tq = raw.slice(i, i + 3); i += 2; continue; }
      if (c === '"' || c === "'") { let j = i + 1; while (j < raw.length && raw[j] !== c) j += raw[j] === '\\' ? 2 : 1; i = j; continue; }
      if (c === '#') break;
      if ('([{'.includes(c)) depth++; else if (')]}'.includes(c)) depth--;
    }
    if (!tq && depth <= 0 && !/\\$/.test(line)) { if (cur.trim()) out.push({ text: cur, line: start, indent: cur.match(/^[ \t]*/)[0].replace(/\t/g, '    ').length }); cur = ''; depth = 0; }
  }
  if (cur.trim()) out.push({ text: cur, line: start, indent: 0 });
  return out;
}
function hashAt(line) { let q = null; for (let i = 0; i < line.length; i++) { const c = line[i]; if (q) { if (c === '\\') { i++; continue; } if (c === q) q = null; continue; } if (c === '"' || c === "'") q = c; else if (c === '#') return i; } return -1; }

// ------------------------------------------------------------------ statements
export function parseModule(src, file = '') {
  const lines = logicalLines(src);
  const ctx = { lines, i: 0, file, src: String(src) };
  return { file, body: block(ctx, -1) };
}

function block(ctx, parentIndent) {
  const out = [];
  if (ctx.i >= ctx.lines.length) return out;
  const indent = ctx.lines[ctx.i].indent;
  if (indent <= parentIndent) return out;
  while (ctx.i < ctx.lines.length && ctx.lines[ctx.i].indent === indent) {
    const st = statement(ctx, indent);
    if (st) out.push(st);
  }
  // a stray deeper line (bad indentation): fold it in
  while (ctx.i < ctx.lines.length && ctx.lines[ctx.i].indent > indent) { const st = statement(ctx, ctx.lines[ctx.i].indent); if (st) out.push(st); }
  return out;
}

// position of the colon that ends a compound statement's header (depth 0, not a lambda's / slice's / dict's)
function headerColon(text) {
  let toks;
  try { toks = tokenize(text); } catch { return -1; }
  let d = 0; let lambdas = 0;
  for (const t of toks) {
    if (t.k === 'op' && ['(', '[', '{'].includes(t.v)) d++;
    else if (t.k === 'op' && [')', ']', '}'].includes(t.v)) d--;
    else if (d === 0 && t.k === 'name' && t.v === 'lambda') lambdas++;
    else if (d === 0 && t.k === 'op' && t.v === ':') { if (lambdas) { lambdas--; continue; } return t.s; }
  }
  return -1;
}

function statement(ctx, indent) {
  const ln = ctx.lines[ctx.i++];
  const text = ln.text.trim();
  const base = { line: ln.line, file: ctx.file, text };
  const off = ln.text.indexOf(text);
  const E = (src, at) => { try { return parseExpr(src, at); } catch (e) { return { t: 'bad', text: src, py: src, why: e.message, s: at, e: at + src.length }; } };
  const kw = /^(\w+)\b/.exec(text)?.[1];
  const compound = ['def', 'class', 'if', 'elif', 'else', 'for', 'while', 'with', 'try', 'except', 'finally', 'async'].includes(kw);
  if (text.startsWith('@')) return { ...base, t: 'decorator', expr: E(text.slice(1), 0) };
  if (compound) {
    const c = headerColon(text);
    const head = c >= 0 ? text.slice(0, c) : text;
    const inline = c >= 0 ? text.slice(c + 1).trim() : '';
    const bodyOf = () => {
      if (inline) { const sub = { lines: [{ text: inline, line: ln.line, indent: indent + 1 }], i: 0, file: ctx.file }; return [statement(sub, indent + 1)].filter(Boolean); }
      return block(ctx, indent);
    };
    const h = head.replace(/^async\s+/, '');
    const hk = /^(\w+)/.exec(h)[1];
    if (hk === 'def') {
      const m = /^def\s+(\w+)\s*\(([\s\S]*)\)\s*(?:->[\s\S]*)?$/.exec(h);
      const body = bodyOf();
      return { ...base, t: 'def', name: m ? m[1] : '?', params: m ? params(m[2]) : [], body };
    }
    if (hk === 'class') { const m = /^class\s+(\w+)/.exec(h); return { ...base, t: 'class', name: m?.[1], body: bodyOf() }; }
    if (hk === 'if') {
      const branches = [{ cond: E(h.slice(2).trim(), 0), body: bodyOf(), line: ln.line }];
      let other = null;
      while (ctx.i < ctx.lines.length && ctx.lines[ctx.i].indent === indent && /^(elif|else)\b/.test(ctx.lines[ctx.i].text.trim())) {
        const nx = ctx.lines[ctx.i++]; const t2 = nx.text.trim(); const c2 = headerColon(t2);
        const inl = c2 >= 0 ? t2.slice(c2 + 1).trim() : '';
        const b2 = inl ? [statement({ lines: [{ text: inl, line: nx.line, indent: indent + 1 }], i: 0, file: ctx.file }, indent + 1)].filter(Boolean) : block(ctx, indent);
        if (/^elif\b/.test(t2)) branches.push({ cond: E(t2.slice(4, c2).trim(), 0), body: b2, line: nx.line }); else other = b2;
      }
      return { ...base, t: 'if', branches, else: other };
    }
    if (hk === 'for') {
      const m = /^for\s+([\s\S]+?)\s+in\s+([\s\S]+)$/.exec(h);
      const body = bodyOf();
      let other = null;
      if (ctx.i < ctx.lines.length && ctx.lines[ctx.i].indent === indent && /^else\s*:/.test(ctx.lines[ctx.i].text.trim())) { ctx.i++; other = block(ctx, indent); }
      return { ...base, t: 'for', target: m ? E(m[1], 0) : null, iter: m ? E(m[2], 0) : null, body, else: other };
    }
    if (hk === 'while') return { ...base, t: 'while', cond: E(h.slice(5).trim(), 0), body: bodyOf() };
    if (hk === 'with') {
      const items = splitTop(h.slice(4).trim()).map((x) => { const m = /^([\s\S]+?)\s+as\s+([\s\S]+)$/.exec(x); return { expr: E(m ? m[1] : x, 0), as: m ? E(m[2], 0) : null }; });
      return { ...base, t: 'with', items, body: bodyOf() };
    }
    if (hk === 'try') {
      const body = bodyOf(); const handlers = []; let other = null; let fin = null;
      while (ctx.i < ctx.lines.length && ctx.lines[ctx.i].indent === indent && /^(except|else|finally)\b/.test(ctx.lines[ctx.i].text.trim())) {
        const t2 = ctx.lines[ctx.i++].text.trim(); const b = block(ctx, indent);
        if (/^except/.test(t2)) handlers.push(b); else if (/^else/.test(t2)) other = b; else fin = b;
      }
      return { ...base, t: 'try', body, handlers, else: other, finally: fin };
    }
    // stray elif / else / except: skip its block
    bodyOf();
    return null;
  }
  if (kw === 'return') return { ...base, t: 'return', value: text.length > 6 ? E(text.slice(6).trim(), off + 6) : null };
  if (kw === 'import' || kw === 'from') return { ...base, t: 'import', names: imports(text) };
  if (['pass', 'break', 'continue', 'global', 'nonlocal', 'del', 'raise', 'assert', 'yield'].includes(kw) && !/^\w+\s*(=|\.|\[|\()/.test(text)) return { ...base, t: kw };
  // assignment: targets = value / augmented / annotated
  let toks;
  try { toks = tokenize(text); } catch { return { ...base, t: 'bad', why: 'tokenize' }; }
  let d = 0; const eqs = []; let aug = null; let annot = -1;
  for (const t of toks) {
    if (t.k === 'op' && ['(', '[', '{'].includes(t.v)) d++;
    else if (t.k === 'op' && [')', ']', '}'].includes(t.v)) d--;
    else if (d === 0 && t.k === 'op' && t.v === '=') eqs.push(t);
    else if (d === 0 && t.k === 'op' && AUG.has(t.v) && !aug) aug = t;
    else if (d === 0 && t.k === 'op' && t.v === ':' && annot < 0 && !eqs.length) annot = t.s;
    else if (d === 0 && t.k === 'name' && t.v === 'lambda') break;
  }
  if (aug) return { ...base, t: 'assign', targets: [E(text.slice(0, aug.s).trim(), 0)], op: aug.v.slice(0, -1), value: E(text.slice(aug.e), aug.e) };
  if (eqs.length) {
    const targets = []; let prev = 0;
    for (const q of eqs) { let t = text.slice(prev, q.s); if (annot >= 0 && prev === 0 && annot < q.s) t = text.slice(0, annot); targets.push(E(t.trim(), prev)); prev = q.e; }
    return { ...base, t: 'assign', targets, value: E(text.slice(prev), prev) };
  }
  if (annot >= 0) return { ...base, t: 'pass' };
  if (KW_STMT.test(text) && !/^\w+\s*(\.|\[|\()/.test(text)) return { ...base, t: 'other' };
  return { ...base, t: 'expr', value: E(text, 0) };
}

function splitTop(s) {
  const out = []; let d = 0; let q = null; let cur = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) { cur += c; if (c === q) q = null; continue; }
    if (c === '"' || c === "'") { q = c; cur += c; continue; }
    if ('([{'.includes(c)) d++; else if (')]}'.includes(c)) d--;
    if (c === ',' && d === 0) { out.push(cur.trim()); cur = ''; continue; }
    cur += c;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function params(s) {
  return splitTop(s).filter((p) => p && p !== '*' && p !== '/').map((p) => {
    const star = /^\*\*/.test(p) ? '**' : /^\*/.test(p) ? '*' : '';
    const body = p.replace(/^\*+/, '');
    const eq = (() => { let d = 0; for (let i = 0; i < body.length; i++) { const c = body[i]; if ('([{'.includes(c)) d++; else if (')]}'.includes(c)) d--; else if (c === '=' && d === 0 && body[i + 1] !== '=') return i; } return -1; })();
    const head = eq >= 0 ? body.slice(0, eq) : body;
    const name = head.split(':')[0].trim();
    let def = null;
    if (eq >= 0) { try { def = parseExpr(body.slice(eq + 1).trim()); } catch { def = null; } }
    return { name, def, star };
  });
}

function imports(text) {
  const out = [];
  let m;
  if ((m = /^import\s+([\s\S]+)$/.exec(text))) for (const p of splitTop(m[1])) { const a = /^([\w.]+)(?:\s+as\s+(\w+))?$/.exec(p.trim()); if (a) out.push({ module: a[1], name: null, as: a[2] || a[1].split('.')[0], whole: !a[2] }); }
  else if ((m = /^from\s+([\w.]+)\s+import\s+\(?([\s\S]+?)\)?$/.exec(text))) for (const p of splitTop(m[2])) { const a = /^(\w+|\*)(?:\s+as\s+(\w+))?$/.exec(p.trim()); if (a) out.push({ module: m[1], name: a[1], as: a[2] || a[1] }); }
  return out;
}

// source text of a node (within the string it was parsed from)
export const srcOf = (node) => (node ? node.py ?? node.text ?? '' : '');
