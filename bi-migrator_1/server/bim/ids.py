"""Readable ids in the same style as the sample data (PRJ-2026-0007, JOB-2026-0112-01, c14…)."""

from __future__ import annotations

import re
from datetime import UTC, datetime

from sqlalchemy import select
from sqlalchemy.orm import Session

from .models import Base


def _max_suffix(db: Session, model: type[Base], pattern: str) -> int:
    rx = re.compile(pattern)
    best = 0
    for (key,) in db.execute(select(model.id)):  # type: ignore[attr-defined]
        m = rx.fullmatch(str(key))
        if m:
            best = max(best, int(m.group(1)))
    return best


def next_simple(db: Session, model: type[Base], prefix: str) -> str:
    return f"{prefix}{_max_suffix(db, model, re.escape(prefix) + r'(\d+)') + 1}"


def next_project(db: Session, model: type[Base]) -> str:
    y = datetime.now(UTC).year
    return f"PRJ-{y}-{_max_suffix(db, model, rf'PRJ-{y}-(\d+)') + 1:04d}"


def next_job(db: Session, model: type[Base]) -> str:
    y = datetime.now(UTC).year
    return f"JOB-{y}-{_max_suffix(db, model, rf'JOB-{y}-(\d+)-\d+') + 1:04d}-01"
