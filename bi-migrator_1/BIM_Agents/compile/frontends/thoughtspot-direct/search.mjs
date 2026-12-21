// ThoughtSpot answer search queries -> what an answer shows and filters, read token by token:
//
//   [Region] [Net Revenue] [Order Date].monthly [Status] = 'complete' [Channel].'web' [Channel].'store'
//   [Order Date].'last 12 months' [Order Date].'this year' vs [Order Date].'last year'
//   [Amount] between 10 and 20  sort by [Net Revenue] descending  top 25
//
// -> { columns, buckets: Map(col -> bucket), filters: [{ col, op, values } | { col, op: 'relative', keyword }],
//      sort: [{ col, dir }], top: { n, end }, vs: [{ col, keywords }], unknown: [words] }
// Nothing here knows the model: the reader binds each column name.

export const BUCKETS = new Set(['hourly', 'daily', 'weekly', 'monthly', 'quarterly', 'yearly']);

export function parseSearch(sq) {
  const s = String(sq ?? '');
  const out = { columns: [], buckets: new Map(), filters: [], sort: [], top: null, vs: [], unknown: [] };
  let i = 0;
  let vsPending = null; // the relative-date filter just before a `vs`
  const ws = () => { while (i < s.length && /\s/.test(s[i])) i++; };
  const value = () => {
    ws();
    const c = s[i];
    if (c === "'" || c === '"') { const j = s.indexOf(c, i + 1); const v = s.slice(i + 1, j < 0 ? s.length : j); i = j < 0 ? s.length : j + 1; return { v, quoted: true }; }
    const m = /^[^\s[\]]+/.exec(s.slice(i));
    if (!m) return null;
    i += m[0].length;
    return { v: m[0], quoted: false };
  };
  while (ws(), i < s.length) {
    const rest = s.slice(i);
    let m;
    if ((m = /^sort\s+by\s+\[([^\]]+)\](?:\.([A-Za-z]+))?(?:\s+(descending|ascending|desc|asc)\b)?/i.exec(rest))) {
      out.sort.push({ col: m[1], ...(m[2] && BUCKETS.has(m[2].toLowerCase()) ? { bucket: m[2].toLowerCase() } : {}), dir: m[3] ? (/^desc/i.test(m[3]) ? 'desc' : 'asc') : null });
      i += m[0].length; continue;
    }
    if ((m = /^(top|bottom)\s+(\d+)\b/i.exec(rest))) { out.top = { n: Number(m[2]), end: m[1].toLowerCase() }; i += m[0].length; continue; }
    if ((m = /^vs\b/i.exec(rest))) {
      i += m[0].length;
      const last = out.filters[out.filters.length - 1];
      if (last?.op === 'relative') vsPending = last; else out.unknown.push('vs');
      continue;
    }
    if (s[i] === '[') {
      const j = s.indexOf(']', i);
      if (j < 0) { out.unknown.push(rest); break; }
      const col = s.slice(i + 1, j);
      i = j + 1;
      // [col].suffix: a date bucket, a date keyword, or a value of the column
      if (s[i] === '.') {
        i++;
        const v = value();
        if (!v) { out.unknown.push(`[${col}].`); continue; }
        if (!v.quoted && BUCKETS.has(v.v.toLowerCase())) { out.buckets.set(col, v.v.toLowerCase()); out.columns.push(col); continue; }
        const f = { col, op: 'keyword', keyword: v.v };
        if (vsPending && vsPending.col === col) {
          // [d].'this year' vs [d].'last year': a period comparison, not a filter
          out.filters.splice(out.filters.indexOf(vsPending), 1);
          out.vs.push({ col, keywords: [vsPending.keyword, v.v] });
          vsPending = null;
          continue;
        }
        vsPending = null;
        if (isDateKeyword(v.v)) { out.filters.push({ col, op: 'relative', keyword: v.v }); continue; }
        const prev = out.filters.find((x) => x.col === col && x.op === '=');
        if (prev) prev.values.push(v.v); else out.filters.push({ col, op: '=', values: [v.v] });
        continue;
      }
      ws();
      const op = /^(!=|<>|>=|<=|=|>|<)/.exec(s.slice(i));
      if (op) {
        i += op[0].length;
        const v = value();
        if (!v) { out.unknown.push(`[${col}] ${op[0]}`); continue; }
        const o = op[0] === '<>' ? '!=' : op[0];
        // [c] = 'a' [c] = 'b': either value (ThoughtSpot ORs equalities on one column); [c] != 'a' [c] != 'b': neither
        const prev = (o === '=' || o === '!=') && out.filters.find((x) => x.col === col && x.op === o);
        if (prev) prev.values.push(v.v); else out.filters.push({ col, op: o, values: [v.v] });
        continue;
      }
      const bt = /^between\s+('[^']*'|"[^"]*"|\S+)\s+and\s+('[^']*'|"[^"]*"|\S+)/i.exec(s.slice(i));
      if (bt) { i += bt[0].length; out.filters.push({ col, op: 'between', values: [unq(bt[1]), unq(bt[2])] }); continue; }
      out.columns.push(col);
      continue;
    }
    m = /^\S+/.exec(rest);
    out.unknown.push(m[0]);
    i += m[0].length;
  }
  return out;
}

const unq = (v) => String(v).replace(/^['"]|['"]$/g, '');

const UNIT = { day: 'day', days: 'day', week: 'week', weeks: 'week', month: 'month', months: 'month', quarter: 'quarter', quarters: 'quarter', year: 'year', years: 'year' };

// a ThoughtSpot date keyword -> { unit, first, last } periods relative to the current one (null when it isn't one)
// "last n <units>" is read as the n complete periods before the current one, "this <unit>" as the current one.
export function relativeKeyword(v) {
  const t = String(v).trim().toLowerCase();
  if (t === 'today') return { unit: 'day', first: 0, last: 0 };
  if (t === 'yesterday') return { unit: 'day', first: -1, last: -1 };
  if (t === 'tomorrow') return { unit: 'day', first: 1, last: 1 };
  let m = /^(this|last|next)\s+(day|week|month|quarter|year)$/.exec(t);
  if (m) { const k = { this: 0, last: -1, next: 1 }[m[1]]; return { unit: UNIT[m[2]], first: k, last: k }; }
  m = /^(last|next)\s+(\d+)\s+(days?|weeks?|months?|quarters?|years?)$/.exec(t);
  if (m) { const n = Number(m[2]); return m[1] === 'last' ? { unit: UNIT[m[3]], first: -n, last: -1 } : { unit: UNIT[m[3]], first: 1, last: n }; }
  return null;
}

export const isDateKeyword = (v) => !!relativeKeyword(v) || /^\d{4}$/.test(String(v).trim()) || /^(last|next|this|today|yesterday|tomorrow)\b/i.test(String(v).trim());
