"""The compiled route (BIM_Agents/compile) inside the real pipeline: a Qlik export → Power BI job
runs the BI summary, Semantic model and Visuals and pages stages without an agent session, every
output passes the bim-verify gates, and only Validation still goes to the agent."""

from __future__ import annotations

import shutil
import threading
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

from bim.pipeline import compiled
from bim.pipeline.agent import AgentResult, StageContext
from bim.pipeline.orchestrator import job_input_dir, job_work_dir
from bim_mcp.paths import agents_dir
from bim_mcp.verify import core as verify
from conftest import settle

SAMPLE = agents_dir() / "read" / "read-qlik" / "samples" / "sales-advanced-unbuild"
pytestmark = pytest.mark.skipif(not shutil.which("node") or not (agents_dir() / "compile" / "compile.mjs").is_file(),
                                reason="needs Node.js and BIM_Agents/compile")


class RecordingAgent:
    """Stands in for Claude Code: records the stages it's asked to run and succeeds (writes nothing)."""

    name = "recording"

    def __init__(self) -> None:
        self.stages: list[str] = []
        self.lock = threading.Lock()

    def run(self, ctx: StageContext, emit: Any, cancel: threading.Event) -> AgentResult:
        with self.lock:
            self.stages.append(ctx.stage)
        return AgentResult(True, f"{ctx.stage} done by the stand-in agent.", {"agent": "recording"})


def _job_with_export(c: TestClient, **kw: Any) -> str:
    r = c.post("/api/jobs", json={"name": "Sales Advanced", "sourceTool": "ql", "targetTool": "pb", "publishTo": "fabric", **kw})
    assert r.status_code == 201, r.text
    jid = r.json()["id"]
    shutil.copytree(SAMPLE, job_input_dir(c.app.state.config, jid) / "export")
    return jid


def _messages(c: TestClient, jid: str) -> list[str]:
    return [m["text"] for m in c.get(f"/api/jobs/{jid}/messages").json()]


def test_compiled_route_replaces_the_summary_and_build_agents(make_client) -> None:  # noqa: ANN001
    agent = RecordingAgent()
    c = make_client(agent=agent)
    jid = _job_with_export(c, runMode="Automatic")
    assert c.post(f"/api/jobs/{jid}/start").status_code == 200
    settle(c)
    cur = c.get(f"/api/jobs/{jid}").json()
    work = job_work_dir(c.app.state.config, jid)

    # Only Validation (parity against the built target) used an agent session. The stand-in ran no parity
    # checks: by default (Settings → Number checks that can't run: Skip) the Parity gate lists them as skipped and
    # the job carries on, as ATA does. The gaps the summary carries are listed at Publish without stopping it
    # (Settings → Gaps: List them and carry on), like ATA's Changes required.
    assert agent.stages == ["Validation"], agent.stages
    assert cur["state"] == "published", (cur["state"], cur.get("error"))
    assert all(s["status"] == "passed" for s in cur["stages"])
    texts = _messages(c, jid)
    assert any(t.startswith("Parity gate: [PASS]") and "skipped" in t for t in texts)
    assert any(t.startswith("Gaps reviewed gate: [FAIL]") and "not stopping the migration" in t for t in texts)

    # Every hand-off is on disk and passes the same gates an agent's output must pass.
    assert compiled.built_by_compiler(work)
    assert verify.assert_summary(work).ok
    assert verify.summary_approved(work)  # recorded by the Automatic run mode at Pre-check, not by the compiler
    assert verify.assert_plan(work, "powerbi").ok
    assert verify.assert_report(work, "powerbi").ok
    assert sorted(p.name for p in (work / "03-write-powerbi" / "build").glob("*.pbip")) == ["Sales Advanced.pbip"]

    texts = _messages(c, jid)
    assert any(t.startswith("Compiling the BI summary") for t in texts)
    assert any(t.startswith("Building the Power BI project") for t in texts)
    assert any(t.startswith("Already built with the model by the compiler") for t in texts)
    assert not any("waiting for you to connect it in Power BI Desktop" in t for t in texts)


def test_parity_sign_off_setting_holds_unchecked_numbers(make_client) -> None:  # noqa: ANN001
    agent = RecordingAgent()
    c = make_client(agent=agent)
    s = c.get("/api/settings").json()
    assert c.put("/api/settings", json={"settings": {**s, "parityNotRun": "sign-off"}}).status_code == 200
    jid = _job_with_export(c, runMode="Automatic")
    assert c.post(f"/api/jobs/{jid}/start").status_code == 200
    settle(c)
    cur = c.get(f"/api/jobs/{jid}").json()
    # the stand-in ran no parity checks, so the Parity gate holds the job until a person signs them off
    assert (cur["state"], cur["currentStage"]) == ("failed", "Validation"), (cur["state"], cur.get("error"))
    assert "Parity gate" in cur["error"]


def test_gaps_decide_setting_holds_publish(make_client) -> None:  # noqa: ANN001
    c = make_client(agent=RecordingAgent())
    s = c.get("/api/settings").json()
    assert c.put("/api/settings", json={"settings": {**s, "gapsReview": "decide"}}).status_code == 200
    jid = _job_with_export(c, runMode="Automatic")
    assert c.post(f"/api/jobs/{jid}/start").status_code == 200
    settle(c)
    cur = c.get(f"/api/jobs/{jid}").json()
    assert (cur["state"], cur["currentStage"]) == ("failed", "Publish"), (cur["state"], cur.get("error"))
    assert "Gaps reviewed gate" in cur["error"]


def test_review_mode_stops_at_pre_check_and_build_waits_for_the_approval(make_client) -> None:  # noqa: ANN001
    agent = RecordingAgent()
    c = make_client(agent=agent)
    jid = _job_with_export(c)  # Review each stage
    assert c.post(f"/api/jobs/{jid}/start").status_code == 200
    settle(c)
    cur = c.get(f"/api/jobs/{jid}").json()
    work = job_work_dir(c.app.state.config, jid)
    assert (cur["state"], cur["currentStage"]) == ("waiting", "Pre-check")
    assert not verify.summary_approved(work)
    assert not (work / "03-write-powerbi").exists()  # nothing built before a person approves the summary
    assert c.post(f"/api/jobs/{jid}/approve").status_code == 200
    settle(c)
    cur = c.get(f"/api/jobs/{jid}").json()
    assert (cur["state"], cur["currentStage"]) == ("waiting", "Semantic model")
    assert verify.summary_approved(work)
    assert (work / "03-write-powerbi" / "build").is_dir()
    assert agent.stages == []


def test_switched_off_falls_back_to_the_agents(make_client, monkeypatch) -> None:  # noqa: ANN001
    monkeypatch.setenv("BIM_COMPILE", "0")
    agent = RecordingAgent()
    c = make_client(agent=agent)
    jid = _job_with_export(c, runMode="Automatic")
    assert c.post(f"/api/jobs/{jid}/start").status_code == 200
    settle(c)
    # The summary went to the agent; the stand-in writes nothing, so the stage's own check stops it there.
    assert agent.stages == ["BI summary"]
    assert not compiled.built_by_compiler(job_work_dir(c.app.state.config, jid))
    assert c.get(f"/api/jobs/{jid}").json()["currentStage"] == "BI summary"


def test_an_agent_written_summary_keeps_the_agent_build(tmp_path: Path) -> None:
    (tmp_path / "02-summary").mkdir()
    (tmp_path / "02-summary" / "bi-summary.json").write_text('{"summary_version": "1.0"}', encoding="utf-8")
    assert not compiled.built_by_compiler(tmp_path)
