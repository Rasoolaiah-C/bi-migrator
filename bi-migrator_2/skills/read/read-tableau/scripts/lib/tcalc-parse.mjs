// Tableau calculation language: tokenizer + parser -> AST, and aggregate classification.
// Same grammar as tableau-to-powerbi's scripts/lib/dax.mjs (tokenize / parseFormula /
// walk / isAggregate); the Quick Sight emitter that consumes this AST is ./tcalc2qs.mjs.

import { TranslationGap } from './powerbi/daxfmt.mjs';

export { TranslationGap };

// ------------------------------------------------------------------ tokenizer

const KEYWORDS = new Set(['IF', 'THEN', 'ELSEIF', 'ELSE', 'END', 'CASE', 'WHEN', 'AND', 'OR', 'NOT', 'IN', 'TRUE', 'FALSE', 'NULL', 'FIXED', 'INCLUDE', 'EXCLUDE']);

export function tokenize(src) {
  const toks = [];
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    if (/\s/.test(c)) { i++; continue; }
    if (c === '/' && src[i + 1] === '/') { while (i < n && src[i] !== '\n') i++; continue; }
    if (c === '/' && src[i + 1] === '*') { const e = src.indexOf('*/', i + 2); i = e < 0 ? n : e + 2; continue; }
    if (c === '[') {
      let j = i + 1; let s = '';
      while (j < n) {
        if (src[j] === ']') { if (src[j + 1] === ']') { s += ']'; j += 2; continue; } break; }
        s += src[j++];
      }
      toks.push({ t: 'field', v: s });
      i = j + 1;
      continue;
    }
    if (c === '"' || c === "'") {
      let j = i + 1; let s = '';
      while (j < n) {
        if (src[j] === c) { if (src[j + 1] === c) { s += c; j += 2; continue; } break; }
        if (src[j] === '\\' && src[j + 1] === c) { s += c; j += 2; continue; }
        s += src[j++];
      }
      toks.push({ t: 'str', v: s });
      i = j + 1;
      continue;
    }
    if (c === '#') {
      const e = src.indexOf('#', i + 1);
      toks.push({ t: 'date', v: src.slice(i + 1, e) });
      i = e + 1;
      continue;
    }
    if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(src[i + 1] || ''))) {
      const m = /^[0-9]*\.?[0-9]+(?:[eE][+-]?[0-9]+)?/.exec(src.slice(i));
      toks.push({ t: 'num', v: m[0] });
      i += m[0].length;
      continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(src.slice(i));
      const up = m[0].toUpperCase();
      toks.push(KEYWORDS.has(up) ? { t: 'kw', v: up } : { t: 'id', v: up });
      i += m[0].length;
      continue;
    }
    const two = src.slice(i, i + 2);
    if (['<=', '>=', '<>', '!=', '=='].includes(two)) { toks.push({ t: 'op', v: two }); i += 2; continue; }
    if (c === '.') { toks.push({ t: 'op', v: '.' }); i++; continue; }
    if ('+-*/%^=<>(),{}:'.includes(c)) { toks.push({ t: 'op', v: c }); i++; continue; }
    if (c === '&' && src[i + 1] === '&') { toks.push({ t: 'kw', v: 'AND' }); i += 2; continue; }
    if (c === '|' && src[i + 1] === '|') { toks.push({ t: 'kw', v: 'OR' }); i += 2; continue; }
    throw new TranslationGap(`unexpected character '${c}' in formula`);
  }
  return toks;
}

// ------------------------------------------------------------------ parser

export function parseFormula(src) {
  const toks = tokenize(src);
  let p = 0;
  const peek = () => toks[p];
  const isOp = (v) => toks[p] && toks[p].t === 'op' && toks[p].v === v;
  const isKw = (v) => toks[p] && toks[p].t === 'kw' && toks[p].v === v;
  const expectOp = (v) => { if (!isOp(v)) throw new TranslationGap(`expected '${v}' in formula`); p++; };
  const expectKw = (v) => { if (!isKw(v)) throw new TranslationGap(`expected ${v} in formula`); p++; };

  const parseExpr = () => parseOr();
  const parseOr = () => { let l = parseAnd(); while (isKw('OR')) { p++; l = { t: 'bin', op: 'OR', l, r: parseAnd() }; } return l; };
  const parseAnd = () => { let l = parseNot(); while (isKw('AND')) { p++; l = { t: 'bin', op: 'AND', l, r: parseNot() }; } return l; };
  const parseNot = () => { if (isKw('NOT')) { p++; return { t: 'un', op: 'NOT', e: parseNot() }; } return parseCmp(); };
  const parseCmp = () => {
    let l = parseAdd();
    for (;;) {
      const t = peek();
      if (t && t.t === 'op' && ['=', '==', '!=', '<>', '<', '>', '<=', '>='].includes(t.v)) {
        p++;
        const op = t.v === '==' ? '=' : t.v === '!=' ? '<>' : t.v;
        l = { t: 'bin', op, l, r: parseAdd() };
      } else if (isKw('IN')) {
        p++; expectOp('(');
        const list = [parseExpr()];
        while (isOp(',')) { p++; list.push(parseExpr()); }
        expectOp(')');
        l = { t: 'in', e: l, list };
      } else return l;
    }
  };
  const parseAdd = () => {
    let l = parseMul();
    while (isOp('+') || isOp('-')) { const op = toks[p++].v; l = { t: 'bin', op, l, r: parseMul() }; }
    return l;
  };
  const parseMul = () => {
    let l = parseUnary();
    while (isOp('*') || isOp('/') || isOp('%')) { const op = toks[p++].v; l = { t: 'bin', op, l, r: parseUnary() }; }
    return l;
  };
  const parseUnary = () => {
    if (isOp('-')) { p++; return { t: 'un', op: '-', e: parseUnary() }; }
    if (isOp('+')) { p++; return parseUnary(); }
    return parsePow();
  };
  const parsePow = () => {
    const l = parsePrimary();
    if (isOp('^')) { p++; return { t: 'call', fn: 'POWER', args: [l, parseUnary()] }; }
    return l;
  };
  const parsePrimary = () => {
    const t = peek();
    if (!t) throw new TranslationGap('unexpected end of formula');
    if (t.t === 'num') { p++; return { t: 'num', v: t.v }; }
    if (t.t === 'str') { p++; return { t: 'str', v: t.v }; }
    if (t.t === 'date') { p++; return { t: 'date', v: t.v }; }
    if (t.t === 'field') {
      p++;
      // [ds].[field] qualified reference, e.g. [Parameters].[Parameter 1]
      if (isOp('.') && toks[p + 1] && toks[p + 1].t === 'field') {
        const q = toks[p + 1];
        p += 2;
        return { t: 'field', ds: t.v, name: q.v };
      }
      return { t: 'field', name: t.v };
    }
    if (t.t === 'kw') {
      if (t.v === 'TRUE' || t.v === 'FALSE') { p++; return { t: 'bool', v: t.v === 'TRUE' }; }
      if (t.v === 'NULL') { p++; return { t: 'null' }; }
      if (t.v === 'IF') {
        p++;
        const branches = [];
        const c = parseExpr(); expectKw('THEN'); branches.push([c, parseExpr()]);
        let els = null;
        for (;;) {
          if (isKw('ELSEIF')) { p++; const c2 = parseExpr(); expectKw('THEN'); branches.push([c2, parseExpr()]); continue; }
          if (isKw('ELSE')) {
            p++;
            if (isKw('IF')) { // "ELSE IF" written as two words
              p++; const c2 = parseExpr(); expectKw('THEN'); branches.push([c2, parseExpr()]); continue;
            }
            els = parseExpr();
          }
          break;
        }
        expectKw('END');
        return { t: 'if', branches, else: els };
      }
      if (t.v === 'CASE') {
        p++;
        const subject = parseExpr();
        const whens = [];
        while (isKw('WHEN')) {
          p++;
          const vals = [parseExpr()];
          while (isOp(',')) { p++; vals.push(parseExpr()); }
          expectKw('THEN');
          whens.push([vals, parseExpr()]);
        }
        let els = null;
        if (isKw('ELSE')) { p++; els = parseExpr(); }
        expectKw('END');
        return { t: 'case', subject, whens, else: els };
      }
    }
    if (t.t === 'op' && t.v === '(') { p++; const e = parseExpr(); expectOp(')'); return e; }
    if (t.t === 'op' && t.v === '{') {
      p++;
      let kind = 'FIXED';
      const dims = [];
      if (isKw('FIXED') || isKw('INCLUDE') || isKw('EXCLUDE')) {
        kind = toks[p++].v;
        if (!isOp(':')) {
          dims.push(parseExpr());
          while (isOp(',')) { p++; dims.push(parseExpr()); }
        }
        expectOp(':');
      }
      const expr = parseExpr();
      expectOp('}');
      return { t: 'lod', kind, dims, expr };
    }
    if (t.t === 'id') {
      p++;
      if (!isOp('(')) throw new TranslationGap(`unknown identifier ${t.v}`);
      p++;
      const args = [];
      if (!isOp(')')) {
        args.push(parseExpr());
        while (isOp(',')) { p++; args.push(parseExpr()); }
      }
      expectOp(')');
      return { t: 'call', fn: t.v, args };
    }
    throw new TranslationGap(`unexpected token '${t.v}'`);
  };

  const ast = parseExpr();
  if (p < toks.length) throw new TranslationGap(`unexpected '${toks[p].v}' after expression`);
  return ast;
}

// ------------------------------------------------------------------ classification

export const AGG_FNS = {
  SUM: ['SUM', 'SUMX'], AVG: ['AVERAGE', 'AVERAGEX'], MIN: ['MIN', 'MINX'], MAX: ['MAX', 'MAXX'],
  COUNT: ['COUNT', 'COUNTX'], COUNTD: ['DISTINCTCOUNT', null], MEDIAN: ['MEDIAN', 'MEDIANX'],
  STDEV: ['STDEV.S', 'STDEVX.S'], STDEVP: ['STDEV.P', 'STDEVX.P'], VAR: ['VAR.S', 'VARX.S'], VARP: ['VAR.P', 'VARX.P'],
  ATTR: ['SELECTEDVALUE', null], PERCENTILE: [null, null], CORR: [null, null], COVAR: [null, null], COVARP: [null, null],
};
export const TABLE_CALC_FNS = new Set([
  'RANK', 'RANK_DENSE', 'RANK_MODIFIED', 'RANK_UNIQUE', 'RANK_PERCENTILE', 'INDEX', 'FIRST', 'LAST', 'SIZE', 'LOOKUP', 'PREVIOUS_VALUE', 'TOTAL',
  'RUNNING_SUM', 'RUNNING_AVG', 'RUNNING_MIN', 'RUNNING_MAX', 'RUNNING_COUNT',
  'WINDOW_SUM', 'WINDOW_AVG', 'WINDOW_MIN', 'WINDOW_MAX', 'WINDOW_COUNT', 'WINDOW_MEDIAN', 'WINDOW_STDEV', 'WINDOW_STDEVP', 'WINDOW_VAR', 'WINDOW_VARP',
  'WINDOW_PERCENTILE', 'WINDOW_CORR', 'WINDOW_COVAR', 'WINDOW_COVARP', 'SCRIPT_REAL', 'SCRIPT_STR', 'SCRIPT_INT', 'SCRIPT_BOOL',
]);

const isMinMax2 = (n) => (n.fn === 'MIN' || n.fn === 'MAX') && n.args.length === 2;

export function walk(node, fn) {
  if (!node || typeof node !== 'object') return;
  fn(node);
  switch (node.t) {
    case 'bin': walk(node.l, fn); walk(node.r, fn); break;
    case 'un': walk(node.e, fn); break;
    case 'in': walk(node.e, fn); node.list.forEach((x) => walk(x, fn)); break;
    case 'call': node.args.forEach((x) => walk(x, fn)); break;
    case 'if': node.branches.forEach(([c, v]) => { walk(c, fn); walk(v, fn); }); walk(node.else, fn); break;
    case 'case': walk(node.subject, fn); node.whens.forEach(([vs, r]) => { vs.forEach((v) => walk(v, fn)); walk(r, fn); }); walk(node.else, fn); break;
    case 'lod': node.dims.forEach((d) => walk(d, fn)); walk(node.expr, fn); break;
    default:
  }
}

// Is this expression aggregate-level (=> DAX measure) or row-level (=> calculated column)?
// `calcIsAgg(name)` answers for referenced calcs.
export function isAggregate(node, calcIsAgg) {
  if (!node) return false;
  switch (node.t) {
    case 'call':
      if (TABLE_CALC_FNS.has(node.fn)) return true;
      if (AGG_FNS[node.fn] && !isMinMax2(node)) return true;
      return node.args.some((a) => isAggregate(a, calcIsAgg));
    case 'lod': return node.kind !== 'FIXED';
    case 'field': return node.ds === 'Parameters' ? false : !!calcIsAgg(node.name, node.ds);
    case 'bin': return isAggregate(node.l, calcIsAgg) || isAggregate(node.r, calcIsAgg);
    case 'un': return isAggregate(node.e, calcIsAgg);
    case 'in': return isAggregate(node.e, calcIsAgg);
    case 'if': return node.branches.some(([c, v]) => isAggregate(c, calcIsAgg) || isAggregate(v, calcIsAgg)) || isAggregate(node.else, calcIsAgg);
    case 'case': return isAggregate(node.subject, calcIsAgg) || node.whens.some(([, r]) => isAggregate(r, calcIsAgg)) || isAggregate(node.else, calcIsAgg);
    default: return false;
  }
}
