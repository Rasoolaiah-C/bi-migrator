"""bim-verify: checks on the hub's hand-off files, as a library, an MCP server and pipeline gates."""

from __future__ import annotations

import asyncio
import copy
import json
import os
import sys
import threading
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from bim.pipeline.agent import AgentResult, DryRunAgent, StageContext
from bim_mcp.verify import core
from conftest import settle
from verify_fixtures import EXTRACT, SUMMARY, TARGET, write_all, write_build, write_read, write_report, write_summary

# ---------------------------------------------------------------- library


def test_extract_check(tmp_path: Path) -> None:
    assert not core.assert_extract(tmp_path).ok
    write_read(tmp_path)
    r = core.assert_extract(tmp_path)
    assert r.ok and "1 tables, 2 calculations, 1 pages, 3 visuals, 1 not extracted" in r.summary
    bad = copy.deepcopy(EXTRACT)
    del bad["calculations"][0]["language"]
    write_read(tmp_path, bad)
    r = core.assert_extract(tmp_path)
    assert not r.ok and any("language" in ln for ln in r.lines)


def test_summary_check_catches_silent_loss(tmp_path: Path) -> None:
    write_read(tmp_path)
    write_summary(tmp_path)
    r = core.assert_summary(tmp_path)
    assert r.ok, r.lines
    assert r.data["metrics"] == 2 and r.data["exact"] == 1 and r.data["interpreted"] == 1 and r.data["gaps"] == 2
    # Drop the regional bar chart from the summary without a gap: the check names it.
    lossy = copy.deepcopy(SUMMARY)
    lossy["pages"][0]["visuals"].pop()
    lossy["parity_checks"].pop()
    write_summary(tmp_path, lossy)
    r = core.assert_summary(tmp_path)
    assert not r.ok and r.data["lost"] == ["bar-region"]
    # An unresolved metric needs a gap.
    unres = copy.deepcopy(SUMMARY)
    unres["metrics"][1].update(confidence="unresolved", formula=None)
    write_summary(tmp_path, unres)
    r = core.assert_summary(tmp_path)
    assert not r.ok and any("unresolved item(s) without a gap: sales_ytd" in ln for ln in r.lines)


def test_approval_is_recorded_in_review_md(tmp_path: Path) -> None:
    assert core.record_approval(tmp_path, "dana") is None  # no summary yet
    write_summary(tmp_path)
    assert not core.summary_approved(tmp_path)
    core.record_feedback(tmp_path, "dana", "Call it Net Sales.")
    assert not core.summary_approved(tmp_path)
    core.record_approval(tmp_path, "dana")
    text = (tmp_path / "02-summary" / "review.md").read_text(encoding="utf-8")
    assert core.summary_approved(tmp_path) and "Call it Net Sales." in text and "**By:** dana" in text


def test_plan_and_report_checks(tmp_path: Path) -> None:
    write_read(tmp_path)
    write_summary(tmp_path)
    assert not core.assert_plan(tmp_path, TARGET).ok
    write_build(tmp_path)
    r = core.assert_plan(tmp_path, TARGET)
    assert r.ok and "5 of 5 summary items planned" in r.summary
    assert not core.assert_report(tmp_path, TARGET).ok
    write_report(tmp_path)
    assert core.assert_report(tmp_path, TARGET).ok


def test_gaps_need_a_person(tmp_path: Path) -> None:
    write_all(tmp_path)
    gaps = core.list_gaps(tmp_path, TARGET)
    assert [g["field"] for g in gaps] == ["waterfall-1", "section-access"] and gaps[1]["security"] and not gaps[0]["security"]
    assert not core.assert_gaps_reviewed(tmp_path, TARGET).ok
    with pytest.raises(ValueError):
        core.sign_off(tmp_path, TARGET, "gaps", gaps[0]["id"], "ignored", "x", "me")
    with pytest.raises(ValueError):
        core.sign_off(tmp_path, TARGET, "gaps", gaps[0]["id"], "accepted", "  ", "me")
    with pytest.raises(KeyError):
        core.sign_off(tmp_path, TARGET, "gaps", "S-nothing", "accepted", "fine", "me")
    core.sign_off(tmp_path, TARGET, "gaps", gaps[0]["id"], "accepted", "A table is fine", "dana")
    r = core.assert_gaps_reviewed(tmp_path, TARGET)
    assert not r.ok and r.data == {"total": 2, "open": 1}
    core.sign_off(tmp_path, TARGET, "gaps", gaps[1]["id"], "recreated", "RLS role built by hand", "dana")
    assert core.assert_gaps_reviewed(tmp_path, TARGET).ok
    so = json.loads((tmp_path / "signoff.json").read_text(encoding="utf-8"))
    assert so["gaps"][gaps[1]["id"]]["by"] == "dana"


def test_parity_gate(tmp_path: Path) -> None:
    write_read(tmp_path)
    write_summary(tmp_path)
    assert not core.assert_parity(tmp_path, TARGET).ok  # no write report yet
    write_report(tmp_path, all_pass=False)
    r = core.assert_parity(tmp_path, TARGET)
    assert not r.ok and (r.data["total"], r.data["pass"], r.data["open"]) == (2, 1, 1)
    results = core.list_parity(tmp_path, TARGET)
    assert results[1]["title"] == "Total sales by region."
    with pytest.raises(KeyError):  # passing checks can't be signed off
        core.sign_off(tmp_path, TARGET, "parity", "pc_total", "accepted", "x", "me")
    core.sign_off(tmp_path, TARGET, "parity", "pc_region", "accepted", "Timezone difference, agreed with finance", "dana")
    assert core.assert_parity(tmp_path, TARGET).ok
    # Checks the target couldn't run need a sign-off too.
    write_report(tmp_path, parity=[{"id": "pc_total", "status": "not_run", "reason": "Nothing published to query."}])
    r = core.assert_parity(tmp_path, TARGET)
    assert not r.ok and r.data["notRun"] and "NOT RUN" in r.lines[1]


def test_parity_gate_can_skip_checks_that_didnt_run(tmp_path: Path) -> None:
    write_read(tmp_path)
    write_summary(tmp_path)
    write_report(tmp_path, parity=[{"id": "pc_total", "status": "pass"},
                                   {"id": "pc_region", "status": "not_run", "note": "needs Power BI Desktop"}])
    assert not core.assert_parity(tmp_path, TARGET).ok  # the default here still asks for a sign-off
    r = core.assert_parity(tmp_path, TARGET, skip_not_run=True)
    assert r.ok and r.data["skipped"] == 1 and "1 couldn’t run and were skipped" in r.lines[0] and "SKIPPED" in r.lines[1]
    # a number that differs is never skipped
    write_report(tmp_path, all_pass=False)
    assert not core.assert_parity(tmp_path, TARGET, skip_not_run=True).ok


def test_output_files_and_reports(tmp_path: Path) -> None:
    write_all(tmp_path)
    files = {f.relative_to(tmp_path).as_posix() for f in core.output_files(tmp_path, TARGET)}
    assert "03-write-powerbi/build/Sales.pbip" in files and "02-summary/bi-summary.json" in files
    assert not any(f.startswith("01-read") for f in files)
    assert core.read_report(tmp_path, "summary").startswith("# Sales Analysis")
    assert core.read_report(tmp_path, "../secrets.txt") == ""


def test_work_must_stay_inside_root(tmp_path: Path) -> None:
    root = tmp_path / "job" / "work"
    root.mkdir(parents=True)
    assert core.check_work(root / "sub", root) == (root / "sub").resolve()
    with pytest.raises(ValueError):
        core.check_work(tmp_path / "job", root)
    with pytest.raises(ValueError):
        core.check_work(root / ".." / ".." / "elsewhere", root)


def test_schemas_come_from_bim_agents(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Editing a contract in skills/ changes the check: nothing is vendored."""
    import shutil

    from bim_mcp.paths import skills_dir

    root = tmp_path / "agents"
    shutil.copytree(skills_dir() / "contracts", root / "contracts")
    shutil.copy(skills_dir() / "capability-matrix.json", root / "capability-matrix.json")
    schema = root / "contracts" / "source-extract.schema.json"
    s = json.loads(schema.read_text(encoding="utf-8"))
    s["required"].append("theme")
    schema.write_text(json.dumps(s), encoding="utf-8")
    monkeypatch.setenv("BIM_SKILLS_DIR", str(root))
    write_read(tmp_path / "work")
    r = core.assert_extract(tmp_path / "work")
    assert not r.ok and any("theme" in ln for ln in r.lines)


# ---------------------------------------------------------------- MCP server


def test_mcp_tools_have_no_signoff_and_respect_the_root(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from mcp.server.mcpserver.exceptions import ToolError

    from bim_mcp.verify import server

    write_all(tmp_path)
    monkeypatch.setenv("BIM_WORK_ROOT", str(tmp_path))
    monkeypatch.setenv("BIM_TARGET", TARGET)

    async def go():  # noqa: ANN202
        names = {t.name for t in await server.server.list_tools()}
        ok = await server.server.call_tool("check_summary", {})
        with pytest.raises(ToolError, match="must be inside"):
            await server.server.call_tool("list_gaps", {"work": str(tmp_path.parent)})
        return names, ok

    names, ok = asyncio.run(go())
    assert names == {"check_extract", "check_summary", "summary_approved", "check_plan", "check_report", "check_parity",
                     "list_gaps", "list_parity_results", "read_report"}
    assert not any("sign" in n or "approve" in n.replace("approved", "") for n in names)
    assert '"ok": true' in json.dumps(ok.model_dump(mode="json") if hasattr(ok, "model_dump") else ok, default=str)


def test_mcp_server_over_stdio(tmp_path: Path) -> None:
    """Start `python -m bim_mcp verify` the way Claude Code would and call a tool."""
    from mcp import ClientSession, StdioServerParameters
    from mcp.client.stdio import stdio_client

    write_all(tmp_path)
    params = StdioServerParameters(command=sys.executable, args=["-m", "bim_mcp", "verify"],
                                   env={**os.environ, "BIM_WORK_ROOT": str(tmp_path), "BIM_TARGET": TARGET})

    async def go():  # noqa: ANN202
        async with stdio_client(params) as (read, write), ClientSession(read, write) as s:
            await s.initialize()
            tools = await s.list_tools()
            res = await s.call_tool("list_gaps", {})
            return [t.name for t in tools.tools], res

    names, res = asyncio.run(asyncio.wait_for(go(), 60))
    assert "check_parity" in names
    text = "".join(getattr(c, "text", "") for c in res.content)
    assert "section access" in text and not res.is_error


# ---------------------------------------------------------------- in the pipeline


class HubAgent(DryRunAgent):
    """Dry-run agent that leaves the hub's files in the run folder, as the stage agents would."""

    def __init__(self, all_pass: bool = True):
        super().__init__(delay=0)
        self.all_pass = all_pass

    def run(self, ctx: StageContext, emit, cancel: threading.Event) -> AgentResult:  # noqa: ANN001
        # BI summary runs the read pass (role "read") and then the summarizer; the build stages write the target.
        writers = {"read": lambda: write_read(ctx.work_dir), "summarize": lambda: write_summary(ctx.work_dir),
                   "Semantic model": lambda: write_build(ctx.work_dir, ctx.write_key), "Visuals and pages": lambda: None,
                   "Validation": lambda: write_report(ctx.work_dir, self.all_pass, ctx.write_key)}
        writers[ctx.role if ctx.stage == "BI summary" else ctx.stage]()
        return super().run(ctx, emit, cancel)


def _job(c: TestClient, **kw) -> str:  # noqa: ANN003
    r = c.post("/api/jobs", json={"name": "Verify me", "sourceTool": "ql", "targetTool": "pb", "runMode": "Automatic", "start": True, **kw})
    assert r.status_code == 201, r.text
    return r.json()["id"]


def test_gaps_gate_holds_publish_until_signed_off(make_client) -> None:  # noqa: ANN001
    c = make_client(agent=HubAgent(all_pass=True))
    s = c.get("/api/settings").json()  # Settings → Gaps: wait for a decision on each (the default lists them, like ATA)
    assert c.put("/api/settings", json={"settings": {**s, "gapsReview": "decide"}}).status_code == 200
    jid = _job(c)
    settle(c)
    j = c.get(f"/api/jobs/{jid}").json()
    assert (j["state"], j["currentStage"]) == ("failed", "Publish"), j
    assert j["error"].startswith("Gaps reviewed gate failed: [FAIL] gaps reviewed — 2 of 2 gap(s)")
    msgs = c.get(f"/api/jobs/{jid}/messages").json()
    for name in ("Source extract check", "Summary check", "Build plan check", "Parity gate"):
        m = next(m for m in msgs if m["text"].startswith(f"{name}:"))
        assert "[PASS]" in m["text"] and m["data"]["ok"], m

    rv = c.get(f"/api/jobs/{jid}/review").json()
    assert rv["supported"] and rv["hasOutputs"] and rv["target"] == TARGET and len(rv["gaps"]) == 2
    assert rv["pair"] == "read-qlik → bi-summarizer → write-powerbi" and rv["summaryApproved"]  # Automatic: BI Migrator records the approval
    bad = c.put(f"/api/jobs/{jid}/signoff", json={"kind": "gaps", "id": rv["gaps"][0]["id"], "decision": "ignored", "reason": "x"})
    assert bad.status_code == 422
    assert c.put(f"/api/jobs/{jid}/signoff", json={"kind": "gaps", "id": "nope", "decision": "accepted", "reason": "x"}).status_code == 404
    for g in rv["gaps"]:
        r = c.put(f"/api/jobs/{jid}/signoff", json={"kind": "gaps", "id": g["id"], "decision": "accepted", "reason": "Agreed in review"})
        assert r.status_code == 200 and r.json()["signoff"]["decision"] == "accepted" and r.json()["signoff"]["by"]
    assert c.get(f"/api/activity?job={jid}").json()[0]["text"] == "signed off a gap as accepted"

    c.post(f"/api/jobs/{jid}/rerun", json={})
    settle(c)
    j = c.get(f"/api/jobs/{jid}").json()
    assert j["state"] == "published"
    assert any("ready to download" in m["text"] for m in c.get(f"/api/jobs/{jid}/messages").json())
    out = c.get(f"/api/jobs/{jid}/output")
    assert out.status_code == 200 and "Power BI build.zip" in out.headers["content-disposition"]


def test_parity_gate_blocks_validation(make_client) -> None:  # noqa: ANN001
    c = make_client(agent=HubAgent(all_pass=False))
    jid = _job(c)
    settle(c)
    j = c.get(f"/api/jobs/{jid}").json()
    assert (j["state"], j["currentStage"]) == ("failed", "Validation") and "Parity gate failed" in j["error"]
    fail = next(r for r in c.get(f"/api/jobs/{jid}/review").json()["parity"] if r["verdict"] == "FAIL")
    c.put(f"/api/jobs/{jid}/signoff", json={"kind": "parity", "id": fail["id"], "decision": "deferred", "reason": "Checking with finance"})
    # Re-running Validation rewrites the write report, but the sign-off is keyed by the check, so it holds.
    c.post(f"/api/jobs/{jid}/rerun", json={})
    settle(c)
    assert c.get(f"/api/jobs/{jid}").json()["currentStage"] == "Publish"


def test_approving_the_precheck_gate_approves_the_summary(make_client) -> None:  # noqa: ANN001
    c = make_client(agent=HubAgent())
    jid = c.post("/api/jobs", json={"name": "Gate", "sourceTool": "ql", "targetTool": "pb", "runMode": "Review each stage",
                                    "start": True}).json()["id"]
    settle(c)
    assert c.get(f"/api/jobs/{jid}").json()["currentStage"] == "Pre-check"  # BI summary has no gate of its own
    c.post(f"/api/jobs/{jid}/reject", json={"reason": "Call it Net Sales"})
    work = c.app.state.config.runs_dir / jid / "work"
    assert "Call it Net Sales" in (work / "02-summary" / "review.md").read_text(encoding="utf-8")
    c.post(f"/api/jobs/{jid}/rerun", json={})
    settle(c)
    assert not c.get(f"/api/jobs/{jid}/review").json()["summaryApproved"]
    c.post(f"/api/jobs/{jid}/approve")
    assert c.get(f"/api/jobs/{jid}/review").json()["summaryApproved"]


def test_dry_run_without_output_skips_verify_gates(client: TestClient) -> None:
    jid = _job(client)
    settle(client)
    assert client.get(f"/api/jobs/{jid}").json()["state"] == "published"
    texts = [m["text"] for m in client.get(f"/api/jobs/{jid}/messages").json()]
    assert "Summary check: Skipped: 02-summary/bi-summary.json isn’t there (a dry run writes nothing)." in texts
    assert client.get(f"/api/jobs/{jid}/output").status_code == 404


def test_other_target_uses_the_same_checks(make_client) -> None:  # noqa: ANN001
    c = make_client(agent=HubAgent())
    jid = _job(c, sourceTool="tb", targetTool="qs")
    settle(c)
    assert c.get(f"/api/jobs/{jid}").json()["currentStage"] == "Publish"
    rv = c.get(f"/api/jobs/{jid}/review").json()
    assert rv["target"] == "quicksight" and (c.app.state.config.runs_dir / jid / "work" / "03-write-quicksight" / "build-plan.md").is_file()


def test_bim_verify_offered_to_the_agent(client: TestClient) -> None:
    from bim.pipeline.agent import build_mcp_config

    orch = client.app.state.orchestrator
    jid = _job(client, start=False)
    with client.app.state.sessions() as db:
        from bim.core.models import Job

        ctx = orch._context(db, db.get(Job, jid), "Validation", 1, None)
    srv = next(s for s in ctx.mcp if s.name == "bim-verify")
    assert srv.argv[:3] == [sys.executable, "-m", "bim_mcp"] and srv.argv[3] == "verify"
    assert srv.plain_env["BIM_WORK_ROOT"] == str(ctx.work_dir) and srv.plain_env["BIM_TARGET"] == TARGET
    assert not any(s.name in ("bim-write", "bim-convert") for s in ctx.mcp)
    cfg, _ = build_mcp_config(ctx.mcp)
    assert cfg["mcpServers"]["bim-verify"]["env"]["BIM_TARGET"] == TARGET
