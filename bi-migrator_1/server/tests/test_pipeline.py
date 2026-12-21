from __future__ import annotations

from typing import Any

from fastapi.testclient import TestClient

from bim.pipeline.agent import DryRunAgent
from conftest import settle

# BI summary runs first and has no gate (the summary is reviewed at the Pre-check gate).
STAGES = ["Pre-check", "Semantic model", "Visuals and pages", "Validation", "Publish"]


def new_job(c: TestClient, **kw: Any) -> dict[str, Any]:
    body = {"name": "Sales Analysis v2", "sourceTool": "ql", "targetTool": "pb", "publishTo": "fabric", **kw}
    r = c.post("/api/jobs", json=body)
    assert r.status_code == 201, r.text
    return r.json()


def job(c: TestClient, jid: str) -> dict[str, Any]:
    return c.get(f"/api/jobs/{jid}").json()


def test_blocked_route_is_refused(client: TestClient) -> None:
    r = client.post("/api/jobs", json={"name": "x", "sourceTool": "pb", "targetTool": "pb"})
    assert r.status_code == 422 and "can’t be migrated" in r.text
    assert client.post("/api/jobs", json={"name": "x", "sourceTool": "sg", "targetTool": "pb"}).status_code == 422  # Sigma isn't a tool any more
    assert client.post("/api/jobs", json={"name": "x", "sourceTool": "cg", "targetTool": "pb"}).status_code == 201  # any reader → any writer
    assert client.post("/api/jobs", json={"name": "x", "sourceTool": "ql", "targetTool": "tb", "publishTo": "fabric"}).status_code == 422


def test_review_each_stage_walks_every_gate(client: TestClient) -> None:
    j = new_job(client, start=True)
    assert j["to"] == "fb" and j["runMode"] == "Review each stage"
    for i, stage in enumerate(STAGES):
        settle(client)
        cur = job(client, j["id"])
        assert (cur["state"], cur["currentStage"], cur["stage"]) == ("waiting", stage, f"{stage} gate"), cur
        assert cur["stages"][-1]["status"] == "waiting"
        r = client.post(f"/api/jobs/{j['id']}/approve")
        assert r.status_code == 200
    final = job(client, j["id"])
    assert final["state"] == "published" and final["status"] == "Published"
    assert [s["status"] for s in final["stages"]] == ["passed"] + ["approved"] * 5
    msgs = client.get(f"/api/jobs/{j['id']}/messages").json()
    assert any(m["role"] == "agent" and "read-qlik → bi-summarizer → write-powerbi" in m["text"] for m in msgs)
    assert any(m["role"] == "agent" and "Agent for this stage: bi-summarizer-agent." == m["text"] for m in msgs)
    assert any(m["role"] == "gate" and m["text"].startswith("What this stage needs:") for m in msgs)
    texts = [a["text"] for a in client.get(f"/api/activity?job={j['id']}").json()]
    assert "approved the Publish gate; published" in texts and "stopped at the Pre-check gate for review" in texts


def test_reject_then_rerun_with_feedback(client: TestClient) -> None:
    j = new_job(client, start=True)
    settle(client)
    assert client.post(f"/api/jobs/{j['id']}/approve").status_code == 200
    settle(client)
    assert client.post(f"/api/jobs/{j['id']}/approve").status_code == 200  # Semantic model
    settle(client)
    r = client.post(f"/api/jobs/{j['id']}/reject", json={"reason": "Visuals overlap"})
    assert r.json()["state"] == "rejected" and r.json()["status"] == "Rejected"
    assert client.post(f"/api/jobs/{j['id']}/approve").status_code == 409
    client.post(f"/api/jobs/{j['id']}/messages", json={"text": "Keep the KPI row on top"})
    client.post(f"/api/jobs/{j['id']}/rerun", json={"reason": "Fix the layout"})
    settle(client)
    cur = job(client, j["id"])
    last = cur["stages"][-1]
    assert (last["stage"], last["attempt"], last["status"]) == ("Visuals and pages", 2, "waiting")
    assert last["feedback"] == "Visuals overlap\nKeep the KPI row on top\nFix the layout"
    assert cur["stages"][-2]["rejectReason"] == "Visuals overlap"
    msgs = client.get(f"/api/jobs/{j['id']}/messages", params={"after": 0}).json()
    assert any("Keep the KPI row on top" in m["text"] and m["role"] == "agent" for m in msgs)
    after = msgs[-1]["id"]
    assert client.get(f"/api/jobs/{j['id']}/messages", params={"after": after}).json() == []


def test_automatic_runs_to_published(client: TestClient) -> None:
    j = new_job(client, runMode="Automatic", start=True)
    settle(client)
    cur = job(client, j["id"])
    assert cur["state"] == "published" and [s["status"] for s in cur["stages"]] == ["passed"] * 6


def test_only_chosen_gates_stop(client: TestClient) -> None:
    gates = {s: s == "Validation" for s in STAGES}
    j = new_job(client, gates=gates, start=True)
    settle(client)
    cur = job(client, j["id"])
    assert (cur["state"], cur["currentStage"]) == ("waiting", "Validation")
    assert [s["status"] for s in cur["stages"]] == ["passed", "passed", "passed", "passed", "waiting"]


def test_failure_and_rerun(make_client) -> None:  # noqa: ANN001
    agent = DryRunAgent(delay=0, fail_stages={"Semantic model"})
    c = make_client(agent=agent)
    j = new_job(c, runMode="Automatic", start=True)
    settle(c)
    cur = job(c, j["id"])
    assert (cur["state"], cur["currentStage"], cur["status"]) == ("failed", "Semantic model", "Failed")
    assert cur["error"] == "Simulated failure"
    agent.fail_stages.clear()
    assert c.post(f"/api/jobs/{j['id']}/rerun", json={}).status_code == 200
    settle(c)
    assert job(c, j["id"])["state"] == "published"


def test_cannot_start_twice_or_rerun_while_running(client: TestClient) -> None:
    j = new_job(client)
    assert job(client, j["id"])["state"] == "draft"
    assert client.post(f"/api/jobs/{j['id']}/start").status_code == 200
    assert client.post(f"/api/jobs/{j['id']}/start").status_code == 409
    settle(client)
    assert client.post(f"/api/jobs/{j['id']}/cancel").status_code == 409  # waiting, not running


def test_seeded_waiting_job_can_be_approved(client: TestClient) -> None:
    jid = "JOB-2026-0112-01"
    assert job(client, jid)["state"] == "waiting"
    client.post(f"/api/jobs/{jid}/approve")
    settle(client)
    cur = job(client, jid)
    assert (cur["state"], cur["currentStage"]) == ("waiting", "Visuals and pages")


def test_restart_marks_running_stage_interrupted(make_client) -> None:  # noqa: ANN001
    c = make_client()
    assert job(c, "JOB-2026-0113-01")["state"] == "running"  # sample "Migrating"
    c.__exit__(None, None, None)
    c2 = make_client()
    cur = job(c2, "JOB-2026-0113-01")
    assert cur["state"] == "failed" and "closed" in cur["error"]
    assert cur["stages"][-1]["status"] == "interrupted"


def test_scope_and_changes(client: TestClient) -> None:
    j = new_job(client)
    r = client.put(f"/api/jobs/{j['id']}/scope", json={"excluded": ["sh4", "bm2"], "reasons": {"sh4": "Unused"}})
    assert r.json() == {"excluded": ["bm2", "sh4"], "reasons": {"sh4": "Unused"}}
    assert client.get(f"/api/jobs/{j['id']}/scope").json()["excluded"] == ["bm2", "sh4"]
    assert client.get(f"/api/jobs/{j['id']}/changes").json() == []


def test_user_utility_not_run_in_dry_run(client: TestClient) -> None:
    client.post("/api/extensions", json={"kind": "utility", "name": "Danger", "usedBy": ["Migration agent"], "when": "Before",
                                         "stage": "Pre-check", "command": "definitely-not-a-real-command --x", "blocking": True})
    j = new_job(client, start=True)
    settle(client)
    assert job(client, j["id"])["state"] == "waiting"
    msgs = client.get(f"/api/jobs/{j['id']}/messages").json()
    assert any(m["text"] == "Danger: Dry run: would run definitely-not-a-real-command --x" for m in msgs)
