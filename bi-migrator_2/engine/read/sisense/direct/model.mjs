// Sisense data model (ElastiCube / live model export) pieces: column types, providers, relation direction and the
// ElastiCube SQL of custom columns -> neutral formula AST.
//
//   lowerCustomColumn(text, { ref(name) -> { ref, type } })  -> { ast, notes }   (throws Residue)
//
// The expression is parsed with the parser of ATA's sisense-to-powerbi lib (vendor/powerbi/sqlexpr.mjs, parsing only);
// [Column] / [Table].[Column] / [Table.Column] references are bound by the caller. Only functions with an exact neutral
// form are mapped; anything else throws Residue.

import { parseSql } from '../../../lib/powerbi/sqlexpr.mjs';
import { N, Residue } from '../../../summary/neutral.mjs';

// Sisense column type codes -> summary column types
export const TYPE = { 18: 'text', 8: 'integer', 11: 'integer', 5: 'number', 6: 'number', 7: 'number', 4: 'timestamp', 31: 'date', 3: 'boolean' };
// JAQL datatype (on widget items) -> summary type, for tables only seen in dashboards
export const JAQL_TYPE = { numeric: 'number', datetime: 'timestamp', text: 'text' };
// connection provider -> warehouse class (as ATA's converter)
export const PROVIDER = { snowflake: 'snowflake', postgresql: 'postgres', postgres: 'postgres', redshift: 'redshift', sqlserver: 'sqlserver', mssql: 'sqlserver', mysql: 'mysql', bigquery: 'bigquery', googlebigquery: 'bigquery', databricks: 'databricks', oracle: 'oracle' };
export const FILE_PROVIDERS = new Set(['csv', 'excel', 'json']);

const REF = /^\[([^\]]+)\]/;
const UNIT_ADD = { ADDYEARS: 'year', ADDMONTHS: 'month', ADDDAYS: 'day', ADDHOURS: 'hour', ADDMINUTES: 'minute', ADDSECONDS: 'second' };
const DIFF = { YEARDIFF: 'year', QUARTERDIFF: 'quarter', MONTHDIFF: 'month', DAYDIFF: 'day', HOURDIFF: 'hour', MINUTEDIFF: 'minute', SECONDDIFF: 'second' };
const SAME = { ABS: 'ABS', ROUND: 'ROUND', CEILING: 'CEIL', CEIL: 'CEIL', FLOOR: 'FLOOR', SQRT: 'SQRT', POWER: 'POWER', MOD: 'MOD', EXP: 'EXP', LN: 'LN', LOG10: 'LOG10', SIGN: 'SIGN',
  LOWER: 'LOWER', LCASE: 'LOWER', UPPER: 'UPPER', UCASE: 'UPPER', TRIM: 'TRIM', LEFT: 'LEFT', RIGHT: 'RIGHT', LENGTH: 'LENGTH', LEN: 'LENGTH', REPLACE: 'REPLACE',
  GETYEAR: 'YEAR', GETMONTH: 'MONTH', GETDAY: 'DAY', GETHOUR: 'HOUR', GETMINUTE: 'MINUTE', YEAR: 'YEAR', MONTH: 'MONTH', DAY: 'DAY', COALESCE: 'COALESCE', NULLIF: 'NULLIF' };
const CAST = { TOSTRING: 'TEXT', TOTEXT: 'TEXT', TOINT: 'INTEGER', TOINTEGER: 'INTEGER', TODOUBLE: 'NUMBER', TONUMBER: 'NUMBER' };

export function lowerCustomColumn(text, ctx) {
  // [Table].[Column] -> [Table.Column], so the parser sees one reference
  const src = String(text ?? '').replace(/\[([^\]]+)\]\s*\.\s*\[([^\]]+)\]/g, '[$1.$2]');
  let ast;
  try { ast = parseSql(src, { refs: [REF] }); } catch (e) { throw new Residue(`the ElastiCube SQL doesn't parse as an expression (${e.message})`); }
  const notes = [];
  return { ast: new Lower(ctx, notes).e(ast), notes };
}

class Lower {
  constructor(ctx, notes) { this.ctx = ctx; this.notes = notes; }

  e(n) {
    switch (n.t) {
      case 'num': return N.num(n.v);
      case 'str': return N.str(n.v);
      case 'null': return N.null();
      case 'bool': return N.bool(n.v);
      case 'paren': return this.e(n.a);
      case 'ref': return N.ref(this.ctx.ref(n.name).ref);
      case 'id': throw new Residue(`bare identifier ${n.name}`);
      case 'un': return n.op === 'NOT' ? N.not(this.e(n.a)) : N.neg(this.e(n.a));
      case 'bin': {
        if (n.op === '%') return N.call('MOD', [this.e(n.a), this.e(n.b)]);
        if (['+', '-', '*', '/', '=', '<>', '<', '<=', '>', '>=', 'AND', 'OR', '||'].includes(n.op)) return N.bin(n.op, this.e(n.a), this.e(n.b));
        throw new Residue(`operator ${n.op}`);
      }
      case 'isnull': return N.isnull(this.e(n.a), n.not);
      case 'in': return N.in(this.e(n.a), n.list.map((x) => this.e(x)), n.not);
      case 'between': { const a = this.e(n.a); const r = N.bin('AND', N.bin('>=', a, this.e(n.lo)), N.bin('<=', a, this.e(n.hi))); return n.not ? N.not(r) : r; }
      case 'like': if (n.ci) throw new Residue('ILIKE'); return N.like(this.e(n.a), this.e(n.pat), n.not);
      case 'case': return N.case(n.whens.map(([c, v]) => [this.e(c), this.e(v)]), n.else ? this.e(n.else) : null, n.subject ? this.e(n.subject) : null);
      case 'cast': {
        const t = { VARCHAR: 'TEXT', TEXT: 'TEXT', STRING: 'TEXT', INT: 'INTEGER', INTEGER: 'INTEGER', BIGINT: 'INTEGER', FLOAT: 'NUMBER', DOUBLE: 'NUMBER', DECIMAL: 'NUMBER', NUMERIC: 'NUMBER', DATE: 'DATE', DATETIME: 'TIMESTAMP', TIMESTAMP: 'TIMESTAMP', BOOLEAN: 'BOOLEAN' }[String(n.type).toUpperCase()];
        if (!t) throw new Residue(`cast to ${n.type}`);
        return N.cast(this.e(n.a), t);
      }
      case 'call': return this.call(n);
      default: throw new Residue(`SQL construct ${n.t}`);
    }
  }

  call(n) {
    const fn = n.fn; const a = n.args;
    const want = (k) => { if (a.length !== k) throw new Residue(`${fn} with ${a.length} argument(s)`); };
    if (['SUM', 'AVG', 'MIN', 'MAX', 'COUNT'].includes(fn)) throw new Residue(`aggregate ${fn}() in a custom column (it runs per row in the ElastiCube)`);
    if (fn === 'ROUND' && a.length === 1) return N.call('ROUND', [this.e(a[0]), N.num(0)]);
    if (SAME[fn]) return N.call(SAME[fn], a.map((x) => this.e(x)));
    if (CAST[fn]) { want(1); return N.cast(this.e(a[0]), CAST[fn]); }
    if (fn === 'CONCAT') { if (a.length < 2) throw new Residue('CONCAT with one argument'); return a.map((x) => this.e(x)).reduce((x, y) => N.bin('||', x, y)); }
    if (fn === 'SUBSTRING' || fn === 'SUBSTR' || fn === 'MID') { if (a.length !== 3) throw new Residue(`${fn} with ${a.length} argument(s)`); return N.call('SUBSTR', a.map((x) => this.e(x))); }
    if (fn === 'IF' || fn === 'IIF') { want(3); return N.case([[this.e(a[0]), this.e(a[1])]], this.e(a[2])); }
    if (fn === 'IFNULL' || fn === 'ISNULL' && a.length === 2) { want(2); return N.call('COALESCE', [this.e(a[0]), this.e(a[1])]); }
    if (fn === 'ISNULL') { want(1); return N.isnull(this.e(a[0])); }
    if (UNIT_ADD[fn]) { want(2); return N.call('DATEADD', [N.str(UNIT_ADD[fn]), this.e(a[1]), this.e(a[0])]); }
    if (DIFF[fn]) {
      want(2);
      // ElastiCube XxxDiff(a, b) = a - b in whole units; the neutral DATEDIFF(unit, start, end) counts unit boundaries
      this.notes.push(`${fn}(a, b) is read as the number of ${DIFF[fn]} boundaries from b to a (DATEDIFF); Sisense may count whole ${DIFF[fn]}s elapsed instead.`);
      return N.call('DATEDIFF', [N.str(DIFF[fn]), this.e(a[1]), this.e(a[0])]);
    }
    if (fn === 'NOW' || fn === 'GETDATE') { want(0); return N.call('CURRENT_TIMESTAMP', []); }
    if (fn === 'TODAY' || fn === 'CURRENT_DATE') return N.call('CURRENT_DATE', []);
    if (fn === 'CURRENT_TIMESTAMP') return N.call('CURRENT_TIMESTAMP', []);
    throw new Residue(`${fn}() has no neutral form`);
  }
}

// the "one" side of a Sisense relation (a group of equal columns): the table whose column looks like its key, else the smaller table
export function oneSide(cols) {
  const keyish = (c) => (/(^|\s|_)id$|key$/i.test(c.name) && c.rec.columns.length <= Math.max(3, Math.min(...cols.map((x) => x.rec.columns.length))) ? 0 : 1);
  const factish = (c) => (/(fact|sales|orders?|commerce|transactions?|events?|lines?)/i.test(c.rec.sname) ? 1 : 0);
  return [...cols].sort((a, b) => keyish(a) - keyish(b) || factish(a) - factish(b) || a.rec.columns.length - b.rec.columns.length)[0];
}
