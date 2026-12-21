# BI Migrator — skills, MCP servers and reusable tools

Plan for running the **Skills Export** (Any_to_Any_Accelerator) inside the t2p-style architecture:
Electron → Angular SPA → FastAPI → orchestrator/runqueue → SQLite, with agents run through the
Claude Code CLI (`claude -p --mcp-config …`). Researched 2026-11-26.

> **Status 9-Dec-2026:** this is the original research plan, kept for its MCP and tool design.
> Scope has changed since: **Sigma is removed** (5 targets, 80 routes), the 5 Sigma authoring
> skills and the `sigma-data-model` MCP are gone, and every source is read by its own direct
> reader in `BIM_Agents/compile/` (see `../HANDOVER.md`). Sigma rows below are history only.

## 1. What the skills give us

| | Count | Notes |
|---|---|---|
| Read skills | 17 | `read-<tool>`: assessment, discovery, auth, parsers, fixtures |
| Write skills | 6 | Power BI, Sigma, Tableau, Omni, QuickSight, Streamlit |
| Pair converters | 38 | Split into read/write halves. Maturity: gold > live > foundation > scaffold |
| Extract-to-warehouse | 3 | `domo-import-to-snowflake`, `powerbi-import-to-snowflake`, `tableau-vds-to-cdw` |
| Sigma authoring skills | 5 | `sigma-api`, `sigma-data-models`, `sigma-workbooks`, `sigma-plugin-authoring`, `custom-sql-to-data-model` |
| Runtimes | 4 | Ruby (1,500 files), Python 3.11 (688), Node 18–22 `.mjs` (513), shell + PowerShell |

Pairs by target: **Power BI 15** (all *foundation*), **Sigma 17** (3 *gold*, most *live*),
QuickSight 2, Streamlit 2, Omni 1, Tableau 1. The routes we cared most about (→ Power BI) are the
least mature; Sigma is the reference implementation.

The skills already follow the order of preference this plan formalises, e.g. Looker:
"Looker MCP (when wired in) → Looker REST API → LookML files offline". They also already use one
**custom converter MCP** (`sigma-data-model`: `convert_qlik_to_sigma`, `convert_lookml_to_sigma`,
`parse_lookml`, `diagnose_sigma_save_error` …), with the converter vendored locally as the
default and the MCP as fallback.

## 2. Ground rules

1. **Skill = guidance, MCP tool = action, utility = backend-only.**
   - A *skill* (SKILL.md + refs) tells the agent when and how.
   - An *MCP tool* is one deterministic step with typed input and a JSON result: parse, translate,
     build, publish, check.
   - A *utility* runs in the backend and is never handed to the agent: secrets, tokens, gates,
     environment checks.
2. **Order of preference for every action:** official vendor MCP → our custom MCP (wrapping the
   skill's script) → REST / CLI / file fallback inside that custom tool.
3. **Vendor MCPs are mostly for querying, not migrating.** Most expose search, describe and query
   under the signed-in user's permissions. Use them for discovery, parity queries and (where
   offered) publishing. Extraction of full metadata and authoring stay custom unless a server's
   tool list proves otherwise.
4. **Never hard-code vendor tool names.** They change between releases (Tableau's publish tool has
   had three names). Discover them with `tools/list` at start-up and map by capability.
5. **Tokens never reach the agent.** `get-token`, `refresh-token`, `browser-login` become a backend
   token broker; MCP servers receive credentials through environment variables set by the backend.

## 3. Existing MCP servers, platform by platform

| Platform | Official MCP (status) | Use it for | Gaps → custom |
|---|---|---|---|
| **Power BI / Fabric** | Power BI **Modeling MCP** (local, preview); **remote Power BI MCP** at `api.fabric.microsoft.com/v1/mcp/powerbi` (preview) | Modeling: read and write semantic-model metadata (tables, measures, relationships) in Desktop, PBIP or Fabric. Remote: DAX queries for parity | Report visuals (PBIR) are not covered → `bim-write powerbi_build_report` |
| **Tableau** | `tableau-mcp` (official, Salesforce) | Read: list/get workbooks, datasource metadata, view data, view image. Write: publish workbook (recent releases, tool name varies) | Parsing `.twb` internals (calcs, LODs, zones) → `bim-read tableau_*` |
| **Qlik** | Qlik MCP Server (GA Feb 2026, Qlik Cloud only, 70+ tools) | Discovery and queries on Qlik Cloud | Qlik Sense Enterprise on Windows not covered; load script, set analysis, sheet objects → `bim-read qlik_*` |
| **Looker** | Looker-managed MCP (preview, Google Cloud core) or **MCP Toolbox** `--prebuilt=looker,looker-dev` (self-hosted, on-prem OK) | LookML project files, explores, dashboards, queries | Mostly covered; LookML parse → `bim-read looker_parse_lookml` |
| **ThoughtSpot** | Agentic MCP Server (hosted, OAuth 2.1; stdio package available) | Questions and answers over models | TML export/import not confirmed → `bim-read thoughtspot_*` |
| **Omni** | Hosted MCP (`callbacks.omniapp.co/callback/mcp`, OAuth) | Queries, model and topic search, docs | Model YAML write and branch publish → `bim-write omni_*` |
| **Sigma** | Hosted Sigma MCP (token with `mcp:access`) + Sigma Docs MCP; skills also use the **`sigma-data-model` converter MCP** | `begin_session`, `search`, `describe`, `query`, `create_workbook`; docs lookup | Data-model and workbook spec builders → `bim-write sigma_*` (wrap existing) |
| **Domo** | Official MCP (announced Mar 2026; setup docs not found) | Dataset queries once confirmed | Beast Modes, cards, pages → `bim-read domo_*` (the skills use REST) |
| **QuickSight** | None of its own; AWS **API MCP Server** (awslabs, generic AWS CLI) | Any `aws quicksight …` call | Typed read/deploy → `bim-read/write quicksight_*` |
| **Metabase** | Built-in MCP at `/api/metabase-mcp` (v0.60+, OAuth, read/write) | Questions, models, dashboards | MBQL → SQL translation → `bim-convert` |
| **Strategy (MicroStrategy)** | Official MCP for agents and Mosaic models | Queries | Schema objects, metrics, dossiers → `bim-read microstrategy_*` |
| **Sisense** | Official hosted MCP (2026.3.1+, OAuth 2.1) | Queries | ElastiCube, widgets, JAQL → `bim-read sisense_*` |
| **GoodData** | Official MCP (experimental, 24 tools) | LDM, metrics, insights | MAQL → target translation → `bim-convert` |
| **Hex** | Official hosted MCP (`app.hex.tech/mcp`, Team/Enterprise) | Projects, questions | Project export parsing → `bim-read hex_*` |
| **Cognos** | Reported built into Cognos Analytics 12.2 Premium (unconfirmed) | Verify before relying on it | Report spec XML, data modules → `bim-read cognos_*` |
| **Spotfire, Mode** | None found | — | Fully custom: `bim-read spotfire_*`, `mode_*` |
| **Streamlit** | Not applicable (files) | — | Static parse and app build → `bim-read/write streamlit_*` |
| **Warehouses** | Snowflake-managed MCP (governed), Databricks managed MCP (preview), BigQuery via MCP Toolbox | Parity queries, distinct values, row counts | — |
| **Browser** | Playwright MCP (Microsoft) | Test agent: open both reports, select, screenshot | Image comparison → `bim-verify` |

## 4. Custom MCP servers (built from the skills)

Four local stdio servers, grouped by job rather than by platform, so adding a platform adds tools
and not processes. Each is a thin **Python (FastMCP) host** that:

- builds its tool list from each skill's `MANIFEST.json` and `capability-matrix.json`;
- runs the skill's own Ruby / Python / Node script as a subprocess in a pinned runtime;
- takes typed input, returns JSON, and writes large outputs as **Artifacts** (paths), not blobs;
- gets credentials only from environment variables set by the backend's token broker.

| Server | Backed by | Tools (examples) |
|---|---|---|
| **`bim-read`** | `read-<tool>/assessment`, `components/*` source halves, `extract-to-warehouse` | `<tool>_assess` (readiness and complexity score → **Analysis tab**), `<tool>_discover`, `<tool>_extract` (model, expressions, layout → JSON), `<tool>_extract_to_warehouse`, `<tool>_screenshot` |
| **`bim-convert`** | Parse-and-translate modules (`converter/<source>.mjs`, `scripts/lib/<source>.mjs`); generalises today's `sigma-data-model` MCP | `list_pairs` (with maturity), `translate_expressions(source, target, items)`, `convert_model(source, target)`, `diagnose_save_error(target, error)` |
| **`bim-write`** | `write-<tool>/components/*` target halves, Sigma `authoring/` | `powerbi_build_pbip`, `powerbi_build_report`, `powerbi_publish_fabric`, `tableau_build_twb`, `tableau_publish`, `sigma_create_data_model`, `sigma_create_workbook`, `omni_push_branch`, `quicksight_deploy`, `streamlit_build_app` |
| **`bim-verify`** | The shared gate, parity and lint scripts (section 5) | `parity_check`, `assert_outputs`, `assert_gaps_reviewed`, `lint_layout`, `lint_controls`, `lint_preflight`, `verify_warehouse`, `verify_anchors`, `export_png`, `compare_images` |

Where a vendor MCP covers a step, the custom tool calls it first and falls back to the script, so
the agent always sees one tool per capability.

## 5. Reusable tools and utilities

Today these are vendored into every component. The counts are copies in the export.

| Utility | Today | Becomes | Shows up in the app |
|---|---|---|---|
| **Environment doctor** | `doctor.{sh,ps1,rb,py}` ×24, `bootstrap.{sh,ps1}` ×24, `assert-doctor-ran` ×23 | Backend `system` probes (one implementation) | Settings → This computer; Connect tab |
| **Token broker** | `get-token` ×21, `refresh-token` ×21, `browser-login` ×21 | Backend utility; credentials encrypted in `DataSource` | Connections (check / sign in) |
| **Parity engine** | `parity.mjs` ×42, `assert-parity` ×21 | `bim-verify parity_check` + warehouse adapters | Report → Check the numbers; Validation stage |
| **Stage gates** | `assert-outputs` ×21, `assert-gaps-reviewed` ×21, `assert-phase6-ran`, `node_gates` ×21 | Orchestrator gate runner; each stage declares its gates | Pipeline review gate ("3 issues") |
| **Gap escalation** | `escalate-gap.py` ×17 | Writes a `ChangeItem` | Changes required |
| **Evidence ledger** | `evidence_ledger.rb` ×15 | Writes `ActivityEvent` + `Artifact` | Activity; Report |
| **Linters** | `layout_lint`, `control_lint`, `preflight_lint` ×16–17 | `bim-verify lint_*` | Visuals and pages gate |
| **Warehouse checks** | `verify-warehouse` ×16, `verify-anchors` ×16, `anchor_values` ×16 | `bim-verify verify_*` | Pre-check, Validation |
| **Screenshots** | `sigma-export-png` ×16 + per-tool screenshot scripts | `bim-read <tool>_screenshot`, `bim-verify export_png`, `compare_images` | Report → Does it look the same?; Tests |
| **Power BI libs** | `pbip.mjs` ×18, `daxfmt` ×20, `daxparse` ×17, `mquery` ×16, `fabric.mjs` ×19 | One shared Node package used by `bim-write` and `bim-convert` | — |
| **Sigma REST client** | `sigma_rest.{rb,py}` ×18–19 | One package per runtime | — |
| **Model picker** | `find-or-pick-dm.rb` ×17 | `bim-write sigma_find_or_pick_dm` | Pipeline agent chat |
| **Migration driver** | `migrate.mjs` ×21, `migrate-<tool>.rb` | Replaced by the orchestrator; kept as CLI for CI | — |

**Biggest single improvement: de-vendor `shared/`.** Publish it as versioned packages (one npm,
one gem, one pip). This turns 42 copies of `parity.mjs` into one, and retires `sync-shared.rb`.

## 6. Packages and runtimes (Customize → Packages, built in)

Ruby 3.x + Bundler · Python 3.11 + uv · Node 22 · AWS CLI v2 · `qlik-cli` / `corectl` ·
Microsoft Fabric CLI (`fab`) · Snowflake CLI (`snow sql`) · Playwright with Chromium ·
Power BI Desktop (for the Modeling MCP) · DuckDB (local parity) · `mstrio` · `gooddata-sdk`.
All are pinned per release, installed into an app-managed sandbox, and checked by the doctor.

## 7. How it plugs into the t2p architecture

- **`platforms` API**: built from `capability-matrix.json`. New migration shows 17 sources and 6
  targets (Fabric as a Power BI publish option), each pair with its maturity, and greys out the 59
  pairs with no converter yet.
- **Orchestrator**: each stage lists the MCP tools it may call and the gates it must pass.
  - Pre-check: doctor, `verify_warehouse`.
  - Semantic model: `bim-read` → `bim-convert` → `bim-write` model tools.
  - Visuals and pages: report builders, `lint_*`, screenshots.
  - Validation: `parity_check`, `compare_images`.
  - Publish: vendor publish tool or `bim-write *_publish`.
- **Claude Code CLI**: launched per stage with `--mcp-config` built from the `Extension` table
  (vendor + `bim-*` servers that are switched on) and the skills folder for the route. Model and
  step limit come from Settings.
- **Customize**: built-ins are exactly what this document lists; teams add their own skills, MCP
  servers, packages and utilities on top.

## 8. Phases

1. **Wire what exists.** Vendor MCPs for Power BI, Tableau, Looker, Sigma, warehouses and
   Playwright. `bim-verify` (parity, gates, lint), because every route needs it. Doctor and token
   broker in the backend.
2. **Wrap the routes we sell first.** `bim-read` + `bim-convert` + `bim-write` for Qlik → Power BI
   and Tableau → Power BI (both *foundation*), using the *gold* Sigma pairs as the quality bar.
3. **De-vendor `shared/`** into packages; CI runs each converter's fixtures through the MCP tools.
4. **Move towards one IR.** Refactor read halves to emit a common model/visual IR, so a new
   pair needs only an expression translator rather than a full converter (the README already
   suggests the read halves as "the starting point for refactoring into standalone libraries").

## 9. Risks to settle

- **Data leaving the computer:** hosted vendor MCPs and the agents send what they read to the
  vendor and to Anthropic. This conflicts with the rail's "nothing is sent until you publish".
- **Preview status:** Power BI remote/Modeling MCP, Looker-managed MCP, Databricks managed MCP and
  GoodData MCP are preview or experimental; keep the script fallback for each.
- **Version drift:** Sisense needs 2026.3.1+, Metabase v0.60+, Qlik MCP is Cloud-only.
- **Licensing:** ThoughtSpot MCP is an add-on (Enterprise/Embedded); Hex MCP needs Team/Enterprise.

## Sources

- Qlik: [Qlik MCP server help](https://help.qlik.com/en-us/cloud-services/Subsystems/Hub/Content/Sense_Hub/QlikMCP/Qlik-MCP-server.htm), [GA press release](https://www.qlik.com/us/news/company/press-room/press-releases/qlik-brings-agentic-analytics-to-general-availability-and-launches-mcp-server-for-third-party-assistants)
- ThoughtSpot: [MCP integration docs](https://developers.thoughtspot.com/docs/mcp-integration), [Agentic MCP Server](https://www.thoughtspot.com/blog/introducing-agentic-mcp-server)
- Omni: [MCP docs](https://docs.omni.co/ai/mcp), [tools](https://docs.omni.co/ai/mcp/tools)
- Domo: [press release](https://domo-webflow.domo.com/news/press/domo-launches-ai-agent-builder-and-mcp-serve)
- Looker: [Looker-managed MCP](https://docs.cloud.google.com/looker/docs/mcp), [MCP Toolbox](https://docs.cloud.google.com/looker/docs/connect-ide-to-looker-using-mcp-toolbox)
- QuickSight / AWS: [awslabs/mcp](https://github.com/awslabs/mcp), [Amazon Quick MCP integration](https://docs.aws.amazon.com/quick/latest/userguide/mcp-integration.html)
- Sigma: [Sigma MCP server](https://help.sigmacomputing.com/docs/use-sigma-mcp-server), [Docs MCP](https://help.sigmacomputing.com/docs/use-the-sigma-documentation-mcp-server)
- Tableau: [tableau-mcp docs](https://tableau.github.io/tableau-mcp/docs/intro), [releases](https://github.com/tableau/tableau-mcp/releases)
- Power BI: [MCP servers overview](https://learn.microsoft.com/en-us/power-BI/developer/mcp/mcp-servers-overview), [remote server](https://learn.microsoft.com/en-us/power-bi/developer/mcp/remote-mcp-server-get-started), [Modeling MCP](https://github.com/microsoft/powerbi-modeling-mcp)
- Snowflake: [Snowflake-managed MCP](https://docs.snowflake.com/en/user-guide/snowflake-cortex/cortex-agents-mcp); Databricks: [managed MCP](https://learn.microsoft.com/azure/databricks/generative-ai/mcp/managed-mcp)
- Strategy: [MCP integration](https://www2.strategy.com/producthelp/Current/NextGenAI/en-us/Content/agent_MCPServerIntegration.htm); Sisense: [MCP Server](https://docs.sisense.com/main/SisenseLinux/mcp-server.htm)
- Metabase: [MCP article](https://www.metabase.com/articles/how-to-build-mcp-for-ai-data-analytics); GoodData: [MCP Server](https://www.gooddata.com/docs/cloud/ai/use-ai_assistant/mcp-server); Hex: [MCP server](https://learn.hex.tech/docs/administration/mcp-server)
- Cognos (unconfirmed): [Cognos 12.2 article](https://www.hpcwire.com/bigdatawire/this-just-in/ibm-cognos-analytics-12-2-0-turns-ai-conversations-into-connected-analytics-workflows/)
