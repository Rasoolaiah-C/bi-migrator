// Omni SQL and filter objects -> neutral, on top of the LookML reader's SQL lowering (looker-direct/sql.mjs).
//
// Omni dimension SQL names the view's own columns bare ("ID", COALESCE("SEGMENT", 'Unknown')) where LookML writes
// ${TABLE}.ID. bindColumns() rewrites those bare column names to ${TABLE}.<name> so looker-direct's lowerSql (which
// only binds ${TABLE}.col and ${field} references) reads them; function names, keywords, type names after :: / AS,
// date-part words (DATEDIFF(day, ...)) and qualified names stay as written.
//
// omniFilter() turns an Omni filter object ({ is, not, greater_than, between, contains, ... }) into a neutral
// condition. Anything it can't say exactly throws Residue; assumptions are returned as notes.

import { N, Residue } from '../../../summary/neutral.mjs';
import { lowerSql } from '../../looker/direct/sql.mjs';

export const TEMPLATED = /\{\{|\{%/;
const KEYWORDS = new Set(['AND', 'OR', 'NOT', 'IS', 'NULL', 'IN', 'BETWEEN', 'LIKE', 'ILIKE', 'CASE', 'WHEN', 'THEN', 'ELSE', 'END', 'TRUE', 'FALSE', 'DISTINCT', 'AS', 'OVER', 'INTERVAL', 'FROM', 'SELECT', 'PARTITION', 'BY', 'ORDER', 'ROWS', 'RANGE', 'ASC', 'DESC']);
const WORDS = new Set(['YEAR', 'YEARS', 'YY', 'YYYY', 'QUARTER', 'QUARTERS', 'QQ', 'MONTH', 'MONTHS', 'MM', 'MON', 'WEEK', 'WEEKS', 'WK', 'DAY', 'DAYS', 'DD', 'D', 'HOUR', 'HOURS', 'HH', 'MINUTE', 'MINUTES', 'MI', 'SECOND', 'SECONDS', 'SS', 'DOW', 'ISODOW', 'DAYOFWEEK', 'EPOCH',
  'CURRENT_DATE', 'CURRENT_TIMESTAMP', 'SYSDATE', 'SYSTIMESTAMP', 'GETDATE', 'NOW', 'TODAY', 'LOCALTIMESTAMP', 'PRECISION']);

// "ID" -> ${TABLE}."ID", amount -> ${TABLE}.amount (bare column names of the view's own table)
export function bindColumns(text) {
  const s = String(text);
  let out = ''; let i = 0; let prev = null; // prev: the previous significant token { k, v }
  const nextSig = (j) => { while (j < s.length && /\s/.test(s[j])) j++; return s[j]; };
  while (i < s.length) {
    const c = s[i];
    if (/\s/.test(c)) { out += c; i++; continue; }
    if (c === '-' && s[i + 1] === '-') { const j = s.indexOf('\n', i); const e = j < 0 ? s.length : j; out += s.slice(i, e); i = e; continue; }
    if (c === '/' && s[i + 1] === '*') { const j = s.indexOf('*/', i + 2); const e = j < 0 ? s.length : j + 2; out += s.slice(i, e); i = e; continue; }
    const ref = /^\$\{[^}]+\}/.exec(s.slice(i));
    if (ref) { out += ref[0]; i += ref[0].length; prev = { k: 'ref' }; continue; }
    if (c === "'") {
      let j = i + 1;
      while (j < s.length) { if (s[j] === "'" && s[j + 1] === "'") { j += 2; continue; } if (s[j] === '\\' && s[j + 1] === "'") { j += 2; continue; } if (s[j] === "'") break; j++; }
      out += s.slice(i, j + 1); i = j + 1; prev = { k: 'str' }; continue;
    }
    if (c === '"' || c === '`') {
      const j = s.indexOf(c, i + 1); const e = j < 0 ? s.length : j + 1;
      const tok = s.slice(i, e);
      const qualified = prev?.k === 'op' && prev.v === '.';
      const qualifier = nextSig(e) === '.';
      out += !qualified && !qualifier && !(prev?.k === 'op' && prev.v === '::') ? `\${TABLE}.${tok}` : tok;
      i = e; prev = { k: 'id' }; continue;
    }
    const id = /^[A-Za-z_][A-Za-z0-9_$]*/.exec(s.slice(i));
    if (id) {
      const w = id[0]; const u = w.toUpperCase(); const e = i + w.length;
      const after = nextSig(e);
      const keep = KEYWORDS.has(u) || WORDS.has(u) || after === '(' || after === '.' || (prev?.k === 'op' && (prev.v === '.' || prev.v === '::')) || (prev?.k === 'kw' && prev.v === 'AS');
      out += keep ? w : `\${TABLE}.${w}`;
      i = e; prev = KEYWORDS.has(u) ? { k: 'kw', v: u } : { k: 'id' }; continue;
    }
    const num = /^(\d+\.?\d*(?:[eE][-+]?\d+)?|\.\d+)/.exec(s.slice(i));
    if (num) { out += num[0]; i += num[0].length; prev = { k: 'num' }; continue; }
    const op = /^(<>|!=|<=|>=|\|\||::|=>|.)/s.exec(s.slice(i));
    out += op[0]; i += op[0].length; prev = { k: 'op', v: op[0] };
  }
  return out;
}

// Omni SQL -> neutral AST (ctx as looker-direct's lowerSql: dialect, mode, ref, tableCol)
export function lowerOmniSql(text, ctx) {
  if (TEMPLATED.test(String(text))) throw new Residue('it uses Omni templating ({{ }} / {% %}: user attributes or filter values)');
  if (/\bOVER\s*\(/i.test(String(text))) throw new Residue('a window function (... OVER (...)) inside the SQL');
  return lowerSql(bindColumns(text), ctx);
}

// ------------------------------------------------------------------ filter objects

const ISO_DATE = /^\d{4}-\d{2}-\d{2}([ T]\d{2}:\d{2}(:\d{2})?)?$/;
const isTime = (t) => t === 'date' || t === 'timestamp';

// a literal for a field of summary type `type`; YAML already typed numbers and booleans
export function literal(v, type) {
  if (v === null || v === undefined) return N.null();
  if (typeof v === 'number') return N.num(v);
  if (typeof v === 'boolean') return N.bool(v);
  const s = String(v);
  if ((type === 'number' || type === 'integer') && s.trim() !== '' && !Number.isNaN(Number(s))) return N.num(Number(s));
  if (type === 'boolean' && /^(true|false)$/i.test(s)) return N.bool(/^true$/i.test(s));
  if (isTime(type)) {
    if (!ISO_DATE.test(s.trim())) throw new Residue(`date value "${s}" (a relative or named period has no exact neutral form)`);
    return N.cast(N.str(s.trim()), / \d|T\d/.test(s) ? 'TIMESTAMP' : 'DATE');
  }
  return N.str(s);
}

const orNull = (c, x) => N.bin('OR', c, N.isnull(x));
const and = (parts) => parts.reduce((a, c) => (a ? N.bin('AND', a, c) : c), null);

// is / not value lists: Omni's "is not" keeps empty values unless null itself is excluded
function valueList(x, vals, type, exclude) {
  const list = [].concat(vals);
  const nn = list.filter((v) => v !== null && v !== undefined);
  const hasNull = nn.length < list.length;
  const lits = nn.map((v) => literal(v, type));
  let c = lits.length ? (lits.length === 1 ? N.bin('=', x, lits[0]) : N.in(x, lits)) : null;
  if (!exclude) return hasNull ? (c ? orNull(c, x) : N.isnull(x)) : (c || N.bool(false));
  c = c ? N.not(c) : null;
  if (hasNull) return c ? N.bin('AND', c, N.isnull(x, true)) : N.isnull(x, true);
  return c ? orNull(c, x) : N.bool(true);
}

const CMP = { greater_than: '>', less_than: '<', greater_than_or_equal_to: '>=', less_than_or_equal_to: '<=', on_or_after: '>=', on_or_before: '<=', before: '<', after: '>' };
const MATCH = { contains: (v) => `%${v}%`, starts_with: (v) => `${v}%`, ends_with: (v) => `%${v}`, does_not_contain: (v) => `%${v}%`, not_contains: (v) => `%${v}%`, does_not_start_with: (v) => `${v}%`, does_not_end_with: (v) => `%${v}` };

// Omni filter object on the neutral expression `x` (a field of summary type `type`) -> { ast, notes } ; ast null = no filter
export function omniFilter(x, cond, type) {
  const notes = [];
  let c = cond;
  if (c === null || typeof c !== 'object' || Array.isArray(c)) c = { is: c };
  c = { ...c };
  // `not: true` next to another operator negates it; `not: <values>` alone is an exclusion list
  let negate = false;
  if (c.not === true && Object.keys(c).length > 1) { negate = true; delete c.not; }
  if (c.negated === true || c.is_negated === true) { negate = true; delete c.negated; delete c.is_negated; }
  if (c.kind !== undefined) throw new Residue(`a relative period (${JSON.stringify(cond)})`);
  const parts = [];
  for (const [k, v] of Object.entries(c)) {
    if (v === undefined) continue;
    if (k === 'is') parts.push(valueList(x, v, type, false));
    else if (k === 'not') parts.push(valueList(x, v, type, true));
    else if (k === 'is_null') parts.push(N.isnull(x, !(v === true || v === 'true')));
    else if (k === 'not_null') parts.push(N.isnull(x, v === true || v === 'true'));
    else if (CMP[k]) {
      if (Array.isArray(v) || (typeof v === 'object' && v !== null)) throw new Residue(`filter ${k}: ${JSON.stringify(v)}`);
      if (k === 'before' || k === 'after') notes.push(`"${k}" read as ${k === 'before' ? 'strictly before' : 'strictly after'} the date`);
      parts.push(N.bin(CMP[k], x, literal(v, isTime(type) ? type : typeof v === 'number' ? 'number' : type)));
    } else if (k === 'between' || k === 'not_between') {
      const [lo, hi] = [].concat(v);
      if (lo === undefined || hi === undefined) throw new Residue(`filter between ${JSON.stringify(v)}`);
      const t = isTime(type) ? type : typeof lo === 'number' ? 'number' : type;
      const r = N.bin('AND', N.bin('>=', x, literal(lo, t)), N.bin('<=', x, literal(hi, t)));
      notes.push('"between" read as including both ends');
      parts.push(k === 'not_between' ? orNull(N.not(r), x) : r);
    } else if (MATCH[k]) {
      const vals = [].concat(v).map(String);
      const like = (s) => N.like(N.call('LOWER', [x]), N.str(MATCH[k](s).toLowerCase()));
      const any = vals.map(like).reduce((a, b) => (a ? N.bin('OR', a, b) : b), null);
      notes.push(`"${k}" read as a case-insensitive match`);
      parts.push(/^(does_)?not_/.test(k) ? orNull(N.not(any), x) : any);
    } else throw new Residue(`filter operator ${k} (${JSON.stringify(cond)})`);
  }
  let ast = and(parts);
  if (ast && negate) ast = orNull(N.not(ast), x);
  return { ast, notes };
}
