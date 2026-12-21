"""Environment doctor: checks the runtimes and CLIs the skills' scripts need on this computer.

Replaces the 24 copies of doctor/bootstrap in the Skills Export. Only reads versions; installs
nothing. Each probe has a short timeout so a hung CLI can't stall the page.
"""

from __future__ import annotations

import os
import re
import shutil
import subprocess
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from pathlib import Path
from typing import Any


@dataclass(frozen=True)
class Probe:
    name: str
    commands: tuple[tuple[str, ...], ...]  # first one found on PATH is used
    detail: str
    missing: str = "fail"  # state when not found: fail | warn
    needed_for: str = ""


PROBES: tuple[Probe, ...] = (
    Probe("Ruby and Bundler", (("ruby", "--version"),), "Scripts in some read skills (Domo and others).", needed_for="some read skills"),
    Probe("Python 3.11+", (("python", "--version"), ("python3", "--version"), ("py", "--version")), "Assessments, discovery and parity scripts."),
    Probe("uv", (("uv", "--version"),), "Runs the Python skills in their own environments.", missing="warn"),
    Probe("Node.js 22+", (("node", "--version"),), "The writers' builders (PbiKit, QsKit, appgen) and the readers' parsers."),
    Probe("AWS CLI v2", (("aws", "--version"),), "QuickSight read and deploy.", missing="warn", needed_for="QuickSight routes"),
    Probe("qlik-cli", (("qlik", "version"),), "Qlik Cloud access for read-qlik.", missing="warn", needed_for="Qlik routes"),
    Probe("corectl", (("corectl", "version"),), "Qlik engine access for read-qlik.", missing="warn", needed_for="Qlik on-prem"),
    Probe("Fabric CLI (fab)", (("fab", "--version"),), "Publishing to Microsoft Fabric.", missing="warn", needed_for="Fabric publishing"),
    Probe("Snowflake CLI", (("snow", "--version"),), "Warehouse landing and parity.", missing="warn", needed_for="warehouse landing"),
    Probe("Claude Code CLI", (("claude", "--version"),), "Runs the migration and test agents.", missing="warn", needed_for="real agent runs (dry-run used meanwhile)"),
)

_VERSION = re.compile(r"\d+\.\d+(?:\.\d+)?")


def _run(cmd: tuple[str, ...]) -> dict[str, Any] | None:
    exe = shutil.which(cmd[0])
    if not exe:
        return None
    try:
        out = subprocess.run([exe, *cmd[1:]], capture_output=True, text=True, timeout=8, stdin=subprocess.DEVNULL)
    except (OSError, subprocess.TimeoutExpired) as e:
        return {"state": "warn", "version": None, "error": type(e).__name__}
    text = (out.stdout or out.stderr or "").strip()
    m = _VERSION.search(text)
    return {"state": "pass" if out.returncode == 0 else "warn", "version": m.group(0) if m else None, "error": None if out.returncode == 0 else text[:200]}


def _probe(p: Probe) -> dict[str, Any]:
    for cmd in p.commands:
        r = _run(cmd)
        if r is not None:
            v = f"{r['version']} · " if r["version"] else ""
            detail = f"{v}{p.detail}" if r["state"] == "pass" else f"Found but didn’t answer ({r['error'] or 'no output'})."
            return {"name": p.name, "state": r["state"], "detail": detail}
    need = f" Needed for {p.needed_for}." if p.needed_for else ""
    return {"name": p.name, "state": p.missing, "detail": f"Not installed.{need}"}


def _power_bi_desktop() -> dict[str, Any]:
    if os.name != "nt":
        return {"name": "Power BI Desktop", "state": "warn", "detail": "Windows only. Needed by the Power BI Modeling MCP."}
    roots = [os.environ.get("ProgramFiles", r"C:\Program Files"), os.path.expandvars(r"%LOCALAPPDATA%\Microsoft\WindowsApps")]
    for r in roots:
        for rel in (r"Microsoft Power BI Desktop\bin\PBIDesktop.exe", "PBIDesktopStore.exe"):
            if Path(r, rel).exists():
                return {"name": "Power BI Desktop", "state": "pass", "detail": "Installed. Used by the Power BI Modeling MCP."}
    return {"name": "Power BI Desktop", "state": "warn", "detail": "Not found. Needed by the Power BI Modeling MCP for local models."}


def _storage(data_dir: Path) -> dict[str, Any]:
    data_dir.mkdir(parents=True, exist_ok=True)
    free = shutil.disk_usage(data_dir).free / 1024**3
    state = "pass" if free >= 5 else "warn" if free >= 1 else "fail"
    return {"name": "Storage space", "state": state, "detail": f"{free:.0f} GB free where run files are kept."}


def run_doctor(data_dir: Path, agent_mode: str, agents: Path | None = None) -> list[dict[str, Any]]:
    with ThreadPoolExecutor(max_workers=8) as ex:
        results = list(ex.map(_probe, PROBES))
    results.insert(4, _power_bi_desktop())
    results.append(_storage(data_dir))
    results.append(_skills(agents))
    results.append({
        "name": "Migration agent",
        "state": "pass" if agent_mode == "claude" else "warn",
        "detail": "Claude Code runs each stage." if agent_mode == "claude" else "Dry run: the stand-in agent reads and writes nothing; the checks still run.",
    })
    return results


def _skills(agents: Path | None) -> dict[str, Any]:
    """BIM_Agents in place: readers, the summarizer hub, writers and the stage agents."""
    if not agents:
        return {"name": "Migration skills", "state": "fail",
                "detail": "BIM_Agents not found (bi-migrator/BIM_Agents or BIM_AGENTS_DIR); nothing can be read, summarized or written."}
    readers = sorted(p.name for p in (agents / "read").glob("read-*") if (p / "SKILL.md").is_file())
    writers = sorted(p.name for p in (agents / "write").glob("write-*") if (p / "SKILL.md").is_file())
    hub = (agents / "bi-summarizer" / "SKILL.md").is_file()
    roles = [r for r in ("bi-read-handoff", "bi-summarizer-agent", "bi-write-handoff") if (agents / "agents" / f"{r}.md").is_file()]
    missing = [x for x, ok in (("the bi-summarizer hub", hub), ("an agent definition", len(roles) == 3),
                               ("readers", bool(readers)), ("writers", bool(writers))) if not ok]
    detail = f"BIM_Agents: {len(readers)} readers, {len(writers)} writers, " + ("the summarizer hub" if hub else "no summarizer hub") + \
        f", {len(roles)} of 3 stage agents."
    return {"name": "Migration skills", "state": "fail" if missing else "pass",
            "detail": detail + (f" Missing {', '.join(missing)}." if missing else "")}
