# BI Migrator (`bi-migrator_1/`): in-depth walkthrough

> Builds on `_onboarding/01-overview.md`; read that first. All paths are relative to `bi-migrator_1/` unless they start with `_onboarding/`.
> Labels: **(inferred)** = my reading, not stated in the repo · **not found** = searched, doesn't exist.
> **Verified on 2026-12-10:** I ran the app (dry-run), the test suites (104 pytest ✔, 456 node ✔) and the compiler on a sample. Where this doc says "ran", it means that run.

## Plan

| Part | Covers | Status |
|---|---|---|
| **1** | **A1** App shell, config, storage, security (`server/bim/main.py`, `config.py`, `db.py`, `models.py`, `crypto.py`, `security.py`, `settings.py`, `platforms.py`, `seed.py`, `cleanup.py`) · **A2** REST API (`server/bim/api/*`) | ✅ this part |
| 2 | **A3** Orchestrator and stage machine (`pipeline/orchestrator.py`, `stages.py`, `needs.py`, `precheck.py`, `agent.py`, `chatbot.py`) · **A4** The compiler bridge and data checks (`pipeline/compiled.py`, `connections.py`, `datacheck.py`, `sourcedata.py`) | |
| 3 | **A5** The app's MCP servers (`bim_mcp/read`, `bim_mcp/verify`, `bim_mcp/app`) · **A6** Quick summary, results and questions (`summarize.py`, `results.py`, `questions.py`) | |
| 4 | **A7** Compiler core and the contracts (`BIM_Agents/compile/compile.mjs`, `core/*`, `BIM_Agents/contracts/*`) | |
| 5 | **A8** Compiler frontends (readers; Tableau in depth, the other 16 in a table) · **A9** Compiler backends (writers; Power BI in depth, the other 4 in a table) | |
| 6 | **A10** Skills and agent briefs (`BIM_Agents/read`, `write`, `agents`, `bi-summarizer`) · **A11** Web UI (`web/`) · **A12** Assistant and test agent | |
| 7 | **B** One migration traced end to end (`complex-retail.twb` → Power BI) | |
| 8 | **C** Conversion/mapping matrix · **D** Core data structures | |
| 9 | **E** External integrations · **F** Configuration reference | |
| 10 | **G** Quality and operations · **H** Risks and gaps · **I** "How do I…?" cheat sheet | |

Execution order for one migration (the order of section A):

```
browser ─▶ A11 web UI ─▶ A2 REST API ─▶ A1 DB / settings / secrets
                              │
                              ▼
                 A3 orchestrator (run queue, stages, gates)
        ┌─────────────┬───────┴──────────┬──────────────────┐
        ▼             ▼                  ▼                  ▼
  A5 bim-read    A4 compiled.py ─▶ A7–A9 compiler   A3 agent.py ─▶ Claude Code + A10 skills
  (upload,       (node compile.mjs)  (frontend →      (fallback / agent route)
   Qlik)                              summary →
                                      backend)
        └─────────────┴────────┬─────────┴──────────────────┘
                               ▼
                 A5 bim-verify gates (contract checks, parity, gaps) ─▶ download zip
```

---

# Part 1

## A1. App shell, configuration, storage and security

**Purpose.** It starts the web server, wires every shared object together (database, secrets, the run queue), and protects a local API that holds secrets and starts AI agents. Everything else in the backend hangs off what `create_app()` puts on `app.state`.

### Key files

| File | What it does |
|---|---|
| `server/bim/main.py` | `create_app(config=None, agent=None)` builds the FastAPI app. `run()` parses `--port` (default 8765) and `--reload`, then starts Uvicorn on **127.0.0.1 only**. |
| `server/bim/config.py` | `Config` (frozen dataclass) and `load_config()` read every `BIM_*` env var once. The docstring at the top lists them. |
| `server/bim/db.py` | `make_engine()` opens SQLite with `PRAGMA journal_mode=WAL` and `foreign_keys=ON`, creates tables, then calls `_add_missing_columns()`. `session_scope()` is commit-or-rollback. `get_db()` is the FastAPI per-request session dependency. |
| `server/bim/models.py` | The 16 SQLAlchemy tables (see Part 8, section D). |
| `server/bim/crypto.py` | `SecretBox`: Fernet encryption for secrets. `parse_env_lines()` turns `NAME=value` lines into a dict. |
| `server/bim/security.py` | `LocalOnly` middleware: host, origin and header checks. |
| `server/bim/settings.py` | `Settings` (Pydantic), stored as one JSON row in `app_settings`. `MODELS` maps UI names to Claude model ids. |
| `server/bim/platforms.py` | `TOOL_IDS` (17 two-letter ids ↔ skill-folder keys), `routes()`, `route()`, `catalog()`, all built from `capability-matrix.json`. |
| `server/bim/seed.py` | `sync_builtins()` keeps built-in extensions in step with `catalog/seed.json`. `seed_samples()` loads the demo data when `BIM_SEED=1`. |
| `server/bim/cleanup.py` | `safe_rmtree()` deletes folders without following links. `clean()` and `start_schedule()` delete old run files every 6 h. |
| `server/bim/ids.py` | Readable ids: `next_project()` → `PRJ-2026-0007`, `next_job()` → `JOB-2026-0112-01`, `next_simple()` → `c14`. |
| `server/bim/common.py` | `CamelModel` (camelCase JSON, `extra="forbid"`), `log()` (writes an `ActivityEvent`), `data_folder_for()`, `conflict()`/`not_found()`. |
| `server/bim/views.py` | ORM row → JSON for the UI: `job_dict`, `report_row`, `stage_run_dict`, `connection_dict` (only `secretSet`, never the secret), and the `STATUS` label map. |
| `server/bim/static.py` | `mount_spa()` serves `web/dist/web/browser`; unknown paths fall back to `index.html` for Angular routes. A placeholder page shows if the UI isn't built. |

### Start-up, step by step (`main.py` `create_app` → `lifespan`)
1. `load_config()` reads env vars. If `BIM_AGENT=auto` (the default), it uses `claude` when the `claude` CLI is on PATH, otherwise `dry-run` (`config.py:66-68`).
2. It creates the data folder (`~/.bi-migrator` by default), opens SQLite `bi-migrator.db`, and builds the sessionmaker.
3. `SecretBox(cfg.key_file)` loads or creates `secret.key` in the data folder. The key is created exclusively, so two processes can't write different keys.
4. It picks the agent: `ClaudeCodeAgent(claude_bin, stage_timeout)` or `DryRunAgent(dry_run_delay)`. A test can inject its own agent.
5. `Orchestrator(sessions, cfg, secrets, runner)` is created, `sync_builtins()` runs, then `orch.start()` starts the worker threads and marks stage runs cut short by a restart as `interrupted`.
6. If `BIM_SEED=1`, `seed_samples()` fills an **empty** DB with demo projects, jobs and connections. Sample connections never get a secret.
7. A `TestRunner` (test agent) and the clean-up thread start.
8. Middleware: `LocalOnly`, then CORS (allowed origins: `http://localhost:4200` and `http://127.0.0.1:4200`, the Angular dev server).
9. Routers mount under `/api` (`api/__init__.py` includes system, projects, data_sources, jobs, tests, extensions, assistant). The SPA mounts last. API docs are at `/api/docs`.

### Security rules (`security.py` `LocalOnly.dispatch`)
- **Host must be** `localhost`, `127.0.0.1` or `::1`. This stops DNS-rebinding, where a malicious site points its own hostname at your PC.
- **Origin**, if sent, must be the server itself or the dev server.
- **Any non-GET call to `/api/*` must carry the `X-BIM-Client` header.** A web page on another site can't add a custom header without a CORS preflight, which fails. So other sites can't trigger actions. Any value works; I used `X-BIM-Client: smoke` when I ran it.
- **Secrets** (`crypto.py`): connection and MCP secrets are Fernet-encrypted at rest (`DataSource.secret_enc`, `Extension.secrets_enc`). The API only returns `secretSet: true/false` (`views.connection_dict`).
  - If `secret.key` changes, `SecretBox.open()` returns `None` and the user must re-enter secrets.

### Settings (`settings.py` `Settings`)
Defaults: run mode `Automatic`; gates on every stage except `BI summary`; `parity_not_run="skip"`; `gaps_review="list"`; `number_tolerance="± 0.5%"`; `migration_model="Claude Opus 5.5"`; `test_model="Claude Sonnet 5.5"`; `max_turns=40`; `keep_days=30`; `agent_sees="samples"`.
- `load()` falls back to defaults if the stored JSON is from an older version.
- `_one_gate` refuses "Review each stage" with no gate ticked.
- **Saved, but no backend code reads them:** `refine_rounds`, `output_folder`, `notify_gate`, `notify_test_fail`, `notify_publish`. I grepped `server/` and found nothing outside `settings.py`; the web app only shows them on the Settings page. `date_format` is used by the UI only (`web/src/app/ui/activity-feed.ts`).

### Routes and maturity (`platforms.py`)
- `routes()` crosses every reader key with every writer key in `BIM_Agents/capability-matrix.json`, skipping a tool onto itself. That's 80 routes.
- `writer("fb")` returns `"pb"`: Fabric is a Power BI publish option, not its own writer.
- Route maturity is the weaker of the reader's `origin_maturity` (from the matrix) and the hard-coded `WRITER_MATURITY`: Power BI, QuickSight and Streamlit are `live`; Omni and Tableau are `foundation`.
  - The comment says Omni and Tableau are "agent-authored", but the compiler now has backends for both (Part 5), so this table looks **stale (inferred)**.
- `matrix()` reads `BIM_Agents/capability-matrix.json`. It falls back to the server's copy `server/bim/catalog/capability-matrix.json` only if BIM_Agents can't be found.

### Inputs → outputs
- **In:** env vars, `secret.key`, `bi-migrator.db`, `catalog/seed.json`, `capability-matrix.json`.
- **Out:** a running app with `app.state.config / sessions / secrets / orchestrator / tests`. Every action writes an `ActivityEvent` row through `common.log()`.

### Errors, edge cases and limits
- **No real DB migrations.** `db._add_missing_columns()` only adds new nullable columns. The docstring says renames would need Alembic (not used).
- **Id generation** (`ids._max_suffix`) scans every id on each insert, and `next_job` always ends in `-01`. Two jobs created at the same moment could clash (inferred; it's a single-user app, so unlikely).
- **Clean-up** never touches running jobs. It deletes stage folders (`^\d-[a-z-]+-\d+$`, e.g. `2-semantic-model-1`) plus `01-read/data` and `01-read/screenshots`, and keeps the hand-off files.
  - Links are unlinked, not followed, because per-run skill folders are links into `BIM_Agents`. Following them would delete the skills.
- **Single-user by design.** The "reviewer" recorded on approvals is the Windows login name (`api/jobs.py` `_reviewer()` → `getpass.getuser()`).

---

## A2. REST API (`server/bim/api/`)

**Purpose.** The web UI (and the Assistant via `bim-app`) does everything through these endpoints. `jobs.py` holds the migration life cycle; the others are CRUD for side objects.

### Endpoint map

| Router | Main endpoints | What they do |
|---|---|---|
| `system.py` | `GET /system/health`, `GET /system/doctor`, `POST /system/cleanup`, `GET /platforms`, `GET/PUT /settings`, `GET/POST /activity` | Health, machine check (`pipeline/doctor.run_doctor`), the route catalog, settings, and the activity log |
| `projects.py` | CRUD `/projects` | Groups of migrations. `DELETE ?migrations=delete` also removes the project's runs. |
| `data_sources.py` | CRUD `/data-sources`, `GET /{cid}/items`, `POST /{cid}/check` | Connections. `items` lists reports to pick, through `vendor_checks.list_items`; it returns 409 if no secret is saved (the error seen in the UI when I ran it). `check` signs in where a checker exists, which today is **Qlik Cloud API keys only**. |
| `jobs.py` | see below | The migration life cycle |
| `tests.py` | CRUD `/tests`, `POST /{tid}/run`, `GET /{tid}/runs` | Custom tests run by the test agent (A12) |
| `extensions.py` | CRUD `/extensions`, `PATCH /{xid}/enabled`, `GET/POST /{xid}/eula`, `POST /{xid}/check` | Customize: skills, MCP servers, packages, utilities (the verify gates are "utilities" `ut1`…`ut13`). `check` starts an MCP server and lists its tools (`mcp_check.py`). EULA acceptance is for the Power BI Modeling MCP. |
| `assistant.py` | `/assistant`, `/assistant/chats/*`, `/approvals/*` | The chat Assistant. `approvals/{aid}/decide` may only be called from the app's own page, never by the Assistant. |

### `jobs.py`: the migration life cycle in order

| Step | Endpoint → function | Key logic |
|---|---|---|
| 1. Create | `POST /jobs` → `create_job` | `JobIn._route` validates: known tools, route exists, Fabric only for Power BI, gate names valid, a picked report needs its connection. Defaults come from `Settings`. Status is `draft`. If the report was picked from a **Qlik Cloud API-key** connection (`_fetchable`), it starts fetching straight away. |
| 2a. Upload | `PUT /jobs/{id}/source` → `upload_source` | The body is the raw file (`application/zip` or `octet-stream`), name in `X-Filename`, size capped by `read.MAX_ZIP_BYTES`. **Qlik** (`read.supported`): unpack → `read.analyse_input` → `analysis.json` (Analysis/Scope tabs), then the BI summary is queued at once in summary-only mode. **All other tools**: `read.unpack_upload` + `uploads.describe` return an "uploaded" card, and the summary runs when you press Start. |
| 2b. Pick | `_start_fetch` (background thread) | `qlik_cloud.fetch_app` downloads into `input.new/` and swaps it in only on success, so a failed re-read keeps the last good copy. Markers `runs/<id>/reading` and `read-error.txt` tell the UI what's happening. |
| 3. Start | `POST /jobs/{id}/start` → `start` | If the summary is already running in summary-only mode, it just removes the marker so the run carries on. Otherwise it refuses if not `draft`, still reading, the read failed, or the analysis has a `blocker`. It starts at Pre-check if the summary already passed, else at BI summary → `_queue` (status `queued`, commit, `orchestrator.submit`). |
| 4. Gates | `POST /approve`, `/reject`, `/rerun`, `/rerun-from`, `/cancel` | `approve`: approving **Pre-check approves the BI summary** (`SUMMARY_STAGE = "Pre-check"`) and writes it into `02-summary/review.md` (`verify.record_approval`). For a Power BI **agent-route** build, Semantic model can't be approved until Desktop is connected. The compiled route and dry runs skip that check. The last gate sets `published`. `reject`/`rerun`/`rerun-from` gather the reject reason and chat notes into `feedback` for the next attempt. |
| 5. Questions | `GET /questions`, `PUT /questions/{qid}`, `POST /questions/recommended` | The summary's `open_questions`. Some options act: `download_datafiles` fetches Qlik Cloud data files into `Documents\BI Migrator data\<name>`. Once no blocking question is open, a Pre-check that failed on them restarts by itself (`_resume_after_answers`). |
| 6. Connections | `GET /connect`, `PATCH /connections`, `PUT /connections/{dsId}` | Where each data source lives. The picks are saved to `connections.json` (A4) and applied at Pre-check or the next BI summary. |
| 7. Power BI Desktop | `GET /desktop`, `POST /desktop/open`, `POST /desktop/connected` | `os.startfile(<pbip>)` opens the project (Windows only, else 501). `connected` writes a marker and resumes Semantic model part 2 (agent route). |
| 8. Review | `GET /review`, `/checks`, `/results`, `/report`, `PUT /signoff` | `checks` explains each gate ("what it compares against", `CHECKED_AGAINST`) and which stage files exist (`STAGE_OUTPUTS`). `signoff` records a person's decision on a gap or parity difference (`accepted`, `fixed-by-hand`, `deferred` or `recreated`, plus a reason) into `signoff.json` via `verify.sign_off`. |
| 9. Download | `GET /jobs/{id}/output` → `output` | Zips `verify.output_files()` (build, plan, parity, write report, approved summary, sign-offs) **in memory**. Returns 404 until something is built. |
| Other | `GET/PUT /scope`, `GET/PATCH /changes`, `POST /ask`, `POST /messages`, `DELETE /jobs/{id}` | Scope exclusions; the "Changes required" checklist; "Ask for changes" (saved and answered by `pipeline/chatbot.answer_async`); notes for the agent; delete (refused while running; removes the run folder with `safe_rmtree`). |

**Inputs → outputs.** JSON in camelCase (`CamelModel` refuses unknown fields) plus raw file uploads. Out: `job_dict` JSON, and files under `runs/<job>/` (`input/`, `analysis.json`, `work/…`).

**Who calls it / what it calls.** Called by the Angular stores in `web/src/app/core/*.ts` and by `bim_mcp/app/server.py` (the Assistant). It calls `bim_mcp.read.*` (upload, analysis, Qlik fetch), `bim_mcp.verify.core` (approval, gaps, parity, sign-off), `pipeline.orchestrator` (queue/cancel), `pipeline.connections`, `questions.py`, `results.py`, `vendor_checks.py`.

### Errors and edge cases
- **Errors are plain HTTP codes with readable text:** 404 `not_found`, 409 `conflict` for wrong state, 422 bad input, 413 too large, 415 wrong content type, 502 vendor failure, 501 not Windows.
- **Concurrency guard:** most changes are refused while status is `queued` or `running`. `_queue` commits before submitting so the worker thread sees `queued`.
- The background fetch never leaves `reading` behind; a `finally` removes it, even on unexpected errors.
- `CHECKED_AGAINST` openly marks gates **`ut4`, `ut5`, `ut6`, `ut9`, `ut10`, `ut11` as "not built yet, so it is skipped"**: DAX formatting, layout, screenshot look-alike, changes list, evidence ledger, notes file.

### Known limits in this module
- Live report picking that reads by itself works only for **Qlik Cloud with an API key** (`_fetchable`). Other connections can list items (`vendor_checks`) but aren't fetched by the app.
- The download zip is built fully in memory (`io.BytesIO`). A very large build could use a lot of RAM (inferred).
- `_download_for` builds its answer text with a Windows backslash (`f"{dest}\\"`), another sign the app is Windows-only.

---
*End of Part 1. Next: Part 2 — A3 Orchestrator and stage machine, A4 compiler bridge and data checks.*
