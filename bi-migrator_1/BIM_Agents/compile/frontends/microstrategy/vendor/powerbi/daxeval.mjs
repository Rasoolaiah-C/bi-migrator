// Small in-memory DAX evaluator for converter tests: loads rows into a generated TMSL
// model and runs the parity plan's EVALUATE queries, so a test can compare the Power BI
// result with values computed independently with the source tool's semantics.
// Canonical copy: shared/lib/powerbi/ (vendored into every *-to-powerbi plugin; tests only).
//
// Covers what the converters emit: filter context over many-to-one relationships (+ both
// directions, expanded-table filters, blank rows for unmatched keys), CALCULATE (boolean
// filters replace, KEEPFILTERS, table filters, ALL / ALLSELECTED / REMOVEFILTERS / TREATAS /
// FILTER), iterators with row context + context transition, SUMMARIZECOLUMNS, ROW, VAR,
// BLANK arithmetic, and the scalar functions in sqlexpr / the converters.

import { parseDax } from './daxparse.mjs';

const BL = null;
const isBlank = (v) => v === null || v === undefined;
const DAY = 86400000;
const toDate = (v) => (v instanceof Date ? v : typeof v === 'number' ? new Date(Date.UTC(1899, 11, 30) + v * DAY) : new Date(String(v).length <= 10 ? `${v}T00:00:00Z` : String(v).replace(' ', 'T') + (/Z|[+-]\d\d:?\d\d$/.test(v) ? '' : 'Z')));
const num = (v) => (isBlank(v) ? 0 : v instanceof Date ? (v.getTime() - Date.UTC(1899, 11, 30)) / DAY : typeof v === 'boolean' ? (v ? 1 : 0) : Number(v));
const str = (v) => (isBlank(v) ? '' : v instanceof Date ? fmtDate(v) : typeof v === 'boolean' ? (v ? 'True' : 'False') : String(v));
const fmtDate = (d) => `${d.getUTCMonth() + 1}/${d.getUTCDate()}/${d.getUTCFullYear()}${d.getUTCHours() || d.getUTCMinutes() || d.getUTCSeconds() ? ` ${d.toISOString().slice(11, 19)}` : ''}`;
const key = (vals) => JSON.stringify(vals.map((v) => (v instanceof Date ? `D${v.getTime()}` : v)));
const truthy = (v) => (isBlank(v) ? false : typeof v === 'boolean' ? v : typeof v === 'number' ? v !== 0 : v instanceof Date ? true : String(v) !== '');

function eq(a, b) {
  // DAX "=": BLANK equals 0, "" and FALSE; text comparison is case-insensitive
  if (isBlank(a) && isBlank(b)) return true;
  if (isBlank(a) || isBlank(b)) { const x = isBlank(a) ? b : a; return x === 0 || x === '' || x === false; }
  if (a instanceof Date || b instanceof Date) return num(a) === num(b);
  if (typeof a === 'string' || typeof b === 'string') return str(a).toLowerCase() === str(b).toLowerCase();
  return num(a) === num(b);
}
function cmp(a, b) {
  if (isBlank(a) && isBlank(b)) return 0;
  if (typeof a === 'string' || typeof b === 'string') { const x = str(a).toLowerCase(); const y = str(b).toLowerCase(); return x < y ? -1 : x > y ? 1 : 0; }
  return num(a) - num(b);
}

export class DaxModel {
  // tmsl: generated model; data: { tableName: [rows keyed by sourceColumn (or column name)] }
  constructor(tmsl, data = {}) {
    this.tables = new Map();
    this.measures = new Map();
    for (const t of tmsl.model.tables) {
      const cols = t.columns.map((c) => c.name);
      this.tables.set(t.name, { name: t.name, def: t, cols: new Set(cols), rows: [] });
      for (const m of t.measures || []) this.measures.set(m.name.toLowerCase(), { table: t.name, name: m.name, ast: parseDax(m.expression) });
    }
    this.rels = (tmsl.model.relationships || []).filter((r) => r.isActive !== false);
    for (const t of tmsl.model.tables) {
      const T = this.tables.get(t.name);
      const part = t.partitions?.[0]?.source;
      if (part?.type === 'calculated') { T.rows = this.calcTable(part.expression, t); continue; }
      const rows = data[t.name] || [];
      T.rows = rows.map((r) => {
        const o = {};
        for (const c of t.columns) if (!c.type || c.type === 'data') o[c.name] = coerce(r[c.sourceColumn] !== undefined ? r[c.sourceColumn] : r[c.name], c.dataType);
        return o;
      });
    }
    this.buildIndexes();
    // calculated columns, in dependency order (retry until stable)
    const pending = [];
    for (const t of tmsl.model.tables) for (const c of t.columns) if (c.type === 'calculated') pending.push({ table: t.name, col: c, ast: parseDax(c.expression) });
    for (let pass = 0; pending.length && pass < 10; pass++) {
      for (let k = 0; k < pending.length; k++) {
        const p = pending[k];
        try {
          const T = this.tables.get(p.table);
          const vals = T.rows.map((_, i) => this.ev(p.ast, { filters: [], rows: [{ table: p.table, idx: i }], vars: new Map() }));
          T.rows.forEach((r, i) => { r[p.col.name] = coerce(vals[i], p.col.dataType); });
          pending.splice(k--, 1);
          this.buildIndexes();
        } catch (e) { if (pass === 9) throw new Error(`calculated column ${p.table}[${p.col.name}]: ${e.message}`); }
      }
    }
  }

  buildIndexes() {
    this.oneIndex = new Map();
    for (const r of this.rels) {
      const T = this.tables.get(r.toTable);
      const m = new Map();
      T.rows.forEach((row, i) => { const v = row[r.toColumn]; if (!isBlank(v)) m.set(key([v]), i); });
      this.oneIndex.set(`${r.toTable}|${r.toColumn}`, m);
    }
  }

  calcTable(expr, t) {
    const v = this.ev(parseDax(expr), { filters: [], rows: [], vars: new Map() });
    if (!v?.isTable) throw new Error(`calculated table ${t.name} did not return a table`);
    return v.rows.map((r) => Object.fromEntries(t.columns.map((c, k) => [c.name, r[v.cols[k]] ?? r[c.name] ?? null])));
  }

  // ---------------------------------------------------------------- relationships
  outRels(table) { return this.rels.filter((r) => r.fromTable === table); }
  // row index in `target` reached from (table, idx) through many-to-one rels; -1 = blank row; undefined = not reachable
  relatedIdx(table, idx, target, seen = new Set()) {
    if (table === target) return idx;
    if (!this.expanded(table).has(target)) return undefined;
    if (idx === -1) return -1;
    seen.add(table);
    for (const r of this.outRels(table)) {
      if (seen.has(r.toTable)) continue;
      const v = this.tables.get(table).rows[idx][r.fromColumn];
      const j = isBlank(v) ? -1 : this.oneIndex.get(`${r.toTable}|${r.toColumn}`).get(key([v])) ?? -1;
      const res = this.relatedIdx(r.toTable, j, target, new Set(seen));
      if (res !== undefined) return res;
    }
    return undefined;
  }
  expanded(table, out = new Set()) { out.add(table); for (const r of this.outRels(table)) if (!out.has(r.toTable)) this.expanded(r.toTable, out); return out; }
  valueVia(table, idx, t, c) {
    const j = this.relatedIdx(table, idx, t);
    if (j === undefined) return undefined;
    return j === -1 ? BL : this.tables.get(t).rows[j][c];
  }

  // ---------------------------------------------------------------- filter context
  // filter: { kind: 'col', cols: [[t, c]], test(vals) } | { kind: 'rows', table, set: Set<idx> }
  visible(table, filters) {
    const T = this.tables.get(table);
    const exp = this.expanded(table);
    const out = [];
    const cache = new Map();
    for (let i = 0; i < T.rows.length; i++) {
      let ok = true;
      for (const f of filters) {
        if (f.kind === 'col') {
          if (f.cols.every(([t]) => exp.has(t))) {
            const vals = f.cols.map(([t, c]) => this.valueVia(table, i, t, c));
            if (!f.test(vals)) { ok = false; break; }
          } else if (!this.crossOk(table, i, f, filters, cache)) { ok = false; break; }
        } else {
          if (f.table === table) { if (!f.set.has(i)) { ok = false; break; } continue; }
          if (exp.has(f.table)) { const j = this.relatedIdx(table, i, f.table); if (j === -1 || !f.set.has(j)) { ok = false; break; } continue; }
          if (this.expanded(f.table).has(table)) {
            // filter table on the many side restricts its one side (expanded table)
            const k = `rows|${f.table}`;
            if (!cache.has(k)) cache.set(k, new Set([...f.set].map((j) => this.relatedIdx(f.table, j, table)).filter((x) => x !== undefined && x !== -1)));
            if (!cache.get(k).has(i)) { ok = false; break; }
            continue;
          }
          if (!this.crossOk(table, i, { kind: 'colrows', table: f.table, set: f.set }, filters, cache)) { ok = false; break; }
        }
      }
      if (ok) out.push(i);
    }
    return out;
  }

  // bidirectional relationships: a filter on a many-side table restricts this (one-side) table
  crossOk(table, i, f, filters, cache) {
    const ft = f.kind === 'colrows' ? f.table : f.cols[0][0];
    const both = this.rels.filter((r) => r.crossFilteringBehavior === 'bothDirections');
    const path = (from, to, seen = new Set([from])) => {
      if (from === to) return [];
      for (const r of both) {
        if (r.toTable === from && !seen.has(r.fromTable)) { seen.add(r.fromTable); const p = path(r.fromTable, to, seen); if (p) return [r, ...p]; }
      }
      for (const r of this.rels) {
        if (r.fromTable === from && !seen.has(r.toTable)) { seen.add(r.toTable); const p = path(r.toTable, to, seen); if (p) return [r, ...p]; }
      }
      return null;
    };
    const p = path(table, ft);
    if (!p || !p.some((r) => r.crossFilteringBehavior === 'bothDirections')) return true; // filter does not reach this table
    const k = `cross|${table}|${ft}|${f.cols ? key(f.cols.flat()) : 'rows'}`;
    if (!cache.has(k)) {
      const rows = f.kind === 'colrows' ? [...f.set] : this.visible(ft, [f]);
      cache.set(k, new Set(rows.map((j) => this.reachBack(ft, j, table)).flat()));
    }
    return cache.get(k).has(i);
  }
  reachBack(ft, j, table) { const r = this.relatedIdx(ft, j, table); return r === undefined || r === -1 ? [] : [r]; }

  // ---------------------------------------------------------------- query entry
  query(text) {
    const src = String(text).replace(/^\s*EVALUATE\s+/i, '');
    const v = this.ev(parseDax(src), { filters: [], rows: [], vars: new Map() });
    if (!v?.isTable) throw new Error('query did not return a table');
    return v.rows;
  }

  // ---------------------------------------------------------------- evaluation
  ev(n, cx) {
    switch (n.t) {
      case 'num': return Number(n.v);
      case 'str': return n.v;
      case 'empty': return BL;
      case 'col': return this.colValue(n.table, n.name, cx);
      case 'mref': {
        const m = this.measures.get(n.name.toLowerCase());
        if (!m) {
          // [Column] inside a row context of a table that has it
          const rc = cx.rows[cx.rows.length - 1];
          if (rc && this.tables.get(rc.table)?.cols.has(n.name)) return this.tables.get(rc.table).rows[rc.idx][n.name];
          if (rc?.virtual && n.name in rc.virtual) return rc.virtual[n.name];
          throw new Error(`unknown measure [${n.name}]`);
        }
        return this.measureValue(m, cx);
      }
      case 'ident': {
        if (cx.vars.has(n.name)) return cx.vars.get(n.name);
        if (this.tables.has(n.name)) return this.tableRef(n.name, cx);
        return { ident: n.name.toUpperCase() };
      }
      case 'tab': return this.tableRef(n.name, cx);
      case 'var': {
        const vars = new Map(cx.vars);
        for (const [k, e] of n.vars) vars.set(k, this.ev(e, { ...cx, vars }));
        return this.ev(n.ret, { ...cx, vars });
      }
      case 'un': {
        const v = this.ev(n.e, cx);
        if (n.op === 'NOT') return !truthy(v);
        return isBlank(v) ? BL : -num(v);
      }
      case 'in': {
        const v = this.ev(n.e, cx);
        if (n.list.t === 'list') { const r = n.list.items.some((x) => eq(v, this.ev(x, cx))); return n.not ? !r : r; }
        const t = this.ev(n.list.e, cx);
        const r = t.rows.some((row) => eq(v, row[t.cols[0]]));
        return n.not ? !r : r;
      }
      case 'bin': return this.bin(n, cx);
      case 'list': return { isTable: true, cols: ['Value'], rows: n.items.map((x) => ({ Value: this.ev(x, cx) })) };
      case 'call': return this.call(n, cx);
      default: throw new Error(`unsupported DAX node ${n.t}`);
    }
  }

  colValue(table, col, cx) {
    for (let k = cx.rows.length - 1; k >= 0; k--) {
      const rc = cx.rows[k];
      if (rc.virtual) { const kk = `'${table}'[${col}]`; if (kk in rc.virtual) return rc.virtual[kk]; if (col in rc.virtual && !rc.table) return rc.virtual[col]; continue; }
      if (rc.table === table) return this.tables.get(table).rows[rc.idx][col];
    }
    throw new Error(`column '${table}'[${col}] used without a row context`);
  }

  tableRef(name, cx) {
    const idx = this.visible(name, cx.filters);
    return { isTable: true, table: name, idx, cols: [...this.tables.get(name).cols].map((c) => c), rows: idx.map((i) => this.tables.get(name).rows[i]) };
  }

  measureValue(m, cx) {
    // context transition when called inside a row context
    let filters = cx.filters;
    for (const rc of cx.rows) {
      if (rc.table) filters = [...filters.filter((f) => !(f.kind === 'rows' && f.table === rc.table)), { kind: 'rows', table: rc.table, set: new Set([rc.idx]) }];
      else if (rc.virtual) for (const [k, v] of Object.entries(rc.virtual)) { const p = /^'(.*)'\[(.*)\]$/.exec(k); if (p) filters = [...this.removeCols(filters, [[p[1], p[2]]]), { kind: 'col', cols: [[p[1], p[2]]], test: ([x]) => eq2(x, v) }]; }
    }
    return this.ev(m.ast, { filters, rows: [], vars: new Map(), allSelected: cx.allSelected });
  }

  bin(n, cx) {
    if (n.op === '&&') return truthy(this.ev(n.l, cx)) && truthy(this.ev(n.r, cx));
    if (n.op === '||') return truthy(this.ev(n.l, cx)) || truthy(this.ev(n.r, cx));
    const a = this.ev(n.l, cx); const b = this.ev(n.r, cx);
    switch (n.op) {
      case '&': return str(a) + str(b);
      case '=': return eq(a, b);
      case '<>': return !eq(a, b);
      case '<': return cmp(a, b) < 0;
      case '<=': return cmp(a, b) <= 0;
      case '>': return cmp(a, b) > 0;
      case '>=': return cmp(a, b) >= 0;
      case '+': case '-': {
        if (isBlank(a) && isBlank(b)) return BL;
        if (a instanceof Date || b instanceof Date) {
          if (n.op === '-' && a instanceof Date && b instanceof Date) return (a - b) / DAY;
          const d = a instanceof Date ? a : b; const k = a instanceof Date ? num(b) : num(a);
          return new Date(d.getTime() + (n.op === '+' ? k : -k) * DAY);
        }
        return n.op === '+' ? num(a) + num(b) : num(a) - num(b);
      }
      case '*': return isBlank(a) || isBlank(b) ? BL : num(a) * num(b);
      case '/': if (isBlank(a)) return BL; if (num(b) === 0) throw new Error('division by zero'); return num(a) / num(b);
      default: throw new Error(`operator ${n.op}`);
    }
  }

  // ------------------------------------------------------------ filters from CALCULATE args
  removeCols(filters, cols) {
    const has = (f, [t, c]) => f.kind === 'col' && f.cols.some(([x, y]) => x === t && y === c);
    return filters.filter((f) => !cols.some((c) => has(f, c)));
  }
  removeTable(filters, table) {
    const exp = this.expanded(table);
    return filters.filter((f) => !(f.kind === 'col' ? f.cols.every(([t]) => exp.has(t)) : exp.has(f.table)));
  }

  // modifier / filter argument -> function(filters) -> filters
  filterArg(a, cx) {
    if (a.t === 'call') {
      const fn = a.fn;
      if (fn === 'KEEPFILTERS') { const inner = this.filterArg(a.args[0], cx); return (fs) => inner(fs, true); }
      if (fn === 'ALL' || fn === 'REMOVEFILTERS' || fn === 'ALLNOBLANKROW' || fn === 'ALLCROSSFILTERED') {
        if (!a.args.length) return () => [];
        return (fs) => { let out = fs; for (const x of a.args) out = x.t === 'col' ? this.removeCols(out, [[x.table, x.name]]) : this.removeTable(out, x.name ?? x.e?.name); return out; };
      }
      if (fn === 'ALLSELECTED') return (fs) => fs.filter((f) => !f.group);
      if (fn === 'ALLEXCEPT') {
        const [t, ...keep] = a.args; const k = keep.map((x) => [x.table, x.name]);
        return (fs) => fs.filter((f) => f.kind === 'col' && f.cols.every((c) => k.some((x) => x[0] === c[0] && x[1] === c[1])) || !(f.kind === 'col' ? f.cols.every(([tt]) => this.expanded(t.name).has(tt)) : this.expanded(t.name).has(f.table)));
      }
      if (fn === 'CROSSFILTER' || fn === 'USERELATIONSHIP') return (fs) => fs;
      if (fn === 'TREATAS') {
        const tbl = this.ev(a.args[0], cx); const cols = a.args.slice(1).map((x) => [x.table, x.name]);
        const set = new Set(tbl.rows.map((r) => key(tbl.cols.map((c) => r[c]))));
        const f = { kind: 'col', cols, test: (vals) => set.has(key(vals)) || tbl.rows.some((r) => tbl.cols.every((c, k) => eq2(r[c], vals[k]))) };
        return (fs, keep) => [...(keep ? fs : this.removeCols(fs, cols)), f];
      }
      if (fn === 'FILTER' || fn === 'VALUES' || fn === 'DISTINCT' || fn === 'SUMMARIZE' || fn === 'CALCULATETABLE') {
        const t = this.ev(a, cx);
        if (t.table && t.idx && fn !== 'FILTER' ? false : t.table && t.idx) return (fs, keep) => [...(keep ? fs : this.removeTable(fs, t.table)), { kind: 'rows', table: t.table, set: new Set(t.idx) }];
        const cols = t.colRefs || t.cols.map((c) => { const p = /^'(.*)'\[(.*)\]$/.exec(c); return p ? [p[1], p[2]] : null; });
        if (cols.some((c) => !c)) throw new Error(`${fn} filter without column lineage`);
        const set = new Set(t.rows.map((r) => key(t.cols.map((c) => r[c]))));
        const f = { kind: 'col', cols, test: (vals) => set.has(key(vals)) };
        return (fs, keep) => [...(keep ? fs : this.removeCols(fs, cols)), f];
      }
    }
    if (a.t === 'tab' || (a.t === 'ident' && this.tables.has(a.name))) {
      const t = this.tableRef(a.name, cx);
      return (fs) => [...fs, { kind: 'rows', table: a.name, set: new Set(t.idx) }];
    }
    // boolean predicate over one column
    const cols = []; collectCols(a, cols);
    const uniq = [...new Map(cols.map((c) => [`${c[0]}|${c[1]}`, c])).values()];
    if (uniq.length !== 1) throw new Error('boolean CALCULATE filter must reference exactly one column');
    const [t, c] = uniq[0];
    const f = { kind: 'col', cols: [[t, c]], test: ([v]) => truthy(this.ev(a, { filters: [], rows: [{ virtual: { [`'${t}'[${c}]`]: v } }], vars: cx.vars })) };
    return (fs, keep) => [...(keep ? fs : this.removeCols(fs, [[t, c]])), f];
  }

  calculate(args, cx) {
    let filters = cx.filters;
    // context transition first
    for (const rc of cx.rows) if (rc.table) filters = [...filters, { kind: 'rows', table: rc.table, set: new Set([rc.idx]) }];
    const mods = args.slice(1).map((a) => this.filterArg(a, cx));
    for (const m of mods) filters = m(filters);
    return { filters, rows: [], vars: cx.vars };
  }

  // ------------------------------------------------------------ table helpers
  tableArg(n, cx) {
    const v = this.ev(n, cx);
    if (!v?.isTable) throw new Error('expected a table');
    return v;
  }
  iterate(n, cx, fn) {
    const t = this.tableArg(n.args[0], cx);
    const out = [];
    t.rows.forEach((row, k) => {
      const rc = t.table && t.idx ? { table: t.table, idx: t.idx[k] } : { virtual: row };
      out.push(fn({ ...cx, rows: [...cx.rows, rc] }));
    });
    return out;
  }
  columnValues(n, cx) {
    if (n.t !== 'col') throw new Error('expected a column');
    const idx = this.visible(n.table, cx.filters);
    return idx.map((i) => this.tables.get(n.table).rows[i][n.name]);
  }

  // ------------------------------------------------------------ functions
  call(n, cx) {
    const A = (k) => this.ev(n.args[k], cx);
    const a = n.args;
    const nonBlank = (vs) => vs.filter((v) => !isBlank(v));
    const agg = (vs, f) => { const x = nonBlank(vs); return x.length ? f(x) : BL; };
    const sum = (vs) => agg(vs, (x) => x.reduce((s, v) => s + num(v), 0));
    const avg = (vs) => agg(vs, (x) => x.reduce((s, v) => s + num(v), 0) / x.length);
    const minv = (vs) => agg(vs, (x) => x.reduce((m, v) => (cmp(v, m) < 0 ? v : m)));
    const maxv = (vs) => agg(vs, (x) => x.reduce((m, v) => (cmp(v, m) > 0 ? v : m)));
    const median = (vs) => agg(vs, (x) => { const s = x.map(num).sort((p, q) => p - q); const h = s.length >> 1; return s.length % 2 ? s[h] : (s[h - 1] + s[h]) / 2; });
    const stdev = (vs, pop) => agg(vs, (x) => { const m = x.reduce((s, v) => s + num(v), 0) / x.length; const ss = x.reduce((s, v) => s + (num(v) - m) ** 2, 0); return Math.sqrt(ss / (x.length - (pop ? 0 : 1))); });
    const variance = (vs, pop) => { const s = stdev(vs, pop); return isBlank(s) ? BL : s * s; };
    const distinct = (vs, blank) => { const s = new Set(); for (const v of vs) if (blank || !isBlank(v)) s.add(key([v])); return s.size || BL; };
    switch (n.fn) {
      case 'SUM': return sum(this.columnValues(a[0], cx));
      case 'AVERAGE': return avg(this.columnValues(a[0], cx));
      case 'MIN': if (a.length === 2) { const x = A(0); const y = A(1); return isBlank(x) && isBlank(y) ? BL : cmp(x, y) <= 0 ? (isBlank(x) ? 0 : x) : y; } return minv(this.columnValues(a[0], cx));
      case 'MAX': if (a.length === 2) { const x = A(0); const y = A(1); return isBlank(x) && isBlank(y) ? BL : cmp(x, y) >= 0 ? (isBlank(x) ? 0 : x) : y; } return maxv(this.columnValues(a[0], cx));
      case 'MEDIAN': return median(this.columnValues(a[0], cx));
      case 'COUNT': case 'COUNTA': { const c = nonBlank(this.columnValues(a[0], cx)).length; return c || BL; }
      case 'COUNTBLANK': { const c = this.columnValues(a[0], cx).filter(isBlank).length; return c || BL; }
      case 'DISTINCTCOUNT': return distinct(this.columnValues(a[0], cx), true);
      case 'DISTINCTCOUNTNOBLANK': return distinct(this.columnValues(a[0], cx), false);
      case 'STDEV.S': return stdev(this.columnValues(a[0], cx), false);
      case 'STDEV.P': return stdev(this.columnValues(a[0], cx), true);
      case 'VAR.S': return variance(this.columnValues(a[0], cx), false);
      case 'VAR.P': return variance(this.columnValues(a[0], cx), true);
      case 'COUNTROWS': { const t = this.tableArg(a[0], cx); return t.rows.length || BL; }
      case 'SUMX': return sum(this.iterate(n, cx, (c) => this.ev(a[1], c)));
      case 'AVERAGEX': return avg(this.iterate(n, cx, (c) => this.ev(a[1], c)));
      case 'MINX': return minv(this.iterate(n, cx, (c) => this.ev(a[1], c)));
      case 'MAXX': return maxv(this.iterate(n, cx, (c) => this.ev(a[1], c)));
      case 'MEDIANX': return median(this.iterate(n, cx, (c) => this.ev(a[1], c)));
      case 'COUNTX': { const c = nonBlank(this.iterate(n, cx, (q) => this.ev(a[1], q))).length; return c || BL; }
      case 'STDEVX.S': return stdev(this.iterate(n, cx, (c) => this.ev(a[1], c)), false);
      case 'STDEVX.P': return stdev(this.iterate(n, cx, (c) => this.ev(a[1], c)), true);
      case 'CALCULATE': return this.ev(a[0], this.calculate(a, cx));
      case 'CALCULATETABLE': return this.ev(a[0], this.calculate(a, cx));
      case 'FILTER': {
        const t = this.tableArg(a[0], cx);
        const keepIdx = []; const keepRows = [];
        t.rows.forEach((row, k) => {
          const rc = t.table && t.idx ? { table: t.table, idx: t.idx[k] } : { virtual: row };
          if (truthy(this.ev(a[1], { ...cx, rows: [...cx.rows, rc] }))) { keepRows.push(row); if (t.idx) keepIdx.push(t.idx[k]); }
        });
        return { ...t, rows: keepRows, idx: t.idx ? keepIdx : undefined };
      }
      case 'ALL': case 'REMOVEFILTERS': case 'ALLSELECTED': case 'ALLNOBLANKROW': {
        if (a[0]?.t === 'col') {
          const fs = n.fn === 'ALLSELECTED' ? cx.filters.filter((f) => !f.group) : this.removeCols(cx.filters, [[a[0].table, a[0].name]]);
          const vals = new Map();
          for (const v of this.columnValues(a[0], { ...cx, filters: n.fn === 'ALLSELECTED' ? fs : [] })) vals.set(key([v]), v);
          if (n.fn !== 'ALLNOBLANKROW' && this.hasUnmatched(a[0].table)) vals.set(key([BL]), BL); // the blank row of the one side
          const kk = `'${a[0].table}'[${a[0].name}]`;
          return { isTable: true, cols: [kk], colRefs: [[a[0].table, a[0].name]], rows: [...vals.values()].map((v) => ({ [kk]: v })) };
        }
        if (a[0]) { const name = a[0].name; const T = this.tables.get(name); return { isTable: true, table: name, idx: T.rows.map((_, i) => i), cols: [...T.cols], rows: T.rows }; }
        throw new Error('ALL() as a table');
      }
      case 'VALUES': case 'DISTINCT': {
        if (a[0].t === 'col') {
          const vals = new Map();
          for (const v of this.columnValues(a[0], cx)) vals.set(key([v]), v);
          if (n.fn === 'VALUES' && this.hasUnmatched(a[0].table) && !cx.filters.length) vals.set(key([BL]), BL);
          const kk = `'${a[0].table}'[${a[0].name}]`;
          return { isTable: true, cols: [kk], colRefs: [[a[0].table, a[0].name]], rows: [...vals.values()].map((v) => ({ [kk]: v })) };
        }
        return this.tableArg(a[0], cx);
      }
      case 'TREATAS': return this.tableArg(a[0], cx);
      case 'SELECTCOLUMNS': {
        const t = this.tableArg(a[0], cx);
        const names = []; for (let k = 1; k < a.length; k += 2) names.push(this.ev(a[k], cx));
        const rows = t.rows.map((row, k) => {
          const rc = t.table && t.idx ? { table: t.table, idx: t.idx[k] } : { virtual: row };
          const o = {}; for (let q = 1; q < a.length; q += 2) o[names[(q - 1) / 2]] = this.ev(a[q + 1], { ...cx, rows: [...cx.rows, rc] });
          return o;
        });
        return { isTable: true, cols: names, rows };
      }
      case 'GENERATESERIES': {
        const s = num(A(0)); const e = num(A(1)); const st = a[2] ? num(A(2)) : 1;
        const rows = []; for (let v = s; v <= e + 1e-9; v += st) rows.push({ Value: Math.round(v * 1e9) / 1e9 });
        return { isTable: true, cols: ['Value'], rows };
      }
      case 'DATATABLE': {
        const names = []; let k = 0;
        while (k < a.length && a[k].t === 'str') { names.push(a[k].v); k += 2; }
        const data = a[k];
        return { isTable: true, cols: names, rows: data.items.map((r) => Object.fromEntries(names.map((nm, q) => [nm, this.ev(r.items[q], cx)]))) };
      }
      case 'SUMMARIZECOLUMNS': return this.summarizeColumns(a, cx);
      case 'ROW': { const o = {}; for (let k = 0; k < a.length; k += 2) o[`[${this.ev(a[k], cx)}]`] = this.ev(a[k + 1], cx); return { isTable: true, cols: Object.keys(o), rows: [o] }; }
      case 'KEEPFILTERS': return this.ev(a[0], cx);
      case 'RELATED': {
        const c = a[0]; const rc = [...cx.rows].reverse().find((r) => r.table);
        if (!rc) throw new Error('RELATED without row context');
        const j = this.relatedIdx(rc.table, rc.idx, c.table);
        if (j === undefined) throw new Error(`RELATED: ${c.table} not reachable from ${rc.table}`);
        return j === -1 ? BL : this.tables.get(c.table).rows[j][c.name];
      }
      case 'SELECTEDVALUE': {
        const vals = new Map(); for (const v of this.columnValues(a[0], cx)) vals.set(key([v]), v);
        return vals.size === 1 ? [...vals.values()][0] : a[1] ? A(1) : BL;
      }
      case 'HASONEVALUE': { const vals = new Set(this.columnValues(a[0], cx).map((v) => key([v]))); return vals.size === 1; }
      case 'DIVIDE': { const x = A(0); const y = A(1); if (isBlank(y) || num(y) === 0) return a[2] ? A(2) : BL; return isBlank(x) ? BL : num(x) / num(y); }
      case 'IF': { const c = truthy(A(0)); return c ? A(1) : a[2] ? A(2) : BL; }
      case 'SWITCH': {
        const v = A(0);
        for (let k = 1; k + 1 < a.length; k += 2) if (eq(v, this.ev(a[k], cx)) && (v !== true || truthy(this.ev(a[k], cx)))) return this.ev(a[k + 1], cx);
        return a.length % 2 === 0 ? this.ev(a[a.length - 1], cx) : BL;
      }
      case 'AND': return truthy(A(0)) && truthy(A(1));
      case 'OR': return truthy(A(0)) || truthy(A(1));
      case 'NOT': return !truthy(A(0));
      case 'TRUE': return true;
      case 'FALSE': return false;
      case 'BLANK': return BL;
      case 'ISBLANK': return isBlank(A(0));
      case 'COALESCE': { for (let k = 0; k < a.length; k++) { const v = A(k); if (!isBlank(v)) return v; } return BL; }
      case 'ABS': { const v = A(0); return isBlank(v) ? BL : Math.abs(num(v)); }
      case 'SQRT': return Math.sqrt(num(A(0)));
      case 'EXP': return Math.exp(num(A(0)));
      case 'LN': return Math.log(num(A(0)));
      case 'LOG10': return Math.log10(num(A(0)));
      case 'LOG': return Math.log(num(A(0))) / Math.log(a[1] ? num(A(1)) : 10);
      case 'POWER': return num(A(0)) ** num(A(1));
      case 'SIGN': return Math.sign(num(A(0)));
      case 'ROUND': { const v = A(0); if (isBlank(v)) return BL; const d = a[1] ? num(A(1)) : 0; const f = 10 ** d; const x = num(v) * f; return (Math.sign(x) * Math.round(Math.abs(x) + 1e-9)) / f; }
      case 'ROUNDDOWN': case 'TRUNC': { const v = A(0); if (isBlank(v)) return BL; const d = a[1] ? num(A(1)) : 0; const f = 10 ** d; return Math.trunc(num(v) * f) / f; }
      case 'ROUNDUP': { const v = A(0); if (isBlank(v)) return BL; const d = a[1] ? num(A(1)) : 0; const f = 10 ** d; const x = num(v) * f; return (Math.sign(x) * Math.ceil(Math.abs(x) - 1e-9)) / f; }
      case 'INT': { const v = A(0); return isBlank(v) ? BL : Math.floor(num(v)); }
      case 'MOD': { const x = num(A(0)); const y = num(A(1)); return x - y * Math.floor(x / y); }
      case 'QUOTIENT': return Math.trunc(num(A(0)) / num(A(1)));
      case 'LEN': return str(A(0)).length;
      case 'LEFT': return str(A(0)).slice(0, num(A(1)));
      case 'RIGHT': { const s = str(A(0)); const k = num(A(1)); return k ? s.slice(-k) : ''; }
      case 'MID': return str(A(0)).substr(num(A(1)) - 1, num(A(2)));
      case 'UPPER': return str(A(0)).toUpperCase();
      case 'LOWER': return str(A(0)).toLowerCase();
      case 'TRIM': return str(A(0)).trim().replace(/ +/g, ' ');
      case 'SUBSTITUTE': return str(A(0)).split(str(A(1))).join(str(A(2)));
      case 'REPT': return str(A(0)).repeat(Math.max(0, num(A(1))));
      case 'EXACT': return str(A(0)) === str(A(1));
      case 'CONCATENATE': return str(A(0)) + str(A(1));
      case 'FIND': { const p = str(A(1)).indexOf(str(A(0)), (a[2] ? num(A(2)) : 1) - 1); return p < 0 ? (a[3] ? A(3) : (() => { throw new Error('FIND: not found'); })()) : p + 1; }
      case 'SEARCH': { const p = str(A(1)).toLowerCase().indexOf(str(A(0)).toLowerCase(), (a[2] ? num(A(2)) : 1) - 1); return p < 0 ? (a[3] ? A(3) : BL) : p + 1; }
      case 'CONTAINSSTRING': return str(A(0)).toLowerCase().includes(str(A(1)).toLowerCase());
      case 'CONTAINSSTRINGEXACT': return str(A(0)).includes(str(A(1)));
      case 'PATHITEM': { const parts = str(A(0)).split('|'); const k = num(A(1)); return parts[k - 1] ?? BL; }
      case 'VALUE': { const v = A(0); return isBlank(v) ? BL : Number(String(v).replace(/,/g, '')); }
      case 'CONVERT': {
        const v = A(0); const t = a[1].name?.toUpperCase();
        if (isBlank(v)) return BL;
        if (t === 'STRING') return str(v);
        if (t === 'INTEGER') return Math.round(num(v));
        if (t === 'DOUBLE' || t === 'CURRENCY') return num(v);
        if (t === 'DATETIME') return toDate(v);
        if (t === 'BOOLEAN') return truthy(v);
        throw new Error(`CONVERT to ${t}`);
      }
      case 'DATE': return new Date(Date.UTC(num(A(0)), num(A(1)) - 1, num(A(2))));
      case 'TIME': return (num(A(0)) * 3600 + num(A(1)) * 60 + num(A(2))) / 86400;
      case 'DATEVALUE': return toDate(str(A(0)));
      case 'YEAR': { const v = A(0); return isBlank(v) ? 1899 : toDate(v).getUTCFullYear(); }
      case 'MONTH': { const v = A(0); return isBlank(v) ? 12 : toDate(v).getUTCMonth() + 1; }
      case 'DAY': { const v = A(0); return isBlank(v) ? 30 : toDate(v).getUTCDate(); }
      case 'QUARTER': return Math.floor(toDate(A(0)).getUTCMonth() / 3) + 1;
      case 'HOUR': return toDate(A(0)).getUTCHours();
      case 'MINUTE': return toDate(A(0)).getUTCMinutes();
      case 'SECOND': return toDate(A(0)).getUTCSeconds();
      case 'WEEKDAY': { const d = toDate(A(0)).getUTCDay(); const t = a[1] ? num(A(1)) : 1; return t === 2 ? ((d + 6) % 7) + 1 : t === 3 ? (d + 6) % 7 : d + 1; }
      case 'WEEKNUM': {
        const d = toDate(A(0)); const t = a[1] ? num(A(1)) : 1;
        if (t === 21) { const x = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())); const dn = (x.getUTCDay() + 6) % 7; x.setUTCDate(x.getUTCDate() - dn + 3); const y1 = new Date(Date.UTC(x.getUTCFullYear(), 0, 4)); return 1 + Math.round(((x - y1) / DAY - 3 + ((y1.getUTCDay() + 6) % 7)) / 7); }
        const jan1 = new Date(Date.UTC(d.getUTCFullYear(), 0, 1)); const off = t === 2 ? (jan1.getUTCDay() + 6) % 7 : jan1.getUTCDay();
        return Math.floor(((d - jan1) / DAY + off) / 7) + 1;
      }
      case 'EDATE': { const d = toDate(A(0)); const k = num(A(1)); const y = d.getUTCFullYear(); const m = d.getUTCMonth() + k; const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate(); return new Date(Date.UTC(y, m, Math.min(d.getUTCDate(), last))); }
      case 'EOMONTH': { const d = toDate(A(0)); const k = num(A(1)); return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + k + 1, 0)); }
      case 'DATEDIFF': {
        const x = toDate(A(0)); const y = toDate(A(1)); const u = a[2].name.toUpperCase();
        const ym = (d) => d.getUTCFullYear() * 12 + d.getUTCMonth();
        switch (u) {
          case 'YEAR': return y.getUTCFullYear() - x.getUTCFullYear();
          case 'QUARTER': return Math.floor(ym(y) / 3) - Math.floor(ym(x) / 3);
          case 'MONTH': return ym(y) - ym(x);
          case 'WEEK': { const s = (d) => Math.floor((Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) / DAY + 4) / 7); return s(y) - s(x); }
          case 'DAY': return Math.round((Date.UTC(y.getUTCFullYear(), y.getUTCMonth(), y.getUTCDate()) - Date.UTC(x.getUTCFullYear(), x.getUTCMonth(), x.getUTCDate())) / DAY);
          case 'HOUR': return Math.floor(y / 3600000) - Math.floor(x / 3600000);
          case 'MINUTE': return Math.floor(y / 60000) - Math.floor(x / 60000);
          case 'SECOND': return Math.floor(y / 1000) - Math.floor(x / 1000);
          default: throw new Error(`DATEDIFF ${u}`);
        }
      }
      case 'TODAY': { const d = new Date(); return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())); }
      case 'NOW': return new Date();
      case 'FORMAT': {
        const v = A(0); const f = str(A(1));
        if (isBlank(v)) return '';
        const d = toDate(v);
        if (f === 'MMMM') return d.toLocaleString('en-US', { month: 'long', timeZone: 'UTC' });
        if (f === 'MMM') return d.toLocaleString('en-US', { month: 'short', timeZone: 'UTC' });
        if (f === 'dddd') return d.toLocaleString('en-US', { weekday: 'long', timeZone: 'UTC' });
        if (f === 'ddd') return d.toLocaleString('en-US', { weekday: 'short', timeZone: 'UTC' });
        if (f === 'yyyy-mm-dd' || f === 'yyyy-MM-dd') return d.toISOString().slice(0, 10);
        if (f === 'yyyy-mm' || f === 'yyyy-MM') return d.toISOString().slice(0, 7);
        throw new Error(`FORMAT ${f}`);
      }
      default: throw new Error(`function ${n.fn}() not supported by the test evaluator`);
    }
  }

  summarizeColumns(a, cx) {
    const groups = []; const filterMods = []; const named = [];
    for (let k = 0; k < a.length; k++) {
      const x = a[k];
      if (x.t === 'col') groups.push([x.table, x.name]);
      else if (x.t === 'str') { named.push([x.v, a[k + 1]]); k++; }
      else filterMods.push(this.filterArg(x, cx));
    }
    let base = cx.filters;
    for (const m of filterMods) base = m(base, true);
    // group values per table (auto-exist within a table), cross join across tables
    const byTable = new Map();
    for (const g of groups) { if (!byTable.has(g[0])) byTable.set(g[0], []); byTable.get(g[0]).push(g); }
    let combos = [[]];
    for (const [t, cols] of byTable) {
      const vis = this.visible(t, base);
      const seen = new Map();
      for (const i of vis) { const vals = cols.map(([, c]) => this.tables.get(t).rows[i][c]); seen.set(key(vals), vals); }
      if (this.hasUnmatched(t)) { const vals = cols.map(() => BL); seen.set(key(vals), vals); }
      const next = [];
      for (const c of combos) for (const vals of seen.values()) next.push([...c, ...cols.map((col, k) => [col, vals[k]])]);
      combos = next;
    }
    const rows = [];
    for (const combo of combos) {
      const filters = [...base, ...combo.map(([[t, c], v]) => ({ kind: 'col', cols: [[t, c]], test: ([x]) => eq2(x, v), group: true }))];
      const o = {};
      for (const [[t, c], v] of combo) o[`'${t}'[${c}]`] = v;
      let any = false;
      for (const [nm, e] of named) { const v = this.ev(e, { filters, rows: [], vars: cx.vars }); o[`[${nm}]`] = v; if (!isBlank(v)) any = true; }
      if (any || !named.length) rows.push(o);
    }
    return { isTable: true, cols: rows[0] ? Object.keys(rows[0]) : [], rows };
  }

  // a many-side table has rows whose key matches nothing in t -> t has a blank row
  hasUnmatched(t) {
    for (const r of this.rels) {
      if (r.toTable !== t) continue;
      const idx = this.oneIndex.get(`${r.toTable}|${r.toColumn}`);
      if (this.tables.get(r.fromTable).rows.some((row) => !isBlank(row[r.fromColumn]) ? !idx.has(key([row[r.fromColumn]])) : true)) return true;
    }
    return false;
  }
}

// strict equality used for grouping (BLANK only equals BLANK)
function eq2(a, b) {
  if (isBlank(a) || isBlank(b)) return isBlank(a) && isBlank(b);
  if (a instanceof Date || b instanceof Date) return num(a) === num(b);
  if (typeof a === 'string' || typeof b === 'string') return str(a).toLowerCase() === str(b).toLowerCase();
  return num(a) === num(b);
}

function collectCols(n, out) {
  if (!n || typeof n !== 'object') return;
  if (n.t === 'col') out.push([n.table, n.name]);
  for (const k of ['l', 'r', 'e', 'ret']) if (n[k]) collectCols(n[k], out);
  if (n.list) collectCols(n.list, out);
  for (const x of n.args || []) collectCols(x, out);
  for (const x of n.items || []) collectCols(x, out);
}

function coerce(v, dataType) {
  if (v === undefined || v === null || v === '') return dataType === 'string' && v === '' ? '' : BL;
  switch (dataType) {
    case 'int64': case 'double': case 'decimal': { const n = typeof v === 'number' ? v : Number(v); return Number.isFinite(n) ? n : BL; }
    case 'dateTime': return v instanceof Date ? v : typeof v === 'number' ? toDate(v) : toDate(String(v));
    case 'boolean': return typeof v === 'boolean' ? v : /^(true|1|yes)$/i.test(String(v));
    default: return v instanceof Date ? v.toISOString().slice(0, 10) : String(v);
  }
}

// rows from EVALUATE -> plain JSON-friendly values (dates as ISO strings)
export function plainRows(rows) {
  return rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v instanceof Date ? v.toISOString().slice(0, 19) : v])));
}
