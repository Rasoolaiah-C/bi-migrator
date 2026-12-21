"""Every source with a compiler frontend, through the real pipeline: an uploaded export → Power BI job.

The compiler reads the upload itself (no Read agent), writes the source extract and the BI summary, builds the
model and the pages; only Validation still goes to an agent. Fixtures are the compiler's own test fixtures
(copies of ATA's), uploaded as a person would upload an export."""

from __future__ import annotations

import shutil
from pathlib import Path

import pytest

from bim.pipeline import compiled
from bim.pipeline.orchestrator import job_input_dir, job_work_dir
from bim_mcp.paths import agents_dir
from bim_mcp.verify import core as verify
from conftest import settle
from test_compiled import RecordingAgent

FIXTURES = agents_dir() / "compile" / "tests" / "fixtures"
pytestmark = pytest.mark.skipif(not shutil.which("node") or not FIXTURES.is_dir(), reason="needs Node.js and BIM_Agents/compile")

# source tool id -> an upload (a fixture folder or file)
UPLOADS = {
    "pb": "powerbi/complex-pbip", "tb": "tableau/retail-joins.twb", "lk": "looker/complex-retail",
    "ts": "thoughtspot/complex-retail", "om": "omni/complex-retail", "md": "mode/e2e-sales", "hx": "hex/complex-retail",
    "mb": "metabase/e2e-sales", "st": "streamlit/complex-retail", "do": "domo/beast-mode-matrix",
    "qs": "quicksight/complex-retail", "ss": "sisense/complex-retail", "gd": "gooddata/complex-retail",
    "ms": "microstrategy/e2e-sales", "sf": "spotfire/complex-retail",
}


@pytest.mark.parametrize("source", sorted(UPLOADS))
def test_upload_runs_without_read_summary_or_build_agents(make_client, source: str) -> None:  # noqa: ANN001
    agent = RecordingAgent()
    c = make_client(agent=agent)
    target = "tb" if source == "pb" else "pb"  # Power BI onto itself isn't a route
    r = c.post("/api/jobs", json={"name": f"Compiled {source}", "sourceTool": source, "targetTool": target, **({"publishTo": "fabric"} if target == "pb" else {}), "runMode": "Automatic"})
    assert r.status_code == 201, r.text
    jid = r.json()["id"]
    src = FIXTURES / UPLOADS[source]
    dest = job_input_dir(c.app.state.config, jid)
    dest.mkdir(parents=True, exist_ok=True)
    if src.is_dir():
        shutil.copytree(src, dest / src.name)
    else:
        shutil.copy2(src, dest / src.name)
    assert c.post(f"/api/jobs/{jid}/start").status_code == 200
    settle(c)
    cur = c.get(f"/api/jobs/{jid}").json()
    work = job_work_dir(c.app.state.config, jid)
    texts = [m["text"] for m in c.get(f"/api/jobs/{jid}/messages").json()]

    if target != "pb":
        # no compiler backend for the target: the summary is still compiled (no Read or summarizer agent), the
        # write agent builds from it (Pre-check may stop first on this computer's build needs, e.g. Node.js 22+ for Tableau)
        assert "BI summary" not in agent.stages, (agent.stages, cur.get("error"))
        assert compiled.built_by_compiler(work)
        assert verify.assert_extract(work).ok and verify.assert_summary(work).ok
        assert any(t.startswith("Compiling the BI summary") for t in texts)
        return
    assert agent.stages == ["Validation"], (agent.stages, cur.get("error"))  # no Read, summary or build agent
    assert cur["state"] == "published", (cur["state"], cur.get("error"))
    assert compiled.built_by_compiler(work)
    assert verify.assert_extract(work).ok, verify.assert_extract(work).lines
    assert verify.assert_summary(work).ok, verify.assert_summary(work).lines
    assert verify.assert_plan(work, "powerbi").ok
    assert verify.assert_report(work, "powerbi").ok
    assert list((work / "03-write-powerbi" / "build").glob("*.pbip"))
    assert any(t.startswith("Compiling the BI summary") for t in texts)
    assert not any(t.startswith("Reading the source first") for t in texts)


