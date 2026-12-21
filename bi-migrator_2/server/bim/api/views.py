"""ORM rows → the JSON shapes the web app uses (camelCase, same field names as its stores)."""

from __future__ import annotations

from typing import Any

from sqlalchemy import func, or_, select
from sqlalchemy.orm import Session

from ..core.common import iso
from ..core.models import ChangeItem, DataSource, Extension, Job, Project, StageMessage, StageRun, TestDefinition

# Job status → (label, tone) as the Overview and project pages show them.
STATUS = {
    "draft": ("Not started", "idle"),
    "queued": ("Queued", "run"),
    "running": ("Migrating", "run"),
    "waiting": ("Waiting for you", "warn"),
    "rejected": ("Rejected", "bad"),
    "failed": ("Failed", "bad"),
    "cancelled": ("Stopped", "idle"),
    "published": ("Published", "ok"),
}


def stage_label(j: Job) -> str:
    if j.status == "published":
        return "Published"
    if not j.stage:
        return "—"
    return f"{j.stage} gate" if j.status == "waiting" else j.stage


def open_changes(db: Session, job_ids: list[str]) -> dict[str, int]:
    if not job_ids:
        return {}
    rows = db.execute(
        select(ChangeItem.job_id, func.count()).where(ChangeItem.job_id.in_(job_ids), ChangeItem.done.is_(False)).group_by(ChangeItem.job_id)
    )
    return dict(rows.all())


def report_row(j: Job, changes: int = 0) -> dict[str, Any]:
    label, tone = STATUS.get(j.status, (j.status, "idle"))
    return {
        "job": j.id, "name": j.name, "from": j.source_tool, "to": "fb" if j.publish_to == "fabric" else j.target_tool,
        "status": label, "tone": tone, "stage": stage_label(j),
        "ok": j.items_ok, "not": j.items_not, "todo": j.items_todo, "changes": changes,
        "tests": f"{j.tests_passed}/{j.tests_total}" if j.tests_total else "—",
        "updatedAt": iso(j.updated_at),
    }


def project_dict(db: Session, p: Project) -> dict[str, Any]:
    ch = open_changes(db, [j.id for j in p.jobs])
    return {
        "id": p.id, "name": p.name, "description": p.description, "runMode": p.run_mode,
        "targetConnection": p.target_connection, "createdAt": iso(p.created_at),
        "reports": [report_row(j, ch.get(j.id, 0)) for j in sorted(p.jobs, key=lambda j: j.updated_at, reverse=True)],
    }


def job_dict(db: Session, j: Job, *, detail: bool = False) -> dict[str, Any]:
    ch = open_changes(db, [j.id]).get(j.id, 0)
    d = {
        **report_row(j, ch),
        "id": j.id, "projectId": j.project_id, "sourceTool": j.source_tool, "targetTool": j.target_tool,
        "publishTo": j.publish_to, "runMode": j.run_mode, "gates": j.gates, "state": j.status,
        "currentStage": j.stage, "error": j.error,
        "sourceConnectionId": j.source_connection_id, "targetConnectionId": j.target_connection_id,
        "sourceObject": j.source_object,
        "createdAt": iso(j.created_at),
    }
    if detail:
        d["stages"] = [stage_run_dict(r) for r in j.stage_runs]
    return d


def stage_run_dict(r: StageRun) -> dict[str, Any]:
    return {
        "id": r.id, "stage": r.stage, "attempt": r.attempt, "status": r.status, "summary": r.summary,
        "stats": r.stats, "feedback": r.feedback, "rejectReason": r.reject_reason, "startedAt": iso(r.started_at), "finishedAt": iso(r.finished_at),
    }


def message_dict(m: StageMessage, stage: str | None = None) -> dict[str, Any]:
    d = {"id": m.id, "stageRunId": m.stage_run_id, "role": m.role, "text": m.text, "at": iso(m.at)}
    if stage:
        d["stage"] = stage
    if m.data:
        d["data"] = m.data
    return d


def connection_used_by(db: Session, c: DataSource) -> int:
    n = db.scalar(select(func.count()).select_from(Job).where(or_(Job.source_connection_id == c.id, Job.target_connection_id == c.id))) or 0
    return n + c.used_by_extra


def connection_dict(db: Session, c: DataSource) -> dict[str, Any]:
    d: dict[str, Any] = {
        "id": c.id, "kind": c.kind, "name": c.name, "host": c.host, "auth": c.auth,
        # Only whether a secret is stored; never the value.
        "secretSet": c.secret_enc is not None,
        "state": c.state, "stateText": c.state_text, "checks": c.checks or [],
        "usedBy": connection_used_by(db, c), "checkedAt": iso(c.checked_at),
    }
    for k, v in (("tool", c.tool), ("dbType", c.db_type), ("found", c.found), ("note", c.note)):
        if v:
            d[k] = v
    return d


def extension_dict(x: Extension) -> dict[str, Any]:
    d: dict[str, Any] = {
        "id": x.id, "kind": x.kind, "name": x.name, "description": x.description,
        "builtIn": x.built_in, "enabled": x.enabled, "usedBy": x.used_by or [],
        **(x.config or {}),
    }
    return {k: v for k, v in d.items() if v is not None}


def test_dict(t: TestDefinition) -> dict[str, Any]:
    return {
        "id": t.id, "name": t.name, "kind": t.kind, "check": t.check, "tolerance": t.tolerance,
        "appliesTo": t.applies_to, "runs": t.runs, "enabled": t.enabled, "last": t.last,
        **({"job": t.job_id} if t.job_id else {}),
    }
