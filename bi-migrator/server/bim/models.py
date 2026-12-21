"""SQLite tables (SQLAlchemy 2.0).

Follows t2p's models (Job, StageRun, StageMessage, StageItemReview, Artifact, DataSource with
encrypted secrets, AppSetting) and adds what the any-to-any app needs: Project, ChangeItem,
ScopeExclusion, TestDefinition, TestRun, Extension and ActivityEvent.

t2p's JobWorkbook is not here: in BI Migrator each source report is its own Job inside a Project.
"""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Any

from sqlalchemy import JSON, Boolean, DateTime, ForeignKey, Integer, LargeBinary, String, Text, UniqueConstraint
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column, relationship


def now() -> datetime:
    return datetime.now(UTC)


class Base(DeclarativeBase):
    type_annotation_map = {dict[str, Any]: JSON, list[Any]: JSON, datetime: DateTime(timezone=True)}


class Project(Base):
    __tablename__ = "projects"
    id: Mapped[str] = mapped_column(String(32), primary_key=True)
    name: Mapped[str] = mapped_column(String(200))
    description: Mapped[str] = mapped_column(Text, default="")
    run_mode: Mapped[str] = mapped_column(String(32), default="Review each stage")
    # Name of the publish-to connection or workspace shown on the project page.
    target_connection: Mapped[str] = mapped_column(String(200), default="")
    created_at: Mapped[datetime] = mapped_column(default=now)
    updated_at: Mapped[datetime] = mapped_column(default=now, onupdate=now)

    jobs: Mapped[list[Job]] = relationship(back_populates="project", order_by="Job.id")


class DataSource(Base):
    """A connection: a BI tool sign-in or a database. Secrets are Fernet-encrypted at rest."""

    __tablename__ = "data_sources"
    id: Mapped[str] = mapped_column(String(32), primary_key=True)
    kind: Mapped[str] = mapped_column(String(8))  # bi | db
    tool: Mapped[str | None] = mapped_column(String(8))
    db_type: Mapped[str | None] = mapped_column(String(32))
    name: Mapped[str] = mapped_column(String(200))
    host: Mapped[str] = mapped_column(String(500), default="")
    auth: Mapped[str] = mapped_column(String(100), default="")
    secret_enc: Mapped[bytes | None] = mapped_column(LargeBinary)
    state: Mapped[str] = mapped_column(String(16), default="untested")  # ok | untested | fail
    state_text: Mapped[str] = mapped_column(String(200), default="Not checked yet")
    checks: Mapped[list[Any]] = mapped_column(default=list)
    found: Mapped[str | None] = mapped_column(String(100))
    note: Mapped[str | None] = mapped_column(String(500))
    # Migrations recorded against this connection before they were in this database.
    used_by_extra: Mapped[int] = mapped_column(Integer, default=0)
    checked_at: Mapped[datetime | None] = mapped_column()
    created_at: Mapped[datetime] = mapped_column(default=now)


class Job(Base):
    """One migration: one source report moving to one target."""

    __tablename__ = "jobs"
    id: Mapped[str] = mapped_column(String(32), primary_key=True)
    project_id: Mapped[str | None] = mapped_column(ForeignKey("projects.id", ondelete="SET NULL"))
    name: Mapped[str] = mapped_column(String(200))
    source_tool: Mapped[str] = mapped_column(String(8))
    target_tool: Mapped[str] = mapped_column(String(8))
    publish_to: Mapped[str | None] = mapped_column(String(16))  # workspace | fabric (Power BI only)
    source_connection_id: Mapped[str | None] = mapped_column(ForeignKey("data_sources.id", ondelete="SET NULL"))
    target_connection_id: Mapped[str | None] = mapped_column(ForeignKey("data_sources.id", ondelete="SET NULL"))
    # The report picked from the source connection: {id, name, kind, folder} (None for an uploaded export).
    source_object: Mapped[dict[str, Any] | None] = mapped_column(JSON, nullable=True)
    run_mode: Mapped[str] = mapped_column(String(32), default="Review each stage")
    gates: Mapped[dict[str, Any]] = mapped_column(default=dict)
    # draft | queued | running | waiting | rejected | failed | cancelled | published
    status: Mapped[str] = mapped_column(String(16), default="draft")
    stage: Mapped[str | None] = mapped_column(String(32))
    error: Mapped[str | None] = mapped_column(Text)
    # Roll-up counts shown on project pages.
    items_ok: Mapped[int] = mapped_column(Integer, default=0)
    items_not: Mapped[int] = mapped_column(Integer, default=0)
    items_todo: Mapped[int] = mapped_column(Integer, default=0)
    tests_passed: Mapped[int | None] = mapped_column(Integer)
    tests_total: Mapped[int | None] = mapped_column(Integer)
    created_at: Mapped[datetime] = mapped_column(default=now)
    updated_at: Mapped[datetime] = mapped_column(default=now)

    project: Mapped[Project | None] = relationship(back_populates="jobs")
    stage_runs: Mapped[list[StageRun]] = relationship(back_populates="job", order_by="StageRun.id", cascade="all, delete-orphan")
    changes: Mapped[list[ChangeItem]] = relationship(cascade="all, delete-orphan", order_by="ChangeItem.id")


class StageRun(Base):
    __tablename__ = "stage_runs"
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    job_id: Mapped[str] = mapped_column(ForeignKey("jobs.id", ondelete="CASCADE"), index=True)
    stage: Mapped[str] = mapped_column(String(32))
    attempt: Mapped[int] = mapped_column(Integer, default=1)
    # running | waiting | passed | approved | rejected | failed | cancelled | interrupted
    status: Mapped[str] = mapped_column(String(16), default="running")
    summary: Mapped[str | None] = mapped_column(Text)
    stats: Mapped[dict[str, Any]] = mapped_column(default=dict)
    feedback: Mapped[str | None] = mapped_column(Text)  # what the reviewer asked for on re-run
    reject_reason: Mapped[str | None] = mapped_column(Text)  # why the reviewer rejected this attempt
    started_at: Mapped[datetime] = mapped_column(default=now)
    finished_at: Mapped[datetime | None] = mapped_column()

    job: Mapped[Job] = relationship(back_populates="stage_runs")
    messages: Mapped[list[StageMessage]] = relationship(back_populates="stage_run", order_by="StageMessage.id", cascade="all, delete-orphan")


class StageMessage(Base):
    __tablename__ = "stage_messages"
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    stage_run_id: Mapped[int] = mapped_column(ForeignKey("stage_runs.id", ondelete="CASCADE"), index=True)
    role: Mapped[str] = mapped_column(String(16))  # agent | user | assistant (chat answer) | system | tool | gate
    text: Mapped[str] = mapped_column(Text)
    data: Mapped[dict[str, Any] | None] = mapped_column(JSON)
    at: Mapped[datetime] = mapped_column(default=now)

    stage_run: Mapped[StageRun] = relationship(back_populates="messages")


class StageItemReview(Base):
    """A reviewer's verdict on one item at a gate (a measure, a visual…)."""

    __tablename__ = "stage_item_reviews"
    __table_args__ = (UniqueConstraint("stage_run_id", "item_key"),)
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    stage_run_id: Mapped[int] = mapped_column(ForeignKey("stage_runs.id", ondelete="CASCADE"), index=True)
    item_key: Mapped[str] = mapped_column(String(200))
    verdict: Mapped[str] = mapped_column(String(16))  # ok | change | skip
    note: Mapped[str | None] = mapped_column(Text)
    at: Mapped[datetime] = mapped_column(default=now)


class Artifact(Base):
    __tablename__ = "artifacts"
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    job_id: Mapped[str] = mapped_column(ForeignKey("jobs.id", ondelete="CASCADE"), index=True)
    stage_run_id: Mapped[int | None] = mapped_column(ForeignKey("stage_runs.id", ondelete="SET NULL"))
    kind: Mapped[str] = mapped_column(String(32))  # mcp-config | transcript | pbip | screenshot | notes …
    path: Mapped[str] = mapped_column(String(1000))  # relative to the job's run folder
    size: Mapped[int] = mapped_column(Integer, default=0)
    sha256: Mapped[str | None] = mapped_column(String(64))
    created_at: Mapped[datetime] = mapped_column(default=now)


class ChangeItem(Base):
    """'Changes required': things a person must do after migration."""

    __tablename__ = "change_items"
    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    job_id: Mapped[str] = mapped_column(ForeignKey("jobs.id", ondelete="CASCADE"), index=True)
    group: Mapped[str] = mapped_column(String(32))  # Rebuild | Double-check | Set up
    title: Mapped[str] = mapped_column(String(500))
    detail: Mapped[str] = mapped_column(Text, default="")
    done: Mapped[bool] = mapped_column(Boolean, default=False)


class ScopeExclusion(Base):
    __tablename__ = "scope_exclusions"
    job_id: Mapped[str] = mapped_column(ForeignKey("jobs.id", ondelete="CASCADE"), primary_key=True)
    item_key: Mapped[str] = mapped_column(String(200), primary_key=True)
    reason: Mapped[str | None] = mapped_column(String(500))


class TestDefinition(Base):
    """A test. job_id NULL = library test reused across migrations; otherwise one migration's own."""

    __test__ = False  # not a pytest class
    __tablename__ = "test_definitions"
    id: Mapped[str] = mapped_column(String(32), primary_key=True)
    job_id: Mapped[str | None] = mapped_column(ForeignKey("jobs.id", ondelete="CASCADE"), index=True)
    name: Mapped[str] = mapped_column(String(200))
    kind: Mapped[str] = mapped_column(String(16))  # Data | Look | Security | Behaviour
    check: Mapped[str] = mapped_column(Text)
    tolerance: Mapped[str] = mapped_column(String(50), default="exact")
    applies_to: Mapped[Any] = mapped_column(JSON, default="all")  # "all" or [job ids]
    runs: Mapped[str] = mapped_column(String(20), default="After publish")
    enabled: Mapped[bool] = mapped_column(Boolean, default=True)
    last: Mapped[dict[str, Any] | None] = mapped_column(JSON)
    created_at: Mapped[datetime] = mapped_column(default=now)


class TestRun(Base):
    __test__ = False
    __tablename__ = "test_runs"
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    test_id: Mapped[str] = mapped_column(ForeignKey("test_definitions.id", ondelete="CASCADE"), index=True)
    job_id: Mapped[str] = mapped_column(ForeignKey("jobs.id", ondelete="CASCADE"))
    status: Mapped[str] = mapped_column(String(16))  # queued | running | pass | fail | error
    result: Mapped[dict[str, Any]] = mapped_column(default=dict)
    started_at: Mapped[datetime] = mapped_column(default=now)
    finished_at: Mapped[datetime | None] = mapped_column()


class Extension(Base):
    """Customize: a skill, MCP server, package or utility. Built-ins ship with the app."""

    __tablename__ = "extensions"
    id: Mapped[str] = mapped_column(String(32), primary_key=True)
    kind: Mapped[str] = mapped_column(String(16))  # skill | mcp | package | utility
    name: Mapped[str] = mapped_column(String(200))
    description: Mapped[str] = mapped_column(Text, default="")
    built_in: Mapped[bool] = mapped_column(Boolean, default=False)
    enabled: Mapped[bool] = mapped_column(Boolean, default=True)
    used_by: Mapped[list[Any]] = mapped_column(default=list)
    # Kind-specific fields (routes, transport, endpoint, ecosystem, when, stage, command, …).
    config: Mapped[dict[str, Any]] = mapped_column(default=dict)
    # MCP secrets as NAME=value lines, encrypted. Only the names are ever returned.
    secrets_enc: Mapped[bytes | None] = mapped_column(LargeBinary)
    position: Mapped[int] = mapped_column(Integer, default=0)
    created_at: Mapped[datetime] = mapped_column(default=now)


class ActivityEvent(Base):
    __tablename__ = "activity_events"
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    at: Mapped[datetime] = mapped_column(default=now, index=True)
    actor_kind: Mapped[str] = mapped_column(String(16))  # person | agent | system
    actor_name: Mapped[str] = mapped_column(String(100))
    type: Mapped[str] = mapped_column(String(16))  # approval | agent | run | publish | test | change | setup
    job_id: Mapped[str | None] = mapped_column(String(32), index=True)
    migration: Mapped[str | None] = mapped_column(String(200))
    text: Mapped[str] = mapped_column(Text)
    detail: Mapped[str | None] = mapped_column(Text)


class AppSetting(Base):
    __tablename__ = "app_settings"
    key: Mapped[str] = mapped_column(String(64), primary_key=True)
    value: Mapped[Any] = mapped_column(JSON)


class AssistantChat(Base):
    """A conversation with the Assistant (the chat in the menu). Claude Code keeps the conversation's memory in its own
    session (session_id), so each reply continues where the last one left off."""

    __tablename__ = "assistant_chats"
    id: Mapped[str] = mapped_column(String(32), primary_key=True)
    title: Mapped[str] = mapped_column(String(200), default="New chat")
    session_id: Mapped[str | None] = mapped_column(String(64))
    job_id: Mapped[str | None] = mapped_column(String(32))  # the migration it was opened from, if any
    cost_usd: Mapped[float] = mapped_column(default=0.0)
    created_at: Mapped[datetime] = mapped_column(default=now)
    updated_at: Mapped[datetime] = mapped_column(default=now)

    messages: Mapped[list[AssistantMessage]] = relationship(back_populates="chat", cascade="all, delete-orphan",
                                                            order_by="AssistantMessage.id")


class AssistantMessage(Base):
    __tablename__ = "assistant_messages"
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    chat_id: Mapped[str] = mapped_column(ForeignKey("assistant_chats.id", ondelete="CASCADE"), index=True)
    role: Mapped[str] = mapped_column(String(16))  # user | assistant | error
    text: Mapped[str] = mapped_column(Text)
    #: What the Assistant did for this reply: [{"tool", "server", "detail"}], plus cost and seconds.
    data: Mapped[dict[str, Any] | None] = mapped_column(JSON)
    at: Mapped[datetime] = mapped_column(default=now)

    chat: Mapped[AssistantChat] = relationship(back_populates="messages")

