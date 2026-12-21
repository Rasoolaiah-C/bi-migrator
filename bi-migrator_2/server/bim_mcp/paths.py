"""Where BI Migrator finds its two embedded folders: the skills and the code converter.

    <project>/skills/                (SKILLS_HOME: what the AI agent follows, Read → BI Summary → Write)
      read/read-<tool>/              17 readers: extraction scripts, parsers, assessment
      bi-summarizer/                 the hub: source extract → plain-English BI summary
      write/write-<tool>/            5 writers: build from the summary, parity, write report
      agents/                        bi-read-handoff, bi-summarizer-agent, bi-write-handoff
      contracts/                     the hand-offs between stages: source-extract, bi-summary (the middle layer),
                                     neutral-formula, write-report (+ JSON schemas)
      capability-matrix.json         readers, writers and routes
    <project>/engine/                the code converter: compile.mjs (read → summary → write without an agent)

BIM_SKILLS_DIR (or the older BIM_AGENTS_DIR) and BIM_ENGINE_DIR override the locations. Nothing is read from skills
installed elsewhere on the machine.
"""

from __future__ import annotations

import os
from pathlib import Path

PROJECT = Path(__file__).resolve().parent.parent.parent  # <project>/ (server/bim_mcp/paths.py)
AGENT_FILES = {"read": "bi-read-handoff", "summarize": "bi-summarizer-agent", "write": "bi-write-handoff"}


def _override(*names: str) -> Path | None:
    for n in names:
        v = os.environ.get(n)
        if v:
            return Path(v).expanduser().resolve()
    return None


def skills_dir() -> Path | None:
    """skills/ (SKILLS_HOME in the skills' own words), or None when it isn't there."""
    p = _override("BIM_SKILLS_DIR", "BIM_AGENTS_DIR") or PROJECT / "skills"
    return p if (p / "capability-matrix.json").is_file() else None


def engine_dir() -> Path | None:
    """engine/ (the code converter), or None when it isn't there."""
    p = _override("BIM_ENGINE_DIR") or PROJECT / "engine"
    return p if (p / "compile.mjs").is_file() else None


def _skill(rel: str, root: Path | None) -> Path | None:
    root = root or skills_dir()
    d = root / rel if root else None
    return d if d and (d / "SKILL.md").is_file() else None


def read_skill(tool_key: str, root: Path | None = None) -> Path | None:
    """read/read-<tool>/ for a matrix tool key (qlik, tableau, powerbi …)."""
    return _skill(f"read/read-{tool_key}", root)


def write_skill(tool_key: str, root: Path | None = None) -> Path | None:
    return _skill(f"write/write-{tool_key}", root)


def summarizer(root: Path | None = None) -> Path | None:
    return _skill("bi-summarizer", root)


def agent_file(role: str, root: Path | None = None) -> Path | None:
    """agents/<name>.md for a role: read, summarize, write."""
    root = root or skills_dir()
    f = root / "agents" / f"{AGENT_FILES[role]}.md" if root and role in AGENT_FILES else None
    return f if f and f.is_file() else None


def contract(name: str, root: Path | None = None) -> Path | None:
    """contracts/<name> (e.g. bi-summary.schema.json)."""
    root = root or skills_dir()
    f = root / "contracts" / name if root else None
    return f if f and f.is_file() else None
