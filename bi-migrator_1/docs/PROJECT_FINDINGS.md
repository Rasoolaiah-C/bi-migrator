# BI Migrator: what is known so far

One file that holds every confirmed finding about `bi-migrator_1/` up to 2026-12-15. Use it before opening code. Paths are relative to `bi-migrator_1/` unless they start with `../`. Line numbers were correct on 2026-12-15. Anything marked **(inferred)** has not been confirmed by running the code.

Related files:
- `docs/reference/progress.md`: checklist for the full ingestion. 5 of 643 source files are documented so far.
- `docs/reference/parts/03_files_001.md`: detailed entries for those 5 files.
- `docs/reference/dep_scan.txt`: who imports what, fan-in, cycles, dead-file candidates, every env var read. Regenerate it with `python -I docs/reference/dep_scan.py > docs/reference/dep_scan.txt` from the project root.
- `docs/reference/inventory.txt`: every file with its line count. `dups.txt` maps each byte-identical copy to its canonical file. `entrypoints.txt` holds the entry-point greps.
- `../_onboarding/05-pbi-to-quicksight-explained.html`: the diagram page for the Power BI → QuickSight route (also published at https://claude.ai/artifact/F5mLrw3DikY5wZZG2WYbmK, private to the owner).
- `../_onboarding/03-pbi-to-quicksight.html`: the earlier walkthrough of the same route. Section 9 lists its corrections.
- `PROJECT_REFERENCE.md` and `.reference/`: an earlier, separate reference written on 2026-12-15 by a multi-agent run. Not re-checked here.

---

## 1 What the project is

BI Migrator is a local-first app that migrates BI reports between tools. It reads 17 source tools and writes 5 target tools (Power BI, Tableau, QuickSight, Streamlit, Omni).

It follows a **hub design**: every source is read into one tool-neutral file, `02-summary/bi-summary.json`. A person approves that summary, and every target is written from the summary alone. That gives 17 readers plus 5 writers, instead of a separate translator for every pair of tools.

Three programs share one run folder:

| Part | Folder | Tech | Job |
|---|---|---|---|
| UI | `web/` | Angular 21 SPA | Screens: new migration, connect, analysis, scope, pipeline, report, changes, tests, assistant, projects, connections, settings, customize |
| Backend | `server/bim/` | Python, FastAPI, SQLAlchemy and SQLite, uvicorn | Jobs, stages, gates, settings, the Assistant chat. Starts the compiler and the Claude agents |
| MCP servers | `server/bim_mcp/` | Python `mcp` | `read`, `verify` and `app` stdio servers that agents use. `verify/core.py` also holds the gate logic the backend calls directly |
| Compiler | `BIM_Agents/compile/` | Node (ES modules, no npm dependencies) | Converts source → summary → target in code. Called as a subprocess |
| Skills and agents | `BIM_Agents/` (read/, write/, bi-summarizer/, agents/, contracts/, common/) | Markdown, plus scripts in Python, Ruby and Node | Instructions and scripts for Claude Code agents. Used as fallback, and for Validation |
| Run data | `~/.bi-migrator/` | files | One folder per migration. The only hand-off between stages |

**How to run it:**
- Backend: `bim-server` (from `pyproject.toml`: `bim.main:run`). It listens on 127.0.0.1:8765 and accepts `--reload`. It never binds to other interfaces.
- UI: `npm start` (`ng serve`, proxied through `web/proxy.conf.json`). The backend also serves the built SPA (`server/bim/static.py → mount_spa`).
- Compiler on its own: `node BIM_Agents/compile/compile.mjs --from <tool> --to <tool> --app <export> --run <run dir> [--stage summary|write|all] [--llm off|claude] [--skip-review-gate] [--write-extract] [--connections connections.json] [--reader auto|direct|ata]`. Exit codes: 0 ok, 1 error, 2 usage, 4 summary checks failed.
- MCP servers: `python -m bim_mcp read|verify|app`. `write` is planned and exits 2.
- No Dockerfile, compose file or CI config exists.

---

## 2 Size and shape (from the inventory)

- **Totals:** 1,728 files and about 346k lines, excluding node_modules, __pycache__, .angular, .reference and the egg-info folder.
- **Unique source:** 643 files, about 143k lines.
- **Byte-identical copies:** 516, mapped in `dups.txt`.
- **Tests:** 353 files in 5 test folders.
- **Bulk sample data:** 47 sample or fixture groups.

Biggest folders:

| Folder | Files | Lines |
|---|---|---|
| `BIM_Agents/read` | 774 | 147,831 |
| `BIM_Agents/compile` | 661 | 138,447 |
| `web/src` | 86 | 11,364 |
| `server/bim` | 46 | 10,952 |
| `server/tests` | 36 | 5,316 |
| `BIM_Agents/write` | 38 | 5,305 |
| `server/bim_mcp` | 21 | 3,263 |

Most `read/` lines are sample data.

**Duplication:** 403 `.mjs` files exist under `BIM_Agents/`, but only 208 are different. Each skill folder and each compiler frontend carries its own `vendor/` copy of shared libraries. The most-copied files:

| File | Copies |
|---|---|
| `daxfmt.mjs` | 23 |
| `daxparse.mjs` | 17 |
| `args.mjs` | 16 |
| `pbip.mjs` | 15 |
| `parity.mjs` | 15 |
| `mquery.mjs` | 15 |
| `sqlexpr.mjs` | 14 |
| `kit.mjs` | 14 |
| `fabric.mjs` | 14 |
| `yaml.mjs` | 13 |
| `daxeval.mjs` | 13 |
| `sqlreport.mjs` | 11 |

**Folders around the project:**
- `../bi-migrator/` is an **older copy of the whole project**. It has no `compile/` folder, 22 of its files differ, and nothing uses it.
- `../_onboarding/` and `../_reference/` hold notes.
- `bi-migrator-handoff/` holds design screens and UI templates, read by people only.
- `HANDOVER.md` and `docs/mcp-and-tools-plan.md` are documents.

---

## 3 Entry points and runtime pieces

| Entry | Where | What starts |
|---|---|---|
| Backend | `server/bim/main.py:68 run()`, `:27 create_app()` | lifespan (L31-54): DB, `SecretBox`, agent choice, `Orchestrator.start()`, `sync_builtins`, `seed_samples` when `cfg.seed` is set, `TestRunner`, cleanup thread. Middleware: `LocalOnly`, then CORS. Router at `/api`, then the SPA |
| MCP | `server/bim_mcp/__main__.py:9` | `read`, `verify` or `app` stdio server |
| Assistant MCP | `server/bim_mcp/app/server.py` | Read tools, action tools, and `approve()`, the permission gate for `claude --permission-prompt-tool mcp__bim-app__approve`. Waits up to 15 min for a person's click (L197-224) |
| Compiler | `BIM_Agents/compile/compile.mjs:205` (isMain) | `compile(a)` at L126 |
| Web | `web/src/main.ts` | `bootstrapApplication(App, appConfig)`. Routes are in `web/src/app/app.routes.ts` |

**Background threads:**
- Run queue workers: `orchestrator.py:202`, count set by `BIM_MAX_PARALLEL`.
- Cleanup schedule: `cleanup.py:97-113`.
- Source fetch: `api/jobs.py:288`.
- Assistant replies: `assistant.py:357,438`.
- Job chat: `pipeline/chatbot.py:134`.
- Test runs: `pipeline/test_agent.py:159`.
- Agent stdout watchers: `pipeline/agent.py:536`.
- Thread pools: `doctor.py:87` (8 workers) and `summarize.py:532`.

**API routers** (number of routes per file):
- `api/jobs.py`: 39
- `api/assistant.py`: 10
- `api/extensions.py`: 8
- `api/system.py`: 8
- `api/data_sources.py`: 7
- `api/tests.py`: 7
- `api/projects.py`: 5
- `static.py`: 1

**Database models** (`server/bim/models.py`):
- `Project` (27), `DataSource` (41), `Job` (64)
- `StageRun` (98), `StageMessage` (117), `StageItemReview` (129)
- `Artifact` (142), `ChangeItem` (154), `ScopeExclusion` (166)
- `TestDefinition` (173), `TestRun` (191)
- `Extension` (203, holds the gate utilities)
- `ActivityEvent` (222), `AppSetting` (235)
- `AssistantChat` (241), `AssistantMessage` (258)

**Web routes:**
- `/`
- `/migrations/new`
- `/migrations/:id/{connect, analysis, scope, pipeline, report, changes, tests, activity}`
- `/assistant[/:id]`
- `/projects[/:id]`
- `/connections`
- `/tests`
- `/migrations` redirects to the sample migration.

---

## 4 The pipeline (server side)

The stages are defined in `server/bim/pipeline/stages.py` (`STAGE_SPECS`). There are six:

| # | Stage | Role (agent brief) | What really runs | Review gate |
|---|---|---|---|---|
| 1 | BI summary | `summarize` (`bi-summarizer-agent`) | `orchestrator._summary()`: compiler first, then `summarize.py` one-shot calls, then the agent | Never pauses (`NO_GATE`) |
| 2 | Pre-check | none | `precheck.run()`: extract, connections, build needs, open questions | **Approving here approves the summary** |
| 3 | Semantic model | `write` (`bi-write-handoff`) | `compiled.build()` when the compiler wrote the summary, else the agent | yes |
| 4 | Visuals and pages | `write` | `compiled.pages()` (only checks that files exist) or the agent | yes |
| 5 | Validation | `write` | `orchestrator._validation()`: `datacheck` for Power BI targets only, then the agent | yes |
| 6 | Publish | none | `_files_only()`: counts files, job becomes `published`, zip download | — |

Upload (`api/jobs.py → upload_source()`, `bim_mcp/read/uploads.py → describe()`) happens **before** Start and is not a stage. The read pass (`READ_SPEC`, `bi-read-handoff`) runs inside BI summary only when nothing else can read the source.

**Stage loop** (`orchestrator.py:282 _run_job`):
1. Claim the job and open a `StageRun`.
2. Run the needs check (`_needs`), then the "Before" gates, then `sourcedata.before_stage()`, which only matters for .twbx/.qvf packaged data.
3. Run the stage runner: Pre-check goes to `precheck.run`, a role of None to `_files_only`, BI summary to `_summary`, compiled builds to `compiled.build` / `compiled.pages`, Validation to `_validation`, and anything else to `agent.run`.
4. Run the "After" gates.
5. Record the result and move to the next stage (`stages.next_stage`).

**Agent modes:**
- `BIM_AGENT` (`config.py:65`, default `auto`) picks `ClaudeCodeAgent` or `DryRunAgent` (`main.py:36`).
- In dry-run, nothing compiles and Claude is never called.
- `BIM_COMPILE=0` (`compiled.py:58`) turns the compiler off, so agents do every stage.

**The Claude Code agent** (`pipeline/agent.py:487`): `claude -p --output-format stream-json --verbose --plugin-dir <stage run>/bim-skills --mcp-config <stage run>/mcp.json --strict-mcp-config --model <migration model> --max-turns <n>`. The prompt comes from `build_prompt()` at L197. Agent briefs are mapped in `bim_mcp/paths.py:21 AGENT_FILES = {read: bi-read-handoff, summarize: bi-summarizer-agent, write: bi-write-handoff, orchestrate: bi-migration-orchestrator}`.

**When the compiler is used** (`pipeline/compiled.py`):
- `can_summarize()` (L94) decides whether the compiler writes the summary.
- `built_by_compiler()` (L101) checks `generated_by.tool == "bim-compile"`. If an agent rewrites the summary, the marker is dropped and the write stages go to the agent.
- `summarize()` (L159), `build()` (L210), `pages()` (L240) and `needs()` (L259) are the other entry points.
- In Claude mode, `summarize()` adds `--llm claude --claude-bin … --model …`.

### Gates (utilities)

The gates are seeded from `server/bim/catalog/seed.json`. `seed.py:sync_builtins` keeps the built-in ones in step with that file. They run in `orchestrator._gates()` at L522. `VERIFY_GATES` (`orchestrator.py:59`) maps a gate to its `bim_mcp/verify/core.py` function.

| id | Name | When | Real? | Function |
|---|---|---|---|---|
| ut12 | Source extract check | After Pre-check | **real** | `assert_extract()` |
| ut3 | Summary check | After BI summary | **real** | `assert_summary()` (schema, the .md and review.md exist, every extract id is accounted for) |
| ut13 | Build plan check | After Visuals and pages | **real** | `assert_plan()` |
| ut7 | Parity gate | After Validation | **real** | `assert_parity()`. Checks that didn't run are skipped by default (`parity_not_run = skip`) |
| ut8 | Gaps reviewed | Before Publish | **real** | `assert_gaps_reviewed()`. Not blocking when `gaps_review = list` (the default) |
| ut1 | Environment doctor | Before Pre-check | replaced | Skipped. Each stage's own `_needs()` check does this instead |
| ut2, ut4, ut5, ut6, ut9, ut10, ut11 | Warehouse check, Format DAX, Layout lint, Screenshots, Gap escalation, Evidence ledger, Write notes | various | **placeholder** | Each logs "Skipped: needs …, which isn't built yet" (`stages.BUILTIN_UTILITY_NEEDS`) |
| ut-acme | Post summary to Teams | After Validation | sample | Not built in. Added only by `seed_samples()` (`seed.py:159`). Runs `python scripts/post_teams.py`, which **doesn't exist** in the repo. Not blocking **(inferred:** fails quietly wherever sample data was seeded) |

Approval rule: `review.md` must match `^\s*(?:[-*]\s*)?(?:\*\*)?(?:status|decision)(?:\*\*)?\s*:\s*(?:\*\*)?\s*approved\b` (case-insensitive, multiline). The same rule is in `compile.mjs:169` and `verify/core.py` (`summary_approved()` L231, `record_approval()` L237). `signoff.json` holds a person's decisions: `accepted`, `fixed-by-hand`, `deferred` or `recreated`.

---

## 5 The compiler

`compile.mjs` holds three maps:
- `FRONTENDS` (L34-51), 16 tools: qlik, powerbi, looker, tableau, thoughtspot, omni, mode, hex, metabase, streamlit, domo, quicksight, sisense, gooddata, microstrategy, spotfire.
- `DIRECT` readers (L56-73), 15 tools: every one except qlik and powerbi, plus cognos, which has only a direct reader.
- `BACKENDS` (L111-118): powerbi, tableau, quicksight, streamlit, omni.

How `readSource()` (L78) picks a reader:
- **Default (`--reader auto`):** try the direct reader first. If it fails or its summary fails validation, fall back to the "ATA route".
- **ATA route:** most frontends call `frontends/ata/runner.mjs`, which runs ATA's `<source>-to-powerbi` converter and reads the resulting Power BI model back. `qlik` has its own lowering instead.
- **Power BI:** has no direct reader, so it always takes the ATA path. It does **not** run an ATA converter; it reads the project with the parser copied from ATA. The report still records `reader.used = "ata"`, which is misleading.

What `compile(a)` does (L126-198):
- **Summary stage:**
  1. Run the frontend.
  2. Stamp `generated_by = {tool:'bim-compile', route, at}`.
  3. Resolve leftover DAX with `core/fallback.mjs → resolveResidue` (Claude only when `--llm claude`).
  4. Validate with `core/validate.mjs → validateSummary`.
  5. Write `bi-summary.json`, `bi-summary.md` and, only if missing, `review.md`.
  6. Return exit 4 if the checks fail.
  7. With `--write-extract`, write `01-read/source-extract.json` and `read-notes.md` (`core/extract.mjs`).
- **Write stage:**
  1. Check approval in `review.md`.
  2. Run the backend.
  3. Wipe and rewrite `03-write-<to>/build/`.
  4. Write `gaps.json`, `parity-plan.json`, `migration-report.md`, `write-report.json/.md` and `build-plan.md`.
- `finish()` writes `compile-report.json` with timings.
- `compile.mjs` imports `args.mjs` and `kit.mjs` from `write/write-powerbi/scripts/lib/powerbi/`. `kit.mjs` in turn loads `mquery.mjs`, `pbip.mjs` and `daxfmt.mjs`, so **every route depends on the write-powerbi folder**.

**Core modules:**
- `neutral.mjs`: the formula tree, `render()`, English templates and `Residue`. Highest fan-in in the project (49).
- `validate.mjs`: summary checks (fan-in 25). Uses `write-powerbi/.../sqlexpr.mjs → parseSql`.
- `daxlower.mjs` (809 lines): DAX → neutral formula plus structure (filters, grain, window, time_intelligence). Patterns in its `NO_EQUIV` list throw `Residue`.
- `pbimodel.mjs` (574 lines): `pbiToSummary()` (12 steps) and `reconcile()`.
- `fallback.mjs`: `claude -p --tools "" --json-schema …`, 8 items per batch, 4 batches in parallel, 240 s timeout. Cache at `~/.bi-migrator/compile-cache/fallback-cache.json`. An answer is kept only if it parses and every reference resolves, and is then marked `interpreted`.
- `render.mjs`: summary, review, build plan and write report as Markdown.
- `extract.mjs`: summary → source extract.
- `sqlparams.mjs`: replaces `${param:X}` in table SQL with the parameter's default.

---

## 6 Route walkthrough: Power BI → QuickSight

1. **Upload:** a zipped `.pbip`, a `.pbit` or a `model.bim`. A `.pbix` is refused because its model is binary.
2. **BI summary:** `compiled.summarize()` runs `node compile.mjs --from powerbi --to quicksight --stage summary --app <input> --write-extract`. The Node chain is: `frontends/powerbi/index.mjs findPowerBiInput()` → `vendor/ata-powerbi/pbi-read.mjs readPowerBi()` (uses `tmdl.mjs` and `zip.mjs`) → `core/pbimodel.mjs pbiToSummary()` (uses `daxlower`, `neutral`, `mparse`, `daxparse` and `calctable`) → `fallback` → `validate` → `render` and `extract`. Gate ut3. If the compiler fails: the `bi-read-handoff` agent, then `summarize.py`, then `bi-summarizer-agent`.
3. **Pre-check:** `precheck.run`, `connections.resolve` → `connections.json` (host, database, schema and warehouse, never secrets). Gate ut12, then the person approves.
4. **Semantic model:** `compiled.build()` runs `node compile.mjs --stage write --connections connections.json`. `backends/quicksight/build.mjs summaryToQuickSight()` (1,122 lines, 7 passes) builds through `vendor/quicksight/qskit.mjs` (`QsKit`). It borrows `sqlexpr.mjs`, `mparse.mjs`, `validate.REF` and `sqlparams`. A QuickSight dataset is one flat joined table, so it builds one dataset per root table with its many-to-one tables LEFT-joined in.
5. **Visuals and pages:** `compiled.pages()` only checks that `build/quicksight/analysis.json` exists. Gate ut13.
6. **Validation:** `datacheck.applies()` is false for QuickSight, so `ClaudeCodeAgent` runs with `agents/bi-write-handoff.md`, the `write/write-quicksight/` skill (`SKILL.md`, `refs/from-bi-summary.md`, `qsparity.mjs`) and the goal text from `stages.py`. Nothing is deployed yet, so parity checks are most likely `not_run` **(inferred)**. Gate ut7.
7. **Publish:** gate ut8 runs first, then a zip download. **Deploy is done by hand:** create the QuickSight data sources listed in `datasources-needed.json`, then run `qsdeploy.mjs deploy({work, account, region, owner})` with the AWS CLI. The datasets point at `REPLACE-WITH-DATA-SOURCE-ID` until then.

**Sample run** (2026-12-11, `read/read-powerbi/samples/complex-pbip`, "Retail", `--llm off`):
- Timing: 0.06 s to summarise and 0.05 s to build.
- 40 of 51 formulas were translated exactly. 27 Power BI visuals became 20 QuickSight visuals. 7 tables became 5 datasets.
- Gaps: 15 in the summary (1 blocker, a row-level-security role that uses a measure) and 31 in the build.
- Of 104 items: 60 built, 22 adapted, 16 placeholders, 6 skipped.
- Untranslatable DAX: `HASONEVALUE`, `FORMAT` (×2), `USERELATIONSHIP` and `TOPN`.

### Files the route uses

| Label | Files |
|---|---|
| **Every run** | `server/bim/api/jobs.py`, `bim_mcp/read/uploads.py`, `pipeline/orchestrator.py`, `stages.py`, `compiled.py`, `precheck.py`, `connections.py`, `bim_mcp/verify/core.py`, `catalog/seed.json`, `BIM_Agents/capability-matrix.json`, `contracts/*.schema.json`; `compile/compile.mjs`, `frontends/powerbi/index.mjs`, `vendor/ata-powerbi/*` (7 files), `core/{pbimodel,daxlower,neutral,validate,render,extract,sqlparams}.mjs`, `backends/quicksight/build.mjs`, `vendor/quicksight/qskit.mjs`, `write/write-powerbi/scripts/lib/powerbi/{args,kit,sqlexpr,daxfmt,mquery,pbip}.mjs`; `web/` |
| **Claude mode or fallback only** | `pipeline/agent.py`, `bim/summarize.py`, `core/fallback.mjs`, `agents/bi-write-handoff.md`, `agents/bi-read-handoff.md`, `agents/bi-summarizer-agent.md`, `bi-summarizer/`, `write/write-quicksight/` (SKILL.md, refs, `qsparity.mjs`), `read/read-powerbi/SKILL.md` and `scripts/*.py`, `contracts/neutral-formula.md` |
| **Other routes** | `datacheck.py` (Power BI targets), `sourcedata.py` (.twbx and .qvf data), `bim_mcp/read/qlik*.py`, `bim_mcp/verify/pbi/`, `frontends/ata/runner.mjs` (used by 10+ frontends), all other frontends and backends, `read-powerbi/assessment/` and `extract-to-warehouse/` |
| **Documentation only** | `contracts/bi-summary.md`, `source-extract.md`, `write-report.md`, `bi-summarizer/templates/bi-summary.template.md` (`render.mjs` writes the .md in code), `write-quicksight/refs/from-bi-summary.md` (the same mapping, written in code) |
| **Redundant** | `read/read-powerbi/scripts/lib/powerbi/*.mjs`: a copy of `compile/vendor/ata-powerbi/`. 6 files are identical; `pbi-read.mjs` differs in 2 comment lines only. `write/write-quicksight/scripts/lib/quicksight/{qskit,qsdeploy}.mjs`: identical copies. `common/scripts/assert-*.{py,rb}` and `doctor.{py,rb}`: the server uses `verify/core.py` instead. `server/bim/catalog/capability-matrix.json`: identical copy, used as a fallback by `platforms.py:56`. `agents/bi-migration-orchestrator.md`: the role `orchestrate` is used by no stage. `../bi-migrator/`: older copy of the project |

---

## 7 Dependency scan highlights (`docs/reference/dep_scan.txt`)

**Import cycles (Python):**
- `bim_mcp/read/core.py` ↔ `bim_mcp/read/uploads.py`
- `pipeline/agent.py` ↔ `compiled.py` ↔ `datacheck.py` ↔ `sourcedata.py`

**Dynamic loading** (the static scan can't see these edges):
- `compile.mjs:33, 94, 111` (template imports of frontends and backends)
- `api/data_sources.py:97`
- `read-powerbi/scripts/extract-pbir.py:306, 573`
- `read-spotfire/.../export_spotfire_manifest.py`
- `read-tableau/scripts/land-extracts.py`

**Highest fan-in:**

| File | Fan-in |
|---|---|
| `compile/core/neutral.mjs` | 49 |
| `compile/tests/helpers.mjs` | 29 |
| `web/src/app/core/api.service.ts` | 28 |
| `compile/core/validate.mjs` | 25 |
| `server/bim/models.py` | 23 |
| `web/.../ui/icon.ts` | 23 |
| `notify.service.ts` | 22 |
| `tools.ts` | 20 |
| `migration.store.ts` | 20 |
| `bim_mcp/verify/core.py` | 17 |
| `sample-data.ts` | 17 |
| `pipeline/agent.py` | 16 |
| `frontends/ata/runner.mjs` | 15 |
| `bim/common.py` | 14 |
| `bim/db.py` | 14 |
| `bim_mcp/paths.py` | 13 |
| `platforms.py` | 11 |
| `write-powerbi/.../sqlexpr.mjs` | 10 |
| `settings.py` | 10 |

**Dead-file candidates:** section 5 of `dep_scan.txt` lists them. **None are verified yet.** Many skill scripts are started by `SKILL.md` instructions by path, which an import scan can't see. Grep the skill `.md` files before calling any of them unused.
- Strongest candidates: `_tools/gen_docs.py` (0 references), `read-cognos/converter/cognos-report-sources.ts` (0), `read-powerbi/scripts/fabric-auth-check.py` (0), `write-quicksight/.../qsparity.mjs` (0 code references, but it is named in the skill, so it is **used by the agent**), and the several `*-api.mjs` files under `read-*/scripts/lib` (0).

**Backend environment variables:**

| Variable | Read in | Default | Purpose |
|---|---|---|---|
| `BIM_AGENT` | `config.py:65` | `auto` | `auto`, `claude` or `dry-run` |
| `BIM_CLAUDE_BIN` | `config.py:64` | `claude` | |
| `BIM_DRY_RUN_DELAY` | `config.py:76` | `0.6` | |
| `BIM_MAX_PARALLEL` | `config.py:77` | `2` | Run queue workers |
| `BIM_SEED` | `config.py:78` | `0` | Sample data |
| `BIM_STAGE_TIMEOUT` | `config.py:79` | `1800` | |
| `BIM_COMPILE` | `compiled.py:58` | `1` | |
| `BIM_AGENTS_DIR` | `bim_mcp/paths.py:27` | `<project>/BIM_Agents` | Valid only if `capability-matrix.json` exists there |
| `BIM_API_URL` | `bim_mcp/app/server.py:48` | `http://127.0.0.1:8765` | |
| `BIM_CHAT_ID` | `app/server.py:205` | — | |
| `BIM_INPUT_ROOT` | `bim_mcp/read/server.py:38` | — | |
| `BIM_WORK_ROOT` | `read/server.py:96`, `verify/server.py:42` | — | |
| `BIM_TARGET` | `verify/server.py:52, 99, 111` | — | |

**Tool environment variables** (read by skill scripts and vendor API clients; mostly credentials):
- AWS: `AWS_ACCOUNT_ID`, `AWS_REGION`, `AWS_DEFAULT_REGION` (`qsdeploy.mjs:75-76`)
- Power BI and Fabric: `FABRIC_ACCESS_TOKEN`, `PBI_ACCESS_TOKEN`, `POWERBI_ACCESS_TOKEN`, `PBI_TENANT`, `PBI_CLIENT_ID`, `PBI_TOKEN_CACHE`, `PBI_ESTATE_CACHE`, `PBI_BAND_MAX`, `PBI_DESKTOP_EXE`
- Domo: `DOMO_*`
- GoodData: `GOODDATA_*`
- Looker: `LOOKERSDK_*`, `LOOKER_BASE_URL`
- Metabase: `MB_*`
- Mode: `MODE_*`
- MicroStrategy: `MSTR_*`
- Omni: `OMNI_*`
- Qlik: `QLIK_*`
- QuickSight: `QS_ESTATE_CACHE`, `QS_FORCE_CLI`
- Sisense: `SISENSE_*`
- Snowflake: `SNOWFLAKE_PASSWORD`, `SNOWFLAKE_KEY_PASSPHRASE`
- Spotfire: `SPOTFIRE_*`
- Tableau: `TABLEAU_*`
- ThoughtSpot: `TS_*`, `THOUGHTSPOT_INSECURE_TLS`
- Claude: `CLAUDE_CONFIG_DIR`

---

## 8 Warnings and risks found so far

1. **Most gates do nothing.** 7 of the 13 built-in gate utilities are placeholders that always log "Skipped", and ut1 is replaced. The Customize screen still lists all of them as enabled.
2. **`ut-acme` calls a script that doesn't exist** (`scripts/post_teams.py`) after every Validation, wherever sample data was seeded.
3. **Hidden coupling to the Power BI writer.** The compiler and its validation import code from `write/write-powerbi/scripts/lib/powerbi/` on every route.
4. **Copies can drift.** Duplicated vendor files (195 copies) have no sync check. `pbi-read.mjs` has already drifted, in comments only.
5. **Misleading label.** On Power BI sources, `report.reader.used = "ata"` and the server message "read through the ATA converter" are wrong: no converter runs.
6. **Model default mismatch.** The compiler's README and CLI default to `--model sonnet`, but the server always passes the Settings migration model.
7. **QuickSight parity can't check numbers** until someone deploys by hand, so ut7 passes by skipping **(inferred)**.
8. **Python import cycles**, listed in section 7. They work today because the imports are partly lazy.
9. **An older project copy sits beside this one.** `../bi-migrator/` could be edited by mistake.
10. **Leftover output.** `docs/reference/` contains output from this ingestion run. `parts/` is still in use until Phase 4 is done.

## 9 Corrections to `../_onboarding/03-pbi-to-quicksight.html`

- The walkthrough's "seven stations" include Upload and Deploy. The code has six stages.
- The `read-powerbi` parser isn't a byte-for-byte copy: `pbi-read.mjs` differs in 2 comment lines.
- The walkthrough doesn't mention that most gates are placeholders, that ut-acme calls a missing script, or that the write-powerbi code is a dependency of every route.

## 10 Ingestion status

| Phase | Status |
|---|---|
| 1 Inventory | done |
| 2 Dependency scan | done |
| 3 Read and document | 5 of 643 source files (`main.py`, `bim_mcp/__main__.py`, `bim_mcp/app/server.py`, `compile.mjs`, `web/src/main.ts`) |
| 4 Synthesis | not started |
| 5 CLAUDE.md | not started |

To resume, re-run the ingestion instructions. They continue from the first unticked item in `docs/reference/progress.md`.

Partly read but not yet ticked:
- `orchestrator.py`: lines 282-345, 522-560 and 556-650
- `stages.py`: fully read
- `compiled.py`: imports and function list
- `seed.py`: lines 36-46 and 155-165
- `verify/core.py`: header and function list
