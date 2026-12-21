# BI Migrator — backend

FastAPI + SQLite + a pipeline orchestrator, laid out like t2p:

```
Electron shell (later) → Angular SPA (../web) served by static.py → /api/*
  → pipeline orchestrator + run queue → agent per stage (Claude Code CLI, or dry run)
  → SQLite (SQLAlchemy), secrets encrypted with Fernet
```

## Run it

From the project folder (one level up). The virtual environment is `.venv` in the project folder:

```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -e ".\server[dev]"
cd server
..\.venv\Scripts\python.exe -m bim.main            # http://127.0.0.1:8765
..\.venv\Scripts\python.exe -m pytest              # 104 tests (need Node.js, ../skills, ../engine, ../test-data)
```

Or `tools\dev.ps1` from the project folder starts it for you (see `../tools/README.md`). If a deep project path
hits Windows' 260-character limit while installing compiled packages, put the environment somewhere shorter
(for example `%LOCALAPPDATA%\bi-migrator\venv`) and install the same way.

Then either open http://127.0.0.1:8765 (serves `../web/dist/web/browser` after `npm run build` in `../web`),
or run `npm start` in `../web` and open http://localhost:4200. The dev server proxies `/api` to
port 8765 (`web/proxy.conf.json`). API docs: http://127.0.0.1:8765/api/docs.

Port 8765 rather than 8000, which other local tools often hold.

| Variable | Default | |
| --- | --- | --- |
| `BIM_DATA_DIR` | `~/.bi-migrator` | Database, secret key, run files |
| `BIM_AGENT` | `auto` | `claude` (Claude Code CLI), `dry-run`, or `auto` = claude when on PATH. A dry run writes nothing: use `claude` for a real migration |
| `BIM_SKILLS_DIR` | `../skills` | The skills the agent works with (see `../skills/README.md`). `BIM_SKILLS_DIR` is still read |
| `BIM_ENGINE_DIR` | `../engine` | The code converter (see `../engine/README.md`) |
| `BIM_COMPILE` | `1` | `0` switches the compiled route off (every stage goes to the agent) |
| `BIM_STAGE_TIMEOUT` | `1800` | Seconds an agent may spend on one stage before it's stopped |
| `BIM_MAX_PARALLEL` | `2` | Migrations running at once |
| `BIM_SEED` | `0` | `1` adds the demo projects, migrations and connections to an empty database (built-ins are always added) |

## Layout

Start at `bim/main.py`; each folder below does one job.

| Path | What |
| --- | --- |
| `bim/main.py` | App factory, lifespan (DB, secrets, run queue, seeding), `bim-server` entry point |
| `bim/api/` | HTTP endpoints, one module per screen: `system` (health, doctor, platforms, settings, activity), `projects`, `data_sources`, `jobs`, `migration_tests` (the Tests screen), `extensions`, `assistant`; `views.py` turns database rows into the JSON the web app uses |
| `bim/pipeline/` | Runs a migration stage by stage (below) |
| `bim/pipeline/orchestrator.py` | Worker threads; before-gates → agent or compiled route → after-gates → stop at the gate or continue |
| `bim/pipeline/stages.py` | The stages, and which agent in `../skills/agents/` does each one |
| `bim/pipeline/agent.py` | Per stage: the stage's agent definition as the brief, a plugin of the route's skills for that role, `claude -p --plugin-dir … --mcp-config … --strict-mcp-config` run in the migration's run folder; stream-json parsed into stage messages |
| `bim/pipeline/compiled.py` | The compiled route: runs `../engine/compile.mjs` for BI summary (`--stage summary`) and Semantic model (`--stage write`) on every source × Power BI, Tableau, QuickSight, Streamlit, Omni; falls back to the agent when it can't. `BIM_COMPILE=0` switches it off |
| `bim/pipeline/summarize.py` | The quick BI summary when the compiler can't: a skeleton from the extract plus one-shot model calls |
| `bim/pipeline/results.py`, `questions.py` | What a stage produced (for the web app) and the BI summary's open questions |
| `bim/pipeline/precheck.py` + `bim_mcp/read/qlik_extract.py` | Pre-check without an agent for a Qlik app the Analysis read |
| `bim/pipeline/doctor.py`, `needs.py` | Environment doctor (Settings → Check this computer) and what a stage needs when it starts |
| `bim/pipeline/migration_tests.py` | The Tests screen's runner: one plain-English test against one migration |
| `bim/catalog/` | `platforms.py` (17 readers, 5 writers, 80 routes, from `../skills/capability-matrix.json`), `seed.py` + `seed.json` (built-ins, always in step, and sample data for an empty database) |
| `bim/core/` | Infrastructure: `config`, `db`, `models`, `settings`, `security`, `crypto` (Fernet key in the data folder; secrets are write-only through the API), `ids`, `common`, `cleanup`, `static` (serves the built SPA with index.html fallback) |
| `bim/integrations/` | Outside tools: `vendor_checks` (sign-in checks), `signin_env` (sign-in for agents), `mcp_check` (Customize → Test MCP server), `eula` (licence acceptances) |
| `bim/assistant.py` | The Assistant chat in the menu |
| `bim_mcp/` | MCP servers: `bim-read` (reads uploads) and `bim-verify` (checks each hand-off) for stage agents; `bim-app` (the Assistant's actions on the app) |
| `tests/` | `pytest`; example exports come from `../test-data/` |

**The agent does the migration, by following the skills** in `../skills`, or the code converter in `../engine`
does it for the routes it covers; the backend orchestrates, enforces the gates and records sign-off.

The skills are a hub, not pair converters: **Read(source) → BI Summary → Write(target)**. Any
reader feeds any writer through a plain-English, tool-neutral summary that a person approves
before anything is built (see `../skills/README.md` and `../docs/migration-flow.md`).

## How a stage runs (agent-first)

| Stage | Agent (`../skills/agents/`) | Skills (built-in) | Writes, in the run folder |
| --- | --- | --- | --- |
| (read) | none for a Qlik export the Analysis read (`precheck.build_extract`); otherwise `bi-read-handoff` at the start of BI summary | `read-<source>` | `01-read/` raw, native, `source-extract.json`, `read-notes.md` |
| BI summary | none by default: `bim/pipeline/summarize.py` (skeleton from the extract + parallel one-shot `claude -p --tools "" --json-schema` calls: 1 for the report, calculations in batches of 8, visuals in batches of 30); `bi-summarizer-agent` as the fallback | `bi-summarizer` rules, read into the prompt | `02-summary/bi-summary.json`, `.md`, `review.md` |
| Pre-check | none (`bim/pipeline/precheck.py`) | – | rebuilt extract; checks: summary covers it, data sources, blocking questions, what the build needs |
| Semantic model | `bi-write-handoff` (plan, model) + the Power BI Modeling MCP | `write-<target>` | `03-write-<target>/build-plan.md`, the model in `build/` (Power BI: part 1 offline, part 2 in the file open in Desktop) |
| Visuals and pages | `bi-write-handoff` (report) | `write-<target>` | the report's pages in `build/` |
| Validation | `bi-write-handoff` (parity, report) | `write-<target>` | `03-write-<target>/parity/`, `write-report.json`, `.md` |
| Publish | none | none | files only: the person downloads the build |
```
draft → queued → running → waiting ─approve→ queued → … → published
                    │          └─reject→ rejected ─re-run→ queued
                    └→ failed / cancelled ─re-run→ queued
```

- Stages: BI summary, Pre-check, Semantic model, Visuals and pages, Validation, Publish. The BI summary is
  queued as soon as the report is read (`summary-only` marker in `runs/<job>/` until Start; then the
  migration stops after the summary and Start carries on from Pre-check). It never stops at a gate:
  approving Pre-check approves the summary. Power BI's Semantic model always pauses after part 1 for
  the Desktop sign-in (`POST /jobs/{id}/desktop/connected` re-queues it for part 2). `POST /jobs/{id}/restart`
  clears the work folder (keeping answers.json), reads the report again and runs from the BI summary. "Review each stage"
  stops at the gates chosen in Settings (or per migration); "Automatic" runs straight through.
  Approving the Publish gate marks it published.
- Re-run passes the agent, as feedback: why the stage was rejected, chat notes since the last run,
  and the re-run reason.
- **Pre-check without an agent (Qlik).** The Analysis already read the export with the read-qlik
  parsers (`qdisc.mjs`, `qvs.mjs`) when the report was picked or uploaded. Pre-check copies the
  export to `01-read/raw/export`, parses it again (under a second) and reshapes the result into
  `source-extract.json` (`bim_mcp/read/qlik_extract.py`): tables (from the load script, or from the
  last reload's model when the script is hidden), associations as relationships, master and chart
  calculations, variables, filters, sheets with grid positions, connections (never secrets) and
  what couldn't be read. No agent, no cost, no data read. A Pre-check re-run with a note goes to
  the agent so the note is acted on; other sources still use the agent.
- **What a stage needs** is checked when that stage starts (`bim/pipeline/needs.py`), and only
  that: Pre-check: the export, something to migrate, Node.js, the read-qlik parsers (or Claude
  Code and the reader skill when the agent reads). Semantic model: Claude Code, the summarizer, the
  extract. Visuals and pages: Claude Code, the writer, the summary, Node.js 22+, and for Power BI the
  Modeling MCP (licence accepted) and npx. Validation: the build, and for Power BI, Power BI
  Desktop. A missing need stops the stage before any agent starts. The full computer check (every
  runtime and vendor CLI) is Settings → Check this computer; the old doctor gate no longer runs
  inside stages.
- **MCP servers go only to the stage that uses them**: a source tool's server to Pre-check, a
  target tool's server (e.g. the Power BI Modeling MCP) to Visuals and pages and Validation,
  bim-read to Pre-check; the summary stage works from files.
- **Empty apps aren't started.** When the picked Qlik app has no load script, model, master items
  or charts with fields, the Analysis says so and Start is refused (`analysis.json` `blocker`).
- Gates are Customize → Utilities. The bim-verify gates (source
  extract, summary, build plan, parity, gaps reviewed) run for real; the rest say "skipped, not
  built yet"; your own utilities run as commands (not in dry-run mode), with `{source}`,
  `{target}`, `{route}`, `{work}`, `{job}`, `{stage}` and `{run_dir}` filled in.
- Each migration has one run folder, `runs/<job>/work` (`01-read/`, `02-summary/`,
  `03-write-<target>/`, `signoff.json`); each stage attempt keeps its transcript and `mcp.json`
  in its own folder next to it.
- MCP servers offered to a stage: enabled, used by the migration agent, not "Planned", with a real
  address, and (for vendor servers) serving the route's source or target.
- A restart marks running stages "interrupted" and the migration failed, ready to re-run.

## bim-read (`bim_mcp/read/`)

Reads the source report a person uploads. **Qlik Sense only so far.**

- Input: a .zip of a `qlik app unbuild` / `corectl unbuild` folder (or a Qlik discovery
  folder). `PUT /api/jobs/{id}/source` (body = the zip, `Content-Type: application/zip`) unpacks
  it into `runs/<job>/input` (refusing unsafe paths, links and archives over 200 MB / 1 GB
  unpacked) and reads it straight away.
- The reading is the skill's own code: `qdisc.mjs` (export → neutral IR) and `qvs.mjs` (load
  script → tables, mappings, variables, Section Access, gaps), imported at run time from
  skills (`../skills/read/read-qlik/scripts/lib/`) by `read_qlik.mjs`. Nothing is vendored.
- `qlik.py` scores it with the read-qlik rubric (auto / manual / unhandled, `cost = 10·unhandled
  + 3·manual`, tag) and builds what the Analysis and Scope tabs show: inventory, complexity
  drivers, pre-checks, visuals with no equivalent, tables, master measures, variables, load
  script, and scope items with stable ids (`tb:`, `ms:`, `sheet:`, `obj:`).
- `GET /api/jobs/{id}/analysis` returns it (or `available: false` with `no-input` /
  `unsupported`); `DELETE /api/jobs/{id}/source` removes the upload.
- **For the agent** (`python -m bim_mcp read`): `list_readers`, `qlik_assess`, `qlik_inventory`,
  `qlik_load_script`, `qlik_extract` (saves the IR to `<WORK>/01-read/native/qlik-ir.json`, for
  `bi-read-handoff` to map into `source-extract.json`). Reads stay inside `BIM_INPUT_ROOT`. The prompt tells the agent where the export is.
- Not yet: Qlik Cloud discovery over the API (needs a Qlik connection's API key through the
  token broker), the tenant-wide assessment, QlikView `.prj`, screenshots, and the other 16
  sources.

## Output

`GET /api/jobs/{id}/output` zips what the writer built: `03-write-<target>/` (build, plan,
parity evidence, write report), the approved `02-summary/` and `signoff.json` ("Download the
build" in the migration header). 404 until `build/` has files. Publishing to the target is by
hand for now (bim-write is planned).

## bim-verify (`bim_mcp/verify/`)

Checks each hand-off against the skills' contracts. The schemas are read from
`../skills/contracts/` at check time (`jsonschema`, draft 2020-12), so editing a contract there
changes the check.

| Check | After | Passes when |
| --- | --- | --- |
| Source extract check (ut12) | Pre-check | `01-read/source-extract.json` validates against `source-extract.schema.json` and has tables |
| Summary check (ut3) | Semantic model | `bi-summary.json` validates; `bi-summary.md` and `review.md` exist; every extract id is in the summary or its gaps (no silent loss); every `unresolved` item has a gap |
| Build plan check (ut13) | Visuals and pages | `build-plan.md` names every summary item and `build/` has files |
| Parity gate (ut7) | Validation | every `parity[]` result in `write-report.json` is `pass`, or a person signed off why not (`fail` or `not_run`) |
| Gaps reviewed gate (ut8) | before Publish | every gap in the summary and the write report has a person's decision |

- **For the agent** (`python -m bim_mcp verify`, stdio): `check_extract`, `check_summary`,
  `summary_approved`, `check_plan`, `check_report`, `check_parity`, `list_gaps`,
  `list_parity_results`, `read_report`. Every `work` path must stay inside the run folder
  (`BIM_WORK_ROOT`). There is **no sign-off or approval tool**: those are a person's decisions.
- **For people:** `GET /api/jobs/{id}/review` lists gaps (ids `S-<item>` from the summary,
  `W-<item>` from the write report) and parity results with their sign-off, plus whether the
  summary is approved; `PUT /api/jobs/{id}/signoff` records a decision (accepted, fixed-by-hand,
  recreated, deferred) with a reason, written to `signoff.json` with this computer's account name
  as "by". The web app's Changes required tab does this for live migrations.
- Dry runs write nothing, so the checks say "skipped".
- The backend starts bim-verify with this Python and passes `BIM_WORK_ROOT`, `BIM_TARGET`,
  `BIM_SOURCE` and `BIM_SKILLS_DIR`.

## Security

- Listens on 127.0.0.1 only. Requests with another Host are refused (DNS rebinding).
- Every change needs the `X-BIM-Client` header, which other sites can't send without a CORS
  preflight that only the dev origin passes. Unknown origins are refused.
- Connection and MCP secrets are encrypted at rest, never returned (only `secretSet` or the
  secret names), never written to `mcp.json` (it holds `${BIM_SECRET_n}` placeholders; the values
  are set in the CLI's environment for that run) and never put in prompts.
- Request bodies refuse unknown fields.

## Connections, sign-ins and checks

- **Checking a connection** (`POST /api/data-sources/{id}/check`, Connections → Check it) signs
  in from the backend: Qlik Cloud API keys (tried live), Tableau PATs, Looker API clients,
  Metabase API keys, Domo clients, GoodData and Sisense tokens (written to each vendor's
  documented REST sign-in, not yet tried against a live instance). Other tools report that the
  secret is saved. The secret only goes to the address entered for that connection.
- **Picking reports** (`GET /api/data-sources/{id}/items`): lists what the connection can see:
  Qlik Cloud apps with their spaces (tried live: 79 apps), Tableau workbooks, Looker and
  Metabase dashboards (not tried live). New migration and New project use it; each ticked report
  becomes its own migration with `sourceObject` = `{id, name, kind, folder}` stored on the job
  (`jobs.source_object`). Qlik Cloud apps are fetched straight away (Engine API, qNoData, plus the
  REST model structure and lineage: names and types only); the fetch writes `bim-fetch.json`
  saying it is complete, so no agent goes looking for qlik-cli. Other tools' reports are read by
  the Pre-check agent through the source's API with the connection's sign-in.
- **Two-part secrets** are stored as `first:second` (Tableau `token-name:token-secret`, client
  `id:secret`, `username:password`); the form says which.
- **Sign-in for the agent** (`bim/integrations/signin_env.py`): a migration's source connection is handed to
  the Pre-check agent, the target connection to the write stages and the test agent, as the
  environment variables the skill's SKILL.md lists (e.g. `QLIK_TENANT_URL`, `QLIK_API_KEY`).
  They're set in the Claude Code process only; the prompt names the variables, never the
  values, and values are masked (`***`) in transcripts. Pick connections on the Connect tab
  (`PATCH /api/jobs/{id}/connections`).
- **MCP servers** (`POST /api/extensions/{id}/check`, Customize → Test connection): starts the
  local command (or connects to the remote URL with its saved secrets as headers), initializes
  it and lists its tools; the result is saved as the server's status.

## Tests (the test agent)

`POST /api/tests/{id}/run[?job=…]` runs a test with Claude Code (the Test model in Settings) on
each migration it applies to; `GET /api/tests/{id}/runs[?job=…]` returns results. The agent gets
the test, the migration's hand-off files (read-only), both sides' sign-ins, and the MCP servers
switched on for the Test agent (Playwright for screenshots). It writes `result.json` (`pass`,
`fail`, or `error` when it couldn't run the check) with evidence, in
`runs/<job>/tests/<test>-<run>/`. Needs `BIM_AGENT=claude`; with the dry-run stand-in a run
reports "error". The library's Run button and each migration's Tests tab use it.

## Reading a picked report, re-running from a stage, the chat

- `bim_mcp/read/qlik_cloud.py` opens a picked Qlik Cloud app over the Engine API
  (`wss://<tenant>/app/<id>/identity/<own session>`, `qNoData`, API key in the header) and writes
  the unbuild files (script, connections without strings, variables, master items, each sheet's
  property tree) to `runs/<job>/input/`; bim-read then analyses it like an upload. It runs in the
  background right after `POST /api/jobs` with a `sourceObject` (Analysis says `reason: reading`,
  or `read-failed` with the error); `POST /api/jobs/{id}/source/fetch` reads it again. A migration
  created with `start: true` is queued only after the read.
- `POST /api/jobs/{id}/rerun-from` `{stage, reason}` goes back to any stage and runs from there;
  chat requests about that stage go along as feedback.
- `POST /api/jobs/{id}/ask` `{text, stage}` stores the message (feedback for the next re-run) and
  `bim/pipeline/chatbot.py` answers it with Claude Code (Test model, Read/Glob/Grep only, the
  run folder only), stored as a stage message with role `assistant`.
- `DELETE /api/projects/{id}?migrations=delete|keep`.

## The Assistant (`bim/assistant.py`, `/api/assistant`)

The chat in the menu. Each message runs `claude -p --output-format stream-json` in
`~/.bi-migrator/assistant/<chat>/` (its `mcp.json` and `transcript.jsonl`, secrets masked) with:

- `<app_state>` before the person's text: every migration (status, stage, error, questions, last stage runs,
  run folder), connections (names, hosts and check results, never secrets), the Assistant's MCP servers and
  recent activity;
- `--append-system-prompt` with its rules (ask before any change outside the chat, no source data, how to plan
  a migration and create it in Jira, where to click in the app);
- Read, Glob, Grep, WebSearch, WebFetch and `mcp__<server>` for each enabled MCP server whose "Used by" includes
  **Assistant**; Bash, PowerShell, Write and Edit are denied. A server that signs in through the browser
  (`"signin": "browser"` in the catalog, e.g. Atlassian Rovo MCP via `mcp-remote`) is offered only after its
  Test passed (that Test waits up to `checkTimeout` seconds for the sign-in);
- `--resume <session>` for follow-ups (a lost session falls back to a new one with the last 12 messages).

Approvals: only reads are in `--allowedTools` (Read, Glob, Grep, WebSearch, WebFetch and bim-app's list/get
tools); `--permission-prompt-tool mcp__bim-app__approve` receives every other call. `bim_mcp/app/server.py`
`approve` lets read-named tools through (`is_read`) and otherwise POSTs `/api/assistant/chats/{id}/approvals`
(header `X-BIM-Client: assistant`) and polls until the person decides on the page
(`POST …/approvals/{aid}/decide`, header `web` only): approve, approve_all (same tool, rest of the reply) or
reject with a note. bim-app's actions call the backend's own API on 127.0.0.1. `MCP_TOOL_TIMEOUT` is 16 minutes
so a card can wait 15.

Tool calls stream into memory and the page polls `GET /api/assistant/chats/{id}` (`live.steps`); the finished
reply is stored as an `AssistantMessage` with its steps, seconds and cost. `POST …/stop` ends it. Model: the
Settings "Test agent and chat model".

## Power BI: actual source, Desktop sign-in, Power BI Modeling MCP

- `bim/integrations/eula.py`: the Power BI Modeling MCP (built-in `mv1`, `npx -y @microsoft/powerbi-modeling-mcp@latest --start`)
  is offered to agents only after a person accepts its EULA (`POST /api/extensions/mv1/eula`,
  Customize); it is then started with `PBI_MODELING_MCP_ACCEPT_EULA=true`.
- `connection_rules()` in `bim/pipeline/agent.py`: Pre-check records data sources with
  host/port/database/schema/warehouse/path/auth (no secrets); the summary carries them; for Power BI
  targets, Visuals and pages builds the model through the MCP offline (parameters + source
  partitions, no relationships or measures), exports TMDL, and PbiKit builds the report.
- `GET /api/jobs/{id}/desktop`, `POST …/desktop/open` (opens the .pbip in Power BI Desktop),
  `POST …/desktop/connected` (records `03-write-powerbi/desktop-connected.json` and continues).
  Validation refuses to start for Power BI until that marker exists, then models the open project
  through the MCP (relationships, measures, calculated columns, hierarchies, RLS, compile checks).
- The Qlik Cloud reader keeps connection strings with secrets masked (`connections.yml`) and lists
  what the load script reads (`data-references.json`).

## Housekeeping

- `DELETE /api/jobs/{id}` removes a migration and its run folder (refused while it runs).
- `POST /api/jobs/{id}/source/read` reads the uploaded export again.
- Run files (each stage attempt's transcript, mcp.json, scratch files and skills plugin, plus
  `01-read/data` and `screenshots`) are removed after Settings → Keep run files (checked at
  start-up and every 6 hours); `POST /api/system/cleanup` (Settings → Delete run files now)
  removes them for every finished migration. Hand-off files and builds are kept. The plugin's
  skill links are unlinked, never followed, so ../skills is never touched.

## Not built yet

- `bim-write`: publishing to the target (for Power BI this needs your Microsoft/Fabric
  sign-in). Publish is files only: download the build from the migration header.
- bim-read's Analysis and Scope tabs for sources other than Qlik exports (the agent still reads
  every source through its read skill at Pre-check).
- Sign-in checks for Power BI/Fabric (Microsoft sign-in), Omni, ThoughtSpot,
  MicroStrategy, Mode, Spotfire, Cognos, Hex, QuickSight and Streamlit.
- In bim-verify: layout and control lint, warehouse checks, image comparison.
- Gap escalation into Changes required, the evidence ledger and the notes writer (their
  utilities report "skipped").
- Schema changes beyond new nullable columns (added on start-up by `db.py`) need Alembic.
- Electron shell; the real PalTech logo and tool icons.
