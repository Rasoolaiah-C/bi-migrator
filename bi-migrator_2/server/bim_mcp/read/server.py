"""bim-read MCP server (stdio): read the source report, for the migration agent.

Run:  python -m bim_mcp read

Environment (set by the BI Migrator backend for each stage):
  BIM_INPUT_ROOT  the migration's source folder (what the person uploaded); reads stay inside it
  BIM_WORK_ROOT   the migration's run folder; qlik_extract(save=True) writes 01-read/native/qlik-ir.json there

Only reads files. Never connects to Qlik or changes anything in it.
"""

from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any

from mcp.server.mcpserver import MCPServer
from mcp.server.mcpserver.exceptions import ToolError
from mcp.types import ToolAnnotations

from . import core, qlik

READ_ONLY = ToolAnnotations(readOnlyHint=True, destructiveHint=False, idempotentHint=True, openWorldHint=False)

server = MCPServer(
    "bim-read",
    instructions=(
        "Reads the source report the reviewer uploaded (its export folder) and describes it: tables and "
        "load script, master items, sheets and visuals, complexity, and what has no equivalent in the target. "
        "Start with qlik_assess; use qlik_extract for the full detail to map into source-extract.json."
    ),
)


def _folder(folder: str | None) -> Path:
    root = os.environ.get("BIM_INPUT_ROOT")
    if not folder and not root:
        raise ToolError("pass folder (the app export)")
    try:
        base = core.check_inside(folder or root, root)
    except ValueError as e:
        raise ToolError(str(e)) from None
    found = qlik.find_export(base)
    if not found:
        raise ToolError("no Qlik app export (unbuild or discovery folder) found there")
    return found


def _extract(folder: str | None) -> dict[str, Any]:
    try:
        return qlik.extract(_folder(folder))
    except qlik.ReadError as e:
        raise ToolError(str(e)) from None


@server.tool(annotations=READ_ONLY)
def list_readers() -> dict[str, Any]:
    """Which source tools bim-read can read, and what input each needs."""
    return core.READERS


@server.tool(annotations=READ_ONLY)
def qlik_assess(folder: str | None = None, target: str = "pb") -> dict[str, Any]:
    """Complexity (the read-qlik rubric: auto / manual / unhandled, cost and tag), pre-checks, and the
    visuals with no direct equivalent in the target (pb = Power BI, tb = Tableau, qs = QuickSight, st = Streamlit, om = Omni)."""
    a = qlik.analyse(_extract(folder), target=target)
    return {k: a[k] for k in ("app", "format", "inventory", "complexity", "preChecks", "noEquivalent", "connections")}


@server.tool(annotations=READ_ONLY)
def qlik_inventory(folder: str | None = None) -> list[dict[str, Any]]:
    """Every table, master measure, sheet and visual, with flags (SET, AGGR, EXTENSION, MAP) and what
    needs a person. Item ids match the Scope tab, so items the reviewer left out can be skipped."""
    return qlik.analyse(_extract(folder))["scopeItems"]


@server.tool(annotations=READ_ONLY)
def qlik_load_script(folder: str | None = None) -> dict[str, Any]:
    """The load script read into final tables (fields and sources), mapping tables, variables,
    Section Access, and the gaps that can't be carried over."""
    s = _extract(folder)["script"]
    return {k: s.get(k) for k in ("tables", "mappings", "variables", "sectionAccess", "connections", "gaps", "warnings")}


@server.tool(annotations=ToolAnnotations(readOnlyHint=False, destructiveHint=False, idempotentHint=True, openWorldHint=False))
def qlik_extract(folder: str | None = None, save: bool = True) -> dict[str, Any]:
    """The full neutral IR (qdisc.mjs) plus the parsed load script. With save, also writes it to
    <WORK>/01-read/native/qlik-ir.json. Returns a summary and the saved path."""
    data = _extract(folder)
    ir = data["ir"]
    summary = {"app": ir.get("appName"), "format": ir.get("format"), "sheets": len(ir.get("sheets", [])),
               "objects": len(ir.get("objects", {})), "masterMeasures": len(ir.get("masterMeasures", [])),
               "tables": len(data["script"].get("tables", []))}
    work = os.environ.get("BIM_WORK_ROOT")
    if save and work:
        out = Path(work) / "01-read" / "native" / "qlik-ir.json"
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(json.dumps(data, ensure_ascii=False, indent=1), encoding="utf-8")
        summary["saved"] = str(out)
    elif not save:
        summary["data"] = data
    return summary


def main() -> None:
    server.run("stdio")
