"""bim-verify MCP server (stdio): checks on the hub's hand-off files, for the migration agent.

Run:  python -m bim_mcp verify

Environment (set by the BI Migrator backend for each stage):
  BIM_WORK_ROOT   the migration's run folder (01-read/, 02-summary/, 03-write-<target>/); every
                  `work` argument must be inside it
  BIM_TARGET      the write skill's tool key for this migration (powerbi, tableau, quicksight …)
  BIM_AGENTS_DIR  BIM_Agents, whose contracts/ hold the schemas (default: the one in the project)

The agent can check and report; it cannot sign anything off or approve the summary. Those are
a person's decisions, made in the BI Migrator app.
"""

from __future__ import annotations

import os
from pathlib import Path
from typing import Any

from mcp.server.mcpserver import MCPServer
from mcp.server.mcpserver.exceptions import ToolError
from mcp.types import ToolAnnotations

from . import core

READ_ONLY = ToolAnnotations(readOnlyHint=True, destructiveHint=False, idempotentHint=True, openWorldHint=False)

server = MCPServer(
    "bim-verify",
    instructions=(
        "Checks a migration's run folder against BIM_Agents' contracts: check_extract after Read, check_summary "
        "after the BI Summarizer, check_plan after building, check_report and check_parity after the write report. "
        "list_gaps and list_parity_results show what needs a person. Never edit signoff.json or record approval in "
        "review.md yourself: those are the reviewer's decisions, made in the BI Migrator app."
    ),
)


def _work(work: str | None) -> Path:
    """Refusals are ToolErrors, so the agent sees why (other exceptions are hidden as crashes)."""
    root = os.environ.get("BIM_WORK_ROOT")
    if not work and not root:
        raise ToolError("pass work (the migration's run folder)")
    try:
        return core.check_work(work or root, root)
    except ValueError as e:
        raise ToolError(str(e)) from None


def _target(target: str | None = None) -> str:
    t = target or os.environ.get("BIM_TARGET", "")
    if not t:
        raise ToolError("pass target, the write skill's tool key (powerbi, tableau, quicksight …)")
    return t


@server.tool(annotations=READ_ONLY)
def check_extract(work: str | None = None) -> dict[str, Any]:
    """01-read/source-extract.json exists and validates against contracts/source-extract.schema.json; counts."""
    return core.assert_extract(_work(work)).as_dict()


@server.tool(annotations=READ_ONLY)
def check_summary(work: str | None = None) -> dict[str, Any]:
    """02-summary/bi-summary.json validates against the schema, bi-summary.md and review.md exist, every
    extract id is accounted for (item or gap), and every unresolved item has a gap."""
    return core.assert_summary(_work(work)).as_dict()


@server.tool(annotations=READ_ONLY)
def summary_approved(work: str | None = None) -> bool:
    """Whether 02-summary/review.md records the reviewer's approval. Don't build until it does."""
    return core.summary_approved(_work(work))


@server.tool(annotations=READ_ONLY)
def check_plan(work: str | None = None, target: str | None = None) -> dict[str, Any]:
    """03-write-<target>/build-plan.md maps every summary item, and build/ holds files."""
    return core.assert_plan(_work(work), _target(target)).as_dict()


@server.tool(annotations=READ_ONLY)
def check_report(work: str | None = None, target: str | None = None) -> dict[str, Any]:
    """03-write-<target>/write-report.json exists and lists every summary item."""
    return core.assert_report(_work(work), _target(target)).as_dict()


@server.tool(annotations=READ_ONLY)
def check_parity(work: str | None = None, target: str | None = None) -> dict[str, Any]:
    """Parity gate: every parity check in write-report.json passes or has a person's sign-off."""
    return core.assert_parity(_work(work), _target(target)).as_dict()


@server.tool(annotations=READ_ONLY)
def list_gaps(work: str | None = None, target: str | None = None) -> list[dict[str, Any]]:
    """The summary's gaps and the write report's gaps, with stable ids and sign-off state.
    Security gaps are flagged: never drop them silently."""
    return core.list_gaps(_work(work), target or os.environ.get("BIM_TARGET"))


@server.tool(annotations=READ_ONLY)
def list_parity_results(work: str | None = None, target: str | None = None) -> list[dict[str, Any]]:
    """Every parity result in write-report.json with its verdict and sign-off state."""
    return core.list_parity(_work(work), _target(target))


@server.tool(annotations=READ_ONLY)
def read_report(work: str | None = None, name: str = "summary", target: str | None = None) -> str:
    """Read read-notes, summary (bi-summary.md), review, or with a target build-plan / write-report (.md)."""
    return core.read_report(_work(work), name, target or os.environ.get("BIM_TARGET"))


def main() -> None:
    server.run("stdio")
