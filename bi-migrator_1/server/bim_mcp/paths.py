"""Where BI Migrator's skills live: BIM_Agents, embedded in the project.

    bi-migrator/BIM_Agents/          (the Skills Export: Read → BI Summary → Write)
      read/read-<tool>/              17 readers: assessment, discovery, parsers, warehouse landing
      bi-summarizer/                 the hub: source extract → plain-English BI summary
      write/write-<tool>/            6 writers: build from the summary, parity, write report
      agents/                        bi-read-handoff, bi-summarizer-agent, bi-write-handoff, orchestrator
      contracts/                     source-extract, bi-summary, neutral-formula, write-report (+ schemas)
      common/                        optional gate scripts for the Node-based writers
      capability-matrix.json         readers, writers and routes

BIM_AGENTS_DIR overrides the location. Nothing is read from skills installed elsewhere on the machine.
"""

from __future__ import annotations

import os
from pathlib import Path

PROJECT = Path(__file__).resolve().parent.parent.parent  # bi-migrator/
AGENT_FILES = {"read": "bi-read-handoff", "summarize": "bi-summarizer-agent", "write": "bi-write-handoff",
               "orchestrate": "bi-migration-orchestrator"}


def agents_dir() -> Path | None:
    """BIM_Agents (SKILLS_HOME in the skills' own words)."""
    v = os.environ.get("BIM_AGENTS_DIR")
    p = Path(v).expanduser().resolve() if v else PROJECT / "BIM_Agents"
    return p if (p / "capability-matrix.json").is_file() else None


def _skill(rel: str, root: Path | None) -> Path | None:
    root = root or agents_dir()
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
    """agents/<name>.md for a role: read, summarize, write, orchestrate."""
    root = root or agents_dir()
    f = root / "agents" / f"{AGENT_FILES[role]}.md" if root else None
    return f if f and f.is_file() else None


def contract(name: str, root: Path | None = None) -> Path | None:
    """contracts/<name> (e.g. bi-summary.schema.json)."""
    root = root or agents_dir()
    f = root / "contracts" / name if root else None
    return f if f and f.is_file() else None
