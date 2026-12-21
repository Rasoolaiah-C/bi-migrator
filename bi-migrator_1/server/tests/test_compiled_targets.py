"""Every target with a compiler backend, through the real pipeline: an uploaded export → that target.

The compiler writes the BI summary and builds the target (model, pages, visuals) itself; only Validation still goes
to an agent."""

from __future__ import annotations

import shutil

import pytest

from bim.pipeline import compiled
from bim.pipeline.orchestrator import job_input_dir, job_work_dir
from bim_mcp.paths import agents_dir
from bim_mcp.verify import core as verify
from conftest import settle
from test_compiled import RecordingAgent

FIXTURES = agents_dir() / "compile" / "tests" / "fixtures"
BACKENDS = agents_dir() / "compile" / "backends"
pytestmark = pytest.mark.skipif(not shutil.which("node") or not FIXTURES.is_dir(), reason="needs Node.js and BIM_Agents/compile")

# web tool id -> writer key
TARGETS = {"tb": "tableau", "qs": "quicksight", "st": "streamlit", "om": "omni"}
# a source that isn't the target itself
SOURCES = {"tb": ("lk", "looker/complex-retail"), "qs": ("lk", "looker/complex-retail"), "st": ("tb", "tableau/retail-joins.twb"),
           "om": ("tb", "tableau/retail-joins.twb")}


@pytest.mark.parametrize("target", sorted(TARGETS))
def test_compiler_builds_the_target(make_client, target: str) -> None:  # noqa: ANN001
    key = TARGETS[target]
    if not (BACKENDS / key / "build.mjs").is_file():
        pytest.skip(f"no compiler backend for {key}")
    source, upload = SOURCES[target]
    agent = RecordingAgent()
    c = make_client(agent=agent)
    r = c.post("/api/jobs", json={"name": f"To {key}", "sourceTool": source, "targetTool": target, "runMode": "Automatic"})
    assert r.status_code == 201, r.text
    jid = r.json()["id"]
    src = FIXTURES / upload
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

    assert agent.stages == ["Validation"], (agent.stages, cur.get("error"))  # no Read, summary or build agent
    assert cur["state"] == "published", (cur["state"], cur.get("error"))
    assert compiled.built_by_compiler(work)
    assert verify.assert_plan(work, key).ok, verify.assert_plan(work, key).lines
    assert verify.assert_report(work, key).ok, verify.assert_report(work, key).lines
    report = verify.load_json(work / compiled.REPORT)
    assert report["write"]["target"] == key
    assert (work / f"03-write-{key}" / "build").is_dir() and any((work / f"03-write-{key}" / "build").rglob("*"))
    assert any(t.startswith(f"Building the {compiled.TARGET_LABELS[key]}") for t in texts)
