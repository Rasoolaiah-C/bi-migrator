from __future__ import annotations

import re
from pathlib import Path

from fastapi.testclient import TestClient
from sqlalchemy import select

from bim.core.models import DataSource, Extension
from bim.pipeline.agent import McpServer, build_mcp_config

WEB_TOOLS = Path(__file__).resolve().parents[2] / "web" / "src" / "app" / "core" / "tools.ts"


# ---------------------------------------------------------------- platforms


def test_platforms_match_capability_matrix(client: TestClient) -> None:
    p = client.get("/api/platforms").json()
    assert len(p["sources"]) == 17 and len(p["targets"]) == 5 and len(p["pairs"]) == 80
    pairs = {(x["source"], x["target"]): x for x in p["pairs"]}
    assert pairs[("ql", "pb")]["maturity"] == "live" and pairs[("ql", "pb")]["skill"] == "read-qlik → bi-summarizer → write-powerbi"
    assert pairs[("tb", "pb")]["maturity"] == "live" and pairs[("ql", "om")]["maturity"] == "foundation"
    assert ("cg", "pb") in pairs and ("pb", "pb") not in pairs and not any("sg" in (s, t) for s, t in pairs)


def test_web_app_pairs_agree_with_backend(client: TestClient) -> None:
    """tools.ts carries a copy of the pair list for the front end; it must not drift."""
    if not WEB_TOOLS.exists():
        return
    web = dict(re.findall(r"'(\w\w>\w\w)':\s*'(\w+)'", WEB_TOOLS.read_text(encoding="utf-8")))
    api = {f"{x['source']}>{x['target']}": x["maturity"] for x in client.get("/api/platforms").json()["pairs"]}
    assert web == api


# ---------------------------------------------------------------- request safety


def test_writes_need_client_header(client: TestClient) -> None:
    r = client.post("/api/projects", json={"name": "X"}, headers={"X-BIM-Client": ""})
    assert r.status_code == 403


def test_foreign_host_and_origin_refused(client: TestClient) -> None:
    assert client.get("/api/projects", headers={"Host": "evil.example"}).status_code == 403
    assert client.post("/api/projects", json={"name": "X"}, headers={"Origin": "https://evil.example"}).status_code == 403
    assert client.post("/api/projects", json={"name": "X"}, headers={"Origin": "http://localhost:4200"}).status_code == 201


def test_unknown_fields_refused(client: TestClient) -> None:
    assert client.post("/api/projects", json={"name": "X", "owner": "me"}).status_code == 422


# ---------------------------------------------------------------- connections


def test_connection_secret_is_write_only_and_encrypted(client: TestClient) -> None:
    r = client.post("/api/data-sources", json={"kind": "bi", "tool": "tb", "name": "Tableau prod", "host": "https://t.example",
                                               "auth": "Personal access token", "secret": "s3cret-value"})
    assert r.status_code == 201
    c = r.json()
    assert c["secretSet"] is True and "secret" not in c and "s3cret-value" not in r.text
    with client.app.state.sessions() as db:
        row = db.get(DataSource, c["id"])
        assert row.secret_enc and b"s3cret-value" not in row.secret_enc
        assert client.app.state.secrets.open(row.secret_enc) == "s3cret-value"
    # Leaving the secret out keeps it; "" clears it.
    assert client.patch(f"/api/data-sources/{c['id']}", json={"name": "Tableau (prod)"}).json()["secretSet"] is True
    assert client.patch(f"/api/data-sources/{c['id']}", json={"secret": ""}).json()["secretSet"] is False
    checked = client.post(f"/api/data-sources/{c['id']}/check").json()
    assert checked["state"] == "fail"


def test_connection_validation_and_delete(client: TestClient) -> None:
    assert client.post("/api/data-sources", json={"kind": "bi", "tool": "zz", "name": "x", "auth": "API key"}).status_code == 422
    assert client.post("/api/data-sources", json={"kind": "db", "dbType": "MySQL", "name": "x", "auth": "x"}).status_code == 422
    used = next(c for c in client.get("/api/data-sources").json() if c["id"] == "c1")
    assert used["usedBy"] == 9  # from the sample
    assert client.delete("/api/data-sources/c1").status_code == 204
    assert client.get("/api/data-sources/c1").status_code == 404


# ---------------------------------------------------------------- extensions


def test_builtins_can_be_switched_off_not_removed(client: TestClient) -> None:
    assert client.delete("/api/extensions/mv1").status_code == 403
    body = {"kind": "mcp", "name": "x", "transport": "Local command", "endpoint": "x"}
    assert client.put("/api/extensions/mv1", json=body).status_code == 403
    assert client.patch("/api/extensions/mv1/enabled", json={"enabled": False}).json()["enabled"] is False


def test_mcp_secrets_return_names_only(client: TestClient) -> None:
    r = client.post("/api/extensions", json={"kind": "mcp", "name": "Catalog", "transport": "Remote URL",
                                             "endpoint": "https://catalog.example/mcp", "secrets": "Authorization=Bearer abc123\nX_TEAM=bi"})
    assert r.status_code == 201
    x = r.json()
    assert x["secrets"] == "Authorization, X_TEAM" and "abc123" not in r.text
    assert client.post("/api/extensions", json={"kind": "mcp", "name": "y", "transport": "Remote URL", "endpoint": "http://example.com"}).status_code == 422
    assert client.delete(f"/api/extensions/{x['id']}").status_code == 204


def test_mcp_config_keeps_secrets_out_of_the_file() -> None:
    cfg, env = build_mcp_config([
        McpServer("Acme catalog", "Remote URL", "https://c.example/mcp", {"Authorization": "Bearer abc"}),
        McpServer("Tableau MCP", "Local command", "npx -y tableau-mcp", {"PAT_VALUE": "xyz"}),
    ])
    text = str(cfg)
    assert "abc" not in text and "xyz" not in text
    assert cfg["mcpServers"]["acme-catalog"]["headers"]["Authorization"] == "${BIM_SECRET_1}"
    assert cfg["mcpServers"]["tableau-mcp"] == {"command": "npx", "args": ["-y", "tableau-mcp"], "env": {"PAT_VALUE": "${BIM_SECRET_2}"}}
    assert env == {"BIM_SECRET_1": "Bearer abc", "BIM_SECRET_2": "xyz"}


def test_builtins_resync_keeps_users_choice(make_client) -> None:  # noqa: ANN001
    c = make_client()
    c.patch("/api/extensions/mv3/enabled", json={"enabled": False})
    with c.app.state.sessions() as db:
        before = len(list(db.scalars(select(Extension))))
    c.__exit__(None, None, None)
    c2 = make_client()
    assert next(x for x in c2.get("/api/extensions").json() if x["id"] == "mv3")["enabled"] is False
    with c2.app.state.sessions() as db:
        assert len(list(db.scalars(select(Extension)))) == before  # the resync adds no duplicates


# ---------------------------------------------------------------- settings, projects, tests, activity


def test_settings_validation_and_activity(client: TestClient) -> None:
    s = client.get("/api/settings").json()
    assert client.put("/api/settings", json={"settings": {**s, "lookAlike": 20}}).status_code == 422
    no_gates = {**s, "gates": {k: False for k in s["gates"]}}
    assert client.put("/api/settings", json={"settings": no_gates}).status_code == 422
    r = client.put("/api/settings", json={"settings": {**s, "maxTurns": 60}, "changed": ["Agent steps per stage"]})
    assert r.status_code == 200 and r.json()["maxTurns"] == 60
    top = client.get("/api/activity?limit=1").json()[0]
    assert top["text"] == "changed settings" and top["actor"] == {"kind": "person", "name": "You"}


def test_projects_roll_up_reports(client: TestClient) -> None:
    ps = client.get("/api/projects").json()
    fy = next(p for p in ps if p["id"] == "PRJ-2026-0007")
    sales = next(r for r in fy["reports"] if r["job"] == "JOB-2026-0112-01")
    assert (sales["status"], sales["tone"], sales["stage"], sales["tests"]) == ("Waiting for you", "warn", "Semantic model gate", "3/6")
    new = client.post("/api/projects", json={"name": "  Q3 Finance  ", "runMode": "Automatic"}).json()
    assert new["name"] == "Q3 Finance" and new["reports"] == [] and new["id"].startswith("PRJ-")
    assert client.patch(f"/api/projects/{new['id']}", json={"description": "Move finance"}).json()["description"] == "Move finance"


def test_library_tests(client: TestClient) -> None:
    assert len(client.get("/api/tests").json()) == 6
    bad = {"name": "x", "kind": "Data", "check": "c", "appliesTo": ["JOB-NOPE"]}
    assert client.post("/api/tests", json=bad).status_code == 422
    t = client.post("/api/tests", json={"name": "Row counts", "kind": "Data", "check": "Compare row counts", "appliesTo": "all"}).json()
    assert t["id"].startswith("lt") and t["last"] is None
    assert client.patch(f"/api/tests/{t['id']}/enabled", json={"enabled": False}).json()["enabled"] is False
    r = client.post(f"/api/tests/{t['id']}/run")
    assert r.status_code == 409 and "Switch the test on first" in r.json()["detail"]


def test_empty_database_without_samples(make_client) -> None:  # noqa: ANN001
    c = make_client(seed=False)
    assert c.get("/api/projects").json() == [] and c.get("/api/jobs").json() == []
    assert len(c.get("/api/extensions").json()) > 70  # built-ins always present
    assert c.get("/api/settings").json()["runMode"] == "Automatic"


def test_old_database_gets_new_columns(tmp_path: Path) -> None:
    import sqlite3

    from bim.core.db import make_engine

    db = tmp_path / "old.db"
    con = sqlite3.connect(db)
    con.execute("CREATE TABLE stage_runs (id INTEGER PRIMARY KEY, job_id VARCHAR(32), stage VARCHAR(32), attempt INTEGER, status VARCHAR(16))")
    con.commit()
    con.close()
    engine = make_engine(f"sqlite:///{db}")
    with engine.connect() as c:
        cols = {r[1] for r in c.exec_driver_sql("PRAGMA table_info(stage_runs)")}
    engine.dispose()
    assert {"reject_reason", "feedback", "summary"} <= cols


def test_spa_fallback_and_api_404(client: TestClient) -> None:
    assert "backend is running" in client.get("/projects/PRJ-2026-0007").text
    assert client.get("/api/nope").status_code == 404
