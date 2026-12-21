"""The test agent: runs one test (a library test or a migration's own) against one migration.

A test is a plain-English check ("Clear all filters, then compare total sales for every region")
with a kind (Data, Look, Security, Behaviour) and a tolerance. Claude Code gets:

- the test, the migration's hand-off files (BI summary with its parity checks, the build, the write
  report) read-only, and a folder of its own for evidence: runs/<job>/tests/<run id>/;
- the MCP servers switched on for the Test agent in Customize (Playwright for screenshots, the
  warehouse and vendor servers, bim-verify);
- the source's and target's saved sign-ins as the skills' environment variables (process only);
- read-only rules: never change, publish to or delete anything in either tool.

It writes result.json: {"status": "pass" | "fail" | "error", "summary", "evidence": [...]}.
"error" means it couldn't run the check (nothing published to open, no sign-in…), never a guess.
"""

from __future__ import annotations

import json
import logging
import os
import shutil
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session, sessionmaker

from ..integrations import eula, signin_env
from ..core import settings as settings_mod
from ..core.common import AGENT, log
from ..core.config import Config
from ..core.crypto import SecretBox, parse_env_lines
from ..core.db import session_scope
from ..core.models import DataSource, Extension, Job, TestDefinition, TestRun, now
from ..catalog.platforms import TOOL_IDS, route, writer
from ..core.settings import MODELS
from .agent import DENIED, McpServer, build_mcp_config, shell_tools
from .stages import MCP_PLATFORMS

log_ = logging.getLogger("bim.tests")

KIND_HINT = {
    "Data": "Compare numbers. Query both sides (the source tool or its captured data, and the target or the warehouse "
            "with the target's generated queries) under the same filters, and compare within the tolerance.",
    "Look": "Compare how pages look. Open both reports in a browser (Playwright), screenshot the same page with the "
            "same filters, and judge similarity against the tolerance. Save the screenshots as evidence.",
    "Security": "Check row-level security: as the named test user or role, confirm each visual shows only the rows "
                "the rule allows, on both sides.",
    "Behaviour": "Check an interaction (filter, drill, top-N, navigation) gives the same result on both sides.",
}


def target_jobs(db: Session, t: TestDefinition, only: str | None) -> list[Job]:
    if t.job_id:
        j = db.get(Job, t.job_id)
        return [j] if j else []
    if only:
        j = db.get(Job, only)
        return [j] if j else []
    if isinstance(t.applies_to, list):
        return [j for j in (db.get(Job, i) for i in t.applies_to) if j]
    return list(db.scalars(select(Job).where(Job.status.in_(("published", "waiting", "failed")))))


def _signin(db: Session, secrets: SecretBox, cid: str | None) -> tuple[dict[str, str], str | None]:
    c = db.get(DataSource, cid) if cid else None
    if not c or not c.secret_enc:
        return {}, None
    return signin_env.env_for(c.tool, c.host, c.auth, secrets.open(c.secret_enc)), c.name


def _mcp(db: Session, secrets: SecretBox, job: Job, work: Path) -> list[McpServer]:
    tools = {job.source_tool, writer(job.target_tool)}
    out: list[McpServer] = []
    for x in db.scalars(select(Extension).where(Extension.kind == "mcp", Extension.enabled.is_(True)).order_by(Extension.position)):
        cfg = x.config or {}
        if "Test agent" not in (x.used_by or []) or cfg.get("status") == "Planned":
            continue
        if MCP_PLATFORMS.get(x.id) and not tools & set(MCP_PLATFORMS[x.id]):
            continue
        ep = (cfg.get("endpoint") or "").strip()
        if not ep or "<" in ep or (cfg.get("transport") == "Remote URL" and not ep.startswith(("https://", "http://localhost", "http://127.0.0.1"))):
            continue
        extra = eula.server_env(db, x.id)
        if extra is None:
            continue
        srv = McpServer(x.name, cfg.get("transport", "Local command"), ep, parse_env_lines(secrets.open(x.secrets_enc) or ""))
        srv.plain_env.update(extra)
        if x.built_in and ep.startswith("bim-mcp "):
            p = route(job.source_tool, job.target_tool)
            srv.argv = [sys.executable, "-m", "bim_mcp", *ep.split()[1:]]
            srv.plain_env = {"BIM_WORK_ROOT": str(work), "BIM_TARGET": p["writeKey"] if p else ""}
        out.append(srv)
    return out


def _prompt(t: TestDefinition, job: Job, work: Path, out: Path, signins: dict[str, list[str]], s: settings_mod.Settings) -> str:
    p = route(job.source_tool, job.target_tool)
    tgt = p["writeKey"] if p else ""
    lines = [
        f"You are BI Migrator's test agent. Run one test on migration {job.id} (“{job.name}”), "
        f"{TOOL_IDS[job.source_tool][1]} → {TOOL_IDS[job.target_tool][1]}.",
        "",
        f"Test “{t.name}” ({t.kind}): {t.check}",
        f"Tolerance: {t.tolerance}. Number tolerance in Settings: {s.number_tolerance}; look-alike threshold: {s.look_alike}%.",
        f"How to test a {t.kind} check: {KIND_HINT.get(t.kind, '')}",
        "",
        "What you have (read-only):",
        f"- The migration's run folder: {work} (01-read/ source extract and any captured source data, 02-summary/ the approved "
        f"BI summary with its parity_checks, 03-write-{tgt}/ the build, parity evidence and write-report.json).",
        f"- Your evidence folder (write only here): {out}",
    ]
    for side, (names, conn) in signins.items():
        if names:
            lines.append(f"- {side} sign-in from the saved connection “{conn}”: environment variables {', '.join(sorted(names))}. Never print their values.")
    lines += [
        "- MCP tools switched on for the test agent (Playwright for a browser and screenshots, warehouse and vendor "
        "servers, bim-verify for the hand-off files).",
        "",
        "Rules:",
        "- Read-only on both sides: never change, publish, share or delete anything in either tool or the warehouse.",
        "- If the check can't be run (nothing published to open, no sign-in, no data to compare), stop and report "
        "status \"error\" with the reason. Never guess a result.",
        {"structure": "- Read structure only, never data values.", "samples": "- You may read small data samples (up to 100 rows).",
         "results": "- You may read query results."}[s.agent_sees],
        "",
        f"When you finish, write {out / 'result.json'}: "
        '{"status": "pass" | "fail" | "error", "summary": "<one or two plain sentences>", '
        '"evidence": [{"what": "...", "expected": "...", "actual": "...", "ok": true, "file": "<screenshot or csv in the evidence folder, optional>"}]}. '
        "Then reply with the summary.",
    ]
    return "\n".join(lines)


class TestRunner:
    __test__ = False

    def __init__(self, sessions: sessionmaker[Session], config: Config, secrets: SecretBox, agent_name: str):
        self.sessions, self.config, self.secrets, self.agent_name = sessions, config, secrets, agent_name

    def start(self, test_id: str, only_job: str | None = None) -> list[int]:
        """Queues one run per migration the test applies to; returns the TestRun ids."""
        ids: list[int] = []
        with session_scope(self.sessions) as db:
            t = db.get(TestDefinition, test_id)
            if not t:
                raise KeyError(test_id)
            for j in target_jobs(db, t, only_job):
                r = TestRun(test_id=t.id, job_id=j.id, status="queued", result={})
                db.add(r)
                db.flush()
                ids.append(r.id)
        for rid in ids:
            threading.Thread(target=self._run_safe, args=(rid,), name=f"bim-test-{rid}", daemon=True).start()
        return ids

    def _run_safe(self, rid: int) -> None:
        try:
            self._run(rid)
        except Exception as e:  # noqa: BLE001
            log_.exception("test run %s crashed", rid)
            self._finish(rid, "error", f"Internal error: {e}", [])

    def _run(self, rid: int) -> None:
        with session_scope(self.sessions) as db:
            r = db.get(TestRun, rid)
            t, job = db.get(TestDefinition, r.test_id), db.get(Job, r.job_id)
            r.status = "running"
            s = settings_mod.load(db)
            work = self.config.runs_dir / job.id / "work"
            out = self.config.runs_dir / job.id / "tests" / f"{t.id}-{rid}"
            src_env, src_name = _signin(db, self.secrets, job.source_connection_id)
            tgt_env, tgt_name = _signin(db, self.secrets, job.target_connection_id)
            mcp = _mcp(db, self.secrets, job, work)
            prompt = _prompt(t, job, work, out, {"Source": (list(src_env), src_name), "Target": (list(tgt_env), tgt_name)}, s)
            model, turns = MODELS[s.test_model], s.max_turns
        if self.agent_name != "claude":
            self._finish(rid, "error", "Tests need the real agent: the backend is running with the dry-run stand-in (BIM_AGENT=claude).", [])
            return
        exe = shutil.which(self.config.claude_bin)
        if not exe:
            self._finish(rid, "error", "Claude Code isn’t installed.", [])
            return
        out.mkdir(parents=True, exist_ok=True)
        cfg, secret_env = build_mcp_config(mcp)
        (out / "mcp.json").write_text(json.dumps(cfg, indent=2), encoding="utf-8")
        allowed = [f"mcp__{k}" for k in cfg["mcpServers"]] + ["Read", "Write", "Glob", "Grep", *shell_tools()]
        cmd = [exe, "-p", "--output-format", "stream-json", "--verbose", "--mcp-config", str(out / "mcp.json"), "--strict-mcp-config",
               "--model", model, "--max-turns", str(turns), "--permission-mode", "acceptEdits",
               "--add-dir", str(work), "--add-dir", str(out), "--allowedTools", *allowed, "--disallowedTools", *DENIED, "Edit"]
        hidden = sorted({v for v in (*src_env.values(), *tgt_env.values(), *secret_env.values()) if len(v) >= 6}, key=len, reverse=True)
        env = {**os.environ, **secret_env, **src_env, **tgt_env}
        started = time.monotonic()
        proc = subprocess.Popen(cmd, cwd=out, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                text=True, encoding="utf-8", errors="replace")
        assert proc.stdin and proc.stdout
        proc.stdin.write(prompt)
        proc.stdin.close()
        final: dict[str, Any] = {}
        with (out / "transcript.jsonl").open("w", encoding="utf-8") as tr:
            for line in proc.stdout:
                for v in hidden:
                    line = line.replace(v, "***")
                tr.write(line)
                try:
                    ev = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if ev.get("type") == "result":
                    final = ev
                if time.monotonic() - started > self.config.stage_timeout:
                    proc.terminate()
        proc.wait()
        res = {}
        try:
            res = json.loads((out / "result.json").read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            pass
        status = res.get("status") if res.get("status") in ("pass", "fail", "error") else "error"
        summary = res.get("summary") or (final.get("result") or "The test agent didn’t write a result.")[:500]
        self._finish(rid, status, summary, res.get("evidence") or [],
                     {"costUsd": final.get("total_cost_usd"), "turns": final.get("num_turns"), "seconds": round(time.monotonic() - started, 1)})

    def _finish(self, rid: int, status: str, summary: str, evidence: list[Any], stats: dict[str, Any] | None = None) -> None:
        with session_scope(self.sessions) as db:
            r = db.get(TestRun, rid)
            r.status, r.finished_at = status, now()
            r.result = {"summary": summary, "evidence": evidence[:200], **(stats or {})}
            t, job = db.get(TestDefinition, r.test_id), db.get(Job, r.job_id)
            # Latest result per migration for this test → the pass/fail counts shown in the library.
            latest: dict[str, str] = {}
            for x in db.scalars(select(TestRun).where(TestRun.test_id == t.id, TestRun.status.in_(("pass", "fail", "error"))).order_by(TestRun.id)):
                latest[x.job_id] = x.status
            t.last = {"pass": sum(1 for v in latest.values() if v == "pass"), "fail": sum(1 for v in latest.values() if v == "fail"),
                      "error": sum(1 for v in latest.values() if v == "error"), "at": now().isoformat()}
            mine = {x.test_id: x.status for x in db.scalars(select(TestRun).where(TestRun.job_id == job.id, TestRun.status.in_(("pass", "fail"))).order_by(TestRun.id))}
            job.tests_total, job.tests_passed = len(mine), sum(1 for v in mine.values() if v == "pass")
            log(db, "test", f"ran the test “{t.name}”: {status}", actor=AGENT, job=job, detail=summary[:2000])
