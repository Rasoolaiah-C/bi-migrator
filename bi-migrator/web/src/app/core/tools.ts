/**
 * BI tools the migrator reads from and writes to, and the routes between them (through the BI summary hub).
 * Generated from the Skills Export's capability-matrix.json (Any_to_Any_Accelerator):
 * 17 readable tools, 6 writable, 97 routes through the BI summary hub. In the real build the backend's `platforms` API
 * serves this from the same file. Tiles are two-letter codes, not vendor logos.
 */
export type ToolId =
  | 'ql' | 'tb' | 'pb' | 'lk' | 'ts' | 'do' | 'om' | 'sg' | 'qs' | 'st'
  | 'cg' | 'gd' | 'hx' | 'mb' | 'ms' | 'md' | 'ss' | 'sf'
  /** Fabric is a publish option of the Power BI writer, kept for display of existing runs. */
  | 'fb';

export interface Tool {
  id: ToolId;
  /** Key in capability-matrix.json. */
  key: string;
  name: string;
  code: string;
  bg: string;
  fg: string;
}

export const TOOLS: Record<ToolId, Tool> = {
  ql: { id: 'ql', key: 'qlik', name: 'Qlik Sense', code: 'Ql', bg: '#d9f3e2', fg: '#10533a' },
  tb: { id: 'tb', key: 'tableau', name: 'Tableau', code: 'Tb', bg: '#ffe4c4', fg: '#8a3f00' },
  pb: { id: 'pb', key: 'powerbi', name: 'Power BI', code: 'PB', bg: '#fef3c7', fg: '#6f3d00' },
  lk: { id: 'lk', key: 'looker', name: 'Looker', code: 'Lk', bg: '#f0e0ff', fg: '#4a4493' },
  ts: { id: 'ts', key: 'thoughtspot', name: 'ThoughtSpot', code: 'TS', bg: '#ffe3e0', fg: '#7a1a14' },
  do: { id: 'do', key: 'domo', name: 'Domo', code: 'Do', bg: '#e9e9e9', fg: '#323232' },
  om: { id: 'om', key: 'omni', name: 'Omni', code: 'Om', bg: '#ececfe', fg: '#3a3ac8' },
  sg: { id: 'sg', key: 'sigma', name: 'Sigma', code: 'Sg', bg: '#ececfe', fg: '#2b2b9a' },
  qs: { id: 'qs', key: 'quicksight', name: 'Amazon QuickSight', code: 'QS', bg: '#ffe4c4', fg: '#b75400' },
  st: { id: 'st', key: 'streamlit', name: 'Streamlit', code: 'St', bg: '#ffe3e0', fg: '#7a1a14' },
  cg: { id: 'cg', key: 'cognos', name: 'IBM Cognos Analytics', code: 'Cg', bg: '#d9d9fd', fg: '#1c1c6b' },
  gd: { id: 'gd', key: 'gooddata', name: 'GoodData', code: 'GD', bg: '#d9f3e2', fg: '#176c49' },
  hx: { id: 'hx', key: 'hex', name: 'Hex', code: 'Hx', bg: '#f2f2f2', fg: '#1e1e1e' },
  mb: { id: 'mb', key: 'metabase', name: 'Metabase', code: 'Mb', bg: '#ececfe', fg: '#3a3ac8' },
  ms: { id: 'ms', key: 'microstrategy', name: 'Strategy (MicroStrategy)', code: 'MS', bg: '#ffe3e0', fg: '#b3261e' },
  md: { id: 'md', key: 'mode', name: 'Mode', code: 'Md', bg: '#d9f3e2', fg: '#10533a' },
  ss: { id: 'ss', key: 'sisense', name: 'Sisense', code: 'Ss', bg: '#fef3c7', fg: '#6f3d00' },
  sf: { id: 'sf', key: 'spotfire', name: 'Spotfire', code: 'Sf', bg: '#f0e0ff', fg: '#65269a' },
  fb: { id: 'fb', key: 'fabric', name: 'Microsoft Fabric', code: 'Fb', bg: '#d9f3e2', fg: '#176c49' },
};

export interface SourceDef {
  id: ToolId;
  /** What the read skill reads, shortened from the matrix. */
  input: string;
  conn: { label: string; hint: string };
}

export interface TargetDef {
  id: ToolId;
  output: string;
  converts: string;
}

/** The 17 tools with a read skill, most-used first. */
export const SOURCES: SourceDef[] = [
  { id: 'ql', input: 'Qlik Cloud tenant, or a .qvf', conn: { label: 'Qlik Cloud tenant', hint: 'Reads the load script, variables, set analysis, master items and sheets.' } },
  { id: 'tb', input: 'Tableau Cloud / Server, .twb or .twbx', conn: { label: 'Tableau site', hint: 'Reads workbooks with a personal access token, or through Tableau MCP.' } },
  { id: 'pb', input: 'Fabric workspace, .pbip, .pbit or .pbix', conn: { label: 'Fabric workspace', hint: 'You get a code to sign in with your Microsoft account.' } },
  { id: 'lk', input: 'LookML project with dashboards', conn: { label: 'Looker instance', hint: 'Looker MCP when wired in, else the Looker API, else LookML files.' } },
  { id: 'ts', input: 'TML export of models and Liveboards', conn: { label: 'ThoughtSpot cluster', hint: 'Exports models and Liveboards as TML.' } },
  { id: 'do', input: 'DataSets, Beast Modes, cards and pages', conn: { label: 'Domo instance', hint: 'The API client needs the data scope.' } },
  { id: 'qs', input: 'Analyses, datasets, calculated fields (AWS CLI)', conn: { label: 'AWS account', hint: 'Reads definitions with the AWS CLI.' } },
  { id: 'om', input: 'Model YAML and dashboards (read-only API)', conn: { label: 'Omni instance', hint: 'Reads the model and dashboards; never writes to the source.' } },
  { id: 'mb', input: 'Questions, models and dashboards', conn: { label: 'Metabase instance', hint: 'Reads MBQL and native SQL questions over the REST API.' } },
  { id: 'ms', input: 'Schema objects, metrics, dossiers', conn: { label: 'Strategy environment', hint: 'Reads attributes, facts, metrics and dossiers over REST.' } },
  { id: 'ss', input: 'ElastiCubes, dashboards, JAQL', conn: { label: 'Sisense instance', hint: 'Reads data models, widgets and JAQL formulas over REST.' } },
  { id: 'gd', input: 'Workspace LDM, MAQL metrics, dashboards', conn: { label: 'GoodData workspace', hint: 'Reads the logical data model, metrics and insights.' } },
  { id: 'cg', input: 'Data modules and report specifications', conn: { label: 'Cognos instance', hint: 'Reads data modules, report spec XML and the content store.' } },
  { id: 'sf', input: 'Analysis files: tables, expressions, visuals', conn: { label: 'Spotfire Server', hint: 'Reads the analysis manifest, data tables and filtering schemes.' } },
  { id: 'hx', input: 'Project export: SQL cells, charts, layout', conn: { label: 'Hex workspace', hint: 'Reads a project export file.' } },
  { id: 'md', input: 'Reports: SQL, charts, filters', conn: { label: 'Mode workspace', hint: 'Reads report queries and charts over the Mode API.' } },
  { id: 'st', input: 'App Python source, read statically', conn: { label: 'Folder or Git repo', hint: 'Reads queries, charts and widgets without running the app.' } },
];

/** The 6 tools with a write skill. */
export const TARGETS: TargetDef[] = [
  { id: 'pb', output: 'PBIP project: semantic model and report; publish to a workspace or Fabric', converts: 'data model → semantic model, calculations → DAX, sheets → PBIR report pages, security → RLS roles' },
  { id: 'sg', output: 'Data models and workbooks via the Sigma API', converts: 'data model → Sigma data model, calculations → Sigma formulas, pages → workbook pages with controls and RLS' },
  { id: 'tb', output: 'Workbook (.twb), optionally published', converts: 'relationships, calculations as LODs and table calcs, parameters, worksheets and dashboards' },
  { id: 'om', output: 'Views, topics and dashboards on a model branch', converts: 'tables → views, measures → Omni measures, pages → dashboards, published to a branch' },
  { id: 'qs', output: 'Datasets, analysis and dashboard via the AWS CLI', converts: 'data sources → datasets per fact table, calculations → calculated fields, pages → sheets' },
  { id: 'st', output: 'App: warehouse SQL and Altair charts', converts: 'each visual → warehouse SQL + Altair chart, filters → sidebar widgets, pages → app pages' },
];

export type Maturity = 'gold' | 'live' | 'foundation' | 'scaffold';

export const MATURITY_LABEL: Record<Maturity, string> = { gold: 'Gold', live: 'Live', foundation: 'Foundation', scaffold: 'Scaffold' };

/** The 97 routes and their maturity (gold > live > foundation > scaffold). Every route goes through the skills
 * hub: read-<source> → bi-summarizer → write-<target>, so any reader feeds any writer except a tool onto itself.
 * A route is as mature as the weaker of its reader and its writer. The backend checks this list against
 * BIM_Agents/capability-matrix.json (tests/test_api.py). */
export const PAIRS: Record<string, Maturity> = {
  'cg>om': 'foundation', 'cg>pb': 'live', 'cg>qs': 'live', 'cg>sg': 'live', 'cg>st': 'live', 'cg>tb': 'foundation',
  'do>om': 'foundation', 'do>pb': 'live', 'do>qs': 'live', 'do>sg': 'gold', 'do>st': 'live', 'do>tb': 'foundation',
  'gd>om': 'foundation', 'gd>pb': 'live', 'gd>qs': 'live', 'gd>sg': 'live', 'gd>st': 'live', 'gd>tb': 'foundation',
  'hx>om': 'foundation', 'hx>pb': 'live', 'hx>qs': 'live', 'hx>sg': 'live', 'hx>st': 'live', 'hx>tb': 'foundation',
  'lk>om': 'foundation', 'lk>pb': 'live', 'lk>qs': 'live', 'lk>sg': 'live', 'lk>st': 'live', 'lk>tb': 'foundation',
  'mb>om': 'foundation', 'mb>pb': 'live', 'mb>qs': 'live', 'mb>sg': 'live', 'mb>st': 'live', 'mb>tb': 'foundation',
  'md>om': 'foundation', 'md>pb': 'foundation', 'md>qs': 'foundation', 'md>sg': 'foundation', 'md>st': 'foundation', 'md>tb': 'foundation',
  'ms>om': 'foundation', 'ms>pb': 'live', 'ms>qs': 'live', 'ms>sg': 'live', 'ms>st': 'live', 'ms>tb': 'foundation',
  'om>pb': 'foundation', 'om>qs': 'foundation', 'om>sg': 'foundation', 'om>st': 'foundation', 'om>tb': 'foundation',
  'pb>om': 'foundation', 'pb>qs': 'live', 'pb>sg': 'live', 'pb>st': 'live', 'pb>tb': 'foundation',
  'ql>om': 'foundation', 'ql>pb': 'live', 'ql>qs': 'live', 'ql>sg': 'live', 'ql>st': 'live', 'ql>tb': 'foundation',
  'qs>om': 'foundation', 'qs>pb': 'foundation', 'qs>sg': 'foundation', 'qs>st': 'foundation', 'qs>tb': 'foundation',
  'sf>om': 'foundation', 'sf>pb': 'foundation', 'sf>qs': 'foundation', 'sf>sg': 'foundation', 'sf>st': 'foundation', 'sf>tb': 'foundation',
  'ss>om': 'foundation', 'ss>pb': 'live', 'ss>qs': 'live', 'ss>sg': 'live', 'ss>st': 'live', 'ss>tb': 'foundation',
  'st>om': 'foundation', 'st>pb': 'live', 'st>qs': 'live', 'st>sg': 'gold', 'st>tb': 'foundation',
  'tb>om': 'foundation', 'tb>pb': 'live', 'tb>qs': 'live', 'tb>sg': 'gold', 'tb>st': 'live',
  'ts>om': 'foundation', 'ts>pb': 'live', 'ts>qs': 'live', 'ts>sg': 'live', 'ts>st': 'live', 'ts>tb': 'foundation',
};

/** Fabric runs are Power BI writes. */
const writer = (to: ToolId): ToolId => (to === 'fb' ? 'pb' : to);

export function pairMaturity(from: ToolId, to: ToolId): Maturity | undefined {
  return PAIRS[`${from}>${writer(to)}`];
}

/** The skills that run this route through the hub, e.g. read-qlik → bi-summarizer → write-powerbi. */
export function pairSkill(from: ToolId, to: ToolId): string {
  return `read-${TOOLS[from].key} → bi-summarizer → write-${TOOLS[writer(to)].key}`;
}

/** A route is available when the source has a reader and the target a writer (and they differ). */
export function isRouteBlocked(from: ToolId, to: ToolId): boolean {
  return !pairMaturity(from, to);
}

export function routeLabel(from: ToolId, to: ToolId): string {
  return `${TOOLS[from].name} → ${TOOLS[to].name}`;
}
