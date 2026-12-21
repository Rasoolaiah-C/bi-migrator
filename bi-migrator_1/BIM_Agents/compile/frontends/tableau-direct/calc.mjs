// Tableau calculation language -> syntax tree (no translation here).
//
// The tree keeps what the author wrote: fields ([x], [ds].[x], [Parameters].[p]), literals
// ('..' "..", #2024-01-01#, numbers, TRUE/FALSE/NULL), operators, IF/ELSEIF/ELSE/END,
// CASE/WHEN (several values per WHEN), IIF, function calls, level-of-detail expressions
// {FIXED|INCLUDE|EXCLUDE dims : expr} and table calculations as plain calls. lower.mjs
// turns it into the neutral formula language.
//
//   const ast = parseCalc("SUM(IF [Region] = 'EU' THEN [Sales] END)");
//
// Nodes: { t: 'num'|'str'|'date'|'bool'|'null'|'field'|'bin'|'un'|'in'|'call'|'if'|'case'|'lod', ... }

export class CalcSyntaxError extends Error {
  constructor(msg) { super(msg); this.name = 'CalcSyntaxError'; }
}

const KEYWORDS = new Set(['IF', 'THEN', 'ELSEIF', 'ELSE', 'END', 'CASE', 'WHEN', 'AND', 'OR', 'NOT', 'IN', 'TRUE', 'FALSE', 'NULL', 'FIXED', 'INCLUDE', 'EXCLUDE']);

export function tokenize(src) {
  const toks = [];
  const s = String(src ?? '');
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (/\s/.test(c)) { i++; continue; }
    if (c === '/' && s[i + 1] === '/') { while (i < s.length && s[i] !== '\n') i++; continue; }
    if (c === '/' && s[i + 1] === '*') { const e = s.indexOf('*/', i + 2); i = e < 0 ? s.length : e + 2; continue; }
    if (c === '[') {
      let j = i + 1; let v = '';
      while (j < s.length) {
        if (s[j] === ']') { if (s[j + 1] === ']') { v += ']'; j += 2; continue; } break; }
        v += s[j++];
      }
      if (j >= s.length) throw new CalcSyntaxError('unclosed [ in formula');
      toks.push({ t: 'field', v });
      i = j + 1;
      continue;
    }
    if (c === '"' || c === "'") {
      let j = i + 1; let v = '';
      while (j < s.length) {
        if (s[j] === c) { if (s[j + 1] === c) { v += c; j += 2; continue; } break; }
        if (s[j] === '\\' && s[j + 1] === c) { v += c; j += 2; continue; }
        v += s[j++];
      }
      if (j >= s.length) throw new CalcSyntaxError('unclosed string in formula');
      toks.push({ t: 'str', v });
      i = j + 1;
      continue;
    }
    if (c === '#') {
      const e = s.indexOf('#', i + 1);
      if (e < 0) throw new CalcSyntaxError('unclosed #date# literal');
      toks.push({ t: 'date', v: s.slice(i + 1, e).trim() });
      i = e + 1;
      continue;
    }
    if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(s[i + 1] || ''))) {
      const m = /^[0-9]*\.?[0-9]+(?:[eE][+-]?[0-9]+)?/.exec(s.slice(i));
      toks.push({ t: 'num', v: m[0] });
      i += m[0].length;
      continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(s.slice(i));
      const up = m[0].toUpperCase();
      toks.push(KEYWORDS.has(up) ? { t: 'kw', v: up } : { t: 'id', v: up });
      i += m[0].length;
      continue;
    }
    const two = s.slice(i, i + 2);
    if (['<=', '>=', '<>', '!=', '=='].includes(two)) { toks.push({ t: 'op', v: two }); i += 2; continue; }
    if (two === '&&') { toks.push({ t: 'kw', v: 'AND' }); i += 2; continue; }
    if (two === '||') { toks.push({ t: 'kw', v: 'OR' }); i += 2; continue; }
    if ('+-*/%^=<>(),{}:.'.includes(c)) { toks.push({ t: 'op', v: c }); i++; continue; }
    throw new CalcSyntaxError(`unexpected character '${c}' in formula`);
  }
  return toks;
}

export function parseCalc(src) {
  const toks = tokenize(src);
  if (!toks.length) throw new CalcSyntaxError('empty formula');
  let p = 0;
  const peek = () => toks[p];
  const isOp = (v) => toks[p]?.t === 'op' && toks[p].v === v;
  const isKw = (v) => toks[p]?.t === 'kw' && toks[p].v === v;
  const expectOp = (v) => { if (!isOp(v)) throw new CalcSyntaxError(`expected '${v}'${toks[p] ? ` before '${toks[p].v}'` : ' at the end'}`); p++; };
  const expectKw = (v) => { if (!isKw(v)) throw new CalcSyntaxError(`expected ${v}${toks[p] ? ` before '${toks[p].v}'` : ' at the end'}`); p++; };

  const expr = () => or();
  const or = () => { let l = and(); while (isKw('OR')) { p++; l = { t: 'bin', op: 'OR', l, r: and() }; } return l; };
  const and = () => { let l = not(); while (isKw('AND')) { p++; l = { t: 'bin', op: 'AND', l, r: not() }; } return l; };
  const not = () => (isKw('NOT') ? (p++, { t: 'un', op: 'NOT', e: not() }) : cmp());
  const cmp = () => {
    let l = add();
    for (;;) {
      const t = peek();
      if (t?.t === 'op' && ['=', '==', '!=', '<>', '<', '>', '<=', '>='].includes(t.v)) {
        p++;
        l = { t: 'bin', op: t.v === '==' ? '=' : t.v === '!=' ? '<>' : t.v, l, r: add() };
      } else if (isKw('IN') || (isKw('NOT') && toks[p + 1]?.t === 'kw' && toks[p + 1].v === 'IN')) {
        const neg = isKw('NOT'); p += neg ? 2 : 1;
        expectOp('(');
        const list = [expr()];
        while (isOp(',')) { p++; list.push(expr()); }
        expectOp(')');
        l = { t: 'in', e: l, list, not: neg };
      } else return l;
    }
  };
  const add = () => { let l = mul(); while (isOp('+') || isOp('-')) { const op = toks[p++].v; l = { t: 'bin', op, l, r: mul() }; } return l; };
  const mul = () => { let l = unary(); while (isOp('*') || isOp('/') || isOp('%')) { const op = toks[p++].v; l = { t: 'bin', op, l, r: unary() }; } return l; };
  const unary = () => {
    if (isOp('-')) { p++; return { t: 'un', op: '-', e: unary() }; }
    if (isOp('+')) { p++; return unary(); }
    return pow();
  };
  const pow = () => { const l = primary(); if (isOp('^')) { p++; return { t: 'call', fn: 'POWER', args: [l, unary()] }; } return l; };
  const primary = () => {
    const t = peek();
    if (!t) throw new CalcSyntaxError('unexpected end of formula');
    if (t.t === 'num') { p++; return { t: 'num', v: Number(t.v) }; }
    if (t.t === 'str') { p++; return { t: 'str', v: t.v }; }
    if (t.t === 'date') { p++; return { t: 'date', v: t.v }; }
    if (t.t === 'field') {
      p++;
      if (isOp('.') && toks[p + 1]?.t === 'field') { const q = toks[p + 1]; p += 2; return { t: 'field', ds: t.v, name: q.v }; }
      return { t: 'field', name: t.v };
    }
    if (t.t === 'kw') {
      if (t.v === 'TRUE' || t.v === 'FALSE') { p++; return { t: 'bool', v: t.v === 'TRUE' }; }
      if (t.v === 'NULL') { p++; return { t: 'null' }; }
      if (t.v === 'IF') {
        p++;
        const branches = [];
        const c = expr(); expectKw('THEN'); branches.push([c, expr()]);
        let els = null;
        for (;;) {
          if (isKw('ELSEIF')) { p++; const c2 = expr(); expectKw('THEN'); branches.push([c2, expr()]); continue; }
          if (isKw('ELSE')) {
            p++;
            // "ELSE IF" written as two words: a nested IF with its own END, or (as many workbooks
            // write it) an ELSEIF that shares the outer END
            if (isKw('IF')) {
              const save = p;
              try { els = expr(); if (!isKw('END')) throw new CalcSyntaxError('no outer END'); } catch {
                p = save + 1; els = null;
                const c2 = expr(); expectKw('THEN'); branches.push([c2, expr()]);
                continue;
              }
            } else els = expr();
          }
          break;
        }
        expectKw('END');
        return { t: 'if', branches, else: els };
      }
      if (t.v === 'CASE') {
        p++;
        const subject = expr();
        const whens = [];
        while (isKw('WHEN')) {
          p++;
          const vals = [expr()];
          while (isOp(',')) { p++; vals.push(expr()); }
          expectKw('THEN');
          whens.push([vals, expr()]);
        }
        if (!whens.length) throw new CalcSyntaxError('CASE without WHEN');
        let els = null;
        if (isKw('ELSE')) { p++; els = expr(); }
        expectKw('END');
        return { t: 'case', subject, whens, else: els };
      }
    }
    if (t.t === 'op' && t.v === '(') { p++; const e = expr(); expectOp(')'); return e; }
    if (t.t === 'op' && t.v === '{') {
      p++;
      let kind = 'FIXED'; // {expr} on its own is a table-scoped FIXED with no dimensions
      const dims = [];
      if (isKw('FIXED') || isKw('INCLUDE') || isKw('EXCLUDE')) {
        kind = toks[p++].v;
        if (!isOp(':')) { dims.push(expr()); while (isOp(',')) { p++; dims.push(expr()); } }
        expectOp(':');
      }
      const e = expr();
      expectOp('}');
      return { t: 'lod', kind, dims, expr: e };
    }
    if (t.t === 'id') {
      p++;
      if (!isOp('(')) throw new CalcSyntaxError(`unknown name ${t.v}`);
      p++;
      const args = [];
      if (!isOp(')')) { args.push(expr()); while (isOp(',')) { p++; args.push(expr()); } }
      expectOp(')');
      return { t: 'call', fn: t.v, args };
    }
    throw new CalcSyntaxError(`unexpected '${t.v}'`);
  };

  const ast = expr();
  if (p < toks.length) throw new CalcSyntaxError(`unexpected '${toks[p].v}' after the expression`);
  return ast;
}

// ------------------------------------------------------------------ classification

export const AGGREGATES = new Set(['SUM', 'AVG', 'MIN', 'MAX', 'COUNT', 'COUNTD', 'MEDIAN', 'STDEV', 'STDEVP', 'VAR', 'VARP', 'ATTR', 'PERCENTILE', 'CORR', 'COVAR', 'COVARP', 'COLLECT']);
export const TABLE_CALCS = new Set([
  'RANK', 'RANK_DENSE', 'RANK_MODIFIED', 'RANK_UNIQUE', 'RANK_PERCENTILE', 'INDEX', 'FIRST', 'LAST', 'SIZE', 'LOOKUP', 'PREVIOUS_VALUE', 'TOTAL',
  'RUNNING_SUM', 'RUNNING_AVG', 'RUNNING_MIN', 'RUNNING_MAX', 'RUNNING_COUNT',
  'WINDOW_SUM', 'WINDOW_AVG', 'WINDOW_MIN', 'WINDOW_MAX', 'WINDOW_COUNT', 'WINDOW_MEDIAN', 'WINDOW_STDEV', 'WINDOW_STDEVP', 'WINDOW_VAR', 'WINDOW_VARP',
  'WINDOW_PERCENTILE', 'WINDOW_CORR', 'WINDOW_COVAR', 'WINDOW_COVARP',
  'SCRIPT_REAL', 'SCRIPT_STR', 'SCRIPT_INT', 'SCRIPT_BOOL',
]);
// MIN(a, b) / MAX(a, b) are row-level (the smaller / larger of two values)
export const isAggCall = (n) => n.t === 'call' && AGGREGATES.has(n.fn) && !((n.fn === 'MIN' || n.fn === 'MAX') && n.args.length === 2);

export function walk(n, fn) {
  if (!n || typeof n !== 'object') return;
  fn(n);
  switch (n.t) {
    case 'bin': walk(n.l, fn); walk(n.r, fn); break;
    case 'un': walk(n.e, fn); break;
    case 'in': walk(n.e, fn); n.list.forEach((x) => walk(x, fn)); break;
    case 'call': n.args.forEach((x) => walk(x, fn)); break;
    case 'if': n.branches.forEach(([c, v]) => { walk(c, fn); walk(v, fn); }); walk(n.else, fn); break;
    case 'case': walk(n.subject, fn); n.whens.forEach(([vs, r]) => { vs.forEach((v) => walk(v, fn)); walk(r, fn); }); walk(n.else, fn); break;
    case 'lod': n.dims.forEach((d) => walk(d, fn)); walk(n.expr, fn); break;
    default:
  }
}

// aggregate-level (a metric) or row-level (a calculated field)? `calcIsAgg(field)` answers for referenced calcs.
// A FIXED level of detail is a row-level value; INCLUDE / EXCLUDE are aggregate-level.
export function isAggregate(n, calcIsAgg) {
  if (!n) return false;
  switch (n.t) {
    case 'call':
      if (TABLE_CALCS.has(n.fn) || isAggCall(n)) return true;
      if (/^RAWSQLAGG_/.test(n.fn)) return true;
      return n.args.some((a) => isAggregate(a, calcIsAgg));
    case 'lod': return n.kind !== 'FIXED';
    case 'field': return n.ds === 'Parameters' ? false : !!calcIsAgg(n);
    case 'bin': return isAggregate(n.l, calcIsAgg) || isAggregate(n.r, calcIsAgg);
    case 'un': return isAggregate(n.e, calcIsAgg);
    case 'in': return isAggregate(n.e, calcIsAgg) || n.list.some((x) => isAggregate(x, calcIsAgg));
    case 'if': return n.branches.some(([c, v]) => isAggregate(c, calcIsAgg) || isAggregate(v, calcIsAgg)) || isAggregate(n.else, calcIsAgg);
    case 'case': return isAggregate(n.subject, calcIsAgg) || n.whens.some(([vs, r]) => vs.some((v) => isAggregate(v, calcIsAgg)) || isAggregate(r, calcIsAgg)) || isAggregate(n.else, calcIsAgg);
    default: return false;
  }
}
