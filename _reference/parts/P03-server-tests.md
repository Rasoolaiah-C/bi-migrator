# P03 — server/tests (backend test suite)

Scope: `bi-migrator_1/server/tests/**` (36 files, 5,308 lines incl. fixtures; `__pycache__`/`.pytest_cache` ignored).
All paths below are relative to `bi-migrator_1/` unless absolute. Line refs are `file:line` in the test file.

---

## 1. Overview

### Framework
- **pytest ≥ 8** + **httpx ≥ 0.27** (dev extras in `server/pyproject.toml` `[project.optional-dependencies] dev`).
  `[tool.pytest.ini_options] testpaths = ["tests"]`. No `pytest.ini`, no `setup.cfg`, no markers registered, no plugins
  (no pytest-asyncio: async code is driven with `asyncio.run(...)` inside sync tests).
- FastAPI's `fastapi.testclient.TestClient` (Starlette, httpx-based) drives the real app built by `bim.main.create_app`.
  The client is entered as a context manager (`c.__enter__()`), so the **lifespan runs**: SQLite DB created, built-ins
  synced, sample data seeded, `Orchestrator` worker threads started, cleanup schedule started, `TestRunner` attached.
- The MCP SDK (`mcp>=2.3`) is used directly: `server.server.list_tools()/call_tool()` in-process, and
  `mcp.client.stdio.stdio_client` + `ClientSession` to spawn `python -m bim_mcp read|verify` as a subprocess.
- Tests import sibling modules by bare name (`from conftest import settle`, `from test_compiled import RecordingAgent`,
  `from verify_fixtures import ...`) — this works because pytest's default `rootdir`/`rootdir-relative` import mode
  (`prepend`) puts `server/tests/` on `sys.path`. There is no `__init__.py` in `tests/`.

### How to run
```
cd bi-migrator_1/server
%LOCALAPPDATA%\bi-migrator\venv\Scripts\python -m pytest          # Windows (venv exists: bim-server.exe, activate…)
python -m pytest tests/test_pipeline.py -q                         # one file
python -m pytest -k "not compiled"                                 # skip the Node-heavy compiled-route tests
```
The package must be importable (`pip install -e server[dev]`; `bim_server.egg-info` exists → editable install).

### Requirements / external dependencies
| Need | Used by | If missing |
|---|---|---|
| Python ≥ 3.11 (uses `datetime.UTC`, `X | None`) | everything | import errors |
| `../BIM_Agents` (resolved by `bim_mcp.paths.agents_dir()`: `$BIM_AGENTS_DIR` or `<project>/BIM_Agents`, must contain `capability-matrix.json`) | conftest (`skills_dir=agents_dir()`), test_skills, test_api platforms, test_verify schemas, all compiled tests | `agents_dir()` returns `None` → many tests fail (not skipped!) — only the compiled/connections tests skip |
| **Node.js on PATH** (`shutil.which("node")`) | test_read (module-level skip), test_datacheck (module-level skip), test_compiled*, 3 tests in test_connections | **skipped** with reason `"Node.js not installed"` / `"needs Node.js and BIM_Agents/compile"` |
| `BIM_Agents/compile/compile.mjs` + `compile/tests/fixtures/` + `compile/backends/<key>/build.mjs` | test_compiled, test_compiled_sources, test_compiled_targets, test_connections (needs_node) | skipped (per-module `pytestmark`, or `pytest.skip` per target) |
| `web/src/app/core/tools.ts` | `test_web_app_pairs_agree_with_backend` | test silently **returns** (passes) |
| Claude Code CLI | **never** — no test runs `claude`; `ClaudeCodeAgent` is only used to build a command line | — |
| Network | **never** — Qlik Cloud HTTP is monkeypatched (`vc._get`) | — |

Environment at time of reading: Node v24.18.0 at `C:\Program Files\nodejs\node`; BIM_Agents/compile has fixtures for
15 sources (domo, gooddata, hex, looker, metabase, microstrategy, mode, omni, powerbi, quicksight, sisense, spotfire,
streamlit, tableau, thoughtspot) and backends for omni, powerbi, quicksight, streamlit, tableau → **no test would be skipped
on this machine**.

### conftest.py fixtures (server/tests/conftest.py, 49 lines)
- `HEADERS = {"X-BIM-Client": "test"}` (conftest.py:14) — every TestClient sends it by default, satisfying the
  `bim.security.LocalOnly` middleware rule that non-GET `/api/*` requests carry `X-BIM-Client`.
- `make_config(tmp, seed=True) -> Config` (conftest.py:17) builds `bim.config.Config` **directly** (env vars such as
  `BIM_DATA_DIR`, `BIM_AGENT`, `BIM_SEED` are *not* read; `load_config()` is bypassed):
  `data_dir=tmp` (pytest `tmp_path` → DB `tmp/bi-migrator.db`, key `tmp/secret.key`, runs `tmp/runs/`),
  `web_dir=tmp/"no-web"` (nonexistent → SPA fallback page "backend is running"), `skills_dir=agents_dir()` (real BIM_Agents),
  `agent="dry-run"`, `claude_bin="claude"`, `dry_run_delay=0`, `max_parallel=2`, `seed=seed`. `stage_timeout` default 1800,
  `allowed_origins` default `("http://localhost:4200","http://127.0.0.1:4200")`.
- `make_client` fixture (conftest.py:24-40): factory `_make(seed=True, agent=None)` → `create_app(make_config(tmp_path, seed), agent or DryRunAgent(delay=0))`,
  `TestClient(app, base_url="http://localhost", headers=HEADERS)`, enters it, tracks it; teardown exits every opened client,
  swallowing `RuntimeError` (for clients a test already closed). **All clients from one test share the same `tmp_path`** →
  a second `make_client()` reopens the same SQLite DB (used to simulate an app restart).
- `client` fixture (conftest.py:43): `make_client()` with seeded samples and the default dry-run agent.
- `settle(c)` helper (conftest.py:48): `assert c.app.state.orchestrator.wait_idle(30)` — blocks until the orchestrator queue
  is empty and no worker busy (`Orchestrator.wait_idle`, orchestrator.py:240, "For tests"), 30 s timeout.
- No monkeypatches, no env vars set in conftest. Individual tests use `monkeypatch.setenv` for `BIM_COMPILE`,
  `BIM_AGENTS_DIR`, `BIM_INPUT_ROOT`, `BIM_WORK_ROOT`, `BIM_TARGET`, and `monkeypatch.setattr(vendor_checks, "_get", ...)`.

### Seeded sample data the tests rely on (`seed=True` → `bim.seed.seed_samples` from `bim/catalog/seed.json`)
- Projects: `PRJ-2026-0007` (6 Qlik→Power BI reports incl. `JOB-2026-0112-01` "Waiting for you" at "Semantic model gate",
  tests "3/6"; `JOB-2026-0113-01` "Migrating" at Pre-check), PRJ-2026-0006/0004/0003/0002.
- Connections: `c1` (ql, usedBy 9), c2…c10, `d1..d3` (databases). Library tests: 6. Extensions: 78 in catalog, 74 built-in,
  26 built-in skills; `sr0`=read-qlik skill, `mv1`=Power BI Modeling MCP, `mv3`=Tableau MCP.
- Seeded settings: `runMode: "Review each stage"`, all gates on (Settings model default is `"Automatic"`). **Jobs created without
  `runMode` therefore default to "Review each stage" in seeded tests.**
- HANDOVER.md says the *runtime workspace* was emptied on 2026-11-27, but `seed.json` still carries the samples, and the tests
  depend on them (`BIM_SEED` default is 0 in production; tests force `seed=True`).

---

## 2. Tree with line counts

```
server/tests/                                   5,308 lines total
├── conftest.py                                    49
├── test_api.py                                   188   17 tests
├── test_compiled.py                              151    6 tests (module skip w/o node+compile.mjs)
├── test_compiled_sources.py                       74   15 parametrized (module skip)
├── test_compiled_targets.py                       62    4 parametrized (module skip; per-target skip)
├── test_connections.py                           140    4 tests (3 need node)
├── test_datacheck.py                             183    6 tests (module skip w/o node)
├── test_pipeline.py                              151   11 tests
├── test_read.py                                  275   12 tests (module skip w/o node)
├── test_skills.py                                108    7 tests
├── test_vendor_checks.py                          63    4 tests
├── test_verify.py                                339   18 tests
├── verify_fixtures.py                            116   (helper module, no tests)
└── fixtures/qlik/
    ├── crosstab-files-unbuild/                        (identical copy of BIM_Agents/read/read-qlik/samples/crosstab-files-unbuild)
    │   ├── app-properties.json        1
    │   ├── connections.yml            4
    │   ├── corectl.yml                6
    │   ├── dimensions.json            1
    │   ├── measures.json              1
    │   ├── objects/sheet.json       175
    │   └── script.qvs                29   (CROSSTABLE load; "Clinic" data)
    ├── retail-orders/                                 ("discovery" format; sample copy minus converter-out.json, denorm.json)
    │   ├── app-meta.json             21
    │   ├── charts.json             1510
    │   ├── converter-input.json     299
    │   ├── dimensions.json           45
    │   ├── layout.json              366
    │   ├── measures.json             53
    │   ├── script.qvs                43
    │   └── snapshot.json             55
    └── sales-advanced-unbuild/                        (identical copy of the read-qlik sample; "unbuild" format)
        ├── app-properties.json        3
        ├── connections.yml            7
        ├── corectl.yml                6
        ├── dimensions.json           19
        ├── measures.json            183   (13 master measures incl. set analysis, Aggr)
        ├── objects/sheet-sales.json 536   (1 sheet "Sales Overview", 14 objects incl. a histogram "obj:hist")
        ├── script.qvs                40   (4 tables; LIB CONNECT + lib://Archive QVD)
        └── variables.json             6
```
Test count: 17+6+15+4+4+6+11+12+7+4+18 = **104** test items — matches HANDOVER.md "Backend: `python -m pytest` in `server/`: **104 passed**" (run 2026-12-09).

---

## 3. File-by-file

Importance scale: how much confidence the file gives about core product behaviour (100% = losing it would leave a
critical path untested).

### 3.1 `server/tests/conftest.py` — 49 lines — importance 100%
Purpose: shared app factory and the `settle()` helper (see §1). Every API/pipeline test depends on it.
- `HEADERS` (l.14), `make_config` (l.17), fixture `make_client` (l.24), fixture `client` (l.43), helper `settle` (l.48).
- Production covered: `bim.main.create_app` lifespan (`make_engine`, `sync_builtins`, `Orchestrator.start/recover`,
  `seed_samples`, `TestRunner`, `cleanup.start_schedule`, `LocalOnly` + CORS middleware, `mount_spa`),
  `Orchestrator.wait_idle`, `DryRunAgent`.
- No skips. No env vars. Note `settle()` asserts within 30 s; a slow Node compile can make it fail as "pipeline didn't settle".

### 3.2 `server/tests/test_api.py` — 188 lines — 17 tests — importance 85%
Purpose: REST API contract for platforms, request safety, connections, extensions (Customize), MCP config secrecy,
settings, projects, library tests, empty DB, DB upgrade, SPA fallback. All use the dry-run, seeded `client` unless noted.
Constant: `WEB_TOOLS = <project>/web/src/app/core/tools.ts` (l.12; exists on this machine).

| Test (line) | Setup | Asserts | Production |
|---|---|---|---|
| `test_platforms_match_capability_matrix` (18) | GET `/api/platforms` | 17 sources, 5 targets, 80 pairs; `ql→pb` maturity `live` with skill string `"read-qlik → bi-summarizer → write-powerbi"`; `tb→pb` live; `ql→om` `foundation`; `cg→pb` exists; no `pb→pb`; no Sigma (`sg`) anywhere | `api/system.py` `/platforms` → `platforms.catalog()`, `routes()`, `_maturity()` (weaker of reader `origin_maturity` and `WRITER_MATURITY`), `capability-matrix.json` in BIM_Agents |
| `test_web_app_pairs_agree_with_backend` (27) | regex `'(\w\w>\w\w)':\s*'(\w+)'` over tools.ts | front-end pair→maturity map == API's; **returns silently if tools.ts missing** | drift guard between `web/src/app/core/tools.ts` and `platforms.routes()` |
| `test_writes_need_client_header` (39) | POST `/api/projects` with `X-BIM-Client: ""` | 403 | `security.LocalOnly` (non-GET `/api/*` must carry header) |
| `test_foreign_host_and_origin_refused` (44) | Host `evil.example`; Origin `https://evil.example`; Origin `http://localhost:4200` | 403, 403, 201 | `LocalOnly`: hostname ∈ {localhost,127.0.0.1,::1}; Origin ∈ allowed_origins or same-origin |
| `test_unknown_fields_refused` (50) | project body with extra `owner` | 422 | `common.CamelModel` `extra="forbid"` |
| `test_connection_secret_is_write_only_and_encrypted` (57) | POST data-source bi/tb "Personal access token" secret `s3cret-value` | 201; `secretSet` true; `secret` key absent; plain secret not in response; DB `secret_enc` doesn't contain bytes; `app.state.secrets.open()` decrypts; PATCH without secret keeps it; PATCH `secret:""` clears; `/check` then `state=="fail"` (no secret → "Sign-in fail"; no network because secret cleared) | `api/data_sources.py` create/patch/check, `crypto.SecretBox`, `views.connection_dict` |
| `test_connection_validation_and_delete` (74) | bad tool `zz`; db type `MySQL` | 422, 422 (DB_TYPES = SQL Server, Snowflake, PostgreSQL, Oracle, Databricks); seeded `c1.usedBy == 9`; DELETE c1 → 204; GET → 404 | `ConnectionIn._kind_fields`, `views.connection_used_by` (+ `used_by_extra` from seed) |
| `test_builtins_can_be_switched_off_not_removed` (86) | built-in `mv1` | DELETE → 403; PUT → 403; PATCH enabled false → `enabled:false` | `api/extensions.py` delete/put/set_enabled |
| `test_mcp_secrets_return_names_only` (93) | POST mcp Remote URL with `secrets` lines | 201; `secrets == "Authorization, X_TEAM"`; value not echoed; `http://example.com` remote → 422 (`REMOTE_URL` needs https or localhost); DELETE own → 204 | `ExtensionIn._by_kind`, `_config` (`parse_env_lines` names only) |
| `test_mcp_config_keeps_secrets_out_of_the_file` (103) | no client; `build_mcp_config([...])` | secret values absent from config; remote → `headers.Authorization == "${BIM_SECRET_1}"`; local `"npx -y tableau-mcp"` → `{"command":"npx","args":["-y","tableau-mcp"],"env":{"PAT_VALUE":"${BIM_SECRET_2}"}}`; env map holds the values; keys slugified (`acme-catalog`) | `pipeline/agent.build_mcp_config` |
| `test_builtins_resync_keeps_users_choice` (115) | make_client, disable `mv3`, close, reopen same tmp | `mv3` still disabled; extension count unchanged (no duplicates) | `seed.sync_builtins` (keeps `enabled`) |
| `test_settings_validation_and_activity` (130) | GET settings, PUT variants | `lookAlike: 20` → 422 (ge=50); all gates false (seeded run mode Review each stage) → 422 "Pick at least one stage"; `maxTurns: 60` + `changed` → 200; newest activity `"changed settings"` by `{"kind":"person","name":"You"}` | `settings.Settings` validators, `api/system.py` PUT /settings, GET /activity?limit= |
| `test_projects_roll_up_reports` (141) | seeded PRJ-2026-0007 | report JOB-2026-0112-01 → `("Waiting for you","warn","Semantic model gate","3/6")`; POST project name `"  Q3 Finance  "` trimmed, `reports==[]`, id `PRJ-…`; PATCH description | `api/projects.py`, `views` (status label/tone/stage_label), `ids` |
| `test_library_tests` (151) | | 6 seeded library tests; `appliesTo:["JOB-NOPE"]` → 422; new test id starts `lt`, `last is None`; disable → `enabled:false`; POST run → 409 "Switch the test on first" | `api/tests.py` (`_check_jobs`, `run_test`) |
| `test_empty_database_without_samples` (162) | `make_client(seed=False)` | no projects/jobs; >70 extensions (74 built-ins); default settings `runMode == "Automatic"` | `seed.sync_builtins` always; `Settings()` defaults |
| `test_old_database_gets_new_columns` (169) | raw sqlite3 creates minimal `stage_runs` | after `make_engine`, columns include `reject_reason`, `feedback`, `summary` | `db._add_missing_columns` (light ALTER TABLE upgrade) |
| `test_spa_fallback_and_api_404` (186) | web_dir missing | `/projects/PRJ-2026-0007` → placeholder "BI Migrator backend is running"; `/api/nope` → 404 | `static.mount_spa` |

### 3.3 `server/tests/test_pipeline.py` — 151 lines — 11 tests — importance 95%
Purpose: orchestrator state machine end to end with the dry-run agent (no files written, verify gates skip).
Constants/helpers: `STAGES = ["Pre-check","Semantic model","Visuals and pages","Validation","Publish"]` (l.11; BI summary
excluded because it has no gate — `stages.NO_GATE`); `new_job(c, **kw)` (l.14) POSTs `{"name":"Sales Analysis v2","sourceTool":"ql","targetTool":"pb","publishTo":"fabric"}` and asserts 201;
`job(c, jid)` (l.21) GET detail.

| Test (line) | Asserts | Production |
|---|---|---|
| `test_blocked_route_is_refused` (25) | pb→pb 422 with “can’t be migrated” (curly apostrophe); `sg`→pb 422 (Sigma removed); cg→pb 201; ql→tb with publishTo fabric 422 | `api/jobs.JobIn._route` + `platforms.route` |
| `test_review_each_stage_walks_every_gate` (33) | start=True; `to=="fb"`, `runMode=="Review each stage"` (from seeded settings); for each gate stage: state `waiting`, currentStage = stage, `stage == "<stage> gate"`, last stage run `waiting`; approve 200. Final `published`/"Published", statuses `["passed"]+["approved"]*5`; agent message contains route string; agent message exactly `"Agent for this stage: bi-summarizer-agent."`; a gate message starts `"What this stage needs:"`; activity contains `"approved the Publish gate; published"` and `"stopped at the Pre-check gate for review"` | `Orchestrator._run_job`, `_needs`, `DryRunAgent.run`, `api/jobs.approve`, `views.job_dict` |
| `test_reject_then_rerun_with_feedback` (54) | approve Pre-check, approve Semantic model, reject Visuals ("Visuals overlap") → `rejected`/"Rejected"; approve → 409; POST message + rerun reason → new attempt 2 of "Visuals and pages" `waiting` with `feedback == "Visuals overlap\nKeep the KPI row on top\nFix the layout"`; previous run `rejectReason`; dry-run agent echoes the note (agent role); `?after=<last id>` returns `[]` | `api/jobs.reject/rerun/post_message`, GET messages `after`, `DryRunAgent` "Taking the reviewer’s note into account" |
| `test_automatic_runs_to_published` (78) | runMode Automatic → `published`, 6×`passed` | `_run_job` automatic path + Pre-check auto-approval (no-op w/o summary) |
| `test_only_chosen_gates_stop` (85) | `gates={s: s=="Validation"}` → waits at Validation, statuses `passed×4, waiting` | `_run_job` `review = run_mode == Review and gates[stage]` |
| `test_failure_and_rerun` (94) | `DryRunAgent(fail_stages={"Semantic model"})` Automatic → `failed`/"Semantic model"/"Failed", `error=="Simulated failure"`; clear, rerun `{}` → published | failure path, rerun from failed |
| `test_cannot_start_twice_or_rerun_while_running` (108) | new job `draft`; start 200; start again 409; after settle (waiting) cancel → 409 "isn’t running" | `api/jobs.start`, `cancel` |
| `test_seeded_waiting_job_can_be_approved` (117) | seeded JOB-2026-0112-01 at Semantic model gate; approve (allowed: orchestrator agent is dry-run → `one_pass`, no Desktop check) → waits at "Visuals and pages" | `approve` Power BI Desktop rule bypass |
| `test_restart_marks_running_stage_interrupted` (126) | seeded JOB-2026-0113-01 `running`; close & reopen → `failed`, error contains "closed", last run `interrupted` | `Orchestrator.recover` |
| `test_scope_and_changes` (136) | PUT scope `["sh4","bm2"]`, reasons → sorted `["bm2","sh4"]`, reasons kept; GET scope; GET changes `[]` | `put_scope`/`get_scope`, `/changes` |
| `test_user_utility_not_run_in_dry_run` (144) | user utility "Danger" Before Pre-check, blocking, command `definitely-not-a-real-command --x` → job still reaches `waiting`; message exactly `"Danger: Dry run: would run definitely-not-a-real-command --x"` | `Orchestrator._gates` dry-run branch (never executes user commands) |

### 3.4 `server/tests/test_compiled.py` — 151 lines — 6 tests — importance 90%
Purpose: the **compiled route** (`node BIM_Agents/compile/compile.mjs`) inside the real pipeline for Qlik→Power BI.
- `SAMPLE = agents_dir()/read/read-qlik/samples/sales-advanced-unbuild` (l.22) — note: uses the BIM_Agents sample, not `tests/fixtures`.
- `pytestmark = skipif(no node or no compile/compile.mjs, reason="needs Node.js and BIM_Agents/compile")` (l.23).
- `class RecordingAgent` (l.27): `name="recording"` (≠ "dry-run", so compiler, datacheck, sourcedata, verify gates all run for real);
  `run()` appends `ctx.stage` under a lock and returns `AgentResult(True, "<stage> done by the stand-in agent.", {"agent":"recording"})`; writes nothing. Re-used by test_compiled_sources/targets/connections.
- `_job_with_export(c, **kw)` (l.42): POST job "Sales Advanced" ql→pb fabric, copytree SAMPLE → `runs/<jid>/input/export`.
- `_messages(c, jid)` (l.50).

| Test (line) | Asserts | Production |
|---|---|---|
| `test_compiled_route_replaces_the_summary_and_build_agents` (54) | Automatic; **only** `["Validation"]` reached the agent; `published`; all stages `passed`; message `"Parity gate: [PASS] … skipped"` (default `parityNotRun: skip`); message `"Gaps reviewed gate: [FAIL] … not stopping the migration"` (default `gapsReview: list`); `compiled.built_by_compiler(work)`; `assert_summary/plan(powerbi)/report(powerbi)` ok; `summary_approved` (Automatic run-mode approval at Pre-check); build has exactly `Sales Advanced.pbip`; messages start "Compiling the BI summary", "Building the Power BI project", "Already built with the model by the compiler"; never "waiting for you to connect it in Power BI Desktop" | `Orchestrator._summary` → `compiled.summarize`; `precheck.run` (local Qlik extract, `connections.resolve`); `compiled.build` (Semantic model), `compiled.pages`; `_validation`; `_verify_gate` parity/gaps; `verify.record_approval` |
| `test_parity_sign_off_setting_holds_unchecked_numbers` (89) | settings `parityNotRun:"sign-off"` → `failed` at Validation; error contains "Parity gate" | `_verify_gate("parity")` `skip_not_run=False` |
| `test_gaps_decide_setting_holds_publish` (103) | `gapsReview:"decide"` → `failed` at Publish with "Gaps reviewed gate" | `_gates` blocking for ut8 when `gaps_review=="decide"` |
| `test_review_mode_stops_at_pre_check_and_build_waits_for_the_approval` (115) | no runMode → seeded "Review each stage": waits at Pre-check; summary not approved; no `03-write-powerbi/`; approve → waits at Semantic model; approved; `build/` exists; agent never called | `api/jobs.approve` records approval (`SUMMARY_STAGE="Pre-check"`), `compiled.build` refuses without approval |
| `test_switched_off_falls_back_to_the_agents` (135) | `monkeypatch.setenv("BIM_COMPILE","0")` → agent called for `["BI summary"]` only; not built by compiler; stuck at "BI summary" (verify Summary check fails since stand-in writes nothing) | `compiled.enabled()` |
| `test_an_agent_written_summary_keeps_the_agent_build` (148) | no node needed in logic (but module-skipped): summary without `generated_by.tool=="bim-compile"` → `built_by_compiler` False | `compiled.built_by_compiler` |

### 3.5 `server/tests/test_compiled_sources.py` — 74 lines — 15 parametrized tests — importance 80%
Purpose: every compiler frontend through the pipeline from an **upload** (no Read agent).
- `FIXTURES = agents_dir()/compile/tests/fixtures` (l.21); module skip if no node or FIXTURES (l.22).
- `UPLOADS` (l.25): `pb: powerbi/complex-pbip`, `tb: tableau/retail-joins.twb`, `lk: looker/complex-retail`, `ts: thoughtspot/complex-retail`,
  `om: omni/complex-retail`, `md: mode/e2e-sales`, `hx: hex/complex-retail`, `mb: metabase/e2e-sales`, `st: streamlit/complex-retail`,
  `do: domo/beast-mode-matrix`, `qs: quicksight/complex-retail`, `ss: sisense/complex-retail`, `gd: gooddata/complex-retail`,
  `ms: microstrategy/e2e-sales`, `sf: spotfire/complex-retail`. (Not covered: `ql` — done in test_compiled — and **`cg` Cognos**, which is in `FRONTEND_SOURCES` but has no fixture here.)
- `test_upload_runs_without_read_summary_or_build_agents[source]` (l.34-72): target = `tb` when source is `pb` else `pb` (+fabric).
  Copies fixture into `runs/<jid>/input/<name>`; Automatic; start; settle.
  - pb→tb branch: "BI summary" not in agent stages; built by compiler; `assert_extract` and `assert_summary` ok; "Compiling the BI summary" message; returns early (Pre-check may stop on build needs such as Node 22+ for Tableau — comment l.57).
  - →pb: agent stages `== ["Validation"]`; `published`; extract/summary/plan/report ok; a `.pbip` exists; "Compiling the BI summary"; never "Reading the source first".
- Covers `compiled.summarize` with `--write-extract`, `compiled.source_dir` (non-Qlik → input dir), `can_summarize`, `compiler_reads` branch of `_summary`.

### 3.6 `server/tests/test_compiled_targets.py` — 62 lines — 4 parametrized tests — importance 75%
- `TARGETS = {"tb":"tableau","qs":"quicksight","st":"streamlit","om":"omni"}`; `SOURCES = {tb:(lk, looker/complex-retail), qs:(lk, looker/complex-retail), st:(tb, tableau/retail-joins.twb), om:(tb, tableau/retail-joins.twb)}`.
- `test_compiler_builds_the_target[target]` (l.30): `pytest.skip` if `backends/<key>/build.mjs` missing. Asserts agent stages `["Validation"]`, `published`, built by compiler, `assert_plan/report(key)` ok, `compile-report.json` `write.target == key`, `03-write-<key>/build` non-empty, message "Building the <TARGET_LABELS[key]>".
- Covers `compiled.route/build/pages` for non-Power BI backends (`pages()` uses `report.write.entry`).

### 3.7 `server/tests/test_connections.py` — 140 lines — 4 tests — importance 75%
Purpose: warehouse connection resolution (`bim/pipeline/connections.py`) for compiler `--sources`, Pre-check `connections.json`, and the model's M.
Helpers: `_db(c, name, db_type, host)` (l.28) POSTs a `kind:"db"` connection with auth "Key pair"; `_looker_job(c)` (l.34) Looker→pb fabric Automatic with `looker/complex-retail`;
`_model_m(work)` (l.42) concatenates partition expressions of every `model.bim` in `03-write-powerbi/build`; `_summary(work, sources)` (l.109) and `_conn(i,name,db_type,host)` (l.114, `SimpleNamespace` with auth "SQL login").
`needs_node` marker (l.25) on the 3 pipeline tests.

| Test (line) | Asserts | Production |
|---|---|---|
| `test_the_only_database_connection_is_the_looker_warehouse` (53) `@needs_node`, seed=False | one Snowflake conn `"acme.eu-west-1 / SALES_DW"` → published; `compile-sources.json["*"] == {"class":"snowflake","server":"acme.eu-west-1","dbname":"SALES_DW"}`; every summary data source snowflake@host; some table has `physical.sql`; `connections.json` all complete with host; model M contains `Snowflake.Databases("acme.eu-west-1"` | `connections.sources_for_compiler(auto_default)` (only db connection → `*`), `compiled.summarize --sources`, `precheck.run` → `resolve`, `compiled.build --connections` |
| `test_without_a_warehouse_the_tables_say_so` (77) `@needs_node` | two SQL Server conns → no automatic default → no `compile-sources.json`; summary `data_sources == []` | `sources_for_compiler` with 2 connections |
| `test_a_pick_by_source_connection_name_reaches_the_next_summary` (90) `@needs_node` | PUT `/api/jobs/{jid}/connections/snowflake_demo {"connectionId": snow}` → 200 `appliesAt=="BI summary"` (not a summary ds id); `compile-sources.json == {"snowflake_demo": {...}}`; first data source host; GET `/connect` `resolved` all complete | `api/jobs.pick_connection`, `connections.pick`, GET `/{jid}/connect` |
| `test_resolve_order` (118) pure | ds-1 snowflake no host + database SALES_DW → matched by database to c1: exact dict `{type, host:"acme", database, schema:"PUBLIC", auth:"SQL login", connectionId:"c1", connectionName:"Snow", from:"your Snow connection", complete:True}`; ds-2 sqlserver two candidates → incomplete, candidates `["SQL A","SQL B"]`; ds-3 postgres with host → kept, `from=="summary"`; ds-4 oracle `"<server>"` placeholder → incomplete. Then picks ds-2→c4, ds-4 typed host/schema → `("sql-b","DW","your pick")`, `("ora.corp","SALES",True)`; `connections.json.picks.ds-2 == {"connectionId":"c4"}` | `connections.resolve`, `pick`, `split_host`, `_clean` PLACEHOLDER, `DB_TYPE_TO_KIND` |

### 3.8 `server/tests/test_datacheck.py` — 183 lines — 6 tests — importance 70%
Purpose: offline Validation (`bim/pipeline/datacheck.py` + `bim_mcp/verify/pbi/datacheck.mjs`, ATA's project check and number checks).
Module skip if no node (l.16). Constants: `CSV` (Region/Sales/Order Date, 4 rows, total Sales 350.5, one blank), `T="Orders"`.
Helpers: `model(data, sales_dax)` (l.22) builds a `model.bim` dict with M `Csv.Document(File.Contents("<data>/orders.csv"))`, typed columns,
calculated `Order Date` and `Order Date Year`, measures `Sum of Sales` (default `SUM('Orders'[Sales])`) and `Margin = DIVIDE(SUM(...),2)`;
`SUMMARY` (l.49) — textscan data source, table, calculated fields, metrics, 4 parity checks `pc-total`, `pc-region`, `pc-year`, `pc-margin`;
`setup(tmp, sales_dax)` (l.70) lays out `input/App/data/orders.csv`, `work/03-write-powerbi/build/App.SemanticModel/model.bim`,
`work/02-summary/bi-summary.json`, `5-validation-1/` run dir, returns a `SimpleNamespace` ctx (stage Validation, write_key powerbi, source ql, `Settings()`);
`offline(ctx)` (l.87) maps `parity/offline-check.json` checks by id.

| Test (line) | Asserts |
|---|---|
| `test_numbers_are_checked_against_the_qvf_data` (92) | `applies(ctx)`; `run` ok; pc-total pass 350.5==350.5; pc-region pass `{"groups":2,"total":350.5}`; pc-year pass 2 groups; pc-margin `not_run` with note containing "needs"; `project-check.json` ok, fail 0; event "Number checks from the .qvf data: 3 match, 0 differ, 1 need Power BI Desktop" |
| `test_a_wrong_translation_is_caught` (109) | DAX `COUNTA('Orders'[Region])` → still ok (only project-check failures stop), pc-total `fail` (350.5 vs 4), pc-region `diff.mismatches == 2` |
| `test_results_go_into_the_write_report_and_the_gate` (117) | simulated agent write-report (pc-total not_run with target_query) + stage-result; `merge` → `{"pass":3,"fail":0,"not_run":1}`; agent's `target_query` kept; next_steps kept (one not_run left); md gains "## Number checks from the .qvf data"; `update_stage_result` line prefix; stats "Parity passed"=3; issues `["pc-margin"]` (parity issue removed); `assert_parity(skip_not_run=True).ok` and default not ok |
| `test_tolerance_setting` (145) | `tolerance("± 0.5%")==0.005`, `"exact"`→0, `"1 %"`→0.01 |
| `test_no_source_data_project_check_only` (149) | remove data → still applies; run ok; project fail ≥1 (model file path not on this computer); no offline-check file; `merge` None; event "not stopping the migration" |
| `test_tableau_packaged_data` (163) | data moved to `input/Sales/packaged-data`, `export_dir=None`, source `tb` → pc-total pass with note "the .twbx data: the Tableau formula"; event "Number checks from the .twbx data: 3 match"; merged md header `| Tableau formula |` |

Production: `datacheck.applies/run/merge/update_stage_result/tolerance`, `sourcedata.find` (`compiled.qvf_data`, `uploads.packaged_data`), `verify.assert_parity`.

### 3.9 `server/tests/test_read.py` — 275 lines — 12 tests — importance 85%
Purpose: bim-read (Qlik reader, upload unpacking, upload API for all sources, MCP read server). Module skip if no node (l.19).
`FIX = tests/fixtures/qlik` (l.18). Helpers: `zip_folder(folder, prefix="")` (l.22) zips a folder in memory; `fake_qvf(title)` (l.75)
builds a fake .qvf = `b"QVF\x00"` + zlib-compressed JSON blocks (`qScript` load script, `qTitle`, sheet with a barchart) joined by `b"\x00\x11"`;
`_job(c, **kw)` (l.172) ql→pb job; `_upload(c, jid, data, ctype)` (l.178) PUT `/source` with `X-Filename: sales.zip`; `_zip(files)` (l.203);
`TWB` (l.211) minimal workbook XML; `fake_twbx()` (l.214) `.twb` + `Data/Sales/orders.csv` + `Data/Extracts/sales.hyper`; `_put(c,jid,data,name)` (l.219) octet-stream upload.

| Test (line) | Asserts | Production |
|---|---|---|
| `test_unbuild_export_is_read_and_scored` (34) | sales-advanced-unbuild: app "Sales Advanced", format `unbuild`; inventory Sheets 1, Objects 14, Master measures 13, Tables 4; driver "Set analysis" n=6 pts=18, "Aggr" tier `unhandled`; `cost == 10*unhandled + 3*manual`; tag `needs-gap-scout`, level Medium; noEquivalent kinds `["Histogram"]`; Orders source `"SQL · Warehouse · SALES.PUBLIC.ORDERS"` 9 fields; "Avg Customer Sales" flags `["AGGR"]` with manual text "no direct Power BI equivalent"; scope categories {Tables, Master measures, Sheets, Visuals}; `obj:hist` on sheet "Sales Overview"; unique scope ids; pre-check "Data connections" detail starts "2 used by the script" (lib://Archive QVD counts) | `qlik.extract` (node `read_qlik.mjs` + read-qlik `qdisc.mjs`/`qvs.mjs`), `qlik.analyse` (EXPR_RULES rubric) |
| `test_discovery_export_and_target_name` (58) | retail-orders, target `tb`: format `discovery`, tag `easy-win`, Low; Data connections `warn`; no `singlepublic` in scope items (SKIP_VIZ); Expressions pre-check mentions "Tableau" | `qlik.analyse(target=)`, `TARGET_NAMES` |
| `test_not_an_export` (66) | `find_export` None; `analyse_input("ql")` raises "No Qlik app found"; `analyse_input("tb")` raises “can’t read” | `qlik.find_export`, `core.analyse_input` |
| `test_qvf_upload_is_read` (87) | bare .qvf → 1 file kept; analysed app "Order Summary"; unbuild folder `Order Summary (1)/corectl.yml` written; .qvf inside .zip works; junk .qvf → `ReadError` "empty.qvf: This .qvf has no load script" | `core.unpack_upload` (ql: only zip unzipped), `qlik.find_qvfs`, `qlik.unbuild_qvf` (node `qvf_unbuild.mjs`) |
| `test_zip_safety` (106) | `../evil.txt`, `/abs.txt`, `C:/win.txt`, `a/../../b.txt` → "unsafe path"; non-zip → “isn’t a .zip”; prefixed zip unpacks >5 files and `find_export` finds `in/My App`; nothing escapes | `core.unpack_zip` (zip-slip, symlink, size/count limits) |
| `test_mcp_read_tools` (126) | env `BIM_INPUT_ROOT`, `BIM_WORK_ROOT`; in-process: tool names == {list_readers, qlik_assess, qlik_inventory, qlik_load_script, qlik_extract}; qlik_inventory with folder outside root → `ToolError` "must be inside"; assess text has `needs-gap-scout`; `01-read/native/qlik-ir.json` saved with `ir.appName` | `bim_mcp/read/server.py` (`_folder` uses `core.check_inside`), `MCPServer.list_tools/call_tool` |
| `test_mcp_read_over_stdio` (152) | spawns `sys.executable -m bim_mcp read` with `BIM_INPUT_ROOT`, calls `qlik_load_script`, 60 s timeout; text has "CROSSTABLE" or "Clinic" (see §7 precedence bug) | `bim_mcp/__main__.py`, read server stdio |
| `test_upload_and_analysis` (182) | before upload: analysis `{"available":False,"reason":"no-input","source":"Qlik Sense","input":READERS["ql"]["input"],"accept":".qvf,.zip"}`; text/plain → 415; junk zip → 422; good zip → 200 app; analysis available, facts[0] `"Uploaded export · sales.zip"`, 32 scope items, job `todo == 32`; activity “added the Qlik Sense export “Sales Advanced””; **upload auto-queues the BI summary** (settle needed before scope edit); PUT scope `obj:hist`; DELETE source 204 → no-input | `api/jobs.upload_source/analysis/remove_source/put_scope`, `_summary_after_read` (summary-only marker) |
| `test_other_sources_take_their_own_files` (223) | tb job: no-input with accept `.twb,.twbx,.tds,.tdsx,.zip`; `notes.txt` → 422; a Qlik zip → detail "Upload a .twb or .twbx"; `.twbx` → 200 `reason:"uploaded"`, files include `Sales.twbx`, `Sales/Sales.twb`, `Sales/packaged-data/orders.csv`, `packagedData` set, note "1 packaged data file(s)" mentioning `sales.hyper`; analysis `uploaded`; delete → no-input | `uploads.describe/check/prepare/packaged_data/forget`, `core.unpack_upload(tool=)` |
| `test_power_bi_template_and_pbix` (241) | pb→tb: zip holding `Sales.pbix` → detail "its model is binary"; `.pbit` (UTF-16 `DataModelSchema`, `Report/Layout`) → `Sales/model.bim` tables[0] Orders, `report-layout.json`, note mentions model.bim | `uploads.check` (pbix refusal), `prepare` (`_utf16_json`) |
| `test_every_source_with_a_reader_takes_uploads` (253) | every source with any route has an `uploads.UPLOADS` entry | `platforms.route`, `uploads.known` |
| `test_bim_read_offered_with_the_input` (261) | after upload, `orch._context(..., "BI summary", role="read")` offers MCP `bim-read` with argv ending `read` and `BIM_INPUT_ROOT == ctx.input_dir`; `build_prompt` contains `"(original, read-only: <export>). Don't copy it again"`; start → `waiting` | `Orchestrator._context` (built-in `bim-mcp read` only for read role), `agent.build_prompt` |

### 3.10 `server/tests/test_skills.py` — 108 lines — 7 tests — importance 75%
Purpose: which skills/agent definition each stage gets, the per-run skills plugin, prompt and Claude CLI command line.
Helpers: `_ctx(c, src="ql", tgt="pb", stage="Semantic model", role=None)` (l.16) creates a job and returns `orchestrator._context(...)` (private API);
`_read(c, src, tgt)` (l.22) = BI summary with `role="read"`.

| Test (line) | Asserts | Production |
|---|---|---|
| `test_route_scopes` (27) | `route_applies` for "All routes", "Qlik Sense → any target", "Any source → Power BI", exact pair, negatives; `skill_role` of `read/read-qlik`→read, `bi-summarizer`→summarize, `write/write-tableau`→write, `x`→None | `orchestrator.route_applies`, `skill_role` |
| `test_each_stage_gets_its_agent_and_skills` (38) | read pass: role read, agent file `bi-read-handoff.md`, skill folders `[read_skill("qlik")]`; BI summary: `bi-summarizer-agent.md`, `[summarizer()]`; Pre-check & Publish role None; Visuals: `bi-write-handoff.md`, `[write_skill("powerbi")]`, keys `("qlik","powerbi")`, route string; tb→qs visuals has write-quicksight not write-powerbi; tb read has `read-tableau` and `tableau-vds-to-cdw`; all folders under `agents_dir()` | `route_skills`, `_context`, `paths.agent_file/read_skill/write_skill/summarizer`, `stages.STAGE_SPECS` |
| `test_switching_a_skill_off_and_adding_your_own` (56) | disable `sr0` (read-qlik) → absent; own skill "Acme naming" for "Any source → Power BI" → present with instructions in read and SM stage; absent on tb→qs | `route_skills` (user skills apply to every role) |
| `test_plugin_links_built_ins_and_writes_your_own` (68) | `build_skills_plugin` → names `["bi-summarizer","acme-naming"]`; `.claude-plugin/plugin.json` name `bim-skills`; built-in is a **link** (`resolve()` equals hub; Windows junction via `_winapi.CreateJunction`, else symlink; copy fallback on OSError would break this assertion); own SKILL.md frontmatter `name: acme-naming / description: House style` | `agent.build_skills_plugin`, `_link`, `SkillRef.slug` |
| `test_prompt_carries_the_agent_definition` (82) | prompt has "you are the `bi-write-handoff` agent", the agent file body after frontmatter, `SKILLS_HOME (BIM_Agents, read-only): <dir>`, work dir, "Never record an approval in 02-summary/review.md" | `agent.build_prompt`, `agent_brief` |
| `test_shell_runs_interpreters_only` (91) | `ClaudeCodeAgent().command(...)`: `--plugin-dir …bim-skills`; allowed includes `mcp__bim-read`, `Skill`, `Bash(node:*)`, `Bash(python:*)`; no bare `Bash`/`Bash(*)`/PowerShell/rm in allowed; denied ⊇ {PowerShell, Bash(rm:*), Bash(curl:*), WebFetch}; work dir and agents dir on cmd (`--add-dir`); `--strict-mcp-config` | `ClaudeCodeAgent.command`, `SHELL_ALLOWED`, `DENIED` (does **not** run claude) |
| `test_built_in_skills_all_resolve` (103) | exactly 26 built-in skill extensions, each `agents_dir()/<config.source>/SKILL.md` exists, each has a role | `seed.json` ↔ BIM_Agents consistency |

### 3.11 `server/tests/test_vendor_checks.py` — 63 lines — 4 tests — importance 50%
Purpose: Qlik Cloud connection check with the HTTP layer stubbed. Helper `_tenant(monkeypatch, answers, seen)` (l.13) replaces
`vendor_checks._get(url,key)` with a prefix-matching fake (default `(404, None)`) recording `(url,key)`.

| Test (line) | Asserts |
|---|---|
| `test_tenant_base` (23) | bare host and `https://…/hub/` → `https://acme.eu.qlikcloud.com`; `http://` → ValueError |
| `test_qlik_cloud_signs_in_and_counts_apps` (30) | users/me 200 "Dana"; items paginated 100 + 3 via `links.next.href` → `found == "103 apps"`; checks `["Tenant reachable","Qlik Cloud sign-in","Apps readable"]`; "Signed in as Dana"; every request to tenant base with key `k3y`; key never in details |
| `test_qlik_cloud_bad_key` (46) | users/me 401 → failed, last detail mentions 401, found None |
| `test_check_endpoint_uses_the_stored_key` (52) | API: create ql "API key" connection with secret `s3cret`; POST `/check` → `("ok","Validated","2 apps")`, `checkedAt`; stub saw the decrypted secret; secret not in response; with 401 → `("fail","Will not sign in")` |

Production: `vendor_checks.tenant_base`, `check_qlik_cloud`, `_reason`, `checker`/`CHECKERS`; `api/data_sources.check_connection`.
Not covered: `_http_checker` for Tableau/Looker/Metabase/Domo/GoodData/Sisense, `list_items`/`LISTERS` (GET `/data-sources/{id}/items`).

### 3.12 `server/tests/test_verify.py` — 339 lines — 18 tests — importance 95%
Purpose: bim-verify (`bim_mcp/verify/core.py`) as library, MCP server and pipeline gates; sign-off/review/output API.
Imports fixtures from `verify_fixtures`. `HubAgent(DryRunAgent)` (l.221) — name stays "dry-run" but writes hub files per role/stage:
read→`write_read`, summarize→`write_summary`, Semantic model→`write_build(work, write_key)`, Visuals→nothing, Validation→`write_report(all_pass)`.
Because files exist, `_verify_gate` runs the real checks even in dry mode. `_job(c, **kw)` (l.237) ql→pb Automatic start=True.

Library tests:
| Test (line) | Asserts |
|---|---|
| `test_extract_check` (24) | missing → not ok; fixture → ok, summary "1 tables, 2 calculations, 1 pages, 3 visuals, 1 not extracted"; removing `calculations[0].language` → schema error naming "language" |
| `test_summary_check_catches_silent_loss` (36) | ok with data metrics 2, exact 1, interpreted 1, gaps 2; dropping the bar visual + its parity check → `lost == ["bar-region"]`; unresolved metric w/o gap → "unresolved item(s) without a gap: sales_ytd" |
| `test_approval_is_recorded_in_review_md` (57) | `record_approval` None without summary; feedback doesn't approve; approval → `summary_approved`, review.md has feedback text and "**By:** dana" |
| `test_plan_and_report_checks` (68) | plan missing → fail; after `write_build` → "5 of 5 summary items planned"; report missing → fail; after `write_report` ok |
| `test_gaps_need_a_person` (80) | `list_gaps` fields `["waterfall-1","section-access"]`, second `security` True; gate fails; `sign_off` decision "ignored" → ValueError; blank reason → ValueError; unknown id → KeyError; one accepted → `{"total":2,"open":1}`; second "recreated" → ok; signoff.json `by == "dana"` |
| `test_parity_gate` (100) | no report → fail; pc_region fail → `(2,1,1)`; `list_parity[1].title == "Total sales by region."`; signing a passing check → KeyError; accept the fail → ok; not_run → fail with `notRun` and "NOT RUN" line |
| `test_parity_gate_can_skip_checks_that_didnt_run` (119) | default not ok; `skip_not_run=True` ok, skipped 1, "1 couldn’t run and were skipped", "SKIPPED"; a fail is never skipped |
| `test_output_files_and_reports` (132) | includes `03-write-powerbi/build/Sales.pbip` and `02-summary/bi-summary.json`, nothing from 01-read; `read_report("summary")` starts "# Sales Analysis"; `"../secrets.txt"` → "" |
| `test_work_must_stay_inside_root` (141) | `check_work` accepts subfolder; parent and `../..` escape → ValueError |
| `test_schemas_come_from_bim_agents` (151) | copy contracts + matrix to tmp, add `"theme"` to source-extract schema `required`, `BIM_AGENTS_DIR` → extract check fails naming theme (schemas are read live, not vendored) |

MCP tests:
| `test_mcp_tools_have_no_signoff_and_respect_the_root` (173) | env BIM_WORK_ROOT/BIM_TARGET; tools == {check_extract, check_summary, summary_approved, check_plan, check_report, check_parity, list_gaps, list_parity_results, read_report}; none sign/approve; `list_gaps` outside root → ToolError "must be inside"; check_summary `"ok": true` |
| `test_mcp_server_over_stdio` (196) | `python -m bim_mcp verify` subprocess; `check_parity` listed; `list_gaps` text contains "section access"; 60 s |

Pipeline tests:
| Test (line) | Asserts |
|---|---|
| `test_gaps_gate_holds_publish_until_signed_off` (243) | `gapsReview:"decide"`; fails at Publish with error prefix "Gaps reviewed gate failed: [FAIL] gaps reviewed — 2 of 2 gap(s)"; messages for "Source extract check", "Summary check", "Build plan check", "Parity gate" all `[PASS]` with `data.ok`; GET `/review` supported, hasOutputs, target powerbi, 2 gaps, pair string, `summaryApproved` (Automatic); PUT `/signoff` decision "ignored" → 422, unknown id → 404; accept both → 200 with `signoff.by`; activity "signed off a gap as accepted"; rerun → published, "ready to download" message; GET `/output` 200 with "Power BI build.zip" in Content-Disposition |
| `test_parity_gate_blocks_validation` (277) | all_pass False → failed at Validation "Parity gate failed"; sign off the FAIL as deferred; rerun → currentStage Publish (sign-off keyed by check id survives rewritten report) |
| `test_approving_the_precheck_gate_approves_the_summary` (291) | Review mode waits at Pre-check; reject "Call it Net Sales" → appended to review.md (`record_feedback`); rerun → not approved; approve → `summaryApproved` |
| `test_dry_run_without_output_skips_verify_gates` (307) | plain dry-run → published; message exactly "Summary check: Skipped: 02-summary/bi-summary.json isn’t there (a dry run writes nothing)."; `/output` 404 |
| `test_other_target_uses_the_same_checks` (316) | HubAgent tb→qs (Automatic) → `currentStage == "Publish"` (gaps only listed under default `gapsReview: list`, so it runs through to the files-only Publish stage); review target `quicksight`; `03-write-quicksight/build-plan.md` exists |
| `test_bim_verify_offered_to_the_agent` (325) | Validation context offers `bim-verify` with argv `[sys.executable,"-m","bim_mcp","verify"]`, env `BIM_WORK_ROOT`, `BIM_TARGET=powerbi`; no `bim-write`/`bim-convert`; `build_mcp_config` carries `BIM_TARGET` |

Production: `verify.core` (all gates, sign_off, list_gaps/parity, record_approval/feedback, output_files, read_report, check_work, schema_errors),
`verify.server`, `Orchestrator._verify_gate/_gates` (`VERIFY_GATES` ut12/ut3/ut13/ut7/ut8), `api/jobs.review/signoff/output/reject/approve`.

### 3.13 `server/tests/verify_fixtures.py` — 116 lines — helper module — importance 90% (backs 18 tests)
Purpose: a contract-shaped run folder "Read → BI Summary → Write (Power BI)" for app "Sales Analysis".
- `TARGET = "powerbi"`.
- `EXTRACT` (l.10): extract_version 1.0, source qlik app `sales`, connection `dw` (sqlserver SalesDW/dbo), table Sales (FactSales; Amount/Region/OrderDate),
  calculations `m-total` `Sum(Amount)` and `m-ytd` set-analysis (language `qlik-expr`), page `sheet-overview` with visuals `kpi-total`, `bar-region`, `waterfall-1`,
  security Section Access, unsupported `section-access`.
- `GAPS` (l.33): `waterfall-1` (degraded) and `section-access` (degraded, row-level security).
- `SUMMARY` (l.40): summary_version 1.0, purpose, data source, table with roles, metrics `total_sales` (exact) and `sales_ytd` (interpreted, ytd time intelligence),
  page `overview` with visuals `kpi_total` and `bar_region` (positions), parity checks `pc_total` and `pc_region` (by Sales.Region), gaps, no open questions.
- `write_read(work, extract=None)` → `01-read/native/`, `source-extract.json`, `read-notes.md`.
- `write_summary(work, summary=None)` → `02-summary/bi-summary.json`, `bi-summary.md` ("# Sales Analysis"), `review.md` ("Status: waiting for review").
- `write_build(work, target)` → `03-write-<t>/build/Sales.SemanticModel/`, `build/Sales.pbip`, `build-plan.md` table listing the 5 ids.
- `write_report(work, all_pass=True, target, parity=None)` → `write-report.json` (5 items built; parity pc_total pass, pc_region pass/fail with diff `{"West":[81092.77,76410.25]}`; next_steps) + `write-report.md`.
- `write_all(work, all_pass)` → all four.

### 3.14 Fixture data (`server/tests/fixtures/qlik/**`) — 23 files — importance 60%
- `sales-advanced-unbuild/` — `qlik app unbuild` layout (corectl.yml, objects/, script.qvs, measures/dimensions/variables JSON). Used by test_read
  (analysis, zip safety, MCP tools, uploads, bim-read offer, other-source refusal). Byte-identical to `BIM_Agents/read/read-qlik/samples/sales-advanced-unbuild`
  (test_compiled uses the BIM_Agents copy instead).
- `crosstab-files-unbuild/` — CROSSTABLE load script; used only by `test_mcp_read_over_stdio`. Identical to the sample.
- `retail-orders/` — ATA "discovery" format (charts.json, layout.json, app-meta.json, converter-input.json, snapshot.json…); used by
  `test_discovery_export_and_target_name`. Sample also has `converter-out.json` and `denorm.json`, absent here.
- External fixtures used: `BIM_Agents/compile/tests/fixtures/<tool>/…` (compiled tests, connections), `BIM_Agents/contracts/*.schema.json`,
  `BIM_Agents/capability-matrix.json`, `BIM_Agents/agents/*.md`, `bim/catalog/seed.json`.

---

## 4. Coverage map

### 4.1 Production module → tests
| Production module | Covered by | Depth |
|---|---|---|
| `bim/main.py` (`create_app`, lifespan) | every client test | indirect, full |
| `bim/config.py` (`Config`) | conftest (direct construction) | `load_config()` env parsing **untested** |
| `bim/security.py` (`LocalOnly`) | test_api `test_writes_need_client_header`, `test_foreign_host_and_origin_refused` | good |
| `bim/common.py` (`CamelModel`, `log`) | test_api unknown fields; activity assertions everywhere | indirect |
| `bim/db.py` (`make_engine`, `_add_missing_columns`) | test_api `test_old_database_gets_new_columns`; restart tests | good |
| `bim/crypto.py` (`SecretBox`, `parse_env_lines`) | test_api secret tests, test_vendor_checks endpoint | indirect |
| `bim/seed.py` (`sync_builtins`, `seed_samples`) | test_api resync/empty DB/projects; test_pipeline seeded jobs; test_skills 26 skills | good |
| `bim/platforms.py` | test_api platforms; test_pipeline blocked routes; test_read every-source | good |
| `bim/settings.py` | test_api settings; test_compiled/test_verify settings toggles (`parityNotRun`, `gapsReview`); test_datacheck `Settings()` | good |
| `bim/views.py` | indirect (job/project/connection dicts) | indirect |
| `bim/static.py` | test_api SPA fallback (placeholder branch only) | partial |
| `bim/vendor_checks.py` | test_vendor_checks (Qlik Cloud only) | partial |
| `bim/api/data_sources.py` | test_api, test_vendor_checks, test_connections (`_db`) | create/patch/delete/check; `/items` untested |
| `bim/api/extensions.py` | test_api, test_pipeline (utility), test_skills (skill) | `/eula`, `/{xid}/check` untested |
| `bim/api/projects.py` | test_api | GET one / DELETE untested |
| `bim/api/tests.py` | test_api `test_library_tests` | PUT/DELETE/runs and a real run untested |
| `bim/api/system.py` | platforms, settings, activity | `/system/health`, `/system/doctor`, `/system/cleanup`, POST `/activity` untested |
| `bim/api/jobs.py` | test_pipeline, test_read, test_verify, test_compiled*, test_connections | create/start/approve/reject/rerun/cancel/messages/scope/changes GET/source PUT+DELETE/analysis/review/signoff/output/connections PUT/connect GET covered; **untested**: `/source/fetch`, `/source/read`, PATCH `/connections`, DELETE job, `/restart`, `/rerun-from`, `/ask`, `/stages`, PATCH `/changes/{cid}`, `/checks`, `/questions*`, `/desktop*`, `/results`, `/report` |
| `bim/pipeline/orchestrator.py` | test_pipeline, test_verify, test_compiled*, test_skills (`_context`, `route_applies`, `skill_role`), test_read (`_context`) | core loop well covered; `_open_desktop`, `wait_for_desktop`, `install_model_export`, `no_signin`, Desktop part-2 flow, `_run_command` (real subprocess), `_doctor_gate`, cancel-while-running, `read-error.txt` path, claude quick summary (`summarize.run`) untested |
| `bim/pipeline/agent.py` | test_api (`build_mcp_config`), test_skills (`build_skills_plugin`, `build_prompt`, `ClaudeCodeAgent.command`), DryRunAgent everywhere | `ClaudeCodeAgent.run` (stream-json parsing), `why_stopped`, `_tool_line`, `connection_rules` untested |
| `bim/pipeline/stages.py` | test_pipeline/test_skills indirect | good |
| `bim/pipeline/compiled.py` | test_compiled, _sources, _targets, test_connections | good (Node) ; `publish_qvf_data` (.qvf data) and `--llm claude` lane untested |
| `bim/pipeline/connections.py` | test_connections | good; `describe` indirect via precheck |
| `bim/pipeline/datacheck.py` | test_datacheck; test_compiled (Validation) | good; `prompt_lines` untested |
| `bim/pipeline/sourcedata.py` | test_datacheck (`find`) | `publish`, `before_stage`, `prompt_lines` untested directly |
| `bim/pipeline/precheck.py` | test_compiled/test_connections (real), test_pipeline (dry branch) | `summary_checks` warn branches partly |
| `bim/pipeline/needs.py` | indirect via `_needs` (dry-run turns fails into warns) | shallow |
| `bim_mcp/paths.py` | everywhere; `BIM_AGENTS_DIR` override in test_schemas_come_from_bim_agents | good |
| `bim_mcp/read/core.py` | test_read | good |
| `bim_mcp/read/qlik.py` | test_read | good (unbuild, discovery, .qvf) |
| `bim_mcp/read/uploads.py` | test_read (tb .twbx, pb .pbit/.pbix, `known`) | other tools' `check` rules untested |
| `bim_mcp/read/server.py` | test_read MCP tests | good |
| `bim_mcp/read/qlik_extract.py` | indirect only (precheck.build_extract in compiled tests) | indirect |
| `bim_mcp/verify/core.py` | test_verify, test_compiled, test_datacheck | very good |
| `bim_mcp/verify/server.py` | test_verify MCP tests | good |
| `bim_mcp/verify/pbi/datacheck.mjs` | test_datacheck | good; `pbipcheck.mjs` indirectly |
| `bim_mcp/__main__.py` | stdio tests (read, verify) | `app` and `write` branches untested |

### 4.2 Production modules/features with NO tests
- `bim/assistant.py` (489 l.) and `bim/api/assistant.py` — the Assistant chat, approvals.
- `bim/pipeline/chatbot.py`, `bim/pipeline/test_agent.py` (`TestRunner`; only the 409 "switch on" path is hit), `bim/results.py`, `bim/questions.py` (only indirectly via precheck), `bim/summarize.py` (775 l., Claude "quick summary" — only runs with agent "claude").
- `bim/pipeline/doctor.py` (`run_doctor`), `bim/mcp_check.py`, `bim/eula.py` (only `server_env` indirectly), `bim/signin_env.py`, `bim/cleanup.py` (scheduler started but never asserted), `bim/ids.py` (indirect).
- `bim_mcp/app/server.py` (the `app` MCP server), `bim_mcp/read/qlik_cloud.py` (`fetch_app` — Qlik Cloud fetch), `ClaudeCodeAgent.run`.
- Power BI Desktop part 2 (Modeling MCP in Desktop, `desktop-connected.json`, `install_model_export`), auto-open Desktop (`os.startfile`).
- Cognos (`cg`) compiled frontend (no fixture in UPLOADS), Qlik `.qvf` data → `--data-folder` path in the compiled route.
- Non-Qlik vendor sign-in checkers and report listing.
- Web front end (Angular) — only the tools.ts pair-map drift check.

---

## 5. Flows revealed by the tests

### 5.1 Job lifecycle (dry run, test_pipeline)
```
POST /api/jobs {start:true}            -> status queued, stage "BI summary"
worker: BI summary  (no gate, NO_GATE)
   [no extract, not a Qlik export] -> read pass (role read, bi-read-handoff) -> summarizer (bi-summarizer-agent)
   -> run "passed" -> stage Pre-check queued
worker: Pre-check (no agent: precheck.run; dry -> "Dry run: no source extract to check")
   Review each stage & gate on -> run "waiting", job "waiting"  ("stopped at the Pre-check gate for review")
POST /approve  -> run "approved" (+ record_approval in review.md if a summary exists) -> next stage queued
   ... Semantic model -> Visuals and pages -> Validation -> Publish (files only)
POST /approve on Publish -> job "published" ("approved the Publish gate; published")
Automatic: every run "passed", Pre-check records "Approved automatically" in review.md, ends "published"
```
Rejection / rerun:
```
waiting --POST /reject {reason}--> rejected (Pre-check: reason appended to review.md "Changes requested")
rejected/failed/waiting/cancelled --POST /rerun {reason}--> queued, new attempt N+1,
   feedback = reject_reason + user chat messages since + rerun reason (joined by \n)
running --app closes--> on next start Orchestrator.recover(): run "interrupted", job "failed" ("Stopped when BI Migrator closed…")
```
Per stage inside the worker: `_needs` (gate "What this stage needs") → `_gates("Before")` (user utilities; dry run only prints
"Dry run: would run …") → stage body → `_gates("After")` (bim-verify built-ins: ut12 extract, ut3 summary, ut13 plan, ut7 parity, ut8 gaps).

### 5.2 Compiled route (test_compiled*, test_connections)
```
upload/export in runs/<jid>/input
BI summary : Qlik -> precheck.build_extract (01-read)            other sources -> compiler reads input (--write-extract)
             connections.sources_for_compiler -> compile-sources.json (--sources)   [picks by source connection name, or the only db conn as "*"; not auto for Qlik]
             node compile.mjs --stage summary  -> 02-summary (generated_by.tool = "bim-compile"), compile-report.json
             assert_summary must pass, else fall back to the agent
Pre-check  : rebuild extract (Qlik), connections.resolve -> connections.json, summary_checks + build needs (Node, compiler)
             gate (Review) / auto-approval (Automatic) -> review.md "Status: approved"
Semantic model : compiled.build (refuses w/o approval) node --stage write [--connections connections.json] -> 03-write-<t>/build + build-plan.md + write-report.json
Visuals and pages : compiled.pages (checks the entry exists; no work)
Validation : datacheck (Power BI model.bim + node) then the agent (RecordingAgent) -> datacheck.merge
             Parity gate: not_run skipped (parityNotRun=skip) or held (sign-off)
Publish    : files only; Gaps gate listed (gapsReview=list) or held (decide)
BIM_COMPILE=0 -> agent does BI summary (and fails the Summary check when it writes nothing)
```

### 5.3 Gates and sign-off (test_verify)
```
gaps  : list_gaps ids "S-<item>" (summary) / "W-<item>" (write report); security flag from text
        PUT /api/jobs/{id}/signoff {kind:"gaps", id, decision ∈ accepted|fixed-by-hand|deferred|recreated, reason}
        -> signoff.json[gaps][id] {what, decision, reason, by=getpass.getuser(), at}; 422 bad decision, 404 unknown id
parity: list_parity verdict PASS|FAIL|NOT RUN; only non-PASS can be signed; sign-off keyed by check id survives re-runs
summary approval: approve Pre-check gate -> verify.record_approval (review.md); reject -> record_feedback
agent side: MCP bim-verify has no sign/approve tool; work folder confined to BIM_WORK_ROOT
```

### 5.4 Connection resolution order (test_resolve_order)
```
for each summary data source:
  1. pick for this id (or "*" pick when the source names no host) -> "your pick"
  2. else same-type db connections: database match, or the only one -> "your <name> connection" (source db/schema win)
     several and no host -> candidates[], incomplete
  3. else the summary's own host/path -> "summary"
  complete = host or path; placeholders ("<server>", "unknown", …) count as missing
```

### 5.5 Upload / read (test_read)
```
PUT /api/jobs/{id}/source (zip|octet-stream, X-Filename)
  Qlik: unpack_upload (.qvf kept, zip unzipped safely) -> analyse_input (find_export or unbuild .qvf via node) -> analysis.json
        -> job draft: summary-only marker, BI summary queued at once (Start later continues from Pre-check)
  others: unpack_upload(tool) -> uploads.describe (check, prepare: .twbx -> packaged-data/, .pbit -> model.bim, .pbix refused) -> upload.json
GET /analysis: no-input | reading | read-failed | uploaded | available
DELETE /source -> back to no-input
```

### 5.6 Datacheck (test_datacheck)
```
applies: Validation + powerbi + build/*.SemanticModel/model.bim + node
run: node datacheck.mjs <build> <summary|-> <data|-> <tolerance> <kind> <ToolName>
  -> project-check.json; with source data (.qvf data/ or .twbx packaged-data/) -> parity/offline-check.json
  project-check failures stop the stage only when the model reads the source data
merge: offline results overwrite write-report.json parity (agent's extra fields kept), parity_counts, parity-results.json, md section
update_stage_result: stats "Parity passed/failed/not run", issues for non-pass checks
```

---

## 6. Glossary of test-only constants and env vars
| Name | Where | Meaning |
|---|---|---|
| `HEADERS = {"X-BIM-Client": "test"}` | conftest.py:14 | header required on mutating `/api/*` calls |
| `base_url="http://localhost"` | conftest.py:30 | satisfies `LocalOnly` host check |
| `dry_run_delay=0`, `max_parallel=2`, `agent="dry-run"`, `seed=True` | conftest `make_config` | fast deterministic runs with sample data |
| `settle(c)` / `wait_idle(30)` | conftest.py:48 | barrier on the run queue |
| `STAGES` | test_pipeline.py:11 | gate stages (BI summary excluded) |
| `RecordingAgent` (`name="recording"`) | test_compiled.py:27 | non-dry stand-in agent that writes nothing |
| `HubAgent` | test_verify.py:221 | dry-run agent that writes contract files |
| `SAMPLE`, `FIXTURES`, `BACKENDS`, `UPLOADS`, `TARGETS`, `SOURCES` | test_compiled*.py | BIM_Agents sample/fixture paths and route tables |
| `FIX` | test_read.py:18 | `tests/fixtures/qlik` |
| `CSV`, `T`, `SUMMARY`, `model()`, `setup()` | test_datacheck.py | synthetic Power BI model + summary for the number checks |
| `EXTRACT`, `SUMMARY`, `GAPS`, `TARGET` | verify_fixtures.py | contract-shaped run folder |
| `WEB_TOOLS` | test_api.py:12 | front-end pair map file |
| `BIM_COMPILE=0` | test_compiled `test_switched_off_falls_back_to_the_agents` | switches the compiler off |
| `BIM_AGENTS_DIR` | test_verify `test_schemas_come_from_bim_agents` | points contracts at a modified copy |
| `BIM_INPUT_ROOT`, `BIM_WORK_ROOT`, `BIM_TARGET` | test_read / test_verify MCP tests | MCP server scoping |
| seeded ids `PRJ-2026-0007`, `JOB-2026-0112-01` (waiting at Semantic model gate), `JOB-2026-0113-01` (running), `c1` (usedBy 9), `mv1`, `mv3`, `sr0` | seed.json | sample data assertions |
| secrets `s3cret-value`, `s3cret`, `k3y`, `abc123` | tests | asserted never echoed |

---

## 7. Warnings
1. **Node.js gates ~60% of the suite.** test_read, test_datacheck (module skips), test_compiled/_sources/_targets (+compile files), and 3 of 4 test_connections
   tests are *skipped* without `node`. A green run on a machine without Node proves far less than "104 passed". Running `pytest -rs` shows skips.
2. **BIM_Agents missing is not a skip but failures**: conftest uses `agents_dir()`; test_api platforms/skills/verify schema tests would fail or `agents_dir()` returns None (`TypeError` on `/`).
3. **Compiled tests are slow and subprocess-heavy**: ~28 jobs each spawn `node compile.mjs` (summary + write) plus datacheck; `settle()` has a 30 s cap per call — a slow disk/AV scanner on Windows can cause "pipeline didn't settle".
4. **Spawns Python subprocesses**: `test_mcp_read_over_stdio`, `test_mcp_server_over_stdio` (`sys.executable -m bim_mcp …`, 60 s timeout, inherits `os.environ`).
5. **No network, no Claude CLI**: HTTP stubbed via `monkeypatch.setattr(vc, "_get", …)`; `ClaudeCodeAgent` only builds argv. `test_connection_secret_is_write_only_and_encrypted` calls `/check` on a Tableau connection only after clearing the secret — if the order changed it would try a real HTTPS sign-in to `https://t.example`.
6. **Bug in assertion precedence** — test_read.py:166 `assert not res.is_error and "CROSSTABLE" in text or "Clinic" in text` parses as `(not is_error and "CROSSTABLE" in text) or ("Clinic" in text)`; an error response mentioning "Clinic" would pass.
7. **Silent pass**: `test_web_app_pairs_agree_with_backend` returns (passes) when `web/src/app/core/tools.ts` is absent.
8. **Private API use**: test_skills/test_read/test_verify call `orchestrator._context(...)` directly — refactors break tests without behaviour change.
9. **Exact-string brittleness**: many assertions match full English messages with typographic quotes/apostrophes (“ ” ’), e.g. "can’t be migrated", "Summary check: Skipped: … isn’t there (a dry run writes nothing).", "Danger: Dry run: would run …". Copy edits break tests.
10. **Seed-data coupling**: counts (`usedBy == 9`, 6 library tests, 26 built-in skills, >70 extensions, 32 scope items, 14 objects, 13 measures, 17/5/80 platforms) depend on `seed.json`, the read-qlik parsers and `capability-matrix.json`. Also the default run mode in seeded tests is "Review each stage" (from seed.json), while production default (`Settings`) is "Automatic" — tests that omit `runMode` (e.g. `test_review_mode_stops_at_pre_check…`, test_pipeline) rely on the seed.
11. **Windows-specific**: `build_skills_plugin` uses `_winapi.CreateJunction` on Windows (symlink elsewhere; copy fallback would fail `linked.resolve() == hub.resolve()`); `C:/win.txt` zip-slip case; `_run_command` uses `shlex.split(posix=os.name != "nt")` (not exercised). `wait_for_desktop` (`tasklist`) and `os.startfile` are never reached because compiled/dry builds skip Desktop.
12. **Side effects outside tmp**: `compiled.publish_qvf_data` / `sourcedata.publish` write to `~/Documents/BI Migrator data/<job name>` — not triggered by current fixtures (no `.qvf` data, `.twb` not `.twbx` in compiled tests; datacheck test calls `run/merge`, not `publish`), but adding a .qvf-with-data fixture to a pipeline test would write into the user's Documents. `_reviewer()` records the OS login name in signoff.json.
13. **Threads**: each client starts 2 worker threads + a cleanup thread; `make_client` teardown closes clients, swallowing RuntimeError. Tests that `__exit__` and reopen simulate restarts on the same SQLite (WAL) file.
14. **Docs consistency**: HANDOVER.md "Test status (run 2026-12-09) … **104 passed**" — matches the 104 collected items counted here (17+6+15+4+4+6+11+12+7+4+18). HANDOVER also says "No compiled route has been run end to end through the app on a real customer report. The tests use fixtures." — consistent. HANDOVER says the workspace's sample data was removed (2026-11-27); that refers to the user's runtime DB — `seed.json` still contains the samples and tests depend on them. `bim/config.py` docstring says "tests use 0" for `BIM_DRY_RUN_DELAY` — tests bypass the env var by building `Config` directly.
15. **Naming trap**: `bim/pipeline/test_agent.py` is production code (the TestRunner "test agent"), not a pytest module; it sits outside `testpaths` so pytest does not collect it.

---

## 8. Assumptions
- Test counts and skip conditions come from reading code; the suite was **not run** for this reference (only file existence and `node --version` = v24.18.0 were checked).
- Behaviour of `compile.mjs`, `datacheck.mjs`, `read_qlik.mjs`, `qvf_unbuild.mjs` and BIM_Agents contracts is inferred from the assertions and the Python callers, not from reading the JS.
- `views.job_dict` mapping (`to:"fb"` for Fabric, status labels/tones) inferred from `views.py` excerpts and assertions.
- The pytest import mode is assumed default (`prepend`), which is what makes `from conftest import settle` work.
- Line numbers refer to the files as read on 2026-12-14/15.
