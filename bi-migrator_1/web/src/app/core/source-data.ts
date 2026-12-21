/**
 * Sample data for the Connect, Analysis and Scope tabs of the sample migration
 * (Sales Analysis, Qlik Sense → Power BI). These tabs had no artboards in the handoff;
 * the content follows q2p's Pre-check, Analysis and Migration Scope screens
 * (reference/q2p-ui-template.html), reworded for any source → any target.
 */

export type CheckState = 'pass' | 'warn' | 'fail';

/* ------------------------------------------------------------------ Connect */

export interface Endpoint {
  role: 'Source' | 'Target';
  title: string;
  rows: { k: string; v: string; mono?: boolean }[];
  checks: { name: string; state: CheckState; detail: string }[];
  note: string;
}

export const ENDPOINTS: Endpoint[] = [
  {
    role: 'Source',
    title: 'Acme Qlik Cloud (EU)',
    rows: [
      { k: 'Tenant host', v: 'acme.eu.qlikcloud.com', mono: true },
      { k: 'App', v: 'Sales Analysis' },
      { k: 'App ID', v: '7f3c2a91-5d1e-4b8a-9c0f-2e6d81b4a7c3', mono: true },
      { k: 'Signed in as', v: 'svc-bi-migrator (API key)' },
      { k: 'Access', v: 'Read only' },
      { k: 'Last read', v: 'Today 08:41 · 3h ago' },
    ],
    checks: [
      { name: 'Qlik Cloud sign-in', state: 'pass', detail: 'Signed in with the tenant API key.' },
      { name: 'Engine reachable', state: 'pass', detail: 'Engine 12.2155.0 answered from this computer.' },
      { name: 'App readable', state: 'pass', detail: 'Read 4 sheets, 31 objects and a 612-line load script.' },
    ],
    note: 'The API key is encrypted on this computer and never sent anywhere else. The app is only read, never changed.',
  },
  {
    role: 'Target',
    title: 'Finance (Prod)',
    rows: [
      { k: 'Workspace', v: 'Finance (Prod)' },
      { k: 'Capacity', v: 'F64 · West Europe' },
      { k: 'Signed in as', v: 'Microsoft account (device code)' },
      { k: 'Workspace role', v: 'Contributor' },
      { k: 'Publishes as', v: 'Sales Analysis.pbip' },
      { k: 'Signed in', v: 'Today 08:39' },
    ],
    checks: [
      { name: 'Microsoft sign-in', state: 'pass', detail: 'Token valid for 54 more minutes; it refreshes on its own.' },
      { name: 'Can publish here', state: 'pass', detail: 'Contributor can create semantic models and reports.' },
      { name: 'Name is free', state: 'warn', detail: 'A report called Sales Analysis already exists. Publishing makes a new one named Sales Analysis (migrated).' },
    ],
    note: 'Nothing is published until the Publish stage is approved.',
  },
];

export type SourceKind = 'File' | 'Database';

export interface DataSource {
  name: string;
  kind: SourceKind;
  type: string;
  where: string;
  tables: string;
  state: CheckState;
  status: string;
  detail: string;
}

export const DATA_SOURCES: DataSource[] = [
  { name: 'SalesDW', kind: 'Database', type: 'SQL Server', where: 'sql-prod-02 / SalesDW / dbo', tables: 'Sales, Customers', state: 'pass', status: 'Reachable', detail: 'Answered on port 1433. You sign in to it once, in Power BI.' },
  { name: 'Snowflake_DW', kind: 'Database', type: 'Snowflake', where: 'acme.eu-west-1 / SALES_DW / PUBLIC', tables: 'Returns', state: 'warn', status: 'Reachable, no rows', detail: 'RETURNS is visible to the configured role but returns no rows. This is why Returns loaded empty.' },
  { name: 'Products.qvd', kind: 'File', type: 'QVD', where: 'Sales Analysis_data/', tables: 'Products', state: 'pass', status: 'Found', detail: '412 rows · a column for every field the load script reads.' },
  { name: 'MasterCalendar.qvd', kind: 'File', type: 'QVD', where: 'Sales Analysis_data/', tables: 'Calendar', state: 'pass', status: 'Found', detail: '2,557 rows · 9 columns.' },
  { name: 'Regions.csv', kind: 'File', type: 'CSV', where: 'Sales Analysis_data/', tables: 'Regions', state: 'pass', status: 'Found', detail: '4 rows · 4 columns.' },
  { name: 'Targets_2026.xlsx', kind: 'File', type: 'Excel', where: 'Sales Analysis_data/', tables: 'SalesTargets', state: 'pass', status: 'Found', detail: 'Sheet “Targets” read with 5 columns.' },
];

export const MACHINE_CHECKS: { name: string; state: CheckState; detail: string }[] = [
  { name: 'Power BI Desktop', state: 'warn', detail: '2.138 found; 2.139 is current. It works; update when convenient.' },
  { name: 'Power BI modeling tools', state: 'pass', detail: 'Started and answered · 38 tools ready.' },
  { name: 'Migration agent', state: 'pass', detail: 'Signed in and ready.' },
  { name: 'Test browser', state: 'pass', detail: 'Chromium for Playwright is installed.' },
  { name: 'Storage space', state: 'pass', detail: '184.6 GB free.' },
];

/* ----------------------------------------------------------------- Analysis */

/** What the analysis read from the source app. Adds up to the 138 on the tab. */
export const INVENTORY: { l: string; n: number }[] = [
  { l: 'Sheets', n: 4 },
  { l: 'Objects', n: 31 },
  { l: 'Tables', n: 7 },
  { l: 'Fields', n: 64 },
  { l: 'Associations', n: 7 },
  { l: 'Master measures', n: 9 },
  { l: 'Master dimensions', n: 5 },
  { l: 'Variables', n: 6 },
  { l: 'Bookmarks', n: 2 },
  { l: 'Alternate states', n: 1 },
  { l: 'Section access', n: 1 },
  { l: 'Extensions', n: 1 },
];

export const COMPLEXITY = {
  level: 'Medium',
  score: 46,
  hoursSaved: 18,
  drivers: [
    { l: 'Set analysis', pts: 12 },
    { l: 'Alternate states', pts: 8 },
    { l: 'Section access', pts: 8 },
    { l: 'Aggr', pts: 6 },
    { l: 'Extensions', pts: 6 },
    { l: 'Map layers', pts: 6 },
  ],
};

export const SOURCE_FACTS: { k: string; v: string; mono?: boolean }[] = [
  { k: 'Read from', v: 'Acme Qlik Cloud (EU)' },
  { k: 'Read at', v: 'Today 08:41:07 · 3h ago' },
  { k: 'Reader', v: 'qlikx 1.6.2', mono: true },
  { k: 'Load script', v: '612 lines, 4 sections' },
];

export const PRE_CHECKS: { check: string; state: CheckState; detail: string; todo: string }[] = [
  { check: 'Sheet layout', state: 'warn', detail: 'Sheet “Scratch” has no grid size recorded; its layout is estimated.', todo: 'Leave Scratch out of scope, or re-read it over the Engine API.' },
  { check: 'Alternate states', state: 'warn', detail: '2 objects evaluate in state “Compare”. Power BI has no alternate states.', todo: 'They are migrated against the default selection. Review them at the Semantic model gate.' },
  { check: 'Field sample values', state: 'warn', detail: 'Sample values are missing for 6 of 64 fields.', todo: 'None needed; samples only improve the tests.' },
  { check: 'Data model', state: 'pass', detail: '7 tables, 7 associations, no synthetic keys or loops.', todo: '' },
  { check: 'Expressions', state: 'pass', detail: 'All 186 expressions parsed.', todo: '' },
];

export const NO_EQUIVALENT: { name: string; kind: string; why: string; options: string }[] = [
  { name: 'Orders map', kind: 'Map · point layer', why: 'Points are keyed on City names; Power BI maps need latitude and longitude or a geocoded field.', options: 'Azure Map with geocoded City · Filled map on Region' },
  { name: 'Sales flow', kind: 'Extension · Sankey', why: 'A third-party extension with no built-in Power BI visual.', options: 'AppSource “Sankey Chart” · Decomposition tree' },
];

export const TABLES: { name: string; source: string; fields: number; rows: string }[] = [
  { name: 'Sales', source: 'SQL · SalesDW.dbo.FactSales', fields: 11, rows: '1,272,903' },
  { name: 'Customers', source: 'SQL · SalesDW.dbo.DimCustomer', fields: 9, rows: '18,240' },
  { name: 'Products', source: 'QVD · Products.qvd', fields: 8, rows: '412' },
  { name: 'Calendar', source: 'QVD · MasterCalendar.qvd', fields: 9, rows: '2,557' },
  { name: 'Regions', source: 'CSV · Regions.csv', fields: 4, rows: '4' },
  { name: 'SalesTargets', source: 'Excel · Targets_2026.xlsx', fields: 5, rows: '96' },
  { name: 'Returns', source: 'SQL · SALES_DW.PUBLIC.RETURNS', fields: 18, rows: '0' },
];

export const VARIABLES: { name: string; def: string; where: string }[] = [
  { name: 'vCurrentYear', def: '=Year(Today())', where: 'Load script' },
  { name: 'vMaxYear', def: '=Max(Year)', where: 'The app' },
  { name: 'vTopN', def: '10', where: 'The app · input box' },
  { name: 'vSalesFormat', def: '#,##0.00 €', where: 'The app' },
  { name: 'vTargetGrowth', def: '0.08', where: 'Load script' },
  { name: 'vDataPath', def: "'lib://DataFiles/Sales/'", where: 'Load script' },
];

export const LOAD_SCRIPT = [
  "// Main",
  "SET ThousandSep=',';",
  "SET DecimalSep='.';",
  "SET DateFormat='YYYY-MM-DD';",
  "LET vCurrentYear = Year(Today());",
  "",
  "// Sales",
  "LIB CONNECT TO 'SalesDW';",
  "Sales:",
  "LOAD OrderID, CustomerID, ProductID, OrderDate, Region,",
  "     Category, Quantity, Sales, Cost, Margin, Channel;",
  "SQL SELECT * FROM dbo.FactSales WHERE OrderDate >= '2023-01-01';",
  "",
  "// Calendar",
  "Calendar:",
  "LOAD * FROM [$(vDataPath)MasterCalendar.qvd] (qvd);",
  "",
  "// Section access",
  "SECTION ACCESS;",
  "LOAD * INLINE [ACCESS, USERID, REGION",
  "  ADMIN, ACME\\\\BI-ADMINS, *",
  "  USER, ACME\\\\SALES-WEST, West ];",
  "SECTION APPLICATION;",
].join('\n');

/* -------------------------------------------------------------------- Scope */

export type ScopeCategory = 'Tables' | 'Master measures' | 'Sheets' | 'Visuals' | 'Bookmarks' | 'Security';

export interface ScopeItem {
  id: string;
  cat: ScopeCategory;
  name: string;
  detail: string;
  /** Visuals belong to a sheet; leaving the sheet out leaves them out too. */
  sheet?: string;
  flags?: ('SET' | 'AGGR' | 'STATE' | 'EXTENSION' | 'MAP')[];
  /** Named now so it doesn't surprise anyone three stages later. */
  manual?: string;
}

const visuals = (sheet: string, prefix: string, list: [string, string, ScopeItem['flags']?, string?][]): ScopeItem[] =>
  list.map(([name, detail, flags, manual], i) => ({ id: `${prefix}${i + 1}`, cat: 'Visuals', sheet, name, detail, flags, manual }));

export const SCOPE_ITEMS: ScopeItem[] = [
  ...['Sales', 'Customers', 'Products', 'Calendar', 'Regions', 'SalesTargets', 'Returns'].map((t, i) => ({
    id: `tb${i + 1}`, cat: 'Tables' as const, name: t, detail: TABLES[i].source,
  })),
  { id: 'ms1', cat: 'Master measures', name: 'Total Sales', detail: 'Sum(Sales)' },
  { id: 'ms2', cat: 'Master measures', name: 'Margin', detail: 'Sum(Margin)' },
  { id: 'ms3', cat: 'Master measures', name: 'Order Count', detail: 'Count(DISTINCT OrderID)' },
  { id: 'ms4', cat: 'Master measures', name: 'Avg Order Value', detail: 'Sum(Sales)/Count(DISTINCT OrderID)' },
  { id: 'ms5', cat: 'Master measures', name: 'Margin % (Set)', detail: 'Sum({<Year={$(=Max(Year))}>} Margin)/Sum(Sales)', flags: ['SET'] },
  { id: 'ms6', cat: 'Master measures', name: 'YoY Growth %', detail: 'Sum({<Year={$(=Max(Year)-1)}>} Sales)', flags: ['SET'] },
  { id: 'ms7', cat: 'Master measures', name: 'Rolling 3M Sales', detail: 'RangeSum(Above(Sum(Sales),0,3))' },
  { id: 'ms8', cat: 'Master measures', name: 'YTD Sales', detail: 'Sum({<Year={$(=Max(Year))}>} Sales)', flags: ['SET'], manual: 'Dollar-sign expansion inside set analysis has no rule; it needs a hand-written measure.' },
  { id: 'ms9', cat: 'Master measures', name: 'Sales vs Target', detail: 'Sum(Sales)/Sum(Target)', manual: 'Targets associate on Region in Qlik; Power BI filters through a relationship, so selections can differ.' },
  { id: 'sh1', cat: 'Sheets', name: 'Sales summary', detail: '24 × 12 grid · 10 objects' },
  { id: 'sh2', cat: 'Sheets', name: 'Order details', detail: '24 × 12 grid · 8 objects' },
  { id: 'sh3', cat: 'Sheets', name: 'Regional view', detail: '24 × 12 grid · 9 objects' },
  { id: 'sh4', cat: 'Sheets', name: 'Scratch', detail: 'No grid size recorded · 4 objects' },
  ...visuals('Sales summary', 'vs', [
    ['Total Sales', 'KPI → Card'], ['Margin', 'KPI → Card'], ['Order Count', 'KPI → Card'], ['Avg Order Value', 'KPI → Card'],
    ['Sales by Month', 'Line chart → Line chart'], ['Sales by Category', 'Bar chart → Clustered bar'], ['Margin % by Category', 'Combo chart → Line and clustered column'],
    ['Region', 'Filter pane → Slicer'], ['Category', 'Filter pane → Slicer'], ['Year', 'Filter pane → Slicer'],
  ]),
  ...visuals('Order details', 'vo', [
    ['Orders', 'Straight table → Table'], ['Top customers', 'Straight table → Table · TOPN'], ['Order Count by Channel', 'Pie chart → Donut'],
    ['Avg Order Value by Segment', 'Bar chart → Clustered bar', ['AGGR']], ['Order Date', 'Filter pane → Slicer'],
    ['Customer', 'Filter pane → Slicer'], ['Channel', 'Filter pane → Slicer'], ['Top N', 'Variable input → What-if slicer'],
  ]),
  ...visuals('Regional view', 'vr', [
    ['Orders map', 'Map → Azure Map', ['MAP'], 'Points are keyed on City names; needs latitude and longitude or a geocoded field.'],
    ['Sales flow', 'Sankey (extension) → none', ['EXTENSION'], 'No built-in equivalent; pick a replacement at the Visuals and pages gate.'],
    ['Sales vs Target by Region', 'Combo chart → Line and clustered column'], ['Margin % vs Compare', 'KPI → Card', ['STATE', 'SET'], 'Evaluates in alternate state “Compare”, which Power BI doesn’t have.'],
    ['Compare region', 'Filter pane (Compare) → Slicer', ['STATE'], 'Selections in state “Compare” become an ordinary slicer.'],
    ['Region', 'Filter pane → Slicer'], ['Returns rate by Region', 'Bar chart → Clustered bar'], ['Sales by Region', 'Bar chart → Clustered bar'], ['Region detail', 'Pivot table → Matrix'],
  ]),
  ...visuals('Scratch', 'vx', [
    ['Test KPI', 'KPI → Card'], ['Old trend', 'Line chart → Line chart'], ['Debug table', 'Straight table → Table'], ['Notes', 'Text & image → Text box'],
  ]),
  { id: 'bm1', cat: 'Bookmarks', name: 'Q3 West review', detail: 'Sales summary · Region = West, Quarter = Q3' },
  { id: 'bm2', cat: 'Bookmarks', name: 'Old Q2 view', detail: 'Scratch · Quarter = Q2' },
  { id: 'sa1', cat: 'Security', name: 'Section access', detail: 'Reduces rows on Region for 2 groups → RLS roles', manual: 'No equivalent in the model; recreated as row-level security roles that need checking.' },
];

/** Left out to begin with: the Scratch sheet (and its 4 objects) and the bookmark on it. */
export const INITIALLY_EXCLUDED = ['sh4', 'bm2'];

export const SCOPE_CATEGORIES: ScopeCategory[] = ['Tables', 'Master measures', 'Sheets', 'Visuals', 'Bookmarks', 'Security'];
