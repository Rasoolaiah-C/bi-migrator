// node --test "engine/tests/*.test.mjs"
// The direct Mode reader (read/mode/direct): report JSON -> neutral summary, no Power BI model.
// Fixtures: test-data/mode/converter (copies of ATA's mode-to-powerbi fixtures) and test-data/mode/direct.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { modeDirectToSummary } from '../read/mode/direct/index.mjs';
import { bindTemplate, typeOfValue } from '../read/mode/direct/template.mjs';
import { selectExprTypes, opCondition, aggWord } from '../read/mode/direct/common.mjs';
import { modeToSummary } from '../read/mode/via-powerbi/index.mjs';
import { validateSummary } from '../summary/validate.mjs';
import { N, render } from '../summary/neutral.mjs';
import { metric } from './helpers.mjs';
import { testData } from './test-data.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FX = (...p) => testData('mode', 'converter', ...p);
const DX = (...p) => testData('mode', 'direct', ...p);
const json = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const SF = { '*': { class: 'snowflake', server: 'acct.snowflakecomputing.com', warehouse: 'WH', dbname: 'DB' } };
const FIXTURES = [
  ['e2e-sales', FX('e2e-sales'), json(FX('e2e-sales', 'sources.json'))],
  ['report-fixture', FX('report-fixture.json'), SF],
  ['report-r1 (API shape, no sources)', FX('report-r1.json'), {}],
  ['pipeline-liquid', DX('pipeline-liquid'), json(DX('pipeline-liquid', 'sources.json'))],
  ['api-select-star', DX('api-select-star'), json(DX('api-select-star', 'sources.json'))],
];
const BACKENDS = [['powerbi', 'summaryToPowerBi'], ['tableau', 'summaryToTableau'], ['quicksight', 'summaryToQuickSight'], ['streamlit', 'summaryToStreamlit'], ['omni', 'summaryToOmni']];
const count = (s, c) => [...s.metrics, ...s.calculated_fields].filter((x) => x.confidence === c).length;
const visuals = (s) => s.pages.flatMap((p) => p.visuals);
const byTitle = (s, t) => visuals(s).find((v) => v.title === t);

for (const [name, input, sources] of FIXTURES) {
  test(`mode-direct ${name}: valid summary, no DAX in it, every backend builds it, no more unresolved than the ATA route`, async () => {
    const { summary, residue } = await modeDirectToSummary(input, { sources });
    const check = validateSummary(summary);
    assert.deepEqual(check.errors, [], check.errors.slice(0, 5).join(' | '));
    assert.equal(summary.source.tool, 'mode');
    assert.equal(summary.source.object_type, 'report');
    assert.ok(![...summary.metrics, ...summary.calculated_fields].some((x) => x.source_language === 'dax'));
    assert.doesNotMatch(JSON.stringify(summary), /CALCULATE\(|SUMX\(|DIVIDE\(|BLANK\(\)|COUNTROWS\(/);
    for (const x of [...summary.metrics, ...summary.calculated_fields].filter((i) => i.confidence === 'unresolved')) {
      assert.ok(residue.some((r) => r.id === x.id), `${x.name} is in the residue`);
      assert.ok(summary.gaps.some((g) => g.item === x.id), `${x.name} has a gap`);
    }
    for (const r of residue) assert.ok(summary.gaps.some((g) => g.item === r.id), `residue ${r.name} has a gap`);
    for (const x of [...summary.metrics, ...summary.calculated_fields].filter((i) => i.confidence === 'interpreted')) assert.ok(x.notes, `${x.name} says why it is interpreted`);
    for (const [tool, fn] of BACKENDS) {
      const { res, items } = (await import(`../write/${tool}/build.mjs`))[fn](summary, { name: summary.source.object_name });
      assert.ok(Object.keys(res.files).length, `${tool} wrote files`);
      for (const m of summary.metrics) assert.ok(items.some((i) => i.id === m.id), `${tool} lists metric ${m.name}`);
    }
    const ata = (await modeToSummary(input, { sources })).summary;
    assert.ok(count(summary, 'unresolved') <= count(ata, 'unresolved'), `unresolved ${count(summary, 'unresolved')} vs ATA ${count(ata, 'unresolved')}`);
  });
}

test('mode-direct e2e-sales: queries keep their SQL, Liquid {{ min_amount }} is a parameter, chart aggregations are metrics', async () => {
  const { summary: s } = await modeDirectToSummary(FX('e2e-sales'), { sources: json(FX('e2e-sales', 'sources.json')) });
  assert.equal(s.source.object_name, 'E2E Sales');
  assert.deepEqual(s.tables.map((t) => t.name).sort(), ['Monthly', 'Orders']);
  const orders = s.tables.find((t) => t.name === 'Orders');
  assert.equal(orders.physical.sql, 'select o.region, o.channel, o.amount, o.id as order_id from orders o where o.amount >= ${param:min_amount}');
  assert.equal(orders.physical.load[0].relation.sql, orders.physical.sql);
  assert.match(s.tables.find((t) => t.name === 'Monthly').physical.sql, /^-- monthly revenue\nselect substr\(created_at, 1, 7\)/);
  assert.deepEqual(s.parameters.map((p) => [p.name, p.type, p.default, p.used_by]), [['min_amount', 'number', 10, ['Orders']]]);
  assert.equal(metric(s, 'Sum of amount').formula, 'SUM(${Orders.amount})');
  assert.equal(metric(s, 'Sum of amount').source_expression, 'SUM(amount)');
  assert.equal(metric(s, 'Sum of amount').source_language, 'sql');
  assert.equal(metric(s, 'Count of order_id').formula, 'COUNT(${Orders.order_id})');
  assert.equal(metric(s, 'Average of amount').formula, 'AVG(${Orders.amount})');
  assert.deepEqual(byTitle(s, 'Orders Pivot').fields, { rows: ['Orders.region'], columns: ['Orders.channel'], values: ['metric:Count of order_id', 'metric:Max of amount'] });
  assert.equal(byTitle(s, 'Average Order').kind, 'kpi');
  assert.equal(s.data_sources[0].type, 'postgres');
  assert.equal(s.parity_checks.length, 4);
});

test('mode-direct pipeline-liquid: {% form %} parameters, exact vs fixed Liquid, SELECT * via CSV / chart columns, chart kinds, gaps', async () => {
  const { summary: s } = await modeDirectToSummary(DX('pipeline-liquid'), { sources: json(DX('pipeline-liquid', 'sources.json')) });
  const deals = s.tables.find((t) => t.name === 'Deals');
  // a quoted text / date parameter and a bare number parameter are exact; a multiselect is fixed at its default
  assert.match(deals.physical.sql, /d\.region = \$\{param:region\}\n {2}and d\.close_date >= \$\{param:start_date\}\n {2}and d\.amount >= \$\{param:min_deal\}\n {2}and d\.segment in \('SMB','ENT'\)$/);
  assert.doesNotMatch(deals.physical.sql, /\{%|;$/);
  const P = Object.fromEntries(s.parameters.map((p) => [p.name, p]));
  assert.deepEqual(P.region.allowed, { kind: 'list', values: ['West', 'East', 'North'] });
  assert.equal(P.start_date.type, 'date');
  assert.ok(s.gaps.some((g) => g.item === 'table:Deals' && /segments/.test(g.english)));
  // a text parameter Mode pastes as SQL code: fixed, reported
  assert.equal(s.tables.find((t) => t.name === 'By Owner').physical.sql, 'select owner, amount as value from deals');
  assert.ok(s.gaps.some((g) => g.item === 'table:By Owner' && /metric_col/.test(g.english)));
  // control flow keeps the SQL and is a blocker
  assert.ok(s.gaps.some((g) => g.item === 'table:Templated' && g.severity === 'blocker'));
  assert.equal(s.tables.find((t) => t.name === 'Templated').columns.find((c) => c.name === 'N').type, 'integer');
  // SELECT *: the result CSV names and types the columns; without one, the charts' columns
  assert.deepEqual(s.tables.find((t) => t.name === 'Owners').columns.map((c) => [c.name, c.type]), [['owner_id', 'integer'], ['owner_name', 'text'], ['team', 'text'], ['quota', 'number'], ['start_date', 'date']]);
  assert.deepEqual(s.tables.find((t) => t.name === 'Funnel').columns.map((c) => c.name), ['stage', 'deals']);
  assert.ok(!s.tables.some((t) => t.name === 'Unused'));
  assert.ok(s.gaps.some((g) => g.item === 'table:Unused'));
  // chart kinds and aggregations
  assert.equal(byTitle(s, 'Amount by Region').kind, 'bar');
  assert.equal(byTitle(s, 'Amount by Close Date').kind, 'stacked_column');
  assert.equal(metric(s, 'Distinct count of DEAL_ID').formula, 'COUNT_DISTINCT(${Deals.DEAL_ID})');
  assert.equal(metric(s, 'Median of AMOUNT').formula, 'MEDIAN(${Deals.AMOUNT})');
  assert.equal(metric(s, 'Count of rows (Deals)').formula, 'COUNT(1)');
  assert.equal(metric(s, 'Sum of deals').confidence, 'interpreted');
  assert.deepEqual(byTitle(s, 'Owner Amount vs Deals').fields, { detail: ['Deals.OWNER'], x: ['metric:Average of AMOUNT'], y: ['metric:Count of DEAL_ID'] });
  assert.equal(byTitle(s, 'Amount Trend').kind, 'combo');
  assert.equal(byTitle(s, 'Deal Size Distribution').kind, 'histogram');
  assert.equal(byTitle(s, 'Stage Flow').kind, 'table');
  assert.ok(!byTitle(s, 'Python Forecast'));
  assert.ok(s.gaps.some((g) => /notebook/.test(g.item)));
  // a report filter on a column -> a page filter control
  const f = s.filters.find((x) => x.scope === 'page');
  assert.deepEqual([f.field, f.control.kind, f.control.default], ['Deals.STAGE', 'multi_select', ['Won', 'Open']]);
});

test('mode-direct API shape: charts under _embedded, a result CSV named by token, adapter -> class', async () => {
  const { summary: s } = await modeDirectToSummary(DX('api-select-star'), { sources: json(DX('api-select-star', 'sources.json')) });
  assert.equal(s.source.object_name, 'Revenue Ops (API)');
  assert.equal(s.data_sources[0].type, 'postgres');
  assert.deepEqual(s.tables.find((t) => t.name === 'Orders').columns.map((c) => c.type), ['text', 'date', 'text', 'number', 'boolean']);
  assert.equal(s.tables.find((t) => t.name === 'Orders').physical.sql, 'SELECT * FROM analytics.orders');
  assert.deepEqual(byTitle(s, 'Revenue by Month').fields, { x: ['Orders.ORDER_MONTH'], y: ['metric:Sum of REVENUE'], color: ['Orders.CHANNEL'] });
});

test('mode-direct: no sources -> a connection gap and no data source; report-r1\'s uncharted query is a table', async () => {
  const { summary: s } = await modeDirectToSummary(FX('report-r1.json'));
  assert.deepEqual(s.data_sources, []);
  assert.ok(s.gaps.some((g) => /Mode data source 49894/.test(g.english)));
  assert.equal(visuals(s).length, 1);
  assert.equal(visuals(s)[0].kind, 'table');
  // no dialect known: the SELECT list names are taken as written
  assert.deepEqual(s.tables[0].columns.map((c) => c.name), ['order_date', 'revenue', 'region']);
});

test('mode-direct: an aggregation with no neutral form is an unresolved metric with a gap and a residue entry', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bim-mode-direct-'));
  try {
    fs.writeFileSync(path.join(dir, 'r.json'), JSON.stringify({ report: { token: 'r', name: 'R' }, queries: [{ token: 'q', name: 'Q', data_source_id: 'x', raw_query: 'select a, b from t' }], charts: [{ token: 'c', query_token: 'q', view: { selectedChart: 'Bar', x: ['a'], y: [{ column: 'b', aggregate: 'percentile 90' }] } }] }));
    const { summary: s, residue } = await modeDirectToSummary(dir, { sources: SF });
    const m = s.metrics.find((x) => x.confidence === 'unresolved');
    assert.ok(m);
    assert.equal(m.formula, null);
    assert.ok(residue.some((r) => r.id === m.id));
    assert.ok(s.gaps.some((g) => g.item === m.id));
    assert.deepEqual(validateSummary(s).errors, []);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('mode-direct: a folder with no report JSON is an error', async () => {
  await assert.rejects(() => modeDirectToSummary(FX('e2e-sales', 'sources.json')), /no Mode report JSON/);
});

test('template binding: Mode Liquid and Hex Jinja', () => {
  const P = { n: { name: 'n', type: 'number', def: 5 }, t: { name: 't', type: 'text', def: 'West' }, l: { name: 'l', type: 'text', def: ['a', 'b'], multi: true } };
  const m = (sql) => bindTemplate(sql, { style: 'mode', param: (x) => P[x] || null });
  const h = (sql) => bindTemplate(sql, { style: 'hex', param: (x) => P[x] || null });
  assert.equal(m('x >= {{ n }}').sql, 'x >= ${param:n}');
  assert.equal(m("r = '{{ t }}'").sql, 'r = ${param:t}');
  assert.deepEqual(m('r = {{ t }}').fixed.map((f) => f.name), ['t']);
  assert.equal(m('r = {{ t }}').sql, 'r = West');
  assert.equal(m('r in ({{ l }})').sql, "r in ('a','b')");
  assert.ok(m('{% if t %}x{% endif %}').raw);
  assert.match(m('x = {{ nope }}').problems[0], /isn't a parameter/);
  assert.equal(h('r = {{ t }} and x > {{ n }}').sql, 'r = ${param:t} and x > ${param:n}');
  assert.equal(h('r in {{ l }}').sql, "r in ('a', 'b')");
  assert.equal(h('from {{ t | sqlsafe }}.x').sql, 'from West.x');
  assert.equal(typeOfValue('10'), 'number');
  assert.equal(typeOfValue('2025-01-01', 'date'), 'date');
  assert.equal(typeOfValue('10', 'select'), 'text');
});

test('SELECT expression types, filter operators, aggregation words', () => {
  assert.deepEqual(selectExprTypes("select a, count(*) as n, sum(x) total, date_trunc('month', d) as m, 'x,y' as s from t"), { n: 'integer', total: 'number', m: 'date' });
  const x = N.ref('T.C');
  const c = (op, v, t) => { const r = opCondition(x, op, v, t); return r === undefined ? undefined : r && render(r); };
  assert.equal(c('IN', ['a', 'b'], 'text'), "(${T.C} IN ('a', 'b'))");
  assert.equal(c('NOT_IN', ['a'], 'text'), "(${T.C} <> 'a')");
  assert.equal(c('GREATER_THAN', [0], 'number'), '(${T.C} > 0)');
  assert.equal(c('AFTER', ['2025-01-01'], 'date'), "(${T.C} > CAST('2025-01-01' AS DATE))");
  assert.equal(c('BETWEEN', [1, 5], 'number'), '((${T.C} >= 1) AND (${T.C} <= 5))');
  assert.equal(c('IS_NOT_NULL', [], 'text'), '(${T.C} IS NOT NULL)');
  assert.equal(c('RELATIVE_LAST', [30, 'days'], 'date'), undefined);
  assert.equal(c('GT', ['abc'], 'number'), undefined);
  assert.deepEqual(['Sum', 'count_distinct', 'CountDistinct', 'Avg', 'none', 'StdDev', 'p90'].map(aggWord), ['sum', 'countd', 'countd', 'avg', 'none', 'stddev', '?p90']);
});
