"""/api/jobs: migrations, their pipeline (start, gates, re-run, stop), chat, checklist and scope."""

from __future__ import annotations

import getpass
import io
import json
import re
import shutil
import threading
import zipfile
from pathlib import Path
from typing import Annotated, Any, Literal
from urllib.parse import unquote

from bim_mcp.read import core as read
from bim_mcp.read import qlik as read_qlik
from bim_mcp.read import uploads
from bim_mcp.verify import core as verify
from starlette.concurrency import run_in_threadpool

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from pydantic import Field, model_validator
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..core import settings as settings_mod
from ..core.cleanup import safe_rmtree
from ..core.common import CamelModel, conflict, data_folder_for, log, not_found
from ..core.db import get_db, session_scope
from ..core.ids import next_job
from ..core.models import ChangeItem, DataSource, Job, Project, ScopeExclusion, StageMessage, StageRun, now
from ..pipeline import connections as conn_mod
from ..pipeline.orchestrator import job_input_dir, job_work_dir
from ..pipeline.stages import STAGE_NAMES, next_stage
from ..catalog.platforms import TOOL_IDS, route
from .views import connection_dict, job_dict, message_dict, stage_run_dict

router = APIRouter(prefix="/jobs")
DB = Annotated[Session, Depends(get_db)]


class SourceObject(CamelModel):
    """A report picked from the source connection's list."""

    id: str = Field(min_length=1, max_length=200)
    name: str = Field(min_length=1, max_length=300)
    kind: str | None = Field(None, max_length=40)
    folder: str | None = Field(None, max_length=300)


class JobIn(CamelModel):
    name: str = Field(min_length=1, max_length=200)
    project_id: str | None = None
    source_tool: str
    target_tool: str
    publish_to: Literal["workspace", "fabric"] | None = None
    source_connection_id: str | None = None
    target_connection_id: str | None = None
    source_object: SourceObject | None = None
    run_mode: Literal["Review each stage", "Automatic"] | None = None
    gates: dict[str, bool] | None = None
    start: bool = False

    @model_validator(mode="after")
    def _route(self) -> JobIn:
        if self.source_tool not in TOOL_IDS or self.target_tool not in TOOL_IDS:
            raise ValueError("Unknown source or target.")
        if not route(self.source_tool, self.target_tool):
            raise ValueError(f"{TOOL_IDS[self.source_tool][1]} can’t be migrated to {TOOL_IDS[self.target_tool][1]}: "
                             "there's no reader for the source, no writer for the target, or they're the same tool.")
        if self.publish_to == "fabric" and self.target_tool != "pb":
            raise ValueError("Fabric is a publish option for Power BI only.")
        if self.gates and set(self.gates) - set(STAGE_NAMES):
            raise ValueError("Unknown stage in gates.")
        if self.source_object and not self.source_connection_id:
            raise ValueError("A report picked from a connection needs that connection.")
        return self


class ConnectionPickIn(CamelModel):
    """Where one data source of the summary is: one of BI Migrator's database connections, or details typed in."""

    connection_id: str | None = None
    host: str | None = None
    port: str | None = None
    database: str | None = None
    schema_: str | None = Field(default=None, alias="schema")
    warehouse: str | None = None
    http_path: str | None = None
    path: str | None = None


class ReasonIn(CamelModel):
    reason: str | None = Field(None, max_length=4000)


class MessageIn(CamelModel):
    text: str = Field(min_length=1, max_length=8000)


class ChangeIn(CamelModel):
    done: bool


class ScopeIn(CamelModel):
    excluded: list[Annotated[str, Field(min_length=1, max_length=200)]] = Field(max_length=5000)
    reasons: dict[str, str] = Field(default_factory=dict)


def _job(db: Session, jid: str) -> Job:
    j = db.get(Job, jid)
    if not j:
        raise not_found("Migration", jid)
    return j


def _current_run(j: Job) -> StageRun | None:
    return j.stage_runs[-1] if j.stage_runs else None


def _orch(request: Request):  # noqa: ANN202
    return request.app.state.orchestrator


def _queue(request: Request, db: Session, j: Job, feedback: str | None = None) -> None:
    j.status, j.error, j.updated_at = "queued", None, now()
    db.commit()  # the worker must see "queued" before it picks the job up
    _orch(request).submit(j.id, feedback)


# ---------------------------------------------------------------------- read


@router.get("")
def list_jobs(db: DB, project: str | None = None, status: str | None = None) -> list[dict[str, Any]]:
    q = select(Job).order_by(Job.updated_at.desc())
    if project:
        q = q.where(Job.project_id == project)
    if status:
        q = q.where(Job.status == status)
    return [job_dict(db, j) for j in db.scalars(q)]


@router.get("/{jid}")
def get_job(jid: str, db: DB) -> dict[str, Any]:
    return job_dict(db, _job(db, jid), detail=True)


@router.get("/{jid}/messages")
def messages(jid: str, db: DB, after: Annotated[int, Query(ge=0)] = 0) -> list[dict[str, Any]]:
    _job(db, jid)
    rows = db.execute(
        select(StageMessage, StageRun.stage).join(StageRun).where(StageRun.job_id == jid, StageMessage.id > after).order_by(StageMessage.id).limit(500)
    )
    return [message_dict(m, stage) for m, stage in rows.all()]


# ---------------------------------------------------------------------- create and run


@router.post("", status_code=201)
def create_job(body: JobIn, request: Request, db: DB) -> dict[str, Any]:
    if body.project_id and not db.get(Project, body.project_id):
        raise HTTPException(422, f"Unknown project {body.project_id}")
    for cid in (body.source_connection_id, body.target_connection_id):
        if cid and not db.get(DataSource, cid):
            raise HTTPException(422, f"Unknown connection {cid}")
    s = settings_mod.load(db)
    j = Job(
        id=next_job(db, Job), project_id=body.project_id, name=body.name.strip(), source_tool=body.source_tool,
        target_tool=body.target_tool, publish_to=body.publish_to if body.target_tool == "pb" else None,
        source_connection_id=body.source_connection_id, target_connection_id=body.target_connection_id,
        source_object=body.source_object.model_dump() if body.source_object else None,
        run_mode=body.run_mode or s.run_mode, gates=body.gates or s.gates, status="draft",
    )
    db.add(j)
    log(db, "run", f"created the migration “{j.name}”", job=j)
    db.flush()
    if j.source_object and _fetchable(db, j):
        # Read the picked report straight away (like an upload); Pre-check starts once it's read.
        db.commit()
        _start_fetch(request, j.id, start=body.start)
        return job_dict(db, j, detail=True)
    if body.start:
        j.stage = STAGE_NAMES[0]
        log(db, "run", "started the migration", job=j)
        _queue(request, db, j)
    return job_dict(db, j, detail=True)


# ---------------------------------------------------------------------- reading a picked report


def _summary_after_read(request: Request, j: Job, *, start: bool) -> None:
    """Right after the report is read: queue the BI summary. Unless the migration was started, it stops after the
    summary (the summary-only marker) and Start carries on from Pre-check."""
    from ..pipeline.orchestrator import summary_only_marker  # noqa: PLC0415

    cfg = request.app.state.config
    work = job_work_dir(cfg, j.id)
    (work / "01-read" / "source-extract.json").unlink(missing_ok=True)  # rebuilt from the new read
    marker = summary_only_marker(cfg, j.id)
    marker.parent.mkdir(parents=True, exist_ok=True)
    if start:
        marker.unlink(missing_ok=True)
    else:
        marker.write_text("", encoding="utf-8")
    j.stage, j.status, j.error, j.updated_at = STAGE_NAMES[0], "queued", None, now()


def _fetchable(db: Session, j: Job) -> bool:
    """bim-read can fetch the picked report itself: a Qlik Cloud app through an API-key connection."""
    c = db.get(DataSource, j.source_connection_id) if j.source_connection_id else None
    return bool(c and c.secret_enc and j.source_tool == "ql" and c.tool == "ql" and c.auth == "API key" and j.source_object)


def _read_marker(request: Request, jid: str) -> tuple[Path, Path]:
    base = request.app.state.config.runs_dir / jid
    return base / "reading", base / "read-error.txt"


def _start_fetch(request: Request, jid: str, *, start: bool) -> None:
    """Fetches the picked app into runs/<job>/input in a background thread, analyses it, then (optionally) starts."""
    app = request.app
    reading, failed = _read_marker(request, jid)
    reading.parent.mkdir(parents=True, exist_ok=True)
    reading.write_text("", encoding="utf-8")
    failed.unlink(missing_ok=True)

    def work() -> None:
        from bim_mcp.read.qlik_cloud import FetchError, fetch_app  # noqa: PLC0415

        sessions, cfg = app.state.sessions, app.state.config
        try:
            with session_scope(sessions) as db:
                j = db.get(Job, jid)
                c = db.get(DataSource, j.source_connection_id)
                host, key, so, tgt = c.host, app.state.secrets.open(c.secret_enc), dict(j.source_object), j.target_tool
                via = f"Qlik Cloud · {c.name}"
            dest = job_input_dir(cfg, jid)
            # Fetch beside the current copy and swap it in only once the fetch worked: a failed read keeps the last good copy.
            fresh = dest.with_name(dest.name + ".new")
            if fresh.is_dir():
                shutil.rmtree(fresh)
            try:
                fetched = fetch_app(host, key, so["id"], fresh / re.sub(r"[^A-Za-z0-9_. -]+", "_", so.get("name") or "app")[:80])
            except BaseException:
                shutil.rmtree(fresh, ignore_errors=True)
                raise
            if dest.is_dir():
                shutil.rmtree(dest)
            fresh.rename(dest)
            analysis = read.analyse_input("ql", dest, tgt, via)
            empty = fetched.get("nothingToMigrate")
            if empty:
                analysis["blocker"] = empty
            (dest.parent / "analysis.json").write_text(json.dumps(analysis, ensure_ascii=False), encoding="utf-8")
            with session_scope(sessions) as db:
                j = db.get(Job, jid)
                if not j:
                    return
                inv = {i["l"]: i["n"] for i in analysis["inventory"]}
                j.items_todo = len(analysis["scopeItems"])
                log(db, "run", f"read “{so.get('name')}” from {via}", job=j,
                    detail=f"{inv.get('Sheets', 0)} sheets · {inv.get('Objects', 0)} objects · {inv.get('Master measures', 0)} master measures · complexity {analysis['complexity']['level']}")
                go = j.status == "draft"
                if go and empty:
                    # Don't spend an agent run on an app with nothing in it; the Analysis tab says why.
                    log(db, "run", "didn’t start: the app has nothing to migrate", job=j, detail=empty)
                    go = False
                if go:
                    _summary_after_read(request, j, start=start)
                    log(db, "run", "started the migration" if start else "writing the BI summary (the migration starts when you press Start)", job=j)
            if go:
                app.state.orchestrator.submit(jid)
        except (FetchError, read.ReadError) as e:
            failed.write_text(str(e), encoding="utf-8")
            with session_scope(sessions) as db:
                j = db.get(Job, jid)
                if j:
                    log(db, "run", "couldn’t read the picked report", job=j, detail=str(e)[:2000])
        except Exception as e:  # noqa: BLE001 — never leave "reading" forever
            failed.write_text(f"Internal error: {e}", encoding="utf-8")
        finally:
            reading.unlink(missing_ok=True)

    threading.Thread(target=work, name=f"bim-fetch-{jid}", daemon=True).start()


@router.post("/{jid}/source/fetch", status_code=202)
def fetch_source(jid: str, request: Request, db: DB) -> dict[str, Any]:
    """Reads the picked report from its connection again (Analysis → Read the app again)."""
    j = _job(db, jid)
    if j.status in ("running", "queued"):
        raise conflict("The source can’t change while a stage is running.")
    if not _fetchable(db, j):
        raise HTTPException(409, "This migration has no picked report BI Migrator can read itself.")
    _start_fetch(request, j.id, start=False)
    return {"reading": True}


class ConnectionsIn(CamelModel):
    # Omit a field to keep it; null clears it.
    source_connection_id: str | None = None
    target_connection_id: str | None = None


@router.patch("/{jid}/connections")
def set_connections(jid: str, body: ConnectionsIn, db: DB) -> dict[str, Any]:
    """Which saved connections the agent signs in with: the source for Pre-check, the target for building and parity."""
    j = _job(db, jid)
    if j.status in ("running", "queued"):
        raise conflict("Connections can’t change while a stage is running.")
    data = body.model_dump(exclude_unset=True)
    for field_, tool in (("source_connection_id", j.source_tool), ("target_connection_id", j.target_tool)):
        if field_ not in data:
            continue
        cid = data[field_]
        c = db.get(DataSource, cid) if cid else None
        if cid and not c:
            raise HTTPException(422, f"Unknown connection {cid}")
        if c and (c.kind != "bi" or (c.tool != tool and not (tool == "pb" and c.tool == "fb"))):
            raise HTTPException(422, f"“{c.name}” isn’t a {TOOL_IDS[tool][1]} connection.")
        setattr(j, field_, cid)
        log(db, "setup", f"{'set' if c else 'cleared'} the {'source' if field_.startswith('source') else 'target'} connection"
            + (f" to “{c.name}”" if c else ""), job=j)
    j.updated_at = now()
    db.flush()
    return job_dict(db, j, detail=True)


@router.get("/{jid}/connect")
def connect_view(jid: str, request: Request, db: DB) -> dict[str, Any]:
    """The Connect tab: the source and target connections, the warehouses the source reads, this computer."""
    from ..pipeline.doctor import run_doctor  # noqa: PLC0415

    j = _job(db, jid)
    ends = []
    for role, cid, tool in (("Source", j.source_connection_id, j.source_tool), ("Target", j.target_connection_id, j.target_tool)):
        c = db.get(DataSource, cid) if cid else None
        ends.append({"role": role, "tool": tool, "connection": connection_dict(db, c) if c else None,
                     "uploaded": role == "Source" and job_input_dir(request.app.state.config, j.id).is_dir()})
    # Warehouses and tables from the source extract, once Pre-check has written it.
    ex = verify.load_json(job_work_dir(request.app.state.config, j.id) / verify.EXTRACT)
    sources: list[dict[str, Any]] = []
    if isinstance(ex, dict):
        by_conn: dict[str, list[str]] = {}
        for t in ex.get("tables") or []:
            by_conn.setdefault(str(t.get("connection") or ""), []).append(str(t.get("name") or t.get("id")))
        for cn in ex.get("connections") or []:
            sources.append({"name": cn.get("id"), "type": cn.get("type"), "where": " / ".join(str(x) for x in (cn.get("database"), cn.get("schema")) if x),
                            "tables": by_conn.pop(str(cn.get("id")), []), "note": cn.get("note")})
        for k, tabs in by_conn.items():
            sources.append({"name": k or "No connection", "type": "inline or file" if not k else "", "where": "", "tables": tabs, "note": None})
    options = [connection_dict(db, c) for c in db.scalars(select(DataSource).where(DataSource.kind == "bi"))]
    work = job_work_dir(request.app.state.config, j.id)
    return {"ends": ends, "dataSources": sources, "extracted": isinstance(ex, dict),
            # where each summary data source is, as Pre-check resolved it (connections.json), and the picks made here
            "resolved": conn_mod.load(work).get("dataSources") or {}, "picks": conn_mod.load(work).get("picks") or {},
            "machine": run_doctor(request.app.state.config.data_dir, _orch(request).agent.name, request.app.state.config.skills_dir),
            "options": options}


@router.put("/{jid}/connections/{ds_id}")
def pick_connection(jid: str, ds_id: str, body: ConnectionPickIn, request: Request, db: DB) -> dict[str, Any]:
    """Says where a data source is (an empty body clears the pick). `ds_id` is a summary data source id (applied
    when Pre-check runs again), or the source tool's connection name / `*` (applied when the BI summary is compiled
    again: the compiler needs it to read which warehouse table or SQL each table uses)."""
    j = _job(db, jid)
    work = job_work_dir(request.app.state.config, j.id)
    s = verify.load_json(work / verify.SUMMARY)
    ids = {str(d.get("id")) for d in ((s or {}).get("data_sources") or []) if isinstance(d, dict)} if isinstance(s, dict) else set()
    summary_level = ds_id in ids
    if body.connection_id:
        c = db.get(DataSource, body.connection_id)
        if not c or c.kind != "db":
            raise not_found("Database connection", body.connection_id)
        value: dict[str, Any] | None = {"connectionId": c.id}
        what = f"your {c.name} connection"
    else:
        fields = {"host": body.host, "port": body.port, "database": body.database, "schema": body.schema_, "warehouse": body.warehouse,
                  "httpPath": body.http_path, "path": body.path}
        value = {k: v.strip() for k, v in fields.items() if v and v.strip()} or None
        what = ", ".join(f"{k} {v}" for k, v in (value or {}).items()) or "nothing (cleared)"
    conn_mod.pick(work, ds_id, value)
    log(db, "change", f"set where {'data source' if summary_level else 'source connection'} {ds_id} is: {what}", job=j,
        detail="Applied when Pre-check runs again." if summary_level else "Applied when the BI summary runs again (Re-run from BI summary).")
    return {"picks": conn_mod.load(work).get("picks") or {}, "appliesAt": "Pre-check" if summary_level else "BI summary"}


@router.delete("/{jid}", status_code=204)
def delete_job(jid: str, request: Request, db: DB) -> None:
    """Removes a migration, its stage history and its run folder (uploads, hand-off files, build)."""
    j = _job(db, jid)
    if j.status in ("running", "queued"):
        raise conflict("Stop the migration before deleting it.")
    folder = request.app.state.config.runs_dir / j.id
    log(db, "run", f"deleted the migration “{j.name}”", detail=j.id)
    db.delete(j)
    db.flush()
    safe_rmtree(folder)  # the runs' skill links point into skills/: unlink them, never follow


@router.post("/{jid}/start")
def start(jid: str, request: Request, db: DB) -> dict[str, Any]:
    from ..pipeline.orchestrator import summary_only_marker  # noqa: PLC0415

    j = _job(db, jid)
    marker = summary_only_marker(request.app.state.config, j.id)
    if marker.exists() and j.status in ("queued", "running") and j.stage == STAGE_NAMES[0]:
        marker.unlink(missing_ok=True)
        log(db, "run", "started the migration; it carries on after the BI summary", job=j)
        return job_dict(db, j, detail=True)
    if j.status != "draft":
        raise conflict(f"This migration has already started ({j.status}).")
    reading, read_failed = _read_marker(request, j.id)
    if reading.exists():
        raise conflict("Still reading the report from the source. Start it once Analysis shows what was read.")
    if read_failed.is_file() and _fetchable(db, j) and not read_qlik.find_export(job_input_dir(request.app.state.config, j.id)):
        raise conflict(f"BI Migrator couldn’t read the report from the source: {read_failed.read_text(encoding='utf-8').strip()} "
                       "Fix the connection (Connections), then Analysis → Read the app again.")
    af = _analysis_file(request, j)
    blocker = json.loads(af.read_text(encoding="utf-8")).get("blocker") if af.is_file() else None
    if blocker:
        raise conflict(f"Nothing to migrate. {blocker}")
    marker.unlink(missing_ok=True)
    summary_done = j.stage == "Pre-check" and any(r.stage == STAGE_NAMES[0] and r.status == "passed" for r in j.stage_runs)
    j.stage = "Pre-check" if summary_done else STAGE_NAMES[0]
    log(db, "run", "started the migration" + (" from Pre-check (the BI summary is ready)" if summary_done else ""), job=j)
    _queue(request, db, j)
    return job_dict(db, j, detail=True)


@router.post("/{jid}/restart")
def restart(jid: str, request: Request, db: DB) -> dict[str, Any]:
    """Starts the migration over: clears what the stages wrote (extract, summary, build, sign-offs), reads the
    report again (a picked report is fetched fresh from the source) and runs every stage from the BI summary.
    Your answers to the summary's questions are kept; the stage history stays for the record."""
    j = _job(db, jid)
    if j.status in ("running", "queued"):
        raise conflict("Stop the running stage first.")
    cfg = request.app.state.config
    work = job_work_dir(cfg, j.id)
    if work.is_dir():
        for child in list(work.iterdir()):
            if child.name == "answers.json":
                continue
            if child.is_dir():
                safe_rmtree(child)
            else:
                child.unlink(missing_ok=True)
    run = _current_run(j)
    if run and run.status == "waiting":
        run.status = "superseded"
    j.status, j.stage, j.error, j.updated_at = "draft", None, None, now()
    log(db, "run", "restarted the migration from the beginning", job=j)
    if j.source_object and _fetchable(db, j):
        db.commit()
        _start_fetch(request, j.id, start=True)
        return job_dict(db, j, detail=True)
    j.stage = STAGE_NAMES[0]
    _queue(request, db, j)
    return job_dict(db, j, detail=True)


@router.post("/{jid}/approve")
def approve(jid: str, request: Request, db: DB) -> dict[str, Any]:
    j = _job(db, jid)
    run = _current_run(j)
    if j.status != "waiting" or not run or run.status != "waiting":
        raise conflict("Nothing is waiting for approval.")
    stage = run.stage
    if stage == "Semantic model":
        from ..pipeline.orchestrator import desktop_connected  # noqa: PLC0415

        p = route(j.source_tool, j.target_tool)
        stats = run.stats or {}
        # The compiler builds the whole model offline, and a dry run builds nothing: neither has a Desktop part 2.
        one_pass = (stats.get("agent") == "compile" or bool(stats.get("dryRun"))
                    or request.app.state.orchestrator.agent.name == "dry-run")
        if p and p["writeKey"] == "powerbi" and not one_pass and not desktop_connected(job_work_dir(request.app.state.config, j.id)):
            raise conflict("Connect the project in Power BI Desktop first (the card on the Pipeline): the model is finished in the open file.")
    run.status = "approved"
    if stage == SUMMARY_STAGE:
        # The hub's review gate: bi-write-handoff builds only once review.md records the approval.
        if verify.record_approval(job_work_dir(request.app.state.config, j.id), _reviewer()):
            log(db, "approval", "approved the BI summary (recorded in 02-summary/review.md)", job=j)
    nxt = next_stage(stage)
    if nxt is None:
        j.status, j.updated_at = "published", now()
        log(db, "publish", f"approved the {stage} gate; published", job=j)
        db.flush()
        return job_dict(db, j, detail=True)
    log(db, "approval", f"approved the {stage} gate", job=j)
    j.stage = nxt
    _queue(request, db, j)
    return job_dict(db, j, detail=True)


@router.post("/{jid}/reject")
def reject(jid: str, body: ReasonIn, request: Request, db: DB) -> dict[str, Any]:
    j = _job(db, jid)
    run = _current_run(j)
    if j.status != "waiting" or not run or run.status != "waiting":
        raise conflict("Nothing is waiting for approval.")
    run.status, run.reject_reason = "rejected", (body.reason or "").strip() or None
    if run.stage == SUMMARY_STAGE and run.reject_reason:
        verify.record_feedback(job_work_dir(request.app.state.config, j.id), _reviewer(), run.reject_reason)
    j.status, j.updated_at = "rejected", now()
    log(db, "approval", f"rejected the {run.stage} gate", job=j, detail=body.reason)
    db.flush()
    return job_dict(db, j, detail=True)


@router.post("/{jid}/rerun")
def rerun(jid: str, body: ReasonIn, request: Request, db: DB) -> dict[str, Any]:
    j = _job(db, jid)
    if j.status not in ("waiting", "rejected", "failed", "cancelled"):
        raise conflict(f"Can’t re-run while the migration is {j.status}.")
    run = _current_run(j)
    if run and run.status == "waiting":
        run.status = "superseded"
    # Passed on with the re-run: why it was rejected, notes typed in the chat since the last run,
    # and anything typed now.
    notes: list[str] = []
    if run:
        if run.status == "rejected" and run.reject_reason:
            notes.append(run.reject_reason)
        notes += [m.text for m in run.messages if m.role == "user"]
    feedback = "\n".join(x for x in [*notes, body.reason or ""] if x.strip()) or None
    log(db, "run", f"re-ran the {j.stage} stage", job=j, detail=body.reason)
    _queue(request, db, j, feedback)
    return job_dict(db, j, detail=True)


class RerunFromIn(CamelModel):
    stage: str
    reason: str | None = Field(None, max_length=4000)


@router.post("/{jid}/rerun-from")
def rerun_from(jid: str, body: RerunFromIn, request: Request, db: DB) -> dict[str, Any]:
    """Go back to any stage and run the pipeline again from there (later stages run again after it)."""
    j = _job(db, jid)
    if body.stage not in STAGE_NAMES:
        raise HTTPException(422, "Unknown stage.")
    if j.status in ("running", "queued"):
        raise conflict("Stop the running stage first.")
    if j.status == "draft":
        raise conflict("Start the migration first.")
    run = _current_run(j)
    if run and run.status == "waiting":
        run.status = "superseded"
    # Requests typed in the chat about this stage (its latest run) or the current one go along as feedback.
    target = next((r for r in reversed(j.stage_runs) if r.stage == body.stage), None)
    notes = [m.text for r in {x.id: x for x in (target, run) if x}.values() for m in r.messages if m.role == "user"]
    feedback = "\n".join(x for x in [*notes, body.reason or ""] if x.strip()) or None
    j.stage = body.stage
    if STAGE_NAMES.index(body.stage) <= STAGE_NAMES.index("Semantic model"):
        from ..pipeline.orchestrator import desktop_marker  # noqa: PLC0415

        desktop_marker(job_work_dir(request.app.state.config, j.id)).unlink(missing_ok=True)
    log(db, "run", f"went back to {body.stage} and re-ran from there", job=j, detail=body.reason)
    _queue(request, db, j, feedback)
    return job_dict(db, j, detail=True)


class AskIn(CamelModel):
    text: str = Field(min_length=1, max_length=4000)
    stage: str | None = None


@router.post("/{jid}/ask", status_code=202)
def ask(jid: str, body: AskIn, request: Request, db: DB) -> dict[str, Any]:
    """Ask for changes: the message is kept (it goes to the agent on the next re-run) and a chatbot answers it."""
    j = _job(db, jid)
    run = next((r for r in reversed(j.stage_runs) if not body.stage or r.stage == body.stage), None) or _current_run(j)
    if not run:
        raise conflict("Start the migration first: the chat is about what a stage did.")
    msg = StageMessage(stage_run_id=run.id, role="user", text=body.text)
    db.add(msg)
    log(db, "agent", f"asked for changes in {run.stage}", job=j, detail=body.text[:2000])
    db.commit()
    from ..pipeline.chatbot import answer_async  # noqa: PLC0415

    answer_async(request.app, j.id, run.id, body.text)
    return {"messageId": msg.id, "stageRunId": run.id}


@router.post("/{jid}/cancel")
def cancel(jid: str, request: Request, db: DB) -> dict[str, Any]:
    j = _job(db, jid)
    if j.status not in ("queued", "running"):
        raise conflict("This migration isn’t running.")
    if j.status == "queued":
        j.status, j.updated_at = "cancelled", now()
    log(db, "run", "stopped the migration", job=j)
    db.commit()
    _orch(request).cancel(j.id)
    return job_dict(db, j, detail=True)


@router.post("/{jid}/messages", status_code=201)
def post_message(jid: str, body: MessageIn, db: DB) -> dict[str, Any]:
    """A note to the agent. It is passed on as feedback the next time the stage runs."""
    j = _job(db, jid)
    run = _current_run(j)
    if not run:
        raise conflict("The migration hasn’t started yet.")
    m = StageMessage(stage_run_id=run.id, role="user", text=body.text.strip())
    db.add(m)
    log(db, "agent", "sent the agent a note", job=j, detail=body.text[:500])
    db.flush()
    return message_dict(m, run.stage)


# ---------------------------------------------------------------------- stages, checklist and scope


@router.get("/{jid}/stages")
def stages(jid: str, db: DB) -> list[dict[str, Any]]:
    return [stage_run_dict(r) for r in _job(db, jid).stage_runs]


@router.get("/{jid}/changes")
def changes(jid: str, db: DB) -> list[dict[str, Any]]:
    return [{"id": c.id, "group": c.group, "title": c.title, "detail": c.detail, "done": c.done} for c in _job(db, jid).changes]


@router.patch("/{jid}/changes/{cid}")
def set_change(jid: str, cid: str, body: ChangeIn, db: DB) -> dict[str, Any]:
    j = _job(db, jid)
    c = db.get(ChangeItem, cid)
    if not c or c.job_id != jid:
        raise not_found("Change", cid)
    if c.done != body.done:
        c.done = body.done
        log(db, "change", f"{'ticked' if body.done else 'unticked'} “{c.title}”", job=j)
    db.flush()
    return {"id": c.id, "group": c.group, "title": c.title, "detail": c.detail, "done": c.done}


# ---------------------------------------------------------------------- source export (bim-read)


def _analysis_file(request: Request, j: Job) -> Path:
    return job_input_dir(request.app.state.config, j.id).parent / "analysis.json"


def _read_from(db: Session, j: Job, upload_name: str | None = None) -> str:
    if upload_name:
        return f"Uploaded export · {upload_name}"
    c = db.get(DataSource, j.source_connection_id) if j.source_connection_id else None
    return f"Uploaded export{(' · ' + c.name) if c else ''}"


@router.put("/{jid}/source")
async def upload_source(jid: str, request: Request, db: DB) -> dict[str, Any]:
    """The source report as a file (Content-Type: application/zip or application/octet-stream), for every
    source tool, the files ATA takes for it (bim_mcp.read.uploads.UPLOADS): a .zip is unzipped, a .qvf,
    .twbx, .pbit … is kept as it is. Upload name goes in X-Filename. Replaces any earlier upload.
    A Qlik app is read with bim-read and the analysis returned; other sources are checked, packed files
    get a readable copy, and the agent reads them in Pre-check (reason "uploaded")."""
    j = _job(db, jid)
    if not read.supported(j.source_tool) and not uploads.known(j.source_tool):
        raise HTTPException(422, f"{TOOL_IDS[j.source_tool][1]} can’t be uploaded yet; pick its report from a connection instead.")
    if j.status in ("running", "queued"):
        raise conflict("The source can’t change while a stage is running.")
    if (request.headers.get("content-type") or "").split(";")[0].strip() not in ("application/zip", "application/x-zip-compressed", "application/octet-stream"):
        raise HTTPException(415, "Send the file as it is (Content-Type: application/zip or application/octet-stream).")
    data = bytearray()
    async for chunk in request.stream():
        data.extend(chunk)
        if len(data) > read.MAX_ZIP_BYTES:
            raise HTTPException(413, f"The file is larger than {read.MAX_ZIP_BYTES // 1024 // 1024} MB.")
    dest = job_input_dir(request.app.state.config, j.id)
    name = unquote(request.headers.get("x-filename") or "").replace("\\", "/").split("/")[-1][:200] or None
    if not read.supported(j.source_tool):
        try:
            await run_in_threadpool(read.unpack_upload, bytes(data), dest, name, j.source_tool)
            up = await run_in_threadpool(uploads.describe, j.source_tool, dest, name)
        except read.ReadError as e:
            if dest.is_dir():
                shutil.rmtree(dest, ignore_errors=True)
            uploads.forget(dest)
            raise HTTPException(422, str(e)) from None
        log(db, "run", f"added the {TOOL_IDS[j.source_tool][1]} files “{up['upload']}”", job=j,
            detail="\n".join([f"{up['fileCount']} file(s)", *up["notes"]]))
        db.flush()
        return {"available": False, "reason": "uploaded", "source": TOOL_IDS[j.source_tool][1], **up}
    try:
        await run_in_threadpool(read.unpack_upload, bytes(data), dest, name)
        analysis = await run_in_threadpool(read.analyse_input, j.source_tool, dest, j.target_tool, _read_from(db, j, name))
    except read.ReadError as e:
        raise HTTPException(422, str(e)) from None
    _analysis_file(request, j).write_text(json.dumps(analysis, ensure_ascii=False), encoding="utf-8")
    inv = {i["l"]: i["n"] for i in analysis["inventory"]}
    j.items_todo = len(analysis["scopeItems"])
    log(db, "run", f"added the {TOOL_IDS[j.source_tool][1]} export “{analysis['app']}”", job=j,
        detail=f"{inv.get('Sheets', 0)} sheets · {inv.get('Objects', 0)} objects · {inv.get('Master measures', 0)} master measures · complexity {analysis['complexity']['level']}")
    if j.status == "draft":
        _summary_after_read(request, j, start=False)
        log(db, "run", "writing the BI summary (the migration starts when you press Start)", job=j)
        db.commit()
        request.app.state.orchestrator.submit(j.id)
    db.flush()
    return {"available": True, **analysis}


@router.post("/{jid}/source/read")
async def reread_source(jid: str, request: Request, db: DB) -> dict[str, Any]:
    """Reads the uploaded export again (after the read skill in skills/ changed, say)."""
    j = _job(db, jid)
    dest = job_input_dir(request.app.state.config, j.id)
    if not dest.is_dir() or not (read.supported(j.source_tool) or uploads.known(j.source_tool)):
        raise HTTPException(409, "There's no uploaded export to read. Upload one first.")
    if not read.supported(j.source_tool):
        try:
            up = await run_in_threadpool(uploads.describe, j.source_tool, dest, (uploads.described(dest) or {}).get("upload"))
        except read.ReadError as e:
            raise HTTPException(422, str(e)) from None
        return {"available": False, "reason": "uploaded", "source": TOOL_IDS[j.source_tool][1], **up}
    try:
        analysis = await run_in_threadpool(read.analyse_input, j.source_tool, dest, j.target_tool, _read_from(db, j))
    except read.ReadError as e:
        raise HTTPException(422, str(e)) from None
    _analysis_file(request, j).write_text(json.dumps(analysis, ensure_ascii=False), encoding="utf-8")
    j.items_todo = len(analysis["scopeItems"])
    log(db, "run", f"read the {TOOL_IDS[j.source_tool][1]} export again", job=j)
    db.flush()
    return {"available": True, **analysis}


@router.get("/{jid}/analysis")
def analysis(jid: str, request: Request, db: DB) -> dict[str, Any]:
    """What bim-read found in the uploaded source, or why there's nothing yet."""
    j = _job(db, jid)
    if not read.supported(j.source_tool):
        src = TOOL_IDS[j.source_tool][1]
        if not uploads.known(j.source_tool):
            return {"available": False, "reason": "unsupported", "source": src}
        dest = job_input_dir(request.app.state.config, j.id)
        up = uploads.described(dest) if dest.is_dir() else None
        if up:
            return {"available": False, "reason": "uploaded", "source": src, **up}
        u = uploads.UPLOADS[j.source_tool]
        return {"available": False, "reason": "no-input", "source": src, "input": u["hint"], "accept": u["accept"], "help": u.get("help")}
    reading, failed = _read_marker(request, j.id)
    if reading.exists():
        return {"available": False, "reason": "reading", "source": TOOL_IDS[j.source_tool][1], "object": j.source_object}
    f = _analysis_file(request, j)
    if not f.is_file() and failed.is_file():
        return {"available": False, "reason": "read-failed", "source": TOOL_IDS[j.source_tool][1], "object": j.source_object,
                "error": failed.read_text(encoding="utf-8")[:1000]}
    if not f.is_file():
        return {"available": False, "reason": "no-input", "source": TOOL_IDS[j.source_tool][1], "input": read.READERS[j.source_tool]["input"],
                "accept": uploads.UPLOADS[j.source_tool]["accept"]}
    return {"available": True, **json.loads(f.read_text(encoding="utf-8"))}


@router.delete("/{jid}/source", status_code=204)
def remove_source(jid: str, request: Request, db: DB) -> None:
    j = _job(db, jid)
    if j.status in ("running", "queued"):
        raise conflict("The source can’t change while a stage is running.")
    dest = job_input_dir(request.app.state.config, j.id)
    if dest.is_dir():
        shutil.rmtree(dest)
    uploads.forget(dest)
    _analysis_file(request, j).unlink(missing_ok=True)
    log(db, "run", "removed the uploaded source export", job=j)


# ---------------------------------------------------------------------- review (bim-verify)

SUMMARY_STAGE = "Pre-check"  # approving this gate approves the BI summary (written by the stage before it)


class SignoffIn(CamelModel):
    kind: Literal["gaps", "parity"]
    id: str = Field(min_length=1, max_length=40)
    decision: Literal["accepted", "fixed-by-hand", "deferred", "recreated"]
    reason: str = Field(min_length=1, max_length=2000)


def _reviewer() -> str:
    """Who agreed: this computer's account name (BI Migrator is single-user and local)."""
    try:
        return getpass.getuser() or "BI Migrator user"
    except Exception:  # noqa: BLE001 — no login name available
        return "BI Migrator user"


@router.get("/{jid}/review")
def review(jid: str, request: Request, db: DB) -> dict[str, Any]:
    """What needs a person: the summary's and the write report's gaps, and the parity results, with their sign-off."""
    j = _job(db, jid)
    p = route(j.source_tool, j.target_tool)
    target = p["writeKey"] if p else None
    work = job_work_dir(request.app.state.config, j.id)
    return {
        "pair": p["skill"] if p else None, "target": target, "supported": bool(p), "hasOutputs": verify.has_outputs(work),
        "summaryApproved": verify.summary_approved(work),
        "decisions": list(verify.DECISIONS),
        "gaps": verify.list_gaps(work, target),
        "parity": verify.list_parity(work, target),
    }


# What each built-in check compares, in the person's terms (Customize → Utilities ids).
CHECKED_AGAINST: dict[str, tuple[str, str]] = {
    "precheck": ("What the build needs", "The BI summary (covers the extract, data sources the target can reach, blocking questions answered) and what Semantic model and the later stages use on this computer"),
    "needs": ("What this stage is about to use", "This computer and the skills, only for this stage (the full check is Settings → Check this computer)"),
    "ut1": ("This computer's runtimes and CLIs", "What the route's skills need: Python 3.11+ and Node.js 22+ (required), Ruby, uv and the vendor CLIs (warnings), and the skills"),
    "ut2": ("The warehouse the target will query", "The source's tables and anchor values"),
    "ut12": ("01-read/source-extract.json", "skills/contracts/source-extract.schema.json (required keys, types), and at least one table"),
    "ut3": ("02-summary/bi-summary.json, .md and review.md", "contracts/bi-summary.schema.json, and every table, calculation, page and visual id in 01-read/source-extract.json (nothing silently dropped)"),
    "ut13": ("03-write-<target>/build-plan.md and build/", "Every item in 02-summary/bi-summary.json"),
    "ut7": ("The number checks in 03-write-<target>/write-report.json", "The summary's parity_checks: source numbers vs the built target, within the number tolerance; or a person's sign-off"),
    "ut8": ("Gaps in the summary and the write report", "Decisions recorded in signoff.json (who agreed, and why)"),
    "ut4": ("Every DAX measure the model stage wrote", "DAX formatting rules (not built yet, so it is skipped)"),
    "ut5": ("The built pages' layout and filter controls", "Overlaps and broken controls (not built yet, so it is skipped)"),
    "ut6": ("Screenshots of each page in both tools", "The look-alike threshold in Settings (not built yet, so it is skipped)"),
    "ut9": ("Anything that couldn't be carried over", "The Changes required list (not built yet, so it is skipped)"),
    "ut10": ("What each stage checked and why", "The evidence ledger (not built yet, so it is skipped)"),
    "ut11": ("Changes required and what was converted", "A Markdown notes file (not built yet, so it is skipped)"),
}

STAGE_OUTPUTS: dict[str, list[tuple[str, str]]] = {
    "BI summary": [("01-read/source-extract.json", "The source extract the summary is written from"),
                   ("02-summary/bi-summary.json", "The BI summary (what the build follows)"),
                   ("02-summary/bi-summary.md", "The same summary, for people"), ("02-summary/review.md", "Open questions and approvals")],
    "Pre-check": [("01-read/source-extract.json", "The source extract, rebuilt"), ("01-read/read-notes.md", "What was read, how, and anything that failed"),
                  ("01-read/raw", "Untouched source files"), ("01-read/native", "The reader's own output")],
    "Semantic model": [("03-write-{t}/build-plan.md", "How each summary item maps to the target"), ("03-write-{t}/build", "The model (and the project around it)")],
    "Visuals and pages": [("03-write-{t}/build", "The report's pages and visuals, with the model")],
    "Validation": [("03-write-{t}/write-report.json", "What was built, number checks, new gaps"), ("03-write-{t}/write-report.md", "The same, for people"),
                   ("03-write-{t}/parity", "Number-check evidence")],
    "Publish": [("03-write-{t}/build", "The files you download")],
}


@router.get("/{jid}/checks")
def checks(jid: str, request: Request, db: DB, stage: str | None = None) -> dict[str, Any]:
    """A stage's outcome: did the agent finish (and why not), each check with what it compares, and the files it should leave."""
    from ..core.models import Extension  # noqa: PLC0415
    from ..pipeline.stages import SPEC_BY_NAME  # noqa: PLC0415

    j = _job(db, jid)
    name = stage or j.stage or STAGE_NAMES[0]
    if name not in STAGE_NAMES:
        raise HTTPException(422, "Unknown stage.")
    run = next((r for r in reversed(j.stage_runs) if r.stage == name), None)
    p = route(j.source_tool, j.target_tool)
    target = p["writeKey"] if p else "target"
    work = job_work_dir(request.app.state.config, j.id)

    agent: dict[str, Any] | None = None
    if run:
        st = run.stats or {}
        role = SPEC_BY_NAME[name].role
        finished = st.get("stopReason") in (None, "success") and run.status not in ("failed", "running", "interrupted", "cancelled")
        if run.status == "running":
            state, reason = "running", "The agent is working on it."
        elif role is None:
            state, reason = "pass", run.summary or "No agent runs at this stage."
        elif run.status == "interrupted":
            state, reason = "fail", "Stopped when BI Migrator closed before the agent finished."
        elif run.status == "cancelled":
            state, reason = "fail", "You stopped the stage."
        elif st.get("stopReason") not in (None, "success"):
            state, reason = "fail", j.error if run is _current_run(j) and j.error else (run.summary or "The agent didn't finish.")
        elif run.status == "failed" and isinstance(st.get("turns"), int) and st["turns"] >= settings_mod.load(db).max_turns:
            # Runs recorded before stop reasons were kept: hitting the step limit is the usual cause.
            from ..pipeline.agent import why_stopped  # noqa: PLC0415

            state, reason = "fail", why_stopped({"subtype": "error_max_turns", "num_turns": st["turns"]}, "", 1, settings_mod.load(db).max_turns)
        elif run.status == "failed":
            state, reason = "fail", (j.error if run is _current_run(j) and j.error else None) or run.summary or "The stage failed."
        else:
            state, reason = ("pass" if finished else "fail"), run.summary or ""
        agent = {"state": state, "reason": reason, "steps": st.get("turns"), "maxSteps": st.get("maxTurns"),
                 "costUsd": st.get("costUsd"), "seconds": st.get("seconds"), "attempt": run.attempt, "status": run.status,
                 "stopReason": st.get("stopReason"), "noAgent": st.get("agent") == "none", "quick": st.get("agent") == "quick"}

    # Checks that ran in this attempt (from their messages), then the enabled ones that didn't get to run.
    exts = {x.id: x for x in db.scalars(select(Extension).where(Extension.kind == "utility"))}
    rows: list[dict[str, Any]] = []
    seen: set[str] = set()
    for m in (run.messages if run else []):
        d = m.data or {}
        if m.role != "gate" or not d.get("utility"):
            continue
        xid = d["utility"]
        seen.add(xid)
        x = exts.get(xid)
        what, against = CHECKED_AGAINST.get(xid, ("The command's result", f"Exit code 0 from: {(x.config or {}).get('command', '') if x else ''}"))
        text = m.text.split(": ", 1)[1] if ": " in m.text else m.text
        state = "skip" if d.get("skipped") else ("pass" if d.get("ok") else "fail")
        lines = d.get("lines") or [ln for ln in text.splitlines()[1:] if ln.strip()]
        if xid in ("ut1", "needs", "precheck") and d.get("probes"):
            lines = [f"{'✓' if pr['state'] == 'pass' else '!' if pr['state'] == 'warn' else '✗'} {pr['name']}: {pr['detail']}" for pr in d["probes"]]
        rows.append({"id": xid, "name": d.get("name") or (x.name if x else xid), "when": d.get("when") or ((x.config or {}).get("when") if x else ""),
                     "blocking": bool(d.get("blocking")), "state": state, "result": text.splitlines()[0][:400] if text else "",
                     "what": what.replace("<target>", target), "against": against.replace("<target>", target),
                     "description": x.description if x else "", "lines": lines[:40]})
    for xid, x in exts.items():
        cfg = x.config or {}
        if xid in seen or xid == "ut1" or not x.enabled or cfg.get("stage") not in (name, "Every stage"):
            continue
        what, against = CHECKED_AGAINST.get(xid, ("The command's result", f"Exit code 0 from: {cfg.get('command', '')}"))
        why = ("The agent didn't finish, so checks after it didn't run." if agent and agent["state"] == "fail" and cfg.get("when") == "After"
               else "Hasn't run yet." if not run or run.status == "running" else "Didn't run in this attempt.")
        rows.append({"id": xid, "name": x.name, "when": cfg.get("when"), "blocking": bool(cfg.get("blocking")), "state": "notrun",
                     "result": why, "what": what.replace("<target>", target), "against": against.replace("<target>", target),
                     "description": x.description, "lines": []})
    order = {"Before": 0, "After": 1}
    rows.sort(key=lambda r: order.get(str(r.get("when")), 2))

    outputs = []
    for rel, what in STAGE_OUTPUTS.get(name, []):
        rel = rel.replace("{t}", target)
        f = work / rel
        n = sum(1 for x in f.rglob("*") if x.is_file()) if f.is_dir() else None
        outputs.append({"path": rel, "what": what, "present": f.is_file() or bool(n), "files": n,
                        "size": f.stat().st_size if f.is_file() else None})
    return {"stage": name, "agent": agent, "checks": rows, "outputs": outputs}


class AnswerIn(CamelModel):
    answer: str = Field("", max_length=4000)
    #: One of the question's options (its id). With needsText options, `answer` holds the typed part.
    option_id: str | None = Field(None, max_length=40)


def data_folder(j: Job) -> Path:
    """Where BI Migrator puts source data files the reviewer asked it to download."""
    return data_folder_for(j.name, j.id)


def _download_for(request: Request, db: Session, j: Job, source_id: str) -> str:
    """Downloads a Qlik Cloud data-files source's files to the data folder; returns the answer text."""
    from bim_mcp.read.qlik_cloud import FetchError, download_datafiles, file_codepages  # noqa: PLC0415

    work = job_work_dir(request.app.state.config, j.id)
    s = verify.load_json(work / verify.SUMMARY) or {}
    ds = next((d for d in s.get("data_sources") or [] if d.get("id") == source_id), None)
    if not ds or not ds.get("files"):
        raise conflict("The summary doesn't list the files of that source.")
    c = db.get(DataSource, j.source_connection_id) if j.source_connection_id else None
    if not c or c.tool != "ql" or not c.secret_enc:
        raise conflict("Downloading needs the migration's Qlik Cloud connection (Connect tab).")
    export = read_qlik.find_export(job_input_dir(request.app.state.config, j.id))
    script = (export / "script.qvs").read_text(encoding="utf-8", errors="replace") if export and (export / "script.qvs").is_file() else ""
    cps = file_codepages(script)
    files = []
    for f in ds["files"]:
        lib = f"lib://{source_id}/{f}"
        files.append((lib, cps.get(lib, 65001)))
    dest = data_folder(j)
    try:
        got = download_datafiles(c.host, request.app.state.secrets.open(c.secret_enc), files, dest)
    except FetchError as e:
        raise HTTPException(502, str(e)) from None
    enc = sorted({x["codepage"] for x in got})
    log(db, "run", f"downloaded {len(got)} data file(s) from Qlik Cloud", job=j,
        detail=f"{dest}\n" + "\n".join(f"{x['name']}: {x['lines']:,} lines, {x['bytes']:,} bytes" for x in got))
    return (f"Local folder: {dest}\\ holds the same {len(got)} files ({', '.join(x['name'] for x in got)}), copied from Qlik Cloud "
            f"{source_id}. Same format as the source; encodings (code pages): "
            + ", ".join(f"{x['name']} {x['codepage']}" for x in got)
            + ". Read them with the CSV connector, the folder path as a parameter; no sign-in is needed.")


def _apply_answer(request: Request, db: Session, j: Job, qid: str, body: AnswerIn) -> dict[str, Any]:
    from ..pipeline import questions as q  # noqa: PLC0415

    work = job_work_dir(request.app.state.config, j.id)
    text = body.answer.strip()
    if body.option_id:
        o = q.option(work, qid, body.option_id)
        if not o:
            raise not_found("Option", body.option_id)
        if o.get("action") == "download_datafiles":
            text = _download_for(request, db, j, o.get("source") or "")
        elif o.get("action") == "placeholder":
            text = q.PLACEHOLDER_ANSWER
        elif o.get("needsText"):
            if not text:
                raise HTTPException(422, f"Enter the {o['needsText'].lower()}.")
            text = f"{o['label']}: {text}"
        else:
            text = o["label"] + (f" ({text})" if text else "")
    try:
        item = q.answer(work, qid, text, _reviewer(), body.option_id)
    except KeyError:
        raise not_found("Question", qid) from None
    log(db, "approval", "answered a question" if text else "cleared an answer", job=j,
        detail=f"{item['question'][:300]}\n→ {text[:1000]}" if text else item["question"][:300])
    return item


def _resume_after_answers(request: Request, db: Session, j: Job) -> None:
    """Automatic: once no blocking question is open, a Pre-check that stopped on them carries on by itself."""
    from ..pipeline import questions as q  # noqa: PLC0415

    if j.status != "failed" or j.stage != "Pre-check":
        return
    if any(x["blocking"] and not x["answer"] for x in q.list_questions(job_work_dir(request.app.state.config, j.id))):
        return
    log(db, "run", "every blocking question is answered; carrying on", job=j)
    _queue(request, db, j)


@router.get("/{jid}/questions")
def questions(jid: str, request: Request, db: DB) -> dict[str, Any]:
    """The BI summary's open questions, with their options and the answers given in the app."""
    from ..pipeline import questions as q  # noqa: PLC0415

    j = _job(db, jid)
    items = q.list_questions(job_work_dir(request.app.state.config, j.id))
    return {"questions": items, "open": sum(1 for x in items if not x["answer"]),
            "blockingOpen": sum(1 for x in items if x["blocking"] and not x["answer"]), "placeholderAnswer": q.PLACEHOLDER_ANSWER}


@router.put("/{jid}/questions/{qid}")
def answer_question(jid: str, qid: str, body: AnswerIn, request: Request, db: DB) -> dict[str, Any]:
    """Answer (or clear) one open question, by option or in words. An option can act (download the data files,
    use a placeholder). Once every blocking question is answered, a stopped Pre-check carries on."""
    j = _job(db, jid)
    item = _apply_answer(request, db, j, qid, body)
    _resume_after_answers(request, db, j)
    db.flush()
    return item


@router.post("/{jid}/questions/recommended")
def answer_recommended(jid: str, request: Request, db: DB) -> dict[str, Any]:
    """Answers every open question that has a recommended option with it (actions included)."""
    from ..pipeline import questions as q  # noqa: PLC0415

    j = _job(db, jid)
    work = job_work_dir(request.app.state.config, j.id)
    n = 0
    for x in q.list_questions(work):
        rec = next((o for o in x["options"] if o.get("recommended")), None)
        if x["answer"] or not rec or rec.get("needsText"):
            continue
        _apply_answer(request, db, j, x["id"], AnswerIn(answer="", option_id=rec["id"]))
        n += 1
    _resume_after_answers(request, db, j)
    db.flush()
    return {"answered": n, **questions(jid, request, db)}


def _pbip(work: Path) -> Path | None:
    b = verify.write_dir(work, "powerbi") / "build"
    return next(iter(sorted(b.glob("*.pbip"))), None) if b.is_dir() else None


@router.get("/{jid}/desktop")
def desktop(jid: str, request: Request, db: DB) -> dict[str, Any]:
    """Power BI: what to open in Desktop, which source(s) to sign in to, and whether it's connected."""
    from ..pipeline.orchestrator import desktop_connected  # noqa: PLC0415

    j = _job(db, jid)
    p = route(j.source_tool, j.target_tool)
    if not p or p["writeKey"] != "powerbi":
        return {"applies": False}
    work = job_work_dir(request.app.state.config, j.id)
    s = verify.load_json(work / verify.SUMMARY)
    sources = [{k: d.get(k) for k in ("id", "type", "host", "port", "database", "schema", "warehouse", "path", "auth", "note")}
               for d in ((s or {}).get("data_sources") or []) if isinstance(d, dict)] if isinstance(s, dict) else []
    pbip = _pbip(work)
    return {"applies": True, "pbip": str(pbip) if pbip else None, "pbipName": pbip.name if pbip else None,
            "sources": sources, "connected": desktop_connected(work),
            "built": bool(pbip), "stage": j.stage, "state": j.status}


@router.post("/{jid}/desktop/open")
def desktop_open(jid: str, request: Request, db: DB) -> dict[str, Any]:
    """Opens the built project in Power BI Desktop on this computer (it asks for the source sign-in on refresh)."""
    import os  # noqa: PLC0415

    j = _job(db, jid)
    pbip = _pbip(job_work_dir(request.app.state.config, j.id))
    if not pbip:
        raise conflict("Nothing to open yet: Semantic model hasn't built the Power BI project.")
    if not hasattr(os, "startfile"):
        raise HTTPException(501, "Opening Power BI Desktop works on Windows only.")
    try:
        os.startfile(str(pbip))  # noqa: S606 — our own build output, opened with its registered app (Power BI Desktop)
    except OSError as e:
        raise HTTPException(500, f"Couldn’t open Power BI Desktop: {e}. Is it installed?") from None
    log(db, "run", "opened the project in Power BI Desktop", job=j, detail=pbip.name)
    return {"opened": str(pbip)}


@router.post("/{jid}/desktop/connected")
def desktop_connected_now(jid: str, request: Request, db: DB) -> dict[str, Any]:
    """The reviewer confirms: open in Desktop, signed in to the source, refreshed. Then Semantic model finishes the model there."""
    from ..pipeline.orchestrator import desktop_marker  # noqa: PLC0415

    j = _job(db, jid)
    if j.status in ("running", "queued"):
        raise conflict("A stage is running; wait for it to finish.")
    work = job_work_dir(request.app.state.config, j.id)
    pbip = _pbip(work)
    if not pbip:
        raise conflict("Nothing is built yet: Semantic model writes the project first.")
    f = desktop_marker(work)
    f.parent.mkdir(parents=True, exist_ok=True)
    f.write_text(json.dumps({"by": _reviewer(), "at": now().isoformat(), "pbip": str(pbip)}, indent=2), encoding="utf-8")
    log(db, "run", "connected the project in Power BI Desktop (signed in and refreshed)", job=j, detail=pbip.name)
    run = _current_run(j)
    if j.stage == "Semantic model" and j.status in ("waiting", "failed", "cancelled", "rejected"):
        if run and run.status == "waiting":
            run.status = "passed"  # part 1 (the offline model) is done; part 2 runs in the open file
        _queue(request, db, j)
    db.flush()
    return job_dict(db, j, detail=True)


@router.get("/{jid}/results")
def results(jid: str, request: Request, db: DB, stage: str | None = None) -> dict[str, Any]:
    """BI summary, Semantic model and later: what the stage converted, what it didn't, and what to do."""
    from ..pipeline.results import stage_results  # noqa: PLC0415

    j = _job(db, jid)
    name = stage or j.stage or STAGE_NAMES[0]
    if name not in STAGE_NAMES:
        raise HTTPException(422, "Unknown stage.")
    p = route(j.source_tool, j.target_tool)
    excluded = [e.item_key for e in db.scalars(select(ScopeExclusion).where(ScopeExclusion.job_id == j.id))]
    return stage_results(name, job_work_dir(request.app.state.config, j.id), p["writeKey"] if p else "target", excluded)


@router.get("/{jid}/report")
def report(jid: str, request: Request, db: DB) -> dict[str, Any]:
    """The Report tab: what the summary holds, what the writer built, number checks and gaps."""
    j = _job(db, jid)
    p = route(j.source_tool, j.target_tool)
    target = p["writeKey"] if p else ""
    work = job_work_dir(request.app.state.config, j.id)
    s = verify.load_json(work / verify.SUMMARY)
    wr = verify.load_json(verify.write_dir(work, target) / "write-report.json") if target else None
    summary = None
    if isinstance(s, dict):
        conf = {c: 0 for c in ("exact", "interpreted", "unresolved")}
        for k in ("calculated_fields", "metrics"):
            for i in s.get(k) or []:
                if isinstance(i, dict) and i.get("confidence") in conf:
                    conf[i["confidence"]] += 1
        summary = {
            "purpose": (s.get("purpose") or {}).get("english"), "approved": verify.summary_approved(work),
            "counts": {"Tables": len(s.get("tables") or []), "Metrics": len(s.get("metrics") or []),
                       "Calculated fields": len(s.get("calculated_fields") or []), "Pages": len(s.get("pages") or []),
                       "Visuals": sum(len((pg or {}).get("visuals") or []) for pg in s.get("pages") or []),
                       "Parity checks": len(s.get("parity_checks") or [])},
            "confidence": conf,
            "openQuestions": [q for q in s.get("open_questions") or [] if isinstance(q, dict)],
        }
    names = {i["id"]: i for i in (verify.summary_items(s) if isinstance(s, dict) else [])}
    built = None
    if isinstance(wr, dict):
        items = [{"id": str(i.get("id")), "kind": i.get("kind") or names.get(str(i.get("id")), {}).get("kind"),
                  "name": names.get(str(i.get("id")), {}).get("name") or i.get("target_name") or i.get("id"),
                  "status": i.get("status"), "targetName": i.get("target_name"), "note": i.get("note")}
                 for i in wr.get("items") or [] if isinstance(i, dict)]
        by_status: dict[str, int] = {}
        for i in items:
            by_status[str(i["status"])] = by_status.get(str(i["status"]), 0) + 1
        built = {"items": items, "byStatus": by_status, "published": wr.get("published"), "nextSteps": wr.get("next_steps") or []}
    return {
        "route": p["skill"] if p else None, "target": target, "summary": summary, "built": built,
        "parity": verify.list_parity(work, target) if target else [],
        "gaps": verify.list_gaps(work, target or None),
        "files": sum(1 for f in (verify.write_dir(work, target) / "build").rglob("*") if f.is_file()) if target and (verify.write_dir(work, target) / "build").is_dir() else 0,
    }


@router.put("/{jid}/signoff")
def signoff(jid: str, body: SignoffIn, request: Request, db: DB) -> dict[str, Any]:
    """A person's decision on one gap or parity difference (the agent can't do this)."""
    j = _job(db, jid)
    work = job_work_dir(request.app.state.config, j.id)
    p = route(j.source_tool, j.target_tool)
    try:
        item = verify.sign_off(work, p["writeKey"] if p else None, body.kind, body.id, body.decision, body.reason, _reviewer())
    except KeyError:
        raise not_found("Item", body.id) from None
    except ValueError as e:
        raise HTTPException(422, str(e)) from None
    what = item.get("detail") or item.get("title") or body.id
    log(db, "change", f"signed off a {'gap' if body.kind == 'gaps' else 'parity difference'} as {body.decision}", job=j,
        detail=f"{what[:200]}\nReason: {body.reason[:500]}")
    db.flush()
    return item


# ---------------------------------------------------------------------- output (the writer's files)


@router.get("/{jid}/output")
def output(jid: str, request: Request, db: DB) -> Response:
    """What was built, as a .zip: 03-write-<target>/ (build, plan, parity, write report), the approved summary and sign-offs."""
    j = _job(db, jid)
    p = route(j.source_tool, j.target_tool)
    work = job_work_dir(request.app.state.config, j.id)
    target = p["writeKey"] if p else ""
    files = verify.output_files(work, target) if p else []
    if not any(f.is_relative_to(verify.write_dir(work, target) / "build") for f in files):
        raise HTTPException(404, "Nothing has been built yet: the writer builds at the Visuals and pages stage.")
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        for f in files:
            z.write(f, f.relative_to(work).as_posix())
    safe = "".join(c if c.isalnum() or c in " -_" else "_" for c in j.name).strip() or j.id
    name = TOOL_IDS.get(j.target_tool, ("", "target"))[1]
    return Response(buf.getvalue(), media_type="application/zip",
                    headers={"Content-Disposition": f'attachment; filename="{safe} - {name} build.zip"'})


@router.get("/{jid}/scope")
def get_scope(jid: str, db: DB) -> dict[str, Any]:
    _job(db, jid)
    rows = list(db.scalars(select(ScopeExclusion).where(ScopeExclusion.job_id == jid)))
    return {"excluded": [r.item_key for r in rows], "reasons": {r.item_key: r.reason for r in rows if r.reason}}


@router.put("/{jid}/scope")
def put_scope(jid: str, body: ScopeIn, db: DB) -> dict[str, Any]:
    j = _job(db, jid)
    if j.status in ("running", "queued"):
        raise conflict("Scope can’t change while a stage is running.")
    before = {r.item_key for r in db.scalars(select(ScopeExclusion).where(ScopeExclusion.job_id == jid))}
    after = set(body.excluded)
    for r in db.scalars(select(ScopeExclusion).where(ScopeExclusion.job_id == jid)):
        db.delete(r)
    db.flush()
    for key in sorted(after):
        db.add(ScopeExclusion(job_id=jid, item_key=key, reason=(body.reasons.get(key) or None)))
    added, removed = after - before, before - after
    if added or removed:
        log(db, "change", "changed the scope", job=j,
            detail="; ".join(x for x in (f"left out {len(added)}" if added else "", f"brought back {len(removed)}" if removed else "") if x))
    db.flush()
    return {"excluded": sorted(after), "reasons": {k: v for k, v in body.reasons.items() if k in after and v}}
