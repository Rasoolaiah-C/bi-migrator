"""/api/system, /api/platforms, /api/settings and /api/activity."""

from __future__ import annotations

from typing import Annotated, Any, Literal

from fastapi import APIRouter, Depends, Query, Request
from pydantic import Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from .. import __version__
from ..core import settings as settings_mod
from ..core.cleanup import clean
from ..core.common import YOU, CamelModel, activity_dict, log
from ..core.db import get_db
from ..core.models import ActivityEvent
from ..pipeline.doctor import run_doctor
from ..catalog.platforms import catalog

router = APIRouter()
DB = Annotated[Session, Depends(get_db)]


@router.get("/system/health")
def health(request: Request) -> dict[str, Any]:
    cfg = request.app.state.config
    return {"status": "ok", "version": __version__, "agent": cfg.agent, "skills": bool(cfg.skills_dir)}


@router.get("/system/doctor")
def doctor(request: Request) -> list[dict[str, Any]]:
    cfg = request.app.state.config
    return run_doctor(cfg.data_dir, cfg.agent, cfg.skills_dir)


@router.post("/system/cleanup")
def cleanup_now(request: Request, db: DB) -> dict[str, Any]:
    """Settings → Delete run files now: every finished migration's run files, whatever their age."""
    r = clean(request.app.state.sessions, request.app.state.config.runs_dir, older_than_days=None)
    log(db, "setup", "deleted run files", detail=f"{r['folders']} folder(s) from {r['migrations']} migration(s), {r['bytes'] / 1024 / 1024:.1f} MB")
    return r


@router.get("/platforms")
def platforms() -> dict[str, Any]:
    return catalog()


@router.get("/settings")
def get_settings(db: DB) -> dict[str, Any]:
    return settings_mod.load(db).model_dump(by_alias=True)


class SettingsSave(CamelModel):
    settings: settings_mod.Settings
    changed: list[str] = Field(default_factory=list, max_length=30)


@router.put("/settings")
def put_settings(body: SettingsSave, db: DB) -> dict[str, Any]:
    settings_mod.save(db, body.settings)
    if body.changed:
        log(db, "setup", "changed settings", detail=", ".join(c[:80] for c in body.changed))
    return body.settings.model_dump(by_alias=True)


@router.get("/activity")
def activity(
    db: DB,
    job: str | None = None,
    limit: Annotated[int, Query(ge=1, le=2000)] = 500,
) -> list[dict[str, Any]]:
    q = select(ActivityEvent).order_by(ActivityEvent.at.desc(), ActivityEvent.id.desc()).limit(limit)
    if job:
        q = q.where(ActivityEvent.job_id == job)
    return [activity_dict(e) for e in db.scalars(q)]


class ActivityIn(CamelModel):
    """For things only the web app sees (downloads, exports). Always recorded as 'You'."""

    type: Literal["approval", "agent", "run", "publish", "test", "change", "setup"]
    text: str = Field(min_length=1, max_length=300)
    detail: str | None = Field(None, max_length=2000)
    job: str | None = Field(None, max_length=32)
    migration: str | None = Field(None, max_length=200)


@router.post("/activity", status_code=201)
def add_activity(body: ActivityIn, db: DB) -> dict[str, Any]:
    e = log(db, body.type, body.text, actor=YOU, job_id=body.job, migration=body.migration, detail=body.detail)
    db.flush()
    return activity_dict(e)
