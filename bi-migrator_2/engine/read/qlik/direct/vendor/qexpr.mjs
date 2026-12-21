// Qlik expression (chart / master item / LOAD field) -> DAX.
//
// tokenize -> parse (AST incl. set analysis, TOTAL/DISTINCT qualifiers) -> emit.
// No faithful equivalent -> TranslationGap (caller writes a BLANK() placeholder
// and reports the gap). Close-but-different semantics -> warning.

import { daxTable, daxCol, daxMeasure, daxStr, TranslationGap } from '../../../../lib/powerbi/daxfmt.mjs';

export { TranslationGap };

// ------------------------------------------------------------------ tokenizer

const KW = new Set(['AND', 'OR', 'NOT', 'XOR', 'LIKE', 'DISTINCT', 'NODISTINCT', 'TOTAL', 'ALL']);

export function tokenize(src) {
  const toks = [];
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    if (/\s/.test(c)) { i++; continue; }
    if (c === '/' && src[i + 1] === '/') { while (i < n && src[i] !== '\n') i++; continue; }
    if (c === '/' && src[i + 1] === '*') { const e = src.indexOf('*/', i + 2); i = e < 0 ? n : e + 2; continue; }
    if (c === "'") {
      let j = i + 1; let s = '';
      while (j < n) { if (src[j] === "'") { if (src[j + 1] === "'") { s += "'"; j += 2; continue; } break; } s += src[j++]; }
      toks.push({ t: 'str', v: s }); i = j + 1; continue;
    }
    if (c === '"' || c === '[' || c === '`') {
      const close = c === '[' ? ']' : c;
      let j = i + 1; let s = '';
      while (j < n) { if (src[j] === close) { if (close === ']' && src[j + 1] === ']') { s += ']'; j += 2; continue; } break; } s += src[j++]; }
      toks.push({ t: 'field', v: s }); i = j + 1; continue;
    }
    if (c === '{') { // set expression: capture balanced text
      let j = i + 1; let depth = 1; let q = null;
      for (; j < n && depth; j++) {
        const d = src[j];
        if (q) { if (d === q) q = null; continue; }
        if (d === "'" || d === '"') q = d;
        else if (d === '{') depth++;
        else if (d === '}') depth--;
      }
      toks.push({ t: 'set', v: src.slice(i + 1, j - 1) }); i = j; continue;
    }
    if (c === '$' && src[i + 1] === '(' && src[i + 2] === '=') { // $(=expr) dollar expansion
      let j = i + 2; let depth = 1;
      for (; j < n && depth; j++) { if (src[j] === '(') depth++; else if (src[j] === ')') depth--; }
      toks.push({ t: 'dollar', v: src.slice(i + 3, j - 1) }); i = j; continue;
    }
    if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(src[i + 1] || ''))) {
      const m = /^[0-9]*\.?[0-9]+(?:[eE][+-]?[0-9]+)?/.exec(src.slice(i));
      toks.push({ t: 'num', v: m[0] }); i += m[0].length; continue;
    }
    if (/[A-Za-z_À-￿]/.test(c)) {
      const m = /^[A-Za-z_À-￿][\w.$#À-￿]*/.exec(src.slice(i));
      let w = m[0];
      if (w.endsWith('#') && src[i + w.length] === '(') { /* Num#( / Date#( */ }
      const up = w.toUpperCase();
      toks.push(KW.has(up) ? { t: 'kw', v: up } : { t: 'id', v: w }); i += w.length; continue;
    }
    const two = src.slice(i, i + 2);
    if (['<=', '>=', '<>'].includes(two)) { toks.push({ t: 'op', v: two }); i += 2; continue; }
    if ('+-*/&=<>(),'.includes(c)) { toks.push({ t: 'op', v: c }); i++; continue; }
    throw new TranslationGap(`unexpected character '${c}' in expression`);
  }
  return toks;
}

// ------------------------------------------------------------------ parser

export function parseExpr(src) {
  src = String(src ?? '').trim().replace(/^=/, '');
  const toks = tokenize(src);
  let p = 0;
  const isOp = (v) => toks[p]?.t === 'op' && toks[p].v === v;
  const isKw = (v) => toks[p]?.t === 'kw' && toks[p].v === v;
  const expect = (v) => { if (!isOp(v)) throw new TranslationGap(`expected '${v}'`); p++; };

  const or = () => { let l = and(); while (isKw('OR') || isKw('XOR')) { const op = toks[p++].v; l = { t: 'bin', op, l, r: and() }; } return l; };
  const and = () => { let l = not(); while (isKw('AND')) { p++; l = { t: 'bin', op: 'AND', l, r: not() }; } return l; };
  const not = () => { if (isKw('NOT')) { p++; return { t: 'un', op: 'NOT', e: not() }; } return cmp(); };
  const cmp = () => {
    let l = cat();
    while (toks[p] && ((toks[p].t === 'op' && ['=', '<>', '<', '>', '<=', '>='].includes(toks[p].v)) || isKw('LIKE'))) {
      const op = toks[p++].v; l = { t: 'bin', op, l, r: cat() };
    }
    return l;
  };
  const cat = () => { let l = add(); while (isOp('&')) { p++; l = { t: 'bin', op: '&', l, r: add() }; } return l; };
  const add = () => { let l = mul(); while (isOp('+') || isOp('-')) { const op = toks[p++].v; l = { t: 'bin', op, l, r: mul() }; } return l; };
  const mul = () => { let l = un(); while (isOp('*') || isOp('/')) { const op = toks[p++].v; l = { t: 'bin', op, l, r: un() }; } return l; };
  const un = () => { if (isOp('-')) { p++; return { t: 'un', op: '-', e: un() }; } if (isOp('+')) { p++; return un(); } return prim(); };
  const prim = () => {
    const t = toks[p];
    if (!t) throw new TranslationGap('unexpected end of expression');
    if (t.t === 'num') { p++; return { t: 'num', v: t.v }; }
    if (t.t === 'str') { p++; return { t: 'str', v: t.v }; }
    if (t.t === 'field') { p++; return { t: 'field', name: t.v }; }
    if (t.t === 'dollar') { p++; return { t: 'dollar', src: t.v }; }
    if (t.t === 'op' && t.v === '(') { p++; const e = or(); expect(')'); return e; }
    if (t.t === 'id') {
      p++;
      if (!isOp('(')) return { t: 'field', name: t.v };
      p++;
      const call = { t: 'call', fn: t.v.toUpperCase(), args: [] };
      if (toks[p]?.t === 'set') call.set = toks[p++].v;
      for (;;) {
        if (isKw('DISTINCT')) { p++; call.distinct = true; continue; }
        if (isKw('NODISTINCT') || isKw('ALL')) { p++; continue; }
        if (isKw('TOTAL')) {
          p++; call.total = [];
          if (isOp('<')) {
            p++;
            while (!isOp('>')) {
              const f = toks[p++];
              if (!f) throw new TranslationGap('unterminated TOTAL <...>');
              if (f.t === 'id' || f.t === 'field') call.total.push(f.v);
            }
            p++;
          }
          continue;
        }
        break;
      }
      if (!isOp(')')) { call.args.push(or()); while (isOp(',')) { p++; call.args.push(or()); } }
      expect(')');
      return call;
    }
    throw new TranslationGap(`unexpected token '${t.v}'`);
  };
  const ast = or();
  if (p < toks.length) throw new TranslationGap(`unexpected '${toks[p].v}' after expression`);
  return ast;
}

// ------------------------------------------------------------------ classification

export const AGG = {
  SUM: ['SUM', 'SUMX'], AVG: ['AVERAGE', 'AVERAGEX'], MIN: ['MIN', 'MINX'], MAX: ['MAX', 'MAXX'],
  COUNT: ['COUNTA', 'COUNTX'], MEDIAN: ['MEDIAN', 'MEDIANX'], STDEV: ['STDEV.S', 'STDEVX.S'],
  ONLY: ['SELECTEDVALUE', null], FRACTILE: ['PERCENTILE.INC', 'PERCENTILEX.INC'], CONCAT: [null, 'CONCATENATEX'],
  NULLCOUNT: ['COUNTBLANK', null], MINSTRING: [null, null], MAXSTRING: [null, null], MODE: [null, null],
  FIRSTSORTEDVALUE: [null, null], SUMIF: [null, null],
};
export const CHART_FNS = new Set(['ABOVE', 'BELOW', 'BEFORE', 'AFTER', 'TOP', 'BOTTOM', 'FIRST', 'LAST', 'ROWNO', 'NOOFROWS', 'RANK', 'HRANK', 'COLUMN', 'COLUMNNO', 'NOOFCOLUMNS', 'DIMENSIONALITY', 'SECONDARYDIMENSIONALITY']);

export function walk(n, fn) {
  if (!n || typeof n !== 'object') return;
  fn(n);
  if (n.t === 'bin') { walk(n.l, fn); walk(n.r, fn); }
  else if (n.t === 'un') walk(n.e, fn);
  else if (n.t === 'call') n.args.forEach((a) => walk(a, fn));
}

export function isAggregate(n, measureRef) {
  let agg = false;
  walk(n, (x) => {
    if (x.t === 'call' && (AGG[x.fn] || CHART_FNS.has(x.fn) || x.fn === 'AGGR' || x.fn.startsWith('GET'))) agg = true;
    if (x.t === 'field' && measureRef && measureRef(x.name)) agg = true;
    if (x.t === 'dollar') agg = true;
  });
  return agg;
}

// ------------------------------------------------------------------ emitter
//
// ctx:
//   resolve(name, use) -> { kind:'column', table, column, type } | { kind:'measure', name } | null
//                         use: 'agg' (aggregated: prefer the many/fact side), 'dim', 'row'
//   pickHome(tables[])  -> iterator table for row expressions inside aggregates
//   chart               -> { dims:[{table,column}], measures:[dax] } for chart-only functions
//   mapping(name)       -> { table, key, value } for ApplyMap

const UNIT_DATE = { YEAR: 'YEAR', MONTH: 'MONTH', DAY: 'DAY', HOUR: 'HOUR', MINUTE: 'MINUTE', SECOND: 'SECOND' };

export class Emitter {
  constructor(ctx) { this.ctx = ctx; this.warnings = []; this.vars = []; }
  warn(m) { if (!this.warnings.includes(m)) this.warnings.push(m); }
  gap(m) { throw new TranslationGap(m); }

  hoist(dax) {
    const name = `__v${this.vars.length + 1}`;
    this.vars.push(`VAR ${name} = ${dax}`);
    return name;
  }

  tablesOf(n) {
    const out = new Set();
    walk(n, (x) => { if (x.t === 'field') { const r = this.ctx.resolve(x.name, 'agg'); if (r?.kind === 'column') out.add(r.table); } });
    return [...out];
  }

  col(name, use) {
    const r = this.ctx.resolve(name, use);
    if (!r || r.kind !== 'column') this.gap(`field ${name} is not a model column`);
    return r;
  }

  emit(n, env) {
    const E = (x) => this.emit(x, env);
    switch (n.t) {
      case 'num': return n.v.startsWith('.') ? `0${n.v}` : n.v;
      case 'str': return daxStr(n.v);
      case 'dollar': {
        if (env.mode === 'row') this.gap('$(=...) dollar expansion in a row-level expression');
        const inner = this.emit(parseExpr(n.src), { mode: 'agg' });
        this.warn('$(=…) is evaluated once over the current selections -> CALCULATE(…, ALLSELECTED())');
        return this.hoist(`CALCULATE(${inner}, ALLSELECTED())`);
      }
      case 'field': {
        const r = this.ctx.resolve(n.name, env.mode === 'row' ? 'row' : 'dim');
        if (!r) this.gap(`unresolved field or measure [${n.name}]`);
        if (r.kind === 'measure') return daxMeasure(r.name);
        if (env.mode === 'row') {
          if (env.home && r.table !== env.home) {
            const rr = this.ctx.resolve(n.name, 'row', env.home);
            if (rr?.kind === 'column' && rr.table === env.home) return daxCol(rr.table, rr.column);
            this.warn(`cross-table field ${n.name} uses RELATED() — valid only from the many side`);
            return `RELATED(${daxCol(r.table, r.column)})`;
          }
          return daxCol(r.table, r.column);
        }
        this.warn(`field ${n.name} used outside an aggregation -> Only() / SELECTEDVALUE()`);
        return `SELECTEDVALUE(${daxCol(r.table, r.column)})`;
      }
      case 'un': return n.op === 'NOT' ? `NOT(${this.cond(n.e, env)})` : `-(${E(n.e)})`;
      case 'bin': {
        if (n.op === 'AND' || n.op === 'OR') return `(${this.cond(n.l, env)} ${n.op === 'AND' ? '&&' : '||'} ${this.cond(n.r, env)})`;
        // in text, Month()/WeekDay() are their names (Qlik duals), e.g. Year(d) & '-' & Month(d) = 2020-Nov
        if (n.op === '&') return `${this.textPart(n.l, env)} & ${this.textPart(n.r, env)}`;
        const L = E(n.l); const R = E(n.r);
        switch (n.op) {
          case 'XOR': return `(${L} <> ${R})`;
          case '&': return `${L} & ${R}`;
          case '/': return `DIVIDE(${L}, ${R})`;
          case 'LIKE': {
            if (n.r.t !== 'str') this.gap('LIKE with a non-literal pattern');
            return this.wildcard(L, n.r.v);
          }
          default: return `${L} ${n.op} ${R}`;
        }
      }
      case 'call': return this.call(n, env);
      default: return this.gap(`unsupported node ${n.t}`);
    }
  }

  textPart(n, env) {
    if (n.t === 'call' && n.args.length === 1 && n.fn === 'MONTH') return `FORMAT(${this.emit(n.args[0], env)}, "MMM")`;
    if (n.t === 'call' && n.args.length === 1 && n.fn === 'WEEKDAY') return `FORMAT(${this.emit(n.args[0], env)}, "ddd")`;
    return this.emit(n, env);
  }

  // a boolean-context operand: Match()/MixMatch() as a test is just membership
  cond(n, env) {
    if (n.t === 'call' && (n.fn === 'MATCH' || n.fn === 'MIXMATCH') && n.args.length > 1) {
      return `${this.emit(n.args[0], env)} IN {${n.args.slice(1).map((v) => this.emit(v, env)).join(', ')}}`;
    }
    return this.emit(n, env);
  }

  wildcard(L, pat) {
    const body = pat.replace(/^\*|\*$/g, '');
    if (/[*?]/.test(body)) this.gap(`wildcard pattern '${pat}'`);
    const s = daxStr(body);
    if (pat.startsWith('*') && pat.endsWith('*') && pat.length > 1) return `CONTAINSSTRING(${L}, ${s})`;
    if (pat.endsWith('*')) return `LEFT(${L}, ${body.length}) = ${s}`;
    if (pat.startsWith('*')) return `RIGHT(${L}, ${body.length}) = ${s}`;
    return `${L} = ${s}`;
  }

  // ---------------- set analysis -> CALCULATE filter arguments
  setFilters(raw) {
    raw = raw.trim();
    const m = /^([^<]*)(?:<([\s\S]*)>)?\s*$/.exec(raw);
    if (!m) this.gap(`set expression {${raw}}`);
    const ident = m[1].trim();
    const filters = [];
    if (ident === '1') filters.push('REMOVEFILTERS()');
    else if (ident !== '' && ident !== '$') this.gap(`set identifier '${ident}' (bookmarks, alternate states, set operators)`);
    if (!m[2]) return filters;
    for (const mod of splitSet(m[2], ',')) {
      const mm = /^\s*(\[[^\]]+\]|"[^"]+"|[\w.$#]+)\s*([-+*/]?=)\s*([\s\S]*)$/.exec(mod);
      if (!mm) this.gap(`set modifier '${mod.trim()}'`);
      const field = mm[1].replace(/^[["]|[\]"]$/g, '');
      const op = mm[2];
      const val = mm[3].trim();
      const c = this.col(field, 'dim');
      const colRef = daxCol(c.table, c.column);
      if (!val) { filters.push(`REMOVEFILTERS(${colRef})`); continue; }
      if (!val.startsWith('{') || !val.endsWith('}')) this.gap(`set modifier value '${val}' (P()/E()/field-to-field)`);
      const elems = splitSet(val.slice(1, -1), ',').map((e) => e.trim()).filter(Boolean);
      const lits = []; const conds = [];
      for (const e of elems) {
        if (/^'.*'$/.test(e)) lits.push(this.lit(e.slice(1, -1).replace(/''/g, "'"), c));
        else if (/^-?\d+(\.\d+)?$/.test(e)) lits.push(this.lit(e, c));
        else if (/^\$\(=/.test(e)) lits.push(this.emit({ t: 'dollar', src: e.slice(3, -1) }, { mode: 'agg' }));
        else if (/^".*"$/.test(e)) conds.push(this.search(e.slice(1, -1), colRef));
        else this.gap(`set element '${e}'`);
      }
      let cond;
      const inList = lits.length === 1 ? `${colRef} = ${lits[0]}` : lits.length ? `${colRef} IN {${lits.join(', ')}}` : null;
      cond = [inList, ...conds].filter(Boolean).join(' || ');
      if (!cond) { filters.push(`REMOVEFILTERS(${colRef})`); continue; }
      if (op === '=') filters.push(cond);
      else if (op === '-=') filters.push(`KEEPFILTERS(NOT (${cond}))`);
      else if (op === '*=') filters.push(`KEEPFILTERS(${cond})`);
      else this.gap(`set modifier operator '${op}' (union with the current selection)`);
    }
    return filters;
  }

  lit(v, col) {
    if (col.type === 'string') return daxStr(v);
    if (/^-?\d+(\.\d+)?$/.test(v)) return v;
    return daxStr(v);
  }

  search(s, colRef) {
    const r = /^\s*([<>]=?)\s*(-?\d+(?:\.\d+)?)\s*(?:([<>]=?)\s*(-?\d+(?:\.\d+)?))?\s*$/.exec(s);
    if (r) return `(${colRef} ${r[1]} ${r[2]}${r[3] ? ` && ${colRef} ${r[3]} ${r[4]}` : ''})`;
    if (s.startsWith('=')) this.gap(`advanced search "${s}" in set analysis`);
    return this.wildcard(colRef, s);
  }

  // ---------------- aggregates
  aggregate(n, env) {
    const [plain, iter] = AGG[n.fn];
    const arg = n.args[0];
    if (!arg) this.gap(`${n.fn}() without an argument`);
    let core;
    if (arg.t === 'call' && arg.fn === 'AGGR') {
      if (!iter) this.gap(`${n.fn}(Aggr(…))`);
      core = this.aggr(arg, iter);
    } else if (n.fn === 'FRACTILE') {
      const c = arg.t === 'field' && this.ctx.resolve(arg.name, 'agg');
      core = c?.kind === 'column' ? `PERCENTILE.INC(${daxCol(c.table, c.column)}, ${this.emit(n.args[1], { mode: 'agg' })})` : this.gap('Fractile over an expression');
    } else if (n.fn === 'CONCAT') {
      const c = arg.t === 'field' && this.ctx.resolve(arg.name, 'dim');
      if (c?.kind !== 'column') this.gap('Concat over an expression');
      const sep = n.args[1] ? this.emit(n.args[1], { mode: 'agg' }) : '""';
      core = `CONCATENATEX(VALUES(${daxCol(c.table, c.column)}), ${daxCol(c.table, c.column)}, ${sep})`;
    } else if (!plain && !iter) {
      this.gap(`${n.fn}() has no DAX mapping`);
    } else {
      const r = arg.t === 'field' ? this.ctx.resolve(arg.name, n.fn === 'ONLY' ? 'dim' : 'agg') : null;
      if (r?.kind === 'measure') { this.warn(`${n.fn}() over measure [${r.name}]: nested aggregation, emitted the measure`); core = daxMeasure(r.name); }
      else if (r?.kind === 'column') {
        const cr = daxCol(r.table, r.column);
        if (n.fn === 'COUNT' && n.distinct) core = `DISTINCTCOUNTNOBLANK(${cr})`;
        else if (n.distinct && n.fn === 'SUM') core = `SUMX(VALUES(${cr}), ${cr})`;
        else if (n.distinct && n.fn !== 'MIN' && n.fn !== 'MAX' && n.fn !== 'ONLY') this.gap(`${n.fn}(DISTINCT …)`);
        else core = `${plain}(${cr})`;
      } else {
        if (n.fn === 'ONLY') this.gap('Only() over an expression');
        const home = this.ctx.pickHome(this.tablesOf(arg));
        if (!home) this.gap(`${n.fn}() over an expression with no fields`);
        const row = this.emit(arg, { mode: 'row', home });
        if (n.fn === 'COUNT' && n.distinct) core = `COUNTROWS(DISTINCT(SELECTCOLUMNS(${daxTable(home)}, "@v", ${row})))`;
        else if (n.distinct) this.gap(`${n.fn}(DISTINCT expression)`);
        else core = `${iter}(${daxTable(home)}, ${row})`;
      }
    }
    const filters = [];
    if (n.total) {
      filters.push('ALLSELECTED()');
      for (const f of n.total) { const c = this.col(f, 'dim'); filters.push(`VALUES(${daxCol(c.table, c.column)})`); }
      this.warn('TOTAL -> CALCULATE(…, ALLSELECTED()) ignores the chart dimensions but keeps selections, as Qlik does');
    }
    if (n.set) filters.push(...this.setFilters(n.set));
    return filters.length ? `CALCULATE(${core}, ${filters.join(', ')})` : core;
  }

  aggr(n, iter) {
    const inner = this.emit(n.args[0], { mode: 'agg' });
    const dims = n.args.slice(1).map((d) => {
      if (d.t !== 'field') this.gap('Aggr() dimension is not a plain field');
      return this.col(d.name, 'dim');
    });
    if (!dims.length) this.gap('Aggr() without dimensions');
    const tbl = dims.length === 1 ? `VALUES(${daxCol(dims[0].table, dims[0].column)})`
      : `SUMMARIZE(${daxTable(this.ctx.pickHome(dims.map((d) => d.table)) || dims[0].table)}, ${dims.map((d) => daxCol(d.table, d.column)).join(', ')})`;
    return `${iter}(${tbl}, CALCULATE(${inner}))`;
  }

  // ---------------- chart inter-record functions
  chartPart() {
    const ch = this.ctx.chart;
    if (!ch?.dims?.length) this.gap('chart inter-record function (Above/Rank/RowNo…) outside a chart with dimensions');
    const tables = [...new Set(ch.dims.map((d) => d.table))];
    if (tables.length > 1) this.gap('chart function over dimensions from several tables');
    const cols = ch.dims.map((d) => daxCol(d.table, d.column));
    // a text axis with a sort-by column (e.g. month names) orders by the sort column, which must be in the relation
    const sortCols = ch.dims.map((d) => daxCol(d.table, d.sort || d.column));
    const rel = [...new Set([...cols, ...sortCols])];
    this.warn(`chart function addressed along ${cols.join(', ')} in ascending order (Qlik follows the chart's sort order); verify with parity`);
    return { part: `ALLSELECTED(${rel.join(', ')})`, order: `ORDERBY(${sortCols.map((c) => `${c}, ASC`).join(', ')})` };
  }

  range(n, env, aggX) {
    if (n.args.length === 1 && n.args[0].t === 'call' && ['ABOVE', 'BELOW'].includes(n.args[0].fn)) {
      const a = n.args[0];
      const { part, order } = this.chartPart();
      const e = this.emit(a.args[0], { mode: 'agg' });
      const off = a.args[1] ? Number(a.args[1].v ?? NaN) : 1;
      const cnt = a.args[2];
      if (a.fn === 'ABOVE' && off === 0 && cnt?.t === 'call' && cnt.fn === 'ROWNO') return `${aggX}(WINDOW(1, ABS, 0, REL, ${part}, ${order}), CALCULATE(${e}))`;
      const k = cnt?.t === 'num' ? Number(cnt.v) : NaN;
      if (!Number.isFinite(off) || !Number.isFinite(k)) this.gap(`Range function over ${a.fn}() with non-literal offset/count`);
      const [s, t] = a.fn === 'ABOVE' ? [-(off + k - 1), -off] : [off, off + k - 1];
      return `${aggX}(WINDOW(${s}, REL, ${t}, REL, ${part}, ${order}), CALCULATE(${e}))`;
    }
    const parts = n.args.map((a) => this.emit(a, env));
    if (aggX === 'SUMX') return `(${parts.map((p) => `COALESCE(${p}, 0)`).join(' + ')})`;
    if (aggX === 'MAXX' || aggX === 'MINX') {
      const f = aggX === 'MAXX' ? 'MAX' : 'MIN';
      return parts.reduce((acc, p) => (acc ? `${f}(${acc}, ${p})` : p), null);
    }
    if (aggX === 'AVERAGEX') return `AVERAGEX({${parts.join(', ')}}, [Value])`;
    return this.gap('range function');
  }

  call(n, env) {
    const a = n.args;
    const E = (k) => this.emit(a[k], env);
    const fn = n.fn;
    if (AGG[fn]) return this.aggregate(n, env);
    switch (fn) {
      case 'AGGR': return this.gap('Aggr() outside an aggregation (calculated dimension or bare Aggr)');
      case 'IF': return `IF(${this.cond(a[0], env)}, ${a[1] ? E(1) : 'BLANK()'}, ${a[2] ? E(2) : 'BLANK()'})`;
      case 'ALT': return `COALESCE(${a.map((_, k) => E(k)).join(', ')})`;
      case 'NULL': return 'BLANK()';
      case 'ISNULL': return `ISBLANK(${E(0)})`;
      case 'EMPTYISNULL': return E(0);
      case 'MATCH': case 'MIXMATCH': {
        const x = E(0);
        return `SWITCH(TRUE(), ${a.slice(1).map((v, k) => `${x} = ${this.emit(v, env)}, ${k + 1}`).join(', ')}, 0)`;
      }
      case 'WILDMATCH': {
        const x = E(0);
        if (a.slice(1).some((v) => v.t !== 'str')) this.gap('WildMatch with non-literal patterns');
        return `SWITCH(TRUE(), ${a.slice(1).map((v, k) => `${this.wildcard(x, v.v)}, ${k + 1}`).join(', ')}, 0)`;
      }
      case 'PICK': return `SWITCH(${E(0)}, ${a.slice(1).map((v, k) => `${k + 1}, ${this.emit(v, env)}`).join(', ')})`;
      case 'DUAL': this.warn('Dual(): only the text part is kept — add a sort-by column for its number'); return E(0);
      case 'APPLYMAP': {
        if (a[0]?.t !== 'str') this.gap('ApplyMap with a non-literal map name');
        const mp = this.ctx.mapping && this.ctx.mapping(a[0].v);
        if (!mp) this.gap(`mapping table '${a[0].v}' not found`);
        return `LOOKUPVALUE(${daxCol(mp.table, mp.value)}, ${daxCol(mp.table, mp.key)}, ${E(1)}${a[2] ? `, ${E(2)}` : ''})`;
      }
      // strings
      case 'LEN': return `LEN(${E(0)})`;
      case 'LEFT': return `LEFT(${E(0)}, ${E(1)})`;
      case 'RIGHT': return `RIGHT(${E(0)}, ${E(1)})`;
      case 'MID': return a[2] ? `MID(${E(0)}, ${E(1)}, ${E(2)})` : `MID(${E(0)}, ${E(1)}, LEN(${E(0)}))`;
      case 'UPPER': return `UPPER(${E(0)})`;
      case 'LOWER': return `LOWER(${E(0)})`;
      case 'TRIM': return `TRIM(${E(0)})`;
      case 'LTRIM': case 'RTRIM': this.warn(`${fn}() -> TRIM() (also trims the other side)`); return `TRIM(${E(0)})`;
      case 'REPLACE': return `SUBSTITUTE(${E(0)}, ${E(1)}, ${E(2)})`;
      case 'INDEX': if (a[2]) this.gap('Index() with an occurrence argument'); return `FIND(${E(1)}, ${E(0)}, 1, 0)`;
      case 'SUBFIELD': {
        if (!a[2] || a[2].t !== 'num') this.gap('SubField() without a literal field number (it would generate rows)');
        return `PATHITEM(SUBSTITUTE(${E(0)}, ${E(1)}, "|"), ${a[2].v})`;
      }
      case 'REPEAT': return `REPT(${E(0)}, ${a[1] ? E(1) : 1})`;
      case 'CHR': return `UNICHAR(${E(0)})`;
      case 'ORD': return `UNICODE(${E(0)})`;
      case 'TEXT': return `(${E(0)} & "")`;
      case 'CAPITALIZE': this.warn('Capitalize() -> UPPER(LEFT)…: capitalizes the first word only'); return `UPPER(LEFT(${E(0)}, 1)) & LOWER(MID(${E(0)}, 2, LEN(${E(0)})))`;
      // numbers / formatting
      case 'NUM': case 'DATE': case 'TIME': case 'TIMESTAMP': case 'MONEY': case 'INTERVAL': return E(0);
      case 'NUM#': return `VALUE(${E(0)})`;
      case 'DATE#': case 'TIMESTAMP#': {
        const parsed = a[1]?.t === 'str' ? parseDateDax(E(0), a[1].v) : null;
        if (parsed) return parsed;
        this.warn(`${fn}() -> DATEVALUE(): the format argument ${a[1] ? 'is not a simple day/month/year pattern' : 'is missing'}; check the locale`);
        return `DATEVALUE(${E(0)})`;
      }
      case 'FABS': case 'ABS': return `ABS(${E(0)})`;
      case 'SQRT': return `SQRT(${E(0)})`;
      case 'SQR': return `POWER(${E(0)}, 2)`;
      case 'EXP': return `EXP(${E(0)})`;
      case 'LOG': return `LN(${E(0)})`;
      case 'LOG10': return `LOG(${E(0)}, 10)`;
      case 'POW': return `POWER(${E(0)}, ${E(1)})`;
      case 'MOD': return `MOD(${E(0)}, ${E(1)})`;
      case 'DIV': return `QUOTIENT(${E(0)}, ${E(1)})`;
      case 'SIGN': return `SIGN(${E(0)})`;
      case 'FRAC': return `(${E(0)} - TRUNC(${E(0)}))`;
      case 'ROUND': return a[1] ? `MROUND(${E(0)}, ${E(1)})` : `ROUND(${E(0)}, 0)`;
      case 'FLOOR': return `FLOOR(${E(0)}, ${a[1] ? E(1) : 1})`;
      case 'CEIL': return `CEILING(${E(0)}, ${a[1] ? E(1) : 1})`;
      case 'RANGESUM': return this.range(n, env, 'SUMX');
      case 'RANGEMAX': return this.range(n, env, 'MAXX');
      case 'RANGEMIN': return this.range(n, env, 'MINX');
      case 'RANGEAVG': return this.range(n, env, 'AVERAGEX');
      // dates
      case 'TODAY': return 'TODAY()';
      case 'NOW': return 'NOW()';
      case 'YEAR': case 'DAY': case 'HOUR': case 'MINUTE': case 'SECOND': return `${UNIT_DATE[fn]}(${E(0)})`;
      case 'MONTH': this.warn('Month() is a dual (name + number) in Qlik; DAX returns the number'); return `MONTH(${E(0)})`;
      case 'WEEK': return `WEEKNUM(${E(0)}, 21)`;
      case 'WEEKDAY': this.warn('WeekDay() is a dual in Qlik (Mon=0); DAX WEEKDAY(d, 3) returns the number Mon=0'); return `WEEKDAY(${E(0)}, 3)`;
      case 'MAKEDATE': return `DATE(${E(0)}, ${a[1] ? E(1) : 1}, ${a[2] ? E(2) : 1})`;
      case 'MONTHSTART': return `DATE(YEAR(${E(0)}), MONTH(${E(0)}), 1)`;
      case 'MONTHEND': return `EOMONTH(${E(0)}, 0)`;
      case 'YEARSTART': return `DATE(YEAR(${E(0)}), 1, 1)`;
      case 'YEAREND': return `DATE(YEAR(${E(0)}), 12, 31)`;
      case 'QUARTERSTART': return `DATE(YEAR(${E(0)}), 3 * QUARTER(${E(0)}) - 2, 1)`;
      case 'WEEKSTART': return `(INT(${E(0)}) - WEEKDAY(${E(0)}, 3))`;
      case 'DAYSTART': return `INT(${E(0)})`;
      case 'ADDMONTHS': return `EDATE(${E(0)}, ${E(1)})`;
      case 'ADDYEARS': return `EDATE(${E(0)}, 12 * (${E(1)}))`;
      case 'NETWORKDAYS': return `NETWORKDAYS(${E(0)}, ${E(1)})`;
      // selections
      case 'GETSELECTEDCOUNT': { const c = this.col(a[0]?.name, 'dim'); return `IF(ISFILTERED(${daxCol(c.table, c.column)}), COUNTROWS(VALUES(${daxCol(c.table, c.column)})), 0)`; }
      case 'GETFIELDSELECTIONS': { const c = this.col(a[0]?.name, 'dim'); const r = daxCol(c.table, c.column); return `IF(ISFILTERED(${r}), CONCATENATEX(VALUES(${r}), ${r}, ", "), BLANK())`; }
      case 'GETPOSSIBLECOUNT': { const c = this.col(a[0]?.name, 'dim'); return `COUNTROWS(VALUES(${daxCol(c.table, c.column)}))`; }
      // chart inter-record
      case 'ABOVE': case 'BELOW': {
        if (a[2]) this.gap(`${fn}() with a count argument outside a Range function`);
        const { part, order } = this.chartPart();
        const off = a[1] ? (a[1].t === 'num' ? Number(a[1].v) : this.gap(`${fn}() offset must be a literal`)) : 1;
        return `CALCULATE(${this.emit(a[0], { mode: 'agg' })}, OFFSET(${fn === 'ABOVE' ? -off : off}, ${part}, ${order}))`;
      }
      case 'ROWNO': { const { part, order } = this.chartPart(); return `ROWNUMBER(${part}, ${order})`; }
      case 'NOOFROWS': { const { part } = this.chartPart(); return `COUNTROWS(${part})`; }
      case 'RANK': {
        const { part } = this.chartPart();
        return `RANKX(${part}, CALCULATE(${this.emit(a[0], { mode: 'agg' })}), , DESC, Skip)`;
      }
      case 'COLUMN': {
        const k = a[0]?.t === 'num' ? Number(a[0].v) : NaN;
        const m = this.ctx.chart?.measures?.[k - 1];
        if (!m) this.gap('Column(n) outside a chart or out of range');
        return `(${m})`;
      }
      default:
        return this.gap(`function ${fn}() has no DAX mapping`);
    }
  }
}

// split on a separator at depth 0 of (), {}, <>, quotes
export function splitSet(s, sep) {
  const out = []; let cur = ''; let d = 0; let q = null;
  for (const ch of s) {
    if (q) { cur += ch; if (ch === q) q = null; continue; }
    if (ch === "'" || ch === '"') { q = ch; cur += ch; continue; }
    if ('({<['.includes(ch)) d++;
    if (')}>]'.includes(ch)) d = Math.max(0, d - 1);
    if (ch === sep && d === 0) { out.push(cur); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim()) out.push(cur);
  return out;
}

// text in a Qlik date pattern (DD/MM/YYYY, M-D-YY, YYYYMMDD …) -> a DAX DATE(); null if the
// pattern has anything but day/month/year numbers and separators (month names, times)
export function parseDateDax(x, fmt) {
  const toks = String(fmt).match(/YYYY|YY|MM|M|DD|D|[^A-Za-z]+|[A-Za-z]+/g) || [];
  const parts = toks.filter((t) => /^(YYYY|YY|MM|M|DD|D)$/.test(t));
  const seps = toks.filter((t) => !/^[A-Za-z]/.test(t));
  if (toks.some((t) => /^[A-Za-z]/.test(t) && !parts.includes(t)) || !['Y', 'M', 'D'].every((c) => parts.some((p) => p[0] === c)) || parts.length !== 3) return null;
  let piece;
  if (seps.length === 2 && toks.length === 5) {
    // separated: split on the separators (handles 1- and 2-digit day/month)
    let s = x;
    for (const sep of new Set(seps)) s = `SUBSTITUTE(${s}, ${JSON.stringify(sep)}, "|")`;
    piece = (i) => `VALUE(PATHITEM(${s}, ${i + 1}))`;
  } else if (!seps.length && parts.every((p) => p.length === 2 || p === 'YYYY')) {
    // fixed width: YYYYMMDD and the like
    const starts = []; let pos = 1;
    for (const p of parts) { starts.push([pos, p.length]); pos += p.length; }
    piece = (i) => `VALUE(MID(${x}, ${starts[i][0]}, ${starts[i][1]}))`;
  } else return null;
  const at = (c) => parts.findIndex((p) => p[0] === c);
  const yi = at('Y');
  const year = parts[yi].length === 2 ? `(2000 + ${piece(yi)})` : piece(yi);
  return `IF(${x} = "", BLANK(), DATE(${year}, ${piece(at('M'))}, ${piece(at('D'))}))`;
}

export function translate(ast, ctx, { kind, home }) {
  const em = new Emitter(ctx);
  let dax = em.emit(ast, kind === 'measure' ? { mode: 'agg' } : { mode: 'row', home });
  if (em.vars.length) dax = `${em.vars.join('\n')}\nRETURN ${dax}`;
  return { dax, warnings: em.warnings };
}
