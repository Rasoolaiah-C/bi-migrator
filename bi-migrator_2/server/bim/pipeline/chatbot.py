"""Ask for changes: a chatbot about one migration.

The person types a question or a change request about a stage. Claude Code (the Test model in
Settings, read-only tools, the migration's run folder only) answers from what the stages wrote:
the source extract, the BI summary, the build plan, the write report and this stage's result.
A change request isn't applied by the chatbot: it says what would change, and the request goes to
the stage's agent as feedback on the next re-run (Re-run stage / Re-run from here).

The answer is stored as a stage message with role "assistant", so the web app's chat shows it.
"""

from __future__ import annotations

import json
import logging
import os
import shutil
import subprocess
import threading
from typing import Any

from sqlalchemy import select

from ..core import settings as settings_mod
from ..core.db import session_scope
from ..core.models import Job, StageMessage, StageRun
from ..catalog.platforms import TOOL_IDS, route
from ..core.settings import MODELS

log_ = logging.getLogger("bim.chatbot")
TIMEOUT = 240


def _live_facts(work: str) -> list[str]:
    from pathlib import Path  # noqa: PLC0415

    from bim_mcp.verify import core as verify  # noqa: PLC0415

    from .questions import list_questions  # noqa: PLC0415
    from .orchestrator import desktop_connected  # noqa: PLC0415

    w = Path(work)
    facts = [f"- The BI summary {'is' if verify.summary_approved(w) else 'is not yet'} approved (recorded in review.md)."]
    qs = list_questions(w)
    if qs:
        open_b = [q for q in qs if q["blocking"] and not q.get("answer")]
        facts.append(f"- Questions: {len(qs)}, {sum(1 for q in qs if q.get('answer'))} answered (answers given in the app count, even if the "
                     f"summary file doesn't show them), {len(open_b)} blocking still open.")
    d = desktop_connected(w)
    if d:
        facts.append(f"- Power BI Desktop: the reviewer confirmed the project is open, signed in and refreshed ({d.get('at', '')[:16]}).")
    return facts


def _prompt(job: Job, run: StageRun, history: list[tuple[str, str]], question: str, work: str) -> str:
    live_facts = _live_facts(work)
    p = route(job.source_tool, job.target_tool)
    tgt = p["writeKey"] if p else "target"
    lines = [
        f"You are the chat assistant for BI Migrator migration {job.id} (“{job.name}”), "
        f"{TOOL_IDS[job.source_tool][1]} → {TOOL_IDS[job.target_tool][1]}, through {p['skill'] if p else 'the skills hub'}.",
        f"The person is looking at the “{run.stage}” stage (attempt {run.attempt}, {run.status}).",
        f"Stage result: {run.summary or 'none yet'}",
        "",
        "Live state from BI Migrator (this is the truth; the files can lag behind it):",
        f"- The migration is now at “{job.stage or 'not started'}”, status {job.status}" + (f" ({job.error[:300]})" if job.error else "") + ".",
        *[f"- {r.stage} attempt {r.attempt}: {r.status}" + (f", {r.finished_at:%H:%M} UTC" if r.finished_at else "") + f": {(r.summary or '')[:160]}"
          for r in job.stage_runs[-8:]],
        *live_facts,
        "Answer questions about what is running, waiting or why from this live state first, and only then from the files.",
        "",
        f"Answer from the migration's files in {work} (read-only): 01-read/source-extract.json and read-notes.md, "
        f"02-summary/bi-summary.json and .md, 02-summary/review.md, 03-write-{tgt}/build-plan.md and write-report.json. "
        "Read only what the question needs.",
        "",
        "Rules:",
        "- Plain, short answers (a few sentences or a short list). Name items as the summary names them.",
        "- You can't change anything. If they ask for a change, say exactly what would change and in which stage, and "
        "that it is applied when they re-run that stage (Re-run stage, or Re-run from here); their message is passed to "
        "the stage's agent then.",
        "- If the files don't say, say so; never guess numbers.",
        "- Never show credentials.",
    ]
    if history:
        lines += ["", "Conversation so far:"] + [f"{'Person' if r == 'user' else 'You'}: {t}" for r, t in history[-10:]]
    lines += ["", f"Person: {question}", "", "Reply with the answer only."]
    return "\n".join(lines)


def _answer(app: Any, job_id: str, run_id: int, question: str) -> str:
    sessions, cfg = app.state.sessions, app.state.config
    with session_scope(sessions) as db:
        job, run = db.get(Job, job_id), db.get(StageRun, run_id)
        s = settings_mod.load(db)
        history = [(m.role, m.text) for m in db.scalars(
            select(StageMessage).join(StageRun).where(StageRun.job_id == job_id, StageMessage.role.in_(("user", "assistant")))
            .order_by(StageMessage.id))][:-1]
        work = str(cfg.runs_dir / job_id / "work")
        prompt = _prompt(job, run, history, question, work)
        model = MODELS[s.test_model]
    if app.state.orchestrator.agent.name != "claude":
        return ("The chat needs the real agent: the backend is running with the dry-run stand-in. "
                "Your message is kept and goes to the agent when the stage is re-run.")
    exe = shutil.which(cfg.claude_bin)
    if not exe:
        return "Claude Code isn’t installed, so I can’t answer. Your message is kept for the next re-run."
    os.makedirs(work, exist_ok=True)
    cmd = [exe, "-p", "--output-format", "json", "--model", model, "--max-turns", "12", "--permission-mode", "default",
           "--add-dir", work, "--allowedTools", "Read", "Glob", "Grep", "--disallowedTools", "Bash", "Write", "Edit",
           "PowerShell", "WebFetch", "WebSearch"]
    try:
        out = subprocess.run(cmd, input=prompt, cwd=work, capture_output=True, text=True, encoding="utf-8",
                             errors="replace", timeout=TIMEOUT)
    except subprocess.TimeoutExpired:
        return "That took too long to answer. Try a narrower question."
    try:
        res = json.loads(out.stdout or "{}")
    except json.JSONDecodeError:
        res = {}
    text = (res.get("result") or "").strip()
    return text or "I couldn’t answer that just now. Your message is kept and goes to the agent on the next re-run."


def answer_async(app: Any, job_id: str, run_id: int, question: str) -> None:
    def work() -> None:
        try:
            text = _answer(app, job_id, run_id, question)
        except Exception as e:  # noqa: BLE001
            log_.exception("chat answer failed")
            text = f"Something went wrong answering ({e}). Your message is kept for the next re-run."
        with session_scope(app.state.sessions) as db:
            db.add(StageMessage(stage_run_id=run_id, role="assistant", text=text[:20_000]))

    threading.Thread(target=work, name=f"bim-chat-{job_id}", daemon=True).start()
