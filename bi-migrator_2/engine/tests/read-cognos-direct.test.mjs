// node --test "engine/tests/*.test.mjs"
// The direct Cognos reader (read/cognos/direct): data modules, Framework Manager model.xml, report
// specifications and print layouts -> Cognos syntax tree -> neutral summary, with no other tool's model in between.
// Fixtures: test-data/cognos/direct (copies of read/read-cognos/samples, two folders pairing a report with its
// data module, and features/ — a hand-written report over the sample data module). There is no ATA route for
// Cognos to compare against, so each sample is checked for validity, buildability and concrete content.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';
import { cognosDirectToSummary } from '../read/cognos/direct/index.mjs';
import { parseCognos } from '../read/cognos/direct/expr.mjs';
import { validateSummary } from '../summary/validate.mjs';
import { metric, field, roundTrip } from './helpers.mjs';
import { testData } from './test-data.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FX = (...p) => testData('cognos', 'direct', ...p);
const SAMPLES = ['acme-warehouse.fm.xml', 'sample-data-module.module.json', 'great-outdoors.module.json', 'telco-churn.module.json', 'banking-risk-crosstab.report.xml',
  'print-list.report.xml', 'go-sales-performance.report.xml', 'sales-overview-charts.report.xml', 'print-layout-blueprint.json', 'go-sales', 'great-outdoors', 'features'];
const BACKENDS = [['powerbi', 'summaryToPowerBi'], ['tableau', 'summaryToTableau'], ['quicksight', 'summaryToQuickSight'], ['streamlit', 'summaryToStreamlit'], ['omni', 'summaryToOmni']];
const ids = (s) => [...s.tables, ...s.calculated_fields, ...s.metrics, ...(s.parameters || []), ...(s.filters || []), ...s.pages.flatMap((p) => p.visuals)].map((x) => x.id);
const visuals = (s) => s.pages.flatMap((p) => p.visuals);
const table = (s, n) => s.tables.find((t) => t.name === n);
const gapLike = (s, re) => s.gaps.filter((g) => re.test(g.english));
const read = new Map();
const direct = (f) => { if (!read.has(f)) read.set(f, cognosDirectToSummary(FX(f))); return read.get(f); };

for (const f of SAMPLES) {
  test(`cognos-direct ${f}: valid summary, no DAX in it, every unresolved item in the residue with a gap`, async () => {
    const { summary: s, residue } = await direct(f);
    const check = validateSummary(s);
    assert.deepEqual(check.errors, [], check.errors.slice(0, 5).join(' | '));
    assert.equal(s.source.tool, 'cognos');
    assert.doesNotMatch(JSON.stringify(s), /CALCULATE\(|SUMX\(|DIVIDE\(|BLANK\(\)|COUNTROWS\(|SELECTEDVALUE|ALLEXCEPT|power_query|dax_table/);
    assert.ok([...s.metrics, ...s.calculated_fields].every((x) => x.source_language === 'cognos'));
    for (const x of [...s.metrics, ...s.calculated_fields].filter((i) => i.confidence === 'unresolved')) {
      assert.ok(residue.some((r) => r.id === x.id), `${x.name} is in the residue`);
      assert.ok(s.gaps.some((g) => g.item === x.id), `${x.name} has a gap`);
    }
    for (const r of residue) assert.ok(s.gaps.some((g) => g.item === r.id), `residue ${r.name} has a gap`);
    for (const x of [...s.metrics, ...s.calculated_fields].filter((i) => i.confidence === 'interpreted')) assert.ok(x.notes, `${x.name} says why it is interpreted`);
    for (const p of s.pages) for (const v of p.visuals) assert.ok(v.position && v.position.col + v.position.width <= 12, `${v.id} is on the grid`);
    roundTrip(s);
  });
  test(`cognos-direct ${f}: every backend builds it with every summary item accounted for`, async () => {
    const { summary: s } = await direct(f);
    for (const [tool, fn] of BACKENDS) {
      const { res, items } = (await import(`../write/${tool}/build.mjs`))[fn](structuredClone(s), { name: s.source.object_name });
      assert.ok(Object.keys(res.files).length, `${tool} wrote files`);
      const have = new Set(items.map((i) => i.id));
      const missing = ids(s).filter((i) => !have.has(i));
      assert.deepEqual(missing, [], `${tool}: summary items missing from the build: ${missing.slice(0, 5).join(', ')}`);
    }
  });
}

test('Framework Manager: subject areas -> tables, role-playing aliases, hidden join keys, scoped total, model filter, gaps', async () => {
  const { summary: s, residue } = await direct('acme-warehouse.fm.xml');
  assert.equal(s.source.object_type, 'framework_manager_model');
  assert.deepEqual(s.tables.map((t) => t.name), ['Sales Fact', 'Order Date', 'Ship Date', 'Customer', 'Product', 'Entitlement']);
  // one physical DATE_DIM played twice: two tables over the same warehouse table
  for (const t of ['Order Date', 'Ship Date']) assert.deepEqual([table(s, t).physical.database, table(s, t).physical.schema, table(s, t).physical.table], ['ACME_ANALYTICS', 'DW', 'DATE_DIM']);
  assert.deepEqual(table(s, 'Order Date').columns.map((c) => [c.name, c.physical_name]), [['Date Key', 'DATE_KEY'], ['Order Date', 'CALENDAR_DATE'], ['Order Year', 'CALENDAR_YEAR'], ['Order Month', 'CALENDAR_MONTH_NAME']]);
  assert.ok(table(s, 'Sales Fact').columns.find((c) => c.name === 'ORDER_DATE_KEY').hidden, 'a join key the logical layer hides is kept, hidden');
  const rel = (from) => s.relationships.find((r) => JSON.stringify(r.from) === JSON.stringify(from));
  assert.deepEqual([rel('Sales Fact.ORDER_DATE_KEY').to, rel('Sales Fact.SHIP_DATE_KEY').to], ['Order Date.Date Key', 'Ship Date.Date Key']);
  assert.deepEqual(rel(['Entitlement.Customer Key', 'Entitlement.Region Code']).to, ['Customer.Customer Key', 'Customer.Region Code']);
  assert.equal(s.relationships.length, 5);
  assert.ok(s.relationships.every((r) => r.cardinality === 'many_to_one' && r.active));
  assert.equal(field(s, 'Sales Fact', 'Gross Amount').formula, '${Sales Fact.Net Amount} + ${Sales Fact.Discount Amount}');
  assert.equal(field(s, 'Sales Fact', 'Order Size Band').formula, "CASE WHEN (${Sales Fact.Net Amount} < 100) THEN 'Small' WHEN (${Sales Fact.Net Amount} < 1000) THEN 'Medium' ELSE 'Large' END");
  const reg = metric(s, 'Region Net Amount');
  assert.deepEqual([reg.formula, reg.grain, reg.confidence], ['SUM(${Sales Fact.Net Amount})', { type: 'fixed', dimensions: ['Customer.Region Code'], keep_selections: true }, 'exact']);
  assert.equal(metric(s, 'Net Amount').formula, 'SUM(${Sales Fact.Net Amount})');
  // running-total has no order outside a report: unresolved, never guessed
  assert.equal(metric(s, 'Running Net Amount').confidence, 'unresolved');
  assert.deepEqual(residue.map((r) => r.name), ['Running Net Amount']);
  assert.deepEqual(s.filters.map((f) => [f.scope, f.condition]), [['global', '${Sales Fact.Order Quantity} > 0']]);
  assert.match(table(s, 'Entitlement').physical.sql, /ACME_ANALYTICS\.DW\.V_CUSTOMER_ENTITLEMENT.*#sq\(\$account\.personalInfo\.email\)#/);
  assert.equal(s.security[0].rule, null);
  assert.equal(gapLike(s, /runtime macro/)[0].severity, 'blocker');
  assert.equal(gapLike(s, /DMR dimension "Order Time \(DMR\)"/).length, 1);
  assert.equal(gapLike(s, /parameter map "_env"/).length, 1);
});

test('data module (sample): uploaded files, calculated items, auto-aggregated calculation, named filters, drill paths', async () => {
  const { summary: s } = await direct('sample-data-module.module.json');
  assert.equal(s.source.object_type, 'data_module');
  assert.deepEqual(s.tables.map((t) => t.name), ['Sales', 'Sales Staff', 'Sales by Year and Month', 'Sales CY and PY']);
  assert.deepEqual(s.data_sources.map((d) => [d.type, d.path]), [['excel', 'SampleFile_GOSales.xls'], ['excel', 'Sales_Staff.xlsx'], ['excel', 'GO sales by year and month.xlsx'], ['excel', 'GO sales CY and PY.xlsx']]);
  assert.deepEqual(table(s, 'Sales').physical.load[0], { kind: 'file', data_source: 'ds-1', relation: { kind: 'table', table: 'SampleFile_GOSales_xls' } });
  assert.equal(table(s, 'Sales').columns.find((c) => c.name === 'Year').physical_name, 'Year_');
  // a "calculated" item summarises its operands first
  assert.equal(metric(s, 'Variance %').formula, '(SUM(${Sales.Revenue}) - SUM(${Sales.Planned revenue})) / SUM(${Sales.Planned revenue})');
  assert.equal(metric(s, 'Unit price').formula, 'AVG(${Sales.Unit price})');
  assert.equal(field(s, 'Sales by Year and Month', 'Quarter Label').formula, "CASE ${Sales by Year and Month.Quarter} WHEN 1 THEN 'Q1' WHEN 2 THEN 'Q2' WHEN 3 THEN 'Q3' WHEN 4 THEN 'Q4' END");
  assert.equal(s.metrics.length, 27);
  assert.equal(s.calculated_fields.length, 3);
  assert.equal(gapLike(s, /Named filter/).length, 4);
  assert.equal(s.interactions.filter((i) => i.kind === 'drill_down').length, 4);
});

test('data module (Great Outdoors): reference instances are their own tables, views, cross-table calculation, gaps', async () => {
  const { summary: s } = await direct('great-outdoors.module.json');
  assert.equal(s.tables.length, 21);
  assert.equal(s.relationships.length, 14);
  for (const t of ['Time Sales', 'Time Returns', 'Time Sales Targets']) assert.equal(table(s, t).physical.table, 'Time_');
  assert.deepEqual(table(s, 'Time (ship)').columns.slice(0, 2).map((c) => [c.name, c.physical_name]), [['Year (Ship)', 'Year_'], ['Quarter (numeric) (Ship)', 'Quarter_numeric']]);
  const rel = (from) => s.relationships.find((r) => r.from === from);
  assert.deepEqual([rel('Sales.Day key (ship date)').to, rel('Sales.Day key (close date)').to, rel('Sales.Day key (order date)').to], ['Time (ship).Day key (Ship)', 'Time (close).Day key (Close)', 'Time Sales.Day key']);
  assert.equal(metric(s, 'Gross margin').formula, 'SUM(${Sales.Gross profit}) / SUM(${Sales.Revenue})');
  assert.equal(metric(s, 'Sales and Sales target variance').formula, '(SUM(${Sales.Revenue}) - SUM(${Sales targets.Sales Target})) / SUM(${Sales targets.Sales Target})');
  assert.equal(field(s, 'Sales targets', 'Month Date').formula, "CAST(((SUBSTR(CAST(${Sales targets.Month Key} AS TEXT), 1, 4) || ('-' || SUBSTR(CAST(${Sales targets.Month Key} AS TEXT), 5, 2))) || '-01') AS DATE)");
  assert.equal(gapLike(s, /GregorianCalendar_csv comes from another module/).length, 1);
  assert.equal(gapLike(s, /Return reason is a grouped view/).length, 1);
  assert.equal(gapLike(s, /custom sort order/).length, 1);
});

test('data module (telco): one-to-one joins in a loop stay inactive past the first path; aggregate(), constants', async () => {
  const { summary: s } = await direct('telco-churn.module.json');
  assert.equal(s.tables.length, 5);
  assert.equal(s.relationships.length, 7);
  assert.equal(s.relationships.filter((r) => !r.active).length, 3);
  assert.equal(s.relationships.filter((r) => r.cardinality === 'one_to_one').length, 6);
  assert.equal(metric(s, '% Churn').formula, 'ROUND(((SUM(${Status.Churn Value}) / COUNT(${Status.Count})) * 100), 1)');
  assert.equal(metric(s, 'PQ Churn').formula, '20.1');
  assert.equal(field(s, 'Status', 'Satisfaction Score Label').formula, "CASE ${Status.Satisfaction Score} WHEN 1 THEN '1' WHEN 2 THEN '2' WHEN 3 THEN '3' WHEN 4 THEN '4' ELSE '5' END");
});

test('report alone (banking crosstab): tables inferred from item paths, line + crosstab per page, value-list filter', async () => {
  const { summary: s } = await direct('banking-risk-crosstab.report.xml');
  assert.equal(s.source.object_type, 'report');
  assert.equal(s.source.object_name, 'My first report');
  assert.deepEqual(table(s, 'Loss Events').columns.map((c) => [c.name, c.physical_name, c.type]), [['Year', 'Year_', 'text'], ['Region', undefined, 'text'], ['Net Loss', 'Net_Loss', 'number'], ['Risk Category', 'Risk_Category', 'text']]);
  assert.equal(gapLike(s, /Loss Events is inferred/).length, 1);
  assert.equal(metric(s, 'Net Loss').formula, 'AVG(${Loss Events.Net Loss})');
  assert.deepEqual(s.pages.map((p) => [p.name, p.visuals.map((v) => v.kind)]), [['My first report', ['line', 'pivot']], ['Coachmarks', ['line', 'pivot']]]);
  const [line, pivot] = s.pages[0].visuals;
  assert.deepEqual(line.fields, { x: ['Loss Events.Year'], y: ['metric:Net Loss'], color: ['Loss Events.Region'] });
  assert.deepEqual(pivot.fields, { rows: ['Loss Events.Risk Category'], columns: ['Loss Events.Year'], values: ['metric:Net Loss'] });
  assert.equal(s.filters.find((f) => f.applies_to[0] === line.id).condition, "${Loss Events.Year} IN ('2020', '2021', '2022', '2023')");
  assert.equal(gapLike(s, /page About shows no data/).length, 1);
});

test('report alone (print list): a list, its print layout as a gap', async () => {
  const { summary: s } = await direct('print-list.report.xml');
  assert.deepEqual(visuals(s).map((v) => [v.kind, v.title, v.fields]), [['table', 'Orders by region', { values: ['Orders.Region', 'metric:Order Amount'] }]]);
  assert.equal(metric(s, 'Order Amount').formula, 'SUM(${Orders.Order Amount})');
  assert.equal(gapLike(s, /page headers \/ footers and rows per page/).length, 1);
});

test('report + data module (GO sales performance): prompt macros are residue, prompt-driven filters, KPIs, charts, lists', async () => {
  const { summary: s, residue } = await direct('go-sales');
  assert.equal(visuals(s).length, 11);
  assert.equal(visuals(s).filter((v) => v.kind === 'kpi').length, 6);
  assert.deepEqual(residue.map((r) => r.name).sort(), ['CYQGrossProfit', 'CYQRev', 'PYQGrossProfit', 'PYQRev', 'Swap Measure']);
  assert.ok(residue.every((r) => /runtime macro/.test(r.reason)));
  assert.equal(metric(s, 'YtY Revenue').formula, '(${metric:CYQRev} - ${metric:PYQRev}) / ABS(${metric:PYQRev})');
  const pq = s.parameters.find((p) => p.name === 'pQuarter');
  assert.deepEqual([pq.type, pq.default, pq.allowed], ['text', 'Q4', { kind: 'list', values: ['Q1', 'Q2', 'Q3', 'Q4'] }]);
  assert.ok(s.filters.some((f) => f.condition === '${Sales by Year and Month.Quarter Label} = ${param:pQuarter}'));
  assert.ok(s.filters.some((f) => f.condition === '${Sales by Year and Month.Year} IN (2023, 2022)'));
  assert.ok(pq.used_by.length >= 4);
  assert.equal(gapLike(s, /custom JavaScript control/).length, 1);
  assert.ok(s.interactions.some((i) => i.kind === 'drill_through' && i.to === 'GO sales map'));
});

test('report alone (GO sales performance): only the shown, model-free items are inferred', async () => {
  const { summary: s } = await direct('go-sales-performance.report.xml');
  assert.deepEqual(s.tables.map((t) => t.name), ['sheet1']);
  assert.equal(visuals(s).length, 11);
});

test('report + data module (Great Outdoors charts): rank filters -> top N, optional prompts, combo, map, treemap', async () => {
  const { summary: s, residue } = await direct('great-outdoors');
  assert.equal(residue.length, 0);
  assert.deepEqual(s.pages.map((p) => [p.name, p.visuals.length]), [['Retailer Page', 9], ['Product Page', 8]]);
  const byTitle = (t) => visuals(s).find((v) => v.title === t && v.kind === 'table');
  assert.deepEqual(byTitle('Revenue by Product').top_n, { n: 10, by: 'metric:Revenue', field: 'Products Sales.Product' });
  assert.deepEqual(byTitle('Revenue by Retailer country').top_n, { n: 9, by: 'metric:Revenue', field: 'Retailers Sales.Retailer country' }); // [Rank] < 10
  const combo = visuals(s).find((v) => v.kind === 'combo');
  assert.deepEqual([combo.fields, combo.format.measure_series], [{ x: ['Time Sales.Month'], y: ['metric:Revenue', 'metric:Sales Target'] }, ['bar', 'line']]);
  assert.deepEqual(visuals(s).find((v) => v.kind === 'map_filled').fields, { x: ['Retailers Sales.Retailer country'], y: ['metric:Revenue'] });
  assert.equal(visuals(s).find((v) => v.kind === 'stacked_column').fields.color[0], 'Order Methods Sales.Order method type');
  assert.equal(metric(s, 'Revenue vs Target').formula, 'SUM(${Sales.Revenue}) - SUM(${Sales targets.Sales Target})');
  // a report item that is a model calculation is that metric, not a copy
  assert.deepEqual(visuals(s).find((v) => v.title === 'Gross margin').fields.values, ['metric:Gross margin']);
  // optional filter: applies only when the prompt is answered
  assert.ok(s.filters.some((f) => f.condition === '(${param:Store} IS NULL) OR (${Retailers Sales.Retailer country} = ${param:Store})'));
  const year = s.parameters.find((p) => p.name === 'Year');
  assert.deepEqual([year.type, year.default], ['integer', 2024]);
});

test('report alone (Great Outdoors charts): items whose default summary lives in the missing model are residue', async () => {
  const { summary: s, residue } = await direct('sales-overview-charts.report.xml');
  assert.deepEqual(residue.map((r) => r.name).sort(), ['Gross margin', 'Quantity']);
  assert.ok(residue.every((r) => /default summary .* is not known/.test(r.reason)));
  assert.equal(visuals(s).length, 17);
});

test('print-layout blueprint: text blocks on pages, the pixel layout as a degraded gap', async () => {
  const { summary: s } = await direct('print-layout-blueprint.json');
  assert.equal(s.tables.length, 0);
  assert.equal(s.pages.length, 9);
  assert.ok(visuals(s).every((v) => v.kind === 'text' && v.text));
  assert.equal(gapLike(s, /pixel-perfect printed document/)[0].severity, 'degraded');
});

test('expressions: for report / for dimension grains, running total and moving average along the shown dimensions, if-then-else, _add_days, filters', async () => {
  const { summary: s } = await direct('features');
  const share = metric(s, 'Share of total');
  assert.equal(share.formula, '${metric:Revenue} / ${metric:Share of total (part 1)}');
  assert.deepEqual([metric(s, 'Share of total (part 1)').hidden, metric(s, 'Share of total (part 1)').grain], [true, { type: 'fixed', dimensions: [], keep_selections: true }]);
  assert.deepEqual(metric(s, 'Country revenue').grain, { type: 'fixed', dimensions: ['Sales.Retailer country'], keep_selections: true });
  const run = metric(s, 'Running revenue');
  assert.deepEqual([run.formula, run.window.type, run.window.order_by[0], run.confidence], ['${metric:Revenue}', 'running_total', 'Sales.Product line', 'interpreted']);
  assert.deepEqual(metric(s, 'Moving revenue').window.frame, { preceding: 2, following: 0 });
  assert.equal(field(s, 'Sales', 'Margin band').formula, "CASE WHEN (${Sales.Gross profit} > 1000) THEN 'High' ELSE 'Low' END");
  assert.equal(field(s, 'Sales Staff', 'Ship due').formula, "DATEADD('day', 7, ${Sales Staff.Date hired})");
  const list = visuals(s).find((v) => v.title === 'Shares by line');
  const own = s.filters.filter((f) => f.applies_to[0] === list.id).map((f) => f.condition);
  assert.deepEqual(own, ['(${Sales.Year} >= 2022) AND (${Sales.Year} <= 2024)', '(${param:pType} IS NULL) OR (${Sales.Retailer type} = ${param:pType})']); // the prohibited one is off
  const combo = visuals(s).find((v) => v.kind === 'combo');
  assert.deepEqual([combo.fields, combo.format.measure_series], [{ x: ['Sales.Product line'], y: ['metric:Revenue', 'metric:Share of total'] }, ['bar', 'line']]);
});

test('parser: Cognos syntax', () => {
  assert.deepEqual(parseCognos('total([A] for report)').scope, { kind: 'report', items: [] });
  assert.deepEqual(parseCognos('running-total([A] for [B], [C])').scope.items.map((x) => x.name), ['B', 'C']);
  assert.equal(parseCognos('count(distinct [A])').distinct, true);
  assert.equal(parseCognos("[A] starts with 'x'").fn, 'startswith');
  assert.equal(parseCognos('[A] not in (1, 2)').not, true);
  assert.deepEqual(parseCognos('[C].[M].[Q].[I]').parts, ['C', 'M', 'Q', 'I']);
  assert.equal(parseCognos('?p?').t, 'param');
  assert.equal(parseCognos("# prompt('p','token') #").t, 'macro');
  assert.equal(parseCognos('cast(x, varchar(8))').type.name, 'varchar');
});

test('a .zip export is read like a folder', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cognos-zip-'));
  const zip = path.join(dir, 'export.zip');
  fs.writeFileSync(zip, makeZip([['model/great-outdoors.module.json', fs.readFileSync(FX('great-outdoors.module.json'))], ['reports/sales-overview-charts.report.xml', fs.readFileSync(FX('sales-overview-charts.report.xml'))]]));
  const { summary: z } = await cognosDirectToSummary(zip);
  const { summary: d } = await direct('great-outdoors');
  assert.deepEqual(validateSummary(z).counts, validateSummary(d).counts);
  fs.rmSync(dir, { recursive: true, force: true });
});

function makeZip(entries) {
  const locals = []; const centrals = []; let off = 0;
  for (const [name, data] of entries) {
    const comp = deflateRawSync(data); const nb = Buffer.from(name);
    const h = Buffer.alloc(30); h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(8, 8); h.writeUInt32LE(comp.length, 18); h.writeUInt32LE(data.length, 22); h.writeUInt16LE(nb.length, 26);
    const c = Buffer.alloc(46); c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(8, 10); c.writeUInt32LE(comp.length, 20); c.writeUInt32LE(data.length, 24); c.writeUInt16LE(nb.length, 28); c.writeUInt32LE(off, 42);
    locals.push(h, nb, comp); centrals.push(c, nb); off += 30 + nb.length + comp.length;
  }
  const cd = Buffer.concat(centrals);
  const e = Buffer.alloc(22); e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(entries.length, 8); e.writeUInt16LE(entries.length, 10); e.writeUInt32LE(cd.length, 12); e.writeUInt32LE(off, 16);
  return Buffer.concat([...locals, cd, e]);
}
