// summary/sqlparams.mjs: ${param:X} in table SQL is bound to the parameter's default before any backend sees it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bindSqlParams } from '../summary/sqlparams.mjs';
import { modeDirectToSummary } from '../read/mode/direct/index.mjs';
import { summaryToPowerBi } from '../write/powerbi/build.mjs';
import { summaryToTableau } from '../write/tableau/build.mjs';
import { summaryToQuickSight } from '../write/quicksight/build.mjs';
import { summaryToStreamlit } from '../write/streamlit/build.mjs';
import { summaryToOmni } from '../write/omni/build.mjs';
import { testData } from './test-data.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

test('defaults become typed SQL literals; the template is kept; a missing default is NULL with a gap', () => {
  const s = { parameters: [{ name: 'n', type: 'number', default: 5 }, { name: 'd', type: 'date', default: '2025-01-01' }, { name: 'r', type: 'text', default: "O'Hara" }, { name: 'l', type: 'text', default: ['A', 'B'] }, { name: 'x', type: 'text' }],
    tables: [{ name: 'T', physical: { sql: 'select * from t where a >= ${param:n} and d >= ${param:d} and r = ${param:r} and c in (${param:l}) and z = ${param:x}' } }, { name: 'U', physical: { table: 'u' } }] };
  const { summary: b, gaps } = bindSqlParams(s);
  assert.equal(b.tables[0].physical.sql, "select * from t where a >= 5 and d >= DATE '2025-01-01' and r = 'O''Hara' and c in ('A', 'B') and z = NULL");
  assert.equal(b.tables[0].physical.sql_template, s.tables[0].physical.sql);
  assert.equal(b.tables[1], s.tables[1]);
  assert.ok(s.tables[0].physical.sql.includes('${param:n}'), 'input not changed');
  assert.equal(gaps.length, 2);
});

test('mode pipeline-liquid: no backend output carries a raw ${param:...}', async () => {
  const dir = testData('mode', 'direct', 'pipeline-liquid');
  const { summary } = await modeDirectToSummary(dir, { sources: JSON.parse(fs.readFileSync(path.join(dir, 'sources.json'), 'utf8')) });
  assert.ok(JSON.stringify(summary.tables).includes('${param:'), 'fixture reads parameters in SQL');
  for (const fn of [summaryToPowerBi, summaryToTableau, summaryToQuickSight, summaryToStreamlit, summaryToOmni]) {
    const { res } = fn(summary, { name: 'p' });
    const text = Object.values(res.files).map(String).join('\n');
    // descriptions may name the parameters; SQL must not reference them raw
    assert.doesNotMatch(text, /(=|>=|<=|\()\s*\$\{param:/, 'no raw parameter reference in SQL');
    assert.match(text, /d\.region = 'West'/);
    assert.ok(res.gaps.some((g) => g.kind === 'parameter' && /fixed at the default/.test(g.detail)));
  }
});
