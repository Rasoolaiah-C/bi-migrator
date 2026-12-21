// Shared by the direct readers of the SQL-first tools (mode-direct, hex-direct): "SQL query / cell -> result set
// -> charts" read straight into the neutral summary, no Power BI model in between.
//
//   - each query becomes a table whose physical SQL is the query (templating bound to ${param:...} by template.mjs);
//   - chart encodings become metrics: plain aggregations over the query's output columns, written as SQL over the
//     column (`SUM(amount)`, the language the ATA route uses for source_expression) and lowered to the neutral
//     language by looker-direct's lowerSql;
//   - date buckets (Hex truncUnit) become calculated fields; filters, pages, visuals, parity checks as usual.
// Anything without an exact neutral form is an unresolved item with a gap (and a residue[] entry).

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { N, Residue, render, tidy, english, pretty } from '../../../summary/neutral.mjs';
import { lowerSql } from '../../looker/direct/sql.mjs';
import { inferType, aggKey } from '../../../lib/powerbi/sqlreport.mjs';

export const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'x';
export const hash = (...p) => createHash('sha1').update(p.join('|')).digest('hex').slice(0, 8);
export const sqlId = (s) => (/^[A-Za-z_][A-Za-z0-9_]*$/.test(s) ? s : `"${String(s).replace(/"/g, '""')}"`);
const KEYISH = /(^id$|_id$|_key$|^key$|_code$| id$| key$)/i;
const cap = (s) => (s ? s[0].toUpperCase() + s.slice(1) : s);
const oneLine = (s, n = 160) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);

// files under `dir` (an upload folder may nest the export)
export function filesUnder(dir, depth = 5, out = []) {
  if (!fs.existsSync(dir)) return out;
  if (!fs.statSync(dir).isDirectory()) return [dir];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const f = path.join(dir, e.name);
    if (e.isDirectory()) { if (depth > 0 && !/^(node_modules|\.git|__pycache__)$/.test(e.name)) filesUnder(f, depth - 1, out); } else out.push(f);
  }
  return out;
}

// ------------------------------------------------------------------ column types

// a declared warehouse / tool type, else ATA's inference from the name and the sampled result values -> neutral type
export function neutralType(name, declared, values = []) {
  if (declared) {
    const s = String(declared).toLowerCase();
    if (/bool/.test(s)) return 'boolean';
    if (/(timestamp|datetime)/.test(s)) return 'timestamp';
    if (/date/.test(s)) return 'date';
    if (/time/.test(s)) return 'timestamp';
    if (/int/.test(s)) return 'integer';
    if (/(float|double|number|numeric|decimal|real)/.test(s)) return 'number';
    return 'text';
  }
  const t = inferType(name, values);
  if (t === 'int64') return 'integer';
  if (t === 'double') return 'number';
  if (t === 'boolean') return 'boolean';
  if (t === 'dateTime') return values.some((v) => /\d{2}:\d{2}/.test(String(v ?? ''))) ? 'timestamp' : 'date';
  return 'text';
}

// the type an output column's SELECT expression gives (COUNT(...) -> integer, SUM(...) -> number, DATE_TRUNC -> date),
// for columns with no declared type, no result values and no telling name; {} when the SELECT list can't be split
export function selectExprTypes(sql) {
  const s = String(sql || '');
  // the last SELECT at depth 0, up to its FROM at depth 0, split on top-level commas
  let depth = 0; let start = -1; let q = null;
  const at = [];
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) { if (c === q) q = null; continue; }
    if (c === "'" || c === '"' || c === '`') { q = c; continue; }
    if (c === '-' && s[i + 1] === '-') { while (i < s.length && s[i] !== '\n') i++; continue; }
    if (c === '(') depth++; else if (c === ')') depth--;
    else if (depth === 0 && /[sS]/.test(c) && /^select\b/i.test(s.slice(i, i + 7)) && !/[A-Za-z0-9_]/.test(s[i - 1] || '')) { start = i + 6; at.length = 0; }
    else if (depth === 0 && start >= 0 && c === ',') at.push(i);
    else if (depth === 0 && start >= 0 && /^from\b/i.test(s.slice(i, i + 5)) && !/[A-Za-z0-9_]/.test(s[i - 1] || '')) { at.push(i); break; }
  }
  if (start < 0 || !at.length) return {};
  const out = {};
  let from = start;
  for (const end of at) {
    const item = s.slice(from, end).trim(); from = end + 1;
    const m = /^(.*?)(?:\s+as)?\s+("([^"]+)"|`([^`]+)`|([A-Za-z_][A-Za-z0-9_]*))\s*$/is.exec(item);
    if (!m || !/[(]/.test(m[1])) continue;
    const e = m[1].trim().replace(/^distinct\s+/i, '');
    const name = m[3] || m[4] || m[5];
    let t = null;
    if (/^(count|row_number|rank|dense_rank|ntile|datediff|date_diff|timestampdiff|year|quarter|month|day|hour|minute|dayofweek|extract|date_part|length|len)\s*\(/i.test(e)) t = 'integer';
    else if (/^(sum|avg|average|stddev\w*|variance|var_\w+|median|percentile\w*|round|abs|ln|log\w*|sqrt|power|exp)\s*\(/i.test(e)) t = 'number';
    else if (/^(date_trunc|to_date|date|dateadd|date_add|last_day)\s*\(/i.test(e)) t = 'date';
    else if (/^(to_timestamp|current_timestamp|now)\s*\(/i.test(e)) t = 'timestamp';
    if (t) out[name] = t;
  }
  return out;
}

export const roleOf = (name, type) => (KEYISH.test(name) ? 'key' : type === 'date' || type === 'timestamp' ? 'date' : type === 'number' || type === 'integer' ? 'measure_base' : 'dimension');

// ------------------------------------------------------------------ aggregations

// a chart's aggregation word -> { fn: neutral SQL aggregate text builder, label } (null: no exact neutral form)
const AGG = {
  sum: { sql: (c) => `SUM(${c})`, label: 'Sum of' },
  avg: { sql: (c) => `AVG(${c})`, label: 'Average of' },
  min: { sql: (c) => `MIN(${c})`, label: 'Min of' },
  max: { sql: (c) => `MAX(${c})`, label: 'Max of' },
  count: { sql: (c) => `COUNT(${c})`, label: 'Count of' },
  countd: { sql: (c) => `COUNT(DISTINCT ${c})`, label: 'Distinct count of' },
  median: { sql: (c) => `MEDIAN(${c})`, label: 'Median of' },
  stddev: { sql: (c) => `STDDEV(${c})`, label: 'Std dev of' },
  variance: { sql: (c) => `VARIANCE(${c})`, label: 'Variance of' },
};
export function aggWord(a) {
  if (a === undefined || a === null || a === '') return null;
  const k = aggKey(a);
  if (k) return k;
  const s = String(a).toLowerCase().replace(/[^a-z]/g, '');
  return { stddev: 'stddev', stdev: 'stddev', standarddeviation: 'stddev', stddevsamp: 'stddev', variance: 'variance', var: 'variance', varsamp: 'variance', distinctcount: 'countd', countunique: 'countd', unique: 'countd', mean: 'avg', records: 'rows', countrecords: 'rows', countall: 'rows' }[s] || `?${a}`;
}

// ------------------------------------------------------------------ the reader base

export class SqlReader {
  constructor(tool, { sources = {}, dialect } = {}) {
    this.tool = tool; this.sources = sources || {}; this.dialectOpt = dialect;
    this.gaps = []; this.notes = []; this.residue = []; this.openQuestions = [];
    this.tables = []; this.calcFields = []; this.metrics = []; this.parameters = []; this.filters = []; this.pages = []; this.parity = [];
    this.dataSources = []; this.dsKey = new Map();
    this.tableNames = new Set(); this.metricNames = new Set(); this.metricKey = new Map(); this.buckets = new Map();
  }

  gap(item, text, severity = 'degraded', suggestion) { if (!this.gaps.some((g) => g.item === item && g.english === text)) this.gaps.push({ item, english: text, severity, ...(suggestion ? { suggestion } : {}) }); }
  note(t) { if (!this.notes.includes(t)) this.notes.push(t); }

  // the warehouse for a source connection (`sources` maps ids / names / '*'); null (and a gap) when not given
  connection(ids, label, adapters = {}) {
    const keys = ids.filter((x) => x !== undefined && x !== null && x !== '').map(String);
    const k = keys.find((x) => this.sources[x]) || (this.sources['*'] ? '*' : null);
    const id0 = keys[0] || '*';
    if (!k) {
      this.gap(`connection:${id0}`, `${label} ${id0}: the export doesn't say which warehouse it is. Pick the database connection for it in BI Migrator (Connect tab), or pass sources.`, 'degraded', 'Add the warehouse details so the queries can run.');
      return null;
    }
    const pick = this.sources[k];
    const cls = String(pick.class || adapters[String(pick.adapter || '').toLowerCase()] || '').toLowerCase();
    if (!cls) { this.gap(`connection:${id0}`, `${label} ${id0} (${pick.adapter || '?'}): no warehouse class in sources.`, 'degraded', 'Set "class" for it in sources.'); return null; }
    const conn = { ...pick, class: cls };
    if (!this.dsKey.has(id0)) {
      const id = `ds-${this.dataSources.length + 1}`;
      this.dsKey.set(id0, id);
      const c = { class: cls, ...(conn.server ? { server: conn.server } : {}), ...(conn.warehouse ? { warehouse: conn.warehouse } : {}), ...(conn.dbname ? { dbname: conn.dbname } : {}), ...(conn.httpPath ? { httpPath: conn.httpPath } : {}), ...(conn.port ? { port: conn.port } : {}) };
      this.dataSources.push({ id, type: cls, ...(conn.server ? { host: conn.server } : {}), ...(conn.dbname ? { database: conn.dbname } : {}), ...(conn.schema ? { schema: conn.schema } : {}), ...(conn.warehouse ? { warehouse: conn.warehouse } : {}), english: `${cls} connection '${id0}'${conn.server ? ` to ${conn.server}` : ''}${conn.dbname ? `, database ${conn.dbname}` : ''}`, connection: c });
      if (!conn.server) this.openQuestions.push({ question: `Which server should the ${label.toLowerCase()} ${id0} (${cls}) use? It isn't in the export or sources.`, blocking: false, answer: null });
    }
    return { conn, ds: this.dsKey.get(id0), dialect: String(this.dialectOpt || cls).toLowerCase() };
  }

  uniqueTable(label) { let n = label; let k = 2; while (this.tableNames.has(n.toLowerCase())) n = `${label} (${k++})`; this.tableNames.add(n.toLowerCase()); return n; }

  // a query result -> a summary table; columns: [{ name, type }]
  addTable({ name, sql, columns, ds, english: en, sourceRef }) {
    const tn = this.uniqueTable(name);
    const cols = columns.map((c) => ({ name: c.name, type: c.type, role: roleOf(c.name, c.type), ...(c.hidden ? { hidden: true } : {}) }));
    const physical = { sql, ...(ds ? { load: [{ kind: 'warehouse', data_source: ds, relation: { kind: 'sql', sql } }] } : {}) };
    const t = { id: `t-${slug(tn)}-${hash(tn)}`, name: tn, english: en || `${tn}: the result of a SQL query.`, ...(ds ? { data_source: ds } : {}), physical, columns: cols, source_ref: sourceRef ?? name };
    this.tables.push(t);
    return { name: tn, summary: t, cols: t.columns };
  }

  // a result column of table `t` by its (case-insensitive) name -> its summary name, or null
  colOf(t, name) {
    const n = String(name ?? '');
    return (t.cols.find((c) => c.name === n) || t.cols.find((c) => c.name.toLowerCase() === n.toLowerCase()))?.name ?? null;
  }

  uniqueMetric(base, table) {
    let n = base;
    if (this.metricNames.has(n.toLowerCase())) n = `${base} (${table})`;
    const b = n; let k = 2; while (this.metricNames.has(n.toLowerCase())) n = `${b} (${k++})`;
    this.metricNames.add(n.toLowerCase());
    return n;
  }

  // an aggregation of column `col` ('*' = rows) of table `t` -> 'metric:Name' (unresolved metrics too: they have a gap).
  // opts: { rowsLabel, interpretedNote, sourceRef }
  aggMetric(t, col, agg, { rowsLabel = 'Count of rows', note, sourceRef } = {}) {
    const a = col === '*' ? 'rows' : agg;
    const key = `${t.name}|${a === 'rows' ? '*' : col}|${a}|${note || ''}`;
    if (this.metricKey.has(key)) return this.metricKey.get(key);
    let name; let src; let ast; let reason;
    if (a === 'rows') { name = `${rowsLabel} (${t.name})`; src = 'COUNT(*)'; }
    else if (AGG[a]) { name = `${AGG[a].label} ${col}`; src = AGG[a].sql(sqlId(col)); }
    else { name = `${String(a).replace(/^\?/, '')} of ${col}`; src = `${String(a).replace(/^\?/, '').toUpperCase()}(${sqlId(col)})`; reason = `the aggregation "${String(a).replace(/^\?/, '')}" has no neutral form`; }
    if (!reason) {
      try {
        const text = a === 'rows' ? 'COUNT(*)' : AGG[a].sql(`\${${col}}`);
        ast = lowerSql(text, { mode: 'measure', ref: (r) => N.ref(`${t.name}.${r}`), tableCol: () => { throw new Residue('table column'); } });
      } catch (e) { if (!(e instanceof Residue)) throw e; reason = e.message; }
    }
    name = this.uniqueMetric(name, t.name);
    const base = { id: `m-${slug(name)}-${hash(t.name, name)}`, name, home_table: t.name, source_expression: src, source_language: 'sql', source_ref: sourceRef || `${t.name}.${name}` };
    if (reason) {
      this.metrics.push({ ...base, english: `Not converted automatically: ${reason}.`, formula: null, confidence: 'unresolved' });
      this.residue.push({ id: base.id, kind: 'metric', name, source_expression: src, reason });
      this.gap(base.id, `Metric "${name}" (${src}) has no automatic translation: ${reason}.`, 'degraded', 'Fill the formula by hand or let the fallback lane propose one; the target gets a named placeholder until then.');
    } else {
      const e = english(ast);
      this.metrics.push({ ...base, english: `${cap(e)}.`, formula: tidy(render(ast)), confidence: note ? 'interpreted' : 'exact', ...(note ? { notes: note } : {}) });
    }
    const ref = `metric:${name}`;
    this.metricKey.set(key, ref);
    return ref;
  }

  // a date column truncated to a unit -> a calculated field (`ORDER_DATE (Month)`); unknown units are unresolved
  bucket(t, col, unit, { source } = {}) {
    const u = String(unit).toLowerCase();
    const key = `${t.name}|${col}|${u}`;
    if (this.buckets.has(key)) return this.buckets.get(key);
    const UNITS = { year: 'Year', quarter: 'Quarter', month: 'Month', week: 'Week', day: 'Day', hour: 'Hour', minute: 'Minute', second: 'Second' };
    const label = UNITS[u] || pretty(u);
    let n = `${col} (${label})`; let k = 2; while (t.cols.some((c) => c.name.toLowerCase() === n.toLowerCase()) || this.calcFields.some((f) => f.table === t.name && f.name.toLowerCase() === n.toLowerCase())) n = `${col} (${label}) (${k++})`;
    const id = `cf-${slug(t.name)}-${slug(n)}-${hash(t.name, n)}`;
    const srcExpr = source || `DATE_TRUNC('${u}', ${sqlId(col)})`;
    const colType = t.cols.find((c) => c.name === col)?.type;
    if (UNITS[u]) {
      const ast = N.call('DATE_TRUNC', [N.str(u), N.ref(`${t.name}.${col}`)]);
      const type = ['hour', 'minute', 'second'].includes(u) || colType === 'timestamp' ? 'timestamp' : 'date';
      this.calcFields.push({ id, name: n, table: t.name, type, english: `${pretty(col)} truncated to the ${u}${u === 'week' ? ' (weeks start on Monday)' : ''}, per ${t.name} row.`, formula: tidy(render(ast)), confidence: 'exact', source_expression: srcExpr, source_language: 'sql', source_ref: `${t.name}.${col}:${u}` });
    } else {
      const reason = `date bucket "${unit}" has no neutral form`;
      this.calcFields.push({ id, name: n, table: t.name, type: 'text', english: `Not converted automatically: ${reason}.`, formula: null, confidence: 'unresolved', source_expression: srcExpr, source_language: 'sql', source_ref: `${t.name}.${col}:${u}` });
      this.residue.push({ id, kind: 'calculated_field', name: n, table: t.name, source_expression: srcExpr, reason });
      this.gap(id, `Field ${t.name}.${n} (${srcExpr}) has no automatic translation: ${reason}.`, 'degraded', 'Fill the formula by hand or let the fallback lane propose one.');
    }
    const ref = `${t.name}.${n}`;
    this.buckets.set(key, ref);
    return ref;
  }

  // a parameter (templated SQL value / input) -> its summary entry
  addParameter({ name, label, type, def, allowed, sourceRef, multi }) {
    if (this.parameters.some((p) => p.name === name)) return this.parameters.find((p) => p.name === name);
    const vals = allowed?.kind === 'list' ? allowed.values : null;
    const p = { id: `prm-${slug(name)}-${hash(this.tool, name)}`, name, english: `Parameter ${label && label !== name ? `${label} (${name})` : name}${multi ? ', several values at once' : ''}${vals?.length ? `: one of ${vals.slice(0, 8).join(', ')}` : allowed?.kind === 'range' ? `: ${allowed.min ?? '…'} to ${allowed.max ?? '…'}` : ''}${def !== undefined && def !== null && def !== '' ? ` (default ${Array.isArray(def) ? def.join(', ') : def})` : ''}.`, type, default: def ?? null, allowed: allowed || { kind: 'any' }, used_by: [], source_ref: sourceRef || name };
    this.parameters.push(p);
    return p;
  }

  page(name, sourceRef) {
    const p = { id: `p-${slug(name)}-${hash(this.tool, sourceRef ?? name)}`, name, english: '', visuals: [], source_ref: String(sourceRef ?? name) };
    this.pages.push(p);
    return p;
  }

  // fields: { role: [ref] } (empty roles dropped); returns the visual or null when nothing could be shown
  addVisual(page, { key, title, kind, fields, position, sort, topN, format, text, sourceRef }) {
    const id = `v-${slug(page.id)}-${slug(key || title || kind)}-${hash(page.id, key || title || kind)}`;
    const f = {};
    for (const [k, v] of Object.entries(fields || {})) if (v?.length) f[k] = [...new Set(v)];
    if (kind !== 'text' && !Object.keys(f).length) { this.gap(`visual:${id}`, `${page.name}${title ? ` / ${title}` : ''}: no field could be shown; the visual isn't migrated.`, 'degraded'); return null; }
    const v = { id, title: title || '', kind, english: kind === 'text' ? 'Text block.' : visualEnglish(kind, f), fields: f, ...(sort?.length ? { sort } : {}), ...(topN ? { top_n: topN } : {}), ...(format && Object.keys(format).length ? { format } : {}), ...(text !== undefined ? { text } : {}), ...(position ? { position } : {}), source_ref: String(sourceRef ?? key ?? '') };
    page.visuals.push(v);
    const ms = Object.entries(f).filter(([r]) => r !== 'tooltip').flatMap(([, l]) => l).filter((r) => r.startsWith('metric:'));
    const ds = [...new Set(Object.entries(f).filter(([r]) => r !== 'tooltip').flatMap(([, l]) => l).filter((r) => !r.startsWith('metric:') && !r.startsWith('param:')))];
    const okM = ms.filter((m) => this.metrics.find((x) => `metric:${x.name}` === m)?.formula);
    if (okM.length) this.parity.push({ id: `pc-${slug(id)}-${hash(page.id, id)}`, english: `${title || kind}: ${okM.map((m) => m.slice(7)).join(', ')}${ds.length ? ` by ${ds.map((x) => pretty(x.split('.').slice(1).join('.'))).join(', ')}` : ''}.`, metric: okM[0].slice(7), by: ds, source_ref: id });
    return v;
  }

  // a visual-level filter (condition AST over `field`)
  visualFilter(v, field, cond, sourceRef) {
    const fid = `f-${slug(v.id)}-${hash(v.id, field, render(cond))}`;
    this.filters.push({ id: fid, scope: 'visual', applies_to: [v.id], field, english: `${pretty(field.split('.').slice(1).join('.'))}: ${english(cond)}.`, condition: tidy(render(cond)), control: { kind: 'none' }, source_ref: sourceRef });
    (v.filters ||= []).push(fid);
    return fid;
  }

  finishPages() {
    for (const p of this.pages) {
      const titled = p.visuals.filter((x) => x.title).map((x) => x.title);
      p.english = `${p.visuals.length} visual(s)${titled.length ? `: ${titled.slice(0, 6).join(', ')}${titled.length > 6 ? ', …' : ''}` : ''}.`;
    }
  }

  summary({ name, objectType, toolLabel, input, extract }) {
    this.finishPages();
    const visible = this.metrics.filter((m) => !m.hidden).length;
    const s = {
      summary_version: '1.0',
      source: { tool: this.tool, object_type: objectType, object_name: name, extract: input },
      purpose: { english: `${toolLabel} ${objectType} "${name}": ${this.pages.length} page(s)${this.pages.length ? ` (${this.pages.map((p) => p.name).slice(0, 8).join(', ')})` : ''} over ${this.tables.length} quer${this.tables.length === 1 ? 'y' : 'ies'}, with ${visible} metric(s).`, audience: '' },
      data_sources: this.dataSources,
      tables: this.tables, relationships: [],
      calculated_fields: this.calcFields,
      metrics: this.metrics, parameters: this.parameters, filters: this.filters, pages: this.pages,
      interactions: [],
      security: [],
      parity_checks: this.parity,
      gaps: this.gaps,
      open_questions: this.openQuestions.filter((q, i, l) => l.findIndex((x) => x.question === q.question) === i),
      review_notes: this.notes,
    };
    if (extract) reconcile(s, extract);
    return { summary: s, residue: this.residue };
  }
}

// ------------------------------------------------------------------ filter conditions

// an operator + values filter (Hex explore filters, Mode report filters) on `x` -> neutral condition;
// null = no filter, undefined = no exact neutral form
export function opCondition(x, op, values, type) {
  const o = String(op || '').toUpperCase().replace(/[\s-]+/g, '_');
  const vals = [].concat(values ?? []);
  const lit = (v) => {
    if (type === 'number' || type === 'integer') { const n = Number(v); if (v === '' || v === null || Number.isNaN(n)) throw new Residue(`"${v}" isn't a number`); return N.num(n); }
    if (type === 'date' || type === 'timestamp') {
      const s = String(v);
      if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return N.cast(N.str(s), 'DATE');
      if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(s)) return N.cast(N.str(s.replace(' ', 'T')), 'TIMESTAMP');
      if (/^\d{4}-\d{2}-\d{2}T00:00:00(\.0+)?Z?$/.test(s)) return N.cast(N.str(s.slice(0, 10)), 'DATE');
      throw new Residue(`"${v}" isn't a plain date`);
    }
    if (type === 'boolean') return N.bool(/^(true|1|yes)$/i.test(String(v)));
    return N.str(v);
  };
  try {
    if (['IN', 'EQUALS', 'EQUAL', 'IS', 'ONE_OF', 'EQ', '='].includes(o)) { if (!vals.length) return null; return vals.length === 1 ? N.bin('=', x, lit(vals[0])) : N.in(x, vals.map(lit)); }
    if (['NOT_IN', 'NOT_EQUALS', 'NOT_EQUAL', 'IS_NOT', 'NONE_OF', 'NEQ', '!='].includes(o)) { if (!vals.length) return null; return vals.length === 1 ? N.bin('<>', x, lit(vals[0])) : N.in(x, vals.map(lit), true); }
    if (['IS_NULL', 'NULL', 'IS_EMPTY'].includes(o)) return N.isnull(x);
    if (['IS_NOT_NULL', 'NOT_NULL', 'IS_NOT_EMPTY'].includes(o)) return N.isnull(x, true);
    if (['GREATER_THAN', 'GT', 'AFTER', '>'].includes(o) && vals.length) return N.bin('>', x, lit(vals[0]));
    if (['GREATER_THAN_OR_EQUAL', 'GTE', 'ON_OR_AFTER', '>='].includes(o) && vals.length) return N.bin('>=', x, lit(vals[0]));
    if (['LESS_THAN', 'LT', 'BEFORE', '<'].includes(o) && vals.length) return N.bin('<', x, lit(vals[0]));
    if (['LESS_THAN_OR_EQUAL', 'LTE', 'ON_OR_BEFORE', '<='].includes(o) && vals.length) return N.bin('<=', x, lit(vals[0]));
    if (['BETWEEN', 'RANGE'].includes(o) && vals.length === 2) return N.bin('AND', N.bin('>=', x, lit(vals[0])), N.bin('<=', x, lit(vals[1])));
    if (['CONTAINS'].includes(o) && vals.length === 1 && !/[%_]/.test(String(vals[0]))) return N.like(x, N.str(`%${vals[0]}%`));
    if (['STARTS_WITH', 'BEGINS_WITH'].includes(o) && vals.length === 1 && !/[%_]/.test(String(vals[0]))) return N.like(x, N.str(`${vals[0]}%`));
    if (['ENDS_WITH'].includes(o) && vals.length === 1 && !/[%_]/.test(String(vals[0]))) return N.like(x, N.str(`%${vals[0]}`));
  } catch (e) { if (e instanceof Residue) return undefined; throw e; }
  return undefined;
}

// ------------------------------------------------------------------ helpers

const KIND_EN = { kpi: 'KPI', column: 'Column chart', bar: 'Bar chart', stacked_column: 'Stacked column chart', stacked_bar: 'Stacked bar chart', line: 'Line chart', area: 'Area chart', pie: 'Pie chart', donut: 'Donut chart', table: 'Table', pivot: 'Pivot table', scatter: 'Scatter plot', combo: 'Combo chart', funnel: 'Funnel', histogram: 'Histogram', heatmap: 'Heatmap', filter_control: 'Filter control' };
export function visualEnglish(kind, fields) {
  const all = Object.entries(fields).filter(([r]) => r !== 'tooltip').flatMap(([, l]) => l);
  const ms = all.filter((r) => r.startsWith('metric:')).map((m) => `"${m.slice(7)}"`);
  const ds = [...new Set(all.filter((r) => !r.startsWith('metric:')))].map((d) => pretty(d.split('.').slice(1).join('.')));
  return `${KIND_EN[kind] || kind}${ms.length ? ` of ${ms.join(', ')}` : ''}${ds.length ? ` by ${ds.join(' and ')}` : ''}.`;
}

// a 12-column grid: n visuals two to a row
export const gridPosition = (i, { per = 2, height = 7 } = {}) => ({ col: (i % per) * (12 / per), row: Math.floor(i / per) * height, width: 12 / per, height });

export { oneLine };

// every item of 01-read/source-extract.json is tied to a summary item or listed as a gap (as summary/pbimodel.mjs does)
export function reconcile(s, ex) {
  const text = JSON.stringify(s);
  const seen = (id) => text.includes(JSON.stringify(String(id)).slice(1, -1));
  const lc = (x) => String(x ?? '').toLowerCase();
  const tag = (item, id) => { if (item) { (item.source_refs ||= []).push(String(id)); return true; } return false; };
  const byName = (list, n, key = 'name') => list.find((x) => lc(x[key]) === lc(n));
  const lost = (id, what) => ({ item: String(id), english: `Source ${what} has no counterpart in this summary: the compiler doesn't migrate it yet.`, severity: 'degraded', suggestion: 'Rebuild it by hand if it matters, or sign the gap off.' });
  const visuals = s.pages.flatMap((p) => p.visuals);
  for (const t of ex.tables || []) if (!seen(t.id) && !tag(byName(s.tables, t.name), t.id)) s.gaps.push(lost(t.id, `table ${t.name}`));
  for (const c of ex.calculations || []) if (!seen(c.id) && !tag(byName(s.metrics, c.name) || byName(s.calculated_fields, c.name), c.id)) s.gaps.push(lost(c.id, `${c.kind || 'calculation'} ${c.name}`));
  for (const p of ex.parameters || []) if (!seen(p.id) && !tag(byName(s.parameters || [], p.name), p.id)) s.gaps.push(lost(p.id, `parameter ${p.name}`));
  for (const f of ex.filters || []) if (!seen(f.id)) s.gaps.push(lost(f.id, `filter ${f.name || f.id}`));
  for (const pg of ex.pages || []) {
    if (!seen(pg.id) && !tag(byName(s.pages, pg.name || pg.title), pg.id)) s.gaps.push(lost(pg.id, `page ${pg.name || pg.title || pg.id}`));
    for (const v of pg.visuals || []) if (!seen(v.id) && !tag(byName(visuals, v.title || v.name, 'title'), v.id)) s.gaps.push(lost(v.id, `visual ${v.title || v.name || v.id}`));
  }
}
