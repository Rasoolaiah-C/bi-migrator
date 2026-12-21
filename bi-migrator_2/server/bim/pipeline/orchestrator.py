"""Pipeline orchestrator + run queue (t2p).

A fixed pool of worker threads takes job ids off a queue and runs the job from its current stage:

    before-gates → agent → after-gates → stop at the gate (Review each stage) or go on (Automatic)

Job states:  draft → queued → running → waiting ⇄ (approve → queued … | reject → rejected)
             running → failed | cancelled;  last gate approved → published
Re-run (from waiting, rejected, failed or cancelled) queues the same stage again as a new attempt,
with the reviewer's feedback.

Each step uses its own short DB session, so the API stays responsive while an agent runs.
"""

from __future__ import annotations

import json
import logging
import os
import queue
import time
import re
import shlex
import shutil
import subprocess
import sys
import threading
from types import SimpleNamespace
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from sqlalchemy import func, select
from sqlalchemy.orm import Session, sessionmaker

from ..core import settings as settings_mod
from ..core.common import AGENT, SYSTEM, log
from ..core.config import Config
from ..core.crypto import SecretBox, parse_env_lines
from ..core.db import session_scope
from ..integrations import eula, signin_env
from .questions import answers_for_prompt
from ..core.models import Artifact, DataSource, Extension, Job, ScopeExclusion, StageMessage, StageRun, now
from ..catalog.platforms import TOOL_IDS, route, writer
from bim_mcp.paths import agent_file
from bim_mcp.read import qlik as read_qlik
from bim_mcp.verify import core as verify

from .agent import Agent, AgentResult, McpServer, SkillRef, StageContext
from . import compiled, datacheck, precheck, sourcedata
from .doctor import run_doctor
from .needs import stage_needs
from .stages import NO_GATE, BUILTIN_UTILITY_NEEDS, MCP_PLATFORMS, SPEC_BY_NAME, STAGE_NAMES, next_stage

log_ = logging.getLogger("bim.orchestrator")

# Built-in utilities that bim-verify runs (Customize → Utilities id → gate).
VERIFY_GATES = {"ut12": "extract", "ut3": "summary", "ut13": "plan", "ut7": "parity", "ut8": "gaps"}


def job_work_dir(config: Config, job_id: str) -> Path:
    """The migration's run folder in the hub's terms (01-read/, 02-summary/, 03-write-<target>/), shared by all stages."""
    return config.runs_dir / job_id / "work"


def summary_only_marker(config: Config, job_id: str) -> Path:
    """Set while the BI summary runs for a migration that hasn't been started: it stops after the summary."""
    return config.runs_dir / job_id / "summary-only"


NO_SIGNIN_M = re.compile(r"\b(File\.Contents|Folder\.Files|Folder\.Contents|Csv\.Document|Excel\.Workbook|Json\.Document|Lines\.FromBinary|Table\.FromRows|#table)\b")
SIGNIN_M = re.compile(r"\b(Sql\.Database|Sql\.Databases|Snowflake\.Databases|Databricks\.\w+|GoogleBigQuery\.\w+|PostgreSQL\.Database|MySQL\.Database|"
                      r"Oracle\.Database|Odbc\.\w+|OleDb\.\w+|SharePoint\.\w+|Web\.Contents|OData\.Feed|AzureStorage\.\w+|Lakehouse\.\w+|Fabric\.\w+|Salesforce\.\w+)\b")


def no_signin(work: Path) -> bool:
    """The built model reads only local files or placeholders: Desktop can refresh it without asking anyone to sign in."""
    build = work / "03-write-powerbi" / "build"
    text = "".join(f.read_text(encoding="utf-8", errors="replace") for f in build.glob("*.SemanticModel/definition/**/*.tmdl"))
    if not text or SIGNIN_M.search(text):
        return False
    paths = re.findall(r'expression\s+\w+\s*=\s*"([^"]*)"', text)
    remote = [x for x in paths if re.match(r"(?i)^https?://", x)]
    return bool(NO_SIGNIN_M.search(text)) and not remote


def wait_for_desktop(cancel: threading.Event, timeout: float = 240) -> bool:
    """Waits until Power BI Desktop's model engine (msmdsrv) is running, plus a little time to load the project."""
    end = time.monotonic() + timeout
    while time.monotonic() < end and not cancel.is_set():
        try:
            out = subprocess.run(["tasklist", "/FI", "IMAGENAME eq msmdsrv.exe", "/NH"], capture_output=True, text=True, timeout=15).stdout
        except (OSError, subprocess.TimeoutExpired):
            out = ""
        if "msmdsrv.exe" in out.lower():
            cancel.wait(25)
            return not cancel.is_set()
        cancel.wait(5)
    return False


def install_model_export(work: Path) -> bool:
    """Part 2's exported model (03-write-powerbi/model-export/definition) becomes the project's model definition;
    the one it replaces is kept in 03-write-powerbi/model-backups/."""
    d = work / "03-write-powerbi"
    export = d / "model-export" / "definition"
    model = next(iter(sorted((d / "build").glob("*.SemanticModel"))), None)
    if not model or not (export / "model.tmdl").is_file():
        return False
    target = model / "definition"
    if target.is_dir():
        backup = d / "model-backups" / f"definition-{datetime.now(UTC):%Y%m%d-%H%M%S}"
        backup.parent.mkdir(parents=True, exist_ok=True)
        shutil.move(str(target), str(backup))
    shutil.copytree(export, target)
    stray = model / "definition-mcp"
    if stray.is_dir():
        shutil.move(str(stray), str(d / "model-backups" / "definition-mcp"))
    return True


def desktop_marker(work: Path) -> Path:
    """Written when the reviewer confirms the Power BI project is open in Desktop, signed in and refreshed."""
    return work / "03-write-powerbi" / "desktop-connected.json"


def desktop_connected(work: Path) -> dict[str, Any] | None:
    f = desktop_marker(work)
    v = verify.load_json(f) if f.is_file() else None
    return v if isinstance(v, dict) else None


def skill_role(source: str | None) -> str | None:
    """Which stage role a built-in skill serves, from where it lives in skills/."""
    s = (source or "").replace("\\", "/")
    return "read" if s.startswith("read/") else "write" if s.startswith("write/") else "summarize" if s.startswith("bi-summarizer") else None


def route_applies(routes: str | None, src_name: str, tgt_name: str) -> bool:
    """Customize's route scope: "All routes", "<Source> → any target", "Any source → <Target>" or "<Source> → <Target>"."""
    r = (routes or "All routes").strip()
    if r == "All routes":
        return True
    src, _, tgt = (x.strip() for x in r.partition("→"))
    return src in ("Any source", src_name) and tgt in ("any target", "Any target", tgt_name)


def route_skills(exts: list[Extension], src_name: str, tgt_name: str, agents: Path | None, role: str | None = None) -> list[SkillRef]:
    """The skills switched on in Customize that apply to this route and stage role.

    Built-ins point at their folder in skills/ (config "source", e.g. read/read-qlik,
    bi-summarizer, write/write-powerbi) and serve the matching role only; the person's own skills
    carry their instructions and apply to every stage.
    """
    out: list[SkillRef] = []
    for x in exts:
        cfg = x.config or {}
        if x.kind != "skill" or "Migration agent" not in (x.used_by or []) or not route_applies(cfg.get("routes"), src_name, tgt_name):
            continue
        if x.built_in:
            if role and skill_role(cfg.get("source")) != role:
                continue
            folder = agents / cfg["source"] if agents and cfg.get("source") else None
            if folder and (folder / "SKILL.md").is_file():
                out.append(SkillRef(x.name, x.description, folder=folder))
        elif (cfg.get("instructions") or "").strip() or x.description.strip():
            out.append(SkillRef(x.name, x.description, instructions=cfg.get("instructions") or x.description))
    # Built-ins first: the stage's main skill leads.
    return sorted(out, key=lambda s: 0 if s.folder else 1)


def job_input_dir(config: Config, job_id: str) -> Path:
    """What the person gave BI Migrator to read (an uploaded export, unzipped). Read-only for agents."""
    return config.runs_dir / job_id / "input"


@dataclass
class _Item:
    job_id: str
    feedback: str | None = None


class Orchestrator:
    def __init__(self, sessions: sessionmaker[Session], config: Config, secrets: SecretBox, agent: Agent):
        self.sessions = sessions
        self.config = config
        self.secrets = secrets
        self.agent = agent
        self._q: queue.Queue[_Item | None] = queue.Queue()
        self._cancel: dict[str, threading.Event] = {}
        self._lock = threading.Lock()
        self._workers: list[threading.Thread] = []
        self._busy = 0
        self._idle = threading.Condition(self._lock)

    # ------------------------------------------------------------------ lifecycle

    def start(self) -> None:
        self.recover()
        for i in range(self.config.max_parallel):
            t = threading.Thread(target=self._work, name=f"bim-runqueue-{i}", daemon=True)
            t.start()
            self._workers.append(t)

    def stop(self, timeout: float = 5) -> None:
        with self._lock:
            for ev in self._cancel.values():
                ev.set()
        for _ in self._workers:
            self._q.put(None)
        for t in self._workers:
            t.join(timeout)
        self._workers.clear()

    def recover(self) -> None:
        """Runs cut short by the app closing are marked interrupted; queued jobs are queued again."""
        with session_scope(self.sessions) as db:
            for run in db.scalars(select(StageRun).where(StageRun.status == "running")):
                run.status, run.finished_at = "interrupted", now()
                job = run.job
                job.status, job.error, job.updated_at = "failed", "Stopped when BI Migrator closed. Re-run the stage to continue.", now()
                log(db, "run", f"was interrupted during {run.stage}", actor=SYSTEM, job=job)
            queued = [j.id for j in db.scalars(select(Job).where(Job.status == "queued"))]
        for jid in queued:
            self.submit(jid)

    def submit(self, job_id: str, feedback: str | None = None) -> None:
        with self._lock:
            self._cancel[job_id] = threading.Event()
            self._busy += 1  # counted from submit, so wait_idle can't slip between get() and work
        self._q.put(_Item(job_id, feedback))

    def cancel(self, job_id: str) -> None:
        with self._lock:
            ev = self._cancel.get(job_id)
        if ev:
            ev.set()

    def wait_idle(self, timeout: float = 10) -> bool:
        """For tests: wait until the queue is empty and no worker is busy."""
        with self._idle:
            return self._idle.wait_for(lambda: self._busy == 0 and self._q.empty(), timeout)

    # ------------------------------------------------------------------ worker

    def _work(self) -> None:
        while True:
            item = self._q.get()
            if item is None:
                return
            try:
                self._run_job(item)
            except Exception as e:  # never let one job kill the worker
                log_.exception("job %s crashed", item.job_id)
                self._fail(item.job_id, f"Internal error: {e}")
            finally:
                with self._idle:
                    self._busy -= 1
                    self._idle.notify_all()

    def _cancel_event(self, job_id: str) -> threading.Event:
        with self._lock:
            return self._cancel.setdefault(job_id, threading.Event())

    def _emit(self, run_id: int) -> Any:
        def emit(role: str, text: str, data: dict[str, Any] | None) -> None:
            with session_scope(self.sessions) as db:
                db.add(StageMessage(stage_run_id=run_id, role=role, text=text[:20_000], data=data))
        return emit

    def _fail(self, job_id: str, error: str) -> None:
        with session_scope(self.sessions) as db:
            job = db.get(Job, job_id)
            if not job:
                return
            for run in job.stage_runs:
                if run.status == "running":
                    run.status, run.finished_at, run.summary = "failed", now(), error
            job.status, job.error, job.updated_at = "failed", error, now()

    def _run_job(self, item: _Item) -> None:
        feedback = item.feedback
        cancel = self._cancel_event(item.job_id)
        while True:
            # 1. Claim the job and open a stage run.
            with session_scope(self.sessions) as db:
                job = db.get(Job, item.job_id)
                if not job or job.status != "queued":
                    return
                if cancel.is_set():
                    job.status, job.updated_at = "cancelled", now()
                    return
                stage = job.stage or STAGE_NAMES[0]
                attempt = (db.scalar(select(func.count()).select_from(StageRun).where(StageRun.job_id == job.id, StageRun.stage == stage)) or 0) + 1
                run = StageRun(job_id=job.id, stage=stage, attempt=attempt, status="running", feedback=feedback)
                db.add(run)
                job.status, job.stage, job.error, job.updated_at = "running", stage, None, now()
                log(db, "run", f"started the {stage} stage" + (f" (attempt {attempt})" if attempt > 1 else ""), actor=SYSTEM, job=job)
                db.flush()
                run_id = run.id
                ctx = self._context(db, job, stage, attempt, feedback)
                local_read = precheck.local_possible(ctx.source, ctx.export_dir)
                read_ctx = (self._context(db, job, stage, attempt, feedback, role="read")
                            if stage == "BI summary" and not local_read and not (ctx.work_dir / precheck.EXTRACT).is_file() else None)
                build_needs = self._build_needs(db, job, ctx) if stage == "Pre-check" else []
                # BI Migrator's database connections (plain values: the session closes before Pre-check runs)
                db_conns = [SimpleNamespace(id=c.id, name=c.name, db_type=c.db_type, host=c.host, auth=c.auth)
                            for c in db.scalars(select(DataSource).where(DataSource.kind == "db"))] if stage in ("BI summary", "Pre-check") else []
            feedback = None
            open_desktop = False
            emit = self._emit(run_id)

            # 2. Gates before, the agent, gates after.
            gate_error = self._needs(ctx, emit, local_read) or self._gates(ctx, "Before", emit, cancel)
            if not gate_error and self.agent.name != "dry-run":
                sourcedata.before_stage(ctx, emit)  # a .twbx's packaged data, where the report reads it
            if gate_error:
                result = AgentResult(False, gate_error, error=gate_error)
            elif ctx.stage == "Pre-check":
                result = precheck.run(ctx, emit, build_needs, dry=self.agent.name == "dry-run", db_connections=db_conns)
            elif ctx.role is None:
                result = self._files_only(ctx, emit)
            elif ctx.stage == "BI summary":
                result = self._summary(ctx, read_ctx, local_read, emit, cancel, db_conns)
            elif self._compiles(ctx) and ctx.stage == "Semantic model":
                result = compiled.build(ctx, emit)
            elif self._compiles(ctx) and ctx.stage == "Visuals and pages":
                result = compiled.pages(ctx, emit)
            elif ctx.stage == "Validation":
                result = self._validation(ctx, emit, cancel)
            else:
                result = self.agent.run(ctx, emit, cancel)
            # The compiler builds the whole model offline: no Desktop sign-in round trip, no part 2.
            # A dry run builds nothing either, so it has no Desktop part 2 to wait for.
            compiled_build = result.stats.get("agent") == "compile" or self.agent.name == "dry-run"
            if result.ok and not cancel.is_set():
                gate_error = self._gates(ctx, "After", emit, cancel)
                if gate_error:
                    result = AgentResult(False, gate_error, result.stats, gate_error)
            if cancel.is_set():
                result = AgentResult(False, "Stopped", cancelled=True)

            # 3. Record the outcome and decide what happens next.
            with session_scope(self.sessions) as db:
                job = db.get(Job, item.job_id)
                run = db.get(StageRun, run_id)
                assert job and run
                run.summary, run.stats, run.finished_at = result.summary, result.stats, now()
                job.updated_at = now()
                self._record_artifacts(db, job, run, ctx.run_dir)
                if result.cancelled:
                    run.status, job.status = "cancelled", "cancelled"
                    log(db, "run", f"stopped during {stage}", actor=SYSTEM, job=job)
                    return
                if not result.ok:
                    run.status, job.status, job.error = "failed", "failed", result.error or result.summary
                    log(db, "agent", f"couldn’t finish {stage}", actor=AGENT, job=job, detail=(result.error or result.summary)[:2000])
                    return
                log(db, "agent", f"finished {stage}", actor=AGENT, job=job, detail=result.summary[:2000])
                marker = summary_only_marker(self.config, job.id)
                if stage == "BI summary" and marker.exists():
                    # Read and summarised before Start: wait there; Start carries on from Pre-check.
                    run.status, job.stage, job.status = "passed", next_stage(stage), "draft"
                    log(db, "run", "the BI summary is ready; start the migration to carry on from Pre-check", actor=SYSTEM, job=job)
                    return
                if stage == "Semantic model" and ctx.write_key == "powerbi" and ctx.desktop_connected and not compiled_build:
                    # Part 2 finished the model in the open file and exported it: that copy becomes the project's model,
                    # so nobody has to save in Desktop (its save would also put its blank report back over the pages).
                    copied = install_model_export(ctx.work_dir)
                    log(db, "run", "put the finished model into the project" if copied else "found no exported model to put into the project",
                        actor=SYSTEM, job=job, detail=("Close Power BI Desktop without saving: the finished model is already in the project. "
                                                       "Open the project again after the pages are built.") if copied
                        else "Press Save in Power BI Desktop so the project keeps the model, then close it before the pages are built.")
                if stage == "Semantic model" and ctx.write_key == "powerbi" and compiled_build:
                    pass  # complete already; the gate below decides whether to stop for review
                elif stage == "Semantic model" and ctx.write_key == "powerbi" and not ctx.desktop_connected and no_signin(ctx.work_dir):
                    # Part 1 built the model offline and its sources need no sign-in: open it in Desktop and carry on.
                    run.status, job.status = "passed", "queued"
                    log(db, "run", "built the model offline; opening it in Power BI Desktop (its sources need no sign-in)", actor=SYSTEM, job=job)
                    open_desktop = True
                elif stage == "Semantic model" and ctx.write_key == "powerbi" and not ctx.desktop_connected:
                    # Part 1 built the model offline; part 2 runs in the project open in Power BI Desktop.
                    run.status, job.status = "waiting", "waiting"
                    log(db, "approval", "built the model offline; waiting for you to connect it in Power BI Desktop", actor=SYSTEM, job=job,
                        detail="Open the project, sign in to the source, refresh, then press “I’m connected” on the Pipeline.")
                    return
                if not open_desktop:
                    review = job.run_mode == "Review each stage" and job.gates.get(stage, False) and stage not in NO_GATE
                    if review:
                        run.status, job.status = "waiting", "waiting"
                        log(db, "approval", f"stopped at the {stage} gate for review", actor=SYSTEM, job=job, detail=result.summary[:2000])
                        return
                    run.status = "passed"
                    if stage == "Pre-check":
                        # No gate here (Automatic, or this gate switched off): the run mode is the approval the
                        # hub needs before building, so record it where bi-write-handoff looks for it.
                        why = "Automatic run mode" if job.run_mode == "Automatic" else "this gate is switched off for the migration"
                        if verify.record_approval(ctx.work_dir, "BI Migrator (no review gate)", f"Approved automatically: {why}."):
                            log(db, "approval", "approved the BI summary automatically", actor=SYSTEM, job=job, detail=f"No review gate: {why}.")
                    nxt = next_stage(stage)
                    if nxt is None:
                        job.status = "published"
                        log(db, "publish", "published", actor=SYSTEM, job=job, detail=result.summary[:2000])
                        return
                    job.stage, job.status = nxt, "queued"
            if open_desktop and not cancel.is_set():
                self._open_desktop(item.job_id, ctx.work_dir, emit, cancel)

    def _open_desktop(self, job_id: str, work: Path, emit: Any, cancel: threading.Event) -> None:
        """Opens the built project in Power BI Desktop, waits for its model to load, and records the connection, so
        Semantic model part 2 (queued already) finishes the model there."""
        pbip = next(iter(sorted((work / "03-write-powerbi" / "build").glob("*.pbip"))), None)
        ok = False
        if pbip and hasattr(os, "startfile"):
            try:
                os.startfile(str(pbip))  # noqa: S606 — our own build output, with its registered app (Power BI Desktop)
                ok = wait_for_desktop(cancel)
            except OSError:
                ok = False
        if ok:
            f = desktop_marker(work)
            f.parent.mkdir(parents=True, exist_ok=True)
            f.write_text(json.dumps({"by": "BI Migrator (opened it automatically)", "auto": True,
                                     "at": datetime.now(UTC).isoformat(timespec="seconds"), "pbip": str(pbip)}, indent=2), encoding="utf-8")
            emit("system", "Power BI Desktop is open with the project; the Modeling MCP finishes the model there next.", None)
            return
        with session_scope(self.sessions) as db:
            job = db.get(Job, job_id)
            if job and job.status == "queued":
                job.status = "waiting"
                run = db.scalar(select(StageRun).where(StageRun.job_id == job_id, StageRun.stage == "Semantic model").order_by(StageRun.id.desc()))
                if run:
                    run.status = "waiting"
                log(db, "approval", "couldn’t open Power BI Desktop by itself; waiting for you to open the project", actor=SYSTEM, job=job,
                    detail="Use “Open in Power BI Desktop” on the Pipeline, refresh, then press “I’m connected”.")

    # ------------------------------------------------------------------ context

    def _context(self, db: Session, job: Job, stage: str, attempt: int, feedback: str | None, role: str | None = None) -> StageContext:
        s = settings_mod.load(db)
        p = route(job.source_tool, job.target_tool)
        read_pass = role == "read"
        role = role or SPEC_BY_NAME[stage].role
        tools_on_route = {job.source_tool, writer(job.target_tool)}
        exts = list(db.scalars(select(Extension).where(Extension.enabled.is_(True)).order_by(Extension.position)))
        mcp: list[McpServer] = []
        work_dir = job_work_dir(self.config, job.id)
        input_dir = job_input_dir(self.config, job.id)
        for x in exts:
            cfg = x.config or {}
            if x.kind != "mcp" or "Migration agent" not in (x.used_by or []) or cfg.get("status") == "Planned":
                continue
            plats = MCP_PLATFORMS.get(x.id)
            if plats and not tools_on_route & set(plats):
                continue
            # A tool's own server is for the stage that talks to that tool: the source's for Pre-check,
            # the target's for the build and Validation. The summary stage works from files only.
            if plats and not (({job.source_tool} if role == "read" else {writer(job.target_tool)} if role == "write" else set()) & set(plats)):
                continue
            ep = (cfg.get("endpoint") or "").strip()
            if x.built_in and ep.startswith("bim-mcp read") and role != "read":
                continue
            endpoint = (cfg.get("endpoint") or "").strip()
            if cfg.get("transport") == "Remote URL" and not endpoint.startswith(("https://", "http://localhost", "http://127.0.0.1")):
                continue  # placeholder address (e.g. "URL from your profile"): not set up yet
            if "<" in endpoint or not endpoint:
                continue
            extra = eula.server_env(db, x.id)
            if extra is None:
                continue  # its licence hasn't been accepted, so it would refuse every tool call
            srv = McpServer(x.name, cfg.get("transport", "Local command"), endpoint, parse_env_lines(self.secrets.open(x.secrets_enc) or ""))
            srv.plain_env.update(extra)
            if x.built_in and endpoint.startswith("bim-mcp "):
                # Our own servers run with this Python, scoped to the migration's work folder.
                srv.argv = [sys.executable, "-m", "bim_mcp", *endpoint.split()[1:]]
                srv.plain_env = {"BIM_WORK_ROOT": str(work_dir), "BIM_INPUT_ROOT": str(input_dir),
                                 "BIM_TARGET": p["writeKey"] if p else "", "BIM_SOURCE": p["readKey"] if p else ""}
                if self.config.skills_dir:
                    srv.plain_env["BIM_SKILLS_DIR"] = str(self.config.skills_dir)
            mcp.append(srv)
        src_name, tgt_name = TOOL_IDS[job.source_tool][1], TOOL_IDS[writer(job.target_tool)][1]
        skills = route_skills(exts, src_name, tgt_name, self.config.skills_dir, role) if role else []
        excluded = [e.item_key for e in db.scalars(select(ScopeExclusion).where(ScopeExclusion.job_id == job.id))]
        run_dir = self.config.runs_dir / job.id / (f"{STAGE_NAMES.index(stage) + 1}-{stage.lower().replace(' ', '-')}-{attempt}"
                                                   + ("-read" if read_pass else ""))
        export = read_qlik.find_export(input_dir) if input_dir.is_dir() else None
        if role == "read" and export:
            # Copy the export in one go so the agent doesn't spend turns copying it file by file.
            raw = work_dir / "01-read" / "raw" / "export"
            if raw.is_dir():
                shutil.rmtree(raw)
            shutil.copytree(export, raw)
        # Read stages sign in to the source, write stages to the target (for parity queries; never to publish).
        conn_id = job.source_connection_id if role == "read" else job.target_connection_id if role == "write" else None
        conn = db.get(DataSource, conn_id) if conn_id else None
        signin = signin_env.env_for(conn.tool, conn.host, conn.auth, self.secrets.open(conn.secret_enc)) if conn and conn.secret_enc else {}
        return StageContext(
            signin=signin, signin_from=conn.name if conn and signin else None, source_object=job.source_object,
            answers=answers_for_prompt(work_dir), desktop_connected=desktop_connected(work_dir),
            job_id=job.id, job_name=job.name, stage=stage, attempt=attempt, source=job.source_tool, target=job.target_tool,
            source_name=src_name, target_name=tgt_name, publish_to=job.publish_to,
            route=p["skill"] if p else None, maturity=p["maturity"] if p else None, feedback=feedback, settings=s,
            run_dir=run_dir, excluded=excluded, work_dir=work_dir, mcp=mcp, skills=skills,
            input_dir=input_dir if input_dir.is_dir() else None, export_dir=export,
            skills_dir=self.config.skills_dir, read_key=p["readKey"] if p else None, write_key=p["writeKey"] if p else None,
            role=role, agent_file=agent_file(role, self.config.skills_dir) if role and self.config.skills_dir else None,
        )

    def _files_only(self, ctx: StageContext, emit: Any) -> AgentResult:
        """Publish: no agent. The reviewer downloads the built files; publishing to the target is by hand for now."""
        out = verify.write_dir(ctx.work_dir, ctx.write_key) if ctx.write_key else None
        files = [f for f in out.rglob("*") if f.is_file()] if out and out.is_dir() else []
        text = (f"Files only: {len(files)} file(s) in 03-write-{ctx.write_key}/ are ready to download. "
                f"Publishing to {ctx.target_name} is done by hand for now.") if files else \
            "Nothing was built, so there’s nothing to download yet."
        emit("system", text, {"files": len(files)})
        return AgentResult(True, text, {"Files": len(files), "Published": "by hand"})

    # ------------------------------------------------------------------ gates (Customize → Utilities)

    def _gates(self, ctx: StageContext, when: str, emit: Any, cancel: threading.Event) -> str | None:
        """Runs the enabled utilities for this stage. Returns an error when a blocking one fails."""
        with session_scope(self.sessions) as db:
            utils = [
                (x.id, x.name, x.built_in, dict(x.config or {}))
                for x in db.scalars(select(Extension).where(Extension.kind == "utility", Extension.enabled.is_(True)).order_by(Extension.position))
                if (x.config or {}).get("when") == when and (x.config or {}).get("stage") in (ctx.stage, "Every stage")
            ]
        dry = self.agent.name == "dry-run"
        for xid, name, built_in, cfg in utils:
            if cancel.is_set():
                return None
            blocking = bool(cfg.get("blocking"))
            # Settings → Gaps: "list" reports open gaps without stopping the migration (like ATA's Changes required).
            if built_in and VERIFY_GATES.get(xid) == "gaps" and ctx.settings.gaps_review == "list":
                blocking = False
            data: dict[str, Any] = {}
            if built_in and xid == "ut1":
                continue  # replaced by _needs: each stage checks only what it uses
            elif built_in and xid in VERIFY_GATES:
                ok, text, data = self._verify_gate(VERIFY_GATES[xid], ctx, dry)
            elif built_in:
                ok, text = True, f"Skipped: needs {BUILTIN_UTILITY_NEEDS.get(xid, 'a tool that isn’t built yet')}, which isn’t built yet."
            elif dry:
                ok, text = True, f"Dry run: would run {cfg.get('command')}"
            else:
                ok, text = self._run_command(ctx, cfg.get("command") or "")
            skipped = bool(data.get("skipped")) or text.startswith(("Skipped", "Dry run"))
            emit("gate", f"{name}: {text}", {"utility": xid, "name": name, "when": when, "ok": ok, "blocking": blocking, **data,
                                             "skipped": skipped})
            if not ok and blocking:
                return f"{name} failed: {text}"
        return None

    def _summary(self, ctx: StageContext, read_ctx: StageContext | None, local_read: bool, emit: Any, cancel: threading.Event,
                 db_conns: list[Any] | None = None) -> AgentResult:
        """BI summary: make sure there's a source extract (BI Migrator writes it for a Qlik export; otherwise the read
        agent runs first), then the summarizer agent."""
        extra = {"turns": 0, "costUsd": 0.0}

        def read_first() -> AgentResult | None:
            """The read agent writes 01-read/ (None when it did; the failure otherwise)."""
            emit("system", "Reading the source first (bi-read-handoff), then writing the summary.", None)
            r = self.agent.run(read_ctx, emit, cancel)
            if not r.ok or cancel.is_set():
                return r
            # A dry run writes nothing, so there is no extract to check (like the verify gates, it skips output checks).
            g = verify.assert_extract(ctx.work_dir) if self.agent.name != "dry-run" else None
            if g and not g.ok:
                msg = "The read didn’t produce a usable source extract: " + " ".join(g.lines)[:600]
                return AgentResult(False, msg, r.stats, msg)
            extra.update(turns=r.stats.get("turns") or 0, costUsd=r.stats.get("costUsd") or 0.0)
            return None

        # The compiler reads an upload itself and writes the extract with the summary: no read agent to pay for.
        compiler_reads = self.agent.name != "dry-run" and compiled.can_summarize(ctx) and ctx.source != "ql"
        if not (ctx.work_dir / precheck.EXTRACT).is_file():
            if local_read:
                try:
                    out = precheck.build_extract(ctx.work_dir, Path(ctx.export_dir or ""), object_id=(ctx.source_object or {}).get("id"),
                                                 server=ctx.signin_from or "")
                except read_qlik.ReadError as e:
                    return AgentResult(False, f"Couldn’t parse the export: {e}", {}, str(e))
                emit("system", "Wrote 01-read/source-extract.json from what the Analysis read: "
                     + ", ".join(f"{v} {k.lower()}" for k, v in out["stats"].items()) + ".", None)
            elif ctx.source == "ql" and (ctx.work_dir.parent / "read-error.txt").is_file():
                # BI Migrator's own read of the picked app failed; an agent can't get past the same sign-in, so don't pay for one.
                err = (ctx.work_dir.parent / "read-error.txt").read_text(encoding="utf-8").strip()
                msg = f"Couldn’t read the report from the source: {err} Fix the connection, then Analysis → Read the app again."
                return AgentResult(False, msg, {}, msg)
            elif read_ctx and not compiler_reads:
                failed = read_first()
                if failed:
                    return failed
        if self.agent.name != "dry-run" and compiled.can_summarize(ctx) and not cancel.is_set():
            # The fastest way: the compiler writes the whole summary in code; Claude only for what it can't translate.
            from .agent import MODELS  # noqa: PLC0415

            c = compiled.summarize(ctx, emit, use_model=self.agent.name == "claude", claude_bin=getattr(self.agent, "claude_bin", "claude"),
                                   model=MODELS[ctx.settings.migration_model], db_connections=db_conns or [])
            if c:
                if extra["turns"]:
                    c.stats["turns"] = (c.stats.get("turns") or 0) + extra["turns"]
                    c.stats["costUsd"] = round((c.stats.get("costUsd") or 0) + extra["costUsd"], 4)
                return c
            # The compiler couldn't: the summarizer needs an extract, so the read agent reads the source after all.
            if compiler_reads and read_ctx and not (ctx.work_dir / precheck.EXTRACT).is_file() and not cancel.is_set():
                failed = read_first()
                if failed:
                    return failed
        if self.agent.name == "claude" and not cancel.is_set():
            # The quick way: BI Migrator builds the structure, Claude writes the judgement in parallel one-shot calls.
            from . import summarize  # noqa: PLC0415
            from .agent import MODELS  # noqa: PLC0415

            try:
                q = summarize.run(ctx.work_dir, claude=getattr(self.agent, "claude_bin", "claude"), model=MODELS[ctx.settings.migration_model],
                                  agents=self.config.skills_dir, answers=ctx.answers, feedback=ctx.feedback, emit=emit,
                                  result_file=ctx.run_dir / "stage-result.json")
            except Exception as e:  # noqa: BLE001 — any failure falls back to the agent
                q = {"ok": False, "error": f"{type(e).__name__}: {e}"}
            if q.get("ok"):
                return AgentResult(True, q["summary"], {**q["stats"], "agent": "quick", "turns": q["calls"] + extra["turns"],
                                                        "costUsd": round(q["costUsd"] + extra["costUsd"], 4), "seconds": q["seconds"],
                                                        "stopReason": "success"})
            emit("system", f"The quick summary didn’t pass its checks ({str(q.get('error'))[:300]}); the summarizer agent writes it instead.", None)
        r = self.agent.run(ctx, emit, cancel)
        if extra["turns"]:
            r.stats["turns"] = (r.stats.get("turns") or 0) + extra["turns"]
            r.stats["costUsd"] = round((r.stats.get("costUsd") or 0) + extra["costUsd"], 4)
        return r

    def _validation(self, ctx: StageContext, emit: Any, cancel: threading.Event) -> AgentResult:
        """Validation. For every Power BI build BI Migrator first checks the project offline (ATA's project check), and,
        when the upload carries the source's data (.qvf, .twbx), computes the number checks from it (datacheck), as ATA
        does; the agent writes the report with them."""
        checked = self.agent.name != "dry-run" and datacheck.applies(ctx)
        if checked:
            ok, why = datacheck.run(ctx, emit)
            if not ok:
                return AgentResult(False, why, {"agent": "datacheck"}, why)
        result = self.agent.run(ctx, emit, cancel)
        if checked and result.ok and not cancel.is_set():
            counts = datacheck.merge(ctx)
            if counts:
                result.summary = f"{datacheck.update_stage_result(ctx, counts)} {result.summary}".strip()
                result.stats.update({"Parity passed": counts["pass"], "Parity failed": counts["fail"], "Parity not run": counts["not_run"]})
        return result

    def _compiles(self, ctx: StageContext) -> bool:
        """This build stage is the compiler's (route covered, summary written by the compiler). A dry run never compiles."""
        return self.agent.name != "dry-run" and ctx.role == "write" and compiled.can_build(ctx)

    def _build_needs(self, db: Session, job: Job, ctx: StageContext) -> list[dict[str, Any]]:
        """What the build stages will use, for Pre-check to check up front."""
        write_ctx = self._context(db, job, "Semantic model", 0, None)
        if self._compiles(write_ctx):
            # Node and the compiler only (no Modeling MCP, no Desktop); the approval is what this gate gives.
            return self._dry_needs([r for r in compiled.needs(write_ctx) or [] if r["name"] != "Approved BI summary"])
        rows = stage_needs(stage="Semantic model", role="write", local_read=False, read_key=ctx.read_key, write_key=ctx.write_key,
                           agent_name=self.agent.name, agents=self.config.skills_dir, work=ctx.work_dir, export=ctx.export_dir,
                           blocker=None, mcp_names=[m.name for m in write_ctx.mcp])
        return self._dry_needs([r for r in rows if r["name"] != "BI summary"])

    def _dry_needs(self, rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
        """A dry run writes nothing and uses no tools, so what's missing is reported but never stops it (like the verify gates)."""
        if self.agent.name != "dry-run":
            return rows
        return [{**r, "state": "warn", "detail": f"Dry run, not needed: {r['detail']}"} if r["state"] == "fail" else r for r in rows]

    def _needs(self, ctx: StageContext, emit: Any, local_read: bool) -> str | None:
        """Checks only what this stage is about to use. Returns an error when something it needs is missing."""
        analysis = ctx.run_dir.parent / "analysis.json"
        try:
            blocker = json.loads(analysis.read_text(encoding="utf-8")).get("blocker") if analysis.is_file() else None
        except (OSError, ValueError):
            blocker = None
        rows = (compiled.needs(ctx) if self._compiles(ctx) else None) or stage_needs(
            stage=ctx.stage, role=ctx.role, local_read=local_read, read_key=ctx.read_key, write_key=ctx.write_key,
            agent_name=self.agent.name, agents=self.config.skills_dir, work=ctx.work_dir, export=ctx.export_dir,
            blocker=blocker, mcp_names=[m.name for m in ctx.mcp])
        if not rows:
            return None
        rows = self._dry_needs(rows)
        failed = [r for r in rows if r["state"] == "fail"]
        ok = not failed
        text = (f"all {len(rows)} things this stage uses are ready." if ok else
                "missing " + "; ".join(f"{r['name']} ({r['detail']})" for r in failed))
        emit("gate", f"What this stage needs: {text}", {"utility": "needs", "name": "What this stage needs", "when": "Before",
                                                        "ok": ok, "blocking": True, "probes": rows, "skipped": False})
        return None if ok else f"This stage can’t start: {text}"

    def _verify_gate(self, gate: str, ctx: StageContext, dry: bool) -> tuple[bool, str, dict[str, Any]]:
        """bim-verify gates, run in the backend on the migration's work folder."""
        work, target = ctx.work_dir, ctx.write_key or ""
        needs = {"extract": verify.EXTRACT, "summary": verify.SUMMARY, "plan": f"03-write-{target}/build-plan.md",
                 "parity": f"03-write-{target}/write-report.json", "gaps": verify.SUMMARY}[gate]
        if dry and not (work / needs).exists():
            return True, f"Skipped: {needs} isn’t there (a dry run writes nothing).", {"skipped": True, "gate": gate}
        r = {
            "extract": lambda: verify.assert_extract(work),
            "summary": lambda: verify.assert_summary(work),
            "plan": lambda: verify.assert_plan(work, target),
            "parity": lambda: verify.assert_parity(work, target, skip_not_run=ctx.settings.parity_not_run == "skip"),
            "gaps": lambda: verify.assert_gaps_reviewed(work, target),
        }[gate]()
        if gate == "parity" and r.data.get("notRun") and not r.ok:
            r.lines.append("Sign off each check that didn’t run (Review tab) with the reason, set “Number checks that can’t run” "
                           "to Skip in Settings, or switch the Parity gate off in Customize for a files-only run.")
        if gate == "gaps" and not r.ok and ctx.settings.gaps_review == "list":
            r.lines.append("Listed, not stopping the migration (Settings → Gaps): decide on them on the Review tab whenever you like.")
        return r.ok, "\n".join(r.lines), {"gate": gate, "lines": r.lines, **r.data}

    def _doctor_gate(self, dry: bool) -> tuple[bool, str, dict[str, Any]]:
        probes = run_doctor(self.config.data_dir, self.agent.name, self.config.skills_dir)
        data = {"probes": [{"name": p["name"], "state": p["state"], "detail": p["detail"]} for p in probes]}
        failed = [p["name"] for p in probes if p["state"] == "fail"]
        warned = [p["name"] for p in probes if p["state"] == "warn"]
        text = "All checks passed." if not failed and not warned else "; ".join(
            x for x in (f"missing: {', '.join(failed)}" if failed else "", f"warnings: {', '.join(warned)}" if warned else "") if x
        )
        # Runtimes every route needs. A dry run reports but never blocks.
        essential = {"Python 3.11+", "Node.js 22+"}
        return (dry or not essential & set(failed)), text, data

    def _run_command(self, ctx: StageContext, command: str) -> tuple[bool, str]:
        fields = {"pair": f"{ctx.read_key}-to-{ctx.write_key}", "route": ctx.route or "", "source": ctx.read_key or "",
                  "target": ctx.write_key or "", "job": ctx.job_id, "stage": ctx.stage, "run_dir": str(ctx.run_dir),
                  "work": str(ctx.work_dir)}
        try:
            argv = [a.format(**fields) for a in shlex.split(command, posix=os.name != "nt")]
        except (ValueError, KeyError, IndexError) as e:
            return False, f"couldn’t read the command ({e})"
        if not argv:
            return False, "no command"
        ctx.run_dir.mkdir(parents=True, exist_ok=True)
        try:
            out = subprocess.run(argv, cwd=ctx.run_dir, capture_output=True, text=True, timeout=600, stdin=subprocess.DEVNULL)
        except FileNotFoundError:
            return False, f"{argv[0]} not found"
        except subprocess.TimeoutExpired:
            return False, "timed out after 10 minutes"
        tail = (out.stdout or out.stderr or "").strip()[-500:]
        return out.returncode == 0, tail or f"exit code {out.returncode}"

    def _record_artifacts(self, db: Session, job: Job, run: StageRun, run_dir: Path) -> None:
        if not run_dir.is_dir():
            return
        base = self.config.runs_dir / job.id
        for f in sorted(run_dir.rglob("*")):
            if f.is_file():
                kind = {"mcp.json": "mcp-config", "transcript.jsonl": "transcript", "stage-result.json": "stage-result"}.get(f.name, f.suffix.lstrip(".") or "file")
                db.add(Artifact(job_id=job.id, stage_run_id=run.id, kind=kind, path=f.relative_to(base).as_posix(), size=f.stat().st_size))
