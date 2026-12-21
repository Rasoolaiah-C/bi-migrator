"""/api/tests: the test library (job = null) and each migration's own tests (job = its id)."""

from __future__ import annotations

from typing import Annotated, Any, Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from pydantic import Field, field_validator
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..core.common import CamelModel, log, not_found
from ..core.db import get_db
from ..core.ids import next_simple
from ..core.models import Job, TestDefinition, TestRun
from .views import test_dict

router = APIRouter(prefix="/tests")
DB = Annotated[Session, Depends(get_db)]


class TestIn(CamelModel):
    __test__ = False
    name: str = Field(min_length=1, max_length=200)
    kind: Literal["Data", "Look", "Security", "Behaviour"]
    check: str = Field(min_length=1, max_length=4000)
    tolerance: str = Field("exact", min_length=1, max_length=50)
    applies_to: Literal["all"] | list[str] = "all"
    runs: Literal["After publish", "Nightly", "Manually"] = "After publish"
    enabled: bool = True
    job: str | None = Field(None, description="Set for a migration's own test; omit for the library")

    @field_validator("applies_to")
    @classmethod
    def _some(cls, v: Any) -> Any:
        if isinstance(v, list) and not v:
            raise ValueError("Pick at least one migration, or All migrations.")
        return v


class EnabledIn(CamelModel):
    enabled: bool


def _get(db: Session, tid: str) -> TestDefinition:
    t = db.get(TestDefinition, tid)
    if not t:
        raise not_found("Test", tid)
    return t


def _check_jobs(db: Session, body: TestIn) -> None:
    ids = ([body.job] if body.job else []) + (body.applies_to if isinstance(body.applies_to, list) else [])
    missing = [i for i in ids if not db.get(Job, i)]
    if missing:
        raise HTTPException(422, f"Unknown migration: {', '.join(missing)}")


@router.get("")
def list_tests(db: DB, job: str | None = None, library: bool = True) -> list[dict[str, Any]]:
    q = select(TestDefinition).order_by(TestDefinition.created_at, TestDefinition.id)
    q = q.where(TestDefinition.job_id == job) if job else q.where(TestDefinition.job_id.is_(None)) if library else q
    return [test_dict(t) for t in db.scalars(q)]


@router.post("", status_code=201)
def create_test(body: TestIn, db: DB) -> dict[str, Any]:
    _check_jobs(db, body)
    t = TestDefinition(
        id=next_simple(db, TestDefinition, "lt" if not body.job else "t"), job_id=body.job, name=body.name.strip(),
        kind=body.kind, check=body.check.strip(), tolerance=body.tolerance.strip(), applies_to=body.applies_to,
        runs=body.runs, enabled=body.enabled, last=None,
    )
    db.add(t)
    log(db, "test", f"added the {'library ' if not body.job else ''}test “{t.name}”", job_id=body.job)
    db.flush()
    return test_dict(t)


@router.put("/{tid}")
def replace_test(tid: str, body: TestIn, db: DB) -> dict[str, Any]:
    t = _get(db, tid)
    _check_jobs(db, body)
    if body.job != t.job_id:
        raise HTTPException(422, "A test can’t move between the library and a migration.")
    t.name, t.kind, t.check, t.tolerance = body.name.strip(), body.kind, body.check.strip(), body.tolerance.strip()
    t.applies_to, t.runs, t.enabled = body.applies_to, body.runs, body.enabled
    log(db, "test", f"edited the test “{t.name}”", job_id=t.job_id)
    db.flush()
    return test_dict(t)


@router.patch("/{tid}/enabled")
def set_enabled(tid: str, body: EnabledIn, db: DB) -> dict[str, Any]:
    t = _get(db, tid)
    if t.enabled != body.enabled:
        t.enabled = body.enabled
        log(db, "test", f"switched {'on' if body.enabled else 'off'} the test “{t.name}”", job_id=t.job_id)
    db.flush()
    return test_dict(t)


@router.delete("/{tid}", status_code=204)
def delete_test(tid: str, db: DB) -> None:
    t = _get(db, tid)
    log(db, "test", f"removed the test “{t.name}”", job_id=t.job_id)
    db.delete(t)


@router.post("/{tid}/run", status_code=202)
def run_test(tid: str, request: Request, db: DB, job: str | None = None) -> dict[str, Any]:
    """Runs the test with the test agent on each migration it applies to (or just ?job=…). Results arrive in /runs."""
    t = _get(db, tid)
    if not t.enabled:
        raise HTTPException(409, "Switch the test on first.")
    if job and not db.get(Job, job):
        raise not_found("Migration", job)
    log(db, "test", f"started the test “{t.name}”", job_id=job or t.job_id)
    db.commit()
    ids = request.app.state.tests.start(tid, job)
    if not ids:
        raise HTTPException(409, "No migration to run it on: it applies to none that have finished a stage.")
    return {"runs": ids}


@router.get("/{tid}/runs")
def list_runs(tid: str, db: DB, job: str | None = None, limit: Annotated[int, Query(ge=1, le=200)] = 50) -> list[dict[str, Any]]:
    _get(db, tid)
    q = select(TestRun).where(TestRun.test_id == tid).order_by(TestRun.id.desc()).limit(limit)
    if job:
        q = q.where(TestRun.job_id == job)
    return [{"id": r.id, "job": r.job_id, "status": r.status, "result": r.result,
             "startedAt": r.started_at.isoformat(), "finishedAt": r.finished_at.isoformat() if r.finished_at else None}
            for r in db.scalars(q)]
