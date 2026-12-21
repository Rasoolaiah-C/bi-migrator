# P01 — Server core: `server/bim/*.py` (excluding `pipeline/`), `server/bim/api/*.py`, `server/bim/catalog/*`

ROOT = `c:\Users\Rasool.Chintamani\Downloads\bi-migrator-main\bi-migrator-main\bi-migrator_1`
All paths below are relative to ROOT unless absolute. Line numbers are `file:line` as of the read on 2026-12-14.

---

## 1. Partition overview

This partition is the **FastAPI + SQLite backend shell** of BI Migrator (package `bim`, version `0.1.0`). It:

- builds the FastAPI app and its lifespan (`main.py`): config from env (`config.py`), SQLite engine with WAL + light auto-migration (`db.py`), ORM tables (`models.py`), Fernet secret box (`crypto.py`), built-in extension sync + optional demo seed (`seed.py` + `catalog/seed.json`), the run-file cleanup thread (`cleanup.py`), the `Orchestrator` and `TestRunner` from `bim/pipeline/` (outside this partition), and the SPA static server (`static.py`);
- protects the local API (`security.py`: Host allow-list, Origin allow-list, mandatory `X-BIM-Client` header on mutating `/api/` calls) plus CORS for the Angular dev server;
- exposes the REST API under `/api` (`api/__init__.py` aggregates 7 routers: `system`, `projects`, `data_sources`, `jobs`, `tests`, `extensions`, `assistant`);
- converts ORM rows to the camelCase JSON the Angular app's stores use (`views.py`), plus shared helpers (`common.py`: `CamelModel`, `iso`, `log` → `activity_events`, `not_found`, `conflict`, `data_folder_for`);
- knows the platform catalog and 80 routes (`platforms.py` + `catalog/capability-matrix.json` / `BIM_Agents/capability-matrix.json`): 17 readers × 5 writers − 5 self-routes;
- holds app Settings as a single JSON row (`settings.py`), EULA acceptance (`eula.py`), connection sign-in checks and report listing against vendor REST APIs (`vendor_checks.py`), sign-in → env var mapping for skill scripts (`signin_env.py`), MCP server "Test" (`mcp_check.py`);
- reads the hand-off files in each run folder to present stage results (`results.py`) and the BI summary's open questions/answers (`questions.py`);
- implements the **quick BI summary** (`summarize.py`): deterministic skeleton from `01-read/source-extract.json` + parallel one-shot `claude -p --tools "" --json-schema` calls + assembly + schema fix + Markdown render + `bim-verify` assertion (used by the orchestrator as the second strategy after the compiler, before the summarizer agent);
- implements the **Assistant** chat (`assistant.py` + `api/assistant.py`): `claude -p --output-format stream-json` with an `<app_state>` snapshot, MCP servers given to "Assistant", `--resume` sessions, and an approval gate through the `bim-app` MCP server (`bim_mcp/app/server.py`) that POSTs approval cards back to this API.

How it fits the whole: the web app (`web/`, Angular 21) talks only to `/api/*` (header `X-BIM-Client: web`, see `web/src/app/core/api.service.ts:17`). Stage execution (agents, compiler, gates) lives in `server/bim/pipeline/` (orchestrator, agent, stages, precheck, compiled, chatbot, test_agent, doctor, connections, needs, datacheck, sourcedata). MCP servers live in `server/bim_mcp/` (`read`, `verify`, `write`, `app`). This partition is the glue: it persists state, validates requests, queues jobs onto the orchestrator (`Orchestrator.submit/cancel`), and reads/writes hand-off files under `~/.bi-migrator/runs/<job>/`.

Data-folder layout produced/used by this partition (default `BIM_DATA_DIR=~/.bi-migrator`):

```
~/.bi-migrator/
  bi-migrator.db                    SQLite (WAL: also -wal / -shm files)          db.py, config.py
  secret.key                        Fernet key (0o600, exclusive create)          crypto.py
  assistant/<chatN>/mcp.json        MCP config for one Assistant chat             assistant.py
  assistant/<chatN>/transcript.jsonl  stream-json lines, secrets masked "***"    assistant.py
  runs/<JOB-id>/
    input/                          uploaded / fetched source (read-only for agents)   api/jobs.py (job_input_dir)
    input.new/                      temporary fetch target, swapped into input/        api/jobs.py:_start_fetch
    analysis.json                   bim-read analysis (+ "blocker")                     api/jobs.py
    reading                         marker: background fetch in progress                api/jobs.py
    read-error.txt                  last fetch failure text                             api/jobs.py
    summary-only                    marker: stop after BI summary                       api/jobs.py (+orchestrator)
    <n>-<stage-slug>-<attempt>/     per-attempt run folder (cleanup target regex)       cleanup.py
    work/
      answers.json                  answers to open questions (kept on restart)        questions.py
      01-read/source-extract.json   extract                                             summarize.py reads
      01-read/data, 01-read/screenshots   removed by cleanup                            cleanup.py
      02-summary/bi-summary.json|.md, review.md                                         summarize.py, questions.py
      03-write-<target>/build-plan.md, write-report.json, build/, parity/               results.py, api/jobs.py
      03-write-powerbi/desktop-connected.json  Desktop marker                           api/jobs.py
      connections.json              Pre-check resolution + picks (pipeline/connections) api/jobs.py
~/Documents/BI Migrator data/<sanitized job name>/   downloaded source data files        common.data_folder_for
```

---

## 2. Folder tree with line counts

```
server/bim/                         (partition total: 8,019 lines incl. catalog JSON)
├── __init__.py            3
├── main.py               86
├── config.py             80
├── db.py                 66
├── models.py            269
├── crypto.py             51
├── security.py           35
├── static.py             33
├── ids.py                35
├── common.py             83
├── settings.py           72
├── seed.py              169
├── platforms.py         116
├── views.py             128
├── results.py           285
├── questions.py         100
├── cleanup.py           115
├── eula.py               40
├── mcp_check.py          79
├── signin_env.py        112
├── vendor_checks.py     360
├── assistant.py         489
├── summarize.py         775
├── api/
│   ├── __init__.py        7
│   ├── system.py         93
│   ├── projects.py      100
│   ├── data_sources.py  168
│   ├── jobs.py         1248
│   ├── tests.py         134
│   ├── extensions.py    208
│   └── assistant.py     162
├── catalog/
│   ├── capability-matrix.json   174
│   └── seed.json               2144
└── pipeline/   (NOT in this partition)
```

---

## 3. File-by-file deep analysis

### 3.1 `server/bim/__init__.py` (3 lines)
- Purpose: package docstring "PalTech BI Migrator backend." and `__version__ = "0.1.0"` (`__init__.py:3`).
- Reverse deps: `main.py:13` (logged at startup, FastAPI `version=`), `api/system.py:12` (`/api/system/health` returns it).
- Usage: startup + health. Importance 10%.

### 3.2 `server/bim/main.py` (86 lines)
**Purpose:** app factory `create_app()` and CLI entry `run()` (`bim-server` console script per server/README "Layout").

**`create_app(config: Config | None = None, agent: Agent | None = None) -> FastAPI`** (`main.py:27`)
1. `cfg = config or load_config()` (env read once).
2. Defines `lifespan(app)` (`main.py:30-54`), executed at startup:
   1. `cfg.data_dir.mkdir(parents=True, exist_ok=True)`.
   2. `engine = make_engine(cfg.db_url)` → creates tables + adds missing nullable columns.
   3. `sessions = make_sessionmaker(engine)`.
   4. `secrets = SecretBox(cfg.key_file)` → creates `secret.key` if absent.
   5. Agent selection: `agent` param (tests inject), else `ClaudeCodeAgent(cfg.claude_bin, cfg.stage_timeout)` if `cfg.agent == "claude"`, else `DryRunAgent(cfg.dry_run_delay)` (both from `pipeline/agent.py`).
   6. `orch = Orchestrator(sessions, cfg, secrets, runner)` (`pipeline/orchestrator.py`).
   7. `with session_scope(sessions) as db: sync_builtins(db)` — built-in extensions always synced to `catalog/seed.json`.
   8. `orch.start()` — starts worker threads; comment: "marks runs cut short by a restart as interrupted".
   9. If `cfg.seed` (`BIM_SEED=1`): `seed_samples(db)` (only on an empty DB).
   10. Stores on `app.state`: `config`, `sessions`, `secrets`, `orchestrator`; plus `app.state.tests = TestRunner(sessions, cfg, secrets, runner.name)`.
   11. `stop_cleanup = threading.Event()`; `start_cleanup(sessions, cfg.runs_dir, stop_cleanup)` (daemon thread `bim-cleanup`).
   12. Logs `"BI Migrator %s · agent: %s · data: %s"` on logger `bim`.
   13. `yield`; on shutdown: `stop_cleanup.set()`, `orch.stop()`, `engine.dispose()`.
3. `FastAPI(title="BI Migrator", version=__version__, lifespan=lifespan, docs_url="/api/docs", openapi_url="/api/openapi.json", redoc_url=None)`.
4. Middleware: `LocalOnly(allowed_origins=cfg.allowed_origins)` added first, then `CORSMiddleware(allow_origins=list(cfg.allowed_origins), allow_methods=["*"], allow_headers=["Content-Type", "x-bim-client"])`. In Starlette the last-added middleware is outermost, so **CORS wraps LocalOnly** (CORS answers preflight OPTIONS; LocalOnly treats OPTIONS as safe anyway).
5. `app.include_router(api_router, prefix="/api")`; `mount_spa(app, cfg.web_dir)` (catch-all GET route, registered last).

**`run() -> None`** (`main.py:68`): argparse `--port` (int, default `8765`), `--reload` (flag). `logging.basicConfig(level=INFO, format="%(levelname)s %(name)s: %(message)s")`. Always binds `host="127.0.0.1"`. With `--reload`: `uvicorn.run("bim.main:create_app", factory=True, ...)`; else `uvicorn.run(create_app(), ...)`. `if __name__ == "__main__": run()`.

- Internal deps: `__version__`, `api.router`, `cleanup.start_schedule`, `config.Config/load_config`, `crypto.SecretBox`, `db.make_engine/make_sessionmaker/session_scope`, `pipeline.agent.Agent/ClaudeCodeAgent/DryRunAgent`, `pipeline.orchestrator.Orchestrator`, `pipeline.test_agent.TestRunner`, `security.CLIENT_HEADER/LocalOnly`, `seed.seed_samples/sync_builtins`, `static.mount_spa`.
- Reverse deps: `server/tests/conftest.py` (builds the app with a test config/agent), packaging entry point (`bim-server`).
- External: fastapi, starlette CORS, uvicorn, argparse, threading, logging.
- Usage: startup-only (once per process). Importance 95%. Dead code: none.

### 3.3 `server/bim/config.py` (80 lines)
**Purpose:** read runtime configuration from environment once into a frozen dataclass.

Module constants: `HERE = Path(__file__).resolve().parent` (= `server/bim`), `CATALOG_DIR = HERE / "catalog"`.

`_path(name, default) -> Path` (`config.py:30`): env var → `Path(v).expanduser().resolve()`, else default.

`@dataclass(frozen=True) class Config` (`config.py:35`):

| field | type | default |
|---|---|---|
| `data_dir` | Path | (required) |
| `web_dir` | Path | (required) |
| `skills_dir` | Path \| None | (required) — BIM_Agents; None when not found ("nothing can be read, summarized or written") |
| `agent` | str | (required) `"claude"` or `"dry-run"` |
| `claude_bin` | str | (required) |
| `dry_run_delay` | float | (required) |
| `max_parallel` | int | (required) |
| `seed` | bool | (required) |
| `stage_timeout` | int | `1800` |
| `allowed_origins` | tuple[str,...] | `("http://localhost:4200", "http://127.0.0.1:4200")` |

Properties: `db_url` → `f"sqlite:///{data_dir/'bi-migrator.db'}"`; `runs_dir` → `data_dir/"runs"`; `key_file` → `data_dir/"secret.key"`.

`load_config() -> Config` (`config.py:62`) — env vars:

| Env var | Default | Effect / parsing |
|---|---|---|
| `BIM_DATA_DIR` | `~/.bi-migrator` | data dir (expanduser+resolve) |
| `BIM_CLAUDE_BIN` | `claude` | Claude Code executable |
| `BIM_AGENT` | `auto` | lowercased; `auto` → `"claude"` if `shutil.which(claude_bin)` else `"dry-run"`; any other value → `ValueError("BIM_AGENT must be claude, dry-run or auto, not ...")` (startup crash) |
| `BIM_WEB_DIR` | `HERE.parent.parent/"web"/"dist"/"web"/"browser"` (= `ROOT/web/dist/web/browser`) | SPA folder |
| `BIM_AGENTS_DIR` | read indirectly via `bim_mcp.paths.agents_dir()` → default `PROJECT/"BIM_Agents"`; returns None unless `capability-matrix.json` exists there | `skills_dir` |
| `BIM_DRY_RUN_DELAY` | `0.6` | float |
| `BIM_MAX_PARALLEL` | `2` | `max(1, int(...))` |
| `BIM_SEED` | `0` | `== "1"` → True |
| `BIM_STAGE_TIMEOUT` | `1800` | `max(60, int(...))` seconds |

- `allowed_origins` is not overridable from env (dev port 4200 hard-coded). Invalid ints raise at startup.
- Internal deps: `bim_mcp.paths.agents_dir`. Reverse deps: `main.py`, `platforms.py` + `seed.py` (`CATALOG_DIR`), `pipeline/orchestrator.py:39`, `pipeline/test_agent.py:36`, `tests/conftest.py:9`.
- Usage: startup (type `Config` used everywhere). Importance 85%. Dead code: none.

### 3.4 `server/bim/db.py` (66 lines)
**Purpose:** SQLite engine, pragmas, create/upgrade schema, session helpers.

- `make_engine(url) -> Engine` (`db.py:16`): `create_engine(url, connect_args={"check_same_thread": False, "timeout": 30})`; on every DBAPI `connect` event runs `PRAGMA journal_mode=WAL` and `PRAGMA foreign_keys=ON`; `Base.metadata.create_all(engine)`; `_add_missing_columns(engine)`.
- `_add_missing_columns(engine)` (`db.py:31`): for each table in `Base.metadata.sorted_tables`, inspects existing columns; for each model column missing in the DB that is `nullable` and not PK: `ALTER TABLE "<t>" ADD COLUMN "<c>" <compiled type>`. Docstring: anything bigger needs Alembic. Non-nullable new columns are silently NOT added (would fail at query time).
- `make_sessionmaker(engine)` (`db.py:45`): `sessionmaker(engine, expire_on_commit=False)`.
- `session_scope(factory)` (`db.py:49`, contextmanager): yields a session, `commit()` on success, `rollback()` + re-raise on exception, `close()` always.
- `get_db(request)` (`db.py:63`): FastAPI dependency: `with session_scope(request.app.state.sessions) as s: yield s` → one session per request, committed after the handler returns.
- Reverse deps: `get_db` in all 7 api modules; `session_scope` in `main.py`, `cleanup.py`, `assistant.py`, `api/jobs.py`, `pipeline/chatbot.py:25`, `pipeline/orchestrator.py:41`, `pipeline/test_agent.py:38`, `tests/test_api.py:172`.
- Usage: hot path (every request). Importance 95%.

### 3.5 `server/bim/models.py` (269 lines) — SQLAlchemy 2.0 declarative

`now()` (`models.py:19`) → `datetime.now(UTC)`. `class Base(DeclarativeBase)` with `type_annotation_map = {dict[str, Any]: JSON, list[Any]: JSON, datetime: DateTime(timezone=True)}` (`models.py:23`). SQLite hands back naive datetimes → `common.iso()` re-adds UTC.

Nullability rule: `Mapped[X | None]` → NULL allowed; `Mapped[X]` → NOT NULL. `default=` values are Python-side insert defaults.

#### Table `projects` — `Project` (`models.py:27`)
| column | type | nullable | default | notes |
|---|---|---|---|---|
| id | String(32) PK | no | — | `PRJ-YYYY-NNNN` |
| name | String(200) | no | — | |
| description | Text | no | `""` | |
| run_mode | String(32) | no | `"Review each stage"` | |
| target_connection | String(200) | no | `""` | publish-to connection/workspace name (free text) |
| created_at | DateTime(tz) | no | `now` | |
| updated_at | DateTime(tz) | no | `now`, `onupdate=now` | |

Relationship: `jobs: list[Job]` back_populates `project`, `order_by="Job.id"` (no cascade; deletion handled in API).

#### Table `data_sources` — `DataSource` (`models.py:41`)
| column | type | nullable | default | notes |
|---|---|---|---|---|
| id | String(32) PK | no | — | `c1`, `c2`… |
| kind | String(8) | no | — | `bi` \| `db` |
| tool | String(8) | yes | — | ToolId (`ql`,`tb`,…, also `fb`) |
| db_type | String(32) | yes | — | SQL Server/Snowflake/PostgreSQL/Oracle/Databricks |
| name | String(200) | no | — | |
| host | String(500) | no | `""` | |
| auth | String(100) | no | `""` | sign-in method label |
| secret_enc | LargeBinary | yes | — | Fernet token |
| state | String(16) | no | `"untested"` | ok \| untested \| fail |
| state_text | String(200) | no | `"Not checked yet"` | |
| checks | JSON list | no | `list` | `[{name,state,detail}]` |
| found | String(100) | yes | — | e.g. "42 apps" |
| note | String(500) | yes | — | |
| used_by_extra | Integer | no | `0` | sample-data offset |
| checked_at | DateTime | yes | — | |
| created_at | DateTime | no | `now` | |

#### Table `jobs` — `Job` (`models.py:64`)
| column | type | nullable | default | notes |
|---|---|---|---|---|
| id | String(32) PK | no | — | `JOB-YYYY-NNNN-01` |
| project_id | FK projects.id `ondelete="SET NULL"` | yes | — | |
| name | String(200) | no | — | |
| source_tool | String(8) | no | — | ToolId |
| target_tool | String(8) | no | — | ToolId (writer) |
| publish_to | String(16) | yes | — | `workspace` \| `fabric` (Power BI only) |
| source_connection_id | FK data_sources.id SET NULL | yes | — | |
| target_connection_id | FK data_sources.id SET NULL | yes | — | |
| source_object | JSON | yes | — | `{id,name,kind,folder}` (None for upload) |
| run_mode | String(32) | no | `"Review each stage"` | |
| gates | JSON dict | no | `dict` | `{stage: bool}` |
| status | String(16) | no | `"draft"` | draft \| queued \| running \| waiting \| rejected \| failed \| cancelled \| published |
| stage | String(32) | yes | — | current stage name |
| error | Text | yes | — | |
| items_ok / items_not / items_todo | Integer | no | `0` | roll-ups |
| tests_passed / tests_total | Integer | yes | — | |
| created_at | DateTime | no | `now` | |
| updated_at | DateTime | no | `now` (no onupdate; set manually) | |

Relationships: `project`; `stage_runs: list[StageRun]` order_by StageRun.id, `cascade="all, delete-orphan"`; `changes: list[ChangeItem]` cascade all, delete-orphan, order_by ChangeItem.id. (ScopeExclusion/TestDefinition/TestRun/Artifact rely on DB `ON DELETE CASCADE` with `PRAGMA foreign_keys=ON`.)

#### Table `stage_runs` — `StageRun` (`models.py:98`)
| column | type | nullable | default |
|---|---|---|---|
| id | Integer PK | no | autoinc |
| job_id | FK jobs.id CASCADE, index | no | |
| stage | String(32) | no | |
| attempt | Integer | no | `1` |
| status | String(16) | no | `"running"`; documented: running \| waiting \| passed \| approved \| rejected \| failed \| cancelled \| interrupted. API additionally writes **`superseded`** (undocumented) |
| summary | Text | yes | |
| stats | JSON dict | no | `dict` (keys: costUsd, turns, maxTurns, seconds, stopReason, agent ∈ {compile, quick, none, …}, dryRun, Tables, Metrics, …) |
| feedback | Text | yes | |
| reject_reason | Text | yes | |
| started_at | DateTime | no | `now` |
| finished_at | DateTime | yes | |

Relationships: `job`; `messages: list[StageMessage]` cascade all, delete-orphan.

#### Table `stage_messages` — `StageMessage` (`models.py:117`)
id Integer PK; stage_run_id FK stage_runs.id CASCADE, index; role String(16) (agent \| user \| assistant \| system \| tool \| gate); text Text; data JSON nullable (gate rows carry `utility`, `ok`, `skipped`, `name`, `when`, `blocking`, `lines`, `probes`); at DateTime default now. Relationship `stage_run`.

#### Table `stage_item_reviews` — `StageItemReview` (`models.py:129`)
UniqueConstraint(`stage_run_id`,`item_key`). id PK; stage_run_id FK CASCADE index; item_key String(200); verdict String(16) (ok \| change \| skip); note Text nullable; at default now. **No reader/writer found in this partition** (legacy from t2p).

#### Table `artifacts` — `Artifact` (`models.py:142`)
id PK; job_id FK jobs CASCADE index; stage_run_id FK stage_runs SET NULL nullable; kind String(32) (mcp-config \| transcript \| pbip \| screenshot \| notes …); path String(1000) relative to the job run folder; size Integer default 0; sha256 String(64) nullable; created_at default now. Rows deleted by `cleanup.clean` when their folder is removed.

#### Table `change_items` — `ChangeItem` (`models.py:154`)
id String(64) PK; job_id FK CASCADE index; group String(32) (Rebuild \| Double-check \| Set up); title String(500); detail Text default ""; done Boolean default False.

#### Table `scope_exclusions` — `ScopeExclusion` (`models.py:166`)
Composite PK (`job_id` FK jobs CASCADE, `item_key` String(200)); reason String(500) nullable.

#### Table `test_definitions` — `TestDefinition` (`models.py:173`, `__test__ = False`)
id String(32) PK (`lt…` library, `t…` job's own); job_id FK jobs CASCADE nullable index (NULL = library); name String(200); kind String(16) (Data \| Look \| Security \| Behaviour); check Text; tolerance String(50) default "exact"; applies_to JSON default "all" ("all" or [job ids]); runs String(20) default "After publish"; enabled Boolean default True; last JSON nullable; created_at.

#### Table `test_runs` — `TestRun` (`models.py:191`)
id PK; test_id FK test_definitions CASCADE index; job_id FK jobs CASCADE (not null); status String(16) (queued \| running \| pass \| fail \| error); result JSON default dict; started_at default now; finished_at nullable.

#### Table `extensions` — `Extension` (`models.py:203`)
id String(32) PK; kind String(16) (skill \| mcp \| package \| utility); name String(200); description Text default ""; built_in Boolean default False; enabled Boolean default True; used_by JSON list default list ("Migration agent" \| "Test agent" \| "Assistant"); config JSON dict default dict (kind-specific: routes, source, instructions, transport, endpoint, secrets (names only), status, checkDetail, checkTimeout, signin, env, vendor, note, ecosystem, version, when, stage, command, blocking); secrets_enc LargeBinary nullable (NAME=value lines, encrypted); position Integer default 0; created_at.

#### Table `activity_events` — `ActivityEvent` (`models.py:222`)
id PK; at DateTime default now **index**; actor_kind String(16) (person \| agent \| system); actor_name String(100); type String(16) (approval \| agent \| run \| publish \| test \| change \| setup); job_id String(32) nullable index (no FK: history survives job deletion); migration String(200) nullable; text Text; detail Text nullable.

#### Table `app_settings` — `AppSetting` (`models.py:235`)
key String(64) PK; value JSON. Keys in use: `"settings"` (settings.py), `"pbi_modeling_mcp_eula"` (eula.py).

#### Table `assistant_chats` — `AssistantChat` (`models.py:241`)
id String(32) PK (`chat1`, `chat2`…); title String(200) default "New chat"; session_id String(64) nullable (Claude Code session for `--resume`); job_id String(32) nullable (no FK); cost_usd float default 0.0; created_at; updated_at. Relationship `messages` cascade all, delete-orphan, order_by AssistantMessage.id.

#### Table `assistant_messages` — `AssistantMessage` (`models.py:258`)
id PK; chat_id FK assistant_chats CASCADE index; role String(16) (user \| assistant \| error); text Text; data JSON nullable (`{seconds, costUsd, turns, servers, steps, failed?}`); at default now.

- 15 tables. Reverse deps: all api modules, assistant, cleanup, common, db, eula, ids, seed, settings, views, pipeline/chatbot, orchestrator, test_agent; tests test_api, test_read, test_skills, test_verify.
- Usage: hot path. Importance 100%. Dead: `StageItemReview` (unused).

### 3.6 `server/bim/crypto.py` (51 lines)
**`class SecretBox(key_file)`** (`crypto.py:16`):
- `__init__`: mkdir parent; if the key file is missing, `os.open(key_file, O_WRONLY|O_CREAT|O_EXCL, 0o600)` and write `Fernet.generate_key()`; `FileExistsError` ignored (two processes starting together); then `Fernet(key_file.read_bytes().strip())`. (0o600 has little effect on Windows.)
- `seal(value) -> bytes|None` (`:29`): `None`/`""` → None, else `encrypt(value.encode())`.
- `open(token) -> str|None` (`:32`): empty → None; `InvalidToken` → None ("key was replaced; the user has to enter the secret again").

**`parse_env_lines(text) -> dict[str,str]`** (`crypto.py:41`): for each line containing `=`: split once, strip the name, accept if `name.replace("_","").isalnum()` and not `name[0].isdigit()`; value stripped. Lines without `=` ignored. (`isalnum()` accepts Unicode letters.)
- Reverse deps: `main.py` (SecretBox), `api/extensions.py:19` (parse_env_lines), `assistant.py:38`, `pipeline/orchestrator.py:40`, `pipeline/test_agent.py:37`; `app.state.secrets.seal/open` in `api/data_sources.py`, `api/extensions.py`, `api/jobs.py`, `assistant.py`.
- Usage: occasional. Importance 80%.

### 3.7 `server/bim/security.py` (35 lines)
Constants: `SAFE_METHODS = {"GET","HEAD","OPTIONS"}`, `LOCAL_HOSTS = {"localhost","127.0.0.1","::1"}`, `CLIENT_HEADER = "x-bim-client"`.

**`class LocalOnly(BaseHTTPMiddleware)`** (`security.py:22`), `dispatch`:
1. `request.url.hostname not in LOCAL_HOSTS` → 403 `{"detail":"Host not allowed"}` (stops DNS rebinding).
2. `Origin` present and not in `allowed_origins` and `!= f"{scheme}://{Host header}"` → 403 `{"detail":"Origin not allowed"}`.
3. Method not in SAFE_METHODS and path starts with `/api/` and no non-empty `x-bim-client` header → 403 `{"detail":"Missing X-BIM-Client header"}`. Any value passes here (web sends `web` — `web/src/app/core/api.service.ts:17`; bim-app sends `assistant` — `server/bim_mcp/app/server.py:51`; tests send `test` — `server/tests/conftest.py:14`). Value-specific checks are only in `api/assistant.py:_from`.
- Reverse deps: `main.py:22`. Usage: hot path. Importance 85%.

### 3.8 `server/bim/static.py` (33 lines)
`PLACEHOLDER` HTML: "BI Migrator backend is running / The web app hasn't been built. Run `npm run build` in `web/`, or use `npm start` there and open localhost:4200 / API docs: /api/docs".
`mount_spa(app, web_dir)` (`static.py:18`) registers `GET /{path:path}` (`include_in_schema=False`): path `api` or `api/...` → 404; no `index.html` → placeholder; if path resolves to a file inside the root (`is_file()` and `is_relative_to(root)` — traversal guard) → `FileResponse`; otherwise `index.html` with `Cache-Control: no-cache` (client routes). Reverse deps: `main.py:24`. Usage: every page load. Importance 40%.

### 3.9 `server/bim/ids.py` (35 lines)
- `_max_suffix(db, model, pattern) -> int` (`ids.py:14`): scans **all** ids of the table, `fullmatch`, max int of group 1. O(n) per insert.
- `next_simple(db, model, prefix)` (`:24`): `f"{prefix}{max+1}"`, regex `re.escape(prefix)+r'(\d+)'`. Prefixes used: `c` (connections), `x` (extensions), `lt`/`t` (tests), `chat` (assistant chats).
- `next_project(db, model)` (`:28`): `PRJ-{UTC year}-{NNNN:04d}`, regex `PRJ-{y}-(\d+)`.
- `next_job(db, model)` (`:33`): `JOB-{year}-{NNNN:04d}-01`, regex `JOB-{y}-(\d+)-\d+` — trailing part always `-01`.
- Read-then-insert is not atomic (concurrent creates could collide → IntegrityError 500).
- Reverse deps: api assistant/data_sources/extensions/jobs/projects/tests. Usage: on create. Importance 40%.

### 3.10 `server/bim/common.py` (83 lines)
Actor tuples: `YOU = ("person","You")`, `SYSTEM = ("system","BI Migrator")`, `AGENT = ("agent","Migration agent")`.
- `class CamelModel(BaseModel)` (`:22`): `ConfigDict(alias_generator=to_camel, populate_by_name=True, extra="forbid")` — camelCase bodies; unknown fields → 422.
- `iso(dt)` (`:28`): None → None; naive → UTC; `isoformat().replace("+00:00","Z")`.
- `data_folder_for(name, job_id) -> Path` (`:36`): `Path.home()/"Documents"/"BI Migrator data"/(re.sub(r"[^A-Za-z0-9 _.-]+","_",name).strip() or job_id)`. Users: `api/jobs.py:939`, `pipeline/compiled.py:151`, `pipeline/sourcedata.py:55,79`.
- `not_found(what,key)` → `HTTPException(404, f"{what} {key} not found")`; `conflict(message)` → `HTTPException(409, message)`.
- `log(db, type, text, *, actor=YOU, job=None, job_id=None, migration=None, detail=None, at=None) -> ActivityEvent` (`:50`): adds an ActivityEvent (job_id/migration from `job` if given). No flush.
- `activity_dict(e)` (`:72`): `{id, at, actor:{kind,name}, type, text}` + optional `job`, `migration`, `detail`.
- Reverse deps: all api modules, `assistant.py`, `settings.py`, `views.py`, `pipeline/compiled.py`, `orchestrator.py` (SYSTEM, AGENT, log), `sourcedata.py`, `test_agent.py`. Usage: hot. Importance 80%.

