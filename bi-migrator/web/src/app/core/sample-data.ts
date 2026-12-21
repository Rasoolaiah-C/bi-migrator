/**
 * Sample data lifted from the design artboards (design/screens/*.dc.html → renderVals()).
 * Nothing here comes from a backend; swap these for API calls when one exists.
 */
import { ToolId } from './tools';

export type Tone = 'warn' | 'run' | 'bad' | 'ok' | 'idle';

/* ------------------------------------------------------------------ Overview */

export interface NeedItem {
  name: string;
  from: ToolId;
  to: ToolId;
  what: string;
  pill: string;
  tone: Tone;
  when: string;
}

export const NEEDS: NeedItem[] = [
  { name: 'Sales Analysis', from: 'ql', to: 'pb', what: 'Semantic model gate', pill: 'Review', tone: 'warn', when: '4m ago' },
  { name: 'Marketing Funnel', from: 'lk', to: 'sg', what: 'Access filters: decide', pill: 'Decision', tone: 'warn', when: '18m ago' },
  { name: 'Regional P&L', from: 'pb', to: 'tb', what: '1 parity check failed', pill: 'Check', tone: 'bad', when: '1h ago' },
  { name: 'Customer 360', from: 'ts', to: 'pb', what: 'Microsoft sign-in waiting', pill: 'Sign in', tone: 'run', when: '2h ago' },
  { name: 'Inventory Health', from: 'do', to: 'fb', what: 'Source returned 401', pill: 'Failed', tone: 'bad', when: '3h ago' },
];

export const ROUTES_IN_USE: { from: ToolId; to: ToolId; n: number }[] = [
  { from: 'ql', to: 'pb', n: 9 },
  { from: 'tb', to: 'pb', n: 6 },
  { from: 'lk', to: 'sg', n: 3 },
  { from: 'pb', to: 'tb', n: 2 },
  { from: 'pb', to: 'om', n: 2 },
  { from: 'ts', to: 'pb', n: 1 },
  { from: 'do', to: 'fb', n: 1 },
];

export type ProjectFilter = 'all' | 'needs' | 'running' | 'published';

/** Open checklist items in the workspace outside the sample migration (17 in the design minus its 4). */
export const OTHER_OPEN_CHANGES = 13;

/* ------------------------------------------------------- Sample migration */

export const SAMPLE_MIGRATION = {
  id: 'JOB-2026-0112-01',
  name: 'Sales Analysis',
  project: 'FY25 Sales Migration',
  from: 'ql' as ToolId,
  to: 'pb' as ToolId,
  workspace: 'Finance (Prod)',
  analysisCount: 138,
  scopeCount: 48,
};

export const STAGE_DEFS: { name: string; note: string }[] = [
  { name: 'BI summary', note: 'Plain-English summary' },
  { name: 'Pre-check', note: 'Sources reachable' },
  { name: 'Semantic model', note: '3 issues · review' },
  { name: 'Visuals and pages', note: '3 pages, 27 visuals' },
  { name: 'Validation', note: 'Parity vs Qlik' },
  { name: 'Publish', note: 'Fabric workspace' },
];

export const GATE_STATS: { v: string; l: string; tone: 'warn' | 'ok' | 'plain' | 'brand' }[] = [
  { v: '6/7', l: 'Tables loaded', tone: 'warn' },
  { v: '1,272,903', l: 'Rows loaded', tone: 'plain' },
  { v: '7/8', l: 'Measures returning', tone: 'warn' },
  { v: '6/9', l: 'Formulas translated', tone: 'warn' },
  { v: '7/7', l: 'Relationships verified', tone: 'ok' },
  { v: '42/42', l: 'Checks against the app', tone: 'ok' },
  { v: '1', l: 'Repaired here', tone: 'brand' },
  { v: '10', l: 'Files written', tone: 'plain' },
];

export interface RejectedItem {
  name: string;
  kind: string;
  problem: string;
  code?: string;
  problemAfter?: string;
  doThis: string;
}

export const REJECTED: RejectedItem[] = [
  {
    name: 'Returns', kind: 'Table',
    problem: 'Deployed and loaded no rows.', code: 'SALES_DW.PUBLIC.RETURNS', problemAfter: 'returned an empty result for the configured role.',
    doThis: 'every measure over an empty table returns blank, so clear this first. Re-run from here once the table loads.',
  },
  {
    name: 'Sales[Rolling 3M Sales]', kind: 'Measure',
    problem: 'DATESINPERIOD expects a column of dates;', code: 'Calendar[MonthStart]', problemAfter: 'is Text.',
    doThis: 're-run from here to regenerate it, or ask the agent to cast MonthStart to a date.',
  },
];

export type FormulaTone = 'ok' | 'fix' | 'read' | 'bad';

export const FORMULAS: { name: string; note: string; src: string; dst: string; status: string; tone: FormulaTone }[] = [
  { name: 'Avg Order Value', note: 'Repaired and proven: 412.37', src: 'Sum(Sales)/Count(DISTINCT OrderID)', dst: 'DIVIDE(SUM(Sales[Sales]), DISTINCTCOUNT(Sales[OrderID]))', status: 'Repaired', tone: 'fix' },
  { name: 'Total Sales', note: 'Matches the app', src: 'Sum(Sales)', dst: 'SUM(Sales[Sales])', status: 'Match', tone: 'ok' },
  { name: 'Margin % (Set)', note: 'Set analysis over the max year', src: 'Sum({<Year={$(=Max(Year))}>} Margin)/Sum(Sales)', dst: 'CALCULATE(DIVIDE([Margin],[Total Sales]), Calendar[Year] = MAX(Calendar[Year]))', status: 'Needs a read', tone: 'read' },
  { name: 'YoY Growth %', note: 'Time intelligence', src: 'Sum({<Year={$(=Max(Year)-1)}>} Sales)', dst: 'CALCULATE([Total Sales], SAMEPERIODLASTYEAR(Calendar[Date]))', status: 'Needs a read', tone: 'read' },
  { name: 'Rolling 3M Sales', note: 'Rejected by the instance', src: 'RangeSum(Above(Sum(Sales),0,3))', dst: 'CALCULATE([Total Sales], DATESINPERIOD(Calendar[MonthStart], MAX(Calendar[MonthStart]), -3, MONTH))', status: 'Failed', tone: 'bad' },
];

export const MIGRATED_KINDS: { l: string; v: string; note: string; done: boolean }[] = [
  { l: 'Tables', v: '7 of 7', note: 'Rebuilt from the load script', done: true },
  { l: 'Measures', v: '8 of 9', note: '1 placeholder', done: false },
  { l: 'Relationships', v: '7 of 7', note: 'From associative keys', done: true },
  { l: 'Visuals', v: '25 of 27', note: '2 placeholders', done: false },
  { l: 'Pages', v: '3 of 3', note: 'Sheets became pages', done: true },
  { l: 'Security', v: '0 of 1', note: 'Section access → RLS', done: false },
];

export type ChangeGroup = 'Rebuild' | 'Double-check' | 'Set up';

export interface ChangeItem {
  id: string;
  group: ChangeGroup;
  title: string;
  detail: string;
  tag: string;
  done: boolean;
  /** Ticks itself — the user can't tick it by hand. */
  auto: boolean;
  code?: string;
}

export const CHANGES: ChangeItem[] = [
  { id: 'chg-1', group: 'Rebuild', title: 'Rebuild “YTD Sales”', detail: 'Set analysis with a dollar-sign expansion over the max year. The placeholder returns blank and keeps the original formula in its description.', tag: 'Measure', done: false, auto: false, code: 'Sum({<Year={$(=Max(Year))}>} Sales)' },
  { id: 'chg-2', group: 'Rebuild', title: 'Rebuild the map of orders', detail: 'The point layer is keyed on City names. Power BI maps need latitude and longitude or a geocoded field.', tag: 'Visual', done: false, auto: false },
  { id: 'chg-3', group: 'Rebuild', title: 'Rebuild section access as RLS roles', detail: 'Section access has no equivalent in the model. Recreate it as row-level security roles on Region.', tag: 'Security', done: false, auto: false },
  { id: 'chg-4', group: 'Double-check', title: '“Sales vs Target” filters differently', detail: 'Qlik associates Targets on Region; Power BI filters it through a relationship. Selections on fields only in Targets behave differently.', tag: 'Behaviour', done: false, auto: false },
  { id: 'chg-5', group: 'Double-check', title: 'Keep “Sales by Month” as one visual', detail: 'Kept with 400+ categories on one axis, as in the source.', tag: 'Visual', done: true, auto: false },
  { id: 'chg-6', group: 'Set up', title: 'Publish the report', detail: 'Ticks itself once it is published.', tag: 'Auto', done: true, auto: true },
  { id: 'chg-7', group: 'Set up', title: 'Set the data source credentials in the Power BI service', detail: 'Semantic model settings → Data source credentials. Use a gateway for on-premises data, then refresh.', tag: 'Service', done: true, auto: false },
];

export type CheckStatus = 'PASS' | 'FAIL' | 'UNMATCHED_COLUMNS' | 'NO_TARGET_DATA';

export const NUMBER_CHECKS: { status: CheckStatus; name: string; detail: string }[] = [
  { status: 'PASS', name: 'Total Sales by Region', detail: '4 rows match' },
  { status: 'PASS', name: 'Margin % by Category', detail: '3 rows match' },
  { status: 'PASS', name: 'Orders by Month', detail: '48 rows match' },
  { status: 'FAIL', name: 'YTD Sales', detail: 'The placeholder returns blank' },
  { status: 'UNMATCHED_COLUMNS', name: 'Customers by Segment', detail: 'Segment is named Customer Segment in the source' },
  { status: 'NO_TARGET_DATA', name: 'Returns rate by Region', detail: 'Returns loaded no rows' },
];

export const LOOK_ALIKE: { name: string; pct: number; note: string }[] = [
  { name: 'Sales summary', pct: 96, note: 'Sort order and number formats fixed in round 1' },
  { name: 'Order details', pct: 98, note: 'Column order matched in round 2' },
  { name: 'Regional view', pct: 89, note: 'The map is a placeholder and stays different' },
];

/* ------------------------------------------------------------------- Tests */

export type TestTone = 'fail' | 'pass' | 'run' | 'draft';

export const TEST_SUITE: { id: string; name: string; status: string; tone: TestTone; meta: string }[] = [
  { id: 't1', name: 'Region West, Category Technology: Sales by Month', status: 'Failed', tone: 'fail', meta: '1 difference · 10:42' },
  { id: 't2', name: 'Top N = 5 on Top customers', status: 'Passed', tone: 'pass', meta: '5 rows match · 10:41' },
  { id: 't3', name: 'Bookmark Q3 West review', status: 'Passed', tone: 'pass', meta: 'KPIs and 3 visuals' },
  { id: 't4', name: 'Drill Category → Sub-category', status: 'Running', tone: 'run', meta: 'Step 3 of 5' },
  { id: 't5', name: 'Date range: last 12 months', status: 'Draft', tone: 'draft', meta: 'Not run yet' },
];

export type ItemType = 'Filter' | 'Parameter' | 'Bookmark' | 'Visual' | 'Page' | 'State';

export interface PairedItem {
  id: string;
  type: ItemType;
  src: string;
  srcKind: string;
  dst: string;
  dstKind: string;
  matched: boolean;
}

export const PAIRED_ITEMS: PairedItem[] = [
  { id: 'i1', type: 'Filter', src: 'Region', srcKind: 'Filter pane · field', dst: 'Region', dstKind: 'Slicer · Orders[Region]', matched: true },
  { id: 'i2', type: 'Filter', src: 'Category', srcKind: 'Filter pane · field', dst: 'Category', dstKind: 'Slicer · Orders[Category]', matched: true },
  { id: 'i3', type: 'Parameter', src: 'vTopN', srcKind: 'Variable · input box', dst: 'Top N', dstKind: 'What-if parameter', matched: true },
  { id: 'i4', type: 'Bookmark', src: 'Q3 West review', srcKind: 'Bookmark · Sales summary', dst: 'Q3 West review', dstKind: 'Bookmark · Sales summary', matched: true },
  { id: 'i5', type: 'Visual', src: 'Sales by Month', srcKind: 'Line chart', dst: 'Sales by Month', dstKind: 'lineChart', matched: true },
  { id: 'i6', type: 'Visual', src: 'Top customers', srcKind: 'Straight table', dst: 'Top customers', dstKind: 'tableEx · TOPN filter', matched: true },
  { id: 'i7', type: 'Page', src: 'Sales summary', srcKind: 'Sheet', dst: 'Sales summary', dstKind: 'Report page', matched: true },
  { id: 'i8', type: 'State', src: 'Compare (alternate state)', srcKind: 'Alternate state', dst: 'Pick a Power BI item', dstKind: 'No direct match', matched: false },
];

export type StepVerb = 'Open' | 'Clear' | 'Select' | 'Read data' | 'Screenshot';

export interface AgentStep {
  verb: StepVerb;
  item: string;
  value: string;
}

export const SOURCE_ASK = 'Open Sales summary, clear all selections, select West in Region and Technology in Category, then read Sales by Month.';
export const TARGET_ASK = 'Open Sales summary, reset slicers, select West in Orders[Region] and Technology in Orders[Category], then export Sales by Month data.';

export const SOURCE_STEPS: AgentStep[] = [
  { verb: 'Open', item: 'Sales summary', value: 'sheet' },
  { verb: 'Clear', item: 'All selections', value: '' },
  { verb: 'Select', item: 'Region', value: '= West' },
  { verb: 'Select', item: 'Category', value: '= Technology' },
  { verb: 'Read data', item: 'Sales by Month', value: 'as table' },
  { verb: 'Screenshot', item: 'Sales by Month', value: '' },
];

export const TARGET_STEPS: AgentStep[] = [
  { verb: 'Open', item: 'Sales summary', value: 'page' },
  { verb: 'Clear', item: 'All slicers', value: 'reset to default' },
  { verb: 'Select', item: 'Orders[Region]', value: '= West' },
  { verb: 'Select', item: 'Orders[Category]', value: '= Technology' },
  { verb: 'Read data', item: 'Sales by Month', value: 'show as table' },
  { verb: 'Screenshot', item: 'Sales by Month', value: '' },
];

export const ASSERTIONS: { kind: string; what: string; rule: string; tol: string }[] = [
  { kind: 'Data', what: 'Sales by Month', rule: 'same value for every month', tol: '± 0.5%' },
  { kind: 'Data', what: 'Sales by Month', rule: 'same number of months', tol: 'exact' },
  { kind: 'Look', what: 'Sales by Month', rule: 'screenshots look alike', tol: '≥ 95% similar' },
];

export const SCRIPT_FILES: { name: string; code: string }[] = [
  {
    name: 'region-west-technology.spec.ts',
    code: [
      "import { test, expect } from '@playwright/test';",
      "import { openQlik, openPowerBI } from './bi-pages';",
      "import { compareTables, compareImages } from './compare';",
      '',
      "test('Region West, Category Technology: Sales by Month', async ({ browser }) => {",
      '  // Source report: Qlik Sense',
      "  const qlik = await openQlik(browser, { app: 'Sales Analysis', sheet: 'Sales summary' });",
      '  await qlik.clearSelections();',
      "  await qlik.filterPane('Region').select('West');",
      "  await qlik.filterPane('Category').select('Technology');",
      "  const source = await qlik.visual('Sales by Month').readTable();",
      "  const sourceShot = await qlik.visual('Sales by Month').screenshot();",
      '',
      '  // Target report: Power BI',
      "  const pbi = await openPowerBI(browser, { workspace: 'Finance (Prod)', report: 'Sales Analysis', page: 'Sales summary' });",
      '  await pbi.resetSlicers();',
      "  await pbi.slicer('Region').select('West');",
      "  await pbi.slicer('Category').select('Technology');",
      "  const target = await pbi.visual('Sales by Month').showAsTable();",
      "  const targetShot = await pbi.visual('Sales by Month').screenshot();",
      '',
      "  expect(compareTables(source, target, { key: 'Month', tolerance: 0.005 })).toMatchObject({ mismatches: [] });",
      '  expect(target.rows).toHaveLength(source.rows.length);',
      '  expect(await compareImages(sourceShot, targetShot)).toBeGreaterThanOrEqual(0.95);',
      '});',
    ].join('\n'),
  },
  {
    name: 'bi-pages.ts',
    code: [
      '// Locators the agent found by inspecting each report',
      'export async function openPowerBI(browser, { workspace, report, page }) {',
      "  const ctx = await browser.newContext({ storageState: '.auth/powerbi.json' });",
      '  const p = await ctx.newPage();',
      '  await p.goto(reportUrl(workspace, report));',
      "  await p.getByRole('tab', { name: page }).click();",
      '  return {',
      '    slicer: (title) => {',
      "      const box = p.locator('visual-container').filter({ has: p.getByText(title, { exact: true }) });",
      "      return { select: (v) => box.getByRole('option', { name: v }).click() };",
      '    },',
      "    resetSlicers: () => p.getByRole('button', { name: 'Reset to default' }).click(),",
      '    visual: (title) => powerbiVisual(p, title),',
      '  };',
      '}',
      '',
      'export async function openQlik(browser, { app, sheet }) {',
      "  const ctx = await browser.newContext({ storageState: '.auth/qlik.json' });",
      '  const p = await ctx.newPage();',
      '  await p.goto(appUrl(app));',
      "  await p.getByRole('link', { name: sheet }).click();",
      '  return {',
      "    clearSelections: () => p.getByTestId('clear-all-selections').click(),",
      '    filterPane: (field) => qlikListbox(p, field),',
      '    visual: (title) => qlikVisual(p, title),',
      '  };',
      '}',
    ].join('\n'),
  },
];

export const RUN_ROWS: { m: string; s: string; t: string; d: string; ok: boolean }[] = [
  { m: 'Jun', s: '42,180.40', t: '42,180.40', d: '0.00%', ok: true },
  { m: 'Jul', s: '55,034.12', t: '55,034.12', d: '0.00%', ok: true },
  { m: 'Aug', s: '48,377.90', t: '48,377.90', d: '0.00%', ok: true },
  { m: 'Sep', s: '63,215.65', t: '63,215.65', d: '0.00%', ok: true },
  { m: 'Oct', s: '70,488.03', t: '70,488.03', d: '0.00%', ok: true },
  { m: 'Nov', s: '81,092.77', t: '76,410.25', d: '−5.77%', ok: false },
];

export const RUN_EXPLANATION =
  'November is short in Power BI by the orders dated 30 Nov after 23:00 UTC. Qlik reads Order Date in local time; the Power BI model stores it in UTC.';
