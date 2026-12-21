# P02 — server/bim/pipeline + server/bim_mcp + packaging (pyproject, egg-info, server/README.md)

ROOT = `bi-migrator_1/` (all paths below are relative to ROOT unless absolute). Line numbers are `file:line` against the files as read on 2026-12-14.

---

## 1. Partition overview

This partition is the **engine room** of the BI Migrator backend:

- `server/bim/pipeline/` — the **run queue + stage state machine** (`orchestrator.py`), the **Claude Code CLI runner** (`agent.py`), the **compiled route** wrapper around `BIM_Agents/compile/compile.mjs` (`compiled.py`), the agent-free **Pre-check** (`precheck.py`), data-source **connection resolution** (`connections.py`), **offline Power BI validation** (`datacheck.py` + `sourcedata.py`), per-stage **needs** checks (`needs.py`) and the machine-wide **doctor** (`doctor.py`), the **stage catalogue** (`stages.py`), the per-migration **chatbot** (`chatbot.py`) and the **test agent** (`test_agent.py`).
- `server/bim_mcp/` — BI Migrator's own **MCP servers** started as `python -m bim_mcp read|verify|app` over stdio:
  - **bim-read** (`read/`): Qlik export reading (shim to the read-qlik skill's `qdisc.mjs`/`qvs.mjs`), `.qvf` reading without Qlik (ATA's `qvf.mjs`/`qvfdata.mjs`), Qlik Cloud Engine-API fetch (`qlik_cloud.py`), agent-free source extract (`qlik_extract.py`), upload handling for all 17 sources (`uploads.py`, `core.py`).
  - **bim-verify** (`verify/`): contract gates over the run folder (`core.py`) exposed read-only to agents (`server.py`), plus Node offline checks of built PBIP projects (`pbi/pbipcheck.mjs`, `pbi/datacheck.mjs`).
  - **bim-app** (`app/server.py`): the Assistant's actions against the backend REST API plus the `approve` permission-prompt tool.
  - `paths.py`: locating `BIM_Agents` (`BIM_AGENTS_DIR`) and its skills/agents/contracts.
- Packaging: `server/pyproject.toml` (package `bim-server` 0.1.0; packages `bim*` → `bim`, `bim_mcp`; console script `bim-server = bim.main:run`), the generated `bim_server.egg-info/`, and `server/README.md` (backend doc).

Architecture in one line: **API (bim/api/jobs.py) sets job state & calls `Orchestrator.submit` → worker thread runs one stage: needs-check → before-gates → (precheck | compiled | quick summarizer | Claude Code agent) → after-gates → record → next stage or wait.**

Key decision points (detailed in §3 orchestrator.py):
1. BI summary: local Qlik extract (no agent) / read agent first / compiler summary / quick summarizer (`bim/summarize.py`) / `bi-summarizer-agent` fallback.
2. Semantic model & Visuals and pages: compiler (`compiled.build` / `compiled.pages`) when `compiled.can_build` (route covered + `bi-summary.json` has `generated_by.tool == "bim-compile"`), else `bi-write-handoff` agent; Power BI agent route is a two-part flow around Power BI Desktop.
3. Validation: `datacheck` (offline PBIP check + parity from `.qvf`/`.twbx` data) then agent, then merge.
4. Pre-check and Publish never run an agent.

---

## 2. Folder tree with line counts

```
server/
├── pyproject.toml                              34
├── README.md                                   313
├── bim_server.egg-info/
│   ├── PKG-INFO                                15
│   ├── SOURCES.txt                             85 (86 entries; no trailing newline)
│   ├── dependency_links.txt                    1  (blank)
│   ├── entry_points.txt                        2
│   ├── requires.txt                            11
│   └── top_level.txt                           2
├── bim/pipeline/
│   ├── __init__.py                             0  (empty)
│   ├── agent.py                                614
│   ├── chatbot.py                              134
│   ├── compiled.py                             271
│   ├── connections.py                          162
│   ├── datacheck.py                            194
│   ├── doctor.py                               114
│   ├── needs.py                                100
│   ├── orchestrator.py                         754
│   ├── precheck.py                             158
│   ├── sourcedata.py                           83
│   ├── stages.py                               106
│   └── test_agent.py                           243
└── bim_mcp/
    ├── __init__.py                             1
    ├── __main__.py                             34
    ├── paths.py                                62
    ├── app/__init__.py                         0
    ├── app/server.py                           228
    ├── read/__init__.py                        0
    ├── read/core.py                            115
    ├── read/qlik.py                            334
    ├── read/qlik_cloud.py                      314
    ├── read/qlik_extract.py                    368
    ├── read/server.py                          108
    ├── read/uploads.py                         178
    ├── read/qlik/qvf.mjs                       122
    ├── read/qlik/qvf_unbuild.mjs               20
    ├── read/qlik/qvfdata.mjs                   226
    ├── read/qlik/read_qlik.mjs                 31
    ├── verify/__init__.py                      0
    ├── verify/core.py                          472
    ├── verify/server.py                        115
    ├── verify/pbi/datacheck.mjs                345
    └── verify/pbi/pbipcheck.mjs                190
                                    total ≈ 6 659 lines
```
(`__pycache__/` ignored. No `SOURCE.md` files exist although `pyproject.toml:31` lists `*/SOURCE.md` and `read/qlik/SOURCE.md` as package data — harmless glob miss.)

---

## 3. File-by-file deep analysis

### 3.1 `server/bim/pipeline/orchestrator.py` — 754 lines

**Purpose.** Pipeline orchestrator + run queue ("t2p" pattern). A fixed pool of daemon worker threads takes job ids off a `queue.Queue` and runs the job from its current stage, looping through stages in the same worker until it must stop (gate, wait, failure, cancel, publish). Every step uses its own short DB session (`session_scope`) so the API stays responsive.

Docstring state summary (`orchestrator.py:7-10`):
```
draft → queued → running → waiting ⇄ (approve → queued … | reject → rejected)
running → failed | cancelled;  last gate approved → published
Re-run (from waiting, rejected, failed or cancelled) queues the same stage again as a new attempt, with feedback.
```

**Imports / internal deps** (`:37-54`): `bim.settings` (load Settings), `bim.common` (`AGENT`, `SYSTEM` actors, `log()` activity), `bim.config.Config`, `bim.crypto` (`SecretBox`, `parse_env_lines`), `bim.db.session_scope`, `bim.eula`, `bim.signin_env`, `bim.questions.answers_for_prompt`, `bim.models` (`Artifact, DataSource, Extension, Job, ScopeExclusion, StageMessage, StageRun, now`), `bim.platforms` (`TOOL_IDS, route, writer`), `bim_mcp.paths.agent_file`, `bim_mcp.read.qlik` (as `read_qlik`), `bim_mcp.verify.core` (as `verify`), `.agent` (`Agent, AgentResult, McpServer, SkillRef, StageContext`), `.compiled`, `.datacheck`, `.precheck`, `.sourcedata`, `.doctor.run_doctor`, `.needs.stage_needs`, `.stages` (`NO_GATE, BUILTIN_UTILITY_NEEDS, MCP_PLATFORMS, SPEC_BY_NAME, STAGE_NAMES, next_stage`). Lazy imports: `bim.summarize` (`:614`), `.agent.MODELS` (`:598,615`, actually re-exported from `bim.settings`).

#### Module-level constants
| Name | Line | Value / meaning |
|---|---|---|
| `log_` | 56 | `logging.getLogger("bim.orchestrator")` |
| `VERIFY_GATES` | 59 | `{"ut12": "extract", "ut3": "summary", "ut13": "plan", "ut7": "parity", "ut8": "gaps"}` — Customize→Utilities built-in ids mapped to bim-verify gates |
| `NO_SIGNIN_M` | 72 | regex of M functions reading local/inline data: `File.Contents, Folder.Files, Folder.Contents, Csv.Document, Excel.Workbook, Json.Document, Lines.FromBinary, Table.FromRows, #table` |
| `SIGNIN_M` | 73-74 | regex of M connectors needing sign-in: `Sql.Database(s), Snowflake.Databases, Databricks.*, GoogleBigQuery.*, PostgreSQL.Database, MySQL.Database, Oracle.Database, Odbc.*, OleDb.*, SharePoint.*, Web.Contents, OData.Feed, AzureStorage.*, Lakehouse.*, Fabric.*, Salesforce.*` |

#### Module-level functions
- `job_work_dir(config, job_id) -> Path` (`:62`) → `config.runs_dir / job_id / "work"` = **the run folder** (`01-read/`, `02-summary/`, `03-write-<target>/`, `signoff.json`, `connections.json`, `answers.json`, `compile-report.json`, `compile-sources.json`). Used by api/jobs.py and tests.
- `summary_only_marker(config, job_id) -> Path` (`:67`) → `runs/<job>/summary-only` (empty file). Written by `api/jobs.py::_summary_after_read(start=False)`; removed on Start. While present, a passing BI summary stage ends with job `status="draft"`, `stage="Pre-check"`.
- `no_signin(work) -> bool` (`:77`): concatenates every `03-write-powerbi/build/*.SemanticModel/definition/**/*.tmdl`; returns False if no text or any `SIGNIN_M` hit; collects `expression <name> = "<value>"` parameter values; True only if `NO_SIGNIN_M` matches AND no parameter value starts with `http(s)://`. Meaning: Desktop can refresh without sign-in → orchestrator can auto-open Desktop.
- `wait_for_desktop(cancel, timeout=240) -> bool` (`:88`): polls `tasklist /FI "IMAGENAME eq msmdsrv.exe" /NH` (timeout 15 s per call) every 5 s; when the Analysis Services engine `msmdsrv.exe` appears, waits a further 25 s ("load the project") and returns `not cancel.is_set()`. **Windows-only** (`tasklist`).
- `install_model_export(work) -> bool` (`:103`): Part-2 helper. Source `03-write-powerbi/model-export/definition` (must contain `model.tmdl`), target = first sorted `03-write-powerbi/build/*.SemanticModel/definition`. Existing definition moved to `03-write-powerbi/model-backups/definition-<UTC %Y%m%d-%H%M%S>`; export copied in (`copytree`); a stray `<model>/definition-mcp` is moved to `model-backups/definition-mcp` (note: second move into an existing `definition-mcp` folder would nest/raise on reruns). Returns False if no model folder or no export.
- `desktop_marker(work)` (`:123`) → `work/03-write-powerbi/desktop-connected.json`.
- `desktop_connected(work) -> dict|None` (`:128`): loads the marker JSON via `verify.load_json`; dict or None. Marker contents: from API `{"by": <reviewer>, "at": iso, "pbip": path}` (`api/jobs.py:1112`) or from auto-open `{"by": "BI Migrator (opened it automatically)", "auto": true, "at": iso, "pbip": path}` (`:424`).
- `skill_role(source) -> "read"|"write"|"summarize"|None` (`:134`): from the built-in skill's `config.source` path prefix: `read/` → read, `write/` → write, `bi-summarizer…` → summarize.
- `route_applies(routes, src_name, tgt_name) -> bool` (`:140`): Customize route scope strings: `"All routes"` (default when empty) → True; else `"<src> → <tgt>"` split on `→`; src must be `"Any source"` or `src_name`; tgt must be `"any target"`, `"Any target"` or `tgt_name`. (Case-sensitive except the two target spellings.)
- `route_skills(exts, src_name, tgt_name, agents, role=None) -> list[SkillRef]` (`:149`): for each `Extension` with `kind=="skill"`, `"Migration agent" in used_by`, route applies: built-ins must match `role` (via `skill_role(cfg["source"])`) and have `agents/<source>/SKILL.md` → `SkillRef(name, description, folder=…)`; user skills (non-built-in) with `config.instructions` or description → `SkillRef(..., instructions=cfg.instructions or description)` (applies to every role). Sorted built-ins first.
- `job_input_dir(config, job_id)` (`:173`) → `runs/<job>/input` (what the person uploaded / what Qlik Cloud fetch wrote; read-only for agents).

#### `_Item` dataclass (`:178`): `job_id: str`, `feedback: str|None`.

#### `class Orchestrator` (`:184`)
State: `sessions`, `config`, `secrets`, `agent` (a `ClaudeCodeAgent` or `DryRunAgent`), `_q: Queue[_Item|None]`, `_cancel: dict[job_id, Event]`, `_lock`, `_workers`, `_busy` counter, `_idle` Condition on `_lock`.

Lifecycle:
- `start()` (`:199`): `recover()`, then starts `config.max_parallel` (env `BIM_MAX_PARALLEL`, default 2, min 1) daemon threads named `bim-runqueue-<i>` running `_work`. Called from `bim/main.py` lifespan (`main.py:36-37` constructs `Orchestrator(sessions, cfg, secrets, runner)`; runner = `ClaudeCodeAgent(cfg.claude_bin, cfg.stage_timeout)` if `cfg.agent=="claude"` else `DryRunAgent(cfg.dry_run_delay)`).
- `stop(timeout=5)` (`:206`): sets every cancel event, puts one `None` sentinel per worker, joins each.
- `recover()` (`:216`): every `StageRun.status=="running"` → `"interrupted"` + `finished_at`; its job → `status="failed"`, `error="Stopped when BI Migrator closed. Re-run the stage to continue."`, activity log `"was interrupted during <stage>"`. Then re-`submit`s every job with `status=="queued"`.
- `submit(job_id, feedback=None)` (`:228`): under lock **replaces** `_cancel[job_id]` with a fresh Event, `_busy += 1` (counted at submit so `wait_idle` can't slip), enqueues `_Item`.
- `cancel(job_id)` (`:234`): sets the job's Event if any (API sets queued→cancelled itself first: `api/jobs.py:591-600`).
- `wait_idle(timeout=10)` (`:240`): test helper; waits for `_busy==0 and queue empty`.

Worker:
- `_work()` (`:247`): loop `get()`; `None` → return; `_run_job(item)` inside try; any exception → `log_.exception` + `_fail(job_id, f"Internal error: {e}")`; finally `_busy -= 1`, notify.
- `_cancel_event(job_id)` (`:262`): `setdefault` Event.
- `_emit(run_id)` (`:266`): returns `emit(role, text, data)` that writes a `StageMessage(stage_run_id, role, text[:20_000], data)` in its own session. Roles used: `"system"`, `"agent"`, `"tool"`, `"gate"` (+ `"user"`/`"assistant"` from chat).
- `_fail(job_id, error)` (`:272`): running runs → `failed` with summary=error; job → `failed`, `error`.

#### `_run_job(item)` — the stage state machine (`:282-408`)
Loop `while True` (one worker keeps driving a job through consecutive stages):

**Step 1 — claim (`:287-309`)**, one session:
1. `job = db.get(Job)`; if missing or `status != "queued"` → return (this is how waiting/draft/cancelled stop the loop).
2. If cancel Event set → `job.status="cancelled"`, return.
3. `stage = job.stage or STAGE_NAMES[0]` ("BI summary").
4. `attempt = count(StageRun where job, stage) + 1`; new `StageRun(status="running", feedback=feedback)`; `job.status="running"`, `job.error=None`; activity `"started the <stage> stage (attempt n)"`.
5. `ctx = self._context(db, job, stage, attempt, feedback)`.
6. `local_read = precheck.local_possible(ctx.source, ctx.export_dir)` (Qlik `ql` + an export folder found).
7. `read_ctx` = a second context with `role="read"` **only if** stage=="BI summary" and not `local_read` and `01-read/source-extract.json` doesn't exist.
8. `build_needs = self._build_needs(...)` only for "Pre-check".
9. `db_conns` = plain `SimpleNamespace(id,name,db_type,host,auth)` for every `DataSource.kind=="db"`, only for "BI summary"/"Pre-check".
Then `feedback=None` (only first stage of a submit gets it), `open_desktop=False`, `emit`.

**Step 2 — gates and the work (`:315-342`)**:
```
gate_error = _needs(ctx, emit, local_read) or _gates(ctx, "Before", emit, cancel)
if no gate_error and agent != dry-run: sourcedata.before_stage(ctx, emit)
if gate_error:                         result = AgentResult(False, gate_error, error=gate_error)
elif stage == "Pre-check":             result = precheck.run(ctx, emit, build_needs, dry=..., db_connections=db_conns)
elif ctx.role is None:                 result = _files_only(ctx, emit)          # Publish
elif stage == "BI summary":            result = _summary(ctx, read_ctx, local_read, emit, cancel, db_conns)
elif _compiles(ctx) and stage == "Semantic model":     result = compiled.build(ctx, emit)
elif _compiles(ctx) and stage == "Visuals and pages":  result = compiled.pages(ctx, emit)
elif stage == "Validation":            result = _validation(ctx, emit, cancel)
else:                                  result = self.agent.run(ctx, emit, cancel)   # agent Semantic model / Visuals and pages
compiled_build = result.stats.get("agent") == "compile" or agent.name == "dry-run"
if result.ok and not cancelled: gate_error = _gates(ctx, "After", ...) → failure AgentResult(False, gate_error, result.stats, gate_error)
if cancelled: result = AgentResult(False, "Stopped", cancelled=True)
```

**Step 3 — record & decide (`:345-406`)**, one session:
- `run.summary`, `run.stats`, `run.finished_at`; `_record_artifacts(db, job, run, ctx.run_dir)` (every file under the stage attempt folder becomes an `Artifact` row: kind `mcp-config` for `mcp.json`, `transcript` for `transcript.jsonl`, `stage-result` for `stage-result.json`, else file suffix or `"file"`; path relative to `runs/<job>`).
- cancelled → run & job `"cancelled"`, log, **return**.
- not ok → run `"failed"`, job `"failed"`, `job.error = result.error or result.summary`; log actor AGENT `"couldn’t finish <stage>"`; **return**.
- ok → log AGENT `"finished <stage>"`.
- **Summary-only**: stage=="BI summary" and marker exists → run `"passed"`, `job.stage = "Pre-check"`, `job.status = "draft"`, log; **return**.
- **Power BI Semantic model, agent route, part 2 done** (`write_key=="powerbi"` and `ctx.desktop_connected` and not compiled): `install_model_export(work)`; log success (detail: close Desktop without saving) or failure (detail: press Save in Desktop).
- Then:
  - PBI + `compiled_build` → nothing special (falls to the gate logic).
  - PBI + not connected + `no_signin(work)` → run `"passed"`, job `"queued"` (same stage stays "Semantic model"), `open_desktop=True`.
  - PBI + not connected (sign-in needed) → run & job `"waiting"`, approval log "built the model offline; waiting for you to connect it in Power BI Desktop" (detail: open, sign in, refresh, press “I’m connected”); **return**.
- If not `open_desktop`:
  - `review = job.run_mode == "Review each stage" and job.gates.get(stage, False) and stage not in NO_GATE` → run & job `"waiting"`, approval log; **return**.
  - else run `"passed"`. If stage=="Pre-check" (gate off or Automatic) → `verify.record_approval(work, "BI Migrator (no review gate)", "Approved automatically: <why>.")` where why = `"Automatic run mode"` or `"this gate is switched off for the migration"`; log "approved the BI summary automatically".
  - `nxt = next_stage(stage)`; None (Publish done) → job `"published"`, log publish; **return**. Else `job.stage = nxt`, `job.status = "queued"` → loop continues in this worker.
- After the session: `if open_desktop and not cancel: _open_desktop(...)` then loop (claims the re-queued Semantic model → part 2).

**`_open_desktop(job_id, work, emit, cancel)`** (`:410`): first sorted `03-write-powerbi/build/*.pbip`; if found and `os.startfile` exists (Windows) → `os.startfile(pbip)` then `wait_for_desktop(cancel)`. Success → writes `desktop-connected.json` with `auto: true`, emits "Power BI Desktop is open with the project; the Modeling MCP finishes the model there next." Failure → if job still `"queued"`: job `"waiting"`, latest Semantic model run `"waiting"`, approval log "couldn’t open Power BI Desktop by itself…" (detail: use “Open in Power BI Desktop”, refresh, press “I’m connected”).

#### Status vocabularies
- **Job.status**: `draft`, `queued`, `running`, `waiting`, `rejected` (API), `failed`, `cancelled`, `published`.
- **StageRun.status**: `running`, `passed`, `failed`, `cancelled`, `waiting`, `interrupted`, plus API-set `approved`, `rejected`, `superseded`.

#### `_context(db, job, stage, attempt, feedback, role=None) -> StageContext` (`:440-508`)
1. `s = settings_mod.load(db)`; `p = route(job.source_tool, job.target_tool)` (dict with `skill`, `maturity`, `readKey`, `writeKey`); `read_pass = role=="read"`; `role = role or SPEC_BY_NAME[stage].role`.
2. `tools_on_route = {source_tool, writer(target_tool)}` (`writer("fb") == "pb"`: Fabric is a Power BI publish option).
3. Enabled extensions ordered by `position`.
4. **MCP server selection** (for each `kind=="mcp"` ext): skip unless `"Migration agent" in used_by` and `config.status != "Planned"`; vendor servers in `MCP_PLATFORMS` skip unless they serve a route tool AND the stage role's tool (read → source tool; write → target writer; summarize → none ⇒ vendor servers never offered to the summary stage); built-in endpoints starting `"bim-mcp read"` only for role read; Remote URL must start `https://`, `http://localhost` or `http://127.0.0.1`; endpoint must be non-empty and contain no `<`; `eula.server_env(db, id)` None ⇒ skip (licence not accepted; for `mv1` Power BI Modeling MCP returns `{"PBI_MODELING_MCP_ACCEPT_EULA": "true"}` once accepted).
   `McpServer(x.name, transport (default "Local command"), endpoint, env=parse_env_lines(secrets.open(x.secrets_enc)))`, `plain_env.update(extra)`. Built-in `bim-mcp …` endpoints: `argv = [sys.executable, "-m", "bim_mcp", *endpoint.split()[1:]]` and `plain_env` **replaced** with `{"BIM_WORK_ROOT": work_dir, "BIM_INPUT_ROOT": input_dir, "BIM_TARGET": writeKey, "BIM_SOURCE": readKey}` + `BIM_AGENTS_DIR` when `config.skills_dir`.
5. `src_name, tgt_name` display names from `TOOL_IDS`.
6. `skills = route_skills(exts, src_name, tgt_name, skills_dir, role)` if role.
7. `excluded` = `ScopeExclusion.item_key` list for the job.
8. **Stage attempt folder** `run_dir = runs/<job>/<index+1>-<stage lower, spaces→->-<attempt>[-read]`, e.g. `runs/<job>/1-bi-summary-2-read`, `3-semantic-model-1`.
9. `export = read_qlik.find_export(input_dir)`; if role read and an export → **copy whole export** to `work/01-read/raw/export` (rmtree first).
10. Sign-in: role read → `job.source_connection_id`; write → `job.target_connection_id`; summarize → none. `signin = signin_env.env_for(conn.tool, conn.host, conn.auth, secrets.open(conn.secret_enc))` (env var names per skill, e.g. `QLIK_TENANT_URL`, `QLIK_API_KEY`).
11. Returns `StageContext(signin, signin_from=conn.name, source_object=job.source_object, answers=answers_for_prompt(work_dir), desktop_connected=desktop_connected(work_dir), job_id, job_name, stage, attempt, source, target, source_name, target_name, publish_to, route=p["skill"], maturity, feedback, settings, run_dir, excluded, work_dir, mcp, skills, input_dir (if dir), export_dir, agents_dir=config.skills_dir, read_key, write_key, role, agent_file=agent_file(role, skills_dir))`.

#### `_files_only(ctx, emit)` (`:510`) — Publish stage
Counts files in `03-write-<write_key>/`; emits system text "Files only: N file(s) in 03-write-<key>/ are ready to download. Publishing to <Target> is done by hand for now." or "Nothing was built, so there’s nothing to download yet."; always ok; stats `{"Files": n, "Published": "by hand"}`.

#### `_gates(ctx, when, emit, cancel) -> str|None` (`:522`)
Selects enabled `Extension(kind="utility")` whose `config.when == when` ("Before"/"After") and `config.stage in (ctx.stage, "Every stage")`, ordered by position. For each:
- `blocking = bool(cfg.blocking)`; built-in `gaps` gate with `settings.gaps_review == "list"` → non-blocking.
- built-in `ut1` (environment doctor) → **skipped** (`continue`; replaced by `_needs`).
- built-in id in `VERIFY_GATES` → `_verify_gate`.
- other built-ins → ok, `"Skipped: needs <BUILTIN_UTILITY_NEEDS[id] or 'a tool that isn’t built yet'>, which isn’t built yet."`
- user utility: dry run → `"Dry run: would run <command>"`; else `_run_command(ctx, cfg.command)`.
- emits `"gate"` message `"<name>: <text>"` with data `{utility, name, when, ok, blocking, **data, skipped}`; first failing blocking gate → returns `"<name> failed: <text>"`.

#### `_verify_gate(gate, ctx, dry)` (`:694`)
Required file per gate: extract → `01-read/source-extract.json`; summary → `02-summary/bi-summary.json`; plan → `03-write-<t>/build-plan.md`; parity → `03-write-<t>/write-report.json`; gaps → `02-summary/bi-summary.json`. Dry run and file missing → `(True, "Skipped: <file> isn’t there (a dry run writes nothing).", {"skipped": True, "gate": gate})`. Else calls `verify.assert_extract / assert_summary / assert_plan(work, target) / assert_parity(work, target, skip_not_run = settings.parity_not_run == "skip") / assert_gaps_reviewed(work, target)`. Parity failing with `notRun` appends advice (sign off, set “Number checks that can’t run” to Skip, or switch the Parity gate off). Gaps failing in list mode appends "Listed, not stopping the migration (Settings → Gaps)…". Returns `(r.ok, "\n".join(r.lines), {"gate", "lines", **r.data})`.

#### `_doctor_gate(dry)` (`:715`) — **dead code** (never called; `ut1` is skipped). Would run `run_doctor` and fail only when "Python 3.11+" or "Node.js 22+" fail (dry never fails).

#### `_run_command(ctx, command)` (`:727`)
Placeholders `{pair}` (`<read_key>-to-<write_key>`), `{route}`, `{source}`, `{target}`, `{job}`, `{stage}`, `{run_dir}`, `{work}`; `shlex.split(command, posix = os.name != "nt")` then `str.format(**fields)` per arg (errors → "couldn’t read the command (…)"). Runs in `run_dir`, `timeout=600`, stdin DEVNULL. FileNotFound → "`<exe>` not found"; Timeout → "timed out after 10 minutes"; result `(returncode==0, last 500 chars of stdout or stderr or "exit code N")`.

#### `_summary(ctx, read_ctx, local_read, emit, cancel, db_conns)` (`:556-632`) — BI summary decision tree
`extra = {"turns": 0, "costUsd": 0.0}` accumulates read-agent cost.
`read_first()`: emit "Reading the source first (bi-read-handoff), then writing the summary."; `agent.run(read_ctx)`; on failure/cancel return it; non-dry: `verify.assert_extract(work)` must pass else `"The read didn’t produce a usable source extract: …"`; accumulate turns/cost.
`compiler_reads = agent != dry-run and compiled.can_summarize(ctx) and ctx.source != "ql"`.
1. If no extract:
   - `local_read` (Qlik export) → `precheck.build_extract(work, export_dir, object_id=source_object.id, server=signin_from)`; `ReadError` → fail "Couldn’t parse the export: …"; emit "Wrote 01-read/source-extract.json from what the Analysis read: …".
   - elif `source=="ql"` and `runs/<job>/read-error.txt` exists → fail without spending tokens: "Couldn’t read the report from the source: <err> Fix the connection, then Analysis → Read the app again."
   - elif `read_ctx and not compiler_reads` → `read_first()`.
2. If not dry and `compiled.can_summarize(ctx)` and not cancelled → `compiled.summarize(ctx, emit, use_model = agent.name=="claude", claude_bin, model=MODELS[settings.migration_model], db_connections)`; success → merge extra cost → return. Failure → if `compiler_reads` and still no extract → `read_first()`.
3. If agent is `claude` → **quick summarizer** `bim.summarize.run(work, claude=claude_bin, model, agents=skills_dir, answers, feedback, emit, result_file=run_dir/"stage-result.json")` (exceptions caught → `{"ok": False, "error": "<Type>: <e>"}`). ok → `AgentResult(True, q["summary"], {**q["stats"], "agent": "quick", "turns": q["calls"]+extra, "costUsd", "seconds", "stopReason": "success"})`. Else emit "The quick summary didn’t pass its checks (…); the summarizer agent writes it instead."
4. Fallback: `agent.run(ctx)` (bi-summarizer-agent), adding extra turns/cost.

#### `_validation(ctx, emit, cancel)` (`:634`)
`checked = agent != dry-run and datacheck.applies(ctx)` (Validation + powerbi + `build/*.SemanticModel/model.bim` exists + node on PATH). If checked: `datacheck.run` → not ok → `AgentResult(False, why, {"agent": "datacheck"}, why)`. Then `agent.run(ctx)`. If checked and ok: `counts = datacheck.merge(ctx)`; prepend `datacheck.update_stage_result(ctx, counts)` to summary; stats `"Parity passed"/"Parity failed"/"Parity not run"`. **Note**: Validation always runs the agent (no compiled Validation) — even after a compiled build.

#### `_compiles(ctx)` (`:651`): `agent != dry-run and ctx.role == "write" and compiled.can_build(ctx)`.

#### `_build_needs(db, job, ctx)` (`:655`): builds a write context for "Semantic model" (attempt 0); compiled → `compiled.needs(write_ctx)` minus "Approved BI summary" (the Pre-check gate is that approval); else `stage_needs(stage="Semantic model", role="write", local_read=False, …, mcp_names=[m.name for m in write_ctx.mcp])` minus "BI summary". Passed through `_dry_needs`. Side effect: `_context` for the write stage computes `run_dir` …`3-semantic-model-0` (not created).

#### `_dry_needs(rows)` (`:666`): in dry run, `fail` rows become `warn` with detail prefixed "Dry run, not needed: ".

#### `_needs(ctx, emit, local_read)` (`:672`): reads `runs/<job>/analysis.json` `blocker`; rows = `compiled.needs(ctx)` if compiling, else `stage_needs(...)`; emits gate message "What this stage needs: all N things this stage uses are ready." / "missing <name> (<detail>); …" with data `{"utility": "needs", "name": "What this stage needs", "when": "Before", "ok", "blocking": True, "probes": rows, "skipped": False}`; failure → `"This stage can’t start: <text>"`.

**Usage frequency / importance**: invoked for every stage of every migration — **importance 100%**. Reverse deps: `bim/main.py` (constructs/starts/stops), `bim/api/jobs.py` (`job_input_dir`, `job_work_dir`, `summary_only_marker`, `desktop_connected`, `desktop_marker`, `orchestrator.submit/cancel/agent.name`), `bim/api/assistant.py:73`, `bim/assistant.py:362`, `chatbot.py` (`desktop_connected`), tests (`test_compiled*.py`, `test_connections.py`, `test_skills.py` → `route_applies`, `skill_role`).

**Dead code**: `_doctor_gate` (and therefore the `run_doctor` import here); `SPEC`-unused imports none. `Path` import used.

### 3.2 `server/bim/pipeline/agent.py` — 614 lines

**Purpose.** Agent runners: `ClaudeCodeAgent` (Claude Code CLI per stage) and `DryRunAgent` (stand-in), plus the shared data types (`StageContext`, `AgentResult`, `McpServer`, `SkillRef`), prompt construction (`build_prompt`, `connection_rules`), plugin building (`build_skills_plugin`), MCP config with secret placeholders (`build_mcp_config`) and error explanation (`why_stopped`).

Imports: `bim.settings` (`MODELS`, `Settings`), `.stages` (`READ_SPEC`, `SPEC_BY_NAME`); lazy: `bim_mcp.read.uploads` (`:256`), `.datacheck.prompt_lines` (`:395`), `.sourcedata.prompt_lines` (`:406`) — lazy because those import this module (cycle avoidance). `_winapi` on Windows only (`:162`).

`Emit = Callable[[str, str, dict|None], None]` (`:43`).

#### Data types
- `McpServer` (`:47`): `name`, `transport` ("Local command" | "Remote URL"), `endpoint`, `env` (decrypted secrets; backend only), `plain_env` (non-secret; written into mcp.json), `argv` (exact command line instead of splitting `endpoint`).
- `SkillRef` (`:57`): `name`, `description`, `folder` (built-in BIM_Agents folder), `instructions` (user skill). `slug` property: lowercase, non-`[a-z0-9]` runs → `-`, stripped, default `"skill"`.
- `StageContext` (`:71-116`): `job_id, job_name, stage, attempt, source, target, source_name, target_name, publish_to, route, maturity, feedback, settings, run_dir, excluded, work_dir, mcp, skills`, optional `input_dir, export_dir, agents_dir, read_key, write_key, role, agent_file, signin (dict), signin_from, source_object ({id,name,kind,folder}), answers (list[str]), desktop_connected (dict|None)`.
- `AgentResult` (`:120`): `ok, summary, stats={}, error=None, cancelled=False`.
- `Agent` Protocol (`:128`): `name: str`; `run(ctx, emit, cancel) -> AgentResult`.

#### Constants
- `SHELL_ALLOWED` (`:138`) = `["node", "python", "python3", "py", "ruby", "bundle", "cd", "mkdir", "cp", "ls", "cat", "unzip"]`; `shell_tools()` (`:144`) → `["Bash(node:*)", "Bash(python:*)", …]`.
- `DENIED` (`:140`) = `["PowerShell", "WebFetch", "WebSearch", "Bash(rm:*)", "Bash(rmdir:*)", "Bash(curl:*)", "Bash(wget:*)", "Bash(git push:*)", "Bash(powershell:*)", "Bash(pwsh:*)"]`.
- `CONNECTION_FIELDS` (`:311`) — field list string used in prompts: "id, type, host (server, account or URL), port, database, schema, warehouse, path (file, folder or library location), auth (the sign-in method only, e.g. 'SQL login', 'Microsoft Entra', 'key pair'), note".

#### Functions
- `agent_brief(agent_file)` (`:148`): body of `BIM_Agents/agents/<name>.md` without YAML frontmatter (`---` … `\n---`); "" if missing.
- `_link(target, link)` (`:159`): Windows → `_winapi.CreateJunction(target, link)` (directory junction, no admin rights); else `symlink_to(target_is_directory=True)`.
- `build_skills_plugin(skills, dest) -> list[str]` (`:169`): rmtree `dest`; writes `dest/.claude-plugin/plugin.json` = `{"name": "bim-skills", "version": "1.0.0", "description": "The skills switched on in BI Migrator's Customize for this migration stage."}`; `dest/skills/`; for each skill target `skills/<folder.name or slug>` (duplicates skipped): built-in → junction/symlink to the BIM_Agents folder (`resolve()`); on `OSError` → `copytree` ignoring `fixtures`, `tests`, `node_modules`; user skill → `SKILL.md` = `---\nname: <slug>\ndescription: <desc one line>\n---\n\n<instructions or desc>\n`. Returns folder names.
- `build_prompt(ctx) -> str` (`:197-308`) — the stdin prompt. Sections, in order:
  1. `You are BI Migrator's migration agent, working on the stage “<stage>” of migration <job_id> (“<job_name>”), <Source> → <Target>[ (to be published to Microsoft Fabric later)].` (Fabric when `publish_to == "fabric"`).
  2. `The route goes through the BI skills hub: <route> (maturity: <m>).`
  3. With an agent file: `In this stage you are the \`<stem>\` agent. Its definition, from BIM_Agents/agents/<file>:` + `<agent-definition>…</agent-definition>`; else "The agent definition for this stage isn't in BIM_Agents/agents/, so follow the skills below and the contracts."
  4. `This stage only: <spec.goal>` (READ_SPEC for role read, else SPEC_BY_NAME[stage]).
  5. "Where things are:" SKILLS_HOME path (or "BIM_Agents is missing…"); `<run>` = work_dir (also cwd); source/target keys `read/read-<k>` `write/write-<k>`; built-in skill names ("Open each one's SKILL.md before using its scripts."); reviewer's own skills.
  6. Picked report (`source_object`): name, kind, id, folder; read role + `bim-fetch.json` present → "already fetched its whole definition"; read role otherwise → read through the source API with the sign-in, save to `01-read/raw/`; other roles → "it is the object_id in the source extract".
  7. Read role: export copied to `work/01-read/raw/export` (don't copy again); if fetched: "complete live fetch … Don't run the skill's discovery scripts or qlik-cli"; else input_dir upload line + `uploads.described(input_dir).notes` (unpacked .twbx/.pbit notes); else (no upload, no pick) "Read through the source's API … if there is none, stop and say the reviewer needs to upload an export or pick a report."
  8. Sign-in: env var **names** only (`sorted(ctx.signin)`), "never print, echo or write their values".
  9. MCP tools note (bim-verify check_extract/check_summary/check_plan/check_report/check_parity; bim-read).
  10. Rules: Bash only for node/python/ruby and cd/mkdir/cp/ls; never change SKILLS_HOME; scratch in `<run_dir>/scratch`; never publish/sign in interactively/write to source or target; never record approval in `02-summary/review.md` or decisions in `signoff.json`; never edit generated files to pass a check; no credentials; unconvertible → `build a clearly named placeholder and list it` (`settings.on_unconvertible == "placeholder"`) or `stop and report it`; `Number check tolerance: <number_tolerance>. Look-alike threshold: <look_alike>%.`; data access per `settings.agent_sees`: `structure` | `samples` (≤100 rows) | `results`.
  11. `connection_rules(ctx)` lines.
  12. Excluded scope items (first 200) → record as 'not migrated: out of scope'.
  13. Reviewer answers (`ctx.answers`, "Q: … / A: …") — treat as answered incl. blocking; record in `open_questions`.
  14. Feedback from previous attempt ("change only what they asked, keep ids stable").
  15. Output contract: write `<run_dir>/stage-result.json` = `{"summary": "...", "stats": {...≤6 headline figures}, "issues": [{"item","problem"}]}` covering `spec.produce`; then reply with the summary.
- `connection_rules(ctx) -> list[str]` (`:315-409`) — per role:
  - read: record every source in `source-extract.json connections[]` with CONNECTION_FIELDS; point tables' `connection`/`physical`; for Qlik use `01-read/raw/…/connections.yml` and `data-references.json`; never secrets (masked `***`); note data only inside the source tool.
  - summarize: carry connections into `bi-summary.json data_sources[]`; tables keep `physical {database, schema, table}` or `{sql}`; unreachable source → blocking open question.
  - write + `work/connections.json` exists: use its `dataSources` (resolved at Pre-check) over the summary; `complete: false` → location parameter.
  - write + powerbi (model name = job name stripped to `[A-Za-z0-9 _-]` or "Model"; build = `work/03-write-powerbi/build`):
    - Semantic model, **part 1** (no desktop marker): build with Power BI Modeling MCP offline — new offline model, Power Query parameters (`named_expression_operations CreateParameter`) with real connection details, one table per summary table with import-mode M partition via the right connector (`Sql.Database`, `Snowflake.Databases`, `Databricks.Catalogs`, `GoogleBigQuery.Database`, `PostgreSQL.Database`, `Odbc`…; files `Csv.Document(File.Contents(…))`); no credentials in M; no-connector sources (Qlik Cloud data files, QVD) → location parameter + placeholder partition + gap; **no** relationships/measures/calculated columns/hierarchies/RLS yet; export TMDL (`database_operations ExportToTmdlFolder`) to `build/<name>.SemanticModel/definition` with `definition.pbism` (≥4.0); minimal `build/<name>.Report` (one blank page, byPath) and `build/<name>.pbip`; don't refresh/read data; list sources needing sign-in.
    - Semantic model, **part 2** (marker present): auto-opened (`conn.auto`) → connect via MCP `connection_operations` by file name (retry up to ~1 min) and refresh through the MCP; else reviewer opened & refreshed → connect, stop if not open. Then send relationships, calculated columns, measures (DAX; `sqlexpr.mjs` helps), hierarchies, RLS, descriptions with transactions; validate (`dax_query_operations validate`); export TMDL to `03-write-powerbi/model-export/definition` (BI Migrator copies it in via `install_model_export`); update `build-plan.md`.
    - Visuals and pages: model finished in `build/<name>.SemanticModel` — don't change it; build pages with write-powerbi's builder (**PbiKit**) into `build/<name>.Report`, byPath, keep `.pbip`; tell reviewer to close & reopen Desktop.
    - Validation: don't change model/report; write `write-report.json/.md`; parity per `datacheck.prompt_lines(ctx)` if offline results exist, else `not_run` with reason "reading data isn't allowed in this migration" unless allowed.
  - summarize/write roles except Validation: `sourcedata.prompt_lines(ctx)` (source data folder lines).
- `build_mcp_config(servers) -> (config, env)` (`:412`): `{"mcpServers": {}}`; each secret `k=v` in `srv.env` gets a running counter `BIM_SECRET_<n>` (global across servers), `env[var] = v`, `refs[k] = "${BIM_SECRET_n}"`. Server key: lowercase name, non-alnum except `-_` → `-`, stripped, fallback `server-<n>`. Remote URL → `{"type": "http", "url": endpoint, "headers": refs}` (secret names become header names, e.g. `Authorization`). Local command → `{"command": argv[0] or endpoint.split()[0], "args": rest, "env": {**plain_env, **refs}}` (env only if any). Reverse deps: orchestrator (via `ClaudeCodeAgent.run`), `test_agent.py`, `bim/assistant.py:41`, `tests/test_api.py`, `tests/test_verify.py`.

#### `DryRunAgent` (`:442`) — `name = "dry-run"`
`__init__(delay=0.6, fail_stages=None)`. `run()`: emits (role `agent`) 5 lines with `delay` waits (cancel → `AgentResult(False, "Stopped", cancelled=True)`): "Dry run: starting <stage> for <S> → <T> through <route>.", "Agent for this stage: <stem>." / "No agent runs at this stage (files only).", "Skills loaded…", "MCP servers offered…", "Would now: <first sentence of goal>."; feedback line inserted 2nd. Stage in `fail_stages` → `AgentResult(False, "<stage> failed (dry run).", error="Simulated failure")`; else ok with `{"dryRun": True}`. **Note**: uses `SPEC_BY_NAME[ctx.stage]` even for the read pass (stage is "BI summary"), fine.

#### `ClaudeCodeAgent` (`:476`) — `name = "claude"`
`__init__(claude_bin="claude", timeout=1800)` (main passes `cfg.claude_bin` = `BIM_CLAUDE_BIN`, `cfg.stage_timeout` = `BIM_STAGE_TIMEOUT`, min 60).

`command(ctx, exe, cfg_path, plugin, mcp_keys)` (`:483`) — **exact argv**:
```
<exe> -p --output-format stream-json --verbose
      --plugin-dir <run_dir>/bim-skills
      --mcp-config <run_dir>/mcp.json --strict-mcp-config
      --model <MODELS[settings.migration_model]> --max-turns <settings.max_turns>
      --permission-mode acceptEdits
      --add-dir <run_dir> --add-dir <work_dir> [--add-dir <input_dir>] [--add-dir <agents_dir>]
      --allowedTools mcp__<key1> mcp__<key2> … Read Write Edit Glob Grep Skill
                     Bash(node:*) Bash(python:*) Bash(python3:*) Bash(py:*) Bash(ruby:*) Bash(bundle:*)
                     Bash(cd:*) Bash(mkdir:*) Bash(cp:*) Bash(ls:*) Bash(cat:*) Bash(unzip:*)
      --disallowedTools PowerShell WebFetch WebSearch Bash(rm:*) Bash(rmdir:*) Bash(curl:*) Bash(wget:*)
                        Bash(git push:*) Bash(powershell:*) Bash(pwsh:*)
```
`MODELS` (bim/settings.py:14) = `{"Claude Opus 5.5": "claude-opus-5-5", "Claude Sonnet 5.5": "claude-sonnet-5-5", "Claude Haiku 5.5": "claude-haiku-5-5"}`; defaults `migration_model="Claude Opus 5.5"`, `max_turns=40` (5..200).

`run(ctx, emit, cancel)` (`:497-587`):
1. `shutil.which(claude_bin)` else `AgentResult(False, "Claude Code isn’t installed.", error="<bin> not found on PATH")`.
2. mkdir run_dir & work_dir; `build_mcp_config(ctx.mcp)` → write `run_dir/mcp.json` (placeholders only); `build_skills_plugin(ctx.skills, run_dir/"bim-skills")`.
3. env = `os.environ` + secret env (`BIM_SECRET_n`) + `ctx.signin` + `SKILLS_HOME=<agents_dir>`.
4. emit system "Started Claude Code (<model label>, up to <n> steps) with the skills <…>[, signed in with the connection “X”]." data `{"skills", "signinVars"}`.
5. `Popen(cmd, cwd=work_dir, env, stdin/stdout/stderr PIPE, text, utf-8, errors=replace)`; `OSError` → "Couldn’t start Claude Code.".
6. Watchdog thread `_watch`: every 0.5 s; cancel → `terminate()`; elapsed > `timeout` → `timed_out.set()` + `terminate()`.
7. Writes `build_prompt(ctx)` to stdin, closes it. Stderr thread keeps the last 20 lines.
8. `hidden` = all signin and secret values with length ≥ 6, longest first; each stdout line has them replaced by `***` before being written to `run_dir/transcript.jsonl` and before parsing.
9. **stream-json parsing**: `type=="assistant"` → each `message.content` block: `text` (non-blank) → emit `agent`; `tool_use` → emit `tool` with `_tool_line(block)` ("Used <name>: <command|skill|file_path|pattern>[:160]") and data `{"tool": name}`. `type=="result"` → kept as `result`.
10. `code = proc.wait()`; cancel → cancelled result; timed out → `AgentResult(False, "Stopped after <timeout//60> minutes.", error="The stage ran longer than <timeout> s (BIM_STAGE_TIMEOUT).")`.
11. Reads `run_dir/stage-result.json` (bad JSON → emit "stage-result.json couldn’t be read.").
12. stats = stage-result `stats` + `issues` + `turns=result.num_turns`, `costUsd=result.total_cost_usd`, `seconds`, `stopReason = result.subtype or ("no-result" if not ok else "success")`, `maxTurns`.
13. `ok = code == 0 and result.subtype == "success" and not result.is_error`; error via `why_stopped`; summary = stage-result summary or `result.result[:500]` or "Finished"/first sentence of error.

- `why_stopped(result, stderr, code, max_turns)` (`:590`): `error_max_turns` → "The agent ran out of steps: it used all <max_turns> it is allowed (<turns> turns) before it finished. Raise “Agent steps per stage” in Settings (80 is a good start for real reports), then re-run."; `error_during_execution` → "The agent hit an error while working and stopped…"; else `result.result[:1000]`; else stderr tail (600) containing "credit"/"rate limit"/"429" → "Claude Code was refused (usage or rate limit): …"; else "Claude Code stopped without a result (exit code N). <tail>". Also used by `api/jobs.py:876-878` (checks tab).
- `_tool_line(block)` (`:608`).

**Importance 95%** (every agent stage; types used everywhere). Reverse deps: orchestrator, compiled, precheck, datacheck, sourcedata, test_agent, bim/main.py, bim/assistant.py, api/jobs.py (`why_stopped`), tests (`test_skills.py`, `test_read.py:267`, `test_verify.py`, `test_api.py`, `test_pipeline.py`, `conftest.py`).

### 3.3 `server/bim/pipeline/compiled.py` — 271 lines

**Purpose.** Run stages in code via `node BIM_Agents/compile/compile.mjs` instead of an agent session. `BIM_COMPILE=0` switches it off. Every output passes the same bim-verify gates; failure falls back to the agent path (summary) or fails the stage (build).

Imports: `bim_mcp.verify.core`, `bim.common.data_folder_for`, `bim.platforms.TOOL_IDS`, `.connections`, `.agent` (`AgentResult`, `StageContext`).

Constants:
| Name | Line | Value |
|---|---|---|
| `FRONTEND_SOURCES` | 44 | `("ql","pb","tb","lk","ts","om","md","hx","mb","st","do","qs","ss","gd","ms","sf","cg")` — all 17 sources |
| `BACKEND_TARGETS` | 47 | `("powerbi","tableau","quicksight","streamlit","omni")` |
| `TARGET_LABELS` | 49 | powerbi "Power BI project", tableau "Tableau workbook", quicksight "Amazon QuickSight analysis", streamlit "Streamlit app", omni "Omni model and dashboards" |
| `ROUTES` | 52 | `{(source_id, writer_key): (TOOL_IDS[source_id][0] (frontend key e.g. "qlik"), writer_key)}` for 17×5 = 85 pairs |
| `TIMEOUT` | 53 | 600 s |
| `REPORT` | 54 | `"compile-report.json"` (in the work folder) |

Functions:
- `enabled()` (`:57`): `BIM_COMPILE` env default `"1"`; off if `0|false|off|no` (case-insensitive).
- `script(agents)` (`:61`): `agents/compile/compile.mjs` if file.
- `route(ctx)` (`:66`): `ROUTES[(ctx.source, ctx.write_key)]` and `compile.mjs` exists and `compile/backends/<backend>/build.mjs` exists.
- `frontend(ctx)` (`:73`): frontend key when the source is in `FRONTEND_SOURCES` (summary is target-neutral, so no backend check).
- `_tools()` (`:78`): enabled and `node` on PATH. `_ready(ctx)` (`:82`): `_tools` + `route` + `script`.
- `source_dir(ctx)` (`:86`): Qlik → `ctx.export_dir`; others → `ctx.input_dir` if it is a non-empty dir.
- `can_summarize(ctx)` (`:94`): `_tools()` and frontend and script and `source_dir` and **no free-text feedback** (a reviewer's change request needs the summarizer).
- `built_by_compiler(work)` (`:101`): `02-summary/bi-summary.json` `generated_by.tool == "bim-compile"` (marker written by compile.mjs:143 `summary.generated_by = { tool: 'bim-compile', route, at }`; an agent rewrite drops it).
- `can_build(ctx)` (`:107`): `_ready(ctx) and built_by_compiler(work)`.
- `_run(ctx, args, emit)` (`:111`) — **exact invocation**:
  `node <agents>/compile/compile.mjs --from <frontend> --to <backend> --run <work_dir> <args…>` with cwd=work_dir, stdin DEVNULL, utf-8, `timeout=600`. If `route()` is None it uses `(frontend(ctx) or "", write_key or "")`. Each stderr line starting `fallback:` is emitted as system "Compiler fallback: …" (compile.mjs:101 prints `fallback: the direct <from> reader failed (…); using the ATA route`). Loads `work/compile-report.json`; non-zero exit → `(False, report, "; ".join(report.summary.errors[:5]) or last 600 chars of stderr/stdout)`; OSError/Timeout → `(False, {}, "<Type>: <e>")`.
- `_write_result(ctx, summary, stats, issues)` (`:133`): writes `run_dir/stage-result.json` (`indent=1`).
- `qvf_data(ctx)` (`:139`): `<export_dir>/data/` if it holds files (written by `qvf.mjs` → `qvfdata.mjs writeDataFiles`).
- `publish_qvf_data(ctx)` (`:145`): copies those files to `data_folder_for(job_name, job_id)` = `~/Documents/BI Migrator data/<sanitised job name or id>` (bim/common.py:36); returns it.
- `summarize(ctx, emit, *, use_model, claude_bin, model, db_connections)` (`:159`) — **BI summary stage args**:
  `--stage summary --app <source_dir>` `[--sources <work>/compile-sources.json]` `[--write-extract]` `[--data-folder <Documents/BI Migrator data/...>]` `[--llm claude --claude-bin <bin> --model <model id>]`.
  - `--sources`: `connections.sources_for_compiler(work, db_connections, auto_default = source != "ql")` (ATA's `{class, server, dbname, …}` map keyed by source connection name or `*`); emits "Warehouse for the source's connections: …".
  - `--write-extract` when `01-read/source-extract.json` doesn't exist.
  - `--data-folder` when `.qvf` data exists (emits "The report will read the data stored in the .qvf, copied to …").
  - `--llm claude …` when the agent is the real Claude (fallback lane for expressions the compiler can't lower; cached per expression).
  Emits "Compiling the BI summary from the export (no agent; Claude only for expressions the compiler can't translate)." After run: `verify.assert_summary(work)` must pass; else emits "The compiler couldn't write a summary that passes its checks (…); falling back." and returns **None**. Success → stats `Tables, Metrics, Pages, Visuals, Exact, Open questions`; issues = blocker gaps; summary text "Compiled in X s (read directly from the <Source> files | read through the ATA converter): …" (from `report.reader.used` = `direct|ata`) incl. `fallback.modelResolved`/`cacheHits`; result stats add `agent: "compile"`, `turns = fallback.calls`, `costUsd = fallback.costUsd`, `seconds`, `stopReason: "success"`, `timingsMs = report.timings_ms`.
- `build(ctx, emit)` (`:210`) — **Semantic model stage**: requires `verify.summary_approved(work)` else fail "02-summary/review.md records no approval; approve the summary at the Pre-check gate first."; emits "Building the <label> from the approved summary (compiler, no agent): model, pages and visuals."; args `--stage write [--connections <work>/connections.json]`. Failure → `"The compiler couldn't build the project: …"` (**no agent fallback** here). Success: stats from `report.write.model` (`tables, measures, relationships, pages, visuals`) + capitalised `report.write.counts`; `stats.agent = "compile"`, turns 0, cost 0.
- `pages(ctx, emit)` (`:240`) — **Visuals and pages stage**: nothing to do; verifies the entry: `report.write.entry` when `report.write.target == write_key`, else (powerbi) first `build/*.pbip`; missing → fail "Nothing was built; re-run Semantic model."; else "Already built with the model by the compiler: N pages, M visuals in <entry>."
- `needs(ctx)` (`:259`): only for Semantic model / Visuals and pages when `can_build`: rows "BIM_Agents compiler" (pass), "Node.js" (`which node`), "Approved BI summary" (review.md), + "The model" (build dir) for Visuals.

**Fallback conditions summary**
| Stage | Compiler used when | Falls back to |
|---|---|---|
| BI summary | not dry run, `BIM_COMPILE` on, node on PATH, frontend for source, `compile.mjs` present, source dir (Qlik export / non-empty upload), **no feedback** | if compile fails or `assert_summary` fails → read agent if needed, then quick summarizer (`bim/summarize.py`, claude only), then `bi-summarizer-agent` |
| Semantic model | `role=="write"` + `can_build` (route+backend file present + summary `generated_by.tool=="bim-compile"`) | none: compile failure = stage failure (re-run; an agent-written summary switches to agent route) |
| Visuals and pages | same | none |
| Validation | never compiled | — |

**Importance 90%** (default route for all 85 covered pairs). Reverse deps: orchestrator, sourcedata (`qvf_data`), tests `test_compiled.py`, `test_compiled_sources.py`, `test_compiled_targets.py`.

### 3.4 `server/bim/pipeline/stages.py` — 106 lines

**Purpose.** Stage catalogue and constants.

- `StageSpec(name, role, goal, produce)` frozen dataclass (`:21`).
- `STAGE_SPECS` (`:30-70`), in order (index+1 is used in run folder names):
  1. `"BI summary"`, role `summarize` — goal: turn `01-read/source-extract.json` into `02-summary/` (bi-summary.json, .md, review.md) following bi-summarizer; reviewer approves at the Pre-check gate; produce: counts, exact/interpreted/unresolved, blocker gaps, open questions.
  2. `"Pre-check"`, role `None` — no agent.
  3. `"Semantic model"`, role `write` — steps 1–4 of the agent definition for the DATA MODEL ONLY: confirm approval, write `03-write-<target>/build-plan.md` for every item, build the model into `03-write-<target>/build/`; no publish.
  4. `"Visuals and pages"`, role `write` — pages and visuals on the existing model; update build-plan statuses.
  5. `"Validation"`, role `write` — steps 6–7: parity checks, evidence in `03-write-<target>/parity/`, `write-report.json` + `.md`; `not_run` with reason when target can't be queried.
  6. `"Publish"`, role `None` — files only.
- `READ_SPEC` (`:72`): `"Read"`, role `read` — extract mode: write `01-read/` (raw/, native/, data/, source-extract.json, read-notes.md); copy logic verbatim.
- `NO_GATE = {"BI summary"}` (`:80`).
- `SPEC_BY_NAME`, `STAGE_NAMES` (`:81-82`).
- `MCP_PLATFORMS` (`:86`): vendor MCP ext id → platforms: `mv1,mv2 → pb`; `mv3 → tb`; `mv4 → ql`; `mv5 → lk`; `mv6 → ts`; `mv7 → om`; `mv10 → qs`; `mv11 → mb`; `mv12 → ms`; `mv13 → ss`; `mv14 → gd`; `mv15 → hx`; `mv16 → do` (mv8/mv9 absent → offered on every route).
- `BUILTIN_UTILITY_NEEDS` (`:94`): `ut1: None` (doctor), `ut2: "bim-verify warehouse checks"`, `ut5: "bim-verify lint tools"`, `ut6: "bim-verify image comparison"`, `ut4: "a DAX formatter"`, `ut9: "the gap escalation tool"`, `ut10: "the evidence ledger"`, `ut11: "the notes writer"`.
- `next_stage(stage)` (`:101`): next name or None (raises ValueError for unknown stage).

Docstring note (`:3-17`) says Pre-check "rebuilds the extract" and Semantic model uses the Modeling MCP in two parts — matches code. **Importance 85%.** Reverse deps: orchestrator, agent, test_agent, api/jobs.py (`STAGE_NAMES`, `next_stage`, `SPEC_BY_NAME`).

### 3.5 `server/bim/pipeline/precheck.py` — 158 lines

**Purpose.** (a) Build the source extract without an agent for a Qlik export; (b) the agent-free **Pre-check** stage.

Constants: `EXTRACT = Path("01-read")/"source-extract.json"` (`:31`); `PBI_CONNECTORS` (`:33`) = {sqlserver, azure-sql, snowflake, postgres, mysql, oracle, databricks, bigquery, redshift, teradata, sap-hana, db2, odbc, oledb, csv, excel, parquet, sharepoint, folder, file, web, synapse, fabric, lakehouse, dataverse, salesforce, odata}; `UNREACHABLE` (`:36`) = {qlik-cloud-files, qlik-cloud-datafiles, qvd, qvx, qlik-inline, inline}.

- `local_possible(source, export)` (`:39`): `source == "ql" and bool(export)`.
- `build_extract(work, export, *, object_id, server)` (`:44`): rmtree+copytree export → `01-read/raw/export`; `read_qlik.extract(raw)` (node shim); `qlik_extract.build(raw, data, object_id, server)`; writes `01-read/native/qlik-ir.json` (indent 1), `01-read/source-extract.json`, `01-read/read-notes.md`; returns `{"extract", "stats"}`.
- `summary_checks(work, target, resolved)` (`:64`): rows:
  - "Summary covers the extract" — `verify.assert_summary` pass/fail, detail first line.
  - No data sources → warn "The summary names no data source…".
  - Per data source (label "Data source <id>"): if resolved entry and type not unreachable/qlik: `complete` → pass with `connections.describe(r)`; `candidates` → warn "pick one on the Connect tab"; else warn "no server or path recorded, and none of your database connections … is a <kind> one". Unreachable/qlik → warn "the data lives inside the source tool…location parameter and a placeholder". Known PBI connector or target ≠ powerbi → pass if a location else warn. Else warn "no Power BI connector is known…ODBC".
  - "Blocking questions answered" — fail when `list_questions(work)` has blocking unanswered (shows first 3).
- `run(ctx, emit, build_needs, dry=False, db_connections=None)` (`:104`):
  1. Local Qlik → emit "Rebuilding the source extract from the export (read-qlik parsers, no agent)." + `build_extract` (ReadError → fail, `agent: "none"`); stats Tables/Calculations/Visuals.
  2. elif no extract and dry → ok "Dry run: no source extract to check…".
  3. elif no extract → fail "There's no source extract. Re-run the BI summary stage, which reads the source first."
  4. else emit "Keeping the source extract the read agent wrote…".
  5. If summary exists → `connections.resolve(work, db_connections)` writes **`work/connections.json`**; emits count.
  6. rows = summary_checks + build needs renamed `Build: <name>`; dry: fail→warn.
  7. Emits gate message "What the build needs: ready to build | missing …" with `{"utility": "precheck", "name": "What the build needs", "when": "During", "ok", "blocking": True, "probes": rows, "skipped": False}`.
  8. stats: `Data sources`, `Need a location` (warn count), `Blocking questions` (0 or the leading number of the detail string). Issues = failed + warned rows. Writes `run_dir/stage-result.json`. Fail → `AgentResult(False, "Not ready to build: N thing(s) to fix first.", {…, "stopReason": "not-ready"}, …)`.

**Note**: Pre-check does **not** record the summary approval itself; approval happens when its gate is approved (API) or automatically in the orchestrator when no gate. **Importance 85%.** Reverse deps: orchestrator.

### 3.6 `server/bim/pipeline/connections.py` — 162 lines

**Purpose.** Resolve every summary data source to real connection details at Pre-check → `<work>/connections.json`; also build ATA's `--sources` map for the compiler frontend.

File format (docstring `:15-17`):
```json
{ "dataSources": { "<id>": { "type","host","port","database","schema","warehouse","httpPath","path","auth",
                              "from","connectionId","connectionName","complete", "candidates"? } },
  "picks": { "<id>|<source connection name>|*": { "connectionId" } | { "host","database",... } },
  "resolvedAt": "YYYY-MM-DDTHH:MM:SSZ" }
```
Constants: `FILE="connections.json"`; `FIELDS=("host","port","database","schema","warehouse","httpPath","path","auth")`; `DB_TYPE_TO_KIND={"SQL Server":"sqlserver","Snowflake":"snowflake","PostgreSQL":"postgres","Oracle":"oracle","Databricks":"databricks"}`; `KIND_ALIASES` (sqlserver/sql server/mssql/azure-sql/azure_sqldb/synapse→sqlserver; snowflake; postgres/postgresql→postgres; oracle; databricks); `PLACEHOLDER={"", "<server>", "server", "<host>", "unknown", "none"}`.

Functions: `kind_of(t)` (`:48`); `_clean(v)` (placeholder → None); `split_host(host)` (`:56`) — BI Migrator stores db host as `"server / database"`; `_from_connection(c)` → `{host, database, auth, connectionId, connectionName}`; `load(work)`; `_save(work, d)`; `pick(work, ds_id, value)` (`:77`) — set/clear a pick (drops None/""), used by `PUT /api/jobs/{id}/connections/{dsId}`; `_ata_conn(fields, kind)` (`:88`) → `{class, server, dbname, schema, warehouse, port, httpPath, folder}` minus empties, None without kind or host/path; `sources_for_compiler(work, db_connections, summary_ids=None, *, auto_default=True)` (`:98`) — picks whose key is **not** a summary data source id (i.e. keyed by source connection name or `*`), from a BI Migrator connection id or typed details; plus `*` = the only db connection when exactly one exists and `auto_default` (False for Qlik). `summary_ids` param is never passed by callers (dead parameter).
`resolve(work, db_connections)` (`:122`) — order per source: (1) pick for its id, or the `*` pick when the source names no host → `from: "your pick"`; (2) else same-type BI Migrator db connections: database name match, or the only one of that type, and only when the source has no host → `from: "your <name> connection"` (the source's own database/schema win); several candidates and no host → `candidates[]`; (3) the summary's own values → `from: "summary"`. `complete = bool(host or path)`; None values dropped; writes file with `resolvedAt`.
`describe(r)` (`:159`): "<type> at host / database / schema; warehouse W; sign-in: A (from)".
**Importance 60%.** Reverse deps: precheck, compiled, api/jobs.py (`load`, `pick`), tests/test_connections.py.

### 3.7 `server/bim/pipeline/datacheck.py` — 194 lines

**Purpose.** Validation of a Power BI build "the way ATA validates one": offline PBIP project check for every Power BI build, and parity number checks computed from the source's own data when the upload carries it (.qvf / .twbx).

Constants: `SCRIPT = <server>/bim_mcp/verify/pbi/datacheck.mjs` (`:37`, `parents[2]`), `TIMEOUT = 300`, `OFFLINE = "parity/offline-check.json"`, `PROJECT = "project-check.json"` (both relative to `03-write-<key>/`), `TOOL_NAMES = {"ql": "Qlik", "tb": "Tableau"}` (`:108`).

- `tolerance(text)` (`:43`): contains "exact" → 0.0; `"N%"` → N/100; default 0.005.
- `_out(ctx)` → `03-write-<write_key>`.
- `applies(ctx)` (`:55`): stage Validation, write_key powerbi, `build/*.SemanticModel/model.bim` exists, node on PATH. (TMDL-only models — including Modeling-MCP part-2 exports — are **not** checked.)
- `_numbers(ctx)` (`:62`): `sourcedata.find(ctx)` when the summary exists.
- `run(ctx, emit)` (`:67`): deletes old `parity/offline-check.json`; emits "Checking the project offline (ATA’s project check)[ and computing every number check from <label> …]."; runs
  `node datacheck.mjs <out>/build <work>/02-summary/bi-summary.json|- <src.folder>|- <tolerance> <.qvf|.twbx|""> <Qlik|Tableau|source>` (timeout 300). JSON parse of stdout. Errors → with source data: `(False, "The offline number check couldn’t run: …")`; without: `(True, "")`. Writes `03-write-powerbi/project-check.json`. No source data: emits counts (failures listed, "not stopping the migration: the data is read from the warehouse…"), returns ok. With data: writes `parity/offline-check.json` `{tolerance, data, kind, label, run_at, checks}`; emits match/differ/need-Desktop counts; any failed project check → `(False, "The offline project check found problems Power BI would trip over: …")`.
- `prompt_lines(ctx)` (`:111`): tells the Validation agent to copy offline results into `write-report.json` parity entries and keep `not_run` only for those marked so.
- `merge(ctx)` (`:122`): after the agent: loads offline + `write-report.json`; per offline check updates/creates report parity entry (`status, expected, actual, diff, note`; removes `reason`), keeps agent-only entries; recomputes `parity_counts`; if no `not_run` remains, removes `next_steps` mentioning `parity-queries.dax`; writes `write-report.json`, `parity/parity-results.json` `{tolerance, run_at, source, checks}`; rewrites `write-report.md` tail section "## Number checks from the <kind> data" with a table. Returns counts.
- `update_stage_result(ctx, counts)` (`:161`): edits `run_dir/stage-result.json` stats (`Parity passed/failed/not run`), replaces parity issues with offline non-pass checks, prefixes the summary line.
- `_offline`, `_counts` (`pass/fail/not_run`), `_show` (dict → "<groups> groups, total <t>"), `_now`.

**Importance 40%** (Power BI + model.bim builds; compiled Power BI backend emits model.bim — see compile backends). Reverse deps: orchestrator, agent (`prompt_lines`), tests/test_datacheck.py.

### 3.8 `server/bim/pipeline/sourcedata.py` — 83 lines

**Purpose.** Locate the source's own data inside an upload and copy it to the migration's data folder.

- `SourceData(folder, kind, label)` (`:31`).
- `find(ctx)` (`:39`): `.qvf` data (`compiled.qvf_data` = `<export>/data/`) → `(".qvf", "the data stored in the .qvf")`; Tableau (`tb`) → `uploads.packaged_data(input_dir)` (`…/packaged-data/`) → `(".twbx", "the data packaged in the .twbx")`.
- `publish(ctx)` (`:50`): copy files to `~/Documents/BI Migrator data/<job name>`.
- `before_stage(ctx, emit)` (`:63`): only stages "BI summary"/"Semantic model" and roles summarize/write/read; skips `.qvf` (compiled route publishes it); copies `.twbx` data and emits (summary stage) "The report will read …, copied to …". Called by orchestrator before every non-dry stage (`orchestrator.py:316-317`).
- `prompt_lines(ctx)` (`:75`): summarize/write roles: data copied to <dest> (first 12 file names); record folder as data source `path`, file name as `physical.table`, build the file connection.
**Importance 30%.**

### 3.9 `server/bim/pipeline/needs.py` — 100 lines

**Purpose.** What a stage needs, checked at stage start only. `PBI_MODELING_MCP = "Power BI Modeling MCP"` (`:22`) — matched by MCP **name**.

Helpers: `_row(name, ok, detail)` (True→pass, None→warn, False→fail); `_node(min_major)` (uses doctor's Node probe; parses major from detail); `_claude(agent_name)` (dry run → pass; else `which("claude")` — **note**: hard-codes `"claude"`, ignores `BIM_CLAUDE_BIN`); `_skill(label, path)`; `_file(label, path, missing)`.

`stage_needs(*, stage, role, local_read, read_key, write_key, agent_name, agents, work, export, blocker, mcp_names)` (`:53`):
| Stage | Rows |
|---|---|
| BI summary | Claude Code; bi-summarizer skill; bi-summarizer-agent; then: extract exists → "Source extract" pass; elif local_read → "Source export", "Something to migrate" (fails with `analysis.json` blocker), Node.js 18+, "read-qlik parsers" (`qdisc.mjs`, `qvs.mjs`); else `read-<key> skill (reads the source first)`, `bi-read-handoff agent` |
| Pre-check | "BI summary" file; "Source export" (pass if local_read) or "Source extract" file; Node.js 18+ if local_read |
| Semantic model / Visuals and pages / Validation | Claude Code; `write-<key> skill`; `bi-write-handoff agent`; "BI summary"; Node.js 22+ (Semantic model, Visuals); "The model" = build dir (not Semantic model); Power BI Semantic model: `Power BI Modeling MCP` offered (else "switch it on and accept its licence in Customize → MCP servers"), `npx` if offered, "Power BI Desktop" (fail if not found) |
| Publish | "The build" dir |

Compiled build stages use `compiled.needs` instead (no Claude Code / MCP / Desktop). **Importance 70%.** Reverse deps: orchestrator.

### 3.10 `server/bim/pipeline/doctor.py` — 114 lines

**Purpose.** Environment doctor (Settings → Check this computer). Only reads versions.

`Probe(name, commands, detail, missing="fail", needed_for="")`. `PROBES` (`:28`):
| Probe | Command(s) | missing |
|---|---|---|
| Ruby and Bundler | `ruby --version` | fail |
| Python 3.11+ | `python|python3|py --version` | fail |
| uv | `uv --version` | warn |
| Node.js 22+ | `node --version` | fail |
| AWS CLI v2 | `aws --version` | warn |
| qlik-cli | `qlik version` | warn |
| corectl | `corectl version` | warn |
| Fabric CLI (fab) | `fab --version` | warn |
| Snowflake CLI | `snow --version` | warn |
| Claude Code CLI | `claude --version` | warn |
`_VERSION = r"\d+\.\d+(?:\.\d+)?"`. `_run(cmd)` — `which`, 8 s timeout; pass if exit 0 else warn. **Note**: version numbers are not compared (Python 3.8 or Node 18 still "pass" — `needs._node` does compare majors).
`_power_bi_desktop()` (`:68`): non-Windows → warn; looks for `%ProgramFiles%\Microsoft Power BI Desktop\bin\PBIDesktop.exe` or `PBIDesktopStore.exe` under `%ProgramFiles%` / `%LOCALAPPDATA%\Microsoft\WindowsApps`.
`_storage(data_dir)`: free GB ≥5 pass, ≥1 warn, else fail.
`run_doctor(data_dir, agent_mode, agents=None)` (`:86`): probes in a ThreadPool(8); Power BI Desktop inserted at index 4; + Storage space; + `_skills(agents)` ("Migration skills": counts `read/read-*`, `write/write-*` with SKILL.md, `bi-summarizer/SKILL.md`, 3 agent files `bi-read-handoff`, `bi-summarizer-agent`, `bi-write-handoff`); + "Migration agent" (pass if `claude`).
Reverse deps: api/system.py:33, api/jobs.py:336-361 (connect tab "machine"), needs.py (PROBES, `_probe`, `_power_bi_desktop`), orchestrator `_doctor_gate` (dead). **Importance 45%.**

### 3.11 `server/bim/pipeline/chatbot.py` — 134 lines

**Purpose.** "Ask for changes": per-migration chatbot answering with Claude Code read-only; change requests are not applied (they become feedback on the next re-run).

- `TIMEOUT = 240` (`:31`).
- `_live_facts(work)` (`:34`): approval status (review.md), questions (count, answered incl. app answers, blocking open), Desktop marker.
- `_prompt(job, run, history, question, work)` (`:55`): identity line with route; stage/attempt/status/result; "Live state … (this is the truth; the files can lag behind it)": current stage & status (+error[:300]), last 8 stage runs; live facts; files to read (`01-read/source-extract.json`, `read-notes.md`, `02-summary/bi-summary.json/.md`, `review.md`, `03-write-<tgt>/build-plan.md`, `write-report.json`); rules (plain short answers; can't change anything — say what would change and that it applies on Re-run stage / Re-run from here; never guess numbers; never show credentials); last 10 history turns ("Person"/"You"); question; "Reply with the answer only."
- `_answer(app, job_id, run_id, question)` (`:90`): history = all `user`/`assistant` StageMessages across the job's runs ordered by id, **minus the last one** (the just-stored question); model `MODELS[settings.test_model]` (default "Claude Sonnet 5.5"); dry-run agent → canned "The chat needs the real agent…"; no CLI → "Claude Code isn’t installed…". Command (exact):
  `<exe> -p --output-format json --model <id> --max-turns 12 --permission-mode default --add-dir <work> --allowedTools Read Glob Grep --disallowedTools Bash Write Edit PowerShell WebFetch WebSearch` with prompt on stdin, cwd=work, timeout 240 → "That took too long to answer. Try a narrower question."; parses `result`; empty → "I couldn’t answer that just now…".
- `answer_async(app, job_id, run_id, question)` (`:124`): daemon thread `bim-chat-<job>`; exceptions → "Something went wrong answering (…)"; stores `StageMessage(role="assistant", text[:20000])`.
Reverse deps: api/jobs.py:585 (`POST /api/jobs/{id}/ask`). **Importance 25%.**

### 3.12 `server/bim/pipeline/test_agent.py` — 243 lines

**Purpose.** The test agent: runs one test definition (kind Data | Look | Security | Behaviour, tolerance) against migrations via Claude Code; writes `result.json`.

- `KIND_HINT` (`:47`): per-kind how-to (Data: query both sides under same filters within tolerance; Look: Playwright screenshots & similarity vs tolerance; Security: RLS as the named user/role; Behaviour: interactions).
- `target_jobs(db, t, only)` (`:58`): `t.job_id` → that job; `only` → that job; `t.applies_to` list → those; else all jobs with status in (`published`, `waiting`, `failed`).
- `_signin(db, secrets, cid)` (`:70`): `signin_env.env_for(...)` for a connection.
- `_mcp(db, secrets, job, work)` (`:77`): enabled MCP exts with `"Test agent" in used_by`, not Planned, platform filter by route tools (no role filter), real endpoint, EULA accepted; built-in `bim-mcp …` → `argv=[python, -m, bim_mcp, …]`, `plain_env = {"BIM_WORK_ROOT": work, "BIM_TARGET": writeKey}` (no `BIM_INPUT_ROOT`/`BIM_AGENTS_DIR`/`BIM_SOURCE`).
- `_prompt(t, job, work, out, signins, s)` (`:102`): test name/kind/check, tolerance, settings tolerance & look-alike, kind hint, read-only run folder, evidence folder, sign-in env var names per side, MCP note, read-only rules, error-not-guess rule, data access per `agent_sees`, result contract `result.json` = `{"status": "pass"|"fail"|"error", "summary", "evidence": [{"what","expected","actual","ok","file"}]}`.
- `class TestRunner` (`:140`, `__test__ = False` to keep pytest from collecting it): `__init__(sessions, config, secrets, agent_name)` (main.py:45). `start(test_id, only_job=None)` (`:146`) → creates `TestRun(status="queued")` per job, starts thread `bim-test-<rid>` each (**no concurrency limit / not using the run queue**); `KeyError` for unknown test (api/tests.py:120). `_run_safe` → `_run` with crash → `_finish(rid, "error", "Internal error: …")`.
  `_run(rid)` (`:169`): status running; `work = runs/<job>/work`; evidence `out = runs/<job>/tests/<test id>-<rid>`; sign-ins for source and target connections; dry-run agent → error "Tests need the real agent: … (BIM_AGENT=claude)."; no CLI → error. Writes `out/mcp.json`. Command (exact):
  `<exe> -p --output-format stream-json --verbose --mcp-config <out>/mcp.json --strict-mcp-config --model <MODELS[test_model]> --max-turns <settings.max_turns> --permission-mode acceptEdits --add-dir <work> --add-dir <out> --allowedTools mcp__<keys>… Read Write Glob Grep Bash(node:*)…Bash(unzip:*) --disallowedTools <DENIED…> Edit`
  env = os.environ + secret env + source env + target env; cwd = out; stderr DEVNULL; masks secrets ≥6 chars in `out/transcript.jsonl`; keeps last `result` event; checks `config.stage_timeout` **only when a stdout line arrives** (a silent hung process is never killed). Reads `out/result.json`; status must be pass/fail/error else error; summary = result summary or CLI result[:500] or "The test agent didn’t write a result.".
  `_finish(rid, status, summary, evidence, stats)` (`:229`): `TestRun.result = {summary, evidence[:200], costUsd, turns, seconds}`; `TestDefinition.last = {pass, fail, error, at}` from the latest result per job; `job.tests_total/tests_passed` from latest pass/fail per test; activity log "ran the test “<name>”: <status>".
**Importance 20%.** Reverse deps: bim/main.py, api/tests.py.

### 3.13 `server/bim/pipeline/__init__.py` — 0 lines (empty package marker).


### 3.14 `server/bim_mcp/__init__.py` (1) and `__main__.py` (34)
`__init__.py`: docstring only ("bim-read and bim-verify are built; bim-write is planned" — stale: bim-app is also built).
`__main__.py`: `BUILT = {"read", "verify", "app"}`, `PLANNED = {"write"}`. `main()` dispatches `sys.argv[1]`: `verify` → `verify.server.main()`; `read` → `read.server.main()`; `app` → `app.server.main()`; `write` → stderr "bim-write isn't built yet. Built: app, read, verify." exit 2; else usage "python -m bim_mcp read|verify|app" exit 2. Started by orchestrator/test_agent/assistant/mcp_check as `[sys.executable, "-m", "bim_mcp", <name>]` for Extension endpoints `bim-mcp <name>`.

### 3.15 `server/bim_mcp/paths.py` — 62 lines
`PROJECT = <bi-migrator_1>` (`parent.parent.parent` of this file). `AGENT_FILES = {"read": "bi-read-handoff", "summarize": "bi-summarizer-agent", "write": "bi-write-handoff", "orchestrate": "bi-migration-orchestrator"}` (`orchestrate` unused by code here).
- `agents_dir()` (`:25`): env `BIM_AGENTS_DIR` (expanduser+resolve) else `PROJECT/BIM_Agents`; valid only if `capability-matrix.json` exists, else None.
- `_skill(rel, root)` → folder with `SKILL.md`; `read_skill(key)` → `read/read-<key>`; `write_skill(key)` → `write/write-<key>`; `summarizer()` → `bi-summarizer`; `agent_file(role)` → `agents/<AGENT_FILES[role]>.md`; `contract(name)` → `contracts/<name>`.
Reverse deps: bim/config.py, bim/platforms.py, orchestrator, needs, qlik.py, verify/core.py, tests. **Importance 80%.**

### 3.16 `server/bim_mcp/app/server.py` — 228 lines (MCP server **bim-app**)
Purpose: BI Migrator's own actions for the Assistant + Claude Code's permission gate. Env: `BIM_API_URL` (default `http://127.0.0.1:8765`), `BIM_CHAT_ID`. `WAIT = 15*60` s. Annotations `READ_ONLY` / `ACTION`. Uses `mcp.server.mcpserver.MCPServer` (mcp ≥ 2.3 API).
`_api(method, path, body=None, timeout=60)` (`:47`): urllib to `<base>/api<path>` with headers `X-BIM-Client: assistant`, JSON; HTTPError → `ToolError("BI Migrator said no (<code>): <detail>")`; OSError → `ToolError("BI Migrator's backend didn't answer: …")`. `_job_brief` keeps `id,name,from,to,status,state,stage,currentStage,error,runMode,updatedAt,projectId`.

| Tool | Params | Calls | Returns |
|---|---|---|---|
| `list_migrations` (RO) | — | GET `/jobs` | list of briefs |
| `get_migration` (RO) | job_id | GET `/jobs/{id}` | brief + stages[stage,attempt,status,summary,costUsd,startedAt,finishedAt] |
| `get_questions` (RO) | job_id | GET `/jobs/{id}/questions` | open, blockingOpen, questions[id,question,blocking,answer,options[id,label,recommended,needsText]] |
| `list_connections` (RO) | — | GET `/data-sources` | id,name,tool,kind,host,auth,state,stateText,checkedAt |
| `start_migration` | job_id | POST `/jobs/{id}/start` | brief |
| `stop_migration` | job_id | POST `/jobs/{id}/cancel` | brief |
| `rerun_from` | job_id, stage, note=None | POST `/jobs/{id}/rerun-from` {stage, reason} | brief |
| `restart_migration` | job_id | POST `/jobs/{id}/restart` | brief |
| `answer_question` | job_id, question_id, option_id=None, answer=None | PUT `/jobs/{id}/questions/{qid}` {answer, optionId} (timeout 600); neither given → ToolError | API JSON |
| `answer_recommended` | job_id | POST `/jobs/{id}/questions/recommended` (600) | answered, open, blockingOpen |
| `approve_stage` | job_id | POST `/jobs/{id}/approve` | brief |
| `read_source_again` | job_id | POST `/jobs/{id}/source/fetch` | API JSON |
| `test_connection` | connection_id | POST `/data-sources/{id}/check` (120) | id,name,state,stateText,checks |
| `approve` | tool_name, input, tool_use_id=None | permission prompt tool | JSON string `{"behavior":"allow","updatedInput":…}` or `{"behavior":"deny","message":…}` |

`is_read(tool_name, input)` (`:179`): non-`mcp__` tools → False; tool part matches `_READ_NAME` (`^(get|list|search|read|fetch|lookup|find|query|describe|show|view|check|count|explain|atlassianUserInfo|git_(status|diff|log|show|blame|reflog|changelog_analyze|wrapup_instructions|set_working_dir|clear_working_dir|fetch))`, case-insensitive) → True; `git_*` with mode/operation/action/command in `{list, show, get, status}` → True.
`approve` (`:198`): calling approve itself → deny; reads → allow; no `BIM_CHAT_ID` → deny; POST `/assistant/chats/{chat}/approvals` {tool, input, toolUseId}; polls GET `…/approvals/{id}` every 1 s (2 s extra after an error) for 15 min: `approved` → allow, `rejected` → deny with note "Don't try this again"; timeout → deny. Used by bim/assistant.py with `--permission-prompt-tool mcp__bim-app__approve`. Security note: prefix-based read heuristic (`check…`, `fetch…`) could let a vendor tool with a read-sounding name but side effects pass without approval.

### 3.17 `server/bim_mcp/read/core.py` — 115 lines
`READERS = {"ql": {"name": "Qlik Sense", "input": "the app’s .qvf file, or a .zip of a `qlik app unbuild` or `corectl unbuild` folder (or an ATA discovery folder)"}}`. Limits: `MAX_ZIP_BYTES = 200 MiB`, `MAX_UNZIPPED_BYTES = 1 GiB`, `MAX_FILES = 20_000`. `ReadError`.
- `supported(tool)` → tool in READERS (only `ql`).
- `check_inside(path, root)` (`:31`): resolve; must equal or be inside root else `ValueError("folder must be inside …")`.
- `unpack_upload(data, dest, name=None, tool="ql")` (`:40`): Qlik: zip magic `PK\x03\x04` or name not `.qvf` → `unpack_zip`; else stored as-is. Other tools: `.zip` or no name → unzip; name not in `uploads.UPLOADS[tool].accept` → ReadError with hint. Size check 200 MB; rmtree dest; writes `dest/<basename or app.qvf>`; returns 1.
- `unpack_zip(data, dest)` (`:63`): zip-slip protection (absolute, `..`, drive colon), symlink entries refused (`external_attr` S_IFLNK), file-count and 1 GB uncompressed caps (declared sizes), re-check resolved target inside root; returns entry count.
- `analyse_input(tool, input_dir, target, read_from)` (`:101`): only `ql`; `qlik.find_export` or first `.qvf` → `qlik.unbuild_qvf`; none → ReadError "No Qlik app found…"; returns `qlik.analyse(qlik.extract(folder), target, read_from)`.
Reverse deps: api/jobs.py (`unpack_upload`, `analyse_input`, `supported`), read/server.py, uploads.py, tests/test_read.py.

### 3.18 `server/bim_mcp/read/qlik.py` — 334 lines
Constants: `HERE = read/qlik/`, `SHIM = read_qlik.mjs`, `QVF_SHIM = qvf_unbuild.mjs`, `TARGET_NAMES = {pb: Power BI, tb: Tableau, qs: Amazon QuickSight, st: Streamlit, om: Omni}`.
- `looks_like_export(folder)`: any of `corectl.yml`, `objects`, `charts.json`, `layout.json`. `find_export(root)`: root, then `*`, then `*/*` (sorted). `find_qvfs(root)`: `.qvf` at depths 1–3.
- `unbuild_qvf(qvf, timeout=120)` (`:61`): `node qvf_unbuild.mjs <qvf> <qvf without suffix>` (rmtree existing); JSON stdout; `error` → ReadError.
- `skill_lib()` (`:83`): `BIM_Agents/read/read-qlik/scripts/lib` with `qdisc.mjs` and `qvs.mjs`.
- `extract(folder, timeout=120)` (`:90`): `node read_qlik.mjs <folder> <lib>` → `{"ir", "script"}`; errors → ReadError (no node, no skill, timeout, bad JSON, `error`).
- Rubric: `EXPR_RULES` (Set analysis/manual `\{\s*[$1]?\s*<`; Binning Class manual; TOTAL manual; Aggr, Dual, Selection functions, Range functions, Inter-record functions unhandled; Rank manual), `FLAG = {"Set analysis": "SET", "Aggr": "AGGR"}`, `AUTO_VIZ` (barchart, linechart, combochart, piechart, kpi, table, pivot-table, scatterplot, gauge, text-image, filterpane, listbox, treemap, auto-chart, sn-table, sn-pivot-table), `MANUAL_VIZ` (mekko, funnel, sankey, map, boxplot, waterfallchart, distributionplot, histogram, bulletchart, container, action-button with suggested Power BI options), `SKIP_VIZ` (singlepublic, sheet, story, bookmark). Anything else = extension (unhandled, `EXTENSION`).
- `analyse(data, target="pb", read_from="App export")` (`:176`): `cost = 10·unhandled + 3·manual`; `value = 10·(charts + masterMeasures/4)`; `rank = value/(1+cost)`; tag `needs-gap-scout` (any unhandled) / `migrate-first` (rank≥20 and no manual) / `easy-win` (≥10) / `moderate`; level Low (<20) / Medium (<80) / High; `score = min(100, cost)`. Output keys: `source:"qlik", app, format, readAt, inventory[Sheets, Objects, Tables, Fields, Master measures, Master dimensions, Variables, Data connections], complexity{level, score, cost, value, rank, tag, buckets{auto,manual,unhandled}, drivers}, facts, preChecks (Section access, Load script gaps/warnings, Chart settings unmapped, Row counts for unbuild, Data connections, Expressions), noEquivalent, tables, measures, variables, script[:200000], scriptLines, connections, scopeItems (ids `tb:<name>`, `ms:<id>`, `sheet:<id>`, `obj:<id>`, `sec:section-access`), scopeCategories`. Note pre-check todo text hard-codes "Power Query" even for non-PBI targets.
Reverse deps: core.py, read/server.py, orchestrator (`find_export`), precheck, needs, api/jobs.py. **Importance 75%.**

### 3.19 `server/bim_mcp/read/qlik_cloud.py` — 314 lines
Fetches a Qlik Cloud app into an unbuild folder. `TIMEOUT = 60`. `FetchError`. Uses `websockets` (comes with `uvicorn[standard]`).
- `_Engine(ws)`: JSON-RPC 2.0 `call(handle, method, params)` (ignores messages with other ids, e.g. OnConnected; error → FetchError), `handle()` returns `qReturn.qHandle`.
- `_list(...)`: CreateSessionObject + GetLayout → `qItems`.
- `_fetch(base, api_key, app_id, dest)` (`:65`): `wss://<host>/app/<app_id>/identity/bim-read-<12 hex>` with `Authorization: Bearer <key>`, `max_size 64 MiB`; 401/403 → "Qlik Cloud refused the API key…". Calls `OpenDoc {qDocName, qNoData: true}`, `GetAppProperties`, `GetScript`, `GetConnections`, VariableList, MeasureList+GetMeasure+GetProperties, DimensionList+GetDimension+GetProperties, SheetList+GetObject+`GetFullPropertyTree`. Writes `app-properties.json`, `script.qvs`, `connections.yml` (strings masked), `data-references.json` ({connections, loads, note}), `variables.json`, `measures.json`, `dimensions.json`, `objects/<sheet>.json`, `corectl.yml`.
- `_get` REST; `_model()` → `/api/v1/apps/<id>/data/metadata` (tables/fields names, types from tags `$timestamp/$date/$integer/$numeric/$text`, hidden, key, loose, sectionAccess, directQuery) and `/data/lineage` (masked). Errors swallowed.
- `nothing_to_migrate(...)` (`:191`): no LOAD/SELECT/CONNECT etc. in script, no master items, no bound objects (`qHyperCubeDef|qListObjectDef|qFieldDefs`), no model tables → blocker message.
- `mask_secrets(conn)` (`:204`): `pwd|password|passwd|secret|token|apikey|api_key|accountkey|sharedaccesskey|privatekey|private_key_passphrase = …` → `***`.
- `data_references(script)` (`:214`): LIB CONNECT targets, `lib://` FROM files, `SQL SELECT … FROM` tables, de-duplicated.
- `fetch_app(tenant_url, api_key, app_id, dest)` (`:227`): https only; `asyncio.run(wait_for(_fetch, 300 s))`; writes `data-model.json`, `lineage.json`, `bim-fetch.json` ({from, complete: true, note, lastReload, nothingToMigrate}); returns counts + `nothingToMigrate`, `modelTables`.
- `file_codepages(script)` (`:261`): `lib://…` → codepage (explicit `codepage is N`, `utf8`→65001, `ansi`→1252, default 65001). `_CODEC` map 28591/28592/65001/1252/1250/850.
- `_download(...)` / `download_datafiles(tenant_url, api_key, files, dest)` (`:305`): opens `wss://<host>/app/SessionApp_<hex>` (temporary session app, nothing saved), `SetScript` with `T<i>: LOAD RecNo() as R<i>, @1:n as L<i> FROM [<lib>] (fix, codepage is <cp>, no labels);`, `DoReload`, then pages each file's lines via hypercube (5000 rows/page) and writes the bytes in the original codepage with CRLF; timeout 600 s.
Reverse deps: api/jobs.py:232-247 (fetch on job create / `source/fetch`), api/jobs.py:944-963 (download data files action). Security: API key only to the tenant host over wss/https.

### 3.20 `server/bim_mcp/read/qlik_extract.py` — 368 lines
`build(export, data, *, object_id=None, server=None) -> (extract, notes_md, stats)` builds `source-extract.json` v`1.0` without an agent from the read-qlik IR + export side files (`bim-fetch.json`, `data-references.json`, `data-model.json`, `lineage.json`, `app-properties.json`).
Constants: `DEFAULT_VARS` (Qlik format/locale SET variables → parameters of type "format setting"), `FILE_KINDS = {csv, qvd, qvx, excel}`, `NATIVE_KEEP` (action-button, qlik-variable-input, sn-layout-container, container, sn-text, text-image, sn-shape, sn-tabbed-container, variable — raw properties kept), `NATIVE_LIMIT = 6000` chars, driver detection `_DRIVERS` (sqlserver, snowflake, postgres, mysql, oracle, databricks/spark, bigquery/google, redshift, teradata, sap-hana, db2, azure-sql).
- `parse_connection(name, qtype, conn)` (`:57`): key=value pairs (ignores `***`), type by driver, else `qlik-cloud-files` for folder/datafiles, fields host/port/database/schema/warehouse/auth; note for Qlik Cloud files.
- Sections: connections (refs + IR + per table source + lineage `lib://`), tables (script tables: columns with `source_name`, type from model, expression; `source_kind`, `connection`, `physical` sql {database, schema, table}|{sql} or file {table: path}; `format`, `where`, `sources`, LOAD * note; or reload-model tables when script hidden + unsupported entry), relationships (Qlik associations on shared field names, `cardinality: unknown`, `join_type: association`; synthetic-key note when >2 tables), calculations (master measures `measure`, master dims `group|row|alias`, chart measures `<oid>.m<i>`, calculated dims `<oid>.d<i>`, language `qlik-expr`), parameters (variables), pages (sheets by rank with visuals: bindings, filters, sort, format, grid position `units: grid cells (CxR)`, parent/children, native, autochart `rendered_as`), filters (list boxes → page scope; chart value filters → visual scope), interactions (action buttons), security (Section access), unsupported (orphans, script gaps, unrecognised sources, non-value chart filters).
- stats `Tables, Calculations, Pages, Visuals, Filters, Not extracted`; read-notes markdown.
Reverse deps: precheck.build_extract. **Importance 60%.**

### 3.21 `server/bim_mcp/read/server.py` — 108 lines (MCP server **bim-read**)
Env: `BIM_INPUT_ROOT` (reads stay inside; default folder), `BIM_WORK_ROOT` (save target). `_folder(folder)`: needs folder or root; `check_inside`; `qlik.find_export` else ToolError.
| Tool | Params | Returns |
|---|---|---|
| `list_readers` (RO) | — | `core.READERS` |
| `qlik_assess` (RO) | folder=None, target="pb" | analyse subset: app, format, inventory, complexity, preChecks, noEquivalent, connections |
| `qlik_inventory` (RO) | folder=None | `scopeItems` |
| `qlik_load_script` (RO) | folder=None | script: tables, mappings, variables, sectionAccess, connections, gaps, warnings |
| `qlik_extract` (readOnlyHint False, idempotent) | folder=None, save=True | summary {app, format, sheets, objects, masterMeasures, tables}; save & `BIM_WORK_ROOT` → writes `<WORK>/01-read/native/qlik-ir.json`, adds `saved`; `save=False` → adds full `data` |
Note: `_folder` doesn't handle `.qvf` uploads (no unbuild) — it relies on the Analysis having already unbuilt the `.qvf` beside it. Offered only to the read role.

### 3.22 `server/bim_mcp/read/uploads.py` — 178 lines
`UPLOADS` per source id with `accept`/`hint`/`help` (ql `.qvf,.zip`; tb `.twb,.twbx,.tds,.tdsx,.zip`; pb `.pbit,.bim,.json,.zip`; lk `.lkml,.lookml,.zip`; ts `.tml,.yaml,.yml,.json,.zip`; om `.view,.topic,.yaml,.yml,.json,.zip`; md `.json,.csv,.zip`; hx `.yaml,.yml,.csv,.zip`; mb, do, qs, gd, ms, sf `.json,.zip`; st `.py,.toml,.zip`; ss `.json,.dash,.smodel,.zip`; cg `.xml,.json,.zip`). Mirrored by `web/src/app/core/source-uploads.ts`. `DATA_FILES = {.csv,.txt,.tsv,.tab,.xlsx,.xls,.json}`, `PACKAGED_DATA = "packaged-data"`, `NOTES = "upload.json"` (written in `runs/<job>/`, i.e. `root.parent`).
- `known`, `accepts`, `_files` (skip `__MACOSX`).
- `check(tool, root)`: tb needs a workbook/datasource; pb needs `.pbit/.bim/report-bundle.json`, a `.SemanticModel`/`.Report` folder, or any `.json`; `.pbix` only → refused ("its model is binary").
- `prepare(tool, root)`: `.twbx/.tdsx` → unzip to `<stem>/`, gather data files into `<stem>/packaged-data/`, note `.hyper/.tde` extracts; `.pbit` → unzip, decode `DataModelSchema` (UTF-16) → `model.bim`, `Report/Layout` → `report-layout.json`.
- `packaged_data(root)`, `describe(tool, root, name)` (check+prepare+writes `upload.json` {upload, files[:200], fileCount, notes, input, accept, help, packagedData}), `described(root)`, `forget(root)`.
Reverse deps: core, api/jobs.py, agent.build_prompt, sourcedata.

### 3.23 `read/qlik/*.mjs`
- `read_qlik.mjs` (31): `node read_qlik.mjs <export> <lib>`; dynamic-imports `qdisc.mjs` (`readQlikApp(dir)`) and `qvs.mjs` (`parseScript`) from the BIM_Agents skill; strips `sig` from tables, converts connections Set → array; prints `{ir, script}` or `{error}` exit 1.
- `qvf_unbuild.mjs` (20): `node qvf_unbuild.mjs <file.qvf> <out>` → prints `qvfToUnbuild` result or `{error}`. Comments: `qvf.mjs`/`qvfdata.mjs` are byte-identical copies of ATA's `app/lib` files.
- `qvf.mjs` (122): `qvfBlocks(buf)` scans for zlib headers `0x78 {01,5e,9c,da}`, inflates 96-byte heads, keeps blocks starting `{` that parse as JSON. `qvfToUnbuild(qvfPath, outDir)`: by block type (`qMetaData.qType`/`qInfo.qType`/script/app); throws user-facing error if no script and no sheets (encrypted?); writes `app-properties.json`, `script.qvs` (geo lookups dropped), `connections.yml` (types from LoadModel `connectionMetaDataModels` + `lib://` names, `connectionstring: redacted`), `dimensions.json`, `measures.json`, `variables.json` (non-script, non-reserved), `objects/<id>.json` for sheets and master objects, `data/` via `writeDataFiles`, `corectl.yml`. Returns `{title, sheets, dimensions, measures, variables, connections, dataFolder, notes}`. `unpackQvfs(dir, log)` — unused by BI Migrator (ATA entry).
- `qvfdata.mjs` (226): `streams(buf)` (inflate all zlib streams), `readList(b)` (value list: 4 zero bytes, uint32 count, typed entries 01 int32 / 02 float64 / 04 text / 05 text+int32 / 06 text+float64; text length byte, 0xff → uint32), `qvfTables(buf)` (fields, table names, row counts, field counts, field numbers, symbol tables, bit-packed indexes LSB-first `ceil(log2 n)` bits; returns null if anything doesn't line up), `dateText(serial)` (Excel epoch 1899-12-30), `loadStatement(script, name)` (field order, CROSSTABLE, delimiter, `unicode` → utf16le), `writeDataFiles(...)` (only tables loaded FROM a plain `lib://…/<file>.csv|.txt`, no path separators; dates as ISO; CROSSTABLE pivoted back; UTF-16 with BOM where `unicode`; notes), `dropGeoLookups(script, notes)` (removes Data Manager `__countryAliasesBase` etc., APPLYMAP `_GeoInfo`, TAG FIELD, DROP TABLES). Notes text still says "point Portage at the data source" (old product name).

### 3.24 `server/bim_mcp/verify/core.py` — 472 lines
Constants: `DECISIONS = ("accepted", "fixed-by-hand", "deferred", "recreated")`, `SIGNOFF_KINDS = ("gaps", "parity")`, `EXTRACT = "01-read/source-extract.json"`, `SUMMARY = "02-summary/bi-summary.json"`, `REVIEW = "02-summary/review.md"`, `APPROVED` regex (multiline, case-insensitive: optional bullet, optional `**`, `status|decision`, `:`, optional `**`, `approved`). Same rule is mirrored in `BIM_Agents/compile/compile.mjs:168`.
`GateResult(ok, lines, skipped=False, data={})` with `summary` (first line) and `as_dict()`. Helpers `skip`, `_fail` (`[FAIL] …`), `_pass` (`[PASS] …`), `load_json`, `write_dir(work, target)` → `03-write-<target>`, `check_work(work, root)` (must be inside root), `has_outputs`, `schema_errors(doc, schema_name, limit=8)` (jsonschema from `BIM_Agents/contracts/<schema>`; silently [] when no contract or no jsonschema), `_strings`, `_ids`, `extract_ids` (tables, calculations, parameters, filters, pages, visuals), `summary_items` (tables, calculated_fields, metrics, parameters, filters, interactions, security, visuals).

**Gates (exact pass conditions):**
| Gate id | Function | Passes when |
|---|---|---|
| ut12 extract | `assert_extract(work)` (`:154`) | file exists, valid JSON dict, no `source-extract.schema.json` errors, ≥1 table. Missing `read-notes.md` → `[WARN]` only. data: tables, calculations, pages, visuals, unsupported |
| ut3 summary | `assert_summary(work)` (`:178`) | file exists & dict; no `bi-summary.schema.json` errors; `bi-summary.md` and `review.md` exist; every extract id appears as a string (or substring of the joined strings) in the summary; every `confidence == "unresolved"` calculated_field/metric has a gap whose `item` equals its id or name. No parity_checks → `[WARN]`. data: tables, metrics, calculatedFields, pages, visuals, parityChecks, gaps, blockers, openQuestions (blocking & unanswered), lost, exact/interpreted/unresolved |
| ut13 plan | `assert_plan(work, target)` (`:263`) | `build-plan.md` exists, contains every summary item id as text, and `build/` has ≥1 file |
| (MCP only) report | `assert_report(work, target)` (`:289`) | `write-report.json` exists and `items[].id` covers every summary item |
| ut7 parity | `assert_parity(work, target, skip_not_run)` (`:385`) | report exists and has ≥1 parity result; every non-PASS result has a valid sign-off (`decision` in DECISIONS + non-empty `reason` + `by`); with `skip_not_run` (Settings `parity_not_run == "skip"`, default) NOT RUN results without sign-off are "skipped" (pass). data: total, pass, open, skipped, notRun |
| ut8 gaps | `assert_gaps_reviewed(work, target)` (`:410`) | every gap (summary `S-<slug>` + write report `W-<slug>`, duplicates `-2`, `-3`) has a valid sign-off. Non-blocking when Settings gaps_review == "list" (default) |

Approval & review: `summary_approved(work)`; `record_approval(work, by, note)` (`:237`) — requires summary; replaces `Status: **AWAITING REVIEW**` with `Status: **APPROVED** (<ts>, see Approval below)`, appends `## Approval (<ts>)` with `- **Status:** approved`, By, Where "BI Migrator, Pre-check gate", Note; `record_feedback(work, by, note)` appends `## Changes requested`.
Sign-off: `signoff_path` → `work/signoff.json` (`{"_how": …, "gaps": {id: {what, decision, reason, by, at}}, "parity": {...}}`); `list_gaps` (id, kind, stage summary|write, field, detail, suggestion, severity, security flag by keywords security/row-level/row level/rls, signoff); `list_parity` (id slug, verdict PASS/FAIL/NOT RUN, title from summary english, detail reason|note|diff, signoff); `sign_off(work, target, kind, item_id, decision, reason, by)` (validates; KeyError for unknown id; API only — `PUT /api/jobs/{id}/signoff`).
Files: `READABLE = {"read-notes": "01-read/read-notes.md", "summary": "02-summary/bi-summary.md", "review": REVIEW}`; `read_report(work, name, target, limit=20000)` (+ `build-plan`, `write-report` `.md` with target); `output_files(work, target)` (target folder + `02-summary/` + `signoff.json`; used by `GET /output` zip); `dumps`.
Reverse deps: orchestrator, compiled, precheck, connections, datacheck, chatbot, api/jobs.py, bim/questions.py, bim/results.py, bim/summarize.py, verify/server.py, BIM_Agents compile tests (via python -c). **Importance 95%.**

### 3.25 `server/bim_mcp/verify/server.py` — 115 lines (MCP server **bim-verify**)
Env: `BIM_WORK_ROOT` (default work + containment), `BIM_TARGET` (default target), `BIM_AGENTS_DIR` (read by `paths.agents_dir` for contracts). All tools READ_ONLY; refusals are ToolErrors.
| Tool | Params | Returns |
|---|---|---|
| `check_extract` | work=None | GateResult dict |
| `check_summary` | work=None | GateResult dict |
| `summary_approved` | work=None | bool |
| `check_plan` | work=None, target=None | GateResult dict |
| `check_report` | work=None, target=None | GateResult dict |
| `check_parity` | work=None, target=None | GateResult dict (`skip_not_run` always False here — stricter than the backend gate) |
| `list_gaps` | work=None, target=None | list (target optional) |
| `list_parity_results` | work=None, target=None | list |
| `read_report` | work=None, name="summary", target=None | str |
No sign-off/approval tool by design.

### 3.26 `server/bim_mcp/verify/pbi/pbipcheck.mjs` — 190 lines
ATA's offline PBIP check (byte-identical copy of `ATA/app/lib/pbipcheck.mjs`). Exports `parseCsv(text, delim)` and `checkPbip(pbipDir)`: (1) files — every `.json/.pbir/.pbism/.pbip/.platform/.bim` parses; (2) needs `<X>.SemanticModel/model.bim` (TMDL → fail "a TMDL model isn’t checked yet", returns early); per table first partition: calculated → info; M error step → fail; non-file source → info "checked when it’s refreshed"; `Csv.Document(File.Contents("<path>"))` → file exists, header covers mapped columns, number/Int64 typed columns convert per culture (EU cultures swap separators); (3) visuals — every `Entity`/`Property` ref in `*.Report/**/visual.json` exists as column or measure; (4) simple measures (SUM/COUNT/COUNTA/COUNTROWS/DISTINCTCOUNT/DISTINCTCOUNTNOBLANK/AVERAGE/MIN/MAX) computed from data. Returns `{at, ok, pass, fail, checks[{group,name,status pass|fail|info,detail}], measures}`.

### 3.27 `server/bim_mcp/verify/pbi/datacheck.mjs` — 345 lines
CLI: `node datacheck.mjs <build> <bi-summary.json|-> <data folder|-> [tolerance] [.qvf|.twbx] [source name]` → `{project, checks}` or `{error}`. `-` for summary or data → project check only.
- `Target` (Power BI side, from `model.bim`): measures `SUM|COUNT|COUNTA|COUNTROWS|DISTINCTCOUNT|DISTINCTCOUNTNOBLANK|AVERAGE|MIN|MAX(table[col])` evaluated over the CSV its M partition reads; measure lookup by `metric` name or `"<metric> (measure)"`; calculated columns followed for pass-through refs and `YEAR/MONTH/FORMAT(…,"MMM")` (optionally wrapped in `IF(ISBLANK…)`).
- `Source` (summary side over source data): metric formula `SUM|COUNT|COUNT_DISTINCT|AVG|AVERAGE|MIN|MAX([DISTINCT] ${table.col})` over `<data>/<basename(table.physical.table)>` with data source `connection.delimiter/encoding`; calculated fields `${ref}` and `YEAR/MONTH/MONTHNAME(${ref})` (optional CASE WHEN NULL wrapper). COUNT on source → COUNT_NONEMPTY.
- Grouping by `check.by` refs — only same-table groupings (else not_run "needs the relationship in Power BI").
- `compare`: |a−e| ≤ tol·max(|e|, 1e-9); result `status pass|fail|not_run`, `expected/actual` (total value, or `{groups, total}`), `diff {mismatches, of, first[5]}`, `note`.
- **Bug**: `Number(tol) || 0.005` — a tolerance of `0` ("exact") becomes 0.5%.

### 3.28 `server/pyproject.toml` (34), `bim_server.egg-info/*`, `server/README.md` (313)
- pyproject: name `bim-server` 0.1.0, "PalTech BI Migrator backend: FastAPI + SQLite + pipeline orchestrator", Python ≥3.11; deps `fastapi>=0.115`, `uvicorn[standard]>=0.30` (brings `websockets` used by qlik_cloud), `sqlalchemy>=2.0.30`, `pydantic>=2.7`, `cryptography>=42`, `mcp>=2.3`, `jsonschema>=4.20`; extra `dev = pytest>=8, httpx>=0.27`; script `bim-server = bim.main:run`; setuptools ≥69; packages `bim*`; package-data `bim: catalog/*.json`, `bim_mcp: read/qlik/*.mjs, verify/pbi/*.mjs, */SOURCE.md, read/qlik/SOURCE.md` (SOURCE.md files don't exist); pytest `testpaths = ["tests"]`.
- egg-info: generated by `pip install -e .`: PKG-INFO metadata, SOURCES.txt (86 entries incl. 11 test files), entry_points (`bim-server = bim.main:run`), requires.txt, top_level (`bim`, `bim_mcp`), empty dependency_links. Not hand-edited; stale if files are added.
- README.md: run instructions (venv under `%LOCALAPPDATA%\bi-migrator\venv` because of 260-char paths; `python -m bim.main` on http://127.0.0.1:8765; "61 tests"), env var table (`BIM_DATA_DIR` ~/.bi-migrator, `BIM_AGENT` auto, `BIM_AGENTS_DIR` ../BIM_Agents, `BIM_STAGE_TIMEOUT` 1800, `BIM_MAX_PARALLEL` 2, `BIM_SEED` 0), layout table, stage table, state diagram, bim-read, output, bim-verify gate table, security, connections, tests, chat, Assistant, Power BI flow, housekeeping, not-built list. Inconsistencies listed in §7.


---

## 4. Flow diagrams

### 4.1 Full migration pipeline
```
Upload (PUT /jobs/{id}/source) or pick (Qlik Cloud fetch_app) ──► runs/<job>/input/
   Qlik: core.analyse_input → (qvf_unbuild.mjs) → read_qlik.mjs → qlik.analyse → analysis.json (blocker?)
   other: uploads.describe → upload.json
   api _summary_after_read: delete old extract, write summary-only marker (unless start), stage="BI summary", queued → submit

[BI summary]  needs(claude, summarizer, agent file, extract|export|read skill) → Before gates
   no extract?  ql+export → precheck.build_extract (no agent)
                ql + read-error.txt → FAIL (no tokens)
                else (not compiler-readable) → read agent (bi-read-handoff, run_dir …-read) → assert_extract
   compiled.can_summarize? → node compile.mjs --stage summary … → assert_summary ✓ → DONE (agent=compile)
                             ✗ → (read agent if still no extract)
   claude? → bim/summarize.py quick summary ✓ → DONE (agent=quick)
   → bi-summarizer-agent (ClaudeCodeAgent)
   After gates (e.g. ut3) → summary-only marker? → status draft, stage Pre-check (wait for Start)
   NO_GATE → passed → Pre-check queued

[Pre-check]  (no agent) rebuild Qlik extract | keep agent extract → connections.resolve → connections.json
   summary_checks + Build needs (compiled.needs or stage_needs for Semantic model) → fail = stage failed
   gate on (Review each stage) → waiting; API approve → record_approval(review.md) → Semantic model queued
   gate off → orchestrator record_approval("BI Migrator (no review gate)")

[Semantic model]
   compiled (summary generated_by bim-compile) → compiled.build: --stage write [--connections] → whole project
   agent (non-PBI) → bi-write-handoff
   agent PBI part 1 (no desktop-connected.json) → Modeling MCP offline TMDL + blank report + .pbip
        no_signin(tmdl)? yes → passed, queued, os.startfile(.pbip), wait msmdsrv → marker(auto) → part 2
                          no  → waiting; reviewer opens, signs in, refreshes → POST desktop/connected → queued
   agent PBI part 2 → MCP relationships/measures/RLS → export model-export/definition → install_model_export
   gate? → waiting/approve or next

[Visuals and pages]  compiled.pages (just verify entry) | agent (PbiKit for PBI) → ut13 plan gate (when configured)
[Validation]  PBI+model.bim → datacheck.run (project-check.json, parity/offline-check.json) → agent → datacheck.merge → ut7
[Publish]  _files_only → gate (ut8 gaps) → approve → published (or published directly when no gate)
```

### 4.2 Run queue / worker flow
```
API _queue: job.status=queued, commit → Orchestrator.submit(job, feedback): new cancel Event, _busy++, q.put
worker _work: q.get → _run_job loop:
   claim (status must be queued) → StageRun running → work → record
   → return on waiting/draft/failed/cancelled/published; continue on queued (same worker)
   exceptions → _fail("Internal error: …"); finally _busy--
startup: recover(): running runs → interrupted, job failed; queued jobs resubmitted
shutdown: stop(): set all cancel events, None sentinels, join(5s)
cancel: API (queued→cancelled) + Event.set → ClaudeCodeAgent watchdog terminate → AgentResult cancelled
```

### 4.3 Error handling & fallback
```
needs fail ──► "This stage can’t start: missing …" (stage failed, no agent)
Before gate (blocking) fail ──► "<name> failed: …"
work fail ──► run failed, job failed, job.error
After gate fail ──► failed (stats kept)
compiler summary fail ──► quick summarizer ──► summarizer agent
compiler build fail ──► stage failed (no agent fallback)
Claude: not installed / OSError / timeout (BIM_STAGE_TIMEOUT) / max turns / error_during_execution / rate limit ──► why_stopped text
user recovery: rerun (feedback = reject reason + chat notes + reason), rerun-from (clears desktop marker if ≤ Semantic model), restart (clears work/ except answers.json)
```

### 4.4 Qlik upload → analysis → extract
```
bytes ─ unpack_upload (zip safety | keep .qvf) → input/
analyse_input: find_export? else find_qvfs → node qvf_unbuild.mjs (qvf.mjs + qvfdata.mjs → <name>/ + data/)
   → node read_qlik.mjs <export> <BIM_Agents/read/read-qlik/scripts/lib> → {ir, script}
   → qlik.analyse → Analysis/Scope JSON
BI summary/Pre-check: precheck.build_extract → copy to 01-read/raw/export → extract again
   → qlik_extract.build → 01-read/source-extract.json, read-notes.md, native/qlik-ir.json
```

### 4.5 .qvf reading
```
buffer → scan zlib headers (78 01/5e/9c/da) → JSON blocks (app, script, sheet, masterobject, dimension, measure,
qvapp_variablelist, LoadModel) → unbuild files ; non-JSON streams → value lists + bit-packed indexes
→ qvfTables (all counts must line up, else no data) → for tables FROM lib://…/x.csv|txt → data/<file> (delimiter, encoding,
ISO dates, CROSSTABLE pivot) → compiled.publish_qvf_data → ~/Documents/BI Migrator data/<job> → --data-folder
```

### 4.6 Qlik Cloud Engine API fetch
```
fetch_app(tenant, key, app_id, dest): https check → wss://host/app/<id>/identity/bim-read-<rand> (Bearer)
 OpenDoc(qNoData) → GetAppProperties, GetScript, GetConnections → Variable/Measure/Dimension lists
 → SheetList → GetObject → GetFullPropertyTree → write unbuild files (secrets masked)
 → REST /api/v1/apps/<id>/data/metadata + /data/lineage → data-model.json, lineage.json
 → nothing_to_migrate → bim-fetch.json (complete: true)
download_datafiles: SessionApp → SetScript fix-width line loads → DoReload → hypercube pages → raw files in codepage
```

### 4.7 Connections resolution
```
picks (PUT /jobs/{id}/connections/{dsId}) ──► connections.json.picks
BI summary: sources_for_compiler(picks by source-connection name or '*', or the only db connection (non-Qlik)) → compile-sources.json → --sources
Pre-check: resolve(): per summary data_source: own pick | '*' pick (no host) → db connection same kind (db match / only one) → summary
  → dataSources{…, from, complete, candidates} → summary_checks rows → compiled build --connections / write agent prompt
```

### 4.8 Offline datacheck/pbipcheck
```
Validation & PBI & model.bim & node → datacheck.run → node datacheck.mjs build summary|- data|- tol kind name
  → checkPbip (files, data, queries, visuals, measures) → project-check.json
  → with source data: Source.evaluate vs Target.evaluate per parity_check → parity/offline-check.json
  project fail + source data → stage fails before agent; no source data → listed only
agent writes write-report → merge(): offline results override parity[], parity_counts, parity-results.json, write-report.md section
```

### 4.9 Verify gates
```
_gates(when): utilities enabled, config.when/stage match → ut1 skip | VERIFY_GATES → _verify_gate (dry + missing file → skipped)
 | other built-ins → "Skipped: needs …" | user command → _run_command
blocking & fail → stage fails; gaps gate non-blocking when Settings gaps_review=list; parity skips NOT RUN when parity_not_run=skip
```

### 4.10 Test agent
```
POST /api/tests/{id}/run → TestRunner.start → TestRun queued per job → thread → _run: running → (dry-run → error)
→ mcp.json (Test-agent MCPs) → claude -p stream-json … cwd runs/<job>/tests/<test>-<rid> → result.json → _finish (TestRun, TestDefinition.last, job counts)
```

### 4.11 Chatbot
```
POST /api/jobs/{id}/ask → StageMessage(user) → answer_async thread → _prompt (live state + files + history)
→ claude -p --output-format json (Read/Glob/Grep, 12 turns, 240 s) → StageMessage(assistant); user msg = feedback on next re-run
```

---

## 5. Dependency edges
- api/jobs.py → orchestrator: submit/cancel, run-folder paths, summary-only marker, desktop marker.
- bim/main.py → orchestrator, agent (ClaudeCodeAgent/DryRunAgent), test_agent: construction & lifecycle.
- orchestrator → agent: StageContext/AgentResult, `agent.run`.
- orchestrator → compiled: summary/build/pages/needs.
- orchestrator → precheck: Pre-check & local extract.
- orchestrator → datacheck: Validation offline checks.
- orchestrator → sourcedata: copy .twbx data before stages.
- orchestrator → needs, stages, doctor (dead `_doctor_gate`).
- orchestrator → bim.summarize: quick summary lane.
- orchestrator → bim_mcp.verify.core: gates, record_approval.
- orchestrator → bim_mcp.read.qlik: find_export, ReadError.
- orchestrator → bim.eula, bim.signin_env, bim.crypto, bim.questions, bim.settings, bim.platforms, bim.models.
- agent → stages (READ_SPEC, SPEC_BY_NAME), settings (MODELS), datacheck/sourcedata prompt_lines (lazy), bim_mcp.read.uploads (lazy).
- compiled → BIM_Agents/compile/compile.mjs (subprocess), connections, verify.core, common.data_folder_for.
- precheck → bim_mcp.read.qlik, qlik_extract, verify.core, connections, questions.
- datacheck → bim_mcp/verify/pbi/datacheck.mjs (subprocess) → pbipcheck.mjs (import).
- sourcedata → compiled.qvf_data, uploads.packaged_data, common.data_folder_for.
- needs → bim_mcp.paths, read.qlik.skill_lib, doctor.
- chatbot → orchestrator.desktop_connected, verify.core, questions, claude CLI.
- test_agent → agent (DENIED, McpServer, build_mcp_config, shell_tools), stages.MCP_PLATFORMS, claude CLI.
- bim.assistant → agent (McpServer, build_mcp_config); launches bim_mcp app.
- bim_mcp.__main__ → read/verify/app servers.
- read.server → read.core, read.qlik; read.core → qlik, uploads; uploads → core (cycle broken by lazy import).
- read.qlik → read_qlik.mjs → BIM_Agents read-qlik qdisc.mjs/qvs.mjs; → qvf_unbuild.mjs → qvf.mjs → qvfdata.mjs.
- read.qlik_cloud → websockets, Qlik Cloud Engine/REST APIs.
- verify.core → paths.contract → BIM_Agents/contracts/*.schema.json; jsonschema.
- app.server → backend REST API (`BIM_API_URL`).
- BIM_Agents/compile/compile.mjs → mirrors verify.core APPROVED rule; its tests call verify.core via python.
- web/src/app/core/source-uploads.ts mirrors uploads.UPLOADS.

---

## 6. Glossary
- **Run folder / WORK**: `<BIM_DATA_DIR>/runs/<job>/work/` — `01-read/` (raw/export, native/qlik-ir.json, source-extract.json, read-notes.md, data/), `02-summary/` (bi-summary.json/.md, review.md), `03-write-<target>/` (build/, build-plan.md, write-report.json/.md, parity/, project-check.json, model-export/, model-backups/, desktop-connected.json), `signoff.json`, `connections.json`, `answers.json`, `compile-report.json`, `compile-sources.json`.
- **runs/<job>/**: `input/` (upload / fetch), `summary-only`, `analysis.json`, `read-error.txt`, `upload.json`, stage attempt folders `<n>-<stage-slug>-<attempt>[-read]/` (mcp.json, transcript.jsonl, stage-result.json, bim-skills/, scratch/), `tests/<test>-<rid>/` (mcp.json, transcript.jsonl, result.json).
- **Stage keys**: `BI summary`, `Pre-check`, `Semantic model`, `Visuals and pages`, `Validation`, `Publish` (+ read pass `Read`). Roles: `read`, `summarize`, `write`, None.
- **Job statuses**: draft, queued, running, waiting, rejected, failed, cancelled, published. **StageRun statuses**: running, passed, failed, cancelled, waiting, interrupted, approved, rejected, superseded.
- **Result `stats.agent`**: `compile`, `quick`, `none` (precheck), `datacheck`; `dryRun: true`.
- **Env vars**: `BIM_COMPILE` (default 1; 0/false/off/no disables), `BIM_AGENT` (auto|claude|dry-run), `BIM_CLAUDE_BIN` (claude), `BIM_STAGE_TIMEOUT` (1800, min 60), `BIM_MAX_PARALLEL` (2, min 1), `BIM_DRY_RUN_DELAY` (0.6), `BIM_DATA_DIR` (~/.bi-migrator), `BIM_AGENTS_DIR` (<project>/BIM_Agents), `BIM_SEED` (0), `BIM_WEB_DIR`; MCP-server env: `BIM_WORK_ROOT`, `BIM_INPUT_ROOT`, `BIM_TARGET`, `BIM_SOURCE`, `BIM_AGENTS_DIR`, `BIM_API_URL` (http://127.0.0.1:8765), `BIM_CHAT_ID`, `PBI_MODELING_MCP_ACCEPT_EULA=true`; agent process: `BIM_SECRET_<n>`, `SKILLS_HOME`, sign-in vars (e.g. `QLIK_TENANT_URL`, `QLIK_API_KEY`).
- **Timeouts**: agent stage 1800 s; compiler 600 s; datacheck 300 s; chatbot 240 s; user utility command 600 s; Qlik read/unbuild 120 s; Qlik Cloud 60 s per call, 300 s fetch, 600 s download; wait_for_desktop 240 s (+25 s); doctor probe 8 s; approval card 15 min.
- **Utility ids**: ut1 doctor (skipped), ut3 summary, ut7 parity, ut8 gaps, ut12 extract, ut13 plan; ut2/4/5/6/9/10/11 not built. MCP ids mv1 (Power BI Modeling MCP, EULA) … mv16.
- **generated_by marker**: `bi-summary.json.generated_by = {tool: "bim-compile", route, at}`.
- **Sign-off decisions**: accepted, fixed-by-hand, deferred, recreated.
- **Settings used**: migration_model, test_model, max_turns, on_unconvertible, number_tolerance (± 0.5%), look_alike (95), agent_sees (samples), parity_not_run (skip), gaps_review (list).

---

## 7. Warnings
1. **datacheck.mjs tolerance bug**: `Number(tol) || 0.005` turns an "exact" (0) tolerance into 0.5%.
2. **Test agent timeout** only checked when a stdout line arrives; a silent hang never ends; no cancel; unlimited threads (one per job). If the job was deleted, `_run`/`_finish` dereference None and the thread dies leaving TestRun "running".
3. **Duplicate claims race**: two workers can pick the same job if it is submitted twice (e.g. `recover()` plus an API action); claim checks `status=="queued"` without row locking. `submit` also replaces the job's cancel Event, so a cancel targeting the old Event can be lost. `_cancel` dict never shrinks.
4. **Process tree on cancel/timeout**: `proc.terminate()` on Windows kills only `claude`; child MCP servers (npx Modeling MCP, python bim_mcp) may linger. ClaudeCodeAgent's stderr tail thread may not finish before use.
5. **Windows-specific code**: `tasklist`/`msmdsrv.exe`, `os.startfile`, `_winapi.CreateJunction`, `%ProgramFiles%` Desktop paths; on other OSes the PBI agent route always waits for a person. `_run_command` uses non-POSIX `shlex` on Windows (quotes stay in args).
6. **Hard-coded paths**: `~/Documents/BI Migrator data/<job name>` (two jobs with the same name share a data folder); `needs._claude` uses `"claude"` not `BIM_CLAUDE_BIN`.
7. **Secret masking** only for values ≥6 chars; sign-in env vars are inherited by every MCP subprocess; Remote MCP secrets become HTTP header names = secret key names.
8. **bim-app `is_read`** name-prefix heuristic (`check*`, `fetch*`, `query*`…) may auto-allow tools with side effects.
9. **Summary loss check is loose**: `assert_summary` treats an id as present if it is a substring of any joined string.
10. **Inconsistencies with README**: README says Pre-check runs the read agent and MCP servers go to Pre-check/Visuals/Validation (code: the read agent runs at the start of BI summary; MCPs are by role, incl. Semantic model); README's "needs" list puts Claude/summarizer under Semantic model (code: BI summary); README says "Validation refuses to start for Power BI until that marker exists" and models through the MCP in Validation (code: Semantic model waits for the marker; Validation does not check it); README "Visuals and pages builds the model through the MCP offline" (code: Semantic model part 1); README omits the compiled Validation-free behaviour and the quick-summarizer lane only partly; `bim_mcp/__init__.py` says only read/verify are built (app is too); `qvfdata.mjs` notes mention "Portage".
11. **`compiled.build` has no agent fallback** despite the module docstring promising "falls back to the agent".
12. **Doctor versions not enforced** (`Python 3.11+`/`Node.js 22+` names only).
13. `install_model_export` moving `definition-mcp` twice can fail (destination exists). `_context` copies the whole export to `01-read/raw/export` inside an open DB session on every read-role context.
14. MCP `check_parity` never skips NOT RUN, unlike the backend gate (agent may see a failure the pipeline accepts).
15. Dead code: `Orchestrator._doctor_gate`, `connections.sources_for_compiler(summary_ids=…)`, `qvf.mjs unpackQvfs`, `AGENT_FILES["orchestrate"]`, `verify.core.skip`, `GateResult.skipped` mostly unused, package-data `SOURCE.md` globs.

---

## 8. Assumptions
- `bim/summarize.py`, `bim/api/*`, `bim/settings.py`, `bim/eula.py`, `bim/signin_env.py`, `bim/questions.py` behaviour described only as far as seen from call sites (other partitions).
- The binding of verify utilities to stages/when (e.g. ut12 After Pre-check) comes from the seed catalog (`bim/catalog/seed.json`), not read here; README's table was taken as the intended default.
- compile.mjs flag handling was checked by grep (`--from/--to/--run/--stage/--app/--sources/--write-extract/--data-folder/--llm/--claude-bin/--model/--connections`), not fully read.
- Line numbers refer to files as read; `api/jobs.py` line refs are approximate anchors.
