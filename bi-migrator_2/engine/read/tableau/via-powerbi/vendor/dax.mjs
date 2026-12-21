// Tableau calculation language -> DAX.
//
// tokenize -> parse (AST) -> classify (row-level vs aggregate) -> emit DAX.
// Anything without a faithful DAX equivalent is reported as a gap and the
// caller emits a BLANK() placeholder — never a silent approximation. Close but
// not identical translations (e.g. FIXED LOD under dimension filters, table-calc
// addressing) are emitted with a "verify" warning.

// ------------------------------------------------------------------ helpers

import { daxTable, daxCol, daxMeasure, daxStr, TranslationGap } from '../../../../lib/powerbi/daxfmt.mjs';

export { daxTable, daxCol, daxMeasure, daxStr, TranslationGap };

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

// ------------------------------------------------------------------ emitter
//
// ctx contract (built by model.mjs):
//   resolve(name, ds)  -> { kind:'column', table, column, datatype }
//                       | { kind:'calc', id }            (another calc field)
//                       | { kind:'param', measure, datatype }
//                       | null
//   calc(id)           -> { kind:'measure'|'column', ref, table, column, datatype, ast, paramDependent }
//   addressing()       -> [{table, column}]  table-calc addressing dims, or null
//   pickHome(tables[]) -> the table to iterate (the many/fact side)

const STR_FNS = new Set(['LEFT', 'RIGHT', 'MID', 'UPPER', 'LOWER', 'TRIM', 'LTRIM', 'RTRIM', 'REPLACE', 'STR', 'DATENAME', 'SPACE', 'CHAR', 'SPLIT', 'USERNAME', 'FULLNAME']);
const NUM_FNS = new Set(['LEN', 'FIND', 'ABS', 'ROUND', 'CEILING', 'FLOOR', 'POWER', 'SQRT', 'EXP', 'LN', 'LOG', 'SIGN', 'DIV', 'INT', 'FLOAT', 'YEAR', 'MONTH', 'DAY', 'QUARTER', 'WEEK', 'DATEPART', 'DATEDIFF', 'ASCII', 'ZN', 'PI', 'SQUARE', 'MOD']);
const DATE_FNS = new Set(['TODAY', 'NOW', 'DATE', 'DATETIME', 'DATETRUNC', 'DATEADD', 'MAKEDATE', 'MAKEDATETIME']);
const BOOL_FNS = new Set(['CONTAINS', 'STARTSWITH', 'ENDSWITH', 'ISNULL', 'ISDATE', 'ISMEMBEROF']);

const UNIT = { year: 'YEAR', quarter: 'QUARTER', month: 'MONTH', week: 'WEEK', day: 'DAY', hour: 'HOUR', minute: 'MINUTE', second: 'SECOND', dayofyear: 'DAY', weekday: 'DAY' };

export class Emitter {
  constructor(ctx) {
    this.ctx = ctx;
    this.warnings = [];
    this.vars = 0;
  }

  warn(msg) { if (!this.warnings.includes(msg)) this.warnings.push(msg); }
  gap(msg) { throw new TranslationGap(msg); }

  // tables referenced (at row level) by an expression — used to pick the iterator table
  tablesOf(node) {
    const out = new Set();
    walk(node, (n) => {
      if (n.t === 'field' && n.ds !== 'Parameters') {
        const r = this.ctx.resolve(n.name, n.ds);
        if (r?.kind === 'column') out.add(r.table);
        else if (r?.kind === 'calc') {
          const c = this.ctx.calc(r.id);
          if (c?.kind === 'column' && c.table) out.add(c.table);
        }
      }
    });
    return [...out];
  }

  typeOf(node) {
    if (!node) return 'unknown';
    switch (node.t) {
      case 'str': return 'string';
      case 'num': return 'number';
      case 'bool': return 'bool';
      case 'date': return 'date';
      case 'field': {
        const r = this.ctx.resolve(node.name, node.ds);
        const dt = r?.kind === 'calc' ? this.ctx.calc(r.id)?.datatype : r?.datatype;
        return dt === 'string' ? 'string' : dt === 'boolean' ? 'bool' : (dt === 'date' || dt === 'datetime') ? 'date' : dt ? 'number' : 'unknown';
      }
      case 'call':
        if (STR_FNS.has(node.fn)) return 'string';
        if (NUM_FNS.has(node.fn)) return 'number';
        if (DATE_FNS.has(node.fn)) return 'date';
        if (BOOL_FNS.has(node.fn)) return 'bool';
        if (['IFNULL', 'IIF', 'MIN', 'MAX', 'ATTR'].includes(node.fn)) return this.typeOf(node.args[node.fn === 'IIF' ? 1 : 0]);
        if (AGG_FNS[node.fn]) return 'number';
        return 'unknown';
      case 'bin':
        if (['AND', 'OR', '=', '<>', '<', '>', '<=', '>='].includes(node.op)) return 'bool';
        if (node.op === '+') return this.typeOf(node.l) === 'string' || this.typeOf(node.r) === 'string' ? 'string' : this.typeOf(node.l) === 'date' ? 'date' : 'number';
        if (node.op === '-' && this.typeOf(node.l) === 'date') return this.typeOf(node.r) === 'date' ? 'number' : 'date';
        return 'number';
      case 'un': return node.op === 'NOT' ? 'bool' : 'number';
      case 'in': return 'bool';
      case 'if': return this.typeOf(node.branches[0][1]);
      case 'case': return this.typeOf(node.whens[0]?.[1]);
      case 'lod': return this.typeOf(node.expr);
      default: return 'unknown';
    }
  }

  // env: { mode: 'row'|'agg', home: table|null }
  emit(node, env) {
    const E = (n, e = env) => this.emit(n, e);
    switch (node.t) {
      case 'num': return node.v.startsWith('.') ? `0${node.v}` : node.v;
      case 'str': return daxStr(node.v);
      case 'bool': return node.v ? 'TRUE()' : 'FALSE()';
      case 'null': return 'BLANK()';
      case 'date': {
        const m = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?/.exec(node.v.trim());
        if (!m) this.gap(`date literal #${node.v}# not in ISO form`);
        const d = `DATE(${+m[1]}, ${+m[2]}, ${+m[3]})`;
        return m[4] ? `(${d} + TIME(${+m[4]}, ${+m[5]}, ${+(m[6] || 0)}))` : d;
      }
      case 'field': return this.emitField(node, env);
      case 'un':
        if (node.op === 'NOT') return `NOT(${E(node.e)})`;
        return `-(${E(node.e)})`;
      case 'bin': return this.emitBin(node, env);
      case 'in': return `${E(node.e)} IN {${node.list.map((x) => E(x)).join(', ')}}`;
      case 'if': {
        let out = node.else ? E(node.else) : 'BLANK()';
        for (let k = node.branches.length - 1; k >= 0; k--) {
          const [c, v] = node.branches[k];
          out = `IF(${E(c)}, ${E(v)}, ${out})`;
        }
        return out;
      }
      case 'case': {
        const parts = [E(node.subject)];
        for (const [vals, r] of node.whens) for (const v of vals) parts.push(E(v), E(r));
        if (node.else) parts.push(E(node.else));
        return `SWITCH(${parts.join(', ')})`;
      }
      case 'lod': return this.emitLod(node, env, null);
      case 'call': return this.emitCall(node, env);
      default: this.gap(`unsupported expression node ${node.t}`);
    }
  }

  colRef(r, env) {
    if (env.mode === 'row') {
      if (env.home && r.table !== env.home) {
        this.warn(`cross-table reference to ${daxCol(r.table, r.column)} uses RELATED() — valid only when '${env.home}' is on the many side of the relationship`);
        return `RELATED(${daxCol(r.table, r.column)})`;
      }
      return daxCol(r.table, r.column);
    }
    this.warn(`non-aggregated field ${daxCol(r.table, r.column)} in an aggregate calc was wrapped in SELECTEDVALUE()`);
    return `SELECTEDVALUE(${daxCol(r.table, r.column)})`;
  }

  emitField(node, env) {
    const r = this.ctx.resolve(node.name, node.ds);
    if (!r) this.gap(`unresolved field [${node.ds ? node.ds + '].[' : ''}${node.name}]`);
    if (r.kind === 'param') return daxMeasure(r.measure);
    if (r.kind === 'column') return this.colRef(r, env);
    const c = this.ctx.calc(r.id);
    if (!c) this.gap(`calc [${node.name}] could not be translated`);
    if (c.kind === 'measure') return daxMeasure(c.ref);
    // row-level calc
    if (env.mode === 'row' && c.paramDependent && c.ast) {
      // keep parameter-driven logic live inside iterators instead of the refresh-time column value
      return `(${this.emit(c.ast, { mode: 'row', home: env.home || c.table })})`;
    }
    return this.colRef({ table: c.table, column: c.column }, env);
  }

  emitBin(node, env) {
    // Tableau's parentheses are gone from the AST: put them back where DAX precedence needs them
    // (a * (1 - b) must not become a * 1 - b)
    const PREC = { OR: 1, AND: 2, '=': 3, '==': 3, '<>': 3, '!=': 3, '<': 3, '<=': 3, '>': 3, '>=': 3, '+': 4, '-': 4, '*': 5, '/': 5, '%': 5 };
    const prec = (n) => (n?.t === 'bin' ? PREC[n.op] ?? 0 : 9);
    const wrap = (child, s, right) => (child?.t === 'bin' && (prec(child) < prec(node) || (right && prec(child) === prec(node) && ['-', '/', '%'].includes(node.op))) && !/^\(.*\)$/.test(s) ? `(${s})` : s);
    const L = wrap(node.l, this.emit(node.l, env), false);
    const R = wrap(node.r, this.emit(node.r, env), true);
    switch (node.op) {
      case 'AND': return `(${L} && ${R})`;
      case 'OR': return `(${L} || ${R})`;
      case '+':
        if (this.typeOf(node.l) === 'string' || this.typeOf(node.r) === 'string') return `${L} & ${R}`;
        return `${L} + ${R}`;
      case '-': return `${L} - ${R}`;
      case '*': return `${L} * ${R}`;
      case '/': return `DIVIDE(${L}, ${R})`;
      case '%': return `MOD(${L}, ${R})`;
      default: return `${L} ${node.op} ${R}`;
    }
  }

  dimRefs(dims) {
    return dims.map((d) => {
      if (d.t !== 'field') this.gap('LOD dimension is an expression, not a field');
      const r = this.ctx.resolve(d.name, d.ds);
      if (r?.kind === 'column') return r;
      if (r?.kind === 'calc') {
        const c = this.ctx.calc(r.id);
        if (c?.kind === 'column') return { table: c.table, column: c.column };
      }
      return this.gap(`LOD dimension [${d.name}] is not a column`);
    });
  }

  dimTable(dims, home) {
    if (dims.length === 1) return `VALUES(${daxCol(dims[0].table, dims[0].column)})`;
    return `SUMMARIZE(${daxTable(home)}, ${dims.map((d) => daxCol(d.table, d.column)).join(', ')})`;
  }

  // outerAgg: Tableau aggregate wrapping the LOD (e.g. SUM({FIXED ...})) or null
  emitLod(node, env, outerAgg) {
    const inner = this.emit(node.expr, { mode: 'agg', home: null });
    const home = this.ctx.pickHome(this.tablesOf(node.expr)) || this.ctx.pickHome(this.tablesOf({ t: 'lod', dims: node.dims, expr: { t: 'null' } }));
    if (!home) this.gap('LOD expression references no table');
    const dims = this.dimRefs(node.dims);
    const dimCols = dims.map((d) => daxCol(d.table, d.column)).join(', ');

    if (node.kind === 'FIXED') {
      const scoped = dims.length ? `CALCULATE(${inner}, ALLEXCEPT(${daxTable(home)}, ${dimCols}))` : `CALCULATE(${inner}, ALL(${daxTable(home)}))`;
      this.warn('FIXED LOD -> CALCULATE/ALLEXCEPT: matches Tableau except that context filters and filters on non-related tables behave differently; verify with parity');
      if (outerAgg) {
        const [, iter] = AGG_FNS[outerAgg];
        if (!iter) this.gap(`${outerAgg} over a FIXED LOD has no DAX iterator`);
        if (!dims.length) return scoped;
        return `${iter}(${this.dimTable(dims, home)}, ${scoped})`;
      }
      return scoped;
    }
    if (node.kind === 'INCLUDE') {
      if (!dims.length) return inner;
      const agg = outerAgg || 'SUM';
      if (!outerAgg) this.warn('INCLUDE LOD used without an outer aggregate: assumed SUM at the visual level');
      const [, iter] = AGG_FNS[agg];
      if (!iter) this.gap(`${agg} over an INCLUDE LOD has no DAX iterator`);
      return `${iter}(${this.dimTable(dims, home)}, CALCULATE(${inner}))`;
    }
    // EXCLUDE
    if (outerAgg && !['MIN', 'MAX', 'AVG', 'ATTR'].includes(outerAgg)) this.warn(`${outerAgg} over an EXCLUDE LOD was emitted as the EXCLUDE value itself; verify with parity`);
    return dims.length ? `CALCULATE(${inner}, REMOVEFILTERS(${dimCols}))` : inner;
  }

  emitAgg(node, env) {
    const fn = node.fn;
    const [plain, iter] = AGG_FNS[fn];
    const arg = node.args[0];
    if (!arg) {
      this.gap(`${fn}() with no argument`);
    }
    if (arg.t === 'lod') return this.emitLod(arg, env, fn);
    if (plain === null) this.gap(`${fn}() has no DAX equivalent here`);

    // bare column (or row-level calc column) -> plain aggregate
    if (arg.t === 'field' && arg.ds !== 'Parameters') {
      const r = this.ctx.resolve(arg.name, arg.ds);
      let col = null;
      if (r?.kind === 'column') col = r;
      else if (r?.kind === 'calc') {
        const c = this.ctx.calc(r.id);
        if (c?.kind === 'column' && !c.paramDependent) col = { table: c.table, column: c.column };
        if (c?.kind === 'measure') { this.warn(`${fn}() over an aggregate calc [${arg.name}] — Tableau rejects nested aggregates; emitted the inner measure`); return daxMeasure(c.ref); }
      }
      if (col) {
        if (fn === 'COUNT' && this.typeOf(arg) !== 'number') return `COUNTA(${daxCol(col.table, col.column)})`;
        return `${plain}(${daxCol(col.table, col.column)})`;
      }
    }
    const home = this.ctx.pickHome(this.tablesOf(arg));
    if (!home) {
      // constant expression, e.g. SUM(1)
      if (fn === 'SUM') { const h = this.ctx.pickHome([]); if (h) return `SUMX(${daxTable(h)}, ${this.emit(arg, { mode: 'row', home: h })})`; }
      this.gap(`${fn}() over an expression that references no table`);
    }
    const rowExpr = this.emit(arg, { mode: 'row', home });
    if (fn === 'COUNTD') return `COUNTROWS(DISTINCT(SELECTCOLUMNS(${daxTable(home)}, "@v", ${rowExpr})))`;
    if (fn === 'ATTR') this.gap('ATTR() over an expression');
    return `${iter}(${daxTable(home)}, ${rowExpr})`;
  }

  addressingDims() {
    const a = this.ctx.addressing && this.ctx.addressing();
    if (!a || !a.length) this.gap('table calculation has no worksheet addressing to translate against (the calc is not on any sheet with dimensions)');
    return a;
  }

  emitTableCalc(node, env) {
    const fn = node.fn;
    const dims = this.addressingDims();
    const cols = dims.map((d) => daxCol(d.table, d.column)).join(', ');
    const tables = [...new Set(dims.map((d) => d.table))];
    const part = tables.length === 1 ? `ALLSELECTED(${cols})` : this.gap('table-calc addressing spans several tables');
    const order = `ORDERBY(${dims.map((d) => `${daxCol(d.table, d.column)}, ASC`).join(', ')})`;
    const A = (k) => this.emit(node.args[k], { mode: 'agg', home: null });
    const num = (k, dflt) => {
      const a = node.args[k];
      if (!a) return dflt;
      if (a.t === 'num') return Number(a.v);
      if (a.t === 'un' && a.op === '-' && a.e.t === 'num') return -Number(a.e.v);
      if (a.t === 'call' && (a.fn === 'FIRST' || a.fn === 'LAST')) return a.fn;
      return this.gap(`${fn}() offset must be a literal number`);
    };
    this.warn(`table calc ${fn}() addressed along ${cols} (Tableau "compute using" taken from the worksheet); verify with parity`);

    const winAgg = { SUM: 'SUMX', AVG: 'AVERAGEX', MIN: 'MINX', MAX: 'MAXX', COUNT: 'COUNTX', MEDIAN: 'MEDIANX', STDEV: 'STDEVX.S', STDEVP: 'STDEVX.P', VAR: 'VARX.S', VARP: 'VARX.P' };
    const winBound = (v, start) => {
      if (v === undefined) return start ? '1, ABS' : '-1, ABS';
      if (v === 'FIRST') return '1, ABS';
      if (v === 'LAST') return '-1, ABS';
      return `${v}, REL`;
    };

    if (fn.startsWith('RANK')) {
      if (fn === 'RANK_MODIFIED' || fn === 'RANK_PERCENTILE') this.gap(`${fn}() has no DAX equivalent`);
      const dirArg = node.args[1];
      const dir = dirArg && dirArg.t === 'str' && dirArg.v.toLowerCase() === 'asc' ? 'ASC' : 'DESC';
      if (fn === 'RANK_UNIQUE') this.warn('RANK_UNIQUE -> RANKX Skip: ties are not broken as in Tableau');
      return `RANKX(${part}, CALCULATE(${A(0)}), , ${dir}, ${fn === 'RANK_DENSE' ? 'Dense' : 'Skip'})`;
    }
    if (fn.startsWith('RUNNING_')) {
      const agg = fn.slice(8);
      return `${winAgg[agg]}(WINDOW(1, ABS, 0, REL, ${part}, ${order}), CALCULATE(${A(0)}))`;
    }
    if (fn.startsWith('WINDOW_')) {
      const agg = fn.slice(7);
      if (!winAgg[agg]) this.gap(`${fn}() has no DAX equivalent`);
      const s = num(1, undefined); const e = num(2, undefined);
      if (s === undefined && e === undefined) return `${winAgg[agg]}(${part}, CALCULATE(${A(0)}))`;
      return `${winAgg[agg]}(WINDOW(${winBound(s, true)}, ${winBound(e, false)}, ${part}, ${order}), CALCULATE(${A(0)}))`;
    }
    switch (fn) {
      case 'TOTAL': return `CALCULATE(${A(0)}, ${part})`;
      case 'LOOKUP': {
        const k = num(1, 0);
        if (k === 0) return A(0);
        return `CALCULATE(${A(0)}, OFFSET(${k}, ${part}, ${order}))`;
      }
      case 'INDEX': return `ROWNUMBER(${part}, ${order})`;
      case 'FIRST': return `1 - ROWNUMBER(${part}, ${order})`;
      case 'LAST': return `COUNTROWS(${part}) - ROWNUMBER(${part}, ${order})`;
      case 'SIZE': return `COUNTROWS(${part})`;
      default: return this.gap(`${fn}() has no DAX equivalent`);
    }
  }

  emitCall(node, env) {
    const fn = node.fn;
    const a = node.args;
    const E = (k) => this.emit(a[k], env);
    const unitOf = (k) => {
      const u = a[k];
      if (!u || u.t !== 'str') this.gap(`${fn}() date part must be a literal`);
      const v = u.v.toLowerCase();
      if (v.startsWith('iso')) this.gap(`${fn}('${v}') ISO date parts are not supported`);
      return v;
    };

    if (TABLE_CALC_FNS.has(fn)) {
      if (fn.startsWith('SCRIPT_')) this.gap(`${fn}() (analytics extension) cannot run in Power BI`);
      return this.emitTableCalc(node, env);
    }
    if (AGG_FNS[fn] && !isMinMax2(node)) return this.emitAgg(node, env);

    switch (fn) {
      // logic / nulls
      case 'IIF': return `IF(${E(0)}, ${E(1)}, ${a[2] ? E(2) : 'BLANK()'})`;
      case 'IFNULL': return `COALESCE(${E(0)}, ${E(1)})`;
      case 'ZN': return `COALESCE(${E(0)}, 0)`;
      case 'ISNULL': return `ISBLANK(${E(0)})`;
      case 'MIN': return `MIN(${E(0)}, ${E(1)})`;
      case 'MAX': return `MAX(${E(0)}, ${E(1)})`;
      // strings
      case 'LEFT': return `LEFT(${E(0)}, ${E(1)})`;
      case 'RIGHT': return `RIGHT(${E(0)}, ${E(1)})`;
      case 'MID': return a[2] ? `MID(${E(0)}, ${E(1)}, ${E(2)})` : `MID(${E(0)}, ${E(1)}, LEN(${E(0)}))`;
      case 'LEN': return `LEN(${E(0)})`;
      case 'UPPER': return `UPPER(${E(0)})`;
      case 'LOWER': return `LOWER(${E(0)})`;
      case 'TRIM': return `TRIM(${E(0)})`;
      case 'LTRIM': case 'RTRIM':
        this.warn(`${fn}() -> TRIM(): DAX TRIM also collapses inner repeated spaces`);
        return `TRIM(${E(0)})`;
      case 'CONTAINS': return `CONTAINSSTRINGEXACT(${E(0)}, ${E(1)})`;
      case 'STARTSWITH': return `LEFT(${E(0)}, LEN(${E(1)})) = ${E(1)}`;
      case 'ENDSWITH': return `RIGHT(${E(0)}, LEN(${E(1)})) = ${E(1)}`;
      case 'REPLACE': return `SUBSTITUTE(${E(0)}, ${E(1)}, ${E(2)})`;
      case 'FIND': return `FIND(${E(1)}, ${E(0)}, ${a[2] ? E(2) : 1}, 0)`;
      case 'SPACE': return `REPT(" ", ${E(0)})`;
      case 'ASCII': return `UNICODE(${E(0)})`;
      case 'CHAR': return `UNICHAR(${E(0)})`;
      case 'STR': return `(${E(0)} & "")`;
      case 'SPLIT': {
        const n = a[2];
        if (!n || n.t !== 'num' || Number(n.v) < 1) this.gap('SPLIT() with a negative or non-literal token index');
        return `PATHITEM(SUBSTITUTE(${E(0)}, ${E(1)}, "|"), ${n.v})`;
      }
      // numbers
      case 'ABS': case 'SQRT': case 'EXP': case 'LN': case 'SIGN': case 'PI':
        return `${fn}(${a.map((_, k) => E(k)).join(', ')})`;
      case 'SQUARE': return `POWER(${E(0)}, 2)`;
      case 'POWER': return `POWER(${E(0)}, ${E(1)})`;
      case 'ROUND': return `ROUND(${E(0)}, ${a[1] ? E(1) : 0})`;
      case 'CEILING': return `CEILING(${E(0)}, 1)`;
      case 'FLOOR': return `FLOOR(${E(0)}, 1)`;
      case 'LOG': return `LOG(${E(0)}, ${a[1] ? E(1) : 10})`;
      case 'DIV': return `QUOTIENT(${E(0)}, ${E(1)})`;
      case 'INT': return this.typeOf(a[0]) === 'string' ? `TRUNC(VALUE(${E(0)}))` : `TRUNC(${E(0)})`;
      case 'FLOAT': return this.typeOf(a[0]) === 'string' ? `VALUE(${E(0)})` : `(${E(0)} * 1.0)`;
      // dates
      case 'TODAY': return 'TODAY()';
      case 'NOW': return 'NOW()';
      case 'YEAR': case 'MONTH': case 'DAY': case 'QUARTER': return `${fn}(${E(0)})`;
      case 'WEEK': return `WEEKNUM(${E(0)}, 1)`;
      case 'MAKEDATE': return `DATE(${E(0)}, ${E(1)}, ${E(2)})`;
      case 'MAKEDATETIME': return `(${E(0)} + ${E(1)})`;
      case 'DATE':
        if (this.typeOf(a[0]) === 'string') return `DATEVALUE(${E(0)})`;
        return `DATE(YEAR(${E(0)}), MONTH(${E(0)}), DAY(${E(0)}))`;
      case 'DATETIME':
        if (this.typeOf(a[0]) === 'string') return `(DATEVALUE(${E(0)}) + TIMEVALUE(${E(0)}))`;
        return E(0);
      case 'DATEPART': {
        const u = unitOf(0); const d = E(1);
        switch (u) {
          case 'year': return `YEAR(${d})`;
          case 'quarter': return `QUARTER(${d})`;
          case 'month': return `MONTH(${d})`;
          case 'week': return `WEEKNUM(${d}, 1)`;
          case 'day': return `DAY(${d})`;
          case 'weekday': return `WEEKDAY(${d}, 1)`;
          case 'dayofyear': return `DATEDIFF(DATE(YEAR(${d}), 1, 1), ${d}, DAY) + 1`;
          case 'hour': return `HOUR(${d})`;
          case 'minute': return `MINUTE(${d})`;
          case 'second': return `SECOND(${d})`;
          default: return this.gap(`DATEPART('${u}')`);
        }
      }
      case 'DATENAME': {
        const u = unitOf(0); const d = E(1);
        const fmt = { year: 'yyyy', month: 'MMMM', weekday: 'dddd', day: 'd', quarter: null };
        if (u === 'quarter') return `"Q" & QUARTER(${d})`;
        if (!fmt[u]) return this.gap(`DATENAME('${u}')`);
        return `FORMAT(${d}, "${fmt[u]}")`;
      }
      case 'DATETRUNC': {
        const u = unitOf(0); const d = E(1);
        if (a[2]) this.warn('DATETRUNC start-of-week argument ignored: weeks start on Sunday');
        switch (u) {
          case 'year': return `DATE(YEAR(${d}), 1, 1)`;
          case 'quarter': return `DATE(YEAR(${d}), (QUARTER(${d}) - 1) * 3 + 1, 1)`;
          case 'month': return `DATE(YEAR(${d}), MONTH(${d}), 1)`;
          case 'week': return `(DATE(YEAR(${d}), MONTH(${d}), DAY(${d})) - WEEKDAY(${d}, 1) + 1)`;
          case 'day': return `DATE(YEAR(${d}), MONTH(${d}), DAY(${d}))`;
          default: return this.gap(`DATETRUNC('${u}')`);
        }
      }
      case 'DATEADD': {
        const u = unitOf(0); const n = E(1); const d = E(2);
        switch (u) {
          case 'year': return `EDATE(${d}, 12 * (${n}))`;
          case 'quarter': return `EDATE(${d}, 3 * (${n}))`;
          case 'month': return `EDATE(${d}, ${n})`;
          case 'week': return `(${d} + 7 * (${n}))`;
          case 'day': case 'weekday': case 'dayofyear': return `(${d} + ${n})`;
          case 'hour': return `(${d} + (${n}) / 24)`;
          case 'minute': return `(${d} + (${n}) / 1440)`;
          case 'second': return `(${d} + (${n}) / 86400)`;
          default: return this.gap(`DATEADD('${u}')`);
        }
      }
      case 'DATEDIFF': {
        const u = unitOf(0);
        if (!UNIT[u]) this.gap(`DATEDIFF('${u}')`);
        if (u === 'week') this.warn('DATEDIFF week: DAX counts 7-day intervals, Tableau counts week boundaries crossed');
        if (a[3]) this.warn('DATEDIFF start-of-week argument ignored');
        return `DATEDIFF(${E(1)}, ${E(2)}, ${UNIT[u]})`;
      }
      case 'USERNAME':
        this.warn('USERNAME() -> USERPRINCIPALNAME(): returns the UPN (email), not the Tableau username');
        return 'USERPRINCIPALNAME()';
      default:
        return this.gap(`function ${fn}() has no DAX mapping`);
    }
  }
}

// Translate one formula. Returns { kind, dax, warnings } or throws TranslationGap.
export function translate(ast, ctx, { kind, home }) {
  const em = new Emitter(ctx);
  const dax = em.emit(ast, kind === 'measure' ? { mode: 'agg', home: null } : { mode: 'row', home });
  return { dax, warnings: em.warnings, type: em.typeOf(ast) };
}
