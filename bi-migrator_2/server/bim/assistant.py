"""The Assistant: the chat in the menu.

Ask it anything: how BI Migrator works, where a migration stands and why, what a report contains; plan a migration
or a BI project and turn the plan into Jira issues; read and write Confluence pages; work in git repositories. It is
Claude Code with:

- a live snapshot of the app (migrations, stages, questions, connections, MCP servers, recent activity) in every
  message, so it answers about now and not about stale files;
- read-only access to the migrations' run folders, the skills (skills/) and the app's own docs;
- the MCP servers in Customize that are given to the "Assistant" (built in: Atlassian Rovo MCP for Jira and
  Confluence, Git MCP; add any other);
- web search, for general BI questions.

It asks in the chat before it changes anything outside the chat (a Jira issue, a Confluence page, a commit, a push).
Claude Code keeps each conversation's memory in its own session (`--resume`), so follow-ups work naturally.
"""

from __future__ import annotations

import json
import logging
import os
import shutil
import subprocess
import sys
import threading
import uuid
import time
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session

from .integrations import eula
from .core import settings as settings_mod
from .core.crypto import parse_env_lines
from .core.db import session_scope
from .core.models import ActivityEvent, AssistantChat, AssistantMessage, DataSource, Extension, Job, Project, now
from .pipeline.agent import McpServer, build_mcp_config
from .catalog.platforms import TOOL_IDS
from .core.settings import MODELS
from .core.common import iso

log_ = logging.getLogger("bim.assistant")
TIMEOUT = 2700  # a long Jira/Confluence/git task, with approvals waiting on the person, can take a while
APP_SERVER = "bim-app"  # BI Migrator's own actions and the approval gate (bim_mcp/app)
APP_READS = ("list_migrations", "get_migration", "get_questions", "list_connections")
MAX_TURNS = "60"
READ_TOOLS = ("Read", "Glob", "Grep", "WebSearch", "WebFetch", "TodoWrite")
DENIED = ("Bash", "PowerShell", "Write", "Edit", "NotebookEdit", "Task")

# chat id → what the reply in progress is doing (kept in memory; a restart ends any reply in progress).
_live: dict[str, dict[str, Any]] = {}
_lock = threading.Lock()


def server_key(name: str) -> str:
    """The name Claude Code knows a server by (mcp__<key>__tool), same rule as the stages use."""
    return "".join(c if c.isalnum() or c in "-_" else "-" for c in name.lower()).strip("-")


def _usable(x: Extension) -> bool:
    cfg = x.config or {}
    ep = (cfg.get("endpoint") or "").strip()
    if x.kind != "mcp" or not x.enabled or "Assistant" not in (x.used_by or []) or cfg.get("status") == "Planned":
        return False
    if not ep or "<" in ep:
        return False
    if cfg.get("signin") == "browser" and cfg.get("status") != "Ready":
        return False  # signs in through the browser: only once its Test (where the person signs in) has passed
    return not (cfg.get("transport") == "Remote URL" and not ep.startswith(("https://", "http://localhost", "http://127.0.0.1")))


def tools(db: Session) -> list[dict[str, Any]]:
    """The MCP servers the Assistant can use, for the chat's header (no secrets)."""
    out = []
    for x in db.scalars(select(Extension).where(Extension.kind == "mcp").order_by(Extension.position)):
        if "Assistant" not in (x.used_by or []):
            continue
        cfg = x.config or {}
        out.append({"id": x.id, "name": x.name, "vendor": cfg.get("vendor") or "", "enabled": x.enabled, "usable": _usable(x),
                    "status": cfg.get("status") or "Not checked yet", "detail": cfg.get("checkDetail") or "", "builtIn": x.built_in})
    return out


def _servers(db: Session, secrets: Any, chat_id: str = "", api_url: str = "") -> list[McpServer]:
    out = []
    for x in db.scalars(select(Extension).where(Extension.kind == "mcp", Extension.enabled.is_(True)).order_by(Extension.position)):
        if not _usable(x):
            continue
        extra = eula.server_env(db, x.id)
        if extra is None:
            continue
        cfg = x.config or {}
        srv = McpServer(x.name, cfg.get("transport", "Local command"), cfg["endpoint"].strip(), parse_env_lines(secrets.open(x.secrets_enc) or ""))
        srv.plain_env.update(cfg.get("env") or {})
        srv.plain_env.update(extra)
        if x.built_in and srv.endpoint.startswith("bim-mcp "):
            srv.argv = [sys.executable, "-m", "bim_mcp", *srv.endpoint.split()[1:]]
            srv.plain_env = {"BIM_API_URL": api_url or "http://127.0.0.1:8765", "BIM_CHAT_ID": chat_id}
        out.append(srv)
    return out


def snapshot(db: Session, runs_dir: Path) -> str:
    """The app as it is right now, in plain lines. Never secrets."""
    from .pipeline.questions import list_questions  # noqa: PLC0415

    lines = [f"BI Migrator, {datetime.now(UTC):%Y-%m-%d %H:%M} UTC."]
    projects = {p.id: p.name for p in db.scalars(select(Project))}
    jobs = list(db.scalars(select(Job).order_by(Job.updated_at.desc())))
    lines.append(f"Migrations ({len(jobs)}):" if jobs else "Migrations: none yet.")
    for j in jobs:
        src, tgt = TOOL_IDS.get(j.source_tool, ("", j.source_tool))[1], TOOL_IDS.get(j.target_tool, ("", j.target_tool))[1]
        work = runs_dir / j.id / "work"
        try:
            qs = list_questions(work)
        except Exception:  # noqa: BLE001
            qs = []
        open_q = sum(1 for q in qs if not q.get("answer"))
        block = sum(1 for q in qs if q.get("blocking") and not q.get("answer"))
        lines.append(f"- {j.id} “{j.name}”: {src} → {tgt}; project {projects.get(j.project_id or '', 'none')}; status {j.status}"
                     + (f" at “{j.stage}”" if j.stage else "") + (f"; error: {j.error[:240]}" if j.error else "")
                     + (f"; questions: {len(qs)}, {open_q} open ({block} blocking)" if qs else "")
                     + f"; updated {j.updated_at:%Y-%m-%d %H:%M}; files in {work}")
        for r in j.stage_runs[-4:]:
            cost = (r.stats or {}).get("costUsd") if isinstance(r.stats, dict) else None
            lines.append(f"    · {r.stage} attempt {r.attempt}: {r.status}" + (f" (${cost:.2f})" if cost else "")
                         + (f": {(r.summary or '')[:180]}" if r.summary else ""))
    conns = list(db.scalars(select(DataSource)))
    if conns:
        lines.append("Connections: " + "; ".join(
            f"{c.name} ({TOOL_IDS.get(c.tool or '', ('', c.db_type or c.kind))[1]}, {c.host or 'no host'}, {c.state_text})" for c in conns))
    t = tools(db)
    lines.append("MCP servers for you: " + ("; ".join(
        f"{x['name']} ({'on' if x['enabled'] else 'switched off'}, {x['status']})" for x in t) if t else "none"))
    acts = list(db.scalars(select(ActivityEvent).order_by(ActivityEvent.id.desc()).limit(8)))
    if acts:
        lines.append("Recent activity: " + " | ".join(f"{a.at:%m-%d %H:%M} {a.text}" + (f" ({a.job_id})" if a.job_id else "") for a in acts))
    return "\n".join(lines)


def _system(runs_dir: Path, agents: Path | None, docs: Path | None, servers: list[McpServer], gated: bool) -> str:
    names = ", ".join(f"{s.name} (tools mcp__{server_key(s.name)}__*)" for s in servers) or "none connected"
    return "\n".join([
        "You are the BI Migrator Assistant, the chat in BI Migrator's menu. BI Migrator (by PalTech) runs on this computer: it "
        "migrates BI reports between 17 source and 6 target tools (read the source → a plain-English BI summary a person "
        "approves → build the target: semantic model, visuals and pages, validation, publish) and helps teams with any BI "
        "development work. You help with anything in that space: how the app works, where each migration stands and why, "
        "what a report contains, planning migrations and BI projects, Jira and Confluence, git, and general BI questions "
        "(Power BI, Tableau, Qlik, Looker, DAX, SQL, modeling).",
        "",
        "What you can use:",
        "- The live state of the app, at the top of each message, inside <app_state>. It's the truth for what is running, "
        "waiting or failed; files can lag behind it.",
        f"- Migration files, read-only: {runs_dir}/<migration id>/work/ (01-read/source-extract.json and read-notes.md; "
        "02-summary/bi-summary.json, bi-summary.md, review.md; 03-write-<target>/build-plan.md, write-report.json, build/) and "
        f"each stage's run folder {runs_dir}/<id>/<n>-<stage>-<attempt>/ (stage-result.json, transcript.jsonl).",
        *([f"- The skills BI Migrator's agents follow: {agents} (skills/README.md says how the app uses them)."] if agents else []),
        *([f"- The app's own docs: {docs / 'HANDOVER.md'} (what works, how a migration runs) and {docs / 'server' / 'README.md'} "
           "(every part in detail). Read them for “how do I…” questions."] if docs else []),
        f"- MCP servers: {names}.",
        "- Web search and fetch, for public documentation.",
        "",
        "Rules:",
        *(["- Changes are approved in the app. Every tool that changes something (a BI Migrator action, a Jira issue, a "
            "Confluence page, a git commit or push …) shows the person an approval card and runs only when they press Approve; "
            "reads run straight away. So just call the tool when the person asked for that change; don't ask in text first. "
            "For a batch (more than three changes, e.g. creating a plan's issues), show the list first and ask whether to go "
            "ahead, then make the calls (the card has “Approve all like this”). If a change is declined, don't retry it; "
            "ask what they want instead. Never force-push, reset --hard, clean, or delete a branch, issue or page unless "
            "they asked for exactly that.",
            f"- BI Migrator actions ({APP_SERVER}): start_migration, stop_migration, rerun_from (with a note for the "
            "stage's agent), restart_migration, answer_question / answer_recommended (get_questions first for the option "
            "ids), approve_stage, read_source_again, test_connection; reads: list_migrations, get_migration, get_questions, "
            "list_connections. Deleting or creating migrations and changing settings stay in the app: say where to click."]
          if gated else
          ["- You can only read: tools that change something are switched off (BI Migrator's bim-app server is off in "
           "Customize). Say what you would do and where to click in the app instead."]),
        "- Don't open source data (CSV, QVD, Excel or parquet files, data extracts, the 'BI Migrator data' folder) unless the "
        "person asks you to: BI Migrator works from structure, not data.",
        "- Planning a migration: base it on that migration's BI summary and stage results. Give epics (model, calculations, "
        "pages and visuals, validation, publish and rollout), stories with acceptance criteria and a rough size, the open "
        "questions as tasks with who should answer, and the risks. Show the plan first; then offer to create it in Jira (ask "
        "for the project key, issue types and any labels if you don't know them, and look up the project's issue types first).",
        "- If something needs an MCP server that isn't connected or isn't Ready, say so plainly and how to fix it: Customize → "
        "MCP servers → Test (Atlassian opens your browser to sign in the first time), or Add MCP server for anything else, with "
        "“Assistant” ticked.",
        "- Never show passwords, keys or tokens, even if a file or tool returns one.",
        "- Write in Markdown: short, plain sentences; bullet lists; a table when comparing. Link every Jira issue, Confluence "
        "page or commit you mention. Don't narrate your tool calls; the app shows them.",
    ])


def _job_hint(db: Session, job_id: str | None) -> str:
    if not job_id:
        return ""
    j = db.get(Job, job_id)
    return f"\n(The person opened this chat from migration {j.id} “{j.name}”.)" if j else ""


def chat_dict(c: AssistantChat, *, detail: bool = False) -> dict[str, Any]:
    live = _live.get(c.id)
    d: dict[str, Any] = {"id": c.id, "title": c.title, "jobId": c.job_id, "costUsd": round(c.cost_usd or 0, 4),
                         "createdAt": iso(c.created_at), "updatedAt": iso(c.updated_at), "busy": bool(live),
                         "waiting": bool(live and any(x["state"] == "pending" for x in live.get("approvals", [])))}
    if detail:
        d["messages"] = [{"id": m.id, "role": m.role, "text": m.text, "data": m.data or {}, "at": iso(m.at)} for m in c.messages]
        d["live"] = {"steps": live["steps"][-40:], "text": live.get("text", ""), "seconds": round(time.monotonic() - live["started"]),
                     "approvals": [a for a in live.get("approvals", []) if a["state"] == "pending"]} if live else None
    return d


def _brief(v: Any, n: int = 400) -> str:
    t = v if isinstance(v, str) else json.dumps(v, ensure_ascii=False)
    return t if len(t) <= n else t[: n - 1] + "…"


APP_TITLES = {
    "start_migration": "Start migration {job}", "stop_migration": "Stop migration {job}",
    "rerun_from": "Re-run {job} from “{stage}”", "restart_migration": "Restart migration {job} from the beginning",
    "answer_question": "Answer a question in {job}", "answer_recommended": "Answer the open questions of {job} with the recommended options",
    "approve_stage": "Approve the waiting stage of {job}", "read_source_again": "Read the report of {job} from its source again",
    "test_connection": "Test the connection {connection_id}",
}


def describe(db: Session, tool_name: str, tool_input: dict[str, Any], keys: dict[str, str]) -> dict[str, Any]:
    """What the approval card says: a title, the server, and the inputs as short fields."""
    server, tool = _label(tool_name, keys)
    fields = [{"name": k, "value": _brief(v)} for k, v in tool_input.items() if v not in (None, "", [], {})]
    title = tool if not server else f"{server}: {tool}"
    if tool_name.startswith(f"mcp__{APP_SERVER}__") and tool in APP_TITLES:
        j = db.get(Job, str(tool_input.get("job_id") or ""))
        job = f"{j.name} ({j.id})" if j else str(tool_input.get("job_id") or "")
        title = APP_TITLES[tool].format(job=job, stage=tool_input.get("stage") or "", connection_id=tool_input.get("connection_id") or "")
        server = "BI Migrator"
    elif not server:
        title = {"Read": "Read a file outside BI Migrator's folders", "Glob": "List files outside BI Migrator's folders",
                 "Grep": "Search files outside BI Migrator's folders"}.get(tool, f"Use {tool}")
    return {"title": title, "server": server or "Claude Code", "tool": tool, "fields": fields[:12]}


def add_approval(db: Session, chat_id: str, tool_name: str, tool_input: dict[str, Any]) -> dict[str, Any] | None:
    """The gate asks: an approval card in the chat (or an automatic yes when the person chose "Approve all like this")."""
    live = _live.get(chat_id)
    if not live:
        return None
    card = describe(db, tool_name, tool_input, live.get("keys") or {})
    a = {"id": uuid.uuid4().hex[:12], "toolName": tool_name, **card, "state": "pending", "note": "", "auto": False}
    if tool_name in live["auto"]:
        a.update(state="approved", auto=True)
    with _lock:
        live["approvals"].append(a)
    _step_for(live, a)
    return a


def _step_for(live: dict[str, Any], a: dict[str, Any]) -> None:
    if a["state"] == "pending":
        return
    word = {"approved": "approved by you" + (" (all like this)" if a.get("auto") else ""), "rejected": "declined"}[a["state"]]
    live["steps"].append({"server": a["server"], "tool": a["tool"], "detail": f"{a['title']}: {word}", "approval": a["state"]})


def get_approval(chat_id: str, aid: str) -> dict[str, Any] | None:
    live = _live.get(chat_id)
    if live is None:
        return {"id": aid, "state": "rejected", "note": "The reply was stopped."}
    return next((x for x in live.get("approvals", []) if x["id"] == aid), None)


def decide(chat_id: str, aid: str, decision: str, note: str = "") -> dict[str, Any] | None:
    live = _live.get(chat_id)
    a = next((x for x in (live or {}).get("approvals", []) if x["id"] == aid), None)
    if not live or not a or a["state"] != "pending":
        return a
    with _lock:
        a["state"], a["note"] = ("rejected" if decision == "reject" else "approved"), note.strip()[:1000]
        if decision == "approve_all":
            live["auto"].add(a["toolName"])
            for other in live["approvals"]:  # cards of the same tool already waiting
                if other is not a and other["state"] == "pending" and other["toolName"] == a["toolName"]:
                    other["state"], other["auto"] = "approved", True
                    _step_for(live, other)
    _step_for(live, a)
    return a


def busy(chat_id: str) -> bool:
    return chat_id in _live


def stop(chat_id: str) -> bool:
    live = _live.get(chat_id)
    if not live:
        return False
    live["cancel"].set()
    for a in live.get("approvals", []):
        if a["state"] == "pending":
            a["state"], a["note"] = "rejected", "The reply was stopped."
    p = live.get("proc")
    if p and p.poll() is None:
        p.terminate()
    return True


def _label(name: str, keys: dict[str, str]) -> tuple[str, str]:
    """('Atlassian Rovo MCP', 'searchJiraIssuesUsingJql') from mcp__<key>__<tool>; ('', 'Read') for built-in tools."""
    if name.startswith("mcp__"):
        _, key, tool = (name.split("__", 2) + ["", ""])[:3]
        return keys.get(key, key), tool
    return "", name


def _detail(inp: dict[str, Any]) -> str:
    for k in ("jql", "cql", "query", "file_path", "pattern", "path", "url", "issueIdOrKey", "pageId", "title", "summary", "message",
              "branch", "repoPath", "description"):
        v = inp.get(k)
        if isinstance(v, str) and v.strip():
            return v.replace("\n", " ")[:160]
    return ""


def reply_async(app: Any, chat_id: str, text: str, api_url: str = "") -> None:
    """Starts the Assistant's reply to the latest message in the background."""
    with _lock:
        if chat_id in _live:
            raise RuntimeError("busy")
        _live[chat_id] = {"steps": [], "text": "", "started": time.monotonic(), "cancel": threading.Event(), "proc": None,
                          "approvals": [], "auto": set(), "keys": {}}

    def work() -> None:
        try:
            answer, data, session_id, cost = _run(app, chat_id, text, api_url)
            role = "assistant"
        except Exception as e:  # noqa: BLE001
            log_.exception("assistant reply failed")
            answer, data, session_id, cost, role = f"Something went wrong: {e}", {}, None, 0.0, "error"
        live = _live.get(chat_id) or {}
        data = {**data, "steps": live.get("steps", [])}
        with session_scope(app.state.sessions) as db:
            c = db.get(AssistantChat, chat_id)
            if c:
                if role == "assistant" and data.get("failed"):
                    role = "error"
                db.add(AssistantMessage(chat_id=chat_id, role=role, text=answer[:60_000], data=data))
                if session_id:
                    c.session_id = session_id
                c.cost_usd = (c.cost_usd or 0) + (cost or 0)
                c.updated_at = now()
        with _lock:
            _live.pop(chat_id, None)

    threading.Thread(target=work, name=f"bim-assistant-{chat_id}", daemon=True).start()


def _run(app: Any, chat_id: str, text: str, api_url: str = "") -> tuple[str, dict[str, Any], str | None, float]:
    cfg = app.state.config
    if app.state.orchestrator.agent.name != "claude":
        return ("The Assistant needs Claude Code; the backend is running with the dry-run stand-in (BIM_AGENT=dry-run).", {"failed": True}, None, 0.0)
    exe = shutil.which(cfg.claude_bin)
    if not exe:
        return ("Claude Code isn't installed on this computer, so I can't answer.", {"failed": True}, None, 0.0)
    with session_scope(app.state.sessions) as db:
        c = db.get(AssistantChat, chat_id)
        if not c:
            return ("This chat was deleted.", {"failed": True}, None, 0.0)
        s = settings_mod.load(db)
        model = MODELS[s.test_model]  # the chat model in Settings (Sonnet by default): quick and a fifth of Opus per message
        servers = _servers(db, app.state.secrets, chat_id, api_url)
        state = snapshot(db, cfg.runs_dir) + _job_hint(db, c.job_id)
        session_id = c.session_id
        history = [(m.role, m.text) for m in c.messages if m.role in ("user", "assistant")][:-1][-12:]
    docs = cfg.skills_dir.parent if cfg.skills_dir and (cfg.skills_dir.parent / "HANDOVER.md").is_file() else None
    home = cfg.data_dir / "assistant" / chat_id
    home.mkdir(parents=True, exist_ok=True)
    config, secret_env = build_mcp_config(servers)
    (home / "mcp.json").write_text(json.dumps(config, indent=2), encoding="utf-8")
    keys = {server_key(s.name): s.name for s in servers}
    _live[chat_id]["keys"] = keys
    gated = APP_SERVER in config["mcpServers"]
    system = _system(cfg.runs_dir, cfg.skills_dir, docs, servers, gated)
    dirs = [cfg.runs_dir, *([cfg.skills_dir] if cfg.skills_dir else []), *([docs] if docs else [])]

    def command(resume: str | None) -> list[str]:
        cmd = [exe, "-p", "--output-format", "stream-json", "--verbose", "--model", model, "--max-turns", MAX_TURNS,
               "--permission-mode", "default", "--mcp-config", str(home / "mcp.json"), "--strict-mcp-config",
               "--append-system-prompt", system]
        for d in dirs:
            cmd += ["--add-dir", str(d)]
        # Only reads are allowed outright. Everything else goes through bim-app's approve tool: it lets reads through
        # and shows the person an approval card for anything that changes something. Without bim-app, nothing that
        # isn't allowed here can run at all.
        allowed = [*READ_TOOLS, *([f"mcp__{APP_SERVER}__{t}" for t in APP_READS] if gated else [])]
        cmd += ["--allowedTools", *allowed, "--disallowedTools", *DENIED]
        if gated:
            cmd += ["--permission-prompt-tool", f"mcp__{APP_SERVER}__approve"]
        return [*cmd, "--resume", resume] if resume else cmd

    prompt = f"<app_state>\n{state}\n</app_state>\n\n{text}"
    out = _call(command(session_id), prompt, home, secret_env, chat_id, keys)
    if session_id and not out["ok"] and not out["cancelled"] and "conversation" in (out["error"] or "").lower():
        # Claude Code lost the session (cleaned up): start a new one with the recent conversation instead.
        past = "\n".join(f"{'Person' if r == 'user' else 'You'}: {t[:1500]}" for r, t in history)
        out = _call(command(None), f"<app_state>\n{state}\n</app_state>\n\nThe conversation so far:\n{past}\n\nPerson: {text}",
                    home, secret_env, chat_id, keys)
    data = {"seconds": out["seconds"], "costUsd": out["cost"], "turns": out["turns"], "servers": out["servers"]}
    if out["cancelled"]:
        return ((out["text"] + "\n\n" if out["text"] else "") + "*Stopped.*", data, out["session"], out["cost"])
    if not out["ok"]:
        return (out["error"] or "I couldn't finish that.", {**data, "failed": True}, out["session"], out["cost"])
    return (out["text"] or "Done.", data, out["session"], out["cost"])


def _call(cmd: list[str], prompt: str, home: Path, secret_env: dict[str, str], chat_id: str, keys: dict[str, str]) -> dict[str, Any]:
    live = _live[chat_id]
    started = time.monotonic()
    hidden = sorted({v for v in secret_env.values() if len(v) >= 6}, key=len, reverse=True)
    # An approval card waits up to 15 minutes for the person; the gate's tool call must outlive that.
    env = {**os.environ, **secret_env, "MCP_TOOL_TIMEOUT": str(16 * 60 * 1000)}
    try:
        proc = subprocess.Popen(cmd, cwd=home, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                text=True, encoding="utf-8", errors="replace")
    except OSError as e:
        return {"ok": False, "cancelled": False, "error": f"Couldn't start Claude Code: {e}", "text": "", "session": None, "cost": 0.0,
                "turns": 0, "seconds": 0, "servers": []}
    live["proc"] = proc

    def watch() -> None:
        while proc.poll() is None:
            if live["cancel"].wait(0.5) or time.monotonic() - started > TIMEOUT:
                proc.terminate()
                return

    threading.Thread(target=watch, daemon=True).start()
    assert proc.stdin and proc.stdout and proc.stderr
    proc.stdin.write(prompt)
    proc.stdin.close()
    err_tail: list[str] = []
    threading.Thread(target=lambda: err_tail.extend(proc.stderr.readlines()[-20:]), daemon=True).start()
    result: dict[str, Any] = {}
    session, servers, last_text = None, [], ""
    with (home / "transcript.jsonl").open("a", encoding="utf-8") as tlog:
        for line in proc.stdout:
            for v in hidden:
                line = line.replace(v, "***")
            tlog.write(line)
            try:
                ev = json.loads(line)
            except json.JSONDecodeError:
                continue
            t = ev.get("type")
            if t == "system" and ev.get("subtype") == "init":
                session = ev.get("session_id") or session
                servers = [{"name": keys.get(s.get("name"), s.get("name")), "status": s.get("status")} for s in ev.get("mcp_servers") or []]
                for s in servers:
                    if s["status"] not in ("connected",):
                        live["steps"].append({"server": s["name"], "tool": "", "detail": f"didn't connect ({s['status']})", "warn": True})
            elif t == "assistant":
                for b in ev.get("message", {}).get("content", []):
                    if b.get("type") == "tool_use":
                        server, tool = _label(b.get("name") or "", keys)
                        if tool != "TodoWrite":
                            live["steps"].append({"server": server, "tool": tool, "detail": _detail(b.get("input") or {})})
                    elif b.get("type") == "text" and b.get("text", "").strip():
                        last_text = b["text"].strip()
                        live["text"] = last_text
            elif t == "result":
                result = ev
                session = ev.get("session_id") or session
    code = proc.wait()
    seconds = round(time.monotonic() - started, 1)
    cancelled = live["cancel"].is_set()
    text = (result.get("result") or "").strip() or last_text
    ok = code == 0 and result.get("subtype") == "success" and not result.get("is_error")
    error = None
    if not ok and not cancelled:
        tail = "".join(err_tail).strip()[-600:]
        if seconds >= TIMEOUT:
            error = f"That took longer than {TIMEOUT // 60} minutes, so I stopped. Try a narrower request."
        elif result.get("subtype") == "error_max_turns":
            error = (text + "\n\n" if text else "") + "*I ran out of steps before finishing. Ask me to carry on.*"
        else:
            error = text or (f"Claude Code stopped without an answer (exit code {code}). {tail}".strip())
    return {"ok": ok, "cancelled": cancelled, "error": error, "text": text, "session": session, "cost": float(result.get("total_cost_usd") or 0),
            "turns": result.get("num_turns") or 0, "seconds": seconds, "servers": servers}
