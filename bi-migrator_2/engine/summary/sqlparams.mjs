// ${param:X} inside a table's SQL (physical.sql or a load relation's sql) -> the parameter's default value, so every
// backend gets SQL its warehouse can run. The original text is kept as physical.sql_template (unless the reader already
// set one) and each bound table gets a gap: the target query is fixed at the default until it is re-wired to the
// target's own query parameter.
//
//   const { summary: bound, gaps } = bindSqlParams(summary);   // summary itself is not changed

const PARAM = /\$\{param:([^}]+)\}/g;

function literal(p) {
  const v = p?.default;
  if (v === undefined || v === null || (Array.isArray(v) && !v.length)) return null;
  const one = (x) => {
    if (p.type === 'number' || p.type === 'integer' || p.type === 'decimal') return Number.isFinite(Number(x)) ? String(Number(x)) : null;
    if (p.type === 'boolean') return /^(true|1|yes)$/i.test(String(x)) ? 'TRUE' : 'FALSE';
    if (p.type === 'date') return `DATE '${String(x).slice(0, 10).replace(/'/g, "''")}'`;
    if (p.type === 'datetime' || p.type === 'timestamp') return `TIMESTAMP '${String(x).replace('T', ' ').replace(/'/g, "''")}'`;
    return `'${String(x).replace(/'/g, "''")}'`;
  };
  const vals = (Array.isArray(v) ? v : [v]).map(one);
  return vals.some((x) => x === null) ? null : vals.join(', ');
}

export function bindSqlParams(summary) {
  const params = new Map((summary.parameters || []).map((p) => [p.name, p]));
  const gaps = [];
  if (!JSON.stringify(summary.tables || []).includes('${param:')) return { summary, gaps };
  const bind = (sql, table) => sql.replace(PARAM, (m, name) => {
    const lit = literal(params.get(name));
    if (lit === null) { gaps.push({ kind: 'parameter', table, detail: `${table}: parameter ${name} in the table's SQL has no default value to run with; NULL is used — set it in the target.` }); return 'NULL'; }
    return lit;
  });
  const tables = summary.tables.map((t) => {
    const ph = t.physical;
    if (!ph || !JSON.stringify(ph).includes('${param:')) return t;
    const used = [...new Set([...JSON.stringify(ph).matchAll(PARAM)].map((m) => m[1]))];
    const out = { ...ph };
    if (typeof ph.sql === 'string' && ph.sql.includes('${param:')) { out.sql_template ??= ph.sql; out.sql = bind(ph.sql, t.name); }
    if (Array.isArray(ph.load)) out.load = ph.load.map((l) => (l?.relation?.sql?.includes('${param:') ? { ...l, relation: { ...l.relation, sql: bind(l.relation.sql, t.name) } } : l));
    gaps.push({ kind: 'parameter', table: t.name, detail: `${t.name}: its SQL reads parameter${used.length > 1 ? 's' : ''} ${used.join(', ')}; the query is fixed at the default value${used.length > 1 ? 's' : ''} (see physical.sql_template) — re-wire to a query parameter in the target to let people change ${used.length > 1 ? 'them' : 'it'}.` });
    return { ...t, physical: out };
  });
  return { summary: { ...summary, tables }, gaps };
}

// wraps a backend (summary, opts) -> { res, items } so it always gets runnable SQL and reports what was fixed
export const withSqlParams = (backend) => (summary, opts) => {
  const { summary: bound, gaps } = bindSqlParams(summary);
  const out = backend(bound, opts);
  if (gaps.length && out?.res) out.res.gaps = [...(out.res.gaps || []), ...gaps];
  return out;
};
