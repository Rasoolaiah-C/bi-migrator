"""What a stage needs, checked when that stage starts, and nothing else.

The full computer check (every runtime and vendor CLI any route might use) stays on Settings →
Check this computer. A stage checks only what it is about to use: Pre-check reads a Qlik export
with Node.js and the read-qlik parsers; the summary stage needs Claude Code, the summarizer and the
extract; the build needs the writer, its builders and (for Power BI) the Modeling MCP; Validation
in Power BI needs Power BI Desktop. A failed need stops the stage before any agent starts.
"""

from __future__ import annotations

import re
import shutil
from pathlib import Path
from typing import Any

from bim_mcp.paths import agent_file, read_skill, summarizer, write_skill
from bim_mcp.read import qlik as read_qlik

from .doctor import PROBES, _power_bi_desktop, _probe

PBI_MODELING_MCP = "Power BI Modeling MCP"


def _row(name: str, ok: bool | None, detail: str) -> dict[str, Any]:
    return {"name": name, "state": "pass" if ok else "warn" if ok is None else "fail", "detail": detail}


def _node(min_major: int) -> dict[str, Any]:
    p = _probe(next(x for x in PROBES if x.name.startswith("Node.js")))
    if p["state"] != "pass":
        return _row(f"Node.js {min_major}+", False, p["detail"])
    m = re.match(r"(\d+)", p["detail"])
    major = int(m.group(1)) if m else 0
    return _row(f"Node.js {min_major}+", major >= min_major, p["detail"].split(" · ")[0] + ("" if major >= min_major else f": {min_major} or later is needed."))


def _claude(agent_name: str) -> dict[str, Any]:
    if agent_name != "claude":
        return _row("Claude Code", True, "Dry run: the stand-in agent is used, so Claude Code isn't needed.")
    exe = shutil.which("claude")
    return _row("Claude Code", bool(exe), "Runs this stage's agent." if exe else "Not installed or not on PATH; the agent can't start.")


def _skill(label: str, path: Path | None) -> dict[str, Any]:
    return _row(label, bool(path), "In BIM_Agents." if path else "Not found in BIM_Agents.")


def _file(label: str, path: Path, missing: str) -> dict[str, Any]:
    return _row(label, path.exists(), "There." if path.exists() else missing)


def stage_needs(*, stage: str, role: str | None, local_read: bool, read_key: str | None, write_key: str | None,
                agent_name: str, agents: Path | None, work: Path, export: Path | None, blocker: str | None,
                mcp_names: list[str]) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    extract = work / "01-read" / "source-extract.json"
    summary = work / "02-summary" / "bi-summary.json"
    build = work / f"03-write-{write_key}" / "build"
    if stage == "BI summary":
        rows += [_claude(agent_name), _skill("bi-summarizer skill", summarizer(agents)), _skill("bi-summarizer-agent", agent_file("summarize", agents))]
        if extract.is_file():
            rows.append(_row("Source extract", True, "Written when the report was read."))
        elif local_read:
            rows += [
                _row("Source export", bool(export), "The app the Analysis read." if export else "No export in the run folder; read the report again."),
                _row("Something to migrate", not blocker, blocker or "The app has a data model, master items or charts with fields."),
                _node(18),
                _row("read-qlik parsers", bool(read_qlik.skill_lib()), "qdisc.mjs and qvs.mjs in BIM_Agents." if read_qlik.skill_lib()
                     else "qdisc.mjs and qvs.mjs aren't in BIM_Agents/read/read-qlik/scripts/lib."),
            ]
        else:
            rows += [_skill(f"read-{read_key} skill (reads the source first)", read_skill(read_key or "", agents)),
                     _skill("bi-read-handoff agent", agent_file("read", agents))]
    elif stage == "Pre-check":
        rows += [_file("BI summary", summary, "02-summary/bi-summary.json is missing; run the BI summary stage."),
                 _row("Source export", True, "The app the Analysis read.") if local_read else
                 _file("Source extract", extract, "01-read/source-extract.json is missing; re-run the BI summary stage.")]
        if local_read:
            rows.append(_node(18))
    elif stage in ("Semantic model", "Visuals and pages", "Validation"):
        rows += [_claude(agent_name), _skill(f"write-{write_key} skill", write_skill(write_key or "", agents)),
                 _skill("bi-write-handoff agent", agent_file("write", agents)),
                 _file("BI summary", summary, "02-summary/bi-summary.json is missing; re-run the BI summary stage.")]
        if stage in ("Semantic model", "Visuals and pages"):
            rows.append(_node(22))
        if stage != "Semantic model":
            rows.append(_file("The model", build, "Nothing was built; re-run Semantic model."))
        if write_key == "powerbi" and stage == "Semantic model":
            ok = PBI_MODELING_MCP in mcp_names
            rows.append(_row(PBI_MODELING_MCP, ok, "Offered to the agent (licence accepted)." if ok else
                             "Not offered: switch it on and accept its licence in Customize → MCP servers."))
            if ok:
                rows.append(_row("npx", bool(shutil.which("npx")), "Starts the Modeling MCP." if shutil.which("npx") else "npx isn't on PATH (it comes with Node.js)."))
            d = _power_bi_desktop()
            rows.append(_row("Power BI Desktop", d["state"] == "pass", "Installed: you sign in to the source there, and the model is finished in the open file."
                             if d["state"] == "pass" else "Not found. You sign in to the source in Power BI Desktop, and the model is finished in the open file."))
    elif stage == "Publish":
        rows.append(_file("The build", build, "Nothing was built to download."))
    return rows
