// Omni backend (backends/omni/build.mjs): every fixture's summary builds a model whose YAML parses, whose
// ${view.field} references all resolve, that accounts for every summary item, and that ATA's Omni reader
// (frontends/omni) reads back with the same measures and tiles.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { summaryToOmni } from '../backends/omni/build.mjs';
import { OmniSql } from '../backends/omni/sql.mjs';
import { parseYaml } from '../frontends/omni/vendor/powerbi/yaml.mjs';
import { omniToSummary } from '../frontends/omni/index.mjs';
import { parseSql } from '../../write/write-powerbi/scripts/lib/powerbi/sqlexpr.mjs';
import { REF } from '../core/validate.mjs';
import { fixtureInputs, fixtureSummary } from './_fixture_summaries.mjs';

const FIXTURES = fixtureInputs();

// summary ids the write report must list (BI Migrator's verify.summary_items)
function summaryIds(s) {
  const ids = [];
  for (const k of ['tables', 'calculated_fields', 'metrics', 'parameters', 'filters', 'interactions', 'security']) for (const x of s[k] || []) if (x?.id) ids.push(x.id);
  for (const p of s.pages || []) for (const v of p.visuals || []) if (v?.id) ids.push(v.id);
  return ids;
}

function model(res) {
  const views = new Map(); const topics = new Map();
  for (const [f, text] of Object.entries(res.files)) {
    if (f.endsWith('.view')) views.set(path.basename(f, '.view'), parseYaml(text));
    else if (f.endsWith('.topic')) topics.set(path.basename(f, '.topic'), parseYaml(text));
  }
  const rel = parseYaml(res.files['model/relationships.yaml']);
  return { views, topics, relationships: Array.isArray(rel) ? rel : [] };
}

const fieldsOf = (v) => new Set([...Object.keys(v.dimensions || {}), ...Object.keys(v.measures || {})]);
const refsIn = (s) => [...String(s ?? '').matchAll(/\$\{([^}]+)\}/g)].map((m) => m[1]);

function checkModel(res, label) {
  const { views, topics, relationships } = model(res);
  assert.ok(views.size, `${label}: views`);
  const resolves = (key, where) => {
    const [v, f] = key.split('.');
    assert.ok(views.has(v) && fieldsOf(views.get(v)).has(f.replace(/\[.*\]$/, '')), `${label}: ${where} references ${key}, which no view defines`);
  };
  for (const [vn, v] of views) {
    assert.ok(v.table_name || v.sql, `${label}: ${vn} reads a table or SQL`);
    for (const [fn, d] of [...Object.entries(v.dimensions || {}), ...Object.entries(v.measures || {})]) {
      assert.ok(d.sql !== undefined || d.aggregate_type, `${label}: ${vn}.${fn} has SQL or an aggregate`);
      for (const r of refsIn(d.sql)) resolves(r, `${vn}.${fn}`);
      for (const k of Object.keys(d.filters || {})) resolves(k, `${vn}.${fn} filter`);
      for (const k of [...(d.level_of_detail?.fixed || []), ...(d.level_of_detail?.always_include || [])]) resolves(k, `${vn}.${fn} level_of_detail`);
    }
  }
  for (const r of relationships) {
    assert.ok(views.has(r.join_from_view) && views.has(r.join_to_view), `${label}: relationship views`);
    for (const x of refsIn(r.on_sql)) resolves(x, 'relationship');
  }
  const joined = (j, out = []) => { for (const [k, v] of Object.entries(j || {})) { out.push(k); joined(v, out); } return out; };
  for (const [tn, t] of topics) {
    assert.ok(views.has(t.base_view), `${label}: topic ${tn} base view`);
    for (const j of joined(t.joins)) assert.ok(views.has(j), `${label}: topic ${tn} joins ${j}`);
    for (const a of t.access_filters || []) resolves(a.field, `topic ${tn} access filter`);
  }
  // dashboards: every tile's fields, sorts and filters are model fields; the tile's topic exists
  for (const [f, text] of Object.entries(res.files)) {
    if (!f.endsWith('.import.json')) continue;
    const d = JSON.parse(text);
    const tiles = d.dashboard.queryPresentationCollection.queryPresentationCollectionMemberships.map((m) => m.queryPresentation);
    assert.equal(d.dashboard.metadata.layouts.lg.length, tiles.length, `${label}: a layout per tile`);
    for (const t of tiles) {
      assert.ok(topics.has(t.query.join_paths_from_topic_name), `${label}: tile topic ${t.query.join_paths_from_topic_name}`);
      for (const k of [...t.query.fields, ...t.query.sorts.map((s) => s.column_name), ...Object.keys(t.query.filters), ...t.query.pivots]) resolves(k, `tile ${t.name}`);
    }
  }
  return { views, topics };
}

// the import document -> the export shape ATA's Omni reader takes (/api/unstable/documents/:id/export)
function asExport(imp) {
  return { exportVersion: imp.exportVersion, document: imp.document, workbookModel: {}, dashboard: { queryPresentations: imp.dashboard.queryPresentationCollection.queryPresentationCollectionMemberships.map(({ queryPresentation: q }) => ({ id: q.id, name: q.name, query: q.query, visConfig: q.visConfig })) } };
}

for (const fx of FIXTURES) {
  test(`omni backend: ${fx.tool}/${fx.name}`, async () => {
    const s = await fixtureSummary(fx);
    const { res, items } = summaryToOmni(s, { name: s.source.object_name });
    assert.equal(res.label, 'Omni');
    assert.ok(res.files[res.entry], 'the entry file is built');
    const have = new Set(items.map((i) => i.id));
    const missing = summaryIds(s).filter((id) => !have.has(id));
    assert.deepEqual(missing, [], 'every summary item is in the write report');
    for (const i of items) assert.ok(['built', 'adapted', 'placeholder', 'skipped'].includes(i.status), `${i.id}: status ${i.status}`);
    // a metric with a formula is a placeholder only for a reported reason, never silently
    for (const m of s.metrics) {
      const it = items.find((i) => i.id === m.id);
      if (it.status === 'placeholder') assert.ok(it.note && res.gaps.some((g) => g.field === m.name), `${m.name}: placeholder with a gap`);
    }
    checkModel(res, `${fx.tool}/${fx.name}`);
  });
}

test('omni backend: the model and dashboards read back through ATA\'s Omni reader', async () => {
  for (const fx of FIXTURES.filter((f) => ['powerbi/complex-pbip', 'looker/complex-retail', 'quicksight/complex-retail', 'domo/beast-mode-matrix', 'tableau/retail-joins.twb'].includes(`${f.tool}/${f.name}`))) {
    const s = await fixtureSummary(fx);
    const { res } = summaryToOmni(s, { name: s.source.object_name });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bim-omni-'));
    let tiles = 0;
    for (const [rel, text] of Object.entries(res.files)) {
      if (rel === 'README.md' || rel.endsWith('.v2.json')) continue;
      const out = path.join(dir, rel.replace(/\.import\.json$/, '.export.json'));
      fs.mkdirSync(path.dirname(out), { recursive: true });
      if (rel.endsWith('.import.json')) { const e = asExport(JSON.parse(text)); tiles += e.dashboard.queryPresentations.length; fs.writeFileSync(out, JSON.stringify(e)); } else fs.writeFileSync(out, text);
    }
    const back = (await omniToSummary(dir, { sources: { '*': { class: res.summary.dialect, server: 'srv', dbname: 'DB' } } })).summary;
    // every visible measure reads back by name (tiles may surface a hidden helper too)
    const labels = [...model(res).views.values()].flatMap((v) => Object.values(v.measures || {}).filter((m) => !m.hidden).map((m) => String(m.label)));
    const backNames = new Set(back.metrics.map((m) => m.name));
    assert.equal(labels.length, res.summary.measures);
    assert.deepEqual(labels.filter((l) => !backNames.has(l)), [], `${fx.tool}: every visible measure reads back`);
    assert.equal(back.pages.reduce((n, p) => n + p.visuals.length, 0), tiles, `${fx.tool}: every tile reads back`);
    assert.equal(tiles, res.summary.visuals);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('omni backend: measures carry filters, levels of detail and derived SQL', async () => {
  const get = async (tool, name) => { const fx = FIXTURES.find((f) => f.tool === tool && f.name === name); const s = await fixtureSummary(fx); return { s, ...summaryToOmni(s, {}) }; };
  const measure = (res, view, field) => parseYaml(res.files[`model/${view}.view`]).measures[field];

  const pb = await get('powerbi', 'complex-pbip');
  assert.deepEqual(measure(pb.res, 'sales', 'total_sales'), { label: 'Total Sales', aggregate_type: 'sum', sql: '${sales.amount}', description: measure(pb.res, 'sales', 'total_sales').description, format: 'usdcurrency_2' });
  assert.equal(measure(pb.res, 'sales', 'margin_pct').sql, '${sales.gross_margin} / NULLIF(${sales.total_sales}, 0)');
  // a filter that replaces the selection on its column (DAX CALCULATE boolean filter)
  assert.deepEqual(measure(pb.res, 'sales', 'online_sales').filters, { 'sales.channel': { is: 'Online', cancel_query_filter: true } });
  // ALL(Sales): the grand total, ignoring every filter
  assert.deepEqual(measure(pb.res, 'sales', 'share_of_total_part_1').level_of_detail, { aggregate_type: 'sum', fixed: [], cancel_query_filters: true });
  // time intelligence and windows have no Omni model form: placeholders, reported
  assert.equal(measure(pb.res, 'sales', 'sales_ytd').sql, 'NULL');
  assert.equal(pb.items.find((i) => i.target_name === 'sales.region_rank').status, 'placeholder');
  // row-level security: a fixed value is not a user attribute -> reported, not built
  assert.ok(pb.res.gaps.some((g) => g.kind === 'security'));

  const lk = await get('looker', 'complex-retail');
  assert.deepEqual(measure(lk.res, 'order_fact', 'completed_revenue').filters, { 'order_fact.order_status': { is: ['COMPLETE', 'SHIPPED'] } });
  const rpc = measure(lk.res, 'order_fact', 'revenue_per_customer');
  assert.equal(rpc.aggregate_type, 'sum');
  assert.deepEqual(rpc.level_of_detail, { aggregate_type: 'max', always_include: ['order_fact.customer_key'] });
  assert.equal(measure(lk.res, 'order_fact', 'p90_line_value').percentile, 90);

  const qs = await get('quicksight', 'complex-retail');
  const views = model(qs.res).views;
  const total = [...views.values()].flatMap((v) => Object.entries(v.measures || {})).find(([k]) => k === 'revenue_share_total_part_1')[1];
  assert.deepEqual(total.level_of_detail, { aggregate_type: 'sum', fixed: [] }, 'keep_selections: the total of what is selected');
  const byRegion = [...views.values()].flatMap((v) => Object.entries(v.measures || {})).find(([k]) => k === 'revenue_share_of_region_part_1')[1];
  assert.equal(byRegion.level_of_detail.cancel_query_filters, true);
  // no warehouse connection in the export: the view is a placeholder the reviewer points at the warehouse
  assert.equal(qs.items.find((i) => i.kind === 'table').status, 'placeholder');
});

test('omni backend: BI Migrator connections.json repoints schemas and the SQL dialect', async () => {
  const fx = FIXTURES.find((f) => f.tool === 'tableau' && f.name === 'retail-joins.twb');
  const s = structuredClone(await fixtureSummary(fx));
  for (const t of s.tables) { delete t.physical?.schema; for (const st of t.physical?.load || []) if (st.relation) delete st.relation.schema; }
  delete s.data_sources[0].schema; delete s.data_sources[0].connection?.schema;
  const ds = s.data_sources[0].id;
  const { res } = summaryToOmni(s, { connections: { [ds]: { type: 'sqlserver', host: 'sql01', database: 'Sales', schema: 'dbo', complete: true } } });
  assert.equal(res.summary.dialect, 'sqlserver');
  const orders = parseYaml(res.files['model/orders.view']);
  assert.equal(orders.schema, 'dbo');
  assert.equal(orders.dimensions.order_id.sql, '[ORDER_ID]');
  assert.match(res.files['README.md'], /sqlserver at sql01 \/ Sales/);
  // incomplete details change nothing
  const same = summaryToOmni(s, { connections: { [ds]: { type: 'sqlserver', complete: false } } }).res;
  assert.equal(same.summary.dialect, 'snowflake');
});

test('omni sql: canonical neutral functions in each warehouse dialect', () => {
  const p = (t) => parseSql(t, { refs: [REF] });
  const R = (d, t, types = {}) => new OmniSql(d, { ref: (n) => `\${t.${n.split('.')[1].toLowerCase()}}`, typeOf: (n) => types[n] || null }).row(p(t));
  assert.equal(R('snowflake', "DATEDIFF('day', ${T.A}, ${T.B})"), 'DATEDIFF(day, ${t.a}, ${t.b})');
  assert.equal(R('postgres', "DATEDIFF('month', ${T.A}, ${T.B})"), '(CAST(EXTRACT(YEAR FROM ${t.b}) AS INTEGER) - CAST(EXTRACT(YEAR FROM ${t.a}) AS INTEGER)) * 12 + CAST(EXTRACT(MONTH FROM ${t.b}) AS INTEGER) - CAST(EXTRACT(MONTH FROM ${t.a}) AS INTEGER)');
  assert.equal(R('postgres', "DATEADD('quarter', 1, ${T.A})"), "${t.a} + (3 * 1) * INTERVAL '1 month'");
  assert.equal(R('sqlserver', 'IFF(${T.A} > 0, TRUE, FALSE)'), 'CASE WHEN ${t.a} > 0 THEN 1 ELSE 0 END');
  assert.equal(R('sqlserver', '${T.A} >= 500'), 'CASE WHEN (${t.a} >= 500) THEN 1 WHEN NOT (${t.a} >= 500) THEN 0 END');
  assert.equal(R('bigquery', "DATE_TRUNC('week', ${T.D})", { 'T.D': 'date' }), 'DATE_TRUNC(${t.d}, ISOWEEK)');
  assert.throws(() => R('bigquery', "DATE_TRUNC('week', ${T.D})"), /needs a known DATE or TIMESTAMP/);
  assert.equal(R('databricks', 'DAYOFWEEK(${T.D})'), 'DAYOFWEEK(${t.d}) - 1');
  assert.equal(R('snowflake', 'DATE(YEAR(${T.D}), MONTH(${T.D}), 1)'), 'DATE_FROM_PARTS(YEAR(${t.d}), MONTH(${t.d}), 1)');
  assert.equal(R('snowflake', 'MONTHNAME_FULL(${T.D})').startsWith('CASE MONTH(${t.d}) WHEN 1 THEN \'January\''), true);
  assert.equal(R('snowflake', '${T.A} / ${T.B}'), '${t.a} / NULLIF(${t.b}, 0)');
  assert.equal(R('bigquery', "${T.A} || '-'"), "CONCAT(CAST(${t.a} AS STRING), CAST('-' AS STRING))");
  assert.throws(() => R('sqlserver', "SPLIT_PART(${T.A}, '-', 2)"), /SPLIT_PART on sqlserver/);
  assert.throws(() => R('snowflake', 'SUM(${T.A})'), /aggregate SUM/);
});
