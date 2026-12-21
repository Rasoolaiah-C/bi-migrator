"""/api/assistant: the Assistant chat in the menu (see bim/assistant.py)."""

from __future__ import annotations

import shutil
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from .. import assistant as a
from ..core.common import CamelModel, conflict, not_found
from ..core.db import get_db
from ..core.ids import next_simple
from ..core.models import AssistantChat, AssistantMessage, Job, now

router = APIRouter(prefix="/assistant")
DB = Annotated[Session, Depends(get_db)]


class NewChatIn(CamelModel):
    text: str = Field(min_length=1, max_length=20_000)
    job_id: str | None = Field(None, max_length=32)


class MessageIn(CamelModel):
    text: str = Field(min_length=1, max_length=20_000)


class ApprovalIn(CamelModel):
    tool: str = Field(min_length=1, max_length=300)
    input: dict[str, Any] = Field(default_factory=dict)
    tool_use_id: str | None = Field(None, max_length=200)


class DecisionIn(CamelModel):
    decision: Literal["approve", "approve_all", "reject"]
    note: str = Field("", max_length=1000)


class TitleIn(CamelModel):
    title: str = Field(min_length=1, max_length=200)


def _chat(db: Session, cid: str) -> AssistantChat:
    c = db.get(AssistantChat, cid)
    if not c:
        raise not_found("Chat", cid)
    return c


def _api_url(request: Request) -> str:
    """How bim-app (started for the reply) reaches this backend."""
    return f"http://127.0.0.1:{request.url.port or 8765}"


def _from(request: Request, client: str) -> None:
    if request.headers.get("X-BIM-Client") != client:
        raise HTTPException(403, "Not allowed from here.")


def _title(text: str) -> str:
    t = " ".join(text.split())
    return t if len(t) <= 60 else t[:57].rstrip() + "…"


@router.get("")
def overview(request: Request, db: DB) -> dict[str, Any]:
    """The chats (newest first), the MCP servers the Assistant can use, and whether it can answer at all."""
    chats = db.scalars(select(AssistantChat).order_by(AssistantChat.updated_at.desc()))
    agent = request.app.state.orchestrator.agent.name
    return {"chats": [a.chat_dict(c) for c in chats], "tools": a.tools(db),
            "ready": agent == "claude" and bool(shutil.which(request.app.state.config.claude_bin)),
            "agent": agent}


@router.post("/chats", status_code=201)
def new_chat(body: NewChatIn, request: Request, db: DB) -> dict[str, Any]:
    if body.job_id and not db.get(Job, body.job_id):
        raise not_found("Migration", body.job_id)
    c = AssistantChat(id=next_simple(db, AssistantChat, "chat"), title=_title(body.text), job_id=body.job_id)
    db.add(c)
    db.add(AssistantMessage(chat_id=c.id, role="user", text=body.text.strip()))
    db.commit()
    a.reply_async(request.app, c.id, body.text.strip(), _api_url(request))
    db.refresh(c)
    return a.chat_dict(c, detail=True)


@router.get("/chats/{cid}")
def get_chat(cid: str, db: DB) -> dict[str, Any]:
    return a.chat_dict(_chat(db, cid), detail=True)


@router.post("/chats/{cid}/messages", status_code=201)
def send(cid: str, body: MessageIn, request: Request, db: DB) -> dict[str, Any]:
    c = _chat(db, cid)
    if a.busy(cid):
        raise conflict("I'm still answering the last message. Wait for it, or press Stop.")
    db.add(AssistantMessage(chat_id=c.id, role="user", text=body.text.strip()))
    c.updated_at = now()
    db.commit()
    a.reply_async(request.app, c.id, body.text.strip(), _api_url(request))
    db.refresh(c)
    return a.chat_dict(c, detail=True)


@router.post("/chats/{cid}/stop")
def stop(cid: str, db: DB) -> dict[str, Any]:
    c = _chat(db, cid)
    a.stop(cid)
    return a.chat_dict(c, detail=True)


@router.patch("/chats/{cid}")
def rename(cid: str, body: TitleIn, db: DB) -> dict[str, Any]:
    c = _chat(db, cid)
    c.title = body.title.strip()
    db.flush()
    return a.chat_dict(c)


@router.delete("/chats/{cid}", status_code=204)
def delete_chat(cid: str, request: Request, db: DB) -> None:
    c = _chat(db, cid)
    a.stop(cid)
    db.delete(c)
    home = request.app.state.config.data_dir / "assistant" / cid
    if home.is_dir():
        shutil.rmtree(home, ignore_errors=True)


@router.post("/chats/{cid}/approvals", status_code=201)
def ask_approval(cid: str, body: ApprovalIn, request: Request, db: DB) -> dict[str, Any]:
    """bim-app's approve tool asks for the person's yes before a tool that changes something."""
    _from(request, "assistant")
    _chat(db, cid)
    item = a.add_approval(db, cid, body.tool, body.input)
    if not item:
        raise conflict("No reply is running in this chat.")
    return item


@router.get("/chats/{cid}/approvals/{aid}")
def get_approval(cid: str, aid: str) -> dict[str, Any]:
    item = a.get_approval(cid, aid)
    if not item:
        raise not_found("Approval", aid)
    return item


@router.post("/chats/{cid}/approvals/{aid}/decide")
def decide(cid: str, aid: str, body: DecisionIn, request: Request, db: DB) -> dict[str, Any]:
    """The person's answer on an approval card (only from the app's own page, never from the Assistant)."""
    _from(request, "web")
    c = _chat(db, cid)
    item = a.decide(cid, aid, body.decision, body.note)
    if not item:
        raise not_found("Approval", aid)
    return a.chat_dict(c, detail=True)
