"""bim-app MCP server (stdio): BI Migrator's own actions for the Assistant, and the approval gate.

Run:  python -m bim_mcp app

Environment (set by the BI Migrator backend for each Assistant reply):
  BIM_API_URL   the backend, e.g. http://127.0.0.1:8765
  BIM_CHAT_ID   the Assistant conversation this reply belongs to

Two kinds of tools:
- Reads (list_*, get_*) the Assistant may call freely.
- Actions (start, stop, re-run, restart, answer questions, approve a stage, read the source again, test a
  connection). Claude Code never runs one of these without a person's yes: the backend starts it with
  `--permission-prompt-tool mcp__bim-app__approve`, so every tool that isn't read-only (here, in Jira, Confluence,
  git or any other server) goes through `approve`, which shows an approval card in the chat and waits for the
  person's click.
"""

from __future__ import annotations

import json
import os
import re
import time
import urllib.error
import urllib.request
from typing import Any

from mcp.server.mcpserver import MCPServer
from mcp.server.mcpserver.exceptions import ToolError
from mcp.types import ToolAnnotations

READ_ONLY = ToolAnnotations(readOnlyHint=True, destructiveHint=False, idempotentHint=True, openWorldHint=False)
ACTION = ToolAnnotations(readOnlyHint=False, destructiveHint=False, idempotentHint=False, openWorldHint=False)
WAIT = 15 * 60  # how long an approval card waits for the person

server = MCPServer(
    "bim-app",
    instructions=(
        "BI Migrator's own actions. Reads (list_migrations, get_migration, get_questions, list_connections) are free. "
        "Actions (start_migration, stop_migration, rerun_from, restart_migration, answer_question, "
        "answer_recommended, approve_stage, read_source_again, test_connection) each show the person an approval "
        "card first; if they say no, don't try again: ask what they want instead."
    ),
)


def _api(method: str, path: str, body: dict[str, Any] | None = None, timeout: float = 60) -> Any:
    base = os.environ.get("BIM_API_URL", "http://127.0.0.1:8765").rstrip("/")
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(f"{base}/api{path}", data=data, method=method,
                                 headers={"X-BIM-Client": "assistant", "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:  # noqa: S310 — our own backend on localhost
            raw = r.read()
            return json.loads(raw) if raw else None
    except urllib.error.HTTPError as e:
        try:
            detail = json.loads(e.read()).get("detail")
        except Exception:  # noqa: BLE001
            detail = None
        raise ToolError(f"BI Migrator said no ({e.code}): {detail or e.reason}") from None
    except OSError as e:
        raise ToolError(f"BI Migrator's backend didn't answer: {e}") from None


def _job_brief(j: dict[str, Any]) -> dict[str, Any]:
    keep = ("id", "name", "from", "to", "status", "state", "stage", "currentStage", "error", "runMode", "updatedAt", "projectId")
    return {k: j.get(k) for k in keep if k in j}


# ---------------------------------------------------------------- reads


@server.tool(annotations=READ_ONLY)
def list_migrations() -> list[dict[str, Any]]:
    """Every migration: id, name, source → target, status, current stage, error."""
    return [_job_brief(j) for j in _api("GET", "/jobs")]


@server.tool(annotations=READ_ONLY)
def get_migration(job_id: str) -> dict[str, Any]:
    """One migration in detail: its state and every stage run (status, summary, cost)."""
    j = _api("GET", f"/jobs/{job_id}")
    stages = [{k: s.get(k) for k in ("stage", "attempt", "status", "summary", "costUsd", "startedAt", "finishedAt") if k in s}
              for s in j.get("stages") or []]
    return {**_job_brief(j), "stages": stages}


@server.tool(annotations=READ_ONLY)
def get_questions(job_id: str) -> dict[str, Any]:
    """The BI summary's questions for a migration, with their answer options (ids, labels, which is recommended)."""
    v = _api("GET", f"/jobs/{job_id}/questions")
    return {"open": v.get("open"), "blockingOpen": v.get("blockingOpen"), "questions": [
        {"id": q["id"], "question": q["question"], "blocking": q["blocking"], "answer": q.get("answer"),
         "options": [{"id": o["id"], "label": o["label"], "recommended": bool(o.get("recommended")), "needsText": o.get("needsText")}
                     for o in q.get("options") or []]}
        for q in v.get("questions") or []]}


@server.tool(annotations=READ_ONLY)
def list_connections() -> list[dict[str, Any]]:
    """The connections (BI tools and databases): id, name, tool, host, last check. Never secrets."""
    return [{k: c.get(k) for k in ("id", "name", "tool", "kind", "host", "auth", "state", "stateText", "checkedAt")}
            for c in _api("GET", "/data-sources")]


# ---------------------------------------------------------------- actions (each needs the person's yes)


@server.tool(annotations=ACTION)
def start_migration(job_id: str) -> dict[str, Any]:
    """Start a migration that hasn't started (it runs every stage by itself in Automatic mode)."""
    return _job_brief(_api("POST", f"/jobs/{job_id}/start", {}))


@server.tool(annotations=ACTION)
def stop_migration(job_id: str) -> dict[str, Any]:
    """Stop the stage that is running or queued."""
    return _job_brief(_api("POST", f"/jobs/{job_id}/cancel", {}))


@server.tool(annotations=ACTION)
def rerun_from(job_id: str, stage: str, note: str | None = None) -> dict[str, Any]:
    """Re-run a migration from a stage (BI summary, Pre-check, Semantic model, Visuals and pages, Validation); the
    stages after it follow. The note goes to the stage's agent as what to change."""
    return _job_brief(_api("POST", f"/jobs/{job_id}/rerun-from", {"stage": stage, "reason": note}))


@server.tool(annotations=ACTION)
def restart_migration(job_id: str) -> dict[str, Any]:
    """Start a migration over: clears what the stages wrote, reads the report again, runs every stage. Answers kept."""
    return _job_brief(_api("POST", f"/jobs/{job_id}/restart", {}))


@server.tool(annotations=ACTION)
def answer_question(job_id: str, question_id: str, option_id: str | None = None, answer: str | None = None) -> dict[str, Any]:
    """Answer one of the BI summary's questions with one of its options (option_id) or in words (answer). Options
    that need text (needsText) take both. Once every blocking question is answered, a stopped Pre-check carries on."""
    if not option_id and not (answer or "").strip():
        raise ToolError("pass option_id, answer, or both")
    return _api("PUT", f"/jobs/{job_id}/questions/{question_id}", {"answer": answer or "", "optionId": option_id}, timeout=600)


@server.tool(annotations=ACTION)
def answer_recommended(job_id: str) -> dict[str, Any]:
    """Answer every open question that has a recommended option with that option."""
    v = _api("POST", f"/jobs/{job_id}/questions/recommended", {}, timeout=600)
    return {"answered": v.get("answered"), "open": v.get("open"), "blockingOpen": v.get("blockingOpen")}


@server.tool(annotations=ACTION)
def approve_stage(job_id: str) -> dict[str, Any]:
    """Approve the stage that is waiting for review, so the next stage starts."""
    return _job_brief(_api("POST", f"/jobs/{job_id}/approve", {}))


@server.tool(annotations=ACTION)
def read_source_again(job_id: str) -> dict[str, Any]:
    """Read a migration's picked report from its source connection again (fills Analysis and Scope)."""
    return _api("POST", f"/jobs/{job_id}/source/fetch", {})


@server.tool(annotations=ACTION)
def test_connection(connection_id: str) -> dict[str, Any]:
    """Run a connection's sign-in check now."""
    c = _api("POST", f"/data-sources/{connection_id}/check", {}, timeout=120)
    return {k: c.get(k) for k in ("id", "name", "state", "stateText", "checks")}


# ---------------------------------------------------------------- the approval gate

# Tool names that only read. Anything else needs the person's yes.
_READ_NAME = re.compile(r"^(get|list|search|read|fetch|lookup|find|query|describe|show|view|check|count|explain|atlassianUserInfo|"
                        r"git_(status|diff|log|show|blame|reflog|changelog_analyze|wrapup_instructions|set_working_dir|clear_working_dir|fetch))",
                        re.IGNORECASE)
_LIST_MODES = {"list", "show", "get", "status"}


def is_read(tool_name: str, tool_input: dict[str, Any]) -> bool:
    if not tool_name.startswith("mcp__"):
        return False  # a built-in tool reaching the gate is outside what it may do on its own (e.g. a file elsewhere)
    tool = tool_name.split("__", 2)[-1]
    if _READ_NAME.match(tool):
        return True
    # git_branch / git_tag / git_stash / git_remote / git_worktree in list mode only read.
    return tool.startswith("git_") and any(str(tool_input.get(k, "")).lower() in _LIST_MODES for k in ("mode", "operation", "action", "command"))


def _allow(tool_input: dict[str, Any]) -> str:
    return json.dumps({"behavior": "allow", "updatedInput": tool_input})


def _deny(message: str) -> str:
    return json.dumps({"behavior": "deny", "message": message})


@server.tool()
def approve(tool_name: str, input: dict[str, Any], tool_use_id: str | None = None) -> str:  # noqa: A002 — Claude Code's field name
    """Claude Code's permission gate (--permission-prompt-tool). Not for you to call: Claude Code calls it before any
    tool that isn't read-only. Reads pass; anything else waits for the person's yes in the chat."""
    if tool_name.startswith("mcp__bim-app__") and tool_name.endswith("__approve"):
        return _deny("approve is BI Migrator's gate, not a tool to call.")
    if is_read(tool_name, input):
        return _allow(input)
    chat = os.environ.get("BIM_CHAT_ID")
    if not chat:
        return _deny("Changes need a person's approval, and this run has no chat to ask in.")
    try:
        a = _api("POST", f"/assistant/chats/{chat}/approvals", {"tool": tool_name, "input": input, "toolUseId": tool_use_id})
    except ToolError as e:
        return _deny(f"Couldn't ask for approval: {e}")
    end = time.monotonic() + WAIT
    while time.monotonic() < end:
        if a.get("state") == "approved":
            return _allow(input)
        if a.get("state") == "rejected":
            note = (a.get("note") or "").strip()
            return _deny("The person said no" + (f": {note}" if note else ".") + " Don't try this again; ask what they want instead.")
        time.sleep(1)
        try:
            a = _api("GET", f"/assistant/chats/{chat}/approvals/{a['id']}")
        except ToolError:
            time.sleep(2)
    return _deny("The person didn't answer the approval in time, so nothing was changed.")


def main() -> None:
    server.run("stdio")
