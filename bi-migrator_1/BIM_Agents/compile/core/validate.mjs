// Checks a compiled bi-summary.json before anyone reviews it or a backend builds it:
// required sections, every formula parses with the neutral parser, every ${ref} and every
// visual/filter/parity field resolves, every unresolved item has a gap.

import { parseSql, refsOf } from '../../write/write-powerbi/scripts/lib/powerbi/sqlexpr.mjs';

export const REF = /^\$\{([^}]+)\}/;
const REQUIRED = ['summary_version', 'source', 'purpose', 'data_sources', 'tables', 'relationships', 'calculated_fields', 'metrics', 'pages', 'parity_checks', 'gaps'];

export function refUniverse(s) {
  const columns = new Set();
  for (const t of s.tables) for (const c of t.columns) columns.add(`${t.name}.${c.name}`);
  for (const c of s.calculated_fields) columns.add(`${c.table}.${c.name}`);
  return { columns, metrics: new Set(s.metrics.map((m) => m.name)), params: new Set((s.parameters || []).map((p) => p.name)) };
}

export function refOk(name, u) {
  if (name.startsWith('metric:')) return u.metrics.has(name.slice(7));
  if (name.startsWith('param:')) return u.params.has(name.slice(6));
  if (name.startsWith('field:')) return [...u.columns].some((c) => c.endsWith(`.${name.slice(6)}`));
  return u.columns.has(name);
}

// null when fine, else the problem
export function checkFormula(text, u) {
  let ast;
  try { ast = parseSql(text, { refs: [REF] }); } catch (e) { return `does not parse: ${e.message}`; }
  const bad = refsOf(ast).filter((r) => r.t === 'ref' && !refOk(r.name, u)).map((r) => r.name);
  if (refsOf(ast).some((r) => r.t !== 'ref')) return 'uses a bare identifier instead of a ${...} reference';
  return bad.length ? `unknown reference(s): ${bad.join(', ')}` : null;
}

export function validateSummary(s) {
  const errors = []; const warnings = [];
  for (const k of REQUIRED) if (!(k in s)) errors.push(`missing section ${k}`);
  const u = refUniverse(s);
  const gapItems = new Set(s.gaps.map((g) => g.item));
  for (const m of s.metrics) {
    if (m.formula) { const p = checkFormula(m.formula, u); if (p) errors.push(`metric ${m.name}: ${p}`); }
    for (const f of m.filters || []) { const p = checkFormula(f, u); if (p) errors.push(`metric ${m.name} filter: ${p}`); }
    for (const d of [...(m.grain?.dimensions || []), ...(m.window?.order_by || []), ...(m.grain?.ignore_filters_on || []).filter((x) => x !== '*')]) if (!refOk(d, u)) errors.push(`metric ${m.name}: unknown dimension ${d}`);
    // same rule as bim-verify assert_summary: the gap's item is the unresolved item's id (or name)
    if (!m.formula && !gapItems.has(m.id) && !gapItems.has(m.name)) errors.push(`metric ${m.name} is unresolved with no gap`);
  }
  for (const c of s.calculated_fields) {
    if (c.formula) { const p = checkFormula(c.formula, u); if (p) errors.push(`field ${c.table}.${c.name}: ${p}`); }
    else if (!gapItems.has(c.id) && !gapItems.has(c.name)) errors.push(`field ${c.table}.${c.name} is unresolved with no gap`);
  }
  for (const r of s.relationships) {
    // contract: `Table.Column` or lists of them (a join on several columns), the same length on both sides
    for (const e of [r.from, r.to].flat()) if (!refOk(e, u)) errors.push(`relationship ${r.from} -> ${r.to}: unknown ${e}`);
    if ([r.from, r.to].flat().length && [r.from].flat().length !== [r.to].flat().length) errors.push(`relationship ${r.from} -> ${r.to}: the two sides list a different number of columns`);
  }
  for (const p of s.pages) for (const v of p.visuals) {
    for (const [role, list] of Object.entries(v.fields || {})) for (const r of list) if (!refOk(r, u)) errors.push(`visual ${v.id} ${role}: unknown ${r}`);
    if (v.position && v.position.col + v.position.width > 12) warnings.push(`visual ${v.id} overflows the 12-column grid`);
  }
  for (const f of s.filters || []) if (!refOk(f.field, u)) errors.push(`filter ${f.id}: unknown ${f.field}`);
  for (const pc of s.parity_checks) if (!u.metrics.has(pc.metric)) errors.push(`parity ${pc.id}: unknown metric ${pc.metric}`);
  const counts = {
    tables: s.tables.length, relationships: s.relationships.length, calculated_fields: s.calculated_fields.length,
    metrics: s.metrics.length, helper_metrics: s.metrics.filter((m) => m.hidden).length,
    exact: [...s.metrics, ...s.calculated_fields].filter((x) => x.confidence === 'exact').length,
    interpreted: [...s.metrics, ...s.calculated_fields].filter((x) => x.confidence === 'interpreted').length,
    unresolved: [...s.metrics, ...s.calculated_fields].filter((x) => x.confidence === 'unresolved').length,
    pages: s.pages.length, visuals: s.pages.reduce((n, p) => n + p.visuals.length, 0), parity_checks: s.parity_checks.length, gaps: s.gaps.length,
  };
  return { ok: !errors.length, errors, warnings, counts };
}
