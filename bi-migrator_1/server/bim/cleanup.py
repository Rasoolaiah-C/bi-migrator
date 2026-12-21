"""Run-file clean-up (Settings → Keep run files).

"Run files" are what each stage attempt leaves next to the migration: the transcript, mcp.json,
stage-result.json, the agent's scratch files and the per-run skills plugin (whose skill folders are
links into BIM_Agents), plus rendered data and screenshots in 01-read/. The hand-off files a person
reviews and downloads (source extract, BI summary, the build, the write report, sign-offs) are kept.

Links are removed as links, never followed, so BIM_Agents is never touched.
"""

from __future__ import annotations

import logging
import os
import re
import shutil
import threading
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session, sessionmaker

from .db import session_scope
from .models import Artifact, Job
from .settings import load as load_settings

log_ = logging.getLogger("bim.cleanup")
STAGE_FOLDER = re.compile(r"^\d-[a-z-]+-\d+$")  # e.g. 2-semantic-model-1
EVERY = 6 * 3600


def _is_link(p: Path) -> bool:
    return p.is_symlink() or (hasattr(os.path, "isjunction") and os.path.isjunction(p))


def safe_rmtree(root: Path) -> None:
    """Delete a folder; links (junctions, symlinks) inside it are unlinked, not followed."""
    if not root.exists() and not _is_link(root):
        return
    if _is_link(root):
        os.rmdir(root) if root.is_dir() else root.unlink()
        return
    for dirpath, dirnames, _ in os.walk(root, topdown=True):
        for d in list(dirnames):
            p = Path(dirpath) / d
            if _is_link(p):
                try:
                    os.rmdir(p)  # removes a junction / directory symlink itself
                except OSError:
                    p.unlink(missing_ok=True)
                dirnames.remove(d)
    shutil.rmtree(root, ignore_errors=True)


def _size(p: Path) -> int:
    n = 0
    for dirpath, dirnames, files in os.walk(p):
        dirnames[:] = [d for d in dirnames if not _is_link(Path(dirpath) / d)]
        for f in files:
            try:
                n += (Path(dirpath) / f).stat().st_size
            except OSError:
                pass
    return n


def clean(sessions: sessionmaker[Session], runs_dir: Path, *, older_than_days: int | None) -> dict[str, Any]:
    """Remove run files of migrations that aren't running. older_than_days None = all of them now."""
    cutoff = datetime.now(UTC) - timedelta(days=older_than_days) if older_than_days else None
    removed, freed, jobs = 0, 0, 0
    with session_scope(sessions) as db:
        for j in db.scalars(select(Job).where(Job.status.not_in(("running", "queued")))):
            updated = j.updated_at if j.updated_at.tzinfo else j.updated_at.replace(tzinfo=UTC)
            if cutoff and updated > cutoff:
                continue
            base = runs_dir / j.id
            if not base.is_dir():
                continue
            targets = [p for p in base.iterdir() if p.is_dir() and STAGE_FOLDER.match(p.name)]
            targets += [p for p in (base / "work" / "01-read" / "data", base / "work" / "01-read" / "screenshots") if p.is_dir()]
            if not targets:
                continue
            jobs += 1
            for p in targets:
                freed += _size(p)
                safe_rmtree(p)
                removed += 1
                rel = p.relative_to(base).as_posix()
                for a in db.scalars(select(Artifact).where(Artifact.job_id == j.id)):
                    if a.path == rel or a.path.startswith(rel + "/"):
                        db.delete(a)
    return {"folders": removed, "migrations": jobs, "bytes": freed}


def start_schedule(sessions: sessionmaker[Session], runs_dir: Path, stop: threading.Event) -> threading.Thread:
    """Applies Keep run files at start-up and every 6 hours (0 = until I delete them)."""

    def loop() -> None:
        while not stop.is_set():
            try:
                with session_scope(sessions) as db:
                    days = load_settings(db).keep_days
                if days:
                    r = clean(sessions, runs_dir, older_than_days=days)
                    if r["folders"]:
                        log_.info("removed %s run folder(s) older than %s days", r["folders"], days)
            except Exception:  # never let clean-up take the app down
                log_.exception("run-file clean-up failed")
            stop.wait(EVERY)

    t = threading.Thread(target=loop, name="bim-cleanup", daemon=True)
    t.start()
    return t
