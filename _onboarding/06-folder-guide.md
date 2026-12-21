# BI Migrator: what every folder is for

Checked against the files on 2026-12-16. Every path starts from `bi-migrator_1/`. **(inferred)** marks my reading where the code or docs don't say it outright. "Copy" means the bytes are identical (checked by file hash, md5) unless the guide says otherwise.

## The project in one picture

```
bi-migrator_1/
├── web/                  the screens (Angular). Calls the server's /api
├── server/               the app's engine (Python). Runs migrations, stores data, runs checks
│   ├── bim/              the web server + the migration pipeline
│   ├── bim_mcp/          BI Migrator's own tools for Claude (MCP servers) + the gate checks
│   └── tests/            pytest tests for the server
├── BIM_Agents/           the migration know-how: agent briefs, skills, contracts, and the compiler
│   ├── compile/          the compiler (Node.js): converts reports by code, no Claude needed
│   ├── read/read-<tool>/ 17 "read" skills, one per source tool
│   ├── write/write-<tool>/ 5 "write" skills, one per target tool
│   ├── bi-summarizer/    the skill that writes the BI summary (used by Claude)
│   ├── agents/           the 4 agent briefs Claude follows
│   ├── contracts/        the formats of the hand-off files, and their schemas
│   ├── common/           optional gate scripts for the write skills
│   └── _tools/           the tools that generated this folder (not used at runtime)
├── docs/, .reference/, PROJECT_REFERENCE.md, HANDOVER.md   notes and documentation
└── bi-migrator-handoff/  design files and older UI templates (not used at runtime)
```

**How they connect:**
- `web` calls `server`.
- `server/bim/pipeline` runs either the compiler (`BIM_Agents/compile`) or Claude Code with an agent brief and skills from `BIM_Agents`.
- `server/bim_mcp/verify` checks every hand-off file against `BIM_Agents/contracts`.

---

## 1. `server/`: the engine (Python)

| File | Purpose |
|---|---|
| `pyproject.toml` | The Python package `bim-server`: FastAPI, SQLAlchemy, cryptography, mcp, jsonschema. The `bim-server` command starts `bim.main:run`. |
| `README.md` | Setup, architecture and environment variables. |
| `bim_server.egg-info/` | **Generated** by `pip install`. Not source; it's in `.gitignore`. |

### 1.1 `server/bim/`: the web server and the app's own logic

The package that runs when you start BI Migrator. It holds the HTTP API, the database, settings and secrets, and the migration pipeline.

| File | Purpose |
|---|---|
| `main.py` | Creates the FastAPI app: `/api/*` plus the built web app at `/`. |
| `config.py` | Reads environment variables once: `BIM_DATA_DIR` (database, key, run files; default `~/.bi-migrator`), `BIM_WEB_DIR`, `BIM_AGENTS_DIR`, `BIM_AGENT`, and others. |
| `db.py` | The SQLite engine and database sessions. |
| `models.py` | The database tables (SQLAlchemy): Project, Job, StageRun, StageMessage, Artifact, DataSource (with encrypted secrets), ChangeItem, settings, tests, extensions. |
| `views.py` | Turns database rows into the JSON shapes the web app expects. |
| `crypto.py` | Encrypts connection and MCP secrets with a key kept in the data folder. They are decrypted only for one run. |
| `security.py` | Request checks for a local API that holds secrets: the Host must be localhost, which blocks other websites from calling it. |
| `static.py` | Serves the built Angular app, falling back to `index.html` for in-app routes. |
| `common.py`, `ids.py` | Small shared helpers, and readable ids such as `JOB-2026-0112-01`. |
| `settings.py` | App settings: one validated JSON document. |
| `seed.py` | First-run data. Keeps the built-in extensions in step with `catalog/seed.json`, and adds the sample projects, connections and tests. |
| `platforms.py` | The list of tools and the 80 routes (17 readers × 5 writers, minus a tool onto itself), built from `capability-matrix.json`. |
| `questions.py` | The summary's open questions, answered in the app. A blocking question stops the writer. |
| `results.py` | Describes what each stage produced in plain terms (converted, not converted, what to do next) for the results screens. |
| `summarize.py` | The **quick summary fallback**: code builds the mechanical parts and Claude writes only the judgement. Used when the compiler can't summarize. |
| `assistant.py` | The Assistant chat in the menu. It can also plan work, create Jira issues and read or write Confluence. |
| `signin_env.py` | Turns a saved connection's sign-in into the environment variables a skill's scripts read (for example `QLIK_API_KEY`). |
| `vendor_checks.py` | The "Test connection" button: signs in to a BI tool from the backend, without logging the secret. |
| `eula.py` | Third-party licence acceptances. Microsoft's Power BI Modeling MCP blocks its tools until its licence is accepted. |
| `mcp_check.py` | Customize → test an MCP server: starts it and lists its tools. |
| `cleanup.py` | Settings → Keep run files: deletes transcripts and scratch files, keeps the hand-off files, and never touches `BIM_Agents`. |

#### `server/bim/api/`: the HTTP endpoints (one file per screen area)

| File | Endpoints |
|---|---|
| `jobs.py` | `/api/jobs`: migrations, upload, start, gates (approve or reject), re-run, stop, chat, checklist, scope. The largest server file. |
| `projects.py` | `/api/projects` |
| `data_sources.py` | `/api/data-sources`: the Connections page. Secrets can be written but are never sent back. |
| `extensions.py` | `/api/extensions`: the Customize page (skills, MCP servers, packages, utilities). |
| `tests.py` | `/api/tests`: the test library, and each migration's own tests. |
| `assistant.py` | `/api/assistant`: the menu chat. |
| `system.py` | `/api/system`, `/api/platforms`, `/api/settings`, `/api/activity`. |

#### `server/bim/catalog/`: built-in data the app ships with

| File | Purpose |
|---|---|
| `seed.json` | Built-in extensions (78, including the gate checks such as `ut3` and `ut7`), sample projects, connections, library tests, default settings and activity. |
| `capability-matrix.json` | A **copy** of `BIM_Agents/capability-matrix.json`, used only if `BIM_Agents` is missing (`platforms.matrix()`). |

#### `server/bim/pipeline/`: runs a migration, stage by stage

| File | Purpose |
|---|---|
| `orchestrator.py` | The heart of it: a queue and worker threads. Each stage runs: gates before → work → gates after → stop for review or continue. It also handles job states: queued, running, waiting, published, failed. |
| `stages.py` | The 7 stages, which agent and skills each one uses, and the goal text given to the agent. |
| `compiled.py` | The **compiled route**: runs `node BIM_Agents/compile/compile.mjs` for a stage instead of starting an agent (`summarize()`, `build()`, `pages()`, `ROUTES`, `needs()`). |
| `agent.py` | Agent runners. `ClaudeCodeAgent` builds a per-run plugin by linking skills from `BIM_Agents` and runs `claude -p`. `DryRunAgent` is a stand-in for demos. |
| `precheck.py` | The Pre-check stage (no agent): rebuilds the source extract, checks the summary, and checks what the build needs. |
| `connections.py` | Works out where each data source really lives and writes `connections.json`. |
| `needs.py` | Checks, as a stage starts, only what that stage is about to use (Node, Claude Code, Power BI Desktop and so on). |
| `doctor.py` | Settings → Check this computer: versions of every runtime and CLI. It replaces the 24 copies of doctor scripts in the Skills Export. |
| `datacheck.py` | Offline validation of a **Power BI** build (the way ATA does it). It applies only when the target is Power BI. |
| `sourcedata.py` | Uses data packed inside an upload (a Qlik `.qvf`, a Tableau `.twbx`) as test data. |
| `chatbot.py` | "Ask for changes": a read-only Claude chat about one migration. |
| `test_agent.py` | Runs one plain-English test (for example "compare total sales per region") against a migration. Despite the `test_` name, it's app code, not a test. |

### 1.2 `server/bim_mcp/`: BI Migrator's own MCP servers, and the gates

An MCP server is a small program that gives Claude extra tools. BI Migrator runs these with `python -m bim_mcp <name>`.

| Path | Purpose |
|---|---|
| `__init__.py`, `__main__.py` | Lists the servers (bim-read, bim-verify, bim-app; bim-write is planned) and starts one. |
| `paths.py` | Where `BIM_Agents` is: the embedded copy, or `BIM_AGENTS_DIR`. Nothing is read from skills installed elsewhere. |
| `app/server.py` | **bim-app**: BI Migrator's own actions for the Assistant chat, plus the approval gate. |
| `read/server.py` | **bim-read**: lets the agent read the uploaded source. |
| `read/core.py` | One entry point per source tool; only Qlik is wrapped so far. |
| `read/qlik.py`, `qlik_cloud.py`, `qlik_extract.py` | Qlik: read and score an export, fetch a Qlik Cloud app, and write `source-extract.json` without an agent. |
| `read/qlik/*.mjs` | Small Node helpers for Qlik (`read_qlik.mjs` loads the read-qlik skill's own parsers at run time; `qvf*.mjs` open `.qvf` files). |
| `read/uploads.py` | Which upload types each source accepts (lists copied from ATA). This is where a `.pbix` is refused. |
| `verify/core.py` | **The gate checks** the orchestrator runs: `assert_summary`, `assert_extract`, `assert_plan`, `assert_parity`, `assert_gaps_reviewed`, `record_approval`. Each file is checked against `BIM_Agents/contracts`. |
| `verify/server.py` | **bim-verify**: the same checks offered as tools to the agent. |
| `verify/pbi/*.mjs` | `pbipcheck.mjs` and `datacheck.mjs`: offline checks of a Power BI project, used by `pipeline/datacheck.py`. |

### 1.3 `server/tests/`: pytest

`test_api`, `test_pipeline`, `test_compiled` (and `_sources`, `_targets`), `test_connections`, `test_datacheck`, `test_read`, `test_skills`, `test_vendor_checks`, `test_verify`. Shared setup is in `conftest.py`, `verify_fixtures.py` and `fixtures/` (Qlik samples and others).

---

## 2. `BIM_Agents/`: the migration know-how

This folder is the "Skills Export". It started as a standalone set of Claude skills for migrating BI reports (Read → BI summary → Write). BI Migrator embeds it and later added a code compiler inside it (`compile/`).

| File | Purpose |
|---|---|
| `capability-matrix.json` | The master list of the 17 readers and 5 writers, with what each supports. The server builds its routes from it. |
| `README.md` | Overview of the Skills Export. The reference notes say some route counts in it are stale. |
| `BIM_AGENTS.md` | How BI Migrator uses this folder. **Its stage table looks out of date**: it gives Pre-check to `bi-read-handoff`, while `stages.py` today runs Pre-check with no agent and has a separate BI summary stage. |

### 2.1 `agents/`: the 4 agent briefs (instructions Claude follows)

| File | Role |
|---|---|
| `bi-read-handoff.md` | Arrow 1: runs the right `read-<tool>` skill and produces `source-extract.json`. |
| `bi-summarizer-agent.md` | The hub: turns the extract into `bi-summary.json`, `bi-summary.md` and `review.md`. |
| `bi-write-handoff.md` | Arrow 2: builds the target from the approved summary, checks parity and writes `write-report.json`. |
| `bi-migration-orchestrator.md` | Runs the whole chain. Inside BI Migrator this role is played by `orchestrator.py`, so the file is mainly for standalone use **(inferred from BIM_AGENTS.md)**. |

### 2.2 `bi-summarizer/`: the summary skill (for Claude)

| Path | Purpose |
|---|---|
| `SKILL.md` | How to write the BI summary from an extract. |
| `refs/source-constructs.md` | How each source construct becomes plain English plus a neutral formula. |
| `templates/bi-summary.template.md` | The `.md` template the agent fills in. The compiler doesn't use it; `core/render.mjs` writes the `.md` in code. |
| `examples/sales-overview.bi-summary.json` | A worked example. |

### 2.3 `contracts/`: the hand-off formats (the "hub" rules)

| File | Purpose |
|---|---|
| `source-extract.md` + `.schema.json` | Contract 1: Read → Summarizer. |
| `bi-summary.md` + `.schema.json` | Contract 2: Summarizer → Write. The gate `assert_summary()` checks the schema. |
| `neutral-formula.md` | The tool-neutral formula language. It is also pasted into Claude's prompt when Claude fills leftovers. |
| `write-report.md` | Contract 3: Write → person. |

### 2.4 `common/`: optional gate scripts for the write skills

| Path | Purpose |
|---|---|
| `scripts/doctor.*`, `assert-doctor-ran.*` | Environment check before a build. |
| `scripts/assert-outputs.*`, `assert-gaps-reviewed.*`, `assert-parity.*` | Checks on a build folder. |
| `scripts/lib/node_gates.*` | Shared library for those scripts. |
| `README.md`, `MANIFEST.json` | Says these are **optional**: "The write agent may use them as a pre-publish checklist." |

Every script exists twice, once in **Python** and once in **Ruby** with the same behaviour. The server doesn't call any of them: it uses `bim_mcp/verify/core.py` and `pipeline/doctor.py` instead.

### 2.5 `read/read-<tool>/`: 17 read skills (one per source)

Sources: cognos, domo, gooddata, hex, looker, metabase, microstrategy, mode, omni, powerbi, qlik, quicksight, sisense, spotfire, streamlit, tableau, thoughtspot.

Every read skill has the same layout:

| Sub-folder | Purpose |
|---|---|
| `SKILL.md`, `MANIFEST.json` | Instructions for Claude: how to extract one report or model and hand it on as `source-extract.json`. |
| `scripts/` | The extraction scripts (API calls, file parsers), with shared code in `scripts/lib/`. Example: read-powerbi has `extract-pbir.py`, `fabric-extract.py`, and `lib/powerbi/pbi-read.mjs` (the Power BI parser). |
| `assessment/` | A separate sub-skill: **inventory a whole tenant** and score how hard migration will be (counts, complexity, readout reports). Used for planning, not for converting one report. |
| `refs/`, `assessment/refs/` | Reference notes and scoring rubrics. |
| `extract-to-warehouse/` (powerbi, domo, tableau only) | Copies the tool's own data into a warehouse such as Snowflake, when the data lives inside the BI tool. |
| `converter/` (cognos, hex, metabase, streamlit) | Source code of ATA's converters (`.ts`, `.py`), kept for reference. The compiler's `cognos-direct` reader was ported from the cognos one; nothing runs these files directly **(inferred: no imports found)**. |
| `samples/`, `fixtures/` | Example exports for testing. |

**Who uses them:**
- On the **agent route**, Claude: the skill folders are linked into the run's plugin.
- The **compiler** keeps its own copies of some of the `scripts/lib` parsers (see section 3).

### 2.6 `write/write-<tool>/`: 5 write skills (one per target)

Targets: powerbi, quicksight, streamlit, tableau, omni.

| Sub-folder | Purpose |
|---|---|
| `SKILL.md`, `MANIFEST.json` | Instructions for Claude: build the target from the approved summary, check parity, write the report. |
| `refs/from-bi-summary.md` | The mapping from summary to target, written out for people and Claude. |
| `scripts/lib/<tool>/` | The builder libraries: write-powerbi's `kit.mjs` and `sqlexpr.mjs`, write-quicksight's `qskit.mjs`, `qsdeploy.mjs` and `qsparity.mjs`, write-tableau's `xmlw.mjs`, write-streamlit's `sqlgen.mjs`. |

The compiler **imports** some of these directly: `compile.mjs` imports `write-powerbi/.../args.mjs` and `kit.mjs`, and `core/validate.mjs` imports `sqlexpr.mjs`. For others it keeps a copy (see section 3).

### 2.7 `_tools/`: how the Skills Export was generated (not runtime)

`build_export.py` and `gen_docs.py` generated the skill folders, the `SKILL.md` files, the README and the capability matrix. `smoke-test.mjs` is a quick check. Nothing in the server or the compiler calls them.

---

## 2.8 `BIM_Agents/compile/`: the compiler (Node.js)

Converts a report **by code**: source → `bi-summary.json` → target. It is fast, repeatable, and needs no Claude call except for leftovers.

| Path | Purpose |
|---|---|
| `compile.mjs` | The command-line entry: `--from X --to Y --stage summary\|write\|all`. It picks the reader and writer, runs the approval check, and writes the run folder. |
| `README.md` | How the compiler works, and where its vendor code came from. |

### `compile/core/`: the shared middle (every source and every target uses it)

| File | Purpose |
|---|---|
| `neutral.mjs` | The neutral formula tree, `render()`, the plain-English templates, `Residue`. The most-used file in the project. |
| `pbimodel.mjs` | Power BI model + report → `bi-summary.json` (also used by every "ATA route" reader, see below). |
| `daxlower.mjs` | DAX → neutral formula, plus filters, grain, window and time intelligence. |
| `fallback.mjs` | The only place Claude is called: for leftovers, with a cache and checks. |
| `validate.mjs` | Checks the summary before review or build. |
| `render.mjs` | Writes the human-readable files: `bi-summary.md`, `review.md`, `build-plan.md`, the write report. |
| `extract.mjs` | Writes `01-read/source-extract.json` from what the reader saw, so no read agent is needed. |
| `sqlparams.mjs` | Replaces `${param:X}` in table SQL with the parameter's default value. |

### `compile/frontends/`: readers (source → summary). Most tools have **two**

| Kind | Folders | How it reads |
|---|---|---|
| **Direct reader** (`<tool>-direct/`) | cognos, domo, gooddata, hex, looker, metabase, microstrategy, mode, omni, quicksight, sisense, spotfire, streamlit, tableau, thoughtspot | Reads the tool's own files straight into the neutral summary. **Used first** (`--reader auto`). |
| **ATA route reader** (`<tool>/`) | domo, gooddata, hex, looker, metabase, microstrategy, mode, omni, quicksight, sisense, spotfire, streamlit, tableau, thoughtspot | Runs ATA's `<tool>-to-powerbi` converter (in `vendor/`), reads the Power BI result back, then uses `core/pbimodel.mjs`. **The fallback** when the direct reader fails. |
| `ata/runner.mjs` | (shared) | The glue for the ATA route: runs a converter, saves its Power BI files, and reads them back. |
| `powerbi/` | (only one) | Power BI has only this reader: it reads the project with `vendor/ata-powerbi`. |
| `qlik/` | (only one) | Qlik has its own reader (`index.mjs`, `lower.mjs`, `structure.mjs` + `vendor/q*.mjs`). |
| `cognos-direct/` | (only one) | Cognos has only a direct reader. |

`compile.mjs` says why both kinds exist: the ATA route "stays as the fallback until the direct reader covers everything it does".

### `compile/backends/`: writers (summary → target)

| Folder | Builds |
|---|---|
| `powerbi/build.mjs` | A Power BI project (PBIP). |
| `quicksight/build.mjs` | QuickSight datasets, analysis and dashboard JSON. Uses `vendor/quicksight/qskit.mjs` and `qsdeploy.mjs`. |
| `tableau/build.mjs` | A Tableau workbook (`.twb`). Also `formula.mjs` and `vendor/` (calc, sheets, tds, xmlw). |
| `streamlit/build.mjs` | A Streamlit app. Also `sql.mjs` and `vendor/ata-convert.mjs`. |
| `omni/build.mjs` | Omni model files and dashboards. Also `sql.mjs` and `vendor/omni-model.mjs`. |

`omni` and `tableau` also carry `vendor/powerbi/` (DAX and M parsers), and `quicksight` carries `vendor/powerbi/daxfmt.mjs`.

### `compile/vendor/ata-powerbi/`: the Power BI parser

`pbi-read.mjs` (entry), `tmdl.mjs`, `zip.mjs`, `mparse.mjs` (Power Query), `daxparse.mjs`, `daxfmt.mjs`, `calctable.mjs`. Used by `frontends/powerbi` and by every ATA route reader, through `ata/runner.mjs`.

### `compile/tests/`: Node tests

One test file per reader (`frontend-<tool>.test.mjs`, `frontend-<tool>-direct.test.mjs`) and per writer (`backend-<tool>.test.mjs`). Also `compile.test.mjs`, `frontends.test.mjs`, `core-sqlparams.test.mjs` and `helpers.mjs`. Sample inputs are in `fixtures/` and `fixtures-<tool>-direct/`.

---

## 3. Documentation and other root folders

| Path | What it is | Used at runtime? |
|---|---|---|
| `HANDOVER.md` | The product and engineering handover (updated 2026-12-09): the current status. | No |
| `docs/mcp-and-tools-plan.md` | Older plan for the MCP servers. Its own status notes say later work changed it. | No |
| `bi-migrator-handoff/` | Design files: `CLAUDE.md` (design decisions), `design/design-systems/` (PalTech colours and type tokens), `design/screens/` (screen mock-ups), `reference/` (two large older UI templates, q2p and Portage). | No |
| `PROJECT_REFERENCE.md`, `.reference/` (`BRIEF.md`, `tree.txt`, `sections/`) | Reference notes from an analysis run. Dated 2026-12-15, while the project files are dated 2026-12-10, so they look **added by earlier analysis sessions, not by the project's authors (inferred)**. | No |
| `docs/PROJECT_FINDINGS.md`, `docs/reference/` (`inventory.txt`, `dups.txt`, `dep_scan.*`, `progress.md`, helper `.py` scripts) | More notes from the same analysis work (2026-12-15). | No |
| `web/` | The Angular screens: `src/app/core` (API calls, stores, sample data), `src/app/pages` (one folder per screen), `src/app/ui` (shared components), `src/styles`. `dist/`, `.angular/` and `node_modules/` are **generated**. | Yes (the UI) |

---

## 4. Folders that do the same work: why, and what to change

None of these change behaviour. They are about clarity and maintenance. All are recommendations only; nothing has been changed.

### 4.1 The same Power BI kit, copied 13–23 times (biggest problem)

**What:** the same Power BI helper files, with identical bytes, appear in many places:

| File | Copies | Where |
|---|---:|---|
| `daxfmt.mjs` | 23 | 15 frontends' `vendor/powerbi/`, 3 backends, `compile/vendor/ata-powerbi`, read-powerbi, read-tableau, write-powerbi, write-quicksight |
| `daxparse.mjs` | 17 | 13 frontends, omni and tableau backends, `compile/vendor/ata-powerbi`, read-powerbi |
| `args.mjs` | 16 | 14 frontends, read-qlik, write-powerbi |
| `parity.mjs`, `pbip.mjs`, `mquery.mjs` | 15 each | frontends (+ write-powerbi for parity and pbip) |
| `kit.mjs`, `sqlexpr.mjs`, `fabric.mjs` | 14 each | frontends (+ write-powerbi for kit and sqlexpr) |
| `daxeval.mjs`, `yaml.mjs` | 13 each | frontends |
| `sqlreport.mjs` | 11 | 10 frontends + write-powerbi |
| `zip.mjs`, `calctable.mjs`, `mparse.mjs` | 4–5 each | `compile/vendor/ata-powerbi`, read-powerbi, backends, read-tableau, write-powerbi |

**Why it exists:** each ATA converter was copied "unchanged" from ATA together with its own copy of the Power BI builder, so every folder runs on its own. The skills were also meant to be installable one at a time, so each one carries its libraries.

**Risk today:** a bug fix in one copy must be repeated in every copy, or the readers drift apart.

**What to do:** keep **one** copy and point the imports at it.
- Inside the compiler, put the kit in one folder, for example `compile/vendor/powerbi-kit/`. The 14 `frontends/<tool>/vendor/powerbi/` folders and the backends' `vendor/powerbi/` folders then import from it.
- The compiler **already** imports from a skill folder (`compile.mjs` and `validate.mjs` import from `write/write-powerbi/scripts/lib/powerbi/`), so the same pattern works for the rest.
- Keep the skill copies (`read-*`, `write-*`) only if the skills must still be installable on their own outside BI Migrator.

### 4.2 The Power BI parser in two places

**What:** `compile/vendor/ata-powerbi/` and `read/read-powerbi/scripts/lib/powerbi/` hold the same 7 files. Six are identical; `pbi-read.mjs` differs only in **two comment lines**.

**Why:** the compiler took a copy so it doesn't depend on the skill folder.

**What to do:** delete `compile/vendor/ata-powerbi/` and import from `read-powerbi/scripts/lib/powerbi/`, the way it already imports from write-powerbi. Or the reverse: keep the compiler copy and have the skill use it. Either way, one copy.

### 4.3 Compiler readers and writers vs the skill libraries

**What:** these compiler vendor files are identical to skill library files:

| Compiler file | Same as |
|---|---|
| `backends/quicksight/vendor/quicksight/qskit.mjs`, `qsdeploy.mjs` | `write/write-quicksight/scripts/lib/quicksight/` |
| `backends/tableau/vendor/xmlw.mjs` | `write/write-tableau/scripts/lib/xmlw.mjs` |
| `frontends/looker/vendor/lkml.mjs`, `looker-api.mjs` | `read/read-looker/scripts/lib/` |
| `frontends/tableau/vendor/twb.mjs`, `xml.mjs` | `read/read-tableau/scripts/lib/` |
| `frontends/qlik/vendor/qconn.mjs`, `qdisc.mjs` | `read/read-qlik/scripts/lib/` |
| `frontends/domo/vendor/domo-api.mjs`, `mode/…/mode-api.mjs`, `thoughtspot/…/ts-api.mjs`, `metabase/…/pmbql-normalize.mjs` | the matching `read-<tool>/scripts/lib/` file |

**Why:** the same reason as 4.1: each side was made to run on its own.

**What to do:** the same fix. The compiler imports from the skill's `scripts/lib/`, so the parser that Claude's skill uses and the one the compiler uses can't drift.

### 4.4 Two readers per source tool: `<tool>/` and `<tool>-direct/`

**What:** 14 tools have both kinds of reader.

**Why:** this is **on purpose**. The direct reader is newer and better (no detour through Power BI). The older ATA route is kept as a safety net while the direct readers catch up.

**What to do:** **don't remove yet.** For each tool, once its direct reader passes everything the ATA route's tests cover, remove `frontends/<tool>/` and its `vendor/` folder. That also removes most of the kit copies in 4.1. Until then, you could rename the pair to make the roles obvious, for example `frontends/direct/<tool>/` and `frontends/fallback-ata/<tool>/`.

### 4.5 Three ways to make the BI summary

**What:**
1. The compiler (`compile/` + `pipeline/compiled.py`): code, the normal route.
2. `server/bim/summarize.py`: quick fallback; code plus one-shot Claude calls.
3. `bi-summarizer/` + `agents/bi-summarizer-agent.md`: a full Claude agent.

**Why:** 2 and 3 are fallbacks for when the compiler can't handle a file. The `summarize.py` header says the agent took 5–7 minutes per report, which is why the quicker path was added.

**What to do:** keep 1. Pick **one** fallback, probably `summarize.py` because it's faster, and keep 3 only for running the skills outside BI Migrator. Write down in one place, for example `stages.py` or `HANDOVER.md`, which path runs when.

### 4.6 Gate checks in two places, and in two languages

**What:** `BIM_Agents/common/scripts/assert-*.{py,rb}` and `doctor.*` overlap with `server/bim_mcp/verify/core.py` (`assert_parity`, `assert_gaps_reviewed`…) and `server/bim/pipeline/doctor.py`.

**Why:** `common/` came with the standalone Skills Export. BI Migrator then wrote its own versions in the server. `doctor.py` says it "replaces the 24 copies of doctor/bootstrap".

**What to do:** inside BI Migrator only the server versions run, and `common/README.md` calls its scripts optional. Either mark `common/` as "standalone use only", or remove it if the skills will never run outside BI Migrator.

Separately, **12 scripts exist in both Python and Ruby** (6 in `common/scripts`, 5 in read-tableau, 1 in read-powerbi). Pick one language, Python since the server is Python, and drop the twin.

### 4.7 Small exact copies

| What | Copies | What to do |
|---|---:|---|
| `read-*/assessment/scripts/dup-dashboards.py` | 15 identical | Move to one shared place, for example `common/assessment/`. |
| `pmbql-normalize.mjs` (read-metabase ×3 + compiler) | 4 | Keep one in `read-metabase/scripts/lib/`. |
| `read-looker/.../looker_api.py`, `read-tableau/.../get-tableau-token.sh` | 2 each, within the same skill (`scripts/` and `assessment/scripts/`) | Keep one. |
| `token-model.json` | 2 pairs (powerbi = qlik, looker = tableau) | Fine to leave; small. |
| `ruby_compat.rb` (read-domo, read-tableau) | 2 | Goes away if Ruby is dropped. |
| `capability-matrix.json` (BIM_Agents + `server/bim/catalog`) | 2 | The server copy is only a backup for when `BIM_Agents` is missing. Remove it, or generate it at build time, so the two can't differ. |

### 4.8 Documentation spread over many files

**What:** project-level docs are in `HANDOVER.md`, `BIM_Agents/README.md`, `BIM_Agents/BIM_AGENTS.md` (stage table out of date), `server/README.md`, `web/README.md` and `docs/mcp-and-tools-plan.md` (historical). There is also design history in `bi-migrator-handoff/`.

On top of those are the analysis notes from 2026-12-15: `PROJECT_REFERENCE.md`, `.reference/`, `docs/PROJECT_FINDINGS.md` and `docs/reference/`. These overlap each other.

**What to do:**
- Keep `HANDOVER.md` as the one "start here" document.
- Fix the stage table in `BIM_AGENTS.md` to match `stages.py`.
- Move the historical files (`docs/mcp-and-tools-plan.md`, `bi-migrator-handoff/reference/`) into `docs/archive/`.
- Merge the four analysis-note sets into one file, for example `docs/PROJECT_FINDINGS.md`, and delete the rest, including the helper scripts in `docs/reference/`. Check first whether anyone on the team relies on them.

### 4.9 Generated folders (safe to delete; they come back)

`server/bim_server.egg-info/`, every `__pycache__/`, `web/node_modules/`, `web/.angular/`, `web/dist/`.

`.gitignore` covers all of them **except `web/dist/`**: add it if the built UI shouldn't be committed.

### Suggested order, if you clean up

1. **No risk:** delete the generated folders (4.9), fix the `BIM_AGENTS.md` table and tidy the docs (4.8).
2. **Low risk:** remove the duplicate `capability-matrix.json` and the small copies (4.7). Run `pytest` and the compiler's Node tests after each change.
3. **Medium:** have the compiler import from the skill libraries instead of its own copies (4.2, 4.3). Then one shared Power BI kit (4.1). Run the full compiler test suite after each.
4. **Later, decided per tool:** retire each ATA route reader once its direct reader covers it (4.4). Choose one summary fallback (4.5) and one script language (4.6).
