"""/api/data-sources: the Connections page (BI tool sign-ins and databases).

Secrets are write-only: accepted on create/update, encrypted, and reported back only as secretSet.
"""

from __future__ import annotations

from typing import Annotated, Any, Literal

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import Field, model_validator
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..integrations import vendor_checks
from ..core.common import CamelModel, log, not_found
from ..core.db import get_db
from ..core.ids import next_simple
from ..core.models import DataSource, now
from ..catalog.platforms import TOOL_IDS
from .views import connection_dict, connection_used_by

router = APIRouter(prefix="/data-sources")
DB = Annotated[Session, Depends(get_db)]
DB_TYPES = ("SQL Server", "Snowflake", "PostgreSQL", "Oracle", "Databricks")
# Sign-in methods that have nothing secret to store.
NO_SECRET = {"Microsoft sign-in", "AWS profile", "None (local folder)", "Project export file (none)", "Analysis files (none)", "Windows sign-in"}


class ConnectionIn(CamelModel):
    kind: Literal["bi", "db"]
    tool: str | None = None
    db_type: str | None = None
    name: str = Field(min_length=1, max_length=200)
    host: str = Field("", max_length=500)
    auth: str = Field(min_length=1, max_length=100)
    secret: str | None = Field(None, max_length=10_000)
    note: str | None = Field(None, max_length=500)

    @model_validator(mode="after")
    def _kind_fields(self) -> ConnectionIn:
        if self.kind == "bi" and self.tool not in TOOL_IDS and self.tool != "fb":
            raise ValueError("Pick a BI tool.")
        if self.kind == "db" and self.db_type not in DB_TYPES:
            raise ValueError(f"Database type must be one of {', '.join(DB_TYPES)}.")
        return self


class ConnectionPatch(CamelModel):
    name: str | None = Field(None, min_length=1, max_length=200)
    host: str | None = Field(None, max_length=500)
    auth: str | None = Field(None, min_length=1, max_length=100)
    # Omit to keep the stored secret; "" clears it.
    secret: str | None = Field(None, max_length=10_000)
    note: str | None = Field(None, max_length=500)


def _get(db: Session, cid: str) -> DataSource:
    c = db.get(DataSource, cid)
    if not c:
        raise not_found("Connection", cid)
    return c


@router.get("")
def list_connections(db: DB) -> list[dict[str, Any]]:
    return [connection_dict(db, c) for c in db.scalars(select(DataSource).order_by(DataSource.created_at))]


@router.get("/{cid}")
def get_connection(cid: str, db: DB) -> dict[str, Any]:
    return connection_dict(db, _get(db, cid))


@router.post("", status_code=201)
def create_connection(body: ConnectionIn, request: Request, db: DB) -> dict[str, Any]:
    box = request.app.state.secrets
    c = DataSource(
        id=next_simple(db, DataSource, "c"), kind=body.kind, tool=body.tool if body.kind == "bi" else None,
        db_type=body.db_type if body.kind == "db" else None, name=body.name.strip(), host=body.host.strip(),
        auth=body.auth, note=(body.note or "").strip() or None,
        secret_enc=None if body.auth in NO_SECRET else box.seal(body.secret),
        state="untested", state_text="Not checked yet", checks=[],
    )
    db.add(c)
    log(db, "setup", f"added the connection “{c.name}”")
    db.flush()
    return connection_dict(db, c)


@router.patch("/{cid}")
def update_connection(cid: str, body: ConnectionPatch, request: Request, db: DB) -> dict[str, Any]:
    c = _get(db, cid)
    data = body.model_dump(exclude_unset=True)
    what: list[str] = []
    for k in ("name", "host", "auth", "note"):
        if k in data and data[k] is not None and data[k] != getattr(c, k):
            setattr(c, k, data[k].strip() if k != "auth" else data[k])
            what.append(k)
    if "secret" in data:
        c.secret_enc = request.app.state.secrets.seal(data["secret"]) if data["secret"] else None
        what.append("secret")
    if c.auth in NO_SECRET:
        c.secret_enc = None
    if what:
        # Changed sign-in details have not been checked yet.
        if {"host", "auth", "secret"} & set(what):
            c.state, c.state_text, c.checks = "untested", "Changed · not checked yet", []
        log(db, "setup", f"updated the connection “{c.name}”", detail=", ".join(what))
    db.flush()
    return connection_dict(db, c)


@router.delete("/{cid}", status_code=204)
def delete_connection(cid: str, db: DB) -> None:
    c = _get(db, cid)
    n = connection_used_by(db, c)
    log(db, "setup", f"removed the connection “{c.name}”", detail=f"Used by {n} migration{'s' if n != 1 else ''}" if n else None)
    db.delete(c)


@router.get("/{cid}/items")
def list_items(cid: str, request: Request, db: DB) -> dict[str, Any]:
    """The reports in the connection (Qlik apps, Tableau workbooks, Looker/Metabase dashboards) to pick from."""
    c = _get(db, cid)
    if c.kind != "bi":
        raise HTTPException(422, "Only BI tool connections hold reports.")
    secret = request.app.state.secrets.open(c.secret_enc) if c.secret_enc else None
    if not secret:
        raise HTTPException(409, "No secret is saved for this connection. Edit it and enter one.")
    try:
        items = vendor_checks.list_items(c.tool, c.host, c.auth, secret)
    except vendor_checks.ListError as e:
        raise HTTPException(502, str(e)) from None
    return {"connection": c.id, "items": items, "truncated": len(items) >= vendor_checks.MAX_ITEMS}


@router.post("/{cid}/check")
def check_connection(cid: str, request: Request, db: DB) -> dict[str, Any]:
    """Signs in to the tool where a checker exists (Qlik Cloud API keys today); otherwise checks what's stored."""
    c = _get(db, cid)
    fn = vendor_checks.checker(c.tool, c.auth) if c.kind == "bi" else None
    secret = request.app.state.secrets.open(c.secret_enc) if c.secret_enc else None
    if not c.host:
        checks = [{"name": "Address", "state": "fail", "detail": "No address entered."}]
        found = None
    elif fn and secret:
        r = fn(c.host, secret)
        checks, found = r.checks, r.found
    else:
        checks, found = [{"name": "Address", "state": "ok", "detail": f"{c.host}"}], None
        if c.auth in NO_SECRET:
            checks.append({"name": "Sign-in", "state": "untested", "detail": f"{c.auth}: signs in when a migration runs."})
        elif not secret:
            checks.append({"name": "Sign-in", "state": "fail", "detail": "No secret stored. Edit the connection and enter it."})
        else:
            checks.append({"name": "Sign-in", "state": "untested", "detail": "Secret stored. Checking the sign-in isn’t built for this tool yet."})
    failed = any(x["state"] == "fail" for x in checks)
    signed_in = any(x["state"] == "ok" and "sign-in" in x["name"].lower() for x in checks)
    c.checks = checks
    c.found = found if found else (None if failed else c.found)
    c.state = "fail" if failed else "ok" if signed_in else "untested"
    c.state_text = ("Will not sign in" if any("sign-in" in x["name"].lower() and x["state"] == "fail" for x in checks)
                    else "Check failed") if failed else "Validated" if signed_in else "Saved · sign-in not checked"
    c.checked_at = now()
    log(db, "setup", f"checked the connection “{c.name}”", detail=c.state_text)
    db.flush()
    return connection_dict(db, c)
