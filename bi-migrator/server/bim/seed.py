"""First-run data.

Built-in extensions (Customize) are always kept in step with catalog/seed.json: new built-ins are
added and their descriptions refreshed, while the user's on/off choice is kept.

Sample projects, migrations, connections, library tests and activity are only added to an empty
database, and only when BIM_SEED is not 0. They are the same records the web app showed before it
had a backend (exported from its stores into catalog/seed.json).
"""

from __future__ import annotations

import json
import re
from datetime import UTC, datetime, timedelta
from typing import Any

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from . import settings as settings_mod
from .config import CATALOG_DIR
from .models import ActivityEvent, DataSource, Extension, Job, Project, StageRun, TestDefinition
from .platforms import STAGES

EXT_KEYS = {"id", "kind", "name", "description", "builtIn", "enabled", "usedBy"}


def _load() -> dict[str, Any]:
    return json.loads((CATALOG_DIR / "seed.json").read_text(encoding="utf-8"))


def sync_builtins(db: Session) -> None:
    data = _load()
    current = {e["id"] for e in data["extensions"] if e.get("builtIn")}
    # Built-ins dropped from the catalog are removed (the person's own additions are never touched).
    for x in db.scalars(select(Extension).where(Extension.built_in.is_(True))):
        if x.id not in current:
            db.delete(x)
    for pos, e in enumerate(data["extensions"]):
        if not e.get("builtIn"):
            continue
        cfg = {k: v for k, v in e.items() if k not in EXT_KEYS}
        x = db.get(Extension, e["id"])
        if x is None:
            db.add(Extension(id=e["id"], kind=e["kind"], name=e["name"], description=e["description"], built_in=True,
                             enabled=e["enabled"], used_by=e["usedBy"], config=cfg, position=pos))
        else:
            # Keep what the last Test found (status, detail): the catalog only says how to start it.
            kept = {k: v for k, v in (x.config or {}).items() if k in ("checkDetail",) or (k == "status" and "checkDetail" in (x.config or {}))}
            x.name, x.description, x.used_by, x.config, x.position, x.built_in = e["name"], e["description"], e["usedBy"], {**cfg, **kept}, pos, True


_AGO = re.compile(r"(\d+)\s*([mhd]) ago")


def _when(text: str, base: datetime) -> datetime:
    """'just now', '2m ago', 'yesterday', 'Nov 21' → a timestamp."""
    t = text.strip().lower()
    if t in ("just now", "now"):
        return base
    if t == "yesterday":
        return base - timedelta(days=1)
    m = _AGO.fullmatch(t)
    if m:
        n, unit = int(m.group(1)), m.group(2)
        return base - {"m": timedelta(minutes=n), "h": timedelta(hours=n), "d": timedelta(days=n)}[unit]
    try:
        d = datetime.strptime(f"{text.strip()} {base.year}", "%b %d %Y").replace(tzinfo=UTC, hour=12)
        return d if d <= base else d.replace(year=base.year - 1)
    except ValueError:
        return base - timedelta(days=7)


STATUS_FROM_LABEL = {"Waiting for you": "waiting", "Published": "published", "Migrating": "running", "Not started": "draft"}


def seed_samples(db: Session) -> None:
    if db.scalar(select(func.count()).select_from(Project)) or db.scalar(select(func.count()).select_from(Job)):
        return
    data = _load()
    base = datetime.now(UTC)

    conns: dict[str, DataSource] = {}
    for c in data["connections"]:
        ds = DataSource(
            id=c["id"], kind=c["kind"], tool=c.get("tool"), db_type=c.get("dbType"), name=c["name"], host=c.get("host", ""),
            auth=c.get("auth", ""), state=c["state"], state_text=c["stateText"], checks=c.get("checks", []),
            found=c.get("found"), note=c.get("note"), checked_at=_when(c.get("checked", "1d ago"), base),
            # Sample connections have no real secret; mark them as not set.
            secret_enc=None,
        )
        conns[ds.id] = ds
        db.add(ds)
    by_tool: dict[str, str] = {}
    for c in conns.values():
        if c.tool:
            by_tool.setdefault(c.tool, c.id)
    by_name = {c.name: c.id for c in conns.values()}

    jobs: dict[str, Job] = {}
    for p in data["projects"]:
        db.add(Project(id=p["id"], name=p["name"], description=p["description"], run_mode=p["runMode"],
                       target_connection=p["targetConnection"], created_at=base - timedelta(days=30)))
        for r in p["reports"]:
            status = STATUS_FROM_LABEL.get(r["status"], "draft")
            stage = r["stage"].removesuffix(" gate") if r["stage"] in [f"{s} gate" for s in STAGES] or r["stage"] in STAGES else None
            passed, _, total = r["tests"].partition("/")
            to = "pb" if r["to"] == "fb" else r["to"]
            when = _when(r["when"], base)
            j = Job(
                id=r["job"], project_id=p["id"], name=r["name"], source_tool=r["from"], target_tool=to,
                publish_to="fabric" if r["to"] == "fb" else ("workspace" if to == "pb" else None),
                source_connection_id=by_tool.get(r["from"]),
                target_connection_id=by_name.get(p["targetConnection"]) or by_tool.get(r["to"]),
                run_mode=p["runMode"], gates={s: True for s in STAGES}, status=status, stage=stage if status != "published" else "Publish",
                items_ok=r["ok"], items_not=r["not"], items_todo=r["todo"],
                tests_passed=int(passed) if total else None, tests_total=int(total) if total else None,
                created_at=when - timedelta(hours=2), updated_at=when,
            )
            jobs[j.id] = j
            db.add(j)
    db.flush()

    # Stage history for the migration that is waiting at a gate, so Approve / Reject work on it.
    for j in jobs.values():
        if j.status == "waiting" and j.stage:
            for s in STAGES[: STAGES.index(j.stage) + 1]:
                db.add(StageRun(job_id=j.id, stage=s, attempt=1, status="waiting" if s == j.stage else "approved",
                                summary="Sample run from before the backend existed.", started_at=j.updated_at - timedelta(minutes=5), finished_at=j.updated_at))
        elif j.status == "running":
            # Shown as running in the sample; it is marked interrupted on the next start.
            db.add(StageRun(job_id=j.id, stage=j.stage or STAGES[0], attempt=1, status="running", started_at=j.updated_at))

    # Connections' "used by" counts in the sample include migrations that aren't in this database.
    counts: dict[str, int] = {}
    for j in jobs.values():
        for cid in {j.source_connection_id, j.target_connection_id} - {None}:
            counts[cid] = counts.get(cid, 0) + 1  # type: ignore[index]
    for c in data["connections"]:
        conns[c["id"]].used_by_extra = max(0, int(c.get("usedBy", 0)) - counts.get(c["id"], 0))

    # Migrations the test library refers to that belong to no project in the sample.
    known = {"JOB-2026-0109-02": ("Marketing Funnel", "lk", "sg"), "JOB-2026-0108-01": ("Regional P&L", "pb", "tb"),
             "JOB-2026-0105-03": ("Customer 360", "ts", "pb"), "JOB-2026-0104-01": ("Inventory Health", "do", "fb"),
             "JOB-2026-0098-02": ("Executive KPIs", "pb", "om")}
    for jid, (name, src, tgt) in known.items():
        if jid not in jobs:
            to = "pb" if tgt == "fb" else tgt
            db.add(Job(id=jid, name=name, source_tool=src, target_tool=to, publish_to="fabric" if tgt == "fb" else None,
                       status="published", stage="Publish", gates={s: True for s in STAGES},
                       created_at=base - timedelta(days=20), updated_at=base - timedelta(days=14)))
    db.flush()

    for t in data["libraryTests"]:
        db.add(TestDefinition(id=t["id"], job_id=None, name=t["name"], kind=t["kind"], check=t["check"], tolerance=t["tolerance"],
                              applies_to=t["appliesTo"], runs=t["runs"], enabled=t["enabled"], last=t.get("last")))

    for e in data["extensions"]:
        if not e.get("builtIn"):
            cfg = {k: v for k, v in e.items() if k not in EXT_KEYS}
            db.add(Extension(id=e["id"], kind=e["kind"], name=e["name"], description=e["description"], built_in=False,
                             enabled=e["enabled"], used_by=e["usedBy"], config=cfg, position=1000))

    for a in sorted(data["activity"], key=lambda a: a["at"]):
        db.add(ActivityEvent(at=datetime.fromisoformat(a["at"].replace("Z", "+00:00")), actor_kind=a["actor"]["kind"], actor_name=a["actor"]["name"],
                             type=a["type"], job_id=a.get("job"), migration=a.get("migration"), text=a["text"], detail=a.get("detail")))

    settings_mod.save(db, settings_mod.Settings.model_validate(data["settings"]))
