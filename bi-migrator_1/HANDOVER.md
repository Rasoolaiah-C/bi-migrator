# BI Migrator: handover (updated 2026-12-09)

PalTech BI Migrator moves a report from any of 17 BI tools to any of 5 (Power BI, Tableau, QuickSight, Streamlit,
Omni; 80 routes) through the BIM_Agents
skills hub: **read the source → write a plain-English BI summary a person approves → build the
target**. The app runs the stages, holds the review gates, checks every hand-off, and keeps
sign-offs.

**Since 2026-12-02 most routes no longer need an agent to read, summarize or build.** The
**compiler** (`BIM_Agents/compile/`) does those stages in code in about a second, for **all 17 sources ×
5 targets**. Since 2026-12-09 **every source has its own direct reader** (no Power BI model in between) and
**Sigma is out of scope**. Claude is called only for the few expressions the compiler can't translate (cached
per expression), and agents still do Validation. If the compiler can't do a stage, that stage falls back to the
agent, so a migration that worked before still works. See "What changed since 27-Nov" below.

## Run it

```powershell
cd "bi-migrator\server"
$env:BIM_AGENT = "claude"   # "dry-run" walks the stages without doing the work
& "$env:LOCALAPPDATA\bi-migrator\venv\Scripts\python.exe" -m bim.main --port 8765
```

Open http://localhost:8765. The backend serves the built web app (`web/dist`); after changing
the front end, rebuild it with `npx ng build` in `web/`. Data lives in `~/.bi-migrator/`
(database, encrypted secrets key, `runs/<migration>/`).

## Where things are

| Path | What |
| --- | --- |
| `BIM_Agents/` | The skills (Skills Export 2): readers, the BI summarizer, writers, stage agents, contracts. `BIM_AGENTS.md` says how the app uses them. Edit a skill or agent there and the next run uses it. |
| `BIM_Agents/compile/` | **The compiler** (new, 2–6 Dec): one frontend per source → `bi-summary.json` → one backend per target. Its `README.md` explains it; tests in `compile/tests/`. |
| `server/` | FastAPI backend, orchestrator, bim-read and bim-verify MCP servers. `server/README.md` documents every part. `server/bim/pipeline/compiled.py` runs the compiler from the pipeline. |
| `web/` | Angular 21 + PrimeNG front end. |
| `bi-migrator-handoff/CLAUDE.md` | Design decisions (1–22) and open items. |

## How a migration runs

Two ways through each stage: **compiled** (code, for all 80 routes) or
**agent** (as before; also the fallback whenever the compiler can't do a stage).

| Stage | Compiled route | Agent route / fallback | Result | Your gate |
| --- | --- | --- | --- | --- |
| (read) | Qlik: the Analysis reads it. Other uploads: the compiler's frontend reads the files and writes the extract (`--write-extract`) | the read agent | `01-read/source-extract.json` | – |
| BI summary | `compile.mjs --stage summary`, about 1 s; Claude only for expressions it can't translate. **Starts by itself right after the read** | `bim/summarize.py` (quick parallel Claude calls, 25–55 s), then the bi-summarizer agent | `02-summary/` | none (reviewed at Pre-check) |
| Pre-check | same for both: checks what the summary says the build needs **and resolves where each data source is** (`connections.json`, see below) | | checks, `connections.json` | **approving it approves the summary** (`review.md`) |
| Semantic model | `compile.mjs --stage write`: the **whole** target project (model, pages, visuals) offline. No Power BI Desktop round trip, no Modeling MCP | bi-write-handoff + Power BI Modeling MCP, connect in Desktop, part 2 in the open file | `03-write-<target>/build/`, `build-plan.md`, `write-report.json` | check the model |
| Visuals and pages | nothing left to do (checks the build is there) | bi-write-handoff (PbiKit) | pages in `build/` | check the pages |
| Validation | Power BI builds: BI Migrator first runs ATA's offline project check and, when the upload carries data (.qvf, .twbx), computes the number checks itself; then the agent writes the report | the agent runs parity | `write-report.json`, `project-check.json`, `parity/offline-check.json` | sign off differences |
| Publish | none | none | files to download | sign off gaps (see Settings → Gaps) |

The compiler is used when the route is covered, the export is on disk and the summary has no free-text change
request from a reviewer. A build stage compiles only if the compiler also wrote the summary. `BIM_COMPILE=0`
switches it off; a dry run never compiles.

## What changed on 9-Dec

1. **Sigma removed completely.** No Sigma target, `write/write-sigma` skill, Sigma MCP servers, sign-in, sample
   data or UI. Targets: Power BI, Tableau, QuickSight, Streamlit, Omni (17 × 5 − 5 = **80 routes**). The skill-export
   builder (`BIM_Agents/_tools/build_export.py`) and docs generator (`gen_docs.py`) no longer produce a Sigma writer.
   **Clean-up in the `read-*` skills:** removed 73 Sigma-only files: Sigma sign-in and token scripts (`sigma_rest.*`,
   `get_token.py`, `get-token.sh`, `refresh-token.sh`, `browser-login*.sh`), the Sigma-era `assessment/scripts/`
   `doctor`/`bootstrap` scripts and `refs/environment.md`, `fetch_inodes.py`, `beast-mode-to-sigma.md`, the Power BI
   → Sigma `run_converter.mjs` and its test, and `metric-query-quirk.md`. The landing scripts (`land-extracts.py`,
   `pbi_import_to_snowflake.py`, `domo_import_to_snowflake.rb`) no longer sync tables into Sigma. MANIFEST.json and
   SKILL.md file lists were updated to match. A second pass then went through every `read-*` folder:
   - **Deleted** (Sigma converters and their fixtures): Looker's LookML→Sigma converter and its readiness audit;
     Tableau's gap scanner, learned-rules and batch orchestrator; GoodData's coverage catalog; QuickSight's token
     model; Power BI's Sigma model-spec samples and Sigma expectation tables.
   - **Renamed:** `domo_sigma_util.rb` → `domo_util.rb`.
   - **Output keys renamed:** `sigmaKindHint` → `kindHint` (Domo), `sigma_kind` → `visual_kind` (Power BI).
   - **Renamed settings:** `SIGMA_ALLOW_WORKDIR_IN_SKILL` → `BIM_ALLOW_WORKDIR_IN_SKILL`; Tableau calc cache is now
     `~/.bi-migrator/tableau` (`TABLEAU_CALC_CACHE_HOME`).
   - **Text:** all comments, docs and assessment readouts reworded to BI Migrator / "the target". Sample values
     renamed: `SIGMA_WH` → `ANALYTICS_WH`.
   - **Assessment paths fixed:** the Streamlit, GoodData and MicroStrategy assessments imported from missing
     `*-to-sigma` folders; they now use their own `scripts/`.

   The only "sigma" text left in `read-*` is the `copied_from` keys in each MANIFEST.json, which record the ATA
   plugin a file was copied from.
   **Assessments with gaps:**
   - Tableau needs an external complexity scanner (`--scanner`).
   - Sisense now gives an inventory without coverage tags.
   - Spotfire's coverage catalog and `validate_manifest.py` were never shipped. (A Sigma-free
     `validate_manifest.py` exists in `ATA/shared/assessment/spotfire/`.)

   **Already broken before this work:** `extract-pbir.py` and `extract-report-classic.py` need a missing
   `pbi_viz_kind.py`, and Tableau's `parse-twb-layout.rb` needs a missing `integer_dim` (`parse-twb-layout.py`
   works). Caches (`__pycache__`, `.pytest_cache`, `bim_server.egg-info`, `web/.angular`) were deleted, and a
   `.gitignore` now keeps them out.
   Known gap: `domo-import-to-snowflake` still expects a `discovery/dataset-map.json`, which only the old Sigma
   build made; it needs a small rewrite before it can be used.
2. **Direct readers for the remaining sources** (`BIM_Agents/compile/frontends/<tool>-direct/`), each with its own
   tests and fixtures, compared with the old ATA route on the same files:

   | Source | Reader | Unresolved, direct vs old ATA route |
   | --- | --- | --- |
   | Domo | Beast Modes (FIXED, FILTER, windows, MySQL functions), cards, pages | 3 vs 8 (beast-mode-matrix), 0 vs 0 (e2e-sales) |
   | Sisense | ElastiCube model, JAQL formulas (measured values, RSUM, RANK, PAST/DIFF), widgets, dashboards | 1 and 4, but each is one ATA silently dropped; ATA also turned "Online revenue" into a plain sum |
   | GoodData | LDM, MAQL (BY / BY ALL / WHERE / FOR PREVIOUS), insights, dashboards | 2 vs 3 (complex-retail) |
   | MicroStrategy | schema, metrics with levels and conditionality, OLAP functions, dossiers, prompts | 4 vs 13 (levels-filters), 1 vs 1 (e2e-sales) |
   | Spotfire | data tables, relations (composite keys), OVER / windows, document properties | 6 vs 6 (now as items, not dropped) |
   | Cognos (new, had no code reader) | data modules, Framework Manager model.xml (shortcuts, role-playing), report specs, prompts | – (tested on the 9 read-cognos samples) |

   The old ATA route stays only as the fallback when a direct reader fails (`compile.mjs` `--reader auto`);
   Cognos has no fallback. `compiled.py` now treats Cognos as a compiled source.
3. Points to confirm with a tool expert: Spotfire `OVER` ignoring axes it doesn't name; Sisense relationship
   direction (guessed from key names and sizes, with a review note) and week start; MicroStrategy calendar-dependent
   day/week functions; GoodData `BY` (interpreted). Cognos `#prompt()#` macros and per-user row security in FM SQL
   are reported as gaps.

## What changed since 27-Nov (work of 2–6 Dec)

Nothing after the 30-Nov "Initial commit" is committed yet. All of the below is in the working tree only (see "Not done").

1. **The compiler (`BIM_Agents/compile/`).** Read → BI summary → write done by code, with N + M parts instead of
   N × M pair converters. They meet at the existing `contracts/bi-summary.md`, so the review gate, bim-verify and the
   gates are unchanged.
   - **Frontends (16 sources):**
     - Qlik has its own lowering to neutral formulas.
     - Power BI reads the project (`.pbip`, `.pbit`, `model.bim`), with a shared DAX → neutral lowering (`core/daxlower.mjs`).
     - **Direct readers** read the tool's own files straight to the neutral summary, with no Power BI model in between,
       for Tableau, Looker, ThoughtSpot, QuickSight, Omni, Mode, Hex, Metabase and Streamlit (`frontends/<tool>-direct/`).
       They are used first (`--reader auto`).
     - Domo, Sisense, GoodData, MicroStrategy and Spotfire (and the direct tools on failure) still go through ATA's
       `<source>-to-powerbi` converter. Its Power BI model is read back and lowered. The ATA code is copied unchanged into `vendor/`.
     - Cognos has no frontend yet, so it uses the agents.
   - **Backends (5 targets):**
     - Power BI: PbiKit, the model and the pages.
     - Tableau: `.twb`.
     - QuickSight: datasets, analysis and dashboard JSON.
     - Streamlit: app, one SQL query per visual.
     - Omni: views, relationships, topics YAML and dashboards.
     - Sigma has no backend, so it uses the agents.
   - **Fallback lane (`core/fallback.mjs`)**: the only model call. It is batched `claude -p` with a JSON schema and checks the answers.
     Results are cached in `~/.bi-migrator/compile-cache`.
   - **Contract extensions** (additive): `LOOKUP`, `MONTHNAME`/`DAYNAME`, `PERCENTILE`, grain `keep_selections` /
     `aggregate`, hidden helper metrics, `sort_by`, table load steps, filter value lists, `review_notes`.
   - **Tests**: `node --test BIM_Agents/compile/tests/`, with fixtures for every frontend and backend.
2. **Uploads for every source, taken the way ATA takes them** (`server/bim_mcp/read/uploads.py`,
   `web/src/app/core/source-uploads.ts`). New migration shows each source's accepted files and a hint:
   - `.qvf` / `.zip` for Qlik
   - `.twb` / `.twbx` / `.tds(x)` for Tableau
   - `.pbit` / `model.bim` / `.pbip`-as-zip for Power BI (`.pbix` is refused with ATA's message)
   - LookML, TML, Omni YAML, Mode / Hex / Metabase / QuickSight / Sisense / GoodData / MicroStrategy / Spotfire exports

   Packed files get a readable copy beside them:
   - a `.twbx` is unzipped, and its text/Excel data is gathered in `packaged-data/`
   - a `.pbit` gets `model.bim` and `report-layout.json`

   For sources without a reader here, the Analysis tab shows an "Uploaded" card (files, notes) and the agent reads them at Pre-check.
3. **Qlik `.qvf` read without Qlik** (`bim_mcp/read/qlik/qvf.mjs`, `qvfdata.mjs`, ATA's reader). A `.qvf` is written
   out as an unbuild folder. The data of its last reload is rebuilt as the CSV/TXT files the script loads, then copied to
   `Documents\BI Migrator data\<migration>`, and the report reads it there (`common.data_folder_for`).
4. **Where each data source is (`server/bim/pipeline/connections.py`).** Pre-check resolves every summary data source to
   connection details (host, database, schema, warehouse, path, sign-in method; never secrets), in this order:
   1. the person's pick
   2. a matching database connection in Connections
   3. what the summary says

   The result is written to `<run>/connections.json`, which the compiler (`--connections`) and the write agents use.
   - New API `PUT /api/jobs/{id}/connections/{dataSourceId}`.
   - Picks can also be keyed by the source tool's connection name (e.g. Looker `snowflake_demo`) or `*`, so the
     frontend knows which warehouse table or SQL each table reads.
5. **Offline validation for Power BI builds** (`pipeline/datacheck.py`, `sourcedata.py`, `bim_mcp/verify/pbi/datacheck.mjs`,
   `pbipcheck.mjs`).
   - Before the Validation agent runs, BI Migrator runs ATA's project check (`project-check.json`).
   - When the upload carries data (`.qvf`, `.twbx`), it also computes every parity check from it (`parity/offline-check.json`):
     source formula over source data vs Power BI measure over the file the model reads.
   - Afterwards the results are forced into `write-report.json`.
   - A TMDL-only model isn't checked offline.
6. **Two new Settings (Settings → Defaults)**:
   - **Number checks that can't run**: *skip and list* (default, as ATA) or *wait for a sign-off*. Parity gate: `assert_parity(skip_not_run=…)`.
   - **Gaps**: *list and carry on* (default, as ATA's Changes required) or *wait for a decision on each*.

   So by default a migration finishes with gaps and not-run checks listed, not held.
7. **Smaller changes**:
   - Pre-check's build check asks only for Node.js and the compiler on a compiled route.
   - A dry run reports missing outputs but never stops on them.
   - The orchestrator's summary step reads first only when the compiler can't.
   - Tests were updated (`test_read`, `test_verify`, `test_skills`, `test_api`, `test_pipeline`).
   - New tests: `test_compiled*`, `test_connections`, `test_datacheck`.

A migration that was read but not started stops after the BI summary; **Start** carries on from
Pre-check. **Restart** (migration header) clears what the stages wrote, reads the report again and
runs everything from the BI summary (your answers to its questions are kept).

## What works now

- **Assistant (menu → Assistant).** A chat for anything in the BI space: how the app works, where each
  migration stands and why, planning a migration as epics and stories and creating them in Jira, reading and
  writing Confluence, git work, and general BI questions. It is Claude Code (`bim/assistant.py`,
  `/api/assistant`) with a live snapshot of the app in every message, read-only access to the run folders,
  BIM_Agents and these docs, web search, and every MCP server in Customize ticked for **Assistant**. It asks in
  the app before it changes anything (see approvals below). Conversations keep
  their memory (Claude Code `--resume`), the steps it took show under each answer, and Stop ends a reply. It
  uses the "Test agent and chat model" in Settings (Sonnet by default; about $0.05–0.15 a message, Opus about 5×).
  Built-in servers for it:
  - **Atlassian Rovo MCP (Jira & Confluence)**: Atlassian's official server through `mcp-remote`. Press
    **Test** once in Customize → MCP servers: your browser opens and you sign in to Atlassian yourself (the
    token stays in `~/.mcp-auth`, never in BI Migrator). The Assistant uses it only after that Test passes.
  - **Git MCP** (`@cyanheads/git-mcp-server`, 28 tools): status, diff, log, branches, commit, pull, push, tags
    in any repository you name; pushes use git's own sign-in. Tested: Ready.
  - **bim-app** (BI Migrator's own, `bim_mcp/app`): the Assistant can start, stop, re-run from a stage (with a
    note), restart, answer the summary's questions (one, or all with the recommended options), approve a waiting
    stage, read a source again and test a connection. Deleting or creating migrations and Settings stay manual.
  - Any other MCP server: Customize → Add MCP server, tick "Assistant".
- **Approvals are the app's, not the model's.** Claude Code runs with only read tools allowed and
  `--permission-prompt-tool mcp__bim-app__approve`: every other tool call (a BI Migrator action, a Jira or
  Confluence write, a git commit or push, a file outside BI Migrator's folders) reaches that gate. Reads
  (`get*`, `list*`, `search*`, git status/diff/log …) pass at once; anything else shows an approval card in the
  chat with what it will do, and runs only on **Approve** (or **Approve all like this** for the rest of the
  reply). **Decline** takes an optional note back to the Assistant. Cards wait 15 minutes; Stop declines them.
  Only the web page can decide a card (`X-BIM-Client: web`); bim-app asks with `assistant`. With bim-app
  switched off the Assistant can only read. Not yet tried end to end by a person.

- **The Pipeline is a conversation.** For a live migration the Pipeline tab is one thread: what was
  read, each stage as a short message (with "What converted" / "What was checked" details), the
  questions, the Power BI Desktop step, and your chat with the assistant, in order, with the current
  action at the end and a message box at the bottom. The stage strip stays on top.
- **Questions up front, answered with a click.** The BI summary's questions arrive about a minute after
  the read, each with 2–4 answer options (one recommended) and "Other…". "Use recommended for the rest"
  answers them all. Options can act: "Download the files to a local folder" copies a Qlik app's data
  files (Engine API, temporary session app, exact copies) to `Documents\BI Migrator data\<migration>`.
  Once the blocking ones are answered, a Pre-check that stopped on them carries on by itself.
- **Automatic by default (agent route).** When the model's sources need no sign-in (local files), BI Migrator opens
  the project in Power BI Desktop itself, the Modeling MCP refreshes and finishes the model, and the
  finished model is copied into the project, so nobody has to save in Desktop. Sources that need a
  sign-in still stop on the "Connect in Power BI Desktop" step.

- **The BI summary in under a minute.** BI Migrator builds everything mechanical from the extract
  (tables, columns, relationships, pages, visuals with fields and positions, filters, parameters,
  data sources, parity checks, gaps for unreachable data) and Claude writes only the judgement
  (purpose, meanings, neutral formulas, confidence, gaps, questions) in parallel one-shot calls with
  no tools. The rules come from BIM_Agents at run time (`contracts/neutral-formula.md`,
  `bi-summarizer/SKILL.md`, the cross-tool and source sections of `refs/source-constructs.md`).
  Analysis_application: 26 s, $0.21 (the agent: 7 min, $2.39). Asset Management: 52 s, $1.84,
  1–4 unresolved of 80. If the result fails the contract checks, the agent writes it instead.

- New migration for all 97 routes; uploading a Qlik export (Analysis, Scope); real-agent stages.
- **Pick reports from a source connection** in New migration and New project: search, tick
  one or many; each becomes its own migration (Qlik Cloud apps listed live; Tableau, Looker and
  Metabase listing written but untried). New project can add them as ready-to-start or start
  them straight away.
- **Picked Qlik Cloud apps are read straight away** over the Engine API (no data, own session,
  read-only), so Analysis and Scope fill in within seconds; Pre-check starts after the read.
  Analysis → Read again fetches it again.
- **No agent reads a Qlik app**: the source extract is written from what the Analysis read in
  about a second, at no cost (the read agent took 4–6 minutes and $1.30–2.20). Other sources are
  read by the agent at the start of the BI summary stage. Empty Qlik apps aren't started.
- **Each stage checks only what it needs, when it starts** (the "What this stage needs" row in its
  Checks), and each MCP server is offered only to the stage that uses it. The full computer check
  is Settings → Check this computer.
- **Pipeline**: uses the full window width; click any stage that has run to see its result and
  **Re-run from here** (optional note; the stages after it follow). The agent's live output is a
  terminal-style log you can show or hide (all stages, or the one you're viewing).
- **Ask for changes** is a chat button: an assistant answers from the migration's files
  (read-only, the Test model in Settings); your requests also go to the stage's agent on re-run.
- **Delete** a project (its migrations too, or keep them without a project) or a migration, from
  the project page or the migration header.
- **Agent route only (compiled routes build the model offline instead): Power BI targets connect to the actual source and are modeled by Microsoft's Power BI
  Modeling MCP** (`npx @microsoft/powerbi-modeling-mcp`, EULA accepted in Customize):
  1. Pre-check records each data source's connection details (type, host, database, schema,
     warehouse, path, sign-in method), never secrets and no data.
  2. Visuals and pages: the MCP creates the model offline with Power Query parameters holding those
     details and tables whose partitions read the real source tables; PbiKit builds the report
     pages; the project is written as PBIP (TMDL).
  3. You: **Connect in Power BI Desktop** card on the Pipeline: open the project, sign in to the
     source with Desktop's own sign-in, refresh, press "I'm connected".
  4. Validation: the agent connects the MCP to the open model and builds relationships, measures,
     calculated columns, hierarchies and RLS from the summary, checking each compiles. Then press
     Save in Desktop. Number checks are "not run" while "What the agent may see" is structure only.
- **Connect tab**: the migration's source and target connections, live sign-in checks, picking a
  connection (its sign-in is handed to the agent safely), the warehouses the extract found, and
  this computer's checks.
- **Report tab**: the BI summary (counts, confidence, open questions), what was built, number
  checks and gaps.
- **Changes required**: sign off gaps and number differences.
- **Tests**: the test agent runs library tests and a migration's own tests (Run, Run all tests).
- **Connections**: real sign-in check for Qlik Cloud (tried with your Live Test: 79 apps), plus
  Tableau, Looker, Metabase, Domo, GoodData and Sisense (written, not tried live).
- **Customize**: switch skills, MCP servers, packages and checks on or off, add your own, and
  test an MCP server.
- **Settings**: check this computer, delete run files now, automatic run-file clean-up.
- Delete a migration (bin icon in its header).

## Not done (needs you or later work)

- **Publishing to the target** (bim-write). For Power BI this needs your Microsoft/Fabric sign-in.
- Sign-in checks for Power BI/Fabric, Omni, ThoughtSpot and the other remaining tools.
- Analysis/Scope tabs for uploads other than Qlik: they show the "Uploaded" card. The compiler reads these uploads
  at the BI summary; the agent reads them only on fallback.
- Compiler gaps:
  - no `time_intelligence`, what-if parameters or Section Access → RLS in the Power BI backend (Section Access is reported as a blocker gap)
  - no QlikView `.prj`
- Offline number checks need data in the upload (`.qvf`, `.twbx`). Warehouse-backed sources stay `not_run`
  (skipped and listed by default). TMDL-only models aren't project-checked offline.
- No compiled route has been run end to end through the app on a real customer report. The tests use fixtures.
- Layout lint, warehouse checks and image comparison in bim-verify; gap escalation, evidence
  ledger and notes writer.
- Real logo and tool icons; Electron desktop packaging.
- **Nothing since the 30-Nov initial commit is committed.** All the 2–9 Dec work is uncommitted or untracked
  (`BIM_Agents/compile/`, the new pipeline modules, the `.qvf` reader). Also, 34 `__pycache__` files and the
  `egg-info` folder are tracked in git: add them to `.gitignore` and untrack them before committing.
- Small fixes:
  - Settings' new hints say "Review tab", but the migration tab is called "Changes required".

## Test status (run 2026-12-09)

- Backend: `python -m pytest` in `server/`: **104 passed**.
- Compiler: `node --test BIM_Agents/compile/tests/`: **456 passed** (was 365 before the new readers).
- Front end: `npx tsc -p tsconfig.app.json --noEmit` in `web/` is clean. `npx ng build` needs Node 20.19+ (this
  machine has 20.12), so the Angular templates weren't compiled.

## Starting state

The workspace is empty: all sample and test data was removed on 2026-11-27 (migrations, projects,
sample connections, the sample "Acme" Customize items, library tests, activity). Kept: your
**Live Test** Qlik Cloud connection, the built-in skills, MCP servers, packages and checks, and
your Settings. Demo data is now opt-in (`BIM_SEED=1` on an empty database).

The front end still carries the designed **Sales Analysis** walkthrough
(`/migrations/JOB-2026-0112-01`) as a demo of every screen. The Overview and sidebar show your
real migrations whenever the backend is running.

A real Qlik → Power BI run on the hub (before the clean-up) cost about $1.40 for Pre-check and
$2.50 for Semantic model with Claude Opus 5.5.
