// Neutral formula AST: what every frontend lowers to and every backend reads.
//
// It renders to the neutral formula language of contracts/neutral-formula.md (ANSI-style SQL
// with ${...} references), so a bi-summary.json built by a compiler frontend is the same
// contract a person reviews and a writer builds from. Rendering is fully parenthesised, so
// the text always parses back (write-powerbi/scripts/lib/powerbi/sqlexpr.mjs) to the same tree.
//
// Extensions to the function list (documented in compile/README.md, handled by backends via
// their custom-function hooks): LOOKUP(${Map.Value}, ${Map.Key}, key [, default]),
// MONTHNAME(d), DAYNAME(d), MONTHNAME_FULL(d), DAYNAME_FULL(d), PERCENTILE(x, p) (inclusive, an aggregate).

export class Residue extends Error {
  // an expression (or part of one) the frontend can't lower faithfully: goes to the fallback lane
  constructor(reason) { super(reason); this.name = 'Residue'; }
}

export const N = {
  num: (v) => ({ t: 'num', v: Number(v) }),
  str: (v) => ({ t: 'str', v: String(v) }),
  null: () => ({ t: 'null' }),
  bool: (v) => ({ t: 'bool', v: !!v }),
  ref: (name) => ({ t: 'ref', name }),
  bin: (op, l, r) => ({ t: 'bin', op, l, r }),
  not: (e) => ({ t: 'not', e }),
  neg: (e) => ({ t: 'neg', e }),
  call: (fn, args = [], extra = {}) => ({ t: 'call', fn, args, ...extra }),
  case: (whens, otherwise = null, subject = null) => ({ t: 'case', whens, else: otherwise, subject }),
  in: (e, list, not = false) => ({ t: 'in', e, list, not }),
  like: (e, pat, not = false) => ({ t: 'like', e, pat, not }),
  isnull: (e, not = false) => ({ t: 'isnull', e, not }),
  cast: (e, type) => ({ t: 'cast', e, type }),
};

const q = (s) => `'${String(s).replace(/'/g, "''")}'`;

export function render(n) {
  switch (n.t) {
    case 'num': return Number.isFinite(n.v) ? String(n.v) : 'NULL';
    case 'str': return q(n.v);
    case 'null': return 'NULL';
    case 'bool': return n.v ? 'TRUE' : 'FALSE';
    case 'ref': return `\${${n.name}}`;
    case 'bin': return `(${render(n.l)} ${n.op} ${render(n.r)})`;
    case 'not': return `(NOT ${render(n.e)})`;
    case 'neg': return `(-${render(n.e)})`;
    case 'call': return `${n.fn}(${n.distinct ? 'DISTINCT ' : ''}${n.args.map(render).join(', ')})`;
    case 'case': return `CASE${n.subject ? ` ${render(n.subject)}` : ''} ${n.whens.map(([c, v]) => `WHEN ${render(c)} THEN ${render(v)}`).join(' ')}${n.else ? ` ELSE ${render(n.else)}` : ''} END`;
    case 'in': return `(${render(n.e)}${n.not ? ' NOT' : ''} IN (${n.list.map(render).join(', ')}))`;
    case 'like': return `(${render(n.e)}${n.not ? ' NOT' : ''} LIKE ${render(n.pat)})`;
    case 'isnull': return `(${render(n.e)} IS${n.not ? ' NOT' : ''} NULL)`;
    case 'cast': return `CAST(${render(n.e)} AS ${n.type})`;
    default: throw new Error(`neutral render: unknown node ${n.t}`);
  }
}

// strip one level of redundant outer parentheses for display
export const tidy = (s) => (/^\(.*\)$/s.test(s) && balanced(s.slice(1, -1)) ? s.slice(1, -1) : s);
function balanced(s) { let d = 0; for (const c of s) { if (c === '(') d++; else if (c === ')' && --d < 0) return false; } return d === 0; }

export function walkN(n, fn) {
  if (!n || typeof n !== 'object') return;
  fn(n);
  for (const v of Object.values(n)) {
    if (Array.isArray(v)) v.forEach((x) => (Array.isArray(x) ? x.forEach((y) => walkN(y, fn)) : walkN(x, fn)));
    else if (v && typeof v === 'object' && v.t) walkN(v, fn);
  }
}

export const refsIn = (n) => { const out = []; walkN(n, (x) => { if (x.t === 'ref') out.push(x.name); }); return [...new Set(out)]; };

// ------------------------------------------------------------------ English (templates, no model)

// SALES_AMOUNT -> Sales Amount; OrderDate -> Order Date; CUSTOMER_ID -> Customer ID
export function pretty(name) {
  let n = String(name ?? '').replace(/^.*\./, '') || String(name ?? '');
  n = n.replace(/[_-]+/g, ' ').replace(/(?<=[a-z0-9])(?=[A-Z])/g, ' ').trim();
  return n.split(/\s+/).map((w) => (/^(id|ytd|mtd|qtd|kpi|sku|ly|py)$/i.test(w) ? w.toUpperCase() : w.length > 1 && w === w.toUpperCase() ? w[0] + w.slice(1).toLowerCase() : w)).join(' ');
}

const refWords = (name) => (name.startsWith('metric:') ? `"${name.slice(7)}"` : name.startsWith('field:') ? pretty(name.slice(6)) : pretty(name.split('.').slice(1).join('.') || name));
const AGG_EN = { SUM: 'total', AVG: 'average', MIN: 'lowest', MAX: 'highest', COUNT: 'number of', COUNT_DISTINCT: 'number of distinct', MEDIAN: 'median', STDDEV: 'standard deviation of' };
const OP_EN = { '+': 'plus', '-': 'minus', '*': 'times', '/': 'divided by', '=': 'is', '<>': 'is not', '<': 'is below', '<=': 'is at most', '>': 'is above', '>=': 'is at least', AND: 'and', OR: 'or', '||': 'followed by' };

export function english(n) {
  switch (n.t) {
    case 'num': return String(n.v);
    case 'str': return `"${n.v}"`;
    case 'null': return 'nothing';
    case 'bool': return n.v ? 'true' : 'false';
    case 'ref': return refWords(n.name);
    case 'bin': return `${english(n.l)} ${OP_EN[n.op] || n.op} ${english(n.r)}`;
    case 'not': return `not (${english(n.e)})`;
    case 'neg': return `minus ${english(n.e)}`;
    case 'in': return `${english(n.e)} ${n.not ? 'is not' : 'is'} ${n.list.length === 1 ? english(n.list[0]) : `one of ${n.list.map(english).join(', ')}`}`;
    case 'like': return `${english(n.e)} ${n.not ? "doesn't match" : 'matches'} ${english(n.pat)}`;
    case 'isnull': return `${english(n.e)} is ${n.not ? 'not ' : ''}empty`;
    case 'cast': return english(n.e);
    case 'case': return n.whens.length === 1 ? `${english(n.whens[0][1])} when ${english(n.whens[0][0])}${n.else ? `, otherwise ${english(n.else)}` : ''}` : `a choice between ${n.whens.length + (n.else ? 1 : 0)} values depending on ${english(n.subject || n.whens[0][0])}`;
    case 'call': {
      const w = AGG_EN[n.fn];
      if (n.fn === 'COUNT' && n.args[0]?.t === 'num') return 'number of rows';
      if (w) return `${w} ${english(n.args[0])}`;
      if (n.fn === 'COALESCE') return `${english(n.args[0])} (or ${english(n.args[1])} when empty)`;
      return `${n.fn.toLowerCase()}(${n.args.map(english).join(', ')})`;
    }
    default: return '?';
  }
}

export function structureEnglish({ filters = [], grain, window: win }, filterAsts = []) {
  const parts = [];
  if (filterAsts.length) parts.push(`only where ${filterAsts.map(english).join(' and ')}`);
  else if (filters.length) parts.push(`only where ${filters.join(' and ')}`);
  if (grain?.ignore_filters_on?.includes('*')) parts.push('ignoring all selections');
  else if (grain?.ignore_filters_on?.length) parts.push(`ignoring selections on ${grain.ignore_filters_on.map(refWords).join(', ')}`);
  if (grain?.type === 'fixed' && grain.keep_selections) parts.push(grain.dimensions?.length ? `per ${grain.dimensions.map(refWords).join(', ')} only, whatever else the chart is split by` : 'for everything selected, whatever the chart is split by');
  else if (grain?.type === 'fixed') parts.push(`per ${grain.dimensions.map(refWords).join(', ')}, whatever the view shows`);
  if (grain?.type === 'include') parts.push(`worked out per ${grain.dimensions.map(refWords).join(', ')}, then ${grain.aggregate === 'avg' ? 'averaged' : grain.aggregate === 'max' ? 'the highest taken' : grain.aggregate === 'min' ? 'the lowest taken' : 'added up'}`);
  if (win) {
    const along = (win.order_by || []).map(refWords).join(', ');
    parts.push({ running_total: `as a running total along ${along}`, rank: `as a rank across ${along}`, lookup: `for the ${win.offset < 0 ? 'previous' : 'next'}${Math.abs(win.offset) > 1 ? ` ${Math.abs(win.offset)}th` : ''} ${along}` }[win.type] || win.type);
  }
  return parts.join(', ');
}
