# BI Migrator (`bi-migrator_1/`): high-level overview

> **How this was built.** I read these files in full: the docs (`HANDOVER.md`, `server/README.md`, `BIM_Agents/README.md`, `BIM_Agents/BIM_AGENTS.md`, `BIM_Agents/compile/README.md`, `bi-migrator-handoff/CLAUDE.md`, `docs/mcp-and-tools-plan.md`), the dependency files, and the core pipeline code (`server/bim/pipeline/stages.py`, `orchestrator.py` `_run_job`/`_summary`/`_context`, parts of `compiled.py`, `agent.py`, `core/fallback.mjs`, `compile.mjs` usage, `contracts/bi-summary.md`). I also searched the whole tree for routes, models, TODOs and duplicates.
> **What wasn't read line by line:** the ~130k lines of reader/compiler internals (`BIM_Agents/read/*`, `compile/frontends/*`, `compile/backends/*`). Eleven parallel reader agents were sweeping them, but all stopped early when the org hit its API spend limit. Statements about those parts come from the docs and are marked where it matters.
> No `.git` folder is present, so there's **no git history**. The timeline below comes from dated notes in the docs.

---

## 0. TL;DR

| | |
|---|---|
| **What** | A local web app ("PalTech BI Migrator") that converts a BI report from any of **17 source tools** into a project for one of **5 target tools** (80 routes). |
| **Why** | To replace hand-rebuilding reports, and the old "one converter per tool pair" approach, with one shared, human-approved middle format (the "BI summary"). |
| **Where** | Runs on your own PC: Python backend on `127.0.0.1:8765`, Angular UI, a Node.js "compiler", and Claude Code agents. Data lives in `~/.bi-migrator/`. |
| **When** | Each migration runs a fixed pipeline of stages (BI summary → Pre-check → Semantic model → Visuals and pages → Validation → Publish), started from the UI, with human review gates. Built 25 Nov – 9 Dec 2026. |
| **Who** | PalTech (the company name in the product). No git history; the docs read as written with Claude Code for one product owner **(inferred)**. |
| **How** | Read the source export → convert it to a neutral JSON summary that a person approves → generate target files (e.g. a Power BI PBIP project) → check numbers → download. Code does most of it; Claude is called only for what code can't translate. |

---

## Repo root: how `bi-migrator_1` relates to the other folders

- `bi-migrator/` is an **older snapshot** (handover dated **2026-11-27**). It still has the Sigma writer and no compiler, and it ships `__pycache__`/`egg-info` files.
- `bi-migrator_1/` is the **current version** (handover dated **2026-12-09**). It adds `BIM_Agents/compile/` (~680 new files), removes Sigma, and adds new pipeline modules (`compiled.py`, `connections.py`, `datacheck.py`, `sourcedata.py`) and the `.qvf` reader. About 1,047 files exist in both folders.
- The root `.claude/launch.json` (outside both folders) still points the web launcher at the **old** `bi-migrator/web`, and one config has a hard-coded path to a teammate's machine.

---

## 1. WHAT is it?

**Problem.** Companies moving from one BI tool to another (say Qlik → Power BI) usually rebuild every report by hand. This app reads the old report's files, explains its logic in plain English plus a tool-neutral formula, lets a person approve that explanation, and then generates the new tool's project from it, with number checks to prove the results match.

**Sources (17):** Cognos, Domo, GoodData, Hex, Looker, Metabase, MicroStrategy, Mode, Omni, Power BI, Qlik Sense/Cloud, QuickSight, Sisense, Spotfire, Streamlit, Tableau, ThoughtSpot.
**Targets (5):** Power BI, Tableau, QuickSight, Streamlit, Omni. Sigma was removed on 9 Dec. A tool can't target itself, so 17 × 5 − 5 = **80 routes** (`BIM_Agents/capability-matrix.json`).

**What gets migrated.** These are the sections of the BI summary contract (`BIM_Agents/contracts/bi-summary.md`), which is what every route carries:

| Item | Status | Evidence / note |
|---|---|---|
| Reports / dashboards: pages, visuals, layout | **Supported** | `pages[].visuals[]` with ~28 neutral visual kinds and 12-column grid positions; unknown visuals become `table` plus a gap |
| Data sources & connections | **Supported** (connection details only) | `data_sources`; Pre-check resolves host/db/schema into `connections.json` (`server/bim/pipeline/connections.py`). It never copies secrets or data. |
| Data model: tables, columns, relationships | **Supported** | `tables`, `relationships` |
| Calculated fields / measures | **Supported, with gaps** | `calculated_fields`, `metrics` (grain, windows, filters). What code can't translate goes to Claude or is listed as a gap. |
| Filters / parameters | **Mostly supported** | `filters`, `parameters`; the Power BI backend has **no what-if parameters** (HANDOVER "Not done") |
| Time intelligence (YTD, prior year…) | **Partial** | In the contract, but **not in the Power BI backend** (HANDOVER) |
| Interactions (drill, cross-filter) | **Partial (inferred)** | `interactions` is in the contract; backend coverage not verified |
| Security (row-level security, RLS) | **Partial** | `security` rule in the contract. Qlik Section Access → RLS is **not** supported (reported as a blocker gap); Cognos per-user security is a gap. The agent route builds RLS in Power BI Desktop. |
| Users / permissions | **Not supported** | Not found in the contract |
| Schedules / refresh | **Not supported** | Not found in the contract |
| Publishing to the target server | **Not supported** | "Publish" = download the files (`_files_only` in `orchestrator.py`) |
| Moving the data itself | **Partial** | Only `extract-to-warehouse` skills for Domo, Power BI and Tableau (land data into Snowflake etc.) |

**Inputs.** Uploaded export files per tool (`server/bim_mcp/read/uploads.py`, `web/src/app/core/source-uploads.ts`). For example: `.qvf`/`.zip` (Qlik), `.twb/.twbx/.tds` (Tableau), `.pbit`/`model.bim`/PBIP-as-zip (Power BI; `.pbix` is refused), LookML, ThoughtSpot TML, Omni YAML, and other tools' JSON/XML exports. Reports can also be **picked live from a connection** (Qlik Cloud works live; Tableau, Looker and Metabase listing is written but untried).

**Outputs** (per migration, in `~/.bi-migrator/runs/<job>/work/`):
- `01-read/source-extract.json` (what was read)
- `02-summary/bi-summary.json` + `.md` + `review.md` (the approved summary)
- `03-write-<target>/build/`: the target project (PBIP/TMDL for Power BI, `.twb` for Tableau, QuickSight JSON, a Streamlit app, Omni YAML), plus `build-plan.md`, `write-report.json`, `parity/` (number checks)
- `signoff.json` (human decisions). It all downloads as a zip (`GET /api/jobs/{id}/output`).

**Kind of software and stack.**
- **Local web app:** FastAPI backend + Angular single-page app. An Electron desktop shell is planned, not built.
- **Backend:** Python ≥3.11, FastAPI, Uvicorn, SQLAlchemy + **SQLite**, Pydantic, `cryptography` (Fernet), `mcp`, `jsonschema` (`server/pyproject.toml`).
- **Front end:** Angular 21, PrimeNG 21, RxJS, TypeScript 5.9 (`web/package.json`).
- **Compiler:** Node.js ES modules (`.mjs`), no npm dependencies.
- **Skills:** Ruby 3, Python, Node and shell scripts, copied from an earlier PalTech accelerator called **ATA**.
- **AI/LLM:** Anthropic **Claude via the Claude Code CLI** (`claude -p`), with models `claude-opus-5-5`, `claude-sonnet-5-5` and `claude-haiku-5-5` (`server/bim/settings.py` `MODELS`). It's used for:
  1. stage agents (agent route / fallback)
  2. quick summary calls (`server/bim/summarize.py`)
  3. the compiler's fallback for untranslatable expressions (`BIM_Agents/compile/core/fallback.mjs`, cached)
  4. the in-app Assistant chat (`server/bim/assistant.py`)
  5. "Ask for changes" (`pipeline/chatbot.py`)
  6. the test agent (`pipeline/test_agent.py`)
- **External MCP servers** (MCP = Model Context Protocol, a standard way to give an AI agent tools): Microsoft Power BI Modeling MCP, Atlassian Rovo (Jira/Confluence), a Git MCP, and Playwright.

---

## 2. WHY does it exist, and why is it built this way?

**Business reason.** `bi-migrator-handoff/CLAUDE.md` says it's a redesign of **q2p** (PalTech's Qlik → Power BI tool) into an **any-to-any** migrator, borrowing features from another tool called **Portage**. The promise in the UI: it runs locally and never changes the source report.

**Key design decisions** (all stated in the docs):

1. **Hub, not pair converters (N + M instead of N × M).** Every source is turned into one neutral **BI summary**, and every target is built from that summary. Adding a tool means one reader or one writer, not 17 new converters. *(BIM_Agents/README.md; CLAUDE.md decision 18)*
2. **A human approves the summary before anything is built.** The summary carries plain English (for people) plus a SQL-like **neutral formula** with `${Table.Column}` references (for machines). Rule: "nothing is silently dropped": every extracted item ends up in the summary or in a listed gap. *(BIM_Agents/README.md "Design rules"; checked by bim-verify)*
3. **Code first, AI as a fallback.** Until 2 Dec, Claude agents did every stage, at minutes and dollars per run. The **compiler** (`BIM_Agents/compile/`) now does read → summary → build in about a second. Claude only sees expressions the code can't lower, and each answer is cached. Any stage the compiler can't do falls back to the old agent route, "so a migration that worked before still works". *(HANDOVER; compile/README.md)*
4. **Direct readers per source; ATA as the fallback.** Each source has its own `frontends/<tool>-direct/` reader. The older route (ATA's `<tool>-to-powerbi` converter → read the Power BI model back) is only used if the direct reader fails. Reason given: fewer unresolved items (e.g. MicroStrategy 4 vs 13). *(HANDOVER 9-Dec)*
5. **The app holds the gates, not the AI.** Approvals and sign-offs are a person's decisions. The verify MCP server has no approve tool, the Assistant runs with read-only tools plus an in-app approval card, and secrets never enter prompts or `mcp.json` (only environment variables, masked in transcripts). *(server/README.md "Security"; HANDOVER "Approvals")*

---

## 3. WHERE do things live and run?

### Folder map (`bi-migrator_1/`)

| Path | Purpose | Key files |
|---|---|---|
| `HANDOVER.md` | **Current status**: what works, what changed, what's not done, test results | — |
| `server/bim/` | FastAPI app, DB models, settings, secrets, the Assistant | `main.py` (`create_app`, `run`), `models.py`, `settings.py`, `crypto.py`, `summarize.py`, `assistant.py` |
| `server/bim/api/` | REST endpoints under `/api` | `jobs.py` (migrations), `projects.py`, `data_sources.py`, `extensions.py`, `tests.py`, `system.py`, `assistant.py` |
| `server/bim/pipeline/` | **The orchestrator and stages** | `orchestrator.py` (`Orchestrator._run_job`), `stages.py`, `compiled.py`, `agent.py` (`ClaudeCodeAgent`), `precheck.py`, `connections.py`, `datacheck.py`, `needs.py`, `doctor.py` |
| `server/bim/catalog/` | Route catalog + built-in seed data | `capability-matrix.json` (identical copy of the one in BIM_Agents), `seed.json` |
| `server/bim_mcp/` | The app's own MCP servers | `read/` (uploads, Qlik incl. `.qvf` reader), `verify/` (contract checks, offline Power BI checks), `app/server.py` (Assistant actions + `approve`) |
| `server/tests/` | pytest suite (13 files, 87 test functions) | `test_pipeline.py`, `test_compiled*.py`, `test_api.py`… |
| `web/` | Angular UI | `src/app/app.routes.ts`, `src/app/pages/*`, `src/app/core/*`, `proxy.conf.json` |
| `BIM_Agents/contracts/` | **The hand-off formats** (most important spec) | `bi-summary.md` + `.schema.json`, `neutral-formula.md`, `source-extract.*`, `write-report.md` |
| `BIM_Agents/compile/` | **The compiler** (new, uncommitted) | `compile.mjs`, `core/` (neutral, validate, fallback, daxlower, pbimodel, render), `frontends/` (31 folders), `backends/` (5), `tests/` (~206 tests + fixtures) |
| `BIM_Agents/read/read-<tool>/` | 17 "read skills": instructions + scripts for an agent to assess/extract a source (from ATA) | `SKILL.md`, `MANIFEST.json`, `scripts/`, `assessment/`, `samples/` |
| `BIM_Agents/write/write-<tool>/` | 5 "write skills" for the agent route | `SKILL.md`, `refs/from-bi-summary.md`, `scripts/lib/` |
| `BIM_Agents/agents/` | Agent briefs per role | `bi-read-handoff.md`, `bi-summarizer-agent.md`, `bi-write-handoff.md`, `bi-migration-orchestrator.md` |
| `BIM_Agents/bi-summarizer/`, `common/`, `_tools/` | Summarizer skill; shared gate scripts (not run by the app); provenance scripts (unused) | — |
| `bi-migrator-handoff/` | Design spec: decisions 1–22, screen mockups, PalTech design system | `CLAUDE.md`, `design/screens/*.dc.html` |
| `docs/` | Original MCP/tools research plan (partly historical) | `mcp-and-tools-plan.md` |

### Entry points
- **Backend:** `python -m bim.main [--port 8765] [--reload]` → `bim/main.py:run()` → `create_app()`. Also installed as the `bim-server` script.
- **Front end:** `npm start` in `web/` (dev server on :4200, proxies `/api` to :8765), or the backend serves the built `web/dist`.
- **Compiler (standalone or called by the server):** `node BIM_Agents/compile/compile.mjs --from <src> --to <tgt> --app <export> --run <run dir> [--stage summary|write|all] [--reader auto|direct|ata] [--llm off|claude] [--write-extract] [--connections file]`.
- **MCP servers:** `python -m bim_mcp read|verify|app`, started by the backend per stage.

### Config, credentials, logs, outputs
- **Environment variables** (server/README.md): `BIM_DATA_DIR` (default `~/.bi-migrator`), `BIM_AGENT` (`claude` / `dry-run` / `auto`), `BIM_AGENTS_DIR`, `BIM_STAGE_TIMEOUT` (1800 s), `BIM_MAX_PARALLEL` (2), `BIM_SEED`, `BIM_COMPILE` (`0` = off).
- **App settings** (model, run mode, gates, max turns, gap/parity policy) live in the SQLite `AppSetting` table and are edited in the UI's Settings page.
- **Credentials:** entered in the UI (Connections, Customize → MCP servers). They're stored **encrypted with a Fernet key kept in the data folder** (`server/bim/crypto.py`) and passed to agents only as process environment variables (`server/bim/signin_env.py`). Atlassian sign-in tokens stay in `~/.mcp-auth`. *No `.env` files exist in the repo.*
- **Logs and outputs:** each stage attempt has its own folder in `~/.bi-migrator/runs/<job>/` (transcript, `mcp.json`). Activity events go to the DB. Compiler cache: `~/.bi-migrator/compile-cache/`. Qlik data copies: `Documents\BI Migrator data\<migration>`.

### Data flow and where it runs
Source files are uploaded or fetched from the source tool's API (Qlik Cloud Engine API). Work happens in local folders. Target files are produced for you to **download**. Nothing is pushed to a target workspace.
Everything runs on **one Windows PC** (the docs assume Windows: PowerShell commands, the venv in `%LOCALAPPDATA%`, `os.startfile` to open Power BI Desktop). The server listens on 127.0.0.1 only. **There is no Docker, no CI pipeline (`.gitlab-ci.yml` not found) and no cloud deployment.** Claude calls go out to Anthropic's API through the Claude Code CLI. CLAUDE.md decision 11 flags this as an open privacy question against the UI's "nothing is sent" promise.

---

## 4. WHEN does each part run, and how did the project evolve?

### One migration, start to finish (`server/bim/pipeline/orchestrator.py`, `stages.py`)
1. **Create:** New migration in the UI → `POST /api/jobs` (`api/jobs.py`) creates a `Job` row. The report is uploaded (`PUT /api/jobs/{id}/source`) or picked from a connection (`bim_mcp/read/qlik_cloud.py` reads a Qlik Cloud app in the background).
2. **Analyse (Qlik only):** `bim_mcp/read/qlik.py` scores complexity and fills the Analysis/Scope tabs. Other sources show an "Uploaded" card.
3. **Queue:** the job goes to the run queue (`Orchestrator.submit`). Worker threads (`BIM_MAX_PARALLEL`) pick it up in `_run_job`.
4. **Every stage** goes through: needs check (`needs.py`) → "Before" gates → the work → "After" gates (bim-verify contract checks) → stop at a review gate or continue.
5. **BI summary** starts automatically right after the read, even before you press Start (`_summary`). It tries, in order:
   1. `compiled.summarize` (the compiler writes `02-summary/` and the extract, ~1 s)
   2. `summarize.run` (parallel one-shot Claude calls)
   3. the `bi-summarizer-agent` (and the `bi-read-handoff` read agent first, if no extract exists)
6. **Pre-check** (`precheck.run`, no agent): rebuilds the extract, checks blocking questions and what the build needs, and resolves each data source → `connections.json`. **Approving this gate approves the summary** (written into `review.md`). In Automatic mode it is auto-approved.
7. **Semantic model:**
   - Compiled route: `compiled.build` runs `compile.mjs --stage write`, building the **whole** target project offline.
   - Agent route: the `bi-write-handoff` agent with the Power BI Modeling MCP, with a pause for you to sign in to the data source in Power BI Desktop (`POST /jobs/{id}/desktop/connected`).
8. **Visuals and pages:** compiled route just checks the build exists (`compiled.pages`); the agent route builds the pages.
9. **Validation** (`_validation`): for Power BI, an offline project check and number checks from data in the upload (`datacheck.py`, for `.qvf`/`.twbx` uploads), then the agent writes `write-report.json`.
10. **Publish** (`_files_only`): no agent. Files are ready to download and the job is marked `published`.

Job states: `draft → queued → running → waiting ⇄ approve/reject → … → published` (also `failed` / `cancelled`; re-run makes a new attempt with your feedback).

### What triggers a run and which mode to use
- **Manual, from the UI** (Start / Approve / Re-run from here / Restart), or by the **Assistant** through the `bim-app` MCP (each action needs your approval card). There's no scheduler and no CI trigger.
- **Run mode:** *Automatic* (the default in `settings.py`) runs straight through. *Review each stage* stops at the gates you pick.
- `BIM_AGENT=dry-run` walks the stages without doing real work: safe for trying the UI, and never compiles. `BIM_AGENT=claude` does real runs.
- `BIM_COMPILE=0` forces the agent route.
- Settings → Defaults decides whether open gaps and "not run" number checks **hold** a migration or are just listed (the default is to list).
- Compiler flags: `--reader direct|ata|auto`, `--llm off|claude`, `--skip-review-gate` (draft builds only).

### Timeline (from dated docs; no git history available)
| Date (2026) | Milestone |
|---|---|
| 25 Nov | Design handed over from a claude.ai chat; Angular 21 + PrimeNG chosen |
| 26 Nov | Architecture copied from an internal app "t2p"; backend, bim-verify, Qlik reader, first real Qlik → Power BI conversion; MCP plan doc |
| 27 Nov | Switched to the skills hub (Read → Summary → Write); sample data wiped. **= the older `bi-migrator/` snapshot** |
| 30 Nov | The only git commit ("Initial commit", per HANDOVER) |
| 2–6 Dec | The compiler; uploads for all sources; `.qvf` reader; offline Power BI validation |
| 9 Dec | Sigma removed; direct readers for every source; tests: **104 pytest passed, 456 compiler tests passed**. **= `bi-migrator_1/`** |

- **Contributors:** not determinable without git. The root `.claude/launch.json` contains one developer's local path, and the handover is written to a single product owner ("your Live Test connection").
- **Status: advanced prototype / PoC (inferred).** `compile/README.md` calls itself a "prototype". HANDOVER says no compiled route has run end-to-end through the app on a real customer report, and **nothing after 30 Nov is committed**.
- **TODO/FIXME:** 21 grep hits, but only **~9 real ones**:
  - Hex and Mode assessments are unbuilt (3 TODOs each in their `assessment/SKILL.md`)
  - 2 "TODO(on-access)" in the Domo scripts
  - 1 in `read-sisense/refs/sisense-rest-api.md`
  - The rest are placeholder text (`X,XXX`) or descriptions of `/* TODO */` markers that generated output contains.

  Unfinished work is tracked in **HANDOVER "Not done"** instead:
  - publishing to targets (bim-write)
  - sign-in checks for Power BI/Fabric, Omni and ThoughtSpot
  - Analysis tab for non-Qlik uploads
  - Power BI backend gaps: time intelligence, what-if parameters, RLS from Section Access
  - QlikView `.prj` files
  - lint, warehouse checks and image comparison in bim-verify
  - Electron packaging
  - Angular templates not compiled on Node 20.12 (needs 20.19+)
  - known-broken scripts: `extract-pbir.py` and `extract-report-classic.py` (missing `pbi_viz_kind.py`), and `parse-twb-layout.rb` (missing `integer_dim`; one agent confirmed `integer_dim.rb` exists nowhere)

---

## 5. HOW, at a glance

```
 [Upload export / pick report from a connection]
                 │  (web: New migration → PUT /api/jobs/{id}/source)
                 ▼
 ┌──────────── READ ────────────┐
 │ compiler frontend <tool>-direct│──fail──▶ ATA converter route ──fail──▶ read agent (Claude + read-<tool> skill)
 └──────────────┬───────────────┘
                ▼  01-read/source-extract.json
 ┌──────── BI SUMMARY ──────────┐   untranslatable expressions ──▶ claude -p (cached)
 │ neutral JSON + plain English │──fail──▶ quick Claude calls ──fail──▶ summarizer agent
 └──────────────┬───────────────┘
                ▼  02-summary/bi-summary.json
 ┌──────── PRE-CHECK ───────────┐   ◀── 👤 you approve the summary (gate)
 │ needs, questions, connections│
 └──────────────┬───────────────┘
                ▼
 ┌── BUILD (Semantic model + Visuals) ──┐
 │ compiler backend → PBIP/.twb/QS JSON/│──fail──▶ write agent (+ Power BI Modeling MCP, Desktop sign-in)
 │ Streamlit app/Omni YAML              │
 └──────────────┬───────────────────────┘
                ▼  03-write-<target>/build/
 ┌──────── VALIDATE ────────────┐   bim-verify contract checks + number (parity) checks
 └──────────────┬───────────────┘   ◀── 👤 you sign off gaps / differences
                ▼
 [PUBLISH = download zip]  (pushing to the target tool: not built)
```

### Run it locally (as documented in HANDOVER / server README; I did not run it)
Prerequisites:
- Python 3.11+
- Node.js (≥20.19 for the Angular build; 22+ for some writers)
- the **Claude Code CLI** on PATH (only for real runs)
- optional: Power BI Desktop, Ruby 3

```powershell
# backend (venv outside the project because of Windows' 260-char path limit)
python -m venv "$env:LOCALAPPDATA\bi-migrator\venv"
cd bi-migrator_1\server
& "$env:LOCALAPPDATA\bi-migrator\venv\Scripts\python.exe" -m pip install -e ".[dev]"
$env:BIM_AGENT = "dry-run"     # safe; use "claude" for real runs
& "$env:LOCALAPPDATA\bi-migrator\venv\Scripts\python.exe" -m bim.main --port 8765
# front end (dev): cd ..\web; npm install; npm start   → http://localhost:4200
# or build once:   npx ng build                        → served at http://localhost:8765
# tests:  python -m pytest (server/)   ·   node --test BIM_Agents/compile/tests/
```

---

## 6. Glossary

- **BI (Business Intelligence) tool:** software for dashboards and reports (Power BI, Tableau, Qlik…).
- **Route:** one source → target pair (e.g. Qlik → Power BI). There are 80.
- **Source extract** (`source-extract.json`): a faithful copy of what was read from the source.
- **BI summary** (`bi-summary.json`): the neutral, plain-English description of the report that a person approves. It's the "hub".
- **Neutral formula:** SQL-like expression with `${Table.Column}` / `${metric:Name}` references, translated into each target's language.
- **Lowering:** translating a source formula (DAX, Qlik, Tableau calc…) into a neutral formula.
- **Frontend / backend (compiler):** frontend = reader for one source; backend = builder for one target.
- **Direct reader vs ATA route:** reading a tool's files straight to the summary, vs the older route through a Power BI model.
- **ATA:** PalTech's earlier "Any-to-Any Accelerator" with pair converters. Its code is copied ("vendored") into `vendor/` folders.
- **Skill:** a folder with `SKILL.md` instructions plus scripts that a Claude Code agent follows.
- **Agent:** a Claude Code CLI session given a brief (`BIM_Agents/agents/*.md`) and skills.
- **MCP server:** a tool server an AI agent can call (e.g. bim-verify, Power BI Modeling MCP).
- **Fallback lane:** the compiler's only AI call, for leftover expressions (`core/fallback.mjs`).
- **Gate:** a check or human approval between stages. **Sign-off:** a person accepting a gap or a number mismatch.
- **Gap:** something that can't be carried across, with severity blocker / degraded / cosmetic.
- **Parity check:** comparing a number in the source vs the target to prove they match.
- **Semantic model:** the data model layer (tables, relationships, measures) in Power BI.
- **PBIP / TMDL / PBIR:** Power BI's folder-based project format; its text model format; its report format. **PBIX:** packed binary (refused). **PBIT:** template.
- **DAX:** Power BI's formula language. **M / Power Query:** Power BI's data-loading language.
- **RLS:** row-level security (users see only their rows). **Section Access:** Qlik's version of it.
- **Set analysis:** Qlik's filtered-aggregation syntax. **LOD:** Tableau "level of detail" calcs (e.g. FIXED).
- **Beast Mode / MAQL / JAQL / MBQL / TML / LookML:** formula or model languages of Domo / GoodData / Sisense / Metabase / ThoughtSpot / Looker.
- **`.qvf`:** a Qlik app file. **Unbuild:** a Qlik app exported as a folder of files.
- **Dry run:** a pipeline walk with a stand-in agent that does no real work.
- **t2p / q2p / Portage:** other PalTech apps this one copies architecture or UI from.

---

## 7. What next

### Read first, in this order
1. `bi-migrator_1/HANDOVER.md`: current truth about status, stages and gaps.
2. `bi-migrator_1/bi-migrator-handoff/CLAUDE.md`: why things are the way they are (decisions 1–22).
3. `BIM_Agents/contracts/bi-summary.md` + `neutral-formula.md`: the central data format everything meets at.
4. `server/bim/pipeline/stages.py`: the stage list and what each one must produce (short).
5. `server/bim/pipeline/orchestrator.py`, especially `_run_job` and `_summary`: the run loop and compiled-vs-agent decisions.
6. `server/bim/pipeline/compiled.py`: when and how the server calls the compiler.
7. `BIM_Agents/compile/README.md`, then `compile.mjs`: the compiler's design and CLI.
8. `BIM_Agents/compile/core/fallback.mjs`: the only AI call in the compiler (batching, cache, validation).
9. `server/README.md`: API, security, MCP servers, the Assistant.
10. `web/src/app/app.routes.ts`: the screen map. Note that the migration tab titles are hard-coded to the "Sales Analysis" demo.

### Open questions for the team
1. When will the 2–9 Dec work be committed, and is `bi-migrator/` (the old folder) safe to delete?
2. Has any compiled route run end-to-end on a **real customer report**? Which routes are the priority to sell first?
3. Privacy: is sending report logic to Anthropic acceptable to clients, given the "nothing is sent until you publish" promise (decision 11)?
4. Plans for publishing to targets (bim-write), Fabric sign-in, users/permissions and schedules, none of which are in scope today.
5. Who owns the vendored ATA code, and how are ATA fixes synced (copy-and-retest, per compile/README)?
6. Are the "points to confirm with a tool expert" resolved? (Spotfire OVER, Sisense relationship direction, MicroStrategy calendar functions, GoodData BY)
7. Is Windows-only intended? Is an Electron/desktop package or server deployment planned?
8. Some docs are stale. `BIM_Agents/README.md` still says "6 writers / 97 routes", and `BIM_AGENTS.md` maps Pre-check→read agent and Semantic model→summarizer, which no longer matches `stages.py`. Which doc is authoritative?
9. Test counts differ: server README says 61, HANDOVER says 104 passed, and there are 87 test functions (parametrised tests may explain it). Is there a CI plan?
10. What happened to the `.claude/launch.json` setup? It still points at the old folder and a teammate's machine path.
