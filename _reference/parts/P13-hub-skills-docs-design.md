# P13 — Skills hub (BIM_Agents non-read/non-compile), contracts, agents, writers, docs, design

ROOT = `c:\Users\Rasool.Chintamani\Downloads\bi-migrator-main\bi-migrator-main\bi-migrator_1`
All paths below are relative to ROOT unless they start with `../` (sibling of ROOT).
Line numbers are `file:line` against the files as read on 2026-12-14.

---

## 1. Overview of the skills hub and design rules

`BIM_Agents/` is the **Skills Export**: a self-contained set of agent skills (markdown + scripts) that
moves BI content between tools through a **plain-English hub** instead of point-to-point converters:

```
Read(A,B,C…) ──source-extract.json──▶ bi-summarizer ──bi-summary.json/.md──▶ Write(A,B,C…) ──write-report.json
 read/read-<tool>                      bi-summarizer/                         write/write-<tool>
     └──── agents/bi-read-handoff ────┘└──── agents/bi-summarizer-agent ─────┘└── agents/bi-write-handoff
                         all orchestrated by agents/bi-migration-orchestrator (in BI Migrator: the backend itself)
```

* **17 readers** (`capability-matrix.json` `read{}`): cognos, domo, gooddata, hex, looker, metabase,
  microstrategy, mode, omni, powerbi, qlik, quicksight, sisense, spotfire, streamlit, tableau, thoughtspot.
* **5 writers** (`write{}`): omni, powerbi, quicksight, streamlit, tableau.
* **80 routes** = 17 × 5 − 5 self-routes (`capability-matrix.json` `"routes": 80`; `BIM_AGENTS.md:11-12`).
  `README.md:65-66` still says "6 can be written … 97 routes" — stale (Sigma writer removed 2026-12-09, `README.md:144`).
* A route's maturity = weaker of reader `origin_maturity` (`gold` | `live` | `foundation`) and writer readiness
  (Power BI, QuickSight, Streamlit = live deterministic builders; Omni, Tableau = foundation, agent-authored) — `BIM_AGENTS.md:13-15`.
  Note: writers carry **no** `origin_maturity`/maturity field in the JSON; only free-text `readiness`. The
  backend must derive writer maturity by convention (see warnings §9).

### Design rules (README.md:131-136, contracts/bi-summary.md:17-31)
1. Readers copy faithfully; only the summarizer interprets; writers build faithfully from the summary alone.
2. Every logic item carries plain English **and** a neutral formula (`${Table.Column}` SQL-style). Grain,
   metric filters, windows, period comparisons are **structured fields**, never only in prose/formula.
3. A human approves the summary before anything is built (Semantic-model gate → `02-summary/review.md`).
4. Nothing silently dropped: extract items = summary items + gaps; summary items = write-report items.
5. Parity checks defined once in the summary are verified in every target (≥1 per page).
6. Tool-neutral vocabulary outside `source_*` / `native` fields (no "LOD", "Beast Mode", "Liveboard"…).
7. Confidence on every logic item: `exact` | `interpreted` (assumption in `notes`) | `unresolved` (`formula:null` + `gaps[]`).
8. Traceability: `source_ref` on every item; `source_expression` + `source_language` verbatim on logic items.
9. Hand-offs between stages are **files in the run folder only**; never credentials in prompts.
10. Never overwrite existing target content without explicit confirmation; publish to new name/branch/folder.

### How BI Migrator uses the hub (BIM_AGENTS.md)
* Backend uses **only** this embedded copy; `BIM_AGENTS_DIR` env var points it at another copy; a folder is
  valid when `capability-matrix.json` is in it (`BIM_AGENTS.md:3-5`).
* Stage table (`BIM_AGENTS.md:19-25`):

| BI Migrator stage | Agent | Skills | Run folder |
|---|---|---|---|
| Pre-check | `bi-read-handoff` | `read/read-<source>` (+ `extract-to-warehouse/`) | `01-read/` |
| Semantic model | `bi-summarizer-agent` | `bi-summarizer` | `02-summary/` |
| Visuals and pages | `bi-write-handoff` steps 1–4 | `write/write-<target>` | `03-write-<target>/build-plan.md`, `build/` |
| Validation | `bi-write-handoff` steps 6–7 | `write/write-<target>` | `03-write-<target>/parity/`, `write-report.*` |
| Publish | none | none | files only |

* Each stage runs Claude Code with the agent `.md` as brief, `SKILLS_HOME` = this folder, the stage's skills
  **linked (not copied)** into a per-run plugin — edits take effect on the next run (`BIM_AGENTS.md:27-29`).
* Orchestrator role is played by BI Migrator itself (`BIM_AGENTS.md:30-31`).
* Summary approval = Semantic model gate; approving appends an approval record to `02-summary/review.md`;
  rejecting appends the reason as a change request; agents never write approvals (`BIM_AGENTS.md:32-34`).
* Gaps + non-passing parity checks are signed off by a person in BI Migrator (`signoff.json` in run folder)
  before Publish (`BIM_AGENTS.md:35-36`).
* bim-verify reads `contracts/*.schema.json` and checks: source extract, summary (schema, nothing silently lost,
  unresolved items have gaps), build plan, write report, parity. `common/scripts` gates are optional and
  **not run by BI Migrator** (`BIM_AGENTS.md:40-42`).
* Customize → Skills: built-ins matched to a stage by folder (`read/`, `bi-summarizer/`, `write/`); user skills apply to
  every stage of routes they're scoped to (`BIM_AGENTS.md:46-48`). `_tools/` is provenance only (`BIM_AGENTS.md:51`).

---

## 2. Tree with line counts (partition only)

```
bi-migrator_1/
  .gitignore                                                   8
  HANDOVER.md                                                328
  docs/mcp-and-tools-plan.md                                 178
  BIM_Agents/
    BIM_AGENTS.md                                             51
    README.md                                                 93
    capability-matrix.json                                   174
    agents/
      bi-migration-orchestrator.md                            47
      bi-read-handoff.md                                      33
      bi-summarizer-agent.md                                  19
      bi-write-handoff.md                                     30
    bi-summarizer/
      SKILL.md                                                66
      refs/source-constructs.md                              219
      templates/bi-summary.template.md                        87
      examples/sales-overview.bi-summary.json                126
    contracts/
      bi-summary.md                                           71
      bi-summary.schema.json                                 189
      neutral-formula.md                                      82
      source-extract.md                                       50
      source-extract.schema.json                              79
      write-report.md                                         34   (NO write-report.schema.json exists)
    common/
      MANIFEST.json                                           23
      README.md                                                8
      scripts/assert-doctor-ran.py / .rb                    54 / 49
      scripts/assert-gaps-reviewed.py / .rb                 41 / 32
      scripts/assert-outputs.py / .rb                       43 / 36
      scripts/assert-parity.py / .rb                        40 / 31
      scripts/doctor.py / .rb                               53 / 48
      scripts/lib/node_gates.py / .rb                      460 / 408
    write/
      write-omni/      MANIFEST.json 10, SKILL.md 35, refs/from-bi-summary.md 35, scripts/lib/omni-api.mjs 90
      write-powerbi/   MANIFEST.json 23, SKILL.md 46, refs/from-bi-summary.md 62,
                       scripts/desktop-check.mjs 48,
                       scripts/lib/powerbi/{args 14, daxfmt 11, desktop 298, fabric 219, kit 507, mquery 183,
                                            parity 126, pbip 237, sqlexpr 570, sqlreport 136, zip 48}.mjs
      write-quicksight/ MANIFEST.json 12, SKILL.md 37, refs/from-bi-summary.md 56,
                       scripts/lib/powerbi/daxfmt.mjs 11 (byte-identical copy of write-powerbi's),
                       scripts/lib/quicksight/{qsdeploy 158, qskit 791, qsparity 150}.mjs
      write-streamlit/ MANIFEST.json 13, SKILL.md 38, refs/from-bi-summary.md 34,
                       scripts/lib/streamlit/{appgen 237, parity 57, runtime-py 498, sqlgen 297}.mjs
      write-tableau/   MANIFEST.json 11, SKILL.md 36, refs/from-bi-summary.md 57,
                       scripts/lib/{tableau-rest 78, xmlw 36}.mjs
    _tools/
      build_export.py                                        341
      gen_docs.py                                            308
      smoke-test.mjs                                          22
  bi-migrator-handoff/
    CLAUDE.md                                                188
    design/design-systems/paltech-ds/colors_and_type.css     259
    design/design-systems/paltech-ds/README.md               171
    design/design-systems/pt-palette/palette-tokens.css     2607
    design/design-systems/pt-palette/README.md                49
    design/screens/canvas.json                                 0  (empty file)
    design/screens/{Main 220, NewMigration 187, Pipeline 205, Rail 84, Report 185, Tests 374}.dc.html
    reference/portage-template.html                         3260
    reference/q2p-ui-template.html                         10540
../.claude/launch.json
../_onboarding/{01-overview.md, 02-deep-dive.md, 03-pbi-to-quicksight.html, 04-flow-overview.html}
```
Total partition code/docs in BIM_Agents (excluding read/ and compile/): 8,434 lines (agents, summarizer, contracts, common, write, _tools).

---

## 3. File-by-file

### 3.1 Hub top level

#### `BIM_Agents/BIM_AGENTS.md` (51 lines)
* Purpose: how BI Migrator (backend) consumes the hub. Content summarized in §1. Sections: Routes (l.9-15), Stages (l.17-36), Checks (l.38-42), Customizing (l.44-51).
* Usage: documentation for humans; the backend locates the hub by `capability-matrix.json` (not this file).
* Importance: 70% (authoritative statement of how backend uses hub; route count 80 correct).
* Contradictions: none vs matrix; contradicts README's "97 routes / 6 writers".

#### `BIM_Agents/README.md` (93 lines)
* Purpose: generic README of the Skills Export (usable from any agent: Claude Code, Cursor, Codex…).
* l.1-17 ASCII pipeline; l.19-31 layout table; l.33-55 tool table (17 tools; Read/Write/Assessment/Extract-to-warehouse columns — all 17 have assessment ✅; extract-to-warehouse ✅ for Domo, Power BI, Tableau only);
  l.57-64 writer readiness; l.66-80 "Using it" (copy `agents/*.md` to `.claude/agents/`, skills to `.claude/skills/` or keep folder and set `SKILLS_HOME`); per-run folder layout; runtimes Node 18+, Python 3.10+, Ruby 3.x, bash; l.82-87 design rules; l.89-93 provenance & limits (pair-specific translators deliberately not carried over; readers emit native formats and **no reader emits source-extract.json directly** — the read-handoff agent maps it; Tableau/Omni writers are agent-authored; Sigma removed 2026-12-09).
* Stale: "6 can be written", "97 source → target routes" (l.16-17 of the README body / file l.65-66).
* Importance: 40%.

#### `BIM_Agents/capability-matrix.json` (174 lines)
Top-level keys: `architecture` (string), `read{}` (17 entries), `write{}` (5 entries), `routes: 80`.

Reader entry fields: `display`, `skill` (`read/read-<id>`), `reads` (free text), `assessment` (bool, all true),
`extract_to_warehouse` (bool), `origin_maturity` (`gold`|`live`|`foundation`).

| id | display | extract_to_warehouse | origin_maturity |
|---|---|---|---|
| cognos | IBM Cognos Analytics | false | live |
| domo | Domo | **true** | **gold** |
| gooddata | GoodData | false | live |
| hex | Hex | false | live |
| looker | Looker | false | live |
| metabase | Metabase | false | live |
| microstrategy | MicroStrategy (Strategy One) | false | live |
| mode | Mode | false | foundation |
| omni | Omni | false | foundation |
| powerbi | Power BI | **true** | live |
| qlik | Qlik Sense / Qlik Cloud | false | live |
| quicksight | Amazon QuickSight | false | foundation |
| sisense | Sisense | false | live |
| spotfire | Spotfire | false | foundation |
| streamlit | Streamlit | false | **gold** |
| tableau | Tableau | **true** | **gold** |
| thoughtspot | ThoughtSpot | false | live |

Counts: gold 3 [domo, streamlit, tableau]; live 10 [cognos, gooddata, hex, looker, metabase, microstrategy, powerbi, qlik, sisense, thoughtspot]; foundation 4 [mode, omni, quicksight, spotfire].

`reads` text highlights: Power BI — TMSL/TMDL, DAX, M, RLS, PBIR/legacy layout, bookmarks, from .pbix/.pbit/PBIP or Service/Fabric, Import-mode data landable to Snowflake. Tableau — .twb/.twbx/.tds/.tdsx, LODs, table calcs, dashboards & zones, custom SQL, view data CSV for parity, extracts landed to Snowflake or Databricks; access via REST PAT, Tableau MCP, or local files.

Writer entry fields: `display`, `skill`, `writes` (free text), `readiness` (free text). No maturity enum.

| id | writes | readiness |
|---|---|---|
| omni | model files (views, topics, relationships, measures, access filters) to a new branch + dashboards | Agent-authored; ships `omni-api.mjs` (publish to branch, create dashboard, run query) |
| powerbi | PBIP: TMSL model (M partitions, relationships, DAX measures/calc cols, what-if params, RLS) + PBIR report; optional Fabric publish; optional Desktop check | Deterministic: `PbiKit` + `sqlexpr.mjs` neutral→DAX |
| quicksight | data source, datasets, analysis, dashboard via AWS CLI | Deterministic: `QsKit` + `qsdeploy.mjs` |
| streamlit | multi-page app: one SQL query per visual, Altair charts, sidebar filters, parity exporter | Deterministic: `appgen.mjs` |
| tableau | .twb: datasources w/ object-model relationships, calcs (LOD, table calcs), params, worksheets, dashboards, filter actions; optional REST publish | Agent-authored: `xmlw.mjs` + `tableau-rest.mjs` |

* Reverse deps: backend catalog/route builder (server/bim/…) reads this to enumerate routes and validate `BIM_AGENTS_DIR`; `_tools/gen_docs.py` generates it (see §3.9).
* Importance: 95% (runtime source of truth for routes).

* Precise runtime use (verified by grep): `server/bim/platforms.py:52-58` `matrix()` loads `agents_dir()/capability-matrix.json`, falling back to `server/bim/catalog/capability-matrix.json` (byte-identical copy, `diff` clean). `_maturity()` (`platforms.py:65-70`) takes reader `origin_maturity` (default `foundation`) and writer maturity from a **hard-coded** `WRITER_MATURITY` dict (`platforms.py:48-49`: powerbi/quicksight/streamlit = live, omni/tableau = foundation), ordering `MATURITY_ORDER = ["gold","live","foundation","scaffold"]`. `routes()` (`platforms.py:73-88`) skips `rk == wk`, so 80 routes. `catalog()` exposes `reads`, `writes`, `readiness`, `assessment`, `extractToWarehouse`. `bim_mcp/paths.py:25-29` `agents_dir()` = `$BIM_AGENTS_DIR` or `PROJECT/BIM_Agents`, valid only if `capability-matrix.json` exists. `tests/test_verify.py:159` copies it into a temp hub.

### 3.2 Agents (`BIM_Agents/agents/*.md`)
All four are Claude-Code agent definitions (YAML front matter `name`, `description`, `tools`). Runtime: `server/bim/pipeline/agent.py:215` inlines the stage's agent file as the brief ("In this stage you are the `<agent>` agent. Its definition, from BIM_Agents/agents/<file>:"); `bim_mcp/paths.py:21-22` `AGENT_FILES = {read: bi-read-handoff, summarize: bi-summarizer-agent, write: bi-write-handoff, orchestrate: bi-migration-orchestrator}`; `server/bim/pipeline/doctor.py:108` requires the three stage agents to exist; `needs.py:61` lists the summarizer agent as a need.

| File | Lines | tools | Used at runtime? | Importance |
|---|---|---|---|---|
| `bi-read-handoff.md` | 33 | Read, Write, Edit, Bash, Glob, Grep | Yes — brief for Pre-check stage | 85% |
| `bi-summarizer-agent.md` | 19 | Read, Write, Edit, Bash, Glob, Grep | Yes — brief for Semantic-model stage (but `server/bim/summarize.py` largely replaces the agent with a faster direct path, see below) | 75% |
| `bi-write-handoff.md` | 30 | Read, Write, Edit, Bash, Glob, Grep | Yes — brief for Visuals/Validation stages (agent.py adds Power BI–specific instructions at l.342-399) | 85% |
| `bi-migration-orchestrator.md` | 47 | Read, Write, Edit, Bash, Glob, Grep, **Agent** | No — role "played by BI Migrator itself"; only addressable via `AGENT_FILES['orchestrate']` | 30% (reference/agents-outside-BI-Migrator) |

Step lists are in §5.

### 3.3 `BIM_Agents/bi-summarizer/`

#### `SKILL.md` (66 lines)
Front matter `name: bi-summarizer`. Sections: Inputs (l.15-18: `01-read/source-extract.json`, `raw/ native/ data/ screenshots/`, `refs/source-constructs.md`); Outputs (l.20-23: `bi-summary.json`, `bi-summary.md` via template, `review.md`); 10-step Procedure (l.25-56, see §5); Quality bar (l.58-61); Tooling (l.63-66: `python -m jsonschema -i bi-summary.json ../contracts/bi-summary.schema.json`, any draft-2020-12 validator).
Key rules inside: grid conversion `col = round(x / page_width * 12)`, `width` likewise, rows ≈ 40 px (l.45-46); RLS neutral tokens `${user:email}` / `${user:attribute:<name>}` (l.47-48); ≥1 parity check per page, prefer headline KPI + one breakdown, `expected` from `01-read/data/` (l.49-50).
Runtime: `server/bim/summarize.py:337-346` reads `contracts/neutral-formula.md` + `bi-summarizer/SKILL.md` and the cross-tool + source-tool section of `refs/source-constructs.md` (truncated to 12 000 chars) into its prompt; `doctor.py:107` requires it; `paths.summarizer()`; plugin-linked as a skill. Importance 95%.

#### `refs/source-constructs.md` (219 lines)
Per-source translation guide: construct → English → neutral encoding. Sections (`##`): Cross-tool patterns (l.7-19: ratio of sums vs avg of ratios; distinct count; NULLIF/COALESCE; fixed level → `grain.type: fixed`; ignore filter → `grain.ignore_filters_on`; running/rank/% → `window`; YoY/YTD → `time_intelligence`; bins/groups/sets → `CASE` calc field; blending → relationship + degraded gap), then Tableau (`tableau-calc`, l.21-36), Power BI (`dax`, `m`, l.38-55), Qlik (l.57-70), ThoughtSpot (l.72-83), QuickSight (l.85-93), Looker (l.95-107), Cognos (l.109-117), MicroStrategy (l.119-130), Sisense (l.132-140; note **Sisense `COUNT` = distinct → `COUNT_DISTINCT`, `DUPCOUNT` → `COUNT`**), GoodData MAQL (l.142-151), Domo (l.153-161), Hex (l.163-171), Mode (l.173-178), Metabase (l.180-188), Streamlit (l.190-197), Spotfire (l.199-208), Omni (l.210-219). All 17 readers covered.
Notable mappings: Tableau `ATTR(x)` → `CASE WHEN MIN(x)=MAX(x) THEN MIN(x) END` (interpreted); table-calc partition is view-dependent (record from shelves); PBI `ALLEXCEPT` → `grain: fixed` on kept columns; `SUMX(VALUES(T[c]), m)` → `grain: include [c]`; calculation groups / field parameters → degraded gap; Qlik `{1}`/`TOTAL` → `ignore_filters_on: ["*"]`/`percent_of_total`; synthetic keys → gap; Looker Liquid → gap if dynamic, `sum_distinct` → note/gap; Spotfire IronPython / data functions → gap; Hex/Mode Python cells → gap.
Runtime: `summarize.py:341-346` (section extraction by source tool). Importance 85%.

#### `templates/bi-summary.template.md` (87 lines)
Mustache-like `{{…}}` placeholders; 14 numbered sections: 1 Purpose, 2 Data sources, 3 Data model (tables, collapsible columns, relationships), 4 Calculated fields, 5 Metrics (Meaning/Formula/Computed at/Only counts/Window/Format+Confidence/source), 6 Parameters, 7 Filters, 8 Pages (visual table + 12-col layout sketch), 9 Interactions, 10 Security, 11 Look and feel, 12 Parity checks, 13 Gaps and risks, 14 Open questions (checkbox list, `(BLOCKING)`). Header shows "Status: **DRAFT**, awaiting review". Not rendered by code (no template engine found); the agent / `summarize.py` renders markdown itself. Importance 50%.

#### `examples/sales-overview.bi-summary.json` (126 lines)
Worked example (Tableau workbook "Sales Overview"): 1 data source (`wh` snowflake ANALYTICS.RETAIL), 2 tables (Orders 8 cols, Customers 2 cols), 1 relationship (many_to_one left), 1 calculated field (`cf_shipped`), 7 metrics demonstrating every structure: plain SUM; NULLIF ratio; metric `filters`; `grain fixed` + `ignore_filters_on` (interpreted, with notes); `window running_total`; `time_intelligence prior_year`; CASE using `${param:Margin Target}`; 1 parameter (range 0–0.5 step 0.01); 3 filters (global relative_date user filter; page multi_select; fixed condition with control `none`); 1 page with 4 visuals (2 kpi, line, horizontal bar w/ sort desc); 1 cross_filter interaction; 1 RLS rule `${Orders.Region} = ${user:attribute:region}`; theme; 2 parity checks (one with `expected`); 1 cosmetic gap; 1 non-blocking open question. Validates against the schema (all required keys present). Used by: agents as a reference; no code reads it (grep). Importance 40%.

### 3.4 Contracts — files (full field reference in §4)

| File | Lines | Purpose | Runtime readers |
|---|---|---|---|
| `contracts/source-extract.md` | 50 | Contract 1 prose: run-folder layout `01-read/{raw,native,data,screenshots,source-extract.json,read-notes.md}`; top-level key table with required column; rules (stable ids, verbatim expressions, omissions → `unsupported`, no credentials) | agents; jobs.py:817 cites the schema |
| `contracts/source-extract.schema.json` | 79 | draft 2020-12 schema | `bim_mcp/verify/core.py:162` `schema_errors(ex, "source-extract.schema.json")`; `verify/server.py:60` |
| `contracts/bi-summary.md` | 71 | Contract 2 prose: two files (md for humans, json source of truth), 6 design rules, section table, neutral vocabularies | agents |
| `contracts/bi-summary.schema.json` | 189 | draft 2020-12 schema | `verify/core.py:187`; `summarize.py:652` `verify.contract("bi-summary.schema.json")` |
| `contracts/neutral-formula.md` | 82 | Formula language: references, allowed syntax, structured fields, unresolved rule, 9 examples | `summarize.py:337` (prompt) ; agents |
| `contracts/write-report.md` | 34 | Contract 3: `03-write-<tool>/{build/, build-plan.md, write-report.json, write-report.md, parity/}`; key table; rules | `verify/core.py:285-395` (checks items/parity by convention, **no schema file**) |

Importance: schemas 95%, prose 80%.

### 3.5 `BIM_Agents/common/` (gate scripts) — legacy, not run by BI Migrator

#### `MANIFEST.json` (23) / `README.md` (8)
MANIFEST: `skill: common`, `file_count: 12`, `copied_from`: `shared/lib` → `scripts/lib/node_gates.{py,rb}`; `shared/scripts/node-gates` → the 10 CLI scripts; `skipped_variants: {}`. README: gates shared by Node writers (doctor, assert-doctor-ran, assert-outputs, assert-gaps-reviewed, assert-parity); Py and Rb equivalent; optional, pre-publish checklist.

#### CLI scripts (Python, each with an equivalent Ruby twin using OptionParser; exit 0 pass, 1 fail, 2 usage)
| Script | Lines py/rb | Args | Calls |
|---|---|---|---|
| `doctor.py` / `.rb` | 53/48 | `--workdir DIR --need a,b --online --skill NAME --json` | `node_gates.doctor(skill, os.path.dirname(HERE), …)` then `write_doctor` (py l.34-38) |
| `assert-doctor-ran.py` / `.rb` | 54/49 | `--workdir --need --skill --skip-doctor-gate REASON` (waiver requires reason, appended to `<workdir>/waivers.jsonl` as `{gate:'doctor',reason,at}`) | `node_gates.assert_doctor` (py l.44) |
| `assert-outputs.py` / `.rb` | 43/36 | `--work WORK --max-gaps N --skill` | `node_gates.assert_outputs` |
| `assert-gaps-reviewed.py` / `.rb` | 41/32 | `--work WORK --write-template` | `signoff_template`, `assert_gaps_reviewed` |
| `assert-parity.py` / `.rb` | 40/31 | `--work WORK --write-template` (no skip flag — hard gate) | `signoff_template`, `assert_parity` |

#### `scripts/lib/node_gates.py` (460) — functions
Constants: `VERSION=1`, `MIN_NODE=18`, `DECISIONS=['accepted','fixed-by-hand','deferred','recreated']` (l.33-35); `COMMON_OUTPUTS=['migration-report.md','gaps.json','parity-plan.json','summary.json']` (l.37); `CREDENTIALS` (l.38-49) for modes tableau (`TABLEAU_SERVER_URL`, `TABLEAU_PAT_NAME`, `TABLEAU_PAT_SECRET`; opt `TABLEAU_SITE_CONTENT_URL`, `TABLEAU_API_VERSION`), tableau-db (`TABLEAU_DB_USERNAME/PASSWORD`), fabric (opt `PBI_TENANT`, `PBI_CLIENT_ID`, `PBI_TOKEN_CACHE`, `FABRIC_ACCESS_TOKEN`, `POWERBI_ACCESS_TOKEN`), omni (`OMNI_BASE_URL`, `OMNI_API_TOKEN`), microstrategy (`MSTR_BASE_URL`, `MSTR_USERNAME`, `MSTR_PASSWORD`, `MSTR_PROJECT_ID`; opt `MSTR_LOGIN_MODE`), aws (opt `AWS_PROFILE`, `AWS_REGION`, `AWS_DEFAULT_REGION`, `AWS_ACCOUNT_ID`, `AWS_ACCESS_KEY_ID`; cli `aws --version`); `PROFILES` (l.52-73) for the **old pair converters**: tableau-to-powerbi, qlik-to-powerbi, powerbi-to-omni, powerbi-to-tableau, tableau-to-streamlit, powerbi-to-streamlit, powerbi-to-quicksight, tableau-to-quicksight, microstrategy-to-tableau (each `artifact` glob, `kind` pbip/omni/twb/streamlit/quicksight, `plan_key`, `needs`); `PBIP_DEFAULT` (l.99); `INVALID` sentinel (l.75).
Functions: `_s(v)` l.80; `skill_name(scripts_dir)` l.91 (parent of scripts dir); `local_profile()` l.103 (reads `gate-profile.json` next to lib — absent); `profile(skill)` l.109 (any `*-to-powerbi` gets PBIP default; else ValueError); `load_json(path)` l.120; `write_json(path,obj)` l.130; `item_id(item, fields)` l.137 (sha1 of `\x01`-joined fields, first 10 hex); `gap_id(gap)` l.142 (`kind,table,page,field,detail`); `parity_id(result)` l.146 (`page,worksheet,visualId,title,n,kind`); `home_dir()` l.150 (`~/.any-to-any-migration`); `_utcnow()` l.154; `node_version()` l.160; `reachable(url, timeout=8)` l.171 (HEAD); `_host(url)` l.185; `doctor(skill, skill_dir, workdir=None, needs=None, online=False)` l.189 (checks node ≥18, `scripts/migrate.mjs`, `scripts/parity.mjs`, `scripts/lib/powerbi/args.mjs` exist + `node --check`, workdir writable, creds per need, cli, reachability); `write_doctor(report, workdir=None)` l.261; `assert_doctor(skill, workdir, needs)` l.271 (warn if >168 h old); `artifact_check(kind, path)` l.303; `assert_outputs(skill, work, max_gaps)` l.350; `signoff_path(work)` l.387; `signed(entry)` l.391; `signoff_template(work)` l.396 (writes `_how`, `gaps{}`, `parity{}` with `what/decision/reason/by`); `assert_gaps_reviewed(work)` l.417 (security gaps flagged "RLS — never drop silently"); `assert_parity(work)` l.437 (fails if `parity.json` older than `summary.json`).
`node_gates.rb` (408) mirrors the same API (`NodeGates.*`, e.g. `profile` l.91, `doctor` l.155, `assert_parity` l.385); docstring references `tools/lint-twin-parity.rb` (not shipped).

**Dead/incompatible in this hub:** `skill_name()` resolves to `common` (scripts live in `common/scripts`), which is not in `PROFILES` → ValueError unless `--skill` given; `doctor` requires `scripts/migrate.mjs` / `scripts/parity.mjs` which no write skill ships; outputs gate expects legacy `gaps.json`/`parity-plan.json`/`summary.json` (PbiKit `writeOutputs` does produce these; QsKit/appgen similar) but not the hub's `write-report.json`. The signoff concept (`signoff.json`, decisions, `by`) was re-implemented in Python in `server/bim_mcp/verify/core.py:311-442` (separate code). Grep finds no server/compile reference to `node_gates` or `common/scripts`. Usage: agents-only optional; effectively unused. Importance 10%.

### 3.6 `write/write-powerbi/` (deterministic builder; libs used at runtime by `compile/`)

#### `SKILL.md` (46)
Front matter `name: write-powerbi`. What gets written (PBIP), readiness, 5-step how-to (input approved summary; ref; write Node driver calling `PbiKit`; `build-plan.md` first then `build/`; parity + write-report), building-blocks table (12 scripts), credentials env: `CLIENT_ID`, `FABRIC_ACCESS_TOKEN`, `PBI_CLIENT_ID`, `PBI_DESKTOP_EXE`, `PBI_TENANT`, `PBI_TOKEN_CACHE`, `POWERBI_ACCESS_TOKEN` (`CLIENT_ID` appears only as a constant name in fabric.mjs, not an env var — doc artifact of gen_docs regex). Importance 80%.

#### `MANIFEST.json` (23)
`file_count 12`; origins: `plugins/qlik-to-powerbi/skills/qlik-to-powerbi/scripts/desktop-check.mjs`; `shared/lib/powerbi/*` for the 11 lib files.

#### `refs/from-bi-summary.md` (62) — mapping table reproduced in §6.1.

#### `scripts/desktop-check.mjs` (48) — CLI
`node scripts/desktop-check.mjs --work <WORK> [--no-screenshots] [--timeout 240]`. Reads `<WORK>/pbip/*.pbip` + `<WORK>/parity-plan.json`; writes `desktop-check.json`, `desktop-check.md`, `desktop-check/page-N.png`. Exit 0 ok / 1 problems / 2 usage / 3 Desktop absent. Uses `parseArgs`, `findDesktop`, `runDesktop`, `assessVisuals`, `findingsMarkdown`. Note message still says "run scripts/migrate.mjs first" (legacy). Agents-only. 25%.

#### `scripts/lib/powerbi/args.mjs` (14)
`export function parseArgs(argv)` l.3: `--k v` → `a.k=v`, bare `--k` → true, positionals in `a._`. Used by desktop-check and **`compile/compile.mjs:24`** (runtime). 40%.

#### `scripts/lib/powerbi/daxfmt.mjs` (11)
`daxTable(t)` l.4 (`'…'` with `''` escape), `daxCol(t,c)` l.5 (`'T'[c]` with `]]`), `daxMeasure(m)` l.6, `daxStr(s)` l.7 (`"` → `""`), `class TranslationGap extends Error` l.11. Imported by kit, sqlexpr, and (copy) quicksight qskit. 70%.

#### `scripts/lib/powerbi/kit.mjs` (507) — `PbiKit`
Exports: `hid(...p)` l.22 (sha1 20 hex); `DATA_TYPES` l.23 (`string int64 double decimal dateTime boolean`); `FORMATS` l.29 (usd, usd0, eur, gbp, int, decimal0-3, percent0/1/2, date, datetime); `class PbiKit` l.37; `daxLiteral(v, dataType)` l.382; `filterDax(f)` l.394; `safeName(s, fallback='Migration')` l.412; `writeOutputs(out, res, {reportMd, ir})` l.414 (writes `pbip/…`, `ir.json`, `gaps.json`, `parity-plan.json`, `summary.json`, `migration-report.md`; returns `.pbip` path); `migrationReportMd(res, {tool, source, notes, nextSteps})` l.432; `runParity({work, sourceLabel, sourceDir, sourceRows, pbiResultsDir, workspace, dataset, tolerance=0.01})` l.462 (writes `parity.json`, `parity-report.md`; verdicts PASS/FAIL/UNMATCHED_COLUMNS/NO_SOURCE_DATA/SOURCE_ERROR/QUERY_ERROR/NO_TARGET_DATA); re-exports daxCol/daxMeasure/daxStr/daxTable l.507.
`PbiKit` methods: `constructor(tool)` l.38; `gap(kind, detail, extra)` l.50; `gapOnce(key,…)` l.51; `warn(msg)` l.52; `uniqueTable(base)` l.54; `addTable({name, conn, rel, m, columns, hidden, description, source, calc})` l.62; `table(name)` l.69; `uniqueInTable(t, base)` l.71; `addColumn(table, {name, dataType='string', sourceColumn, format, hidden, description, dataCategory, sortByColumn, summarizeBy})` l.78 (numeric non-key → summarizeBy sum; KEYISH regex `id|_id|_key|key|_code|pk`); `addCalcColumn(table, {name, dax, dataType, format, hidden, description})` l.92; `uniqueMeasure` l.103; `addMeasure(table, {name, dax, format, description, hidden, folder, source})` l.110; `addPlaceholder(table, {name, source, reason, format})` l.124 (BLANK() + gap kind `calc`); `connected(a,b)` l.129; `addRelationship({from:[t,c], to:[t,c], active=true, bothDirections, oneToOne, note})` l.141 (self-join → gap; duplicate → null; already-connected → added **inactive** + warning); `reaches(from,to)` l.157; `addParameter({name, dataType='double', values, min, max, step=1, current})` l.172 (DATATABLE or GENERATESERIES calc table + `<name> Value` measure `SELECTEDVALUE`); `aggMeasure(table, column, agg='sum', {name, format})` l.191; `page(name, {width=1280, height=720, id})` l.207; `static grid(cell, {cols=24, rowH=40, width=1280, pad=4})` l.218 (**default 24 cols**; hub must pass `cols:12`); `static autoLayout(page, {width, rowH=300, perRow=2})` l.225; `visual(page, spec)` l.243 (kind→visualType switch: text→textbox, slicer, card/multiRowCard, gauge, column/bar (clustered/stacked/100%), line, area/stackedArea, combo→lineClusteredColumnComboChart, pie/donut, funnel, waterfall, treemap, scatter, map, filledMap, matrix→pivotTable, default/table→tableEx with gap "rendered as a table"; visuals missing required Y fall back to tableEx; returns null + gap when no fields); `parityPlan()` l.296 (DAX `EVALUATE SUMMARIZECOLUMNS(...)` or `EVALUATE ROW(...)`); `mExpression(t)` l.319; `toTmsl(name)` l.328 (compatibilityLevel 1567, culture en-US, import partitions, annotation `{name: tool, value:'generated'}`); `result(name, extraSummary)` l.354 → `{name, tmsl, report, files, parityPlan, summary, gaps, warnings, measures}`.
Kit kind names ≠ summary kinds: summary `kpi`→`card`, `filter_control`→`slicer`, `pivot`→`matrix`, `map_point`→`map`, `map_filled`→`filledMap`, `stacked_*`→`stacked:true`.
Deps: mquery, pbip, daxfmt; dynamic import parity, fabric (runParity). Reverse deps (runtime): `compile/compile.mjs:25` (`safeName`, `migrationReportMd`), `compile/backends/powerbi/build.mjs:8` (`PbiKit, daxCol, daxTable, daxStr`); vendored copies under `compile/frontends/{domo,gooddata,hex,…}/vendor/powerbi/kit.mjs`. Importance 95%.

#### `scripts/lib/powerbi/sqlexpr.mjs` (570) — neutral formula → DAX
Exports: `TranslationGap` (re-export); `tokenize(src, {refs})` l.25 (skips `--` and `/* */` comments; ref regexes first; `'…'` strings with `''` / `\'`; `"…"`/backtick quoted ids; numbers; identifiers/keywords; ops `<> != <= >= || :: => - + * / % = < > ( ) , . [ ]`; else TranslationGap); `parseSql(src, opts)` l.60; `class P` (recursive-descent: `or` l.76, `and` l.77, `not` l.78, `cmp` l.79 [= <> != < <= > >=, IS [NOT] NULL/TRUE/FALSE/DISTINCT FROM, [NOT] IN (list; subquery → gap), [NOT] BETWEEN, [NOT] LIKE/ILIKE], `concat` (||) l.102, `add` l.103, `mul` l.104, `unary` l.105, `postfix` (`::type`, qualified names) l.110, `typeName` l.123, `primary` l.129, `call(fn)` l.154 [CAST/TRY_CAST AS, EXTRACT(part FROM x), DISTINCT, `*`; `OVER` and `WITHIN GROUP` → gap], `caseExpr` l.176 [simple & searched]); `toDax(ast, ctx)` l.194 → `{dax, type, agg}` (measure mode rejects bare column); `class Emitter` l.201 (`emit` l.209, `caseWarn` l.254, `field` l.256 [ctx.resolve → column/measure/dax/ast; RELATED() across many-to-one when `reaches`], `cmpOp` l.277 [NOT ISBLANK guards], `bin` l.285 [`x / NULLIF(y,0)` → `DIVIDE(x,y)`; `/` → DIVIDE (QUOTIENT for int/int on postgres/redshift/sqlserver); `%` → MOD with warning; `+ -` NULL-propagating `IF(ISBLANK…)`], `concatAll` l.313, `like` l.319 [only `x`, `x%`, `%x`, `%x%` patterns; `_` → gap], `caseExpr` l.337 [IF / SWITCH(TRUE(),…)], `cast` l.354, `dateUnit` l.369, `trunc` l.375, `part` l.388, `dateAdd` l.400, `aggregate` l.414 [SUM/AVG/MIN/MAX/COUNT/COUNT_DISTINCT/MEDIAN/STDDEV*/VAR*; X-iterator form for non-plain columns; COUNT(*) → COUNTROWS(home); nested agg / agg in row mode → gap], `call` l.458 [function table below]); `refsOf(ast, out)` l.562.
Function coverage in `call`: COALESCE/IFNULL/NVL/ISNULL, ZEROIFNULL, NULLIFZERO, NULLIF, DIV0, DIV0NULL, IFF/IF/IIF, ABS/SQRT/EXP/LN/SIGN/LOG10, POWER/POW, LOG (dialect arg order), ROUND, TRUNC/TRUNCATE (numeric or date with string unit), FLOOR, CEIL/CEILING, MOD, GREATEST/LEAST, UPPER/LOWER, TRIM/BTRIM, LENGTH/LEN/CHAR_LENGTH, LEFT/RIGHT, SUBSTR/SUBSTRING/MID, REPLACE→SUBSTITUTE, CONCAT, CONTAINS→CONTAINSSTRINGEXACT, STARTSWITH/ENDSWITH (EXACT), POSITION/STRPOS/CHARINDEX/INSTR→FIND, SPLIT_PART→PATHITEM, CURRENT_DATE/TODAY, CURRENT_TIMESTAMP/NOW/GETDATE/SYSDATE/SYSTIMESTAMP, YEAR/MONTH/DAY/QUARTER/HOUR/MINUTE/SECOND, DAYOFWEEK/DOW, WEEK/WEEKOFYEAR (WEEKNUM 21), EXTRACT/DATE_PART/DATEPART, DATE_TRUNC/DATETRUNC, DATEDIFF/DATE_DIFF/TIMESTAMPDIFF, DATEADD/DATE_ADD/TIMESTAMPADD/ADD_MONTHS, TO_DATE/DATE, TO_CHAR/TO_VARCHAR, TO_NUMBER/TO_DECIMAL/TO_DOUBLE; COUNTIF/SUMIF → gap; anything else → gap. Dialects (`ctx.dialect`, default snowflake) affect LIKE case-sensitivity (`CASE_SENSITIVE` set l.189), DOW base, LOG, CONCAT null handling, DATE_TRUNC/DATEDIFF arg order (bigquery).
Gaps vs neutral-formula.md: **`DATE '2024-01-31'` / `TIMESTAMP '…'` typed literals are not parsed** (tokenizer yields id `DATE` + string → "unexpected" TranslationGap); `${user:…}` refs depend on caller's resolve. Reverse deps (runtime): `compile/core/validate.mjs:5`, `compile/backends/{powerbi,omni,quicksight,streamlit,tableau}/…` (all import parseSql/refsOf/TranslationGap) — i.e. **the shared neutral-formula parser for every compile backend**. Importance 100%.

#### `scripts/lib/powerbi/mquery.mjs` (183)
`SUPPORTED_CLASSES` l.12 (snowflake, sqlserver, azure_sql_dw, azure_sqldb, postgres, redshift, bigquery, databricks, oracle, mysql, teradata, excel-direct, textscan); `navigate(conn,t)` l.17 (per-class M navigation; placeholders `<WAREHOUSE>`, `<HTTP_PATH>`); `nativeQuery(conn, sql)` l.90 (Value.NativeQuery for snowflake/postgres/redshift/bigquery; `[Query=…]` for sqlserver/oracle/mysql; others null); `partitionM(conn, t, renames, mTypes, shape={})` l.133 → `{ok, expression[], note}` (hyper/dataengine/sqlproxy → error partition with "tableau-to-powerbi:" prefix, which kit rewrites to its tool name; optional `matchNames`, `filter`, `unpivot`, `Typed`, `Renamed` steps); `M_TYPE` l.183. Reverse deps: kit; `compile/backends/powerbi/build.mjs:10`. 85%.

#### `scripts/lib/powerbi/parity.mjs` (126)
`parseCsv(text)` l.4 (BOM-safe RFC-ish CSV → objects); helpers `norm`, `AGG_WORD`, `DATE_WORD`, `candidates(f,isMeasure)` l.31, `widen(rows)` l.43 (Tableau Measure Names/Values long → wide), `num`, `keyVal` (date/number normalization), `close(a,b,tol)`; `compareVisual(plan, tabRows, pbiRows, tol={abs:0.01, rel:1e-6})` l.85 → `{verdict PASS|FAIL|NO_SOURCE_DATA|UNMATCHED_COLUMNS, rows{tableau,powerbi}, mismatches, missing, extra, counts}` (percent strings ÷100; zero/blank rows tolerated). Field names still say `tableau`/`powerbi`. Reverse deps: kit.runParity; compile hex frontend vendor copy. Agents + vendored. 45%.

#### `scripts/lib/powerbi/pbip.mjs` (237)
`litStr` l.14, `literal` l.15, `gradientFill(b,{min,max})` l.19, `fieldExpr` l.25, `projection` l.34, `filterLiteral` l.42 (`L`/`D` suffixes, `datetime'…'`), `relativeDateFilter(f,k)` l.56, `visualFilter(f,k)` l.73 (RelativeDate/Advanced/Categorical), `topNFilter(t,k)` l.117, `visualJson(v)` l.139 (PBIR visualContainer 1.0.0; textbox paragraphs; slicer Dropdown mode; sortDefinition; filterConfig), `reportParts(report, datasetReference)` l.181 (definition.pbir v4.0, version.json 2.0.0, report.json base theme `CY24SU10`, pages.json, page.json `FitToPage`), `semanticModelParts(tmsl)` l.211 (definition.pbism 4.2 + model.bim), `platform(type, displayName)` l.218, `pbipFiles(name, tmsl, report)` l.224 (`<Name>.pbip`, `<Name>.SemanticModel/…`, `<Name>.Report/…` byPath `../<Name>.SemanticModel`). Reverse deps: kit, fabric. 85%.

#### `scripts/lib/powerbi/fabric.mjs` (219)
Consts `FABRIC` l.15 (`https://api.fabric.microsoft.com/v1`), `PBI` l.16 (`https://api.powerbi.com/v1.0/myorg`), `SCOPES` l.17, `CLIENT_ID` l.22 = `$PBI_CLIENT_ID` or Power BI Desktop public client `ea0616ba-638b-4df5-95b9-636659ae5121`, tenant `$PBI_TENANT`||`organizations`, `CACHE` = `$PBI_TOKEN_CACHE` || `~/.tableau-to-powerbi/token-cache.json` (mode 0600). Functions: `readCache` l.28, `writeCache` l.29, `tokenRequest` l.34, `getToken(audience='fabric')` l.41 (env `FABRIC_ACCESS_TOKEN`/`POWERBI_ACCESS_TOKEN` win; refresh-token cache; device-code flow printing to stderr), `api(method,url,body,audience)` l.82 (429 retry ×5), `lro(resp)` l.103, `listAll(url)` l.123, `resolveWorkspace(ws)` l.134, `upsertItem(wsId, kind, displayName, definition, replace)` l.141 (refuses overwrite unless `replace`), `publishPbip({name, workspace, replace, tmsl, report, refresh})` l.154 (semantic model + report bound `byConnection` pbiServiceXmlaStyleLive), `refreshDataset(wsId, datasetId)` l.182, `getItemDefinition(workspace, kind, nameOrId, format)` l.196, `reportDatasetId` l.209, `executeQuery(wsId, datasetId, dax)` l.214. Agents-only in this folder (publish is "files only" in BI Migrator). 35%.

#### `scripts/lib/powerbi/desktop.mjs` (298)
`findDesktop()` l.18 (`$PBI_DESKTOP_EXE`, Program Files paths, Store install via Get-AppxPackage), `projectCopy(pbipDir,pageId)` l.34, `pageIds(pbipDir)` l.51, `session({exe,pbip,queries,screenshot,timeoutSec=240,keepOpen})` l.67 (writes embedded PowerShell `PS` l.183-298 to temp, runs it: launches PBIDesktop, finds msmdsrv port, ADOMD connects, full refresh, reads TMSCHEMA partitions/columns/measures errors, empty tables, runs each DAX query (≤2000 rows), optional PrintWindow screenshot, closes only processes it started), `openWithData({exe,pbip,timeoutSec=300})` l.82 (keepOpen), `runDesktop({exe,pbipDir,queries,screenshotDir,pages,timeoutSec,log})` l.86, `assessVisuals(visuals, run, {crowded=50, slices=12, legend=30})` l.115 (findings: open, refresh, column, measure, no-tables, no-visuals, query, empty, blank-measure, single-point-axis, crowded-axis, too-many-slices, crowded-legend, date-as-text), `findingsMarkdown(findings, run, {title})` l.169. Grep: server references Desktop? (`agent.py` Power BI stage mentions model-export; open-in-Desktop functionality may be in server — see P-other parts). Within this partition: used by desktop-check.mjs. 35%.

#### `scripts/lib/powerbi/sqlreport.mjs` (136)
`selectOutputColumns(sql)` l.9 (outermost SELECT list names; null for `*`), `warehouseName(col, dialect)` l.69 (UPPER snowflake/oracle, lower postgres/redshift), `inferType(name, values)` l.76, `addQueryTable(kit, {name, conn, sql, columns, description})` l.91, `AGG` l.99, `aggregateRows(rows, dims, measures)` l.112, `aggKey(a)` l.133. Reverse deps: vendored copy used by `compile/frontends/hex/vendor/hex.mjs:12`; this copy agents-only. 25%.

#### `scripts/lib/powerbi/zip.mjs` (48)
`readZip(buf)` l.5 (EOCD scan; store/deflate; Map name→thunk), `isZip(buf)` l.38, `workbookXmlFromBuffer(buf)` l.41 (.twb/.tds from .twbx/.tdsx). Not imported by any writer file here (reader-side helper); a separate copy exists at `compile/frontends/cognos-direct/zip.mjs`. Dead in writer context. 10%.

### 3.7 `write/write-quicksight/` (deterministic builder; runtime uses an identical vendored copy)

#### `SKILL.md` (37), `MANIFEST.json` (12), `refs/from-bi-summary.md` (56)
SKILL credentials: `AWS_ACCOUNT_ID`, `AWS_DEFAULT_REGION`, `AWS_REGION`. MANIFEST origin `shared/lib/quicksight` (3 files; the extra `scripts/lib/powerbi/daxfmt.mjs` is **not listed** in MANIFEST but exists, byte-identical to write-powerbi's, needed by qskit's `import '../powerbi/daxfmt.mjs'`). Mapping tables in §6.2.

#### `scripts/lib/quicksight/qskit.mjs` (791) — `QsKit`
Constants: `ACCOUNT='__AWS_ACCOUNT_ID__'`, `REGION='__AWS_REGION__'`, `DS_PLACEHOLDER='REPLACE-WITH-DATA-SOURCE-ID'`, `GRID_COLS=36`, `MAX_ROW_SPAN=21` (l.20-24); helpers `slug(s,n=40)` l.26, `qsName` l.28 (strips `{}`; ≤127), `qsRef` l.29, `paramName` l.30 (alphanumeric), `qsStr(s)` l.31 (gap if both quote kinds), `isAtom(e)` l.39, `paren(e)` l.54, `KIND_OF` l.57, `TYPE_OF_KIND` l.58, `NUM_AGG` l.59, `GRANULARITY` l.60, `AGG_LABEL` l.61, `WELLS` l.64 (kinds kpi, gauge, bar, line, pie, table, pivot, combo, scatter, heatmap, treemap, funnel, waterfall, filledMap, geoMap with well names/caps), `GEO_ROLES` l.82, `FILLED_ROLES` l.83, `MEASURE_WELLS` l.84, `WELL_ORDER` l.85, `SORTABLE` l.86, `VISUAL_KINDS` l.87.
Class `QsKit` l.89: `constructor({tool, name, prefix})` l.90; `gap/warn/warnOnce`; `uid(base,n=48)` l.111; `dataset({key, name, connection})` l.121; `physical(ds, {kind, catalog, schema, table, sql, name, columns})` l.133 (RelationalTable or CustomSql with placeholder data-source ARN; no columns → gap); `leaf(ds, pid, alias, renames)` l.149; `geoTag(ds, leaf, col, role)` l.166; `geoRole` / `filledMapOk`; `join(ds, left, right, type, pairs, alias)` l.179 (INNER/LEFT/RIGHT/OUTER; OnClause `{a} = {b} AND …`; duplicate col names error); `finish(ds, root)` l.193; `datasetFilter(ds, expr)` l.199 (FilterOperation); `calc(ds, name, expr, {kind='num', agg=false, source})` l.208; `info(ds,col)` l.216; `field(ds, col, role 'dim'|'measure', {agg, granularity, label})` l.226 (Categorical/Date/Numerical dimension & measure fields; text measures only COUNT/DISTINCT_COUNT; date measures COUNT/DISTINCT_COUNT/MIN/MAX); `sheet(name,{width=1280})` l.258; `visual(sheet, kind, spec, box)` l.265 (well caps, single dataset per visual — gap "fields from two datasets in one visual", geo checks, bar/line colors ⇒ 1 value, orientation/arrangement, sort config); `textBox(sheet, text, box)` l.326; `col` l.335; filters `categoryFilter` l.340, `textFilter` l.351, `numericRange` l.359, `numericEquals` l.368, `timeRange` l.373 (static or RollingDate expr), `relativeWindow(ds,col,{unit,first,last})` l.393, `relativeDates` l.408, `topBottom` l.415; `filterGroup(sheet, filters, {visualIds})` l.426 (SINGLE_DATASET, ALL_VISUALS or SELECTED_VISUALS); `filterControl(sheet, filter, {kind dropdown|slider|date|relative, title, multi, min, max, step})` l.439; `param(name,{type STRING|INTEGER|DECIMAL|DATETIME, defaults})` l.457; `paramControl(sheet, name, {kind dropdown|slider|text|date, …})` l.477; `planVisual(entry)`; `layout(sheet)` l.497 (pixel boxes → 36-col square grid, controls band 9×3 on top, overlap push-down); `definition()` l.537; `dataSourceFor(ds, sources)` l.564 (`sources[key] ?? sources[class] ?? sources['*']`); `build({sources, importMode='DIRECT_QUERY'})` l.573 → `{datasets, analysis, dashboard (CSV export ENABLED), dataSourcesNeeded, errors}`.
Module functions: `dedupeCols` l.599, `clamp`, `niceStep` l.604, `collectIdentifiers` l.610, `validate({datasets, analysis, params, datasetModels})` l.619 (id charset, map keys, join operands & OnClause regex, single root logical table, ≤2048 cols, calc field refs `{col}` / `${param}` exist, balanced parens, alphanumeric parameter names, unique ids/FieldIds, filter-control→filter scope, layout coverage/overlap/bounds, map geospatial wells, non-empty sheets/visuals), `writeOutputs(out, res, {reportMd})` l.744 (writes `quicksight/datasets/*.json`, `analysis.json`, `dashboard.json`, `datasources-needed.json`, `validation.json`, `gaps.json`, `parity-plan.json`, `summary.json`, `calcs.json`, `migration-report.md`; expects `res.built`, `res.gaps`, `res.warnings`, `res.plan`, `res.summary`), `migrationReportMd(res, {tool, source, notes})` l.762.
Reverse deps: compile uses `compile/backends/quicksight/vendor/quicksight/qskit.mjs` (byte-identical, `diff -q` clean) — so this file is agents-only. Importance (as reference) 60%.

#### `qsdeploy.mjs` (158)
`ACTIONS` l.16 (dataset/analysis/dashboard IAM-style permission lists), `class AwsError` l.22, `awsCli({profile, region, tmpDir})` l.27 (spawns `aws quicksight <cmd> --cli-input-json file://…`; Windows `aws.cmd` fallback), `fill` l.54 (replaces placeholders), `principalArn(owner, {account, region, namespace='default'})` l.57, `loadOutput(work)` l.65, `resolveIdentity({account, region, run})` l.74 (`AWS_ACCOUNT_ID`, `AWS_REGION`/`AWS_DEFAULT_REGION`, else `sts get-caller-identity`), `settle` l.83, `exists` l.94, `deploy({work, account, region, identityRegion, profile, owner, namespace, run, dashboard=true, log, pollDelay})` l.102 (refuses if `validation.json` has errors or data-source placeholder remains; create-or-update datasets, analysis, dashboard + permissions; publishes new dashboard version; writes `deploy.json`). **Idempotent update = overwrites same ids** (contrasts with "never overwrite" rule). Vendored identical copy in compile (`build.mjs:1116` prints the `node -e import(...qsdeploy.mjs).deploy(...)` instruction). 40%.

#### `qsparity.mjs` (150)
`parseCsv` l.10, `norm` l.32, `AGG_WORDS` l.33, `DATE_WORDS` l.34, `candidates(f, side)` l.37, `widen` l.51, `num` l.64, `keyVal` l.74, `close` l.87, `compareVisual(plan, srcRows, qsRows, tol)` l.95 (QuickSight side = dashboard "Export to CSV" saved as `<VisualId>.csv`; no query API), `parityReportMd(title, results)` l.140. Not vendored into compile; agents-only. 25%.

#### `scripts/lib/powerbi/daxfmt.mjs` (11) — duplicate of §3.6 daxfmt; exists only to satisfy qskit's relative import. 15%.

### 3.8 `write/write-streamlit/` (deterministic builder; runtime-imported by compile)

#### `SKILL.md` (38), `MANIFEST.json` (13), `refs/from-bi-summary.md` (34)
No credentials for file output. MANIFEST origin `shared/lib/streamlit` (4 files). Mapping in §6.3.

#### `scripts/lib/streamlit/appgen.mjs` (237)
Spec documented l.4-12 (`name, source, dialect, connectionNote, params, filters, elements, pages`; SQL placeholders `{{p:<id>}}` and `{where}`). Exports: `writeApp(dir, files)` l.20 (replaces dir but **preserves `.streamlit/secrets.toml`**), `sqlText(sql)` l.34 (escapes `:` for SQLAlchemy text), `paramRef(pid)` l.37, `pyStr(s)` l.39, `py(v)` l.45, `slug(s,max=40)` l.56, `layoutRows(items, width)` l.60, `generateApp(spec)` l.183 → `{files, pageFile, constName}`. Internal: `uniq` l.70, `queriesPy(spec, constName)` l.79 (PARAMS, FILTERS, QUERIES), `chartCall(e,q)` l.130 (bar, line, area, pie/donut, scatter, heatmap, kpi, pivot, map → map_points, default table — **no `column` case**, so a `column` element renders as a table unless the caller maps it to `bar`), `pagePy(spec, page, constName)` l.149 (`st.header`, `sidebar(...)`, `st.columns` per row).
Generated files: `pages/<slug>.py`, `queries.py`, `common.py`, `parity_export.py`, `streamlit_app.py` (`st.navigation`), `requirements.txt` (streamlit>=1.40, altair>=5, pandas>=2, sqlalchemy>=2 + dialect packages), `.streamlit/secrets.toml.example` (`[connections.warehouse] url=…`), `.gitignore`, `README.md`.
Reverse deps: `compile/backends/streamlit/build.mjs:24` (`generateApp, slug, layoutRows`). Importance 90%.

#### `scripts/lib/streamlit/sqlgen.mjs` (297)
`class TranslationGap` l.9 (separate class from daxfmt's!), `UNITS`, `unit()`, `base` dialect object l.20-67 (quoting, casts, extract, dateTrunc, dateAdd, len/left/right/substr/position, median via PERCENTILE_CONT, stdev/variance, log, mod, nullSafeEq, today/now, boolValue/boolCond, url, packages), `make(name, over)`; `DIALECTS` l.73: snowflake (l.74), postgres (84), redshift (95), sqlserver (104), bigquery (139), databricks (162), mysql (178), sqlite (199) each with SQLAlchemy URL template and pip packages; `CLASS_TO_DIALECT` l.251; `dialectFor(cls)` l.258; `dateDiff(D, u, a, b)` l.265 (calendar-boundary semantics); `buildSelect(D, {dims, measures, from, where, having, order})` l.283 (`WHERE 1 = 1 … {where}`; ordinal GROUP BY except SQL Server); `valuesSql` l.296; `rangeSql` l.297. Reverse deps: `compile/backends/streamlit/build.mjs:23`, `compile/backends/streamlit/sql.mjs:13`. Importance 90%.

#### `scripts/lib/streamlit/runtime-py.mjs` (498)
Two string constants: `COMMON_PY` l.5 (Python module written as `common.py`: `CONNECTION="warehouse"`, `TTL=600`, dataclasses Query/Param/Filter, `build_sql(q, state)` l.57, `_conn` l.108, `run(q, state)` l.112 (cached), `_values`, `_bounds`, `default_state`, `_param_widget`, `_filter_widget`, `sidebar(filter_ids, param_ids, page)` l.214, `fmt`, Altair helpers `bar_chart` l.316, `line_chart` l.335, `pie_chart` l.350, `scatter_chart` l.357, `heatmap` l.367, `kpi` l.378, `table` l.388, `pivot` l.395, `map_points` l.406) and `PARITY_EXPORT_PY` l.412 (`engine()` l.437, `cell()` l.456, `main()` l.464: runs every query with the source's saved filter state → `<element>.csv` / `<element>.error.txt`). Reverse deps: appgen (runtime via compile). 80%.

#### `scripts/lib/streamlit/parity.mjs` (57)
`readElementCsv(dir, eid)` l.10, `runExport(appDir, outDir, python)` l.19 (requires `.streamlit/secrets.toml`), `asTargetRows(plan, rows)` l.31 (reshapes for powerbi `compareVisual`), `tableauDisplay(deriv, v)` l.44 (month/day names). Agents-only (not imported by compile). 25%.

### 3.9 `write/write-tableau/` (agent-authored)

#### `SKILL.md` (36), `MANIFEST.json` (11), `refs/from-bi-summary.md` (57)
Credentials: `TABLEAU_API_VERSION`, `TABLEAU_DB_PASSWORD`, `TABLEAU_DB_USERNAME`, `TABLEAU_PAT_NAME`, `TABLEAU_PAT_SECRET`, `TABLEAU_SERVER_URL`, `TABLEAU_SITE_CONTENT_URL`. Step 3: "begin from a Desktop-saved .twb for the same connection type". MANIFEST origin `plugins/powerbi-to-tableau/skills/powerbi-to-tableau`. Mapping §6.4.
Note: capability-matrix calls Tableau "agent-authored", but `compile/backends/tableau/` now builds .twb deterministically with its own vendored `xmlw.mjs`, `calc.mjs`, `sheets.mjs`, `tds.mjs` (see compile partition) — the SKILL/readiness text is stale relative to compile.

#### `scripts/lib/xmlw.mjs` (36)
`escAttr` l.4, `escText` l.7, `el(name, attrs, children)` l.10, `text(s)` l.13, `render(node, depth)` l.15 (single-quoted attributes like Desktop), `hash(s, n=32)` l.27 (sha1 upper), `uuid(s)` l.28 (`{8-4-4-4-12}`), `br(s)` l.34 (`[name]` with `]]`). Compile uses its own copy in `compile/backends/tableau/vendor/xmlw.mjs` (diff empty → identical). Agents-only. 30%.

#### `scripts/lib/tableau-rest.mjs` (78)
`V()` API version default `3.21`; `server()`; `signIn()` l.19 (PAT, caches session); `treq(method, rel, {body, headers, raw})` l.35; `findProject(name)` l.46; `publishWorkbook({name, twb, projectId, overwrite, embed})` l.55 (multipart/mixed; embeds `TABLEAU_DB_USERNAME/PASSWORD` for listed servers; `skipConnectionCheck=true`); `workbookViews(wbId)` l.71; `viewDataCsv(viewId)` l.76. Agents-only (publish is not done by BI Migrator). 25%.

### 3.10 `write/write-omni/` (agent-authored)

#### `SKILL.md` (35), `MANIFEST.json` (10), `refs/from-bi-summary.md` (35)
Credentials `OMNI_API_TOKEN` (Organization API key; dashboard import rejects personal tokens), `OMNI_BASE_URL`. MANIFEST origin `plugins/powerbi-to-omni/skills/powerbi-to-omni`. Mapping §6.5. Again stale vs `compile/backends/omni/` (deterministic build.mjs/sql.mjs exists).

#### `scripts/lib/omni-api.mjs` (90)
`base()` l.8 (strips trailing `/api`), `token()` l.13, `omni(method, path, body)` l.19 (429 retry ×6), `getModel(modelId)` l.34, `publishModel({modelId, files, branchName, merge, commitMessage})` l.41 (creates BRANCH model, appends to existing `relationships`, posts YAML `mode:'combined'`, validates, merges only with `merge` and no issues; default commit message still "powerbi-to-omni"), `createDashboard(payload, api='v2')` l.71 (`/api/v2/documents` or `/api/unstable/documents/import`), `runQuery(query)` l.76, `rowsOf(r)` l.82. Not imported by compile (grep). Agents-only. 30%.

