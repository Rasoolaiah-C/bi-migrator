// Spotfire expression language -> syntax tree (calculated columns, custom expressions on axes, filter expressions).
//
//   parseExpr('Sum([Revenue]) OVER (Intersect([Axis.Color], AllPrevious([Axis.X])))')
//
// Nodes: { t: 'num', v } { t: 'str', v } { t: 'bool', v } { t: 'null' }
//        { t: 'col', table?, name }            [Col], [Table].[Col], Col (a bare name not followed by '(')
//        { t: 'prop', name, raw }              ${Prop}  (document-property text substitution)
//        { t: 'call', fn (upper case), args, name (as written) }
//        { t: 'over', agg (a call), node }     <aggregation> OVER (<node expression>)
//        { t: 'bin', op, l, r }  op in + - * / % ^ & = <> < <= > >= AND OR
//        { t: 'not', e } { t: 'neg', e } { t: 'case', subject?, whens: [[c, v]], else? }
//        { t: 'in', e, list, not } { t: 'isnull', e, not } { t: 'then', l, r } (post-aggregation)
//
// splitAxis(): an axis expression -> its parts: `<[A] NEST [B]>` -> levels, `Sum([A]), Sum([B])` -> one per
// expression. Anything the grammar does not know throws a SyntaxError (the caller turns it into residue).

export class SpotfireSyntaxError extends Error { constructor(m) { super(m); this.name = 'SpotfireSyntaxError'; } }

const KEYWORDS = new Set(['AND', 'OR', 'NOT', 'CASE', 'WHEN', 'THEN', 'ELSE', 'END', 'OVER', 'IN', 'IS', 'NULL', 'TRUE', 'FALSE', 'AS', 'NEST', 'CROSS']);

export function tokenize(src) {
  const s = String(src ?? ''); const out = []; let i = 0;
  const err = (m) => { throw new SpotfireSyntaxError(`${m} at ${i} in: ${s.slice(0, 120)}`); };
  while (i < s.length) {
    const c = s[i];
    if (/\s/.test(c)) { i++; continue; }
    if (c === '/' && s[i + 1] === '*') { const e = s.indexOf('*/', i + 2); if (e < 0) err('unterminated comment'); i = e + 2; continue; }
    if (c === '[') {
      // [name] with ]] as an escaped ]
      let j = i + 1; let v = '';
      for (;;) {
        if (j >= s.length) err('unterminated [');
        if (s[j] === ']') { if (s[j + 1] === ']') { v += ']'; j += 2; continue; } break; }
        v += s[j++];
      }
      out.push({ k: 'name', v }); i = j + 1; continue;
    }
    if (c === '"' || c === "'") {
      let j = i + 1; let v = '';
      for (;;) {
        if (j >= s.length) err('unterminated string');
        if (s[j] === '\\' && j + 1 < s.length) { v += s[j + 1]; j += 2; continue; }
        if (s[j] === c) { if (s[j + 1] === c) { v += c; j += 2; continue; } break; }
        v += s[j++];
      }
      out.push({ k: 'str', v }); i = j + 1; continue;
    }
    if (c === '$' && s[i + 1] === '{') { const e = s.indexOf('}', i); if (e < 0) err('unterminated ${'); out.push({ k: 'prop', v: s.slice(i + 2, e), raw: s.slice(i, e + 1) }); i = e + 1; continue; }
    if (c === '$') { const m = /^\$[A-Za-z]+/.exec(s.slice(i)); out.push({ k: 'dollar', v: m ? m[0] : '$' }); i += m ? m[0].length : 1; continue; }
    if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(s[i + 1] || ''))) {
      const m = /^(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?/.exec(s.slice(i)); out.push({ k: 'num', v: Number(m[0]) }); i += m[0].length; continue;
    }
    if (/[A-Za-z_]/.test(c)) { const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(s.slice(i)); out.push({ k: 'id', v: m[0] }); i += m[0].length; continue; }
    const two = s.slice(i, i + 2);
    if (['<=', '>=', '<>', '!=', '=='].includes(two)) { out.push({ k: 'op', v: two === '!=' ? '<>' : two === '==' ? '=' : two }); i += 2; continue; }
    if ('+-*/%^&=<>(),.:~!'.includes(c)) { out.push({ k: 'op', v: c }); i++; continue; }
    err(`unexpected character '${c}'`);
  }
  return out;
}

export function parseExpr(src) {
  const toks = tokenize(src); let p = 0;
  const peek = (o = 0) => toks[p + o];
  const kw = (w, o = 0) => { const t = peek(o); return t && t.k === 'id' && t.v.toUpperCase() === w; };
  const op = (v, o = 0) => { const t = peek(o); return t && t.k === 'op' && t.v === v; };
  const fail = (m) => { throw new SpotfireSyntaxError(`${m} in: ${String(src).slice(0, 160)}`); };
  const expect = (v) => { if (!op(v)) fail(`expected '${v}' near token ${p}`); p++; };
  const expectKw = (w) => { if (!kw(w)) fail(`expected ${w}`); p++; };

  const expr = () => thenExpr();
  const thenExpr = () => { let l = orExpr(); while (kw('THEN')) { p++; l = { t: 'then', l, r: orExpr() }; } return l; };
  const orExpr = () => { let l = andExpr(); while (kw('OR')) { p++; l = { t: 'bin', op: 'OR', l, r: andExpr() }; } return l; };
  const andExpr = () => { let l = notExpr(); while (kw('AND')) { p++; l = { t: 'bin', op: 'AND', l, r: notExpr() }; } return l; };
  const notExpr = () => { if (kw('NOT')) { p++; return { t: 'not', e: notExpr() }; } return cmp(); };
  const cmp = () => {
    let l = concat();
    for (;;) {
      const t = peek();
      if (t?.k === 'op' && ['=', '<>', '<', '<=', '>', '>='].includes(t.v)) { p++; l = { t: 'bin', op: t.v, l, r: concat() }; continue; }
      if (t?.k === 'op' && t.v === '~' && op('=', 1)) fail('regular-expression match (~=)');
      if (kw('IS')) { p++; let not = false; if (kw('NOT')) { p++; not = true; } expectKw('NULL'); l = { t: 'isnull', e: l, not }; continue; }
      if (kw('IN') || (kw('NOT') && kw('IN', 1))) {
        const not = kw('NOT'); p += not ? 2 : 1; expect('(');
        const list = [expr()]; while (op(',')) { p++; list.push(expr()); }
        expect(')'); l = { t: 'in', e: l, list, not }; continue;
      }
      return l;
    }
  };
  const concat = () => { let l = add(); while (op('&')) { p++; l = { t: 'bin', op: '&', l, r: add() }; } return l; };
  const add = () => { let l = mul(); while (op('+') || op('-')) { const o = toks[p++].v; l = { t: 'bin', op: o, l, r: mul() }; } return l; };
  const mul = () => { let l = pow(); while (op('*') || op('/') || op('%')) { const o = toks[p++].v; l = { t: 'bin', op: o, l, r: pow() }; } return l; };
  const pow = () => { const l = unary(); if (op('^')) { p++; return { t: 'bin', op: '^', l, r: pow() }; } return l; };
  const unary = () => { if (op('-')) { p++; return { t: 'neg', e: unary() }; } if (op('+')) { p++; return unary(); } if (op('!')) fail("operator '!'"); return postfix(); };
  const postfix = () => {
    const e = primary();
    if (kw('OVER')) {
      p++;
      if (e.t !== 'call') fail('OVER after something that is not an aggregation');
      expect('('); const node = expr(); expect(')');
      return { t: 'over', agg: e, node };
    }
    return e;
  };
  const colAfter = (first) => {
    // [Table].[Col]
    if (op('.') && peek(1)?.k === 'name') { p += 2; return { t: 'col', table: first, name: toks[p - 1].v }; }
    return { t: 'col', name: first };
  };
  const primary = () => {
    const t = peek();
    if (!t) fail('unexpected end');
    if (t.k === 'num') { p++; return { t: 'num', v: t.v }; }
    if (t.k === 'str') { p++; return { t: 'str', v: t.v }; }
    if (t.k === 'prop') { p++; return { t: 'prop', name: t.v, raw: t.raw }; }
    if (t.k === 'dollar') fail(`property function ${t.v}`);
    if (t.k === 'name') { p++; return colAfter(t.v); }
    if (t.k === 'op' && t.v === '(') { p++; const e = expr(); expect(')'); return e; }
    if (t.k === 'id') {
      const U = t.v.toUpperCase();
      if (U === 'TRUE' || U === 'FALSE') { p++; return { t: 'bool', v: U === 'TRUE' }; }
      if (U === 'NULL') { p++; return { t: 'null' }; }
      if (U === 'CASE') return caseExpr();
      if (op('(', 1)) {
        p += 2; const args = [];
        if (!op(')')) { args.push(expr()); while (op(',')) { p++; args.push(expr()); } }
        expect(')');
        return { t: 'call', fn: U, name: t.v, args };
      }
      if (KEYWORDS.has(U)) fail(`unexpected ${t.v}`);
      p++; return colAfter(t.v);
    }
    fail(`unexpected '${t.v}'`);
  };
  const caseExpr = () => {
    p++;
    const subject = kw('WHEN') ? null : expr();
    const whens = [];
    while (kw('WHEN')) { p++; const c = orExpr(); expectKw('THEN'); whens.push([c, orExpr()]); }
    let other = null;
    if (kw('ELSE')) { p++; other = orExpr(); }
    expectKw('END');
    if (!whens.length) fail('CASE without WHEN');
    return { t: 'case', subject, whens, else: other };
  };
  const e = expr();
  if (p < toks.length) fail(`unexpected '${toks[p].v}' after the expression`);
  return e;
}

// split `text` at top level on `sep` (a comma or a keyword like NEST), outside brackets, parentheses and strings
function splitTop(text, sep) {
  const out = []; let depth = 0; let cur = ''; let q = null;
  const word = /^[A-Za-z]+$/.test(sep);
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) { cur += ch; if (ch === q) q = null; continue; }
    if (ch === '"' || ch === "'") { q = ch; cur += ch; continue; }
    if (ch === '[') { const e = text.indexOf(']', i); cur += text.slice(i, e < 0 ? undefined : e + 1); i = e < 0 ? text.length : e; continue; }
    if (ch === '(') depth++; else if (ch === ')') depth--;
    if (depth === 0) {
      if (!word && ch === sep) { out.push(cur); cur = ''; continue; }
      if (word && text.slice(i, i + sep.length).toUpperCase() === sep.toUpperCase() && /\s|^$/.test(text[i - 1] || '') && /\s|^$/.test(text[i + sep.length] || '')) { out.push(cur); cur = ''; i += sep.length - 1; continue; }
    }
    cur += ch;
  }
  out.push(cur);
  return out.map((x) => x.trim()).filter(Boolean);
}

// axis expression -> [{ text, hierarchy: index of the comma part, level, cross }]
export function splitAxis(expression) {
  let text = String(expression ?? '').trim();
  const categorical = text.startsWith('<') && text.endsWith('>');
  if (categorical) text = text.slice(1, -1).trim();
  const out = [];
  splitTop(text, ',').forEach((part, h) => {
    const cross = splitTop(part, 'CROSS');
    cross.forEach((c, ci) => splitTop(c, 'NEST').forEach((level, li) => out.push({ text: level, hierarchy: h, level: li, cross: ci > 0, categorical })));
  });
  return out;
}

// text of a node for names: [Revenue] -> Revenue, [Products].[Category] -> Products.Category
export function label(src) { return String(src).replace(/\]\s*\.\s*\[/g, '.').replace(/[[\]]/g, '').replace(/\s+/g, ' ').trim(); }
