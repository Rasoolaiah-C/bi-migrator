// DAX tokenizer + parser -> AST. Translation is per target (powerbi-to-omni, powerbi-to-tableau).
// Canonical copy: shared/lib/powerbi/ (vendored into every powerbi-to-* plugin).
import { TranslationGap } from './daxfmt.mjs';

export { TranslationGap };

const KEYWORDS = new Set(['VAR', 'RETURN', 'IN', 'NOT', 'TRUE', 'FALSE', 'ASC', 'DESC']);

export function tokenize(src) {
  const t = []; let i = 0; const n = src.length;
  while (i < n) {
    const c = src[i];
    if (/\s/.test(c)) { i++; continue; }
    if ((c === '-' && src[i + 1] === '-') || (c === '/' && src[i + 1] === '/')) { while (i < n && src[i] !== '\n') i++; continue; }
    if (c === '/' && src[i + 1] === '*') { const e = src.indexOf('*/', i + 2); i = e < 0 ? n : e + 2; continue; }
    if (c === '"') {
      let j = i + 1; let s = '';
      while (j < n) { if (src[j] === '"') { if (src[j + 1] === '"') { s += '"'; j += 2; continue; } break; } s += src[j++]; }
      t.push({ t: 'str', v: s }); i = j + 1; continue;
    }
    if (c === "'" || c === '[') {
      // 'Table'[Col]  |  [Col / Measure]
      let table = null;
      if (c === "'") {
        let j = i + 1; let s = '';
        while (j < n) { if (src[j] === "'") { if (src[j + 1] === "'") { s += "'"; j += 2; continue; } break; } s += src[j++]; }
        table = s; i = j + 1;
        if (src[i] !== '[') { t.push({ t: 'tab', v: table }); continue; }
      }
      let j = i + 1; let s = '';
      while (j < n) { if (src[j] === ']') { if (src[j + 1] === ']') { s += ']'; j += 2; continue; } break; } s += src[j++]; }
      t.push(table !== null ? { t: 'col', table, v: s } : { t: 'bracket', v: s });
      i = j + 1; continue;
    }
    if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(src[i + 1] || ''))) {
      const m = /^[0-9]*\.?[0-9]+(?:[eE][+-]?[0-9]+)?/.exec(src.slice(i));
      t.push({ t: 'num', v: m[0] }); i += m[0].length; continue;
    }
    if (/[A-Za-z_À-￿]/.test(c)) {
      const m = /^[A-Za-z_À-￿][\w.À-￿]*/.exec(src.slice(i));
      const w = m[0]; i += w.length;
      if (src[i] === '[') { // Table[Col]
        let j = i + 1; let s = '';
        while (j < n) { if (src[j] === ']') { if (src[j + 1] === ']') { s += ']'; j += 2; continue; } break; } s += src[j++]; }
        t.push({ t: 'col', table: w, v: s }); i = j + 1; continue;
      }
      const up = w.toUpperCase();
      t.push(KEYWORDS.has(up) && !(up === 'TRUE' || up === 'FALSE' || up === 'NOT') ? { t: 'kw', v: up } : { t: 'id', v: w });
      continue;
    }
    const two = src.slice(i, i + 2);
    if (['&&', '||', '<>', '<=', '>=', '=='].includes(two)) { t.push({ t: 'op', v: two === '==' ? '=' : two }); i += 2; continue; }
    if ('+-*/^&=<>(),{}'.includes(c)) { t.push({ t: 'op', v: c }); i++; continue; }
    throw new TranslationGap(`unexpected character '${c}' in DAX`);
  }
  return t;
}

export function parseDax(src) {
  const toks = tokenize(String(src ?? ''));
  let p = 0;
  const isOp = (v) => toks[p]?.t === 'op' && toks[p].v === v;
  const isKw = (v) => toks[p]?.t === 'kw' && toks[p].v === v;
  const isId = (v) => toks[p]?.t === 'id' && toks[p].v.toUpperCase() === v;
  const expect = (v) => { if (!isOp(v)) throw new TranslationGap(`expected '${v}' in DAX`); p++; };

  const expr = () => {
    if (isKw('VAR')) {
      const vars = [];
      while (isKw('VAR')) {
        p++;
        const name = toks[p++]?.v;
        expect('=');
        vars.push([name, expr()]);
      }
      if (!isKw('RETURN')) throw new TranslationGap('VAR without RETURN');
      p++;
      return { t: 'var', vars, ret: expr() };
    }
    return or();
  };
  const or = () => { let l = and(); while (isOp('||')) { p++; l = { t: 'bin', op: '||', l, r: and() }; } return l; };
  const and = () => { let l = not(); while (isOp('&&')) { p++; l = { t: 'bin', op: '&&', l, r: not() }; } return l; };
  // NOT binds looser than comparisons / IN:  NOT x IN {1}  ==  NOT (x IN {1})
  const not = () => { if (isId('NOT') && toks[p + 1]?.v !== '(') { p++; return { t: 'un', op: 'NOT', e: not() }; } return cmp(); };
  const cmp = () => {
    let l = cat();
    for (;;) {
      if (toks[p]?.t === 'op' && ['=', '<>', '<', '>', '<=', '>='].includes(toks[p].v)) { const op = toks[p++].v; l = { t: 'bin', op, l, r: cat() }; continue; }
      if (isId('NOT') && toks[p + 1]?.t === 'kw' && toks[p + 1].v === 'IN') { p += 2; l = { t: 'in', e: l, list: listLit(), not: true }; continue; }
      if (isKw('IN')) { p++; l = { t: 'in', e: l, list: listLit() }; continue; }
      return l;
    }
  };
  const listLit = () => {
    if (!isOp('{')) { const e = prim(); return { t: 'tableref', e }; }
    p++; const items = [];
    if (!isOp('}')) { items.push(or()); while (isOp(',')) { p++; items.push(or()); } }
    expect('}');
    return { t: 'list', items };
  };
  const cat = () => { let l = add(); while (isOp('&')) { p++; l = { t: 'bin', op: '&', l, r: add() }; } return l; };
  const add = () => { let l = mul(); while (isOp('+') || isOp('-')) { const op = toks[p++].v; l = { t: 'bin', op, l, r: mul() }; } return l; };
  const mul = () => { let l = pow(); while (isOp('*') || isOp('/')) { const op = toks[p++].v; l = { t: 'bin', op, l, r: pow() }; } return l; };
  const pow = () => { const l = un(); if (isOp('^')) { p++; return { t: 'call', fn: 'POWER', args: [l, un()] }; } return l; };
  const un = () => {
    if (isOp('-')) { p++; return { t: 'un', op: '-', e: un() }; }
    if (isOp('+')) { p++; return un(); }
    return prim();
  };
  const prim = () => {
    const k = toks[p];
    if (!k) throw new TranslationGap('unexpected end of DAX');
    if (k.t === 'num') { p++; return { t: 'num', v: k.v }; }
    if (k.t === 'str') { p++; return { t: 'str', v: k.v }; }
    if (k.t === 'col') { p++; return { t: 'col', table: k.table, name: k.v }; }
    if (k.t === 'bracket') { p++; return { t: 'mref', name: k.v }; }
    if (k.t === 'tab') { p++; return { t: 'tab', name: k.v }; }
    if (k.t === 'op' && k.v === '(') { p++; const e = expr(); expect(')'); return e; }
    if (k.t === 'op' && k.v === '{') return listLit();
    if (k.t === 'kw' && (k.v === 'ASC' || k.v === 'DESC')) { p++; return { t: 'ident', name: k.v }; }
    if (k.t === 'id') {
      p++;
      if (isOp('(')) {
        p++; const args = [];
        if (!isOp(')')) { args.push(expr()); while (isOp(',')) { p++; args.push(isOp(',') || isOp(')') ? { t: 'empty' } : expr()); } }
        expect(')');
        return { t: 'call', fn: k.v.toUpperCase(), args };
      }
      return { t: 'ident', name: k.v }; // table name (COUNTROWS(T)), variable, or unit keyword (YEAR)
    }
    throw new TranslationGap(`unexpected '${k.v}' in DAX`);
  };
  const ast = expr();
  if (p < toks.length) throw new TranslationGap(`unexpected '${toks[p].v}' after DAX expression`);
  return ast;
}

export function walk(n, fn) {
  if (!n || typeof n !== 'object') return;
  fn(n);
  for (const k of ['l', 'r', 'e', 'ret', 'list']) if (n[k]) walk(n[k], fn);
  for (const a of n.args || []) walk(a, fn);
  for (const a of n.items || []) walk(a, fn);
  for (const [, v] of n.vars || []) walk(v, fn);
}
