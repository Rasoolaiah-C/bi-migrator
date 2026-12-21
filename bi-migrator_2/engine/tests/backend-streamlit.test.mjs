// Streamlit backend (write/streamlit/build.mjs): every fixture's summary builds an app that accounts for every
// summary item, the generated Python compiles, and, on SQLite, the generated queries return the numbers the
// source computes (ATA powerbi-to-streamlit's sqlite-pbip fixture and data, plus a hand-written summary for the
// structured fields: fixed / include / exclude grain, filter tables, windows, period comparisons).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { summaryToStreamlit } from '../write/streamlit/build.mjs';
import { testData, converterTools } from './test-data.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const PY = [process.env.PYTHON, 'python', 'python3', 'py'].filter(Boolean).find((c) => spawnSync(c, ['--version'], { stdio: 'ignore' }).status === 0);
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));

// the ids bim-verify's assert_report requires (server/bim_mcp/verify/core.py summary_items)
const summaryIds = (s) => [
  ...['tables', 'calculated_fields', 'metrics', 'parameters', 'filters', 'interactions', 'security'].flatMap((k) => (s[k] || []).filter((i) => i?.id).map((i) => i.id)),
  ...(s.pages || []).flatMap((p) => (p.visuals || []).filter((v) => v.id).map((v) => v.id)),
];

async function summaryOf(tool, input) {
  const mod = await import(pathToFileURL(path.join(here, '..', 'read', tool, tool === 'powerbi' ? 'direct' : 'via-powerbi', 'index.mjs')).href);
  const fn = mod[`${tool}ToSummary`];
  const src = [path.join(input, 'sources.json'), path.join(path.dirname(input), 'sources.json')].find((f) => fs.existsSync(f) && fs.statSync(f).isFile());
  const { summary } = await fn(input, { sources: src ? JSON.parse(fs.readFileSync(src, 'utf8')) : undefined });
  return summary;
}

const fixtures = converterTools().flatMap((tool) => fs.readdirSync(testData(tool, 'converter')).filter((f) => f !== 'sources.json' && !f.endsWith('.csv')).map((f) => [tool, testData(tool, 'converter', f)]));

for (const [tool, input] of fixtures) {
  test(`streamlit backend: ${tool} / ${path.basename(input)} accounts for every summary item`, async () => {
    const s = await summaryOf(tool, input);
    const { res, items } = summaryToStreamlit(s, { name: s.source.object_name });
    const have = new Set(items.map((i) => i.id));
    assert.deepEqual(summaryIds(s).filter((id) => !have.has(id)), []);
    assert.ok(res.files['streamlit_app.py'] && res.files['queries.py'] && res.files['requirements.txt']);
    assert.equal(res.entry, 'streamlit_app.py');
    for (const i of items) assert.ok(['built', 'adapted', 'placeholder', 'skipped'].includes(i.status), i.status);
    // a metric the summary resolved never silently disappears: placeholder only with a reason
    for (const i of items.filter((x) => x.status === 'placeholder')) assert.ok(i.note, `${i.id} placeholder without a note`);
    assert.ok(!/\[object Object\]|undefined/.test(res.files['queries.py']), 'no rendering leftovers in queries.py');
    if (PY) {
      const dir = tmp('st-py-');
      for (const [rel, c] of Object.entries(res.files)) if (rel.endsWith('.py')) { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), c); }
      const r = spawnSync(PY, ['-m', 'compileall', '-q', dir], { encoding: 'utf8' });
      assert.equal(r.status, 0, r.stdout + r.stderr);
    }
  });
}

// ---------------------------------------------------------------------------- SQLite: the numbers

const CUSTOMERS = [[1, 'Ann', 'East'], [2, 'Bob', 'West'], [3, 'Cy', 'East'], [4, 'Di', 'West'], [5, 'Ed', 'North']];
const SALES = [
  [1, '2023-01-15', 1, 'Online', 120.0, 70.0], [1, '2023-01-15', 1, 'Online', 30.0, 10.0], [2, '2023-02-10', 2, 'Store', 80.5, 40.0],
  [3, '2023-02-20', 3, 'Online', 200.0, 150.0], [4, '2024-03-05', 1, 'Partner', 50.0, 20.0], [5, '2024-03-18', 4, 'Store', 300.25, 100.0],
  [6, '2024-07-01', 2, 'Online', 99.99, 60.0], [7, '2024-07-04', 3, 'Store', 15.0, 5.0],
];
const cust = new Map(CUSTOMERS.map((c) => [c[0], c]));
const ROWS = SALES.map(([id, date, ck, channel, amount, cost]) => ({ id, date, ck, channel, amount, cost, region: cust.get(ck)[2] }));
const sum = (rs, f) => (rs.length ? rs.reduce((t, r) => t + f(r), 0) : null);

// run every element query on SQLite: {where:*} slots empty (no sidebar selection), parameters at their default
function runQueries(spec, extra = {}) {
  const dir = tmp('st-sqlite-');
  const db = path.join(dir, 'shop.db');
  const queries = Object.fromEntries(Object.entries(spec.elements).filter(([, e]) => e.sql).map(([id, e]) => [id, e.sql.replace(/\{where(?::\w+)?\}/g, (m) => extra.where?.[m] || '')]));
  const params = Object.fromEntries(Object.entries(spec.params).map(([k, p]) => [k, p.default]));
  const script = path.join(dir, 'run.py');
  fs.writeFileSync(script, `import json, re, sqlite3, sys
c = sqlite3.connect(sys.argv[1]); d = json.load(open(sys.argv[2]))
c.execute('CREATE TABLE CUSTOMERS (CUSTOMER_KEY INTEGER, NAME TEXT, REGION TEXT)')
c.execute('CREATE TABLE SALES (ORDER_ID INTEGER, ORDER_DATE TEXT, CUSTOMER_KEY INTEGER, CHANNEL TEXT, AMOUNT REAL, COST REAL)')
c.executemany('INSERT INTO CUSTOMERS VALUES (?,?,?)', d['c']); c.executemany('INSERT INTO SALES VALUES (?,?,?,?,?,?)', d['s'])
out = {}
for k, sql in d['q'].items():
    sql = re.sub(r'\\{\\{p:(\\w+)\\}\\}', lambda m: ':' + m.group(1), sql)
    cur = c.execute(sql, {k2: v for k2, v in d['p'].items() if ':' + k2 in sql})
    cols = [x[0] for x in cur.description]
    out[k] = [dict(zip(cols, r)) for r in cur.fetchall()]
print(json.dumps(out))
`);
  const data = path.join(dir, 'data.json');
  fs.writeFileSync(data, JSON.stringify({ c: CUSTOMERS, s: SALES, q: queries, p: params }));
  return JSON.parse(execFileSync(PY, [script, db, data], { encoding: 'utf8' }));
}

const close = (a, b, msg) => {
  if (a === null || b === null || a === undefined || b === undefined) return assert.equal(a ?? null, b ?? null, msg);
  assert.ok(Math.abs(a - b) < 1e-6, `${msg}: ${a} vs ${b}`);
};
const byKey = (rows, k) => Object.fromEntries(rows.map((r) => [r[k], r]));

test('sqlite-pbip (ATA powerbi-to-streamlit fixture) through the summary: the queries return the Power BI numbers', { skip: PY ? false : 'no python' }, async () => {
  const s = await summaryOf('powerbi', testData('streamlit', 'backend', 'sqlite-pbip'));
  const { res, items } = summaryToStreamlit(s, { dialect: 'sqlite' });
  assert.deepEqual(items.filter((i) => i.status === 'placeholder').map((i) => i.id), []);
  const out = runQueries(res.spec);
  const el = (title) => out[Object.keys(res.spec.elements).find((k) => res.spec.elements[k].title === title)];
  const total = sum(ROWS, (r) => r.amount);
  close(el('Total')[0]['Total Sales'], total, 'Total');
  const reg = byKey(el('Sales by Region'), 'Region');
  for (const g of ['East', 'West']) {
    close(reg[g]['Total Sales'], sum(ROWS.filter((r) => r.region === g), (r) => r.amount), `${g} total`);
    close(reg[g]['Online Sales'], sum(ROWS.filter((r) => r.region === g && r.channel === 'Online'), (r) => r.amount), `${g} online`);
  }
  assert.equal(reg.North, undefined, 'a region with no sales has no bar');
  const tab = byKey(el('Region Table'), 'Region');
  for (const g of ['East', 'West', 'North']) {
    const rs = ROWS.filter((r) => r.region === g); const t = sum(rs, (r) => r.amount);
    assert.equal(tab[g].Customers, CUSTOMERS.filter((c) => c[2] === g).length, `${g} customers`);
    close(tab[g]['Avg Order'], t === null ? null : t / new Set(rs.map((r) => r.id)).size, `${g} avg order`);
    close(tab[g].Share, t === null ? null : t / total, `${g} share`);
  }
  const trend = byKey(el('Net Sales Trend'), 'OrderDate');
  for (const d of new Set(ROWS.map((r) => r.date))) close(trend[d]['Net Sales'], sum(ROWS.filter((r) => r.date === d), (r) => r.amount * 0.9), `net ${d}`);
  const size = byKey(el('Margin by Size'), 'Size');
  for (const sz of ['Big', 'Small']) {
    const rs = ROWS.filter((r) => ['Online', 'Store'].includes(r.channel) && (r.amount >= 100 ? 'Big' : 'Small') === sz);
    close(size[sz].Margin, sum(rs, (r) => r.amount - r.cost), `${sz} margin`);
    close(size[sz]['Sum of Cost'], sum(rs, (r) => r.cost), `${sz} cost`);
  }
  const rank = byKey(el('Region Rank'), 'Region');
  assert.equal(rank.West['Region Rank'], 1); assert.equal(rank.East['Region Rank'], 2); // West 480.74 > East 415
});

// a hand-written summary over the same data, for the structured fields
function shop(extra) {
  const col = (name, physical, type, role = 'dimension') => ({ name, physical_name: physical, type, role });
  return {
    summary_version: '1.0', source: { tool: 'test', object_type: 'report', object_name: 'Shop' }, purpose: { english: 'test' },
    data_sources: [{ id: 'ds', type: 'postgres' }],
    tables: [
      { id: 't-s', name: 'Sales', english: '', data_source: 'ds', physical: { table: 'SALES' }, columns: [col('OrderId', 'ORDER_ID', 'integer', 'key'), col('OrderDate', 'ORDER_DATE', 'date', 'date'), col('CustomerKey', 'CUSTOMER_KEY', 'integer', 'key'), col('Channel', 'CHANNEL', 'text'), col('Amount', 'AMOUNT', 'number', 'measure_base'), col('Cost', 'COST', 'number', 'measure_base')] },
      { id: 't-c', name: 'Customer', english: '', data_source: 'ds', physical: { table: 'CUSTOMERS' }, columns: [col('CustomerKey', 'CUSTOMER_KEY', 'integer', 'key'), col('Name', 'NAME', 'text'), col('Region', 'REGION', 'text')] },
    ],
    relationships: [{ from: 'Sales.CustomerKey', to: 'Customer.CustomerKey', cardinality: 'many_to_one', active: true }],
    calculated_fields: [
      { id: 'cf-y', name: 'Year', table: 'Sales', type: 'integer', formula: 'YEAR(${Sales.OrderDate})', confidence: 'exact' },
      { id: 'cf-m', name: 'Month', table: 'Sales', type: 'date', formula: "DATE_TRUNC('month', ${Sales.OrderDate})", confidence: 'exact' },
      { id: 'cf-life', name: 'Lifetime', table: 'Sales', type: 'number', formula: '${metric:Customer Lifetime}', confidence: 'exact' },
      ...(extra.calcs || []),
    ],
    metrics: [
      { id: 'm-t', name: 'Total', formula: 'SUM(${Sales.Amount})', home_table: 'Sales', confidence: 'exact' },
      { id: 'm-life', name: 'Customer Lifetime', hidden: true, formula: 'SUM(${Sales.Amount})', home_table: 'Sales', grain: { type: 'fixed', dimensions: ['Sales.CustomerKey'] }, confidence: 'exact' },
      ...extra.metrics,
    ],
    parameters: [], filters: extra.filters || [], interactions: [], security: [],
    pages: [{ id: 'p', name: 'P', english: '', visuals: extra.visuals }],
    parity_checks: [], gaps: [], open_questions: [],
  };
}

test('structured fields on SQLite: fixed / include / exclude grain, filter tables, windows, period comparisons, per-row fixed', { skip: PY ? false : 'no python' }, () => {
  const s = shop({
    metrics: [
      { id: 'm-all', name: 'All Regions', formula: '${metric:Total}', home_table: 'Sales', grain: { type: 'view', ignore_filters_on: ['*'] }, confidence: 'exact' },
      { id: 'm-fx', name: 'Region Total', formula: 'SUM(${Sales.Amount})', home_table: 'Sales', grain: { type: 'fixed', dimensions: ['Customer.Region'] }, confidence: 'exact' },
      { id: 'm-inc', name: 'Avg Customer Sales', formula: 'SUM(${Sales.Amount})', home_table: 'Sales', grain: { type: 'include', dimensions: ['Sales.CustomerKey'], aggregate: 'avg' }, confidence: 'exact' },
      { id: 'm-ex', name: 'Year Total', formula: 'SUM(${Sales.Amount})', home_table: 'Sales', grain: { type: 'exclude', dimensions: ['Customer.Region'] }, confidence: 'exact' },
      { id: 'm-ft', name: 'Buying Customers', formula: 'COUNT(1)', home_table: 'Customer', filter_tables: ['Sales'], confidence: 'exact' },
      { id: 'm-rt', name: 'Running', formula: '${metric:Total}', home_table: 'Sales', window: { type: 'running_total', order_by: ['Sales.Month'], partition_by: [] }, confidence: 'exact' },
      { id: 'm-pct', name: 'Pct', formula: '${metric:Total}', home_table: 'Sales', window: { type: 'percent_of_total', order_by: [], partition_by: [] }, confidence: 'exact' },
      { id: 'm-prev', name: 'Previous', formula: '${metric:Total}', home_table: 'Sales', window: { type: 'lookup', order_by: ['Sales.Month'], partition_by: [], offset: -1 }, confidence: 'exact' },
      { id: 'm-ly', name: 'Last Year', formula: '${metric:Total}', home_table: 'Sales', time_intelligence: { type: 'prior_year', date: 'Sales.OrderDate' }, confidence: 'exact' },
      { id: 'm-ytd', name: 'YTD', formula: '${metric:Total}', home_table: 'Sales', time_intelligence: { type: 'ytd', date: 'Sales.OrderDate' }, confidence: 'exact' },
      { id: 'm-on', name: 'Online', formula: '${metric:Total}', home_table: 'Sales', filters: ["${Sales.Channel} = 'Online'"], confidence: 'exact' },
      { id: 'm-big', name: 'Big Customer Sales', formula: 'SUM(CASE WHEN ${Sales.Lifetime} >= 200 THEN ${Sales.Amount} END)', home_table: 'Sales', confidence: 'exact' },
    ],
    filters: [{ id: 'f-st', scope: 'visual', applies_to: ['v-reg'], field: 'Sales.Channel', condition: "${Sales.Channel} <> 'Partner'", control: { kind: 'none' } }],
    visuals: [
      { id: 'v-reg', title: 'By Region', kind: 'table', fields: { values: ['Customer.Region', 'metric:Total', 'metric:All Regions', 'metric:Region Total', 'metric:Avg Customer Sales', 'metric:Buying Customers', 'metric:Pct', 'metric:Online', 'metric:Big Customer Sales'] } },
      { id: 'v-ry', title: 'By Region and Year', kind: 'table', fields: { values: ['Customer.Region', 'Sales.Year', 'metric:Total', 'metric:Region Total', 'metric:Year Total'] } },
      { id: 'v-yr', title: 'By Year', kind: 'column', fields: { x: ['Sales.Year'], y: ['metric:Total', 'metric:Last Year'] } },
      { id: 'v-mo', title: 'By Month', kind: 'line', fields: { x: ['Sales.Month'], y: ['metric:Total', 'metric:Running', 'metric:Previous', 'metric:YTD'] } },
      { id: 'v-k', title: 'Card', kind: 'kpi', fields: { values: ['metric:Buying Customers', 'metric:Avg Customer Sales'] } },
    ],
  });
  const { res, items } = summaryToStreamlit(s, { dialect: 'sqlite' });
  const bad = items.filter((i) => ['placeholder', 'skipped'].includes(i.status) && i.kind !== 'interaction');
  assert.deepEqual(bad, []);
  const out = runQueries(res.spec);
  const el = (t) => out[Object.keys(res.spec.elements).find((k) => res.spec.elements[k].title === t)];
  const R = ROWS.filter((r) => r.channel !== 'Partner'); // the visual filter on By Region
  const life = new Map(); for (const r of ROWS) life.set(r.ck, (life.get(r.ck) || 0) + r.amount);

  const reg = byKey(el('By Region'), 'Region');
  const tot = sum(R, (r) => r.amount);
  for (const g of ['East', 'West']) {
    const rs = R.filter((r) => r.region === g);
    close(reg[g].Total, sum(rs, (r) => r.amount), `${g} total`);
    close(reg[g]['All Regions'], sum(ROWS, (r) => r.amount), `${g} all regions ignores every filter`);
    close(reg[g]['Region Total'], sum(ROWS.filter((r) => r.region === g), (r) => r.amount), `${g} fixed by region keeps only the region filter`);
    const perCust = [...new Set(rs.map((r) => r.ck))].map((k) => sum(rs.filter((r) => r.ck === k), (r) => r.amount));
    close(reg[g]['Avg Customer Sales'], sum(perCust, (x) => x) / perCust.length, `${g} include grain`);
    assert.equal(reg[g]['Buying Customers'], new Set(rs.map((r) => r.ck)).size, `${g} customers with sales`);
    close(reg[g].Pct, sum(rs, (r) => r.amount) / tot, `${g} pct`);
    close(reg[g].Online, sum(rs.filter((r) => r.channel === 'Online'), (r) => r.amount), `${g} online`);
    close(reg[g]['Big Customer Sales'], sum(rs.filter((r) => life.get(r.ck) >= 200), (r) => r.amount), `${g} per-row fixed`);
  }

  const ry = el('By Region and Year');
  for (const row of ry) {
    const yr = String(row.Year);
    close(row.Total, sum(ROWS.filter((r) => r.region === row.Region && r.date.startsWith(yr)), (r) => r.amount), `${row.Region} ${yr}`);
    close(row['Region Total'], sum(ROWS.filter((r) => r.region === row.Region), (r) => r.amount), `${row.Region} ${yr} region total`);
    close(row['Year Total'], sum(ROWS.filter((r) => r.date.startsWith(yr)), (r) => r.amount), `${row.Region} ${yr} exclude region`);
  }

  const yr = byKey(el('By Year'), 'Year');
  close(yr[2024]['Last Year'], sum(ROWS.filter((r) => r.date.startsWith('2023')), (r) => r.amount), 'prior year of 2024');
  close(yr[2023]['Last Year'], null, 'prior year of 2023');

  const mo = el('By Month');
  let run = 0; let prev = null;
  for (const row of mo) {
    const m = String(row.Month).slice(0, 7);
    const t = sum(ROWS.filter((r) => r.date.startsWith(m)), (r) => r.amount);
    run += t;
    close(row.Total, t, `${m} total`); close(row.Running, run, `${m} running`); close(row.Previous, prev, `${m} previous`);
    close(row.YTD, sum(ROWS.filter((r) => r.date.slice(0, 4) === m.slice(0, 4) && r.date.slice(0, 7) <= m), (r) => r.amount), `${m} ytd`);
    prev = t;
  }

  const k = el('Card')[0];
  assert.equal(k['Buying Customers'], new Set(ROWS.map((r) => r.ck)).size);
  close(k['Avg Customer Sales'], sum([...life.values()], (x) => x) / life.size, 'card include grain');
});

test('sidebar filters reach the groups that take them', { skip: PY ? false : 'no python' }, () => {
  const s = shop({
    metrics: [{ id: 'm-all', name: 'All', formula: '${metric:Total}', home_table: 'Sales', grain: { type: 'view', ignore_filters_on: ['Customer.Region'] }, confidence: 'exact' }],
    filters: [{ id: 'f-r', scope: 'page', applies_to: ['p'], field: 'Customer.Region', condition: null, control: { kind: 'multi_select' } }],
    visuals: [{ id: 'v', title: 'Card', kind: 'kpi', fields: { values: ['metric:Total', 'metric:All'] } }],
  });
  const { res } = summaryToStreamlit(s, { dialect: 'sqlite' });
  const e = Object.values(res.spec.elements)[0];
  const fid = Object.keys(res.spec.filters)[0];
  const taking = Object.entries(e.scopes).filter(([, f]) => f.includes(fid)).map(([g]) => g);
  assert.equal(taking.length, 1, 'only Total takes the Region filter');
  const where = { [`{where:${taking[0]}}`]: ` AND ${e.filters[fid]} IN ('East')` };
  const out = runQueries(res.spec, { where })[Object.keys(res.spec.elements)[0]][0];
  close(out.Total, sum(ROWS.filter((r) => r.region === 'East'), (r) => r.amount), 'filtered');
  close(out.All, sum(ROWS, (r) => r.amount), 'ignores the region filter');
});

test('connections.json repoints the app; non-warehouse sources are gaps', () => {
  const s = shop({ metrics: [], visuals: [] });
  s.data_sources = [{ id: 'ds', type: 'snowflake' }];
  s.tables.push({ id: 't-f', name: 'File', english: '', physical: { load: [{ kind: 'unreadable', path: 'x.qvd', format: 'qvd' }] }, columns: [{ name: 'A', type: 'text' }] });
  const { res, items } = summaryToStreamlit(s, { connections: { ds: { type: 'snowflake', host: 'acme.eu-west-1', database: 'SALES_DW', warehouse: 'WH', complete: true } } });
  assert.match(res.files['.streamlit/secrets.toml.example'], /acme\.eu-west-1, database SALES_DW, warehouse WH/);
  assert.equal(res.summary.dialect, 'snowflake');
  assert.equal(items.find((i) => i.id === 't-f').status, 'placeholder'); // queries read a placeholder table until it's landed
  assert.ok(res.gaps.some((g) => g.kind === 'table' && /x\.qvd/.test(g.detail)));
  assert.ok(!res.files['.streamlit/secrets.toml'], 'the login is never generated');
});

test('a page filter that reads ${param:X} binds the parameter instead of skipping the visual', async () => {
  const { quicksightDirectToSummary } = await import('../read/quicksight/direct/index.mjs');
  const { summary } = await quicksightDirectToSummary(testData('quicksight', 'converter', 'complex-retail'), {});
  const { res, items } = summaryToStreamlit(summary, { name: 'qs' });
  const paramFiltered = JSON.stringify(summary.filters || []).match(/\$\{param:/g) || [];
  assert.ok(paramFiltered.length, 'fixture has a page filter on a parameter');
  const bad = items.filter((i) => /unknown field param:/.test(i.note || ''));
  assert.deepEqual(bad.map((i) => i.id), []);
  assert.match(res.files['queries.py'] || Object.values(res.files).join('\n'), /:p_asofdate/);
});
