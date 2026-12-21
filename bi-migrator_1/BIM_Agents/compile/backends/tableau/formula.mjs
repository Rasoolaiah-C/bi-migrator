// Neutral formula (AST from write-powerbi's sqlexpr.mjs parseSql) -> Tableau calculation.
//
//   const r = new TableauFormula(env, ctx).emit(ast)   ->  { f, dt, agg, lit, row }
//   env = { field(refName) -> { local, dt, ds } | null, metric(name, ctx) -> { f, dt, agg, ds?, tc? },
//           param(name) -> { f, dt }, rowCount(ctx) -> { f } (the row key to count) }
//   ctx = { mode: 'measure' | 'row', conds: ['tableau boolean', ...], notes: [], ds: Set }
//
// Metric `filters` are pushed into every aggregate (SUM(IF cond THEN x END)), the Tableau idiom
// for a filter that applies to one measure only. Aggregates in a row-level field are grand totals
// ({FIXED : SUM(x)}), as in SQL / DAX calculated columns. Tableau can't mix an aggregate with a
// row-level value; such expressions throw TranslationGap, as does anything with no faithful form.

import { TranslationGap } from '../../../write/write-powerbi/scripts/lib/powerbi/sqlexpr.mjs';

export { TranslationGap };

const AGG = { SUM: 'SUM', AVG: 'AVG', AVERAGE: 'AVG', MIN: 'MIN', MAX: 'MAX', COUNT: 'COUNT', COUNT_DISTINCT: 'COUNTD', COUNTD: 'COUNTD', APPROX_COUNT_DISTINCT: 'COUNTD',
  MEDIAN: 'MEDIAN', STDDEV: 'STDEV', STDDEV_SAMP: 'STDEV', STDEV: 'STDEV', STDDEV_POP: 'STDEVP', VARIANCE: 'VAR', VAR_SAMP: 'VAR', VAR_POP: 'VARP', ANY_VALUE: 'ATTR' };
const UNIT = { YEAR: 'year', QUARTER: 'quarter', MONTH: 'month', WEEK: 'week', DAY: 'day', HOUR: 'hour', MINUTE: 'minute', SECOND: 'second' };
const UNIT_ALIAS = { YY: 'YEAR', YYYY: 'YEAR', MM: 'MONTH', DD: 'DAY', D: 'DAY', QQ: 'QUARTER', Q: 'QUARTER', WK: 'WEEK', HH: 'HOUR', MI: 'MINUTE', SS: 'SECOND', DAYOFWEEK: 'DOW', DOW: 'DOW', DAYOFYEAR: 'DOY', DOY: 'DOY' };
// warehouses whose DAYOFWEEK is 0 = Sunday (Tableau's DATEPART('weekday') is 1 = Sunday)
const DOW0 = new Set(['snowflake', 'postgres', 'redshift', 'databricks']);

export const tstr = (s) => `"${String(s).replace(/"/g, '""')}"`;
const unparen = (f) => {
  if (!(f.startsWith('(') && f.endsWith(')'))) return f;
  let n = 0;
  for (let i = 0; i < f.length; i++) { if (f[i] === '(') n++; else if (f[i] === ')') { n--; if (n === 0 && i < f.length - 1) return f; } }
  return f.slice(1, -1);
};
export { unparen };
const P = (f) => (/^[\w.]+$|^\[[^\]]*\](\.\[[^\]]*\])?$|^"(?:[^"]|"")*"$/.test(f) ? f : `(${unparen(f)})`);

export class TableauFormula {
  constructor(env, ctx) {
    this.env = env;
    this.ctx = { conds: [], notes: [], ds: new Set(), dialect: 'snowflake', ...ctx };
  }

  note(s) { if (!this.ctx.notes.includes(s)) this.ctx.notes.push(s); }

  // combine operands: Tableau rejects an aggregate next to a row-level value
  mix(rs, f, o = {}) {
    const agg = rs.some((r) => r.agg); const row = rs.some((r) => r.row);
    if (agg && row) throw new TranslationGap('mixes an aggregate with a row-level value (Tableau needs both sides aggregated)');
    return { f, agg, row, lit: rs.every((r) => r.lit), ...o };
  }

  emit(n, sc = { inAgg: false }) {
    switch (n.t) {
      case 'num': return { f: String(n.v), dt: 'number', lit: true };
      case 'str': return { f: tstr(n.v), dt: 'string', lit: true };
      case 'bool': return { f: n.v ? 'TRUE' : 'FALSE', dt: 'bool', lit: true };
      case 'null': return { f: 'NULL', dt: null, lit: true };
      case 'paren': { const r = this.emit(n.a, sc); return { ...r, f: r.lit ? r.f : `(${unparen(r.f)})` }; }
      case 'ref': return this.ref(n, sc);
      case 'id': case 'col': throw new TranslationGap(`bare identifier ${n.name} (use a \${...} reference)`);
      case 'un': {
        const a = this.emit(n.a, sc);
        return n.op === 'NOT' ? { ...a, f: `NOT ${P(a.f)}`, dt: 'bool', lit: false } : { ...a, f: `-${P(a.f)}` };
      }
      case 'bin': return this.bin(n, sc);
      case 'isnull': { const a = this.emit(n.a, sc); return { ...a, f: `${n.not ? 'NOT ' : ''}ISNULL(${unparen(a.f)})`, dt: 'bool', lit: false }; }
      case 'distinctfrom': {
        const a = this.emit(n.a, sc); const b = this.emit(n.b, sc);
        const same = `((ISNULL(${unparen(a.f)}) AND ISNULL(${unparen(b.f)})) OR (NOT ISNULL(${unparen(a.f)}) AND NOT ISNULL(${unparen(b.f)}) AND ${P(a.f)} = ${P(b.f)}))`;
        return this.mix([a, b], n.not ? same : `NOT ${same}`, { dt: 'bool' });
      }
      case 'in': {
        const a = this.emit(n.a, sc); const list = n.list.map((x) => this.emit(x, sc));
        const f = list.every((x) => x.lit) ? `${P(a.f)} IN (${list.map((x) => x.f).join(', ')})` : `(${list.map((x) => `${P(a.f)} = ${P(x.f)}`).join(' OR ')})`;
        return this.mix([a, ...list], n.not ? `NOT (${unparen(f)})` : f, { dt: 'bool' });
      }
      case 'between': {
        const a = this.emit(n.a, sc); const lo = this.emit(n.lo, sc); const hi = this.emit(n.hi, sc);
        const f = `(${P(a.f)} >= ${P(lo.f)} AND ${P(a.f)} <= ${P(hi.f)})`;
        return this.mix([a, lo, hi], n.not ? `NOT ${f}` : f, { dt: 'bool' });
      }
      case 'like': return this.like(n, sc);
      case 'case': return this.caseExpr(n, sc);
      case 'cast': return this.cast(n, sc);
      case 'call': return this.call(n, sc);
      case 'interval': throw new TranslationGap('INTERVAL arithmetic: use DATEADD');
      default: throw new TranslationGap(`unsupported expression node ${n.t}`);
    }
  }

  ref(n, sc) {
    const name = n.name;
    if (name.startsWith('param:')) { const p = this.env.param(name.slice(6)); return { f: p.f, dt: p.dt, lit: true }; }
    if (name.startsWith('user:')) {
      if (name === 'user:email') { this.note('the signed-in user is USERNAME() in Tableau (a Tableau user name, which may not be the email address)'); return { f: 'USERNAME()', dt: 'string', lit: true }; }
      throw new TranslationGap(`user attribute ${name.slice(5)} (Tableau has no user attributes; use an entitlement table)`);
    }
    if (name.startsWith('metric:')) {
      if (sc.inAgg) throw new TranslationGap(`metric ${name.slice(7)} inside an aggregate`);
      const m = this.env.metric(name.slice(7), this.ctx);
      if (m.ds) this.ctx.ds.add(m.ds);
      if (this.ctx.mode === 'row') {
        if (!m.rowForm) throw new TranslationGap(`row-level field reads metric ${name.slice(7)}, which is not a fixed level of detail`);
        return { f: m.rowForm, dt: m.dt, row: true };
      }
      if (m.tc) this.ctx.tc = this.ctx.tc || m.tc;
      return { f: m.f, dt: m.dt, agg: true };
    }
    const c = this.env.field(name);
    if (!c) throw new TranslationGap(`unknown field ${name}`);
    if (c.ds) this.ctx.ds.add(c.ds);
    return { f: `[${c.local.replace(/\]/g, ']]')}]`, dt: c.dt, row: !sc.inAgg, field: c };
  }

  bin(n, sc) {
    const a = this.emit(n.a, sc); const b = this.emit(n.b, sc);
    const op = { AND: 'AND', OR: 'OR', '=': '=', '<>': '<>', '<': '<', '<=': '<=', '>': '>', '>=': '>=', '+': '+', '-': '-', '*': '*', '/': '/', '%': '%' }[n.op];
    if (n.op === '||') {
      // SQL concatenation: NULL in, NULL out (Tableau + on strings does the same); non-text operands go through STR()
      const s = (r) => (r.dt === 'string' ? P(r.f) : `STR(${unparen(r.f)})`);
      return this.mix([a, b], `${s(a)} + ${s(b)}`, { dt: 'string' });
    }
    if (!op) throw new TranslationGap(`operator ${n.op}`);
    if (n.op === '%') this.note('% (modulo): Tableau keeps the sign of the dividend, as SQL does');
    const cmp = ['=', '<>', '<', '<=', '>', '>=', 'AND', 'OR'].includes(n.op);
    let dt = cmp ? 'bool' : a.dt === 'date' || b.dt === 'date' ? (n.op === '-' && a.dt === 'date' && b.dt === 'date' ? 'number' : 'date') : 'number';
    if (dt === 'date' && (n.op === '+' || n.op === '-') && a.dt === 'date' && b.dt !== 'date') {
      // date ± n days
      return this.mix([a, b], `DATEADD('day', ${n.op === '-' ? `-${P(b.f)}` : unparen(b.f)}, ${unparen(a.f)})`, { dt: 'date' });
    }
    if (n.op === '-' && a.dt === 'date' && b.dt === 'date') return this.mix([a, b], `DATEDIFF('day', ${unparen(b.f)}, ${unparen(a.f)})`, { dt: 'number' });
    if (dt === 'number' && a.dt === 'string' && b.dt === 'string' && n.op === '+') dt = 'string';
    return this.mix([a, b], `${P(a.f)} ${op} ${P(b.f)}`, { dt });
  }

  like(n, sc) {
    if (n.pat.t !== 'str') throw new TranslationGap('LIKE with a non-literal pattern');
    const a = this.emit(n.a, sc);
    const pat = n.pat.v;
    const inner = pat.replace(/^%/, '').replace(/%$/, '');
    if (/[%_]/.test(inner)) throw new TranslationGap(`LIKE pattern '${pat}' (only prefix / suffix / contains patterns have a Tableau equivalent)`);
    const x = n.ci ? `LOWER(${unparen(a.f)})` : unparen(a.f);
    const lit = tstr(n.ci ? inner.toLowerCase() : inner);
    const starts = pat.startsWith('%'); const ends = pat.endsWith('%') && pat.length > 1;
    const f = starts && ends ? `CONTAINS(${x}, ${lit})` : ends ? `STARTSWITH(${x}, ${lit})` : starts ? `ENDSWITH(${x}, ${lit})` : `${P(x)} = ${lit}`;
    return { ...a, f: n.not ? `NOT ${f}` : f, dt: 'bool', lit: false };
  }

  caseExpr(n, sc) {
    // CASE WHEN a THEN x ELSE CASE WHEN b THEN y ... END END -> one IF / ELSEIF chain
    const inner = (e) => (e?.t === 'paren' ? inner(e.a) : e);
    while (!n.subject && inner(n.else)?.t === 'case' && !inner(n.else).subject) { const e = inner(n.else); n = { ...n, whens: [...n.whens, ...e.whens], else: e.else }; }
    const parts = []; const rs = [];
    if (n.subject) {
      const s = this.emit(n.subject, sc); rs.push(s);
      const whens = n.whens.map(([c, v]) => [this.emit(c, sc), this.emit(v, sc)]);
      if (whens.every(([c]) => c.lit)) {
        parts.push(`CASE ${unparen(s.f)}`, ...whens.map(([c, v]) => `WHEN ${c.f} THEN ${unparen(v.f)}`));
        whens.forEach(([c, v]) => rs.push(c, v));
      } else {
        whens.forEach(([c, v], i) => { parts.push(`${i ? 'ELSEIF' : 'IF'} ${P(s.f)} = ${P(c.f)} THEN ${unparen(v.f)}`); rs.push(c, v); });
      }
    } else {
      n.whens.forEach(([c, v], i) => {
        const rc = this.emit(c, sc); const rv = this.emit(v, sc);
        parts.push(`${i ? 'ELSEIF' : 'IF'} ${unparen(rc.f)} THEN ${unparen(rv.f)}`); rs.push(rc, rv);
      });
    }
    let dt = rs.filter((_, i) => (n.subject ? i % 2 === 0 && i > 0 : i % 2 === 1)).map((r) => r.dt).find(Boolean) || null;
    if (n.else) { const e = this.emit(n.else, sc); parts.push(`ELSE ${unparen(e.f)}`); rs.push(e); dt ||= e.dt; }
    parts.push('END');
    return this.mix(rs, parts.join(' '), { dt });
  }

  cast(n, sc) {
    const a = this.emit(n.a, sc);
    const t = String(n.type).toUpperCase();
    if (/^(NUMBER|NUMERIC|DECIMAL|DOUBLE|FLOAT|REAL|FLOAT8|FLOAT4|DEC)$/.test(t)) return { ...a, f: `FLOAT(${unparen(a.f)})`, dt: 'number' };
    if (/^(INT|INTEGER|BIGINT|SMALLINT|TINYINT|INT64|BYTEINT)$/.test(t)) return { ...a, f: `INT(${unparen(a.f)})`, dt: 'number' };
    if (/^(TEXT|VARCHAR|STRING|CHAR|NVARCHAR|NCHAR|CHARACTER)$/.test(t)) return { ...a, f: `STR(${unparen(a.f)})`, dt: 'string' };
    if (t === 'DATE') return { ...a, f: `DATE(${unparen(a.f)})`, dt: 'date' };
    if (/^(TIMESTAMP|DATETIME|TIMESTAMP_NTZ|TIMESTAMP_LTZ|TIMESTAMP_TZ|TIMESTAMPTZ)$/.test(t)) return { ...a, f: `DATETIME(${unparen(a.f)})`, dt: 'date' };
    if (t === 'BOOLEAN' || t === 'BOOL') {
      if (a.dt === 'bool') return a;
      if (a.dt === 'number') return { ...a, f: `${P(a.f)} <> 0`, dt: 'bool' };
    }
    throw new TranslationGap(`CAST to ${t}`);
  }

  unit(x) {
    const u0 = String(x?.t === 'str' ? x.v : x?.name || '').toUpperCase().replace(/S$/, '');
    if (!u0) throw new TranslationGap('date part must be a literal');
    return UNIT_ALIAS[u0] || u0;
  }

  part(u, a) {
    if (UNIT[u]) {
      if (u === 'WEEK') this.note("week number: Tableau's DATEPART('week') counts weeks from the data source's week start; the source warehouse may use ISO weeks");
      return { ...a, f: ['YEAR', 'QUARTER', 'MONTH', 'DAY'].includes(u) ? `${u}(${unparen(a.f)})` : `DATEPART('${UNIT[u]}', ${unparen(a.f)})`, dt: 'number', lit: false };
    }
    if (u === 'DOW') return { ...a, f: DOW0.has(this.ctx.dialect) ? `(DATEPART('weekday', ${unparen(a.f)}) - 1)` : `DATEPART('weekday', ${unparen(a.f)})`, dt: 'number', lit: false };
    if (u === 'DOY') return { ...a, f: `DATEPART('dayofyear', ${unparen(a.f)})`, dt: 'number', lit: false };
    throw new TranslationGap(`date part ${u}`);
  }

  trunc(u, a) {
    if (!UNIT[u]) throw new TranslationGap(`date truncation to ${u}`);
    if (u === 'WEEK') this.note("week truncation: Tableau's DATETRUNC('week') starts weeks on the data source's week start (set it to Monday to match Snowflake / Postgres)");
    return { ...a, f: `DATETRUNC('${UNIT[u]}', ${unparen(a.f)})`, dt: 'date', lit: false };
  }

  agg(fn, n, sc) {
    const tfn = AGG[fn];
    if (sc.inAgg) throw new TranslationGap(`${fn} inside another aggregate`);
    let arg;
    if (fn === 'COUNT' && (n.star || n.args[0]?.t === 'num' || n.args[0]?.t === 'str')) {
      arg = { f: this.env.rowCount(this.ctx).f };
    } else {
      if (n.args.length !== 1) throw new TranslationGap(`${fn} with ${n.args.length} arguments`);
      arg = this.emit(n.args[0], { inAgg: true });
      if (arg.agg) throw new TranslationGap(`${fn} of an aggregate`);
    }
    const inner = this.ctx.conds.length ? `IF ${this.ctx.conds.join(' AND ')} THEN ${unparen(arg.f)} END` : unparen(arg.f);
    const f = `${n.distinct && tfn === 'COUNT' ? 'COUNTD' : tfn}(${inner})`;
    const dt = ['COUNT', 'COUNTD'].includes(tfn) || n.distinct ? 'number' : ['MIN', 'MAX', 'ATTR'].includes(tfn) ? arg.dt : 'number';
    if (this.ctx.mode === 'row') return { f: `{FIXED : ${f}}`, dt, row: true };
    return { f, dt, agg: true };
  }

  call(n, sc) {
    const fn = n.fn;
    if (AGG[fn]) return this.agg(fn, n, sc);
    const A = () => n.args.map((x) => this.emit(x, sc));
    const need = (k) => { if (n.args.length < k) throw new TranslationGap(`${fn} needs ${k} arguments`); };
    let rs;
    const out = (f, dt, list = rs) => this.mix(list || [], f, { dt });
    switch (fn) {
      case 'PERCENTILE': {
        if (sc.inAgg) throw new TranslationGap('PERCENTILE inside another aggregate');
        const x = this.emit(n.args[0], { inAgg: true }); const p = this.emit(n.args[1], sc);
        const inner = this.ctx.conds.length ? `IF ${this.ctx.conds.join(' AND ')} THEN ${unparen(x.f)} END` : unparen(x.f);
        const f = `PERCENTILE(${inner}, ${p.f})`;
        return this.ctx.mode === 'row' ? { f: `{FIXED : ${f}}`, dt: 'number', row: true } : { f, dt: 'number', agg: true };
      }
      case 'COUNTIF': case 'SUMIF': throw new TranslationGap(`${fn}: write it as SUM(CASE WHEN ... THEN ... END)`);
      case 'COALESCE': case 'IFNULL': case 'NVL': case 'ISNULL': {
        rs = A(); need(2);
        const f = rs.slice(0, -1).reduceRight((acc, r) => `IFNULL(${unparen(r.f)}, ${unparen(acc)})`, rs[rs.length - 1].f);
        return out(f, rs.map((r) => r.dt).find(Boolean));
      }
      case 'NULLIF': rs = A(); need(2); return out(`IF ${P(rs[0].f)} = ${P(rs[1].f)} THEN NULL ELSE ${unparen(rs[0].f)} END`, rs[0].dt);
      case 'ZEROIFNULL': rs = A(); return out(`ZN(${unparen(rs[0].f)})`, 'number');
      case 'NULLIFZERO': rs = A(); return out(`IF ${P(rs[0].f)} = 0 THEN NULL ELSE ${unparen(rs[0].f)} END`, 'number');
      case 'DIV0': case 'DIV0NULL': rs = A(); need(2); return out(`IF ${P(rs[1].f)} = 0 THEN ${fn === 'DIV0' ? '0' : 'NULL'} ELSE ${P(rs[0].f)} / ${P(rs[1].f)} END`, 'number');
      case 'IFF': case 'IF': case 'IIF': {
        rs = A(); need(2);
        // IF ... END, not IIF(): a NULL condition goes to ELSE, as in SQL
        return out(`IF ${unparen(rs[0].f)} THEN ${unparen(rs[1].f)}${rs[2] ? ` ELSE ${unparen(rs[2].f)}` : ''} END`, rs[1].dt || rs[2]?.dt);
      }
      case 'ABS': case 'SQRT': case 'EXP': case 'LN': case 'SIGN': rs = A(); return out(`${fn}(${unparen(rs[0].f)})`, 'number');
      case 'LOG10': rs = A(); return out(`LOG(${unparen(rs[0].f)})`, 'number');
      case 'LOG': rs = A();
        if (rs.length === 1) return out(['postgres', 'redshift'].includes(this.ctx.dialect) ? `LOG(${unparen(rs[0].f)})` : `LN(${unparen(rs[0].f)})`, 'number');
        return out(['sqlserver', 'bigquery'].includes(this.ctx.dialect) ? `LOG(${unparen(rs[0].f)}, ${unparen(rs[1].f)})` : `LOG(${unparen(rs[1].f)}, ${unparen(rs[0].f)})`, 'number');
      case 'POWER': case 'POW': rs = A(); return out(`POWER(${unparen(rs[0].f)}, ${unparen(rs[1].f)})`, 'number');
      case 'ROUND': rs = A(); return out(`ROUND(${unparen(rs[0].f)}${rs[1] ? `, ${unparen(rs[1].f)}` : ''})`, 'number');
      case 'TRUNC': case 'TRUNCATE':
        if (n.args[1]?.t === 'str') { rs = A(); return this.trunc(this.unit(n.args[1]), rs[0]); }
        rs = A();
        if (!rs[1] || rs[1].f === '0') return out(`INT(${unparen(rs[0].f)})`, 'number');
        if (!rs[1].lit) throw new TranslationGap('TRUNC to a computed number of decimals');
        return out(`INT(${P(rs[0].f)} * POWER(10, ${rs[1].f})) / POWER(10, ${rs[1].f})`, 'number');
      case 'FLOOR': rs = A(); if (rs.length > 1) throw new TranslationGap('FLOOR to a step'); return out(`FLOOR(${unparen(rs[0].f)})`, 'number');
      case 'CEIL': case 'CEILING': rs = A(); if (rs.length > 1) throw new TranslationGap('CEILING to a step'); return out(`CEILING(${unparen(rs[0].f)})`, 'number');
      case 'MOD': rs = A(); need(2); return out(`${P(rs[0].f)} % ${P(rs[1].f)}`, 'number');
      case 'GREATEST': case 'LEAST': {
        rs = A(); need(2);
        // MAX(SUM(x), 1) is fine in Tableau; only aggregates mixed with row-level (non-constant) values can't be written
        if (rs.some((r) => r.agg) && rs.some((r) => !r.agg && !r.lit)) throw new TranslationGap(`${fn} of aggregates and row-level values`);
        const t = fn === 'GREATEST' ? 'MAX' : 'MIN';
        return out(rs.slice(1).reduce((acc, r) => `${t}(${unparen(acc)}, ${unparen(r.f)})`, rs[0].f), rs[0].dt);
      }
      case 'UPPER': case 'LOWER': rs = A(); return out(`${fn}(${unparen(rs[0].f)})`, 'string');
      case 'TRIM': case 'BTRIM': rs = A(); if (rs.length > 1) throw new TranslationGap('TRIM of other characters'); return out(`TRIM(${unparen(rs[0].f)})`, 'string');
      case 'LTRIM': case 'RTRIM': rs = A(); return out(`${fn}(${unparen(rs[0].f)})`, 'string');
      case 'LENGTH': case 'LEN': case 'CHAR_LENGTH': rs = A(); return out(`LEN(${unparen(rs[0].f)})`, 'number');
      case 'LEFT': case 'RIGHT': rs = A(); return out(`${fn}(${unparen(rs[0].f)}, ${unparen(rs[1].f)})`, 'string');
      case 'SUBSTR': case 'SUBSTRING': case 'MID': rs = A(); return out(`MID(${rs.map((r) => unparen(r.f)).join(', ')})`, 'string');
      case 'REPLACE': rs = A(); need(3); return out(`REPLACE(${rs.map((r) => unparen(r.f)).join(', ')})`, 'string');
      case 'CONCAT': rs = A(); return out(rs.map((r) => (r.dt === 'string' ? P(r.f) : `STR(${unparen(r.f)})`)).join(' + '), 'string');
      case 'CONTAINS': case 'STARTSWITH': case 'ENDSWITH': rs = A(); return out(`${fn}(${unparen(rs[0].f)}, ${unparen(rs[1].f)})`, 'bool');
      case 'POSITION': case 'STRPOS': case 'CHARINDEX': case 'INSTR': {
        rs = A();
        const [needle, hay] = fn === 'STRPOS' || fn === 'INSTR' ? [rs[1], rs[0]] : [rs[0], rs[1]];
        return out(`FIND(${unparen(hay.f)}, ${unparen(needle.f)})`, 'number');
      }
      case 'SPLIT_PART': rs = A(); need(3); return out(`SPLIT(${rs.map((r) => unparen(r.f)).join(', ')})`, 'string');
      case 'CURRENT_DATE': case 'TODAY': case 'GETDATE_DATE': return { f: 'TODAY()', dt: 'date', lit: true };
      case 'CURRENT_TIMESTAMP': case 'NOW': case 'GETDATE': case 'SYSDATE': case 'SYSTIMESTAMP':
        this.note('NOW(): Tableau uses the data source / server clock');
        return { f: 'NOW()', dt: 'date', lit: true };
      case 'YEAR': case 'MONTH': case 'DAY': case 'QUARTER': case 'HOUR': case 'MINUTE': case 'SECOND': rs = A(); return this.part(fn, rs[0]);
      case 'DAYOFWEEK': case 'DOW': rs = A(); return this.part('DOW', rs[0]);
      case 'DOY': rs = A(); return this.part('DOY', rs[0]);
      case 'WEEK': case 'WEEKOFYEAR': rs = A(); return this.part('WEEK', rs[0]);
      case 'EXTRACT': case 'DATE_PART': case 'DATEPART': return this.part(this.unit(n.args[0]), this.emit(n.args[1], sc));
      case 'DATE_TRUNC': case 'DATETRUNC': {
        const [u, x] = this.ctx.dialect === 'bigquery' ? [n.args[1], n.args[0]] : [n.args[0], n.args[1]];
        return this.trunc(this.unit(u), this.emit(x, sc));
      }
      case 'DATEDIFF': case 'DATE_DIFF': case 'TIMESTAMPDIFF': {
        let [u, a, b] = n.args;
        if (this.ctx.dialect === 'bigquery') [b, a, u] = n.args;
        const unit = this.unit(u);
        if (!UNIT[unit]) throw new TranslationGap(`DATEDIFF ${unit}`);
        const ra = this.emit(a, sc); const rb = this.emit(b, sc);
        if (unit === 'WEEK') this.note("DATEDIFF('week') counts week boundaries from the data source's week start");
        return this.mix([ra, rb], `DATEDIFF('${UNIT[unit]}', ${unparen(ra.f)}, ${unparen(rb.f)})`, { dt: 'number' });
      }
      case 'DATEADD': case 'DATE_ADD': case 'TIMESTAMPADD': case 'ADD_MONTHS': {
        if (fn === 'ADD_MONTHS') { rs = A(); return out(`DATEADD('month', ${unparen(rs[1].f)}, ${unparen(rs[0].f)})`, 'date'); }
        const [u, k, d] = n.args; const unit = this.unit(u);
        if (!UNIT[unit]) throw new TranslationGap(`DATEADD ${unit}`);
        const rk = this.emit(k, sc); const rd = this.emit(d, sc);
        return this.mix([rk, rd], `DATEADD('${UNIT[unit]}', ${unparen(rk.f)}, ${unparen(rd.f)})`, { dt: 'date' });
      }
      case 'TO_DATE': case 'DATE': rs = A();
        if (rs.length === 3) return out(`MAKEDATE(${rs.map((r) => unparen(r.f)).join(', ')})`, 'date');
        if (rs.length > 1) throw new TranslationGap(`${fn} with a format string`);
        return out(`DATE(${unparen(rs[0].f)})`, 'date');
      case 'TO_CHAR': case 'TO_VARCHAR': rs = A(); if (rs.length > 1) throw new TranslationGap(`${fn} with a format string (set a default format on the field)`); return out(`STR(${unparen(rs[0].f)})`, 'string');
      case 'TO_NUMBER': case 'TO_DECIMAL': case 'TO_DOUBLE': rs = A(); if (rs.length > 1) throw new TranslationGap(`${fn} with a format`); return out(`FLOAT(${unparen(rs[0].f)})`, 'number');
      case 'MONTHNAME': rs = A(); return out(`LEFT(DATENAME('month', ${unparen(rs[0].f)}), 3)`, 'string');
      case 'MONTHNAME_FULL': rs = A(); return out(`DATENAME('month', ${unparen(rs[0].f)})`, 'string');
      case 'DAYNAME': rs = A(); return out(`LEFT(DATENAME('weekday', ${unparen(rs[0].f)}), 3)`, 'string');
      case 'DAYNAME_FULL': rs = A(); return out(`DATENAME('weekday', ${unparen(rs[0].f)})`, 'string');
      case 'LOOKUP': throw new TranslationGap('LOOKUP from another table (Tableau calcs cannot look up a row of another logical table; relate the tables or join them in the data source)');
      default: throw new TranslationGap(`function ${fn}()`);
    }
  }
}
