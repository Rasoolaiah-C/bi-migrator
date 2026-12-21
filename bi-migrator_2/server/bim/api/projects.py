"""/api/projects"""

from __future__ import annotations

from typing import Annotated, Any, Literal

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import Field
from sqlalchemy import select
from sqlalchemy.orm import Session, selectinload

from ..core.common import CamelModel, log, not_found
from ..core.db import get_db
from ..core.ids import next_project
from ..core.models import Project
from .views import project_dict

router = APIRouter(prefix="/projects")
DB = Annotated[Session, Depends(get_db)]


class ProjectIn(CamelModel):
    name: str = Field(min_length=1, max_length=200)
    description: str = Field("", max_length=2000)
    run_mode: Literal["Review each stage", "Automatic"] = "Review each stage"
    target_connection: str = Field("", max_length=200)


class ProjectPatch(CamelModel):
    name: str | None = Field(None, min_length=1, max_length=200)
    description: str | None = Field(None, max_length=2000)
    run_mode: Literal["Review each stage", "Automatic"] | None = None
    target_connection: str | None = Field(None, max_length=200)


def _get(db: Session, pid: str) -> Project:
    p = db.get(Project, pid, options=[selectinload(Project.jobs)])
    if not p:
        raise not_found("Project", pid)
    return p


@router.get("")
def list_projects(db: DB) -> list[dict[str, Any]]:
    ps = db.scalars(select(Project).options(selectinload(Project.jobs)).order_by(Project.created_at.desc()))
    return [project_dict(db, p) for p in ps]


@router.get("/{pid}")
def get_project(pid: str, db: DB) -> dict[str, Any]:
    return project_dict(db, _get(db, pid))


@router.post("", status_code=201)
def create_project(body: ProjectIn, db: DB) -> dict[str, Any]:
    p = Project(id=next_project(db, Project), name=body.name.strip(), description=body.description.strip(),
                run_mode=body.run_mode, target_connection=body.target_connection)
    db.add(p)
    log(db, "setup", f"created the project â€œ{p.name}â€")
    db.flush()
    return project_dict(db, _get(db, p.id))


@router.patch("/{pid}")
def update_project(pid: str, body: ProjectPatch, db: DB) -> dict[str, Any]:
    p = _get(db, pid)
    changes = body.model_dump(exclude_unset=True)
    labels = {"name": "name", "description": "description", "run_mode": "default run mode", "target_connection": "publish-to connection"}
    for k, v in changes.items():
        if v is not None:
            setattr(p, k, v.strip() if isinstance(v, str) and k != "run_mode" else v)
    if changes:
        log(db, "setup", f"updated the project â€œ{p.name}â€", detail=", ".join(labels[k] for k in changes))
    db.flush()
    return project_dict(db, p)


@router.delete("/{pid}", status_code=204)
def delete_project(pid: str, request: Request, db: DB, migrations: Literal["delete", "keep"] = "keep") -> None:
    """Removes a project. migrations=delete also removes its migrations and their run folders;
    keep (the default) leaves them, without a project."""
    from ..core.cleanup import safe_rmtree  # noqa: PLC0415

    p = _get(db, pid)
    jobs = list(p.jobs)
    if migrations == "delete" and any(j.status in ("running", "queued") for j in jobs):
        raise HTTPException(409, "A migration in this project is running. Stop it first, or keep the migrations.")
    folders = []
    for j in jobs:
        if migrations == "delete":
            folders.append(request.app.state.config.runs_dir / j.id)
            db.delete(j)
        else:
            j.project_id = None
    log(db, "setup", f"deleted the project â€œ{p.name}â€",
        detail=f"{len(jobs)} migration(s) {'deleted' if migrations == 'delete' else 'kept, without a project'}" if jobs else None)
    db.delete(p)
    db.flush()
    for f in folders:
        safe_rmtree(f)
