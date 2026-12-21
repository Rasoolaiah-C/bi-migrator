// The Tableau backend: every fixture (all compiler frontends + the Qlik samples) -> bi-summary.json -> .twb.
// node --test "engine/tests/*.test.mjs"
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compile } from '../compile.mjs';
import { summaryToTableau } from '../write/tableau/build.mjs';
import { parseXml, findAll } from '../../skills/read/read-tableau/scripts/lib/xml.mjs';
import { tableauToSummary } from '../read/tableau/via-powerbi/index.mjs';
import { testData, converterTools } from './test-data.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const QLIK = testData('qlik', 'samples');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'bim-tableau-'));

// every fixture input, as compile.test / the sweep run them
const inputs = [];
for (const tool of converterTools()) {
  for (const n of fs.readdirSync(testData(tool, 'converter'))) {
    if (n === 'sources.json' || n.endsWith('.csv')) continue;
    const app = testData(tool, 'converter', n);
    const sources = [path.join(app, 'sources.json'), testData(tool, 'converter', 'sources.json')].find((f) => fs.existsSync(f));
    inputs.push({ tool, name: n, app, sources });
  }
}
for (const n of ['sales-advanced-unbuild', 'retail-orders']) if (fs.existsSync(path.join(QLIK, n))) inputs.push({ tool: 'qlik', name: n, app: path.join(QLIK, n) });

// the summary ids BI Migrator's write report must list (bim-verify summary_items)
const summaryIds = (s) => [...['tables', 'calculated_fields', 'metrics', 'parameters', 'filters', 'interactions', 'security'].flatMap((k) => (s[k] || []).filter((x) => x?.id).map((x) => x.id)),
  ...s.pages.flatMap((p) => p.visuals.filter((v) => v.id).map((v) => v.id))];

const built = new Map(); // `${tool}/${name}` -> { summary, res, items, twb, file }
for (const inp of inputs) {
  test(`${inp.tool}/${inp.name}: compiles to a Tableau workbook that parses and accounts for every summary item`, async () => {
    const run = tmp();
    const { report } = await compile({ from: inp.tool, to: 'tableau', app: inp.app, run, stage: 'all', ...(inp.sources ? { sources: inp.sources } : {}) });
    assert.equal(report.status, 'ok');
    const summary = JSON.parse(fs.readFileSync(path.join(run, '02-summary', 'bi-summary.json'), 'utf8'));
    const out = path.join(run, '03-write-tableau');
    const file = report.write.entry;
    assert.ok(file.endsWith('.twb') && fs.existsSync(file), 'the .twb is in build/');
    const twb = fs.readFileSync(file, 'utf8');
    const doc = parseXml(twb);
    assert.ok(findAll(doc, 'datasource').length, 'has datasources');
    const wr = JSON.parse(fs.readFileSync(path.join(out, 'write-report.json'), 'utf8'));
    assert.equal(wr.target, 'tableau');
    const have = new Set(wr.items.map((i) => i.id));
    const missing = summaryIds(summary).filter((id) => !have.has(id));
    assert.deepEqual(missing, [], 'every summary item is in the write report');
    const plan = fs.readFileSync(path.join(out, 'build-plan.md'), 'utf8');
    assert.ok(plan.startsWith(`# Build plan: ${summary.source.object_name} → Tableau`));
    // a placeholder keeps the neutral formula (or the source expression) as // comments
    for (const i of wr.items.filter((x) => x.status === 'placeholder' && ['metric', 'calculated_field'].includes(x.kind))) assert.match(i.target_expression, /^\/\/ UNTRANSLATED[\s\S]*\nNULL$/);
    built.set(`${inp.tool}/${inp.name}`, { summary, items: wr.items, twb, file });

    // read back through the Tableau frontend (ATA's tableau-to-powerbi): every built calc is there by name
    const back = await tableauToSummary(file, { name: summary.source.object_name });
    const names = new Set([...back.summary.metrics, ...back.summary.calculated_fields].map((x) => x.name));
    const lost = summary.metrics.filter((m) => wr.items.find((i) => i.id === m.id)?.status !== 'skipped' && ![...names].some((n) => n === m.name || n.startsWith(`${m.name} (`))).map((m) => m.name);
    assert.deepEqual(lost, [], 'every metric is a calc in the workbook');
  });
}

const calc = (key, name) => {
  const b = built.get(key);
  const m = b.summary.metrics.find((x) => x.name === name) || b.summary.calculated_fields.find((x) => x.name === name);
  return b.items.find((i) => i.id === m.id);
};

test('Power BI fixture: aggregates, filters, parameters, LOD and table calcs', () => {
  const k = 'powerbi/complex-pbip';
  assert.equal(calc(k, 'Total Sales').target_expression, 'SUM([AMOUNT])');
  assert.equal(calc(k, 'Total Sales').status, 'built');
  assert.equal(calc(k, 'Customer Count').target_expression, 'COUNT([CustomerKey])'); // the one-side key counts the rows
  assert.match(calc(k, 'Online Sales').target_expression, /^MIN\(\{EXCLUDE \[CHANNEL\] : SUM\(IF \(\[CHANNEL\] = "Online"\) THEN \[AMOUNT\] END\)\}\)$/);
  assert.equal(calc(k, 'Online Sales').status, 'adapted'); // sheet filters on Channel still apply: said so
  assert.match(calc(k, 'Big Orders').target_expression, /\[Parameters\]\.\[Parameter 1\]/);
  assert.match(calc(k, 'Share of Total (part 1)').target_expression, /^MIN\(\{FIXED : \[Calculation_\d+\]\}\)$/);
  assert.match(calc(k, 'Region Rank').target_expression, /^RANK_DENSE\(\[Calculation_\d+\], 'desc'\)$/);
  assert.match(calc(k, 'Sales YTD').target_expression, /DATETRUNC\('year', \{FIXED : MAX\(\[Date\]\)\}\)/);
  assert.equal(calc(k, 'Order Size').target_expression, 'IF [AMOUNT] >= 500 THEN "Large" ELSEIF [AMOUNT] >= 100 THEN "Medium" ELSE "Small" END');
  assert.equal(calc(k, 'Sales by Ship Date').status, 'placeholder'); // unresolved in the summary
  const b = built.get(k);
  assert.match(b.twb, /<relationship>/);
  assert.match(b.twb, /class='snowflake'/);
  assert.match(b.twb, /<dashboard name='Executive Overview'/);
  assert.match(b.twb, /type-v2='filter'/); // the Region slicer is a filter card
  assert.match(b.twb, /tsc:tsl-filter/); // cross-filtering: a dashboard filter action
  // the West Managers role: a USERNAME()-style data source filter (the Online Only role had no neutral rule)
  assert.equal(b.items.filter((i) => i.id === 'security').map((i) => i.status).sort().join(','), 'adapted,skipped');
});

test('Domo + Qlik fixtures: include grain, running total, rank', () => {
  assert.equal(calc('domo/beast-mode-matrix', 'Fixed Add City').target_expression, 'MAX({INCLUDE [City] : SUM([Sales])})');
  const q = 'qlik/sales-advanced-unbuild';
  assert.equal(calc(q, 'Running Sales').target_expression, 'RUNNING_SUM(SUM([AMOUNT]))');
  assert.equal(calc(q, 'Rank').target_expression, "RANK(SUM([AMOUNT]), 'desc')");
});

test('connections.json (resolved at Pre-check) repoints the workbook at the real warehouse', () => {
  const s = built.get('looker/complex-retail').summary;
  const id = s.data_sources[0].id;
  const conns = { [id]: { type: 'snowflake', host: 'acme.eu-west-1', database: 'SALES_DW', warehouse: 'BI_WH', complete: true } };
  const twb = Object.values(summaryToTableau(s, { name: 'x', connections: conns }).res.files)[0];
  assert.match(twb, /server='acme\.eu-west-1'/);
  assert.match(twb, /dbname='SALES_DW'/);
  assert.match(twb, /warehouse='BI_WH'/);
  const before = Object.values(summaryToTableau(s, { name: 'x', connections: { [id]: { ...conns[id], complete: false } } }).res.files)[0];
  assert.doesNotMatch(before, /acme\.eu-west-1/);
});

test('a table with no warehouse source is kept, on a connection to set, and reported', () => {
  const s = built.get('omni/complex-retail').summary;
  const { res, items } = summaryToTableau(s, { name: 'x' });
  const t = items.find((i) => i.id === s.tables[0].id);
  assert.equal(t.status, 'adapted');
  assert.match(res.files['x.twb'], /class='genericodbc'/);
  assert.ok(res.gaps.some((g) => g.kind === 'connection'));
});
