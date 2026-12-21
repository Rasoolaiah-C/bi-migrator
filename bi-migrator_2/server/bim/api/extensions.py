"""/api/extensions: the Customize page (skills, MCP servers, packages, utilities).

Built-ins ship with the app: they can be switched off, never edited or removed.
MCP secrets are write-only; only their names are returned.
"""

from __future__ import annotations

import re
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import Field, model_validator
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from ..integrations import eula, mcp_check
from ..core.common import CamelModel, log, not_found
from ..core.crypto import parse_env_lines
from ..core.db import get_db
from ..core.ids import next_simple
from ..core.models import Extension
from .views import extension_dict

router = APIRouter(prefix="/extensions")
DB = Annotated[Session, Depends(get_db)]
Agent = Literal["Migration agent", "Test agent", "Assistant"]
STAGES = ("Every stage", "BI summary", "Pre-check", "Semantic model", "Visuals and pages", "Validation", "Publish")
LABEL = {"skill": "skill", "mcp": "MCP server", "package": "package", "utility": "utility"}
PACKAGE_NAME = re.compile(r"^[@a-zA-Z0-9][\w.\-/@]*$")
REMOTE_URL = re.compile(r"^https://|^http://(localhost|127\.0\.0\.1)(:|/|$)")


class ExtensionIn(CamelModel):
    kind: Literal["skill", "mcp", "package", "utility"]
    name: str = Field(min_length=1, max_length=200)
    description: str = Field("", max_length=2000)
    used_by: list[Agent] = Field(default_factory=lambda: ["Migration agent"])
    # skill
    routes: str | None = Field(None, max_length=200)
    instructions: str | None = Field(None, max_length=200_000)
    # mcp
    transport: Literal["Local command", "Remote URL"] | None = None
    endpoint: str | None = Field(None, max_length=1000)
    secrets: str | None = Field(None, max_length=10_000, description="NAME=value lines; write-only")
    # package
    ecosystem: Literal["Python", "npm", "gem", "NuGet"] | None = None
    version: str | None = Field(None, max_length=50)
    # utility
    when: Literal["Before", "After"] | None = None
    stage: str | None = None
    command: str | None = Field(None, max_length=2000)
    blocking: bool | None = None

    @model_validator(mode="after")
    def _by_kind(self) -> ExtensionIn:
        k = self.kind
        if k != "package" and not self.used_by:
            raise ValueError("Pick at least one agent.")
        if k == "skill" and not (self.instructions or "").strip() and not self.description.strip():
            raise ValueError("Write the instructions, or upload a SKILL.md.")
        if k == "mcp":
            if not (self.endpoint or "").strip():
                raise ValueError("Enter the server URL or the command that starts it.")
            if (self.transport or "Local command") == "Remote URL" and not REMOTE_URL.match(self.endpoint.strip()):
                raise ValueError("Use an https:// URL (http:// only for localhost).")
        if k == "package" and not PACKAGE_NAME.match(self.name.strip()):
            raise ValueError("Package names use letters, numbers, dots, dashes, slashes and @.")
        if k == "utility":
            if not (self.command or "").strip():
                raise ValueError("Enter the command to run.")
            if self.stage not in STAGES:
                raise ValueError(f"Stage must be one of {', '.join(STAGES)}.")
        return self


class EnabledIn(CamelModel):
    enabled: bool


def _get(db: Session, xid: str) -> Extension:
    x = db.get(Extension, xid)
    if not x:
        raise not_found("Extension", xid)
    return x


def _config(body: ExtensionIn, prev: dict[str, Any] | None) -> dict[str, Any]:
    k = body.kind
    if k == "skill":
        return {"routes": body.routes or "All routes", "instructions": body.instructions or ""}
    if k == "mcp":
        names = ", ".join(parse_env_lines(body.secrets or "")) or (prev or {}).get("secrets")
        return {"transport": body.transport or "Local command", "endpoint": body.endpoint.strip(), "secrets": names, "status": "Not checked yet"}
    if k == "package":
        return {"ecosystem": body.ecosystem or "Python", "version": (body.version or "").strip() or "latest"}
    return {"when": body.when or "After", "stage": body.stage, "command": body.command.strip(), "blocking": bool(body.blocking)}


@router.get("")
def list_extensions(db: DB, kind: str | None = None) -> list[dict[str, Any]]:
    q = select(Extension).order_by(Extension.position, Extension.created_at)
    if kind:
        q = q.where(Extension.kind == kind)
    return [extension_dict(x) for x in db.scalars(q)]


@router.post("", status_code=201)
def create_extension(body: ExtensionIn, request: Request, db: DB) -> dict[str, Any]:
    pos = (db.scalar(select(func.max(Extension.position))) or 0) + 1
    x = Extension(
        id=next_simple(db, Extension, "x"), kind=body.kind, name=body.name.strip(), description=body.description.strip(),
        built_in=False, enabled=True, position=pos,
        used_by=list(body.used_by) or ["Migration agent"], config=_config(body, None),
    )
    if body.kind == "mcp" and body.secrets:
        x.secrets_enc = request.app.state.secrets.seal(body.secrets)
    db.add(x)
    log(db, "setup", f"added the {LABEL[x.kind]} “{x.name}”")
    db.flush()
    return extension_dict(x)


@router.put("/{xid}")
def replace_extension(xid: str, body: ExtensionIn, request: Request, db: DB) -> dict[str, Any]:
    x = _get(db, xid)
    if x.built_in:
        raise HTTPException(403, "Built-ins can be switched off but not edited.")
    if body.kind != x.kind:
        raise HTTPException(422, "The kind can’t be changed.")
    x.name, x.description = body.name.strip(), body.description.strip()
    x.used_by = list(body.used_by) or ["Migration agent"]
    x.config = _config(body, x.config)
    # Secrets left blank on edit keep the stored ones.
    if body.kind == "mcp" and body.secrets:
        x.secrets_enc = request.app.state.secrets.seal(body.secrets)
    log(db, "setup", f"edited the {LABEL[x.kind]} “{x.name}”")
    db.flush()
    return extension_dict(x)


@router.patch("/{xid}/enabled")
def set_enabled(xid: str, body: EnabledIn, db: DB) -> dict[str, Any]:
    x = _get(db, xid)
    if x.enabled != body.enabled:
        x.enabled = body.enabled
        log(db, "setup", f"switched {'on' if body.enabled else 'off'} the {LABEL[x.kind]} “{x.name}”")
    db.flush()
    return extension_dict(x)


@router.delete("/{xid}", status_code=204)
def delete_extension(xid: str, db: DB) -> None:
    x = _get(db, xid)
    if x.built_in:
        raise HTTPException(403, "Built-ins can be switched off but not removed.")
    log(db, "setup", f"removed the {LABEL[x.kind]} “{x.name}”")
    db.delete(x)


@router.get("/{xid}/eula")
def get_eula(xid: str, db: DB) -> dict[str, Any]:
    """Whether a built-in MCP server's licence is accepted (only the Power BI Modeling MCP has one)."""
    _get(db, xid)
    if xid != eula.PBI_MODELING_EXT:
        return {"required": False}
    return {"required": True, "url": eula.PBI_MODELING_URL, "accepted": eula.accepted(db)}


@router.post("/{xid}/eula")
def accept_eula(xid: str, db: DB) -> dict[str, Any]:
    """A person accepts the server's EULA (after reading it). Recorded with who and when."""
    import getpass  # noqa: PLC0415

    x = _get(db, xid)
    if xid != eula.PBI_MODELING_EXT:
        raise HTTPException(422, "This server has no licence to accept.")
    try:
        by = getpass.getuser() or "BI Migrator user"
    except Exception:  # noqa: BLE001
        by = "BI Migrator user"
    v = eula.accept(db, by)
    log(db, "setup", f"accepted the licence (EULA) of “{x.name}”", detail=eula.PBI_MODELING_URL)
    db.flush()
    return {"required": True, "url": eula.PBI_MODELING_URL, "accepted": v}


@router.post("/{xid}/check")
def check_extension(xid: str, request: Request, db: DB) -> dict[str, Any]:
    """Starts (or connects to) the MCP server, initializes it and lists its tools; saves the result as its status."""
    x = _get(db, xid)
    if x.kind != "mcp":
        raise HTTPException(422, "Only MCP servers can be checked.")
    cfg = dict(x.config or {})
    if cfg.get("status") == "Planned":
        raise HTTPException(409, f"{x.name} is planned and not built yet, so there's nothing to start.")
    secrets = parse_env_lines(request.app.state.secrets.open(x.secrets_enc) or "")
    extra = eula.server_env(db, x.id)
    if extra is None:
        status, detail = "Not set up", f"Accept its licence first (Customize → {x.name} → Accept EULA). It blocks every tool until then."
    else:
        status, detail = mcp_check.check(cfg.get("transport", "Local command"), cfg.get("endpoint") or "",
                                         {**(cfg.get("env") or {}), **secrets, **extra}, float(cfg.get("checkTimeout") or mcp_check.TIMEOUT))
    cfg.update(status=status, checkDetail=detail)
    x.config = cfg
    log(db, "setup", f"tested the MCP server “{x.name}”", detail=f"{status}: {detail}"[:2000])
    db.flush()
    return {**extension_dict(x), "checkDetail": detail}
