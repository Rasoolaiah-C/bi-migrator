// Power BI semantic model -> Omni model files (views, relationships, topics).
//
// DAX measures -> Omni measures:
//   SUM/AVERAGE/MIN/MAX/MEDIAN/DISTINCTCOUNT/COUNTROWS/COUNT -> aggregate_type (+ sql)
//   CALCULATE(agg, col = v, col IN {..}, FILTER(T, pred)) -> measure filters
//   CALCULATE(agg, ALL/ALLEXCEPT/ALLSELECTED)  -> level_of_detail
//   SUMX(T, row expr)                          -> hidden helper dimension + aggregate
//   AVERAGEX(VALUES(T[c]), [M])                -> level_of_detail always_include
//   DIVIDE/arithmetic/IF/SWITCH over measures  -> derived measure (sql over ${view.measure})
// Calculated columns -> dimensions with warehouse SQL (dialect from the Power Query source).
// Anything else -> TranslationGap: a NULL placeholder that keeps the DAX, listed as a gap.

import { parseDax, TranslationGap, walk } from '../../../lib/powerbi/daxparse.mjs';
import { parseM, mParameters } from '../../../lib/powerbi/mparse.mjs';
import { calcTableSource, warehouseLike } from '../../../lib/powerbi/calctable.mjs';

export const snake = (s) => {
  let x = String(s).replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2').normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/%/g, ' pct ').replace(/#/g, ' num ').replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '').toLowerCase();
  if (!x) x = 'field';
  if (/^[0-9]/.test(x)) x = `f_${x}`;
  return x;
};

const AGG = { SUM: 'sum', AVERAGE: 'average', MIN: 'min', MAX: 'max', MEDIAN: 'median', DISTINCTCOUNT: 'count_distinct', DISTINCTCOUNTNOBLANK: 'count_distinct', COUNT: 'count', COUNTA: 'count' };
const AGGX = { SUMX: 'sum', AVERAGEX: 'average', MINX: 'min', MAXX: 'max', MEDIANX: 'median', COUNTX: 'count', COUNTAX: 'count' };
const TIME_INTEL = /^(TOTALYTD|TOTALQTD|TOTALMTD|DATESYTD|DATESQTD|DATESMTD|SAMEPERIODLASTYEAR|DATEADD|PARALLELPERIOD|PREVIOUS\w+|NEXT\w+|DATESINPERIOD|DATESBETWEEN|OPENINGBALANCE\w+|CLOSINGBALANCE\w+|STARTOF\w+|ENDOF\w+|FIRSTDATE|LASTDATE)$/;
const OPS = { '=': 'is', '<>': 'not', '>': 'greater_than', '>=': 'greater_than_or_equal_to', '<': 'less_than', '<=': 'less_than_or_equal_to' };
const FLIP = { '>': '<', '<': '>', '>=': '<=', '<=': '>=', '=': '=', '<>': '<>' };

// ------------------------------------------------------------------ SQL dialects
const DIALECT = {
  snowflake: { q: (c) => `"${c.replace(/"/g, '""')}"`, str: 'VARCHAR' },
  postgres: { q: (c) => `"${c.replace(/"/g, '""')}"`, str: 'VARCHAR' },
  redshift: { q: (c) => `"${c.replace(/"/g, '""')}"`, str: 'VARCHAR' },
  oracle: { q: (c) => `"${c.replace(/"/g, '""')}"`, str: 'VARCHAR2(4000)' },
  bigquery: { q: (c) => `\`${c}\``, str: 'STRING' },
  databricks: { q: (c) => `\`${c}\``, str: 'STRING' },
  mysql: { q: (c) => `\`${c}\``, str: 'CHAR' },
  sqlserver: { q: (c) => `[${c.replace(/]/g, ']]')}]`, str: 'NVARCHAR(4000)' },
  teradata: { q: (c) => `"${c}"`, str: 'VARCHAR(4000)' },
};
const sqlStr = (s) => `'${String(s).replace(/'/g, "''")}'`;

export class OmniModel {
  constructor(pbi, opts = {}) {
    this.pbi = pbi;
    this.opts = opts;
    this.gaps = [...(pbi.notes || [])];
    this.warnings = [];
    this.views = new Map();      // pbi table name (lower) -> view
    this.measureIndex = new Map(); // pbi measure name (lower) -> { table, measure }
    this.memo = new Map();
    this.inProgress = new Set();
    this.relationships = [];
    this.topics = [];
  }

  // ------------------------------------------------------------------ build
  build() {
    const params = mParameters(this.pbi.model.expressions);
    const usedNames = new Set();
    for (const t of this.pbi.model.tables) {
      if (/^(DateTableTemplate_|LocalDateTable_)/.test(t.name)) continue; // auto date/time tables
      const part = t.partitions?.[0];
      let src;
      if (!part) src = { kind: 'unsupported', detail: 'no partition' };
      else if (part.source?.type === 'calculated') {
        // a date table or a what-if series the warehouse can generate becomes a SQL view
        src = calcTableSource(part.source.expression, warehouseLike(this.pbi.model.tables, parseM, params)) || { kind: 'calculated', detail: part.source.expression };
        if (src.synthesized) this.warnings.push(`[${t.name}] calculated table ${part.source.expression.trim().slice(0, 60)} -> an Omni SQL view that generates the same rows on ${src.class}; verify with parity`);
      }
      else if (part.source?.type === 'm' || part.source?.expression) src = parseM(part.source.expression, params);
      else src = { kind: 'unsupported', detail: `partition source '${part.source?.type}'` };
      let name = snake(t.name); let k = 2;
      while (usedNames.has(name)) name = `${snake(t.name)}_${k++}`;
      usedNames.add(name);
      const view = { name, pbi: t, src, dims: new Map(), measures: new Map(), colMap: new Map(), fieldNames: new Set(), skipped: false };
      this.views.set(t.name.toLowerCase(), view);
      if (src.kind === 'calculated') {
        this.gaps.push({ kind: 'table', table: t.name, detail: `calculated table (${String(src.detail).slice(0, 60)}…) has no warehouse table — build it as a warehouse view/table (date tables: use Omni's built-in timeframes on the date dimension instead)` });
        view.skipped = true;
      } else if (src.kind === 'file' || src.kind === 'unsupported') {
        this.gaps.push({ kind: 'table', table: t.name, detail: `source ${src.detail}: Omni reads from a warehouse — land this data first (with your ETL/ELT tool or a CSV export), then rerun with --sources` });
        view.skipped = true;
      } else if (src.steps?.length) {
        this.warnings.push(`[${t.name}] Power Query steps not carried into Omni (the view reads the source table as-is): ${src.steps.join(', ')} — verify with parity or move them into a warehouse view`);
      }
      if (src.class) this.dialectClass ||= src.class;
    }
    this.dialect = DIALECT[this.opts.dialect || this.dialectClass || 'snowflake'] || DIALECT.snowflake;
    this.dialectName = this.opts.dialect || this.dialectClass || 'snowflake';
    const classes = new Set([...this.views.values()].map((v) => v.src.class).filter(Boolean));
    if (classes.size > 1) this.gaps.push({ kind: 'connection', detail: `tables come from several warehouses (${[...classes].join(', ')}); an Omni model has one connection — split the model or consolidate the data` });

    for (const v of this.views.values()) for (const m of v.pbi.measures || []) this.measureIndex.set(m.name.toLowerCase(), { table: v.pbi.name, measure: m });
    for (const v of this.views.values()) this.addDataColumns(v);
    for (const v of this.views.values()) for (const c of v.pbi.columns.filter((x) => x.type === 'calculated')) this.calcColumn(v, c);
    this.addRelationships();
    for (const v of this.views.values()) for (const m of v.pbi.measures || []) this.measure(v.pbi.name, m.name);
    this.addTopics();
    this.addSecurity();
    return this;
  }

  fieldName(view, base) {
    let n = snake(base); let k = 2;
    while (view.fieldNames.has(n)) n = `${snake(base)}_${k++}`;
    view.fieldNames.add(n);
    return n;
  }

  addDataColumns(v) {
    for (const c of v.pbi.columns) {
      if (c.type === 'calculated' || c.type === 'calculatedTableColumn') continue;
      const physical = v.src.renames?.[c.sourceColumn || c.name] || c.sourceColumn || c.name;
      const field = this.fieldName(v, c.name);
      const d = { sql: this.dialect.q(physical) };
      if (snake(c.name) !== c.name || c.name !== physical) d.label = c.name;
      if (c.isHidden) d.hidden = true;
      if (c.description) d.description = c.description;
      if (c.displayFolder) d.group_label = c.displayFolder;
      const fmt = omniFormat(c.formatString);
      if (fmt) d.format = fmt;
      v.dims.set(field, d);
      v.colMap.set(c.name.toLowerCase(), field);
    }
  }

  // ------------------------------------------------------------------ references
  view(table) {
    const v = this.views.get(String(table).toLowerCase());
    if (!v) throw new TranslationGap(`table '${table}' not in the model`);
    if (v.skipped) throw new TranslationGap(`table '${table}' has no warehouse source in Omni`);
    return v;
  }

  col(table, name) {
    const v = this.view(table);
    const f = v.colMap.get(String(name).toLowerCase());
    if (!f) throw new TranslationGap(`column ${table}[${name}] not found (or not translated)`);
    return { view: v, field: f, ref: `\${${v.name}.${f}}`, key: `${v.name}.${f}` };
  }

  // [Name] -> measure on any table, or a column of the home table (row context)
  bracket(name, homeTable) {
    if (this.measureIndex.has(name.toLowerCase())) return { measure: this.measureIndex.get(name.toLowerCase()) };
    if (homeTable) return { column: this.col(homeTable, name) };
    throw new TranslationGap(`[${name}] is neither a measure nor a column of the current table`);
  }

  related(a, b) {
    return this.relationships.some((r) => (r.fromView === a && r.toView === b) || (r.fromView === b && r.toView === a));
  }

  // ------------------------------------------------------------------ calculated columns -> dimensions
  calcColumn(v, c) {
    const field = this.fieldName(v, c.name);
    v.colMap.set(c.name.toLowerCase(), field);
    const d = { label: c.name };
    if (c.isHidden) d.hidden = true;
    try {
      if (v.skipped) throw new TranslationGap('table has no warehouse source');
      const ast = parseDax(c.expression);
      d.sql = this.rowSql(ast, v.pbi.name, {});
      d.description = `Power BI: ${oneLine(c.expression)}`;
    } catch (e) {
      if (!(e instanceof TranslationGap)) throw e;
      d.sql = 'NULL';
      d.description = `UNTRANSLATED Power BI calculated column — ${e.message}. Original DAX: ${oneLine(c.expression)}`;
      this.gaps.push({ kind: 'calc', table: v.pbi.name, field: c.name, formula: c.expression, detail: e.message });
    }
    v.dims.set(field, d);
  }

  rowSql(n, home, env) {
    const R = (x) => this.rowSql(x, home, env);
    const D = this.dialectName;
    switch (n.t) {
      case 'num': return n.v;
      case 'str': return sqlStr(n.v);
      case 'col': return this.col(n.table, n.name).ref;
      case 'mref': {
        if (env[n.name]) return env[n.name];
        const b = this.bracket(n.name, home);
        if (b.measure) throw new TranslationGap(`measure [${n.name}] inside a row-level expression (context transition)`);
        return b.column.ref;
      }
      case 'ident': if (env[n.name]) return env[n.name]; throw new TranslationGap(`identifier ${n.name}`);
      case 'var': { const e2 = { ...env }; for (const [k, x] of n.vars) e2[k] = `(${this.rowSql(x, home, e2)})`; return this.rowSql(n.ret, home, e2); }
      case 'un': return n.op === 'NOT' ? `NOT (${R(n.e)})` : `-(${R(n.e)})`;
      case 'in': {
        if (n.list.t !== 'list') throw new TranslationGap('IN over a table expression');
        return `${R(n.e)} ${n.not ? 'NOT IN' : 'IN'} (${n.list.items.map(R).join(', ')})`;
      }
      case 'bin': {
        const L = R(n.l); const Rr = R(n.r);
        switch (n.op) {
          case '&&': return `(${L} AND ${Rr})`;
          case '||': return `(${L} OR ${Rr})`;
          case '&': return this.concat([L, Rr]);
          case '/': return `(${L}) / NULLIF(${Rr}, 0)`;
          default: return `${L} ${n.op} ${Rr}`;
        }
      }
      case 'call': return this.rowCall(n, home, env, R, D);
      default: throw new TranslationGap(`unsupported DAX node ${n.t}`);
    }
  }

  concat(parts) {
    const s = this.dialect.str;
    return `CONCAT(${parts.map((p) => `COALESCE(CAST(${p} AS ${s}), '')`).join(', ')})`;
  }

  rowCall(n, home, env, R, D) {
    const a = n.args;
    const A = (k) => R(a[k]);
    switch (n.fn) {
      case 'RELATED': {
        if (a[0]?.t !== 'col') throw new TranslationGap('RELATED() of a non-column');
        const c = this.col(a[0].table, a[0].name);
        if (!this.related(this.view(home).name, c.view.name)) this.warnings.push(`RELATED(${a[0].table}[${a[0].name}]) -> \${${c.key}}: needs the relationship to be joined in the topic`);
        return c.ref;
      }
      case 'LOOKUPVALUE': {
        if (a.length !== 3 || a[0].t !== 'col' || a[1].t !== 'col') throw new TranslationGap('LOOKUPVALUE with more than one search pair');
        const target = this.col(a[0].table, a[0].name);
        if (!this.related(this.view(home).name, target.view.name)) throw new TranslationGap(`LOOKUPVALUE into ${a[0].table} without a relationship`);
        this.warnings.push(`LOOKUPVALUE(${a[0].table}[${a[0].name}], …) -> \${${target.key}} through the existing relationship; verify it uses the same key`);
        return target.ref;
      }
      case 'IF': return `CASE WHEN ${A(0)} THEN ${a[1] ? A(1) : 'NULL'} ELSE ${a[2] ? A(2) : 'NULL'} END`;
      case 'SWITCH': return switchSql(a, R);
      case 'BLANK': return 'NULL';
      case 'TRUE': return 'TRUE';
      case 'FALSE': return 'FALSE';
      case 'ISBLANK': return `(${A(0)} IS NULL)`;
      case 'COALESCE': return `COALESCE(${a.map(R).join(', ')})`;
      case 'AND': return `(${A(0)} AND ${A(1)})`;
      case 'OR': return `(${A(0)} OR ${A(1)})`;
      case 'NOT': return `NOT (${A(0)})`;
      case 'DIVIDE': return a[2] ? `COALESCE((${A(0)}) / NULLIF(${A(1)}, 0), ${A(2)})` : `(${A(0)}) / NULLIF(${A(1)}, 0)`;
      case 'CONCATENATE': return this.concat([A(0), A(1)]);
      case 'COMBINEVALUES': return this.concat(a.slice(1).flatMap((x, k) => (k ? [A(0), R(x)] : [R(x)])));
      case 'WEEKNUM':
        this.warnings.push('WEEKNUM -> EXTRACT(WEEK …): ISO weeks (Monday start); DAX defaults to Sunday-start weeks');
        return D === 'sqlserver' ? `DATEPART(iso_week, ${A(0)})` : `EXTRACT(WEEK FROM ${A(0)})`;
      case 'FIND': case 'SEARCH': {
        if (a[3] === undefined && a.length < 4) this.warnings.push(`${n.fn}() -> position search; DAX errors when the text is missing, SQL returns 0`);
        if (a[2]) throw new TranslationGap(`${n.fn}() with a start position`);
        const s = n.fn === 'SEARCH' ? `LOWER(${A(1)})` : A(1); const f = n.fn === 'SEARCH' ? `LOWER(${A(0)})` : A(0);
        if (D === 'bigquery') return `STRPOS(${s}, ${f})`;
        if (D === 'sqlserver') return `CHARINDEX(${f}, ${s})`;
        return `POSITION(${f} IN ${s})`;
      }
      case 'LEFT': return D === 'bigquery' ? `SUBSTR(${A(0)}, 1, ${a[1] ? A(1) : 1})` : `LEFT(${A(0)}, ${a[1] ? A(1) : 1})`;
      case 'RIGHT': return D === 'bigquery' ? `SUBSTR(${A(0)}, -(${a[1] ? A(1) : 1}))` : `RIGHT(${A(0)}, ${a[1] ? A(1) : 1})`;
      case 'MID': return `SUBSTR(${A(0)}, ${A(1)}, ${A(2)})`;
      case 'LEN': return D === 'sqlserver' ? `LEN(${A(0)})` : `LENGTH(${A(0)})`;
      case 'UPPER': case 'LOWER': case 'TRIM': case 'ABS': case 'SQRT': case 'EXP': case 'LN': return `${n.fn}(${A(0)})`;
      case 'SUBSTITUTE': return `REPLACE(${A(0)}, ${A(1)}, ${A(2)})`;
      case 'ROUND': return `ROUND(${A(0)}, ${a[1] ? A(1) : 0})`;
      case 'ROUNDUP': return a[1] && a[1].v !== '0' ? (() => { throw new TranslationGap('ROUNDUP with digits'); })() : `CEIL(${A(0)})`;
      case 'ROUNDDOWN': case 'TRUNC': return a[1] && a[1].v !== '0' ? `TRUNC(${A(0)}, ${A(1)})` : `TRUNC(${A(0)})`;
      case 'INT': return `FLOOR(${A(0)})`;
      case 'MOD': return `MOD(${A(0)}, ${A(1)})`;
      case 'POWER': return `POWER(${A(0)}, ${A(1)})`;
      case 'MIN': return `LEAST(${A(0)}, ${A(1)})`;
      case 'MAX': return `GREATEST(${A(0)}, ${A(1)})`;
      case 'VALUE': return `CAST(${A(0)} AS DOUBLE PRECISION)`;
      case 'TODAY': return D === 'sqlserver' ? 'CAST(GETDATE() AS DATE)' : 'CURRENT_DATE';
      case 'NOW': return D === 'sqlserver' ? 'GETDATE()' : 'CURRENT_TIMESTAMP';
      case 'FORMAT': {
        // FORMAT(date, "yyyy-MM" / "MMM" / "MMMM" / "dd" …) -> the warehouse's date formatting
        const pat = a[1]?.t === 'str' ? a[1].v : null;
        if (!pat || !/^[yMdHhmsQ\s\-\/:.,]+$/.test(pat) || !/[yMd]/.test(pat)) throw new TranslationGap(`FORMAT(..., ${pat ? `"${pat}"` : '?'}) in a column: number patterns have no SQL mapping (set the field's format instead)`);
        const x = A(0);
        const tok = (map) => pat.replace(/MMMM|MMM|MM|M|yyyy|yy|dd|d|HH|mm|ss/g, (t) => map[t] ?? t);
        if (D === 'sqlserver') return `FORMAT(${x}, '${pat}')`;
        if (D === 'databricks') return `date_format(${x}, '${pat}')`;
        if (D === 'bigquery') return `FORMAT_DATE('${tok({ MMMM: '%B', MMM: '%b', MM: '%m', M: '%m', yyyy: '%Y', yy: '%y', dd: '%d', d: '%d', HH: '%H', mm: '%M', ss: '%S' })}', ${x})`;
        if (D === 'mysql') return `DATE_FORMAT(${x}, '${tok({ MMMM: '%M', MMM: '%b', MM: '%m', M: '%c', yyyy: '%Y', yy: '%y', dd: '%d', d: '%e', HH: '%H', mm: '%i', ss: '%s' })}')`;
        return `TO_CHAR(${x}, '${tok({ MMMM: 'FMMonth', MMM: 'Mon', MM: 'MM', M: 'FMMM', yyyy: 'YYYY', yy: 'YY', dd: 'DD', d: 'FMDD', HH: 'HH24', mm: 'MI', ss: 'SS' })}')`;
      }
      case 'YEAR': case 'MONTH': case 'DAY': case 'QUARTER': case 'HOUR': case 'MINUTE':
        return D === 'sqlserver' ? `DATEPART(${n.fn.toLowerCase()}, ${A(0)})` : `EXTRACT(${n.fn} FROM ${A(0)})`;
      case 'DATE': {
        const f = { snowflake: 'DATE_FROM_PARTS', postgres: 'MAKE_DATE', redshift: 'TO_DATE', bigquery: 'DATE', databricks: 'MAKE_DATE', sqlserver: 'DATEFROMPARTS', mysql: 'MAKEDATE' }[D];
        if (!f || D === 'redshift' || D === 'mysql') throw new TranslationGap(`DATE() for ${D}`);
        return `${f}(${A(0)}, ${A(1)}, ${A(2)})`;
      }
      case 'EOMONTH': {
        if (a[1] && !(a[1].t === 'num' && a[1].v === '0')) throw new TranslationGap('EOMONTH with a month offset');
        return D === 'sqlserver' ? `EOMONTH(${A(0)})` : D === 'postgres' ? `(DATE_TRUNC('month', ${A(0)}) + INTERVAL '1 month - 1 day')::date` : `LAST_DAY(${A(0)})`;
      }
      case 'DATEDIFF': {
        const unit = a[2]?.name?.toUpperCase?.() || a[2]?.v;
        if (!/^(DAY|WEEK|MONTH|QUARTER|YEAR|HOUR|MINUTE|SECOND)$/.test(unit || '')) throw new TranslationGap('DATEDIFF with an unknown interval');
        this.warnings.push('DATEDIFF counts interval boundaries crossed, as DAX does; verify week/quarter results on your warehouse');
        if (['snowflake', 'redshift', 'databricks'].includes(D)) return `DATEDIFF('${unit.toLowerCase()}', ${A(0)}, ${A(1)})`;
        if (D === 'sqlserver') return `DATEDIFF(${unit.toLowerCase()}, ${A(0)}, ${A(1)})`;
        if (D === 'bigquery') return `DATE_DIFF(CAST(${A(1)} AS DATE), CAST(${A(0)} AS DATE), ${unit})`;
        if (D === 'postgres' && unit === 'DAY') return `(CAST(${A(1)} AS DATE) - CAST(${A(0)} AS DATE))`;
        if (D === 'postgres' && unit === 'YEAR') return `(EXTRACT(YEAR FROM ${A(1)}) - EXTRACT(YEAR FROM ${A(0)}))`;
        throw new TranslationGap(`DATEDIFF(${unit}) for ${D}`);
      }
      case 'EDATE': {
        if (['snowflake', 'redshift'].includes(D)) return `DATEADD('month', ${A(1)}, ${A(0)})`;
        if (D === 'sqlserver') return `DATEADD(month, ${A(1)}, ${A(0)})`;
        if (D === 'bigquery') return `DATE_ADD(${A(0)}, INTERVAL ${A(1)} MONTH)`;
        if (D === 'databricks') return `ADD_MONTHS(${A(0)}, ${A(1)})`;
        return `(${A(0)} + (${A(1)}) * INTERVAL '1 month')`;
      }
      default:
        throw new TranslationGap(`function ${n.fn}() has no row-level SQL mapping`);
    }
  }

  // ------------------------------------------------------------------ measures
  measure(table, name) {
    const key = name.toLowerCase();
    if (this.memo.has(key)) return this.memo.get(key);
    const entry = this.measureIndex.get(key);
    if (!entry) throw new TranslationGap(`measure [${name}] not found`);
    if (this.inProgress.has(key)) throw new TranslationGap(`circular reference through [${name}]`);
    this.inProgress.add(key);
    const m = entry.measure;
    const v = this.views.get(entry.table.toLowerCase());
    const field = this.fieldName(v, m.name);
    const out = { view: v.name, field, ref: `\${${v.name}.${field}}`, spec: null };
    this.memo.set(key, out); // early, so derived references resolve by name
    let spec;
    try {
      if (v.skipped) throw new TranslationGap('home table has no warehouse source');
      const ast = parseDax(m.expression);
      const s = this.mspec(ast, entry.table, {}, { name: m.name, n: 0, view: v });
      spec = s.agg ? s.spec : { sql: s.sql };
      out.spec = s.agg ? s : null;
      spec.description = `Power BI: ${oneLine(m.expression)}`;
    } catch (e) {
      if (!(e instanceof TranslationGap)) { this.inProgress.delete(key); throw e; }
      spec = { sql: 'NULL', description: `UNTRANSLATED Power BI measure — ${e.message}. Original DAX: ${oneLine(m.expression)}` };
      this.gaps.push({ kind: 'calc', table: entry.table, field: m.name, formula: m.expression, detail: e.message });
      out.untranslated = true;
    }
    this.inProgress.delete(key);
    const d = { label: m.name, ...spec };
    const fmt = omniFormat(m.formatString);
    if (fmt) d.format = fmt;
    if (m.displayFolder) d.group_label = m.displayFolder;
    if (m.isHidden) d.hidden = true;
    v.measures.set(field, d);
    return out;
  }

  // measure-context translation. Returns { agg:true, spec, view } for a (filtered/LOD) aggregate,
  // or { agg:false, sql } for a derived expression over other measures.
  mspec(n, home, env, ctx) {
    switch (n.t) {
      case 'var': {
        const e2 = { ...env };
        for (const [k, x] of n.vars) e2[k] = this.mspec(x, home, e2, ctx);
        return this.mspec(n.ret, home, e2, ctx);
      }
      case 'ident': {
        if (env[n.name]) return env[n.name];
        throw new TranslationGap(`identifier ${n.name} in a measure`);
      }
      case 'mref': {
        if (env[n.name]) return env[n.name];
        const b = this.bracket(n.name, null);
        const t = this.measure(b.measure.table, b.measure.measure.name);
        if (t.untranslated) throw new TranslationGap(`depends on untranslated measure [${n.name}]`);
        return { agg: false, sql: t.ref, measureRef: t };
      }
      case 'num': return { agg: false, sql: n.v };
      case 'str': return { agg: false, sql: sqlStr(n.v) };
      case 'col': throw new TranslationGap(`bare column ${n.table}[${n.name}] in a measure (needs an aggregation)`);
      case 'un': return { agg: false, sql: n.op === 'NOT' ? `NOT (${this.dsql(n.e, home, env, ctx)})` : `-(${this.dsql(n.e, home, env, ctx)})` };
      case 'bin': {
        const L = this.dsql(n.l, home, env, ctx); const R = this.dsql(n.r, home, env, ctx);
        const op = { '&&': 'AND', '||': 'OR' }[n.op];
        if (op) return { agg: false, sql: `(${L} ${op} ${R})` };
        if (n.op === '&') return { agg: false, sql: this.concat([L, R]) };
        if (n.op === '/') return { agg: false, sql: `${L} / NULLIF(${R}, 0)` };
        return { agg: false, sql: `${L} ${n.op} ${R}` };
      }
      case 'call': return this.mcall(n, home, env, ctx);
      default: throw new TranslationGap(`unsupported DAX in a measure (${n.t})`);
    }
  }

  // derived SQL for a sub-expression; aggregates are hoisted into hidden helper measures
  dsql(n, home, env, ctx) {
    const s = this.mspec(n, home, env, ctx);
    if (!s.agg) {
      // parenthesize only compound expressions (operators outside string literals)
      const bare = s.sql.replace(/'(?:[^']|'')*'/g, "''");
      const compound = /^CASE\b/.test(bare) ? false : /[+\-*/<>=|]|\bAND\b|\bOR\b|\bNOT\b|\bIS\b/i.test(bare.replace(/^\$\{[^}]+\}$/, ''));
      return compound ? `(${s.sql})` : s.sql;
    }
    const v = s.view;
    const field = this.fieldName(v, `${ctx.name}_part_${++ctx.n}`);
    v.measures.set(field, { ...s.spec, hidden: true, description: `helper for "${ctx.name}"` });
    return `\${${v.name}.${field}}`;
  }

  aggOf(fn, colNode, home) {
    if (colNode?.t === 'mref') { const b = this.bracket(colNode.name, home); if (b.column) colNode = { t: 'colres', c: b.column }; else throw new TranslationGap(`${fn}() over a measure`); }
    if (colNode?.t !== 'col' && colNode?.t !== 'colres') throw new TranslationGap(`${fn}() over a non-column`);
    const c = colNode.t === 'colres' ? colNode.c : this.col(colNode.table, colNode.name);
    if (fn === 'COUNT' || fn === 'COUNTA') this.warnings.push(`${fn}(${c.key}) -> Omni count of non-null values; verify`);
    if (fn === 'DISTINCTCOUNT') this.warnings.push(`DISTINCTCOUNT(${c.key}) -> count_distinct ignores NULLs (DAX counts BLANK as a value)`);
    return { agg: true, view: c.view, spec: { aggregate_type: AGG[fn], sql: c.ref } };
  }

  // table argument of COUNTROWS / X-iterators -> { table, filters[] , distinctCol? }
  tableArg(n, home) {
    if (n.t === 'ident' || n.t === 'tab') return { table: n.name, filters: [] };
    if (n.t === 'call' && n.fn === 'FILTER') {
      const base = this.tableArg(n.args[0], home);
      const allBase = n.args[0].t === 'call' && n.args[0].fn === 'ALL';
      return { ...base, filters: [...base.filters, ...this.predicate(n.args[1], base.table, !allBase ? false : true)], cancelAll: allBase };
    }
    if (n.t === 'call' && n.fn === 'ALL' && n.args.length === 1 && (n.args[0].t === 'ident' || n.args[0].t === 'tab')) return { table: n.args[0].name, filters: [], cancelAll: true };
    if (n.t === 'call' && (n.fn === 'VALUES' || n.fn === 'DISTINCT') && n.args[0]?.t === 'col') return { table: n.args[0].table, filters: [], distinctCol: this.col(n.args[0].table, n.args[0].name) };
    throw new TranslationGap(`table expression ${n.fn || n.t}() as an iterator/filter table`);
  }

  // boolean predicate -> [{ key, cond: {op: value}, cancel }]
  predicate(n, table, cancel) {
    if (n.t === 'bin' && n.op === '&&') return [...this.predicate(n.l, table, cancel), ...this.predicate(n.r, table, cancel)];
    const lit = (x) => {
      if (x.t === 'num') return Number(x.v);
      if (x.t === 'str') return x.v;
      if (x.t === 'call' && (x.fn === 'TRUE' || x.fn === 'FALSE') && !x.args.length) return x.fn === 'TRUE';
      if (x.t === 'un' && x.op === '-' && x.e.t === 'num') return -Number(x.e.v);
      return undefined;
    };
    const colOf = (x) => {
      if (x.t === 'col') return this.col(x.table, x.name);
      if (x.t === 'mref' && table) { const b = this.bracket(x.name, table); if (b.column) return b.column; }
      return null;
    };
    if (n.t === 'bin' && OPS[n.op]) {
      let c = colOf(n.l); let v = lit(n.r); let op = n.op;
      if (!c) { c = colOf(n.r); v = lit(n.l); op = FLIP[n.op]; }
      if (!c || v === undefined) throw new TranslationGap('filter predicate compares a measure or an expression (not column vs literal)');
      return [{ key: c.key, cond: { [OPS[op]]: v }, cancel }];
    }
    if (n.t === 'in') {
      const c = colOf(n.e);
      const vals = n.list.t === 'list' ? n.list.items.map(lit) : [undefined];
      if (!c || vals.some((x) => x === undefined)) throw new TranslationGap('IN filter over a non-literal list');
      return [{ key: c.key, cond: { [n.not ? 'not' : 'is']: vals }, cancel }];
    }
    if (n.t === 'un' && n.op === 'NOT' || (n.t === 'call' && n.fn === 'NOT')) {
      const inner = n.e || n.args[0];
      const r = this.predicate(inner, table, cancel);
      if (r.length !== 1) throw new TranslationGap('NOT over a compound predicate');
      const [k, val] = Object.entries(r[0].cond)[0];
      const neg = { is: 'not', not: 'is' }[k];
      if (!neg) throw new TranslationGap('NOT over a range comparison');
      return [{ ...r[0], cond: { [neg]: val } }];
    }
    const c = colOf(n);
    if (c) return [{ key: c.key, cond: { is: true }, cancel }];
    throw new TranslationGap('filter predicate is not a simple column condition');
  }

  applyFilters(spec, preds) {
    if (!preds.length) return;
    spec.filters ||= {};
    for (const p of preds) {
      const existing = spec.filters[p.key];
      const cond = { ...p.cond };
      if (existing) {
        const ks = Object.keys(existing);
        const lo = ks.find((k) => k.startsWith('greater_than')); const hi = Object.keys(cond).find((k) => k.startsWith('less_than'));
        if (lo && hi) { spec.filters[p.key] = { between: [existing[lo], cond[hi]] }; this.warnings.push(`range filter on ${p.key} -> between (inclusive); verify the bounds`); continue; }
        throw new TranslationGap(`two filters on ${p.key} that can't be combined`);
      }
      if (p.cancel) cond.cancel_query_filter = true;
      spec.filters[p.key] = cond;
    }
  }

  mcall(n, home, env, ctx) {
    const a = n.args;
    const fn = n.fn;
    if (AGG[fn]) return this.aggOf(fn, a[0], home);
    if (fn === 'COUNTROWS') {
      const t = this.tableArg(a[0], home);
      if (t.distinctCol) return { agg: true, view: t.distinctCol.view, spec: { aggregate_type: 'count_distinct', sql: t.distinctCol.ref } };
      const v = this.view(t.table);
      const s = { agg: true, view: v, spec: { aggregate_type: 'count' } };
      this.applyFilters(s.spec, t.filters);
      if (t.cancelAll) s.spec.level_of_detail = { aggregate_type: 'count', fixed: [], cancel_query_filters: true };
      return s;
    }
    if (AGGX[fn]) {
      const t = this.tableArg(a[0], home);
      const body = a[1];
      if (t.distinctCol) {
        // AVERAGEX(VALUES(T[c]), [M]) -> per-c aggregate of M, re-aggregated
        const inner = this.mspec(body, home, env, ctx);
        if (!inner.agg || inner.spec.level_of_detail || inner.spec.filters) throw new TranslationGap(`${fn}(VALUES(…), expression) over a non-simple measure`);
        return { agg: true, view: inner.view, spec: { aggregate_type: AGGX[fn], sql: inner.spec.sql, level_of_detail: { aggregate_type: inner.spec.aggregate_type, always_include: [t.distinctCol.key] } } };
      }
      const v = this.view(t.table);
      let sql;
      if (body.t === 'col') sql = this.col(body.table, body.name).ref;
      else {
        let hasMeasure = false;
        walk(body, (x) => { if (x.t === 'mref' && this.measureIndex.has(x.name.toLowerCase())) hasMeasure = true; if (x.t === 'call' && (AGG[x.fn] || AGGX[x.fn] || x.fn === 'CALCULATE')) hasMeasure = true; });
        if (hasMeasure) throw new TranslationGap(`${fn}() over a measure/aggregate per row (context transition)`);
        const helper = this.fieldName(v, `${ctx.name}_row`);
        v.dims.set(helper, { sql: this.rowSql(body, t.table, {}), hidden: true, description: `row expression for "${ctx.name}"` });
        sql = `\${${v.name}.${helper}}`;
      }
      const s = { agg: true, view: v, spec: { aggregate_type: AGGX[fn], sql } };
      this.applyFilters(s.spec, t.filters);
      return s;
    }
    if (fn === 'CALCULATE') {
      const inner = this.mspec(a[0], home, env, ctx);
      let s;
      if (inner.agg) s = { ...inner, spec: JSON.parse(JSON.stringify(inner.spec)) };
      else if (inner.measureRef?.spec) s = { ...inner.measureRef.spec, spec: JSON.parse(JSON.stringify(inner.measureRef.spec.spec)) };
      else throw new TranslationGap('CALCULATE over a derived measure (ratio/IF) — filters can only be pushed into simple aggregates');
      for (const f of a.slice(1)) this.calcFilter(f, s, home);
      return s;
    }
    if (fn === 'PERCENTILE.INC' || fn === 'PERCENTILEX.INC') {
      const colArg = fn === 'PERCENTILE.INC' ? a[0] : a[1];
      const pArg = fn === 'PERCENTILE.INC' ? a[1] : a[2];
      if (fn === 'PERCENTILEX.INC' && !(a[0].t === 'ident' || a[0].t === 'tab')) throw new TranslationGap('PERCENTILEX over a filtered table');
      if (colArg?.t !== 'col' || pArg?.t !== 'num') throw new TranslationGap(`${fn}() needs a column and a literal percentile`);
      const c = this.col(colArg.table, colArg.name);
      this.warnings.push(`${fn} -> Omni percentile aggregate; check that the warehouse percentile is continuous (PERCENTILE_CONT) like DAX .INC`);
      return { agg: true, view: c.view, spec: { aggregate_type: 'percentile', percentile: Math.round(Number(pArg.v) * 1000) / 10, sql: c.ref } };
    }
    const STATS = { 'STDEV.S': 'STDDEV_SAMP', 'STDEV.P': 'STDDEV_POP', 'VAR.S': 'VAR_SAMP', 'VAR.P': 'VAR_POP', 'STDEVX.S': 'STDDEV_SAMP', 'STDEVX.P': 'STDDEV_POP', 'VARX.S': 'VAR_SAMP', 'VARX.P': 'VAR_POP' };
    if (STATS[fn]) {
      const colArg = fn.includes('X.') ? a[1] : a[0];
      if (fn.includes('X.') && !(a[0].t === 'ident' || a[0].t === 'tab')) throw new TranslationGap(`${fn} over a filtered table`);
      if (colArg?.t !== 'col') throw new TranslationGap(`${fn}() over an expression`);
      const c = this.col(colArg.table, colArg.name);
      return { agg: false, sql: `${STATS[fn]}(${c.ref})` };
    }
    if (fn === 'DIVIDE') {
      const x = this.dsql(a[0], home, env, ctx); const y = this.dsql(a[1], home, env, ctx);
      return { agg: false, sql: a[2] ? `COALESCE(${x} / NULLIF(${y}, 0), ${this.dsql(a[2], home, env, ctx)})` : `${x} / NULLIF(${y}, 0)` };
    }
    if (fn === 'IF') return { agg: false, sql: `CASE WHEN ${this.dsql(a[0], home, env, ctx)} THEN ${a[1] ? this.dsql(a[1], home, env, ctx) : 'NULL'} ELSE ${a[2] ? this.dsql(a[2], home, env, ctx) : 'NULL'} END` };
    if (fn === 'SWITCH') return { agg: false, sql: switchSql(a, (x) => this.dsql(x, home, env, ctx)) };
    if (fn === 'BLANK') return { agg: false, sql: 'NULL' };
    if (fn === 'TRUE' || fn === 'FALSE') return { agg: false, sql: fn };
    if (fn === 'ISBLANK') return { agg: false, sql: `(${this.dsql(a[0], home, env, ctx)} IS NULL)` };
    if (fn === 'COALESCE') return { agg: false, sql: `COALESCE(${a.map((x) => this.dsql(x, home, env, ctx)).join(', ')})` };
    if (fn === 'ABS' || fn === 'SQRT') return { agg: false, sql: `${fn}(${this.dsql(a[0], home, env, ctx)})` };
    if (fn === 'ROUND') return { agg: false, sql: `ROUND(${this.dsql(a[0], home, env, ctx)}, ${a[1] ? this.dsql(a[1], home, env, ctx) : 0})` };
    if ((fn === 'MIN' || fn === 'MAX') && a.length === 2) return { agg: false, sql: `${fn === 'MIN' ? 'LEAST' : 'GREATEST'}(${this.dsql(a[0], home, env, ctx)}, ${this.dsql(a[1], home, env, ctx)})` };
    if (TIME_INTEL.test(fn)) throw new TranslationGap(`time intelligence ${fn}() — rebuild with Omni period-over-period / date filters`);
    if (/^(RANKX|TOPN|HASONEVALUE|SELECTEDVALUE|ISFILTERED|ISINSCOPE|ISCROSSFILTERED|USERELATIONSHIP|CROSSFILTER|SUMMARIZE|SUMMARIZECOLUMNS|ADDCOLUMNS|CALCULATETABLE|EARLIER|PATH\w*|USERPRINCIPALNAME|USERNAME|LOOKUPVALUE|RELATED|RELATEDTABLE)$/.test(fn)) throw new TranslationGap(`${fn}() has no Omni model equivalent`);
    throw new TranslationGap(`function ${fn}() in a measure has no Omni mapping`);
  }

  calcFilter(f, s, home) {
    if (f.t === 'call') {
      const fn = f.fn;
      if ((fn === 'ALL' || fn === 'REMOVEFILTERS') && (!f.args.length || f.args.every((x) => x.t === 'ident' || x.t === 'tab'))) {
        s.spec.level_of_detail = { aggregate_type: s.spec.aggregate_type === 'average' ? 'average' : innerType(s.spec.aggregate_type), fixed: [], cancel_query_filters: true };
        this.warnings.push(`${fn}(…) -> level_of_detail fixed: [] with cancel_query_filters (grand total ignoring filters)`);
        return;
      }
      if (fn === 'ALLEXCEPT') {
        const keep = f.args.slice(1).map((x) => { if (x.t !== 'col') throw new TranslationGap('ALLEXCEPT over a non-column'); return this.col(x.table, x.name).key; });
        s.spec.level_of_detail = { aggregate_type: innerType(s.spec.aggregate_type), fixed: keep, cancel_query_filters: true };
        this.warnings.push(`ALLEXCEPT(…, ${keep.join(', ')}) -> level_of_detail fixed by those fields, ignoring query filters (DAX keeps a filter on the kept columns; Omni drops it) — verify with parity`);
        return;
      }
      if (fn === 'ALLSELECTED') {
        s.spec.level_of_detail = { aggregate_type: innerType(s.spec.aggregate_type), fixed: [] };
        this.warnings.push('ALLSELECTED -> level_of_detail fixed: [] keeping query filters (the total of the visible selection)');
        return;
      }
      if (fn === 'KEEPFILTERS') { this.applyFilters(s.spec, this.predicate(f.args[0], home, false)); return; }
      if (fn === 'FILTER') {
        const t = this.tableArg(f, home);
        this.applyFilters(s.spec, t.filters);
        if (t.cancelAll && !t.filters.length) s.spec.level_of_detail = { aggregate_type: innerType(s.spec.aggregate_type), fixed: [], cancel_query_filters: true };
        return;
      }
      if (fn === 'ALL' && f.args.length && f.args.every((x) => x.t === 'col')) throw new TranslationGap('ALL(column) inside CALCULATE (removes one column filter) — use cancel_query_filter on that field by hand');
      if (TIME_INTEL.test(fn)) throw new TranslationGap(`time intelligence ${fn}() — rebuild with Omni period-over-period / date filters`);
      if (fn === 'USERELATIONSHIP' || fn === 'CROSSFILTER') throw new TranslationGap(`${fn}() — Omni topics use one join path`);
    }
    // plain boolean filter argument: replaces the query's filter on that column
    this.applyFilters(s.spec, this.predicate(f, home, true));
  }

  // ------------------------------------------------------------------ relationships + topics
  addRelationships() {
    for (const r of this.pbi.model.relationships || []) {
      let from; let to;
      try { from = this.col(r.fromTable, r.fromColumn); to = this.col(r.toTable, r.toColumn); } catch (e) {
        this.gaps.push({ kind: 'relationship', detail: `${r.fromTable}[${r.fromColumn}] -> ${r.toTable}[${r.toColumn}]: ${e.message}` });
        continue;
      }
      if (r.isActive === false) { this.gaps.push({ kind: 'relationship', detail: `inactive relationship ${r.fromTable}[${r.fromColumn}] -> ${r.toTable}[${r.toColumn}] not created (used via USERELATIONSHIP in DAX) — add it as an aliased join in a topic if needed` }); continue; }
      const card = r.fromCardinality === 'one' && r.toCardinality !== 'many' ? 'one_to_one' : r.toCardinality === 'many' && r.fromCardinality !== 'one' ? 'many_to_many' : 'many_to_one';
      if (r.crossFilteringBehavior === 'bothDirections') this.warnings.push(`relationship ${from.view.name} -> ${to.view.name} filters both directions in Power BI; Omni joins are left joins from the topic's base view`);
      this.relationships.push({ fromView: from.view.name, toView: to.view.name, on: `${from.ref} = ${to.ref}`, card });
      const pk = to.view.dims.get(to.field);
      if (pk && card === 'many_to_one') pk.primary_key = true;
    }
  }

  addTopics() {
    const live = [...this.views.values()].filter((v) => !v.skipped);
    const isOne = (n) => this.relationships.some((r) => r.toView === n);
    const isMany = (n) => this.relationships.some((r) => r.fromView === n);
    const facts = live.filter((v) => isMany(v.name) && !isOne(v.name));
    const loners = live.filter((v) => !isMany(v.name) && !isOne(v.name));
    const tree = (name, seen) => {
      const out = {};
      for (const r of this.relationships.filter((x) => x.fromView === name)) {
        if (seen.has(r.toView)) continue;
        seen.add(r.toView);
        out[r.toView] = tree(r.toView, seen);
      }
      return out;
    };
    // a dimension-side view with its own measures (e.g. Headcount on Employees) needs a topic based on
    // itself — reached only through a fact's left join it would lose rows with no facts
    const measured = live.filter((v) => !facts.includes(v) && !loners.includes(v) && (v.pbi.measures || []).length);
    for (const v of [...facts, ...loners, ...measured]) {
      const seen = new Set([v.name]);
      const joins = tree(v.name, seen);
      this.topics.push({ name: v.name, base_view: v.name, label: v.pbi.name, joins, views: seen });
    }
    if (!this.topics.length && live.length) this.topics.push({ name: live[0].name, base_view: live[0].name, label: live[0].pbi.name, joins: {}, views: new Set([live[0].name]) });
  }

  addSecurity() {
    for (const r of this.pbi.model.roles || []) {
      const perms = r.tablePermissions.filter((tp) => tp.filterExpression);
      if (perms.length) this.gaps.push({ kind: 'security', detail: `RLS role '${r.name}': ${perms.map((p) => `${p.name}: ${oneLine(p.filterExpression)}`).join('; ')} — recreate with Omni access_filters / user attributes (opt-in, not converted)` });
    }
  }

  // preferred = the view hosting the (first) measure: its own topic keeps all of its rows
  topicFor(viewNames, preferred) {
    const need = [...new Set(viewNames)];
    const ok = this.topics.filter((t) => need.every((n) => t.views.has(n)));
    return ok.find((t) => t.base_view === preferred) || ok.find((t) => need.includes(t.base_view)) || ok[0] || null;
  }

  // ------------------------------------------------------------------ files
  files() {
    const files = {};
    for (const v of this.views.values()) {
      if (v.skipped) continue;
      const doc = {};
      if (v.src.kind === 'sql') doc.sql = { __block: v.src.sql };
      else {
        if (v.src.schema) doc.schema = v.src.schema;
        doc.table_name = v.src.table;
      }
      if (snake(v.pbi.name) !== v.pbi.name) doc.label = v.pbi.name;
      if (v.pbi.isHidden) doc.hidden = true;
      doc.dimensions = Object.fromEntries(v.dims);
      if (v.measures.size) doc.measures = Object.fromEntries(v.measures);
      const header = `# Generated by powerbi-to-omni from Power BI table '${v.pbi.name}'${v.src.database ? ` (warehouse database ${v.src.database})` : ''}\n`;
      files[`${v.name}.view`] = header + toYaml(doc);
    }
    files.relationships = toYaml(this.relationships.map((r) => ({ join_from_view: r.fromView, join_to_view: r.toView, join_type: 'always_left', on_sql: r.on, relationship_type: r.card })));
    for (const t of this.topics) files[`${t.name}.topic`] = toYaml({ base_view: t.base_view, label: t.label, joins: t.joins });
    return files;
  }
}

function innerType(t) { return t === 'count_distinct' ? 'count_distinct' : t === 'count' ? 'count' : t; }

function switchSql(a, R) {
  if (a[0].t === 'call' && a[0].fn === 'TRUE' && !a[0].args.length) {
    const parts = []; let k = 1;
    for (; k + 1 < a.length; k += 2) parts.push(`WHEN ${R(a[k])} THEN ${R(a[k + 1])}`);
    return `CASE ${parts.join(' ')}${k < a.length ? ` ELSE ${R(a[k])}` : ''} END`;
  }
  const parts = []; let k = 1;
  for (; k + 1 < a.length; k += 2) parts.push(`WHEN ${R(a[k])} THEN ${R(a[k + 1])}`);
  return `CASE ${R(a[0])} ${parts.join(' ')}${k < a.length ? ` ELSE ${R(a[k])}` : ''} END`;
}

const oneLine = (s) => String(s || '').replace(/\s+/g, ' ').trim();

export function omniFormat(f) {
  if (!f) return undefined;
  const s = String(f).replace(/\\(.)/g, '$1').trim();
  if (!s || s === 'General' || s === 'G') return undefined;
  return s;
}

// ------------------------------------------------------------------ YAML (just what Omni files need)
const PLAIN = /^[A-Za-z_][A-Za-z0-9_ .\-/]*$/;
const RESERVED = /^(true|false|yes|no|on|off|null|~|y|n)$/i;
export function yScalar(v) {
  if (v === null || v === undefined) return 'null';
  if (typeof v === 'boolean' || typeof v === 'number') return String(v);
  const s = String(v);
  if (PLAIN.test(s) && !RESERVED.test(s) && !/[ .\-/]$/.test(s) && !/:\s|\s#/.test(s)) return s;
  return `'${s.replace(/'/g, "''")}'`;
}
export function toYaml(o, ind = 0) {
  const pad = ' '.repeat(ind);
  if (Array.isArray(o)) {
    if (!o.length) return '[]\n';
    if (o.every((x) => x === null || typeof x !== 'object')) return `[${o.map(yScalar).join(', ')}]\n`;
    return o.map((x) => {
      const body = toYaml(x, ind + 2).replace(/^\s+/, '');
      return `${pad}- ${body}`;
    }).join('');
  }
  if (o && typeof o === 'object') {
    const keys = Object.keys(o);
    if (!keys.length) return '{}\n';
    let out = '';
    for (const k of keys) {
      const v = o[k];
      const key = PLAIN.test(k) && !RESERVED.test(k) ? k : `'${k.replace(/'/g, "''")}'`;
      if (v && typeof v === 'object' && v.__block !== undefined) out += `${pad}${key}: |\n${String(v.__block).split('\n').map((l) => `${pad}  ${l}`).join('\n')}\n`;
      else if (Array.isArray(v) && v.length && v.some((x) => x && typeof x === 'object')) out += `${pad}${key}:\n${toYaml(v, ind + 2)}`;
      else if (Array.isArray(v)) out += `${pad}${key}: ${toYaml(v).trim()}\n`;
      else if (v && typeof v === 'object') out += Object.keys(v).length ? `${pad}${key}:\n${toYaml(v, ind + 2)}` : `${pad}${key}: {}\n`;
      else out += `${pad}${key}: ${yScalar(v)}\n`;
    }
    return out;
  }
  return `${yScalar(o)}\n`;
}
