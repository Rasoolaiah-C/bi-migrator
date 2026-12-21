import { Injectable, computed, inject, signal } from '@angular/core';
import { ActivityStore } from './activity.store';
import { Api } from './api.service';
import { SOURCES, TARGETS, TOOLS, ToolId } from './tools';

/**
 * Customize: what the migration and test agents can use.
 * Built-ins ship with the product: PalTech's skills (from the Any_to_Any_Accelerator Skills Export),
 * official vendor MCP servers, and PalTech's bim-* servers. They can be switched off, not removed.
 * Everything else is added by the user and can be edited or removed.
 * Sample data only; nothing is installed until the backend exists.
 */

export type ExtKind = 'skill' | 'mcp' | 'package' | 'utility';
export type Agent = 'Migration agent' | 'Test agent' | 'Assistant';
export type McpTransport = 'Local command' | 'Remote URL';
export type Ecosystem = 'Runtime' | 'CLI' | 'Python' | 'npm' | 'gem' | 'NuGet';
export type McpStatus = 'Ready' | 'Sign-in needed' | 'Not checked yet' | 'Planned';

export const AGENTS: Agent[] = ['Migration agent', 'Test agent', 'Assistant'];
export const STAGES = ['Every stage', 'BI summary', 'Pre-check', 'Semantic model', 'Visuals and pages', 'Validation', 'Publish'];
export const ROUTE_SCOPES = [
  'All routes',
  ...SOURCES.map((s) => `${TOOLS[s.id].name} → any target`),
  ...TARGETS.map((t) => `Any source → ${TOOLS[t.id].name}`),
];

export interface Extension {
  id: string;
  kind: ExtKind;
  name: string;
  description: string;
  builtIn: boolean;
  /** For built-ins made by a vendor (an official MCP server); PalTech's own have none. */
  vendor?: string;
  /** Short caveat shown as a tag: Preview, Qlik Cloud only, Add-on licence… */
  note?: string;
  enabled: boolean;
  usedBy: Agent[];
  /* skill */
  routes?: string;
  /** Folder in the Skills Export the skill comes from. */
  source?: string;
  instructions?: string;
  /* mcp */
  transport?: McpTransport;
  endpoint?: string;
  secrets?: string;
  tools?: number;
  status?: McpStatus;
  /* package */
  ecosystem?: Ecosystem;
  version?: string;
  /* utility */
  when?: 'Before' | 'After';
  stage?: string;
  command?: string;
  blocking?: boolean;
}

export const KIND_META: Record<ExtKind, { label: string; a: string; plural: string; icon: 'book' | 'plug' | 'package' | 'wrench'; lede: string }> = {
  skill: {
    label: 'skill', a: 'a', plural: 'Skills', icon: 'book',
    lede: 'What the agents follow: how to read each tool, write each target, and author Sigma. Built-ins come from the Skills Export; the agent loads the ones for the route.',
  },
  mcp: {
    label: 'MCP server', a: 'an', plural: 'MCP servers', icon: 'plug',
    lede: 'Tools the agents call. Official vendor servers come first; PalTech’s bim-* servers run the skills’ own scripts where no vendor server fits.',
  },
  package: {
    label: 'package', a: 'a', plural: 'Packages', icon: 'package',
    lede: 'Runtimes, CLIs and libraries installed into the agents’ sandbox on this computer. The skills’ scripts are Ruby, Python and Node.',
  },
  utility: {
    label: 'utility', a: 'a', plural: 'Utilities', icon: 'wrench',
    lede: 'Checks and scripts the pipeline runs before or after a stage: environment, gates, parity, lint, screenshots. A blocking utility stops the stage if it fails.',
  },
};

const B = (e: Omit<Extension, 'builtIn' | 'enabled'> & { enabled?: boolean }): Extension => ({ enabled: true, ...e, builtIn: true });
const U = (e: Omit<Extension, 'builtIn' | 'enabled'> & { enabled?: boolean }): Extension => ({ enabled: true, ...e, builtIn: false });

/* -------- Skills: one read skill per source, one write skill per target (Skills Export) -------- */

const READS: [ToolId, string][] = [
  ['ql', 'Load script (QVS), variables, set analysis, master items, sheets and objects, data connections.'],
  ['tb', 'Workbooks and published datasources: calculated fields, LODs, table calcs, parameters, filters, dashboards.'],
  ['pb', 'Semantic models (TMSL/TMDL), DAX, Power Query M, relationships, RLS, PBIR reports, bookmarks.'],
  ['lk', 'LookML project: models, views, explores, joins, measures; LookML and UDD dashboards; Looks.'],
  ['ts', 'TML: models and worksheets, formulas, Liveboards, Answers; instance inventory.'],
  ['do', 'DataSets with connector lineage, Beast Modes, cards and pages.'],
  ['qs', 'Analyses, dashboards, datasets, calculated fields, parameters, FilterGroups, sheets and visuals.'],
  ['om', 'Model YAML (views, topics, relationships, measures) and dashboards.'],
  ['mb', 'Questions (MBQL and native SQL), models, dashboards and collections.'],
  ['ms', 'Schema objects (attributes, facts, tables), metrics, filters, dossiers and reports.'],
  ['ss', 'ElastiCube and Live data models, dashboards and widgets, JAQL formulas.'],
  ['gd', 'Logical data model, MAQL metrics, insights and dashboards.'],
  ['cg', 'Data modules, report specification XML, content-store inventory.'],
  ['sf', 'Analysis manifest, data tables and model, expressions, visualizations, filtering schemes.'],
  ['hx', 'Project export: SQL cells, metric cells, explore charts, app layout.'],
  ['md', 'Reports: SQL queries, charts, filters, column samples.'],
  ['st', 'App Python source, read statically: queries, charts, widgets, pages.'],
];

const WRITES: [ToolId, string][] = [
  ['pb', 'PBIP project: semantic model (TMDL, M partitions, relationships, DAX) and PBIR report; optional Fabric publish; parity.'],
  ['sg', 'Data models and workbooks via the Sigma API: specs, layout, controls, RLS; read-back, parity and visual QA.'],
  ['tb', '.twb workbooks: datasources and relationships, calculated fields, LODs, parameters, dashboards; optional publish.'],
  ['om', 'Omni model (views, topics, relationships, measures) and dashboards; branch publish.'],
  ['qs', 'Datasets per fact table, calculated fields, sheets and visuals, parameters; AWS CLI deploy; parity.'],
  ['st', 'Streamlit app: warehouse SQL per visual, Altair charts, sidebar filters, multi-page layout; parity.'],
];

const SKILLS: Extension[] = [
  ...READS.map(([id, d], i) => B({
    id: `sr${i}`, kind: 'skill', name: `read-${TOOLS[id].key}`, description: `Read ${TOOLS[id].name}: ${d} Includes the ${TOOLS[id].key}-assessment.`,
    usedBy: ['Migration agent'], routes: `${TOOLS[id].name} → any target`, source: `read/read-${TOOLS[id].key}`,
  })),
  B({ id: 'sh0', kind: 'skill', name: 'bi-summarizer', description: 'The hub: turns any reader’s source extract into a plain-English, tool-neutral BI summary (tables, metrics with neutral formulas, pages, parity checks, gaps) that a person approves before anything is built.', usedBy: ['Migration agent'], routes: 'All routes', source: 'bi-summarizer' }),
  ...WRITES.map(([id, d], i) => B({
    id: `sw${i}`, kind: 'skill', name: `write-${TOOLS[id].key}`, description: `Write ${TOOLS[id].name}: ${d}`,
    usedBy: ['Migration agent', 'Test agent'], routes: `Any source → ${TOOLS[id].name}`, source: `write/write-${TOOLS[id].key}`,
  })),
  B({ id: 'sx1', kind: 'skill', name: 'domo-import-to-snowflake', description: 'Lands Domo API and upload DataSets in Snowflake so the target can read the same data.', usedBy: ['Migration agent'], routes: 'Domo → any target', source: 'read/read-domo/extract-to-warehouse/domo-import-to-snowflake' }),
  B({ id: 'sx2', kind: 'skill', name: 'powerbi-import-to-snowflake', description: 'Lands Import-mode Power BI data in Snowflake.', usedBy: ['Migration agent'], routes: 'Power BI → any target', source: 'read/read-powerbi/extract-to-warehouse/powerbi-import-to-snowflake' }),
  B({ id: 'sx3', kind: 'skill', name: 'tableau-vds-to-cdw', description: 'Lands Tableau extracts and VizQL Data Service data in Snowflake or Databricks.', usedBy: ['Migration agent'], routes: 'Tableau → any target', source: 'read/read-tableau/extract-to-warehouse/tableau-vds-to-cdw' }),
  ...['sigma-api', 'sigma-data-models', 'sigma-workbooks', 'sigma-plugin-authoring', 'custom-sql-to-data-model'].map((n, i) => B({
    id: `sa${i}`, kind: 'skill', name: n, description: 'Canonical Sigma authoring skill, used by write-sigma.',
    usedBy: ['Migration agent'], routes: 'Any source → Sigma', source: `write/write-sigma/authoring/${n}`,
  })),
  U({ id: 'sk-acme', kind: 'skill', name: 'Acme finance naming', description: 'Prefix finance measures with Fin_, use € formats, keep fiscal year starting in April.', usedBy: ['Migration agent'], routes: 'All routes', instructions: '- Prefix every finance measure with Fin_\n- Currency format: #,##0.00 €\n- Fiscal year starts 1 April' }),
];

/* -------- MCP servers: official vendor servers first, then PalTech's bim-* servers -------- */

const MCPS: Extension[] = [
  B({ id: 'mv1', kind: 'mcp', vendor: 'Microsoft', note: 'Preview', name: 'Power BI Modeling MCP', description: 'Reads and writes semantic-model metadata (tables, measures, relationships) in Desktop, PBIP or Fabric. Not report visuals.', usedBy: ['Migration agent'], transport: 'Local command', endpoint: 'powerbi-modeling-mcp', status: 'Ready' }),
  B({ id: 'mv2', kind: 'mcp', vendor: 'Microsoft', note: 'Preview', name: 'Power BI remote MCP', description: 'Runs DAX queries against published models, for number checks.', usedBy: ['Test agent'], transport: 'Remote URL', endpoint: 'https://api.fabric.microsoft.com/v1/mcp/powerbi', status: 'Sign-in needed' }),
  B({ id: 'mv3', kind: 'mcp', vendor: 'Tableau', name: 'Tableau MCP', description: 'Lists and reads workbooks, datasource metadata, view data and images; publishes workbooks in recent releases.', usedBy: ['Migration agent', 'Test agent'], transport: 'Local command', endpoint: 'tableau-mcp', status: 'Ready' }),
  B({ id: 'mv4', kind: 'mcp', vendor: 'Qlik', note: 'Qlik Cloud only', name: 'Qlik MCP Server', description: 'Discovery and queries on Qlik Cloud apps. Load scripts and set analysis still come from read-qlik.', usedBy: ['Migration agent', 'Test agent'], transport: 'Remote URL', endpoint: 'Qlik Cloud tenant · OAuth', status: 'Sign-in needed' }),
  B({ id: 'mv5', kind: 'mcp', vendor: 'Google', name: 'MCP Toolbox for Looker', description: 'LookML project files, explores, dashboards and queries. Works with customer-hosted Looker.', usedBy: ['Migration agent', 'Test agent'], transport: 'Local command', endpoint: 'toolbox --prebuilt=looker,looker-dev', status: 'Not checked yet' }),
  B({ id: 'mv6', kind: 'mcp', vendor: 'ThoughtSpot', note: 'Add-on licence', name: 'ThoughtSpot Agentic MCP', description: 'Questions and answers over ThoughtSpot models. TML export still comes from read-thoughtspot.', usedBy: ['Test agent'], transport: 'Remote URL', endpoint: 'https://agent.thoughtspot.app/mcp', status: 'Sign-in needed', enabled: false }),
  B({ id: 'mv7', kind: 'mcp', vendor: 'Omni', name: 'Omni MCP', description: 'Queries and model search with the signed-in user’s permissions.', usedBy: ['Test agent'], transport: 'Remote URL', endpoint: 'https://callbacks.omniapp.co/callback/mcp', status: 'Sign-in needed' }),
  B({ id: 'mv8', kind: 'mcp', vendor: 'Sigma', name: 'Sigma MCP', description: 'Search, describe and query connections, tables and workbooks; create workbooks. Used heavily by write-sigma.', usedBy: ['Migration agent', 'Test agent'], transport: 'Remote URL', endpoint: 'URL from your Sigma profile', secrets: 'Access token (mcp:access)', status: 'Ready' }),
  B({ id: 'mv9', kind: 'mcp', vendor: 'Sigma', name: 'Sigma Docs MCP', description: 'Searches Sigma’s documentation and API endpoints. No sign-in.', usedBy: ['Migration agent'], transport: 'Remote URL', endpoint: 'Sigma documentation MCP', status: 'Ready' }),
  B({ id: 'mv10', kind: 'mcp', vendor: 'AWS Labs', name: 'AWS API MCP Server', description: 'Runs AWS CLI calls, used for QuickSight (QuickSight has no MCP server of its own).', usedBy: ['Migration agent', 'Test agent'], transport: 'Local command', endpoint: 'uvx awslabs.aws-api-mcp-server', status: 'Not checked yet' }),
  B({ id: 'mv11', kind: 'mcp', vendor: 'Metabase', note: 'v0.60+', name: 'Metabase MCP', description: 'Built into Metabase: questions, models and dashboards, read and write.', usedBy: ['Migration agent', 'Test agent'], transport: 'Remote URL', endpoint: 'https://<instance>/api/metabase-mcp', status: 'Not checked yet', enabled: false }),
  B({ id: 'mv12', kind: 'mcp', vendor: 'Strategy', name: 'Strategy MCP', description: 'Queries over Strategy agents and Mosaic models.', usedBy: ['Test agent'], transport: 'Remote URL', endpoint: 'Strategy environment · admin enables', status: 'Not checked yet', enabled: false }),
  B({ id: 'mv13', kind: 'mcp', vendor: 'Sisense', note: '2026.3.1+', name: 'Sisense MCP', description: 'Queries with existing Sisense sign-in.', usedBy: ['Test agent'], transport: 'Remote URL', endpoint: 'Sisense instance · OAuth', status: 'Not checked yet', enabled: false }),
  B({ id: 'mv14', kind: 'mcp', vendor: 'GoodData', note: 'Experimental', name: 'GoodData MCP', description: 'Logical data model, metrics and insights.', usedBy: ['Migration agent', 'Test agent'], transport: 'Remote URL', endpoint: 'GoodData organisation', status: 'Not checked yet', enabled: false }),
  B({ id: 'mv15', kind: 'mcp', vendor: 'Hex', note: 'Team or Enterprise', name: 'Hex MCP', description: 'Projects and questions over Hex.', usedBy: ['Test agent'], transport: 'Remote URL', endpoint: 'https://app.hex.tech/mcp', status: 'Not checked yet', enabled: false }),
  B({ id: 'mv16', kind: 'mcp', vendor: 'Domo', note: 'Setup to confirm', name: 'Domo MCP', description: 'Announced March 2026; setup steps not published yet. read-domo uses the REST API meanwhile.', usedBy: ['Test agent'], transport: 'Remote URL', endpoint: 'Domo instance', status: 'Not checked yet', enabled: false }),
  B({ id: 'mv17', kind: 'mcp', vendor: 'Snowflake', name: 'Snowflake-managed MCP', description: 'Governed queries for number checks, distinct values and row counts.', usedBy: ['Migration agent', 'Test agent'], transport: 'Remote URL', endpoint: 'Snowflake account MCP server object', status: 'Ready' }),
  B({ id: 'mv18', kind: 'mcp', vendor: 'Databricks', note: 'Preview', name: 'Databricks managed MCP', description: 'Databricks SQL and Unity Catalog, for number checks.', usedBy: ['Test agent'], transport: 'Remote URL', endpoint: 'Databricks workspace', status: 'Not checked yet', enabled: false }),
  B({ id: 'mv19', kind: 'mcp', vendor: 'Microsoft', name: 'Playwright MCP', description: 'Drives a browser for the test agent: open both reports, make selections, take screenshots.', usedBy: ['Test agent'], transport: 'Local command', endpoint: 'npx @playwright/mcp', status: 'Ready' }),
  B({ id: 'mp0', kind: 'mcp', name: 'sigma-data-model', description: 'Existing converter MCP from the Accelerator: convert_qlik/lookml/sql/thoughtspot/powerbi/quicksight_to_sigma, parse_lookml, diagnose_sigma_save_error. Sigma routes only.', usedBy: ['Migration agent'], transport: 'Local command', endpoint: 'sigma-data-model', status: 'Ready' }),
  B({ id: 'mp1', kind: 'mcp', name: 'bim-read', description: 'Reads the source report you upload for the Analysis and Scope tabs, using read-qlik’s own parsers in BIM_Agents. Qlik Sense exports today; the other readers run through the agent.', usedBy: ['Migration agent'], transport: 'Local command', endpoint: 'bim-mcp read', status: 'Ready', note: 'Qlik exports' }),
  B({ id: 'mp3', kind: 'mcp', name: 'bim-write', description: 'Typed build and publish tools for the 6 writers, for agents that prefer a tool call to the writers’ scripts.', usedBy: ['Migration agent'], transport: 'Local command', endpoint: 'bim-mcp write', status: 'Planned' }),
  B({ id: 'mp4', kind: 'mcp', name: 'bim-verify', description: 'Checks each hand-off against BIM_Agents’ contracts: the source extract, the BI summary (schema, nothing silently lost), the build plan, the write report and its parity results, and the gap sign-offs.', usedBy: ['Migration agent', 'Test agent'], transport: 'Local command', endpoint: 'bim-mcp verify', status: 'Ready', note: 'Hub contracts' }),
  U({ id: 'mc-acme', kind: 'mcp', name: 'Acme data catalog', description: 'Looks up certified table owners and business definitions.', usedBy: ['Migration agent'], transport: 'Remote URL', endpoint: 'https://catalog.acme.internal/mcp', status: 'Not checked yet', secrets: 'Authorization' }),
];

/* -------- Packages: what the skills' scripts need -------- */

const PACKAGES: Extension[] = [
  B({ id: 'pk1', kind: 'package', name: 'Ruby + Bundler', description: 'Most Sigma and gate scripts are Ruby.', usedBy: ['Migration agent'], ecosystem: 'Runtime', version: '3.x' }),
  B({ id: 'pk2', kind: 'package', name: 'Python + uv', description: 'Assessments, discovery and parity scripts.', usedBy: ['Migration agent', 'Test agent'], ecosystem: 'Runtime', version: '3.11' }),
  B({ id: 'pk3', kind: 'package', name: 'Node.js', description: 'The writers’ builders (PbiKit, QsKit, appgen) and the readers’ parsers.', usedBy: ['Migration agent'], ecosystem: 'Runtime', version: '22' }),
  B({ id: 'pk4', kind: 'package', name: 'AWS CLI', description: 'QuickSight read and deploy.', usedBy: ['Migration agent'], ecosystem: 'CLI', version: '2.x' }),
  B({ id: 'pk5', kind: 'package', name: 'qlik-cli and corectl', description: 'Qlik Cloud and engine access for read-qlik.', usedBy: ['Migration agent'], ecosystem: 'CLI', version: 'latest' }),
  B({ id: 'pk6', kind: 'package', name: 'Fabric CLI (fab)', description: 'Publish to Microsoft Fabric workspaces.', usedBy: ['Migration agent'], ecosystem: 'CLI', version: 'latest' }),
  B({ id: 'pk7', kind: 'package', name: 'Snowflake CLI', description: 'Warehouse landing and parity (snow sql).', usedBy: ['Migration agent', 'Test agent'], ecosystem: 'CLI', version: 'latest' }),
  B({ id: 'pk8', kind: 'package', name: '@playwright/test + Chromium', description: 'Runs the test agent’s scripts and screenshots.', usedBy: ['Test agent'], ecosystem: 'npm', version: 'latest' }),
  B({ id: 'pk9', kind: 'package', name: 'duckdb', description: 'Local parity when no warehouse is reachable.', usedBy: ['Test agent'], ecosystem: 'Python', version: 'latest' }),
  B({ id: 'pk10', kind: 'package', name: 'mstrio', description: 'Strategy (MicroStrategy) REST client for read-microstrategy.', usedBy: ['Migration agent'], ecosystem: 'Python', version: 'latest' }),
  B({ id: 'pk11', kind: 'package', name: 'gooddata-sdk', description: 'GoodData client for read-gooddata.', usedBy: ['Migration agent'], ecosystem: 'Python', version: 'latest' }),
  B({ id: 'pk12', kind: 'package', name: 'altair', description: 'Charts for the Streamlit target.', usedBy: ['Migration agent'], ecosystem: 'Python', version: '5.x' }),
  U({ id: 'pk-acme', kind: 'package', name: 'acme-fiscal-calendar', description: 'Acme’s fiscal calendar table, used when a model needs one.', usedBy: ['Migration agent'], ecosystem: 'Python', version: '2.1.0' }),
];

/* -------- Utilities: checks and scripts that run around each stage -------- */

const UTILITIES: Extension[] = [
  B({ id: 'ut1', kind: 'utility', name: 'Environment doctor', description: 'Checks the runtimes the skills need (Node.js, Python, Ruby) and that BIM_Agents is in place.', usedBy: ['Migration agent'], when: 'Before', stage: 'Pre-check', command: 'bim doctor --route {pair}', blocking: true }),
  B({ id: 'ut2', kind: 'utility', name: 'Warehouse check', description: 'Confirms the target can see the same tables and anchor values (verify-warehouse, verify-anchors).', usedBy: ['Migration agent'], when: 'After', stage: 'Pre-check', command: 'bim-verify verify_warehouse', blocking: true }),
  B({ id: 'ut12', kind: 'utility', name: 'Source extract check', description: 'The reader wrote 01-read/source-extract.json and it follows contracts/source-extract.schema.json.', usedBy: ['Migration agent'], when: 'After', stage: 'Pre-check', command: 'bim-verify check_extract', blocking: true }),
  B({ id: 'ut3', kind: 'utility', name: 'Summary check', description: 'The BI summary follows contracts/bi-summary.schema.json, nothing from the extract is silently lost, and every unresolved item has a gap.', usedBy: ['Migration agent'], when: 'After', stage: 'BI summary', command: 'bim-verify check_summary', blocking: true }),
  B({ id: 'ut4', kind: 'utility', name: 'Format DAX', description: 'Formats every measure the model stage wrote (daxfmt).', usedBy: ['Migration agent'], when: 'After', stage: 'Semantic model', command: 'bim daxfmt ./model', blocking: false }),
  B({ id: 'ut13', kind: 'utility', name: 'Build plan check', description: 'build-plan.md maps every summary item to a target construct, and the build folder has files.', usedBy: ['Migration agent'], when: 'After', stage: 'Visuals and pages', command: 'bim-verify check_plan', blocking: true }),
  B({ id: 'ut5', kind: 'utility', name: 'Layout and control lint', description: 'Flags overlapping visuals and broken controls (layout_lint, control_lint, preflight_lint).', usedBy: ['Migration agent'], when: 'After', stage: 'Visuals and pages', command: 'bim-verify lint_layout lint_controls', blocking: false }),
  B({ id: 'ut6', kind: 'utility', name: 'Screenshots and look-alike', description: 'Exports a PNG of each page in both tools and scores how alike they are.', usedBy: ['Test agent'], when: 'After', stage: 'Visuals and pages', command: 'bim-verify export_png compare_images', blocking: false }),
  B({ id: 'ut7', kind: 'utility', name: 'Parity gate', description: 'Every parity check in the write report passes, or a person signed off why not (not run, or a difference).', usedBy: ['Migration agent'], when: 'After', stage: 'Validation', command: 'bim-verify check_parity', blocking: true }),
  B({ id: 'ut8', kind: 'utility', name: 'Gaps reviewed gate', description: 'Publishing waits until a person has a decision on every gap in the summary and the write report.', usedBy: ['Migration agent'], when: 'Before', stage: 'Publish', command: 'bim-verify assert_gaps_reviewed', blocking: true }),
  B({ id: 'ut9', kind: 'utility', name: 'Gap escalation', description: 'Turns anything that can’t be converted into an item on Changes required (escalate-gap).', usedBy: ['Migration agent'], when: 'After', stage: 'Every stage', command: 'bim escalate-gaps', blocking: false }),
  B({ id: 'ut10', kind: 'utility', name: 'Evidence ledger', description: 'Records what each stage checked and why, for the report and the activity log.', usedBy: ['Migration agent', 'Test agent'], when: 'After', stage: 'Every stage', command: 'bim ledger', blocking: false }),
  B({ id: 'ut11', kind: 'utility', name: 'Write migration notes', description: 'Writes Changes required and what was converted to a Markdown file.', usedBy: ['Migration agent'], when: 'After', stage: 'Publish', command: 'bim notes --out ./notes.md', blocking: false }),
  U({ id: 'ut-acme', kind: 'utility', name: 'Post summary to Teams', description: 'Posts the validation result to the bi-migrations channel.', usedBy: ['Migration agent'], when: 'After', stage: 'Validation', command: 'python scripts/post_teams.py --channel bi-migrations', blocking: false }),
];

const INITIAL: Extension[] = [...SKILLS, ...MCPS, ...PACKAGES, ...UTILITIES];

@Injectable({ providedIn: 'root' })
export class CustomizeStore {
  private readonly api = inject(Api);
  readonly items = signal<Extension[]>(INITIAL);
  private seq = 100;

  constructor() {
    this.api.whenReady().then((on) => { if (on) void this.reload(); });
  }

  async reload(): Promise<void> {
    try {
      this.items.set(await this.api.get<Extension[]>('/extensions'));
    } catch {
      /* keep what is shown */
    }
  }

  readonly counts = computed(() => {
    const c: Record<ExtKind, { total: number; on: number }> = { skill: { total: 0, on: 0 }, mcp: { total: 0, on: 0 }, package: { total: 0, on: 0 }, utility: { total: 0, on: 0 } };
    for (const i of this.items()) {
      c[i.kind].total++;
      if (i.enabled) c[i.kind].on++;
    }
    return c;
  });

  private readonly activity = inject(ActivityStore);

  /** Starts (or connects to) a saved MCP server and lists its tools; the backend saves the result as its status. */
  async check(id: string): Promise<{ status?: string; checkDetail: string } | null> {
    if (!this.api.online()) return null;
    const x = await this.api.post<Extension & { checkDetail: string }>(`/extensions/${encodeURIComponent(id)}/check`, {});
    this.items.update((l) => l.map((i) => (i.id === id ? { ...i, ...x } : i)));
    this.activity.reload();
    return x;
  }

  async setEnabled(id: string, enabled: boolean): Promise<void> {
    const x = this.items().find((i) => i.id === id);
    this.items.update((l) => l.map((i) => (i.id === id ? { ...i, enabled } : i)));
    if (this.api.online()) {
      try {
        await this.api.patch(`/extensions/${encodeURIComponent(id)}/enabled`, { enabled });
        this.activity.reload();
      } catch (e) {
        this.items.update((l) => l.map((i) => (i.id === id ? { ...i, enabled: !enabled } : i)));
        throw e;
      }
      return;
    }
    if (x) this.activity.log({ type: 'setup', text: `turned ${enabled ? 'on' : 'off'} the ${KIND_META[x.kind].label} “${x.name}”` });
  }

  /** `secretLines` (NAME=value, MCP only) go to the backend encrypted; only the names come back. */
  async save(ext: Extension, secretLines = ''): Promise<void> {
    const isEdit = this.items().some((i) => i.id === ext.id);
    if (this.api.online()) {
      const { id, builtIn, enabled, status, tools, vendor, note, source, secrets, ...fields } = ext;
      const body = { ...fields, ...(secretLines.trim() ? { secrets: secretLines } : {}) };
      const saved = isEdit
        ? await this.api.put<Extension>(`/extensions/${encodeURIComponent(id)}`, body)
        : await this.api.post<Extension>('/extensions', body);
      this.items.update((l) => (isEdit ? l.map((i) => (i.id === ext.id ? saved : i)) : [...l, saved]));
      this.activity.reload();
      return;
    }
    this.items.update((l) => (isEdit ? l.map((i) => (i.id === ext.id ? ext : i)) : [...l, { ...ext, id: `x${this.seq++}` }]));
    this.activity.log({ type: 'setup', text: `${isEdit ? 'edited' : 'added'} the ${KIND_META[ext.kind].label} “${ext.name}”` });
  }

  /** Only the user's own additions can be removed. */
  async remove(id: string): Promise<void> {
    const x = this.items().find((i) => i.id === id && !i.builtIn);
    if (this.api.online()) {
      await this.api.delete(`/extensions/${encodeURIComponent(id)}`);
      this.items.update((l) => l.filter((i) => i.id !== id));
      this.activity.reload();
      return;
    }
    this.items.update((l) => l.filter((i) => i.id !== id || i.builtIn));
    if (x) this.activity.log({ type: 'setup', text: `removed the ${KIND_META[x.kind].label} “${x.name}”` });
  }
}