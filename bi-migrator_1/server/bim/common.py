"""Small helpers shared by the API and the pipeline."""

from __future__ import annotations

import re
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict
from pydantic.alias_generators import to_camel
from sqlalchemy.orm import Session

from .models import ActivityEvent, Job

YOU = ("person", "You")
SYSTEM = ("system", "BI Migrator")
AGENT = ("agent", "Migration agent")


class CamelModel(BaseModel):
    """Request bodies: camelCase on the wire like the web app; unknown fields are refused."""

    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True, extra="forbid")


def iso(dt: datetime | None) -> str | None:
    if dt is None:
        return None
    if dt.tzinfo is None:  # SQLite hands back naive datetimes; they are stored as UTC
        dt = dt.replace(tzinfo=UTC)
    return dt.isoformat().replace("+00:00", "Z")


def data_folder_for(name: str, job_id: str) -> Path:
    """Where a migration's source data files live outside the app (downloaded from Qlik Cloud, or rebuilt
    from a .qvf), so the Power BI project keeps reading them after it's downloaded."""
    return Path.home() / "Documents" / "BI Migrator data" / (re.sub(r"[^A-Za-z0-9 _.-]+", "_", name).strip() or job_id)


def not_found(what: str, key: str) -> HTTPException:
    return HTTPException(404, f"{what} {key} not found")


def conflict(message: str) -> HTTPException:
    return HTTPException(409, message)


def log(
    db: Session,
    type: str,
    text: str,
    *,
    actor: tuple[str, str] = YOU,
    job: Job | None = None,
    job_id: str | None = None,
    migration: str | None = None,
    detail: str | None = None,
    at: datetime | None = None,
) -> ActivityEvent:
    e = ActivityEvent(
        type=type, text=text, detail=detail, actor_kind=actor[0], actor_name=actor[1],
        job_id=job.id if job else job_id, migration=job.name if job else migration,
    )
    if at:
        e.at = at
    db.add(e)
    return e


def activity_dict(e: ActivityEvent) -> dict[str, Any]:
    d: dict[str, Any] = {
        "id": e.id, "at": iso(e.at), "actor": {"kind": e.actor_kind, "name": e.actor_name},
        "type": e.type, "text": e.text,
    }
    if e.job_id:
        d["job"] = e.job_id
    if e.migration:
        d["migration"] = e.migration
    if e.detail:
        d["detail"] = e.detail
    return d
