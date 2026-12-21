// Shared by the frontend tests: a summary passes the compiler's checks and the Power BI backend builds it
// with no metric that has a formula turning into a placeholder.
import assert from 'node:assert/strict';
import { summaryToPowerBi } from '../backends/powerbi/build.mjs';
import { validateSummary } from '../core/validate.mjs';

export function roundTrip(summary) {
  const check = validateSummary(summary);
  assert.deepEqual(check.errors, [], `summary checks: ${check.errors.slice(0, 5).join(' | ')}`);
  const out = summaryToPowerBi(summary, { name: summary.source.object_name });
  assert.ok(out.res.files && Object.keys(out.res.files).length, 'the backend wrote project files');
  for (const m of summary.metrics.filter((x) => x.formula)) {
    const it = out.items.find((i) => i.id === m.id);
    assert.notEqual(it?.status, 'placeholder', `metric ${m.name} (${m.formula}) became a placeholder: ${it?.note}`);
  }
  return out;
}

export const metric = (s, name) => s.metrics.find((m) => m.name === name);
export const field = (s, table, name) => s.calculated_fields.find((c) => c.table === table && c.name === name);
export const unresolved = (s) => [...s.metrics, ...s.calculated_fields].filter((x) => x.confidence === 'unresolved');
