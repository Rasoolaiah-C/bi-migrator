// node --test "engine/tests/*.test.mjs"
// The direct Looker reader (read/looker/direct): LookML -> its tree -> neutral summary, no Power BI model.
// Fixtures: test-data/looker/converter/complex-retail and ATA's looker-to-powerbi fixtures (test-data/looker/direct/).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { lookerDirectToSummary, filterCondition } from '../read/looker/direct/index.mjs';
import { lookerToSummary } from '../read/looker/via-powerbi/index.mjs';
import { validateSummary } from '../summary/validate.mjs';
import { summaryToExtract } from '../summary/extract.mjs';
import { N, render } from '../summary/neutral.mjs';
import { metric, field } from './helpers.mjs';
import { testData } from './test-data.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SF = JSON.parse(fs.readFileSync(testData('looker', 'converter', 'sources.json'), 'utf8'));
const FX = (n) => testData('looker', 'direct', n);
const FIXTURES = [
  ['complex-retail', testData('looker', 'converter', 'complex-retail'), SF],
  ['e2e-sales', FX('e2e-sales'), JSON.parse(fs.readFileSync(FX('e2e-sales/sources.json'), 'utf8'))],
  ['readiness-chain-extends', FX('readiness-chain-extends'), { '*': { ...SF['*'], dbname: 'DB' } }],
  ['skilltest-course-performance', FX('skilltest-course-performance'), SF],
  ['skilltest-derived', FX('skilltest-derived'), { '*': { ...SF['*'], dbname: 'DEMO' } }],
  ['skilltest-looks', FX('skilltest-looks'), SF],
  ['skilltest-orders', FX('skilltest-orders'), SF],
];
const BACKENDS = [['powerbi', 'summaryToPowerBi'], ['tableau', 'summaryToTableau'], ['quicksight', 'summaryToQuickSight'], ['streamlit', 'summaryToStreamlit'], ['omni', 'summaryToOmni']];
const PY = [process.env.PYTHON, 'python', 'python3', 'py'].filter(Boolean).find((c) => spawnSync(c, ['--version'], { stdio: 'ignore' }).status === 0);
const SERVER = path.resolve(HERE, '..', '..', 'server');
const count = (s, c) => [...s.metrics, ...s.calculated_fields].filter((x) => x.confidence === c).length;

for (const [name, dir, sources] of FIXTURES) {
  test(`looker-direct ${name}: valid summary, no DAX in it, every backend builds it, no more unresolved than the ATA route`, async () => {
    const { summary, residue } = await lookerDirectToSummary(dir, { sources });
    const check = validateSummary(summary);
    assert.deepEqual(check.errors, [], check.errors.slice(0, 5).join(' | '));
    assert.equal(summary.source.tool, 'looker');
    // nothing passed through Power BI: no DAX source language, no DAX functions
    assert.ok(![...summary.metrics, ...summary.calculated_fields].some((x) => x.source_language === 'dax'));
    assert.doesNotMatch(JSON.stringify(summary), /CALCULATE\(|SUMX\(|DIVIDE\(|BLANK\(\)/);
    // every unresolved item is in the residue and has a gap
    for (const x of [...summary.metrics, ...summary.calculated_fields].filter((i) => i.confidence === 'unresolved')) {
      assert.ok(residue.some((r) => r.id === x.id), `${x.name} is in the residue`);
      assert.ok(summary.gaps.some((g) => g.item === x.id), `${x.name} has a gap`);
    }
    for (const [tool, fn] of BACKENDS) {
      const out = (await import(`../write/${tool}/build.mjs`))[fn](summary, { name: summary.source.object_name });
      const { res, items } = out;
      assert.ok(Object.keys(res.files).length, `${tool} wrote files`);
      for (const m of summary.metrics) assert.ok(items.some((i) => i.id === m.id), `${tool} lists metric ${m.name}`);
    }
    const ata = (await lookerToSummary(dir, { sources })).summary;
    assert.ok(count(summary, 'unresolved') <= count(ata, 'unresolved'), `unresolved ${count(summary, 'unresolved')} vs ATA ${count(ata, 'unresolved')}`);
  });
}

test('looker-direct complex-retail: measures, filters, grain, Liquid parameters, timeframes, security', async () => {
  const { summary: s } = await lookerDirectToSummary(FIXTURES[0][1], { sources: SF });
  assert.equal(metric(s, 'Total Net Revenue').formula, 'SUM(${Order Fact.Net Revenue})');
  assert.equal(metric(s, 'Order Count').formula, 'COUNT_DISTINCT(${Order Fact.Order ID})');
  assert.equal(metric(s, 'Line Count').formula, 'COUNT(1)');
  // filters: -> metric filters
  assert.deepEqual(metric(s, 'Completed Revenue').filters, ["${Order Fact.Order Status} IN ('COMPLETE', 'SHIPPED')"]);
  assert.deepEqual(metric(s, 'Online Order Count').filters, ["${Order Fact.Order Channel} = 'ONLINE'", "${Order Fact.Is Weekend} = 'No'"]);
  // type: number over measures; NULLIF(x, 0) is the neutral `/`
  assert.equal(metric(s, 'Average Order Value').formula, '${metric:Total Net Revenue} / ${metric:Order Count}');
  // sum_distinct -> include grain over the distinct key
  assert.deepEqual(metric(s, 'Revenue Per Customer').grain, { type: 'include', dimensions: ['Order Fact.Customer Key'], aggregate: 'sum' });
  assert.equal(metric(s, 'P90 Line Value').formula, 'PERCENTILE(${Order Fact.Net Revenue}, 0.9)');
  // Liquid: {% parameter %} and _parameter_value branches -> parameter references (the ATA route left both unresolved)
  assert.equal(field(s, 'Order Fact', 'Is Big Order').formula, "CASE WHEN (${Order Fact.Net Revenue} >= ${param:Big Order Threshold}) THEN 'Yes' ELSE 'No' END");
  assert.equal(metric(s, 'Big Order Count').confidence, 'exact');
  assert.match(metric(s, 'Selected Metric').formula, /^CASE WHEN \(\$\{param:Metric\} = 'revenue'\) THEN \$\{metric:Total Net Revenue\}/);
  // a warehouse function with a neutral form (Snowflake DAYOFWEEKISO)
  assert.equal(field(s, 'Order Fact', 'Is Weekend').formula, "CASE WHEN ((MOD((DAYOFWEEK(${Order Fact.Order Raw}) + 6), 7) + 1) IN (6, 7)) THEN 'Yes' ELSE 'No' END");
  // dimension_group timeframes; Looker weeks start on Monday, as the neutral week does
  assert.equal(field(s, 'Order Fact', 'Order Week').formula, "DATE_TRUNC('week', ${Order Fact.Order Raw})");
  assert.equal(field(s, 'Order Fact', 'Order Month Name').sort_by, 'Order Month Num');
  assert.equal(field(s, 'Order Fact', 'Days Ship Lag').formula, "DATEDIFF('day', ${Order Fact.Order Raw}, ${Order Fact.Ship Raw})");
  // role-played joins keep their own tables; one_to_many -> many side first
  assert.ok(s.relationships.some((r) => r.from === 'Order Fact.Ship Date Key' && r.to === 'Ship Date.Date Key'));
  assert.ok(s.relationships.some((r) => r.from === 'Returns.Order ID' && r.to === 'Order Fact.Order ID' && r.cardinality === 'many_to_one'));
  // a plain warehouse table, its data source from the sources map
  const of = s.tables.find((t) => t.name === 'Order Fact');
  assert.deepEqual([of.physical.database, of.physical.schema, of.physical.table], ['DEMO_DB', 'DEMO', 'ORDER_FACT']);
  assert.equal(s.data_sources[0].type, 'snowflake');
  assert.ok(s.tables.some((t) => t.physical.sql), 'the derived table keeps its SQL');
  // access_filter -> a row-level security rule
  assert.deepEqual(s.security.map((x) => x.rule), ['${Customer Dim.Region} = ${user:attribute:allowed_region}']);
  // dashboard filters -> filter controls on the listening tiles
  const region = s.filters.find((f) => f.scope === 'page' && f.field === 'Customer Dim.Region');
  assert.deepEqual(region.control, { kind: 'multi_select', default: ['West', 'East'] });
  assert.ok(s.pages[0].visuals.some((v) => v.kind === 'filter_control' && v.filters?.includes(region.id)));
});

test('looker-direct: a two-column sql_on is one relationship with column lists', async () => {
  const { summary: s } = await lookerDirectToSummary(FX('skilltest-course-performance'), { sources: SF });
  assert.deepEqual(s.relationships.map((r) => [r.from, r.to]), [[['Enrollment Metrics.Period Date', 'Enrollment Metrics.Content Domain'], ['Period Bridge.Period Date', 'Period Bridge.Content Domain']]]);
  // unquoted-parameter Liquid -> a CASE over the parameter's values
  assert.match(field(s, 'Enrollment Metrics', 'Selected Group').formula, /^CASE WHEN \(\$\{param:Group By\} = 'country_group'\)/);
});

test('looker-direct: explores over the same view share one table (no copy per explore)', async () => {
  const { summary: s } = await lookerDirectToSummary(FX('skilltest-looks'), { sources: SF });
  assert.equal(s.tables.filter((t) => /order_fact/i.test(t.source_ref)).length, 1);
  assert.equal(new Set(s.metrics.map((m) => m.name)).size, s.metrics.length);
  // an unquoted parameter pasting a column name -> one branch per allowed value
  assert.match(metric(s, 'Selected Revenue').formula, /^SUM\(CASE WHEN \(\$\{param:Revenue Metric\} = 'NET_REVENUE'\) THEN \$\{Order Fact\.Net Revenue\}/);
});

test('looker-direct: with no warehouse for the connection there is no data source, and the tables say so', async () => {
  const { summary: s } = await lookerDirectToSummary(FIXTURES[0][1], {});
  assert.deepEqual(s.data_sources, []);
  assert.ok(s.gaps.some((g) => /snowflake_demo/.test(g.english)));
  assert.deepEqual(validateSummary(s).errors, []);
});

test('looker-direct: Looker filter expressions -> neutral conditions', () => {
  const x = N.ref('T.C');
  const r = (e, k = 'string') => { const c = filterCondition(x, e, k); return c === undefined ? undefined : c && render(c); };
  assert.equal(r('a,b'), "(${T.C} IN ('a', 'b'))");
  assert.equal(r('-a'), "((NOT (${T.C} = 'a')) OR (${T.C} IS NULL))"); // Looker keeps empty values on "is not"
  assert.equal(r('NULL'), '(${T.C} IS NULL)');
  assert.equal(r('%foo%'), "(${T.C} LIKE '%foo%')");
  assert.equal(r('>=10', 'number'), '(${T.C} >= 10)');
  assert.equal(r('[1,5]', 'number'), '((${T.C} >= 1) AND (${T.C} <= 5))');
  assert.equal(r('yes', 'yesno'), "(${T.C} = 'Yes')");
  assert.equal(r('2024-01-01 to 2024-02-01', 'date'), "((${T.C} >= CAST('2024-01-01' AS DATE)) AND (${T.C} < CAST('2024-02-01' AS DATE)))");
  assert.equal(r('90 days', 'date'), undefined); // relative dates: no exact form, reported
});

test('looker-direct: compile.mjs uses it, and the run passes BI Migrator\'s gates', { skip: PY ? false : 'no python' }, () => {
  const run = fs.mkdtempSync(path.join(os.tmpdir(), 'bim-lkd-'));
  const src = path.join(run, 'sources.json'); fs.writeFileSync(src, JSON.stringify(SF));
  const cli = (args) => spawnSync(process.execPath, [path.join(HERE, '..', 'compile.mjs'), '--from', 'looker', '--to', 'powerbi', '--run', run, ...args], { encoding: 'utf8' });
  const a = cli(['--stage', 'summary', '--app', FIXTURES[0][1], '--sources', src, '--write-extract']);
  assert.equal(a.status, 0, a.stderr);
  const rep = JSON.parse(fs.readFileSync(path.join(run, 'compile-report.json'), 'utf8'));
  assert.equal(rep.reader?.used, 'direct');
  const b = cli(['--stage', 'write', '--skip-review-gate']);
  assert.equal(b.status, 0, b.stderr);
  const py = spawnSync(PY, ['-c', `import sys, json; sys.path.insert(0, ${JSON.stringify(SERVER)}); from pathlib import Path; from bim_mcp.verify import core as v; w = Path(${JSON.stringify(run)}); print(json.dumps([v.assert_extract(w).ok, v.assert_summary(w).ok, v.assert_plan(w, 'powerbi').ok, v.assert_report(w, 'powerbi').ok]))`], { encoding: 'utf8' });
  if (py.status !== 0 && /ModuleNotFoundError/.test(py.stderr)) return; // BI Migrator's server packages aren't installed here
  assert.equal(py.status, 0, py.stderr);
  assert.deepEqual(JSON.parse(py.stdout.trim()), [true, true, true, true]);
  // the extract the run wrote is the one summary/extract.mjs makes from the summary
  assert.ok(summaryToExtract(JSON.parse(fs.readFileSync(path.join(run, '02-summary', 'bi-summary.json'), 'utf8'))).extract.tables.length);
  fs.rmSync(run, { recursive: true, force: true });
});
