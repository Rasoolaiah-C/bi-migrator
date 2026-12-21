"""Warehouse connections: BI Migrator's database connections and the Connect tab's picks reach the compiler.

- BI summary: the compiler frontend gets them as ATA's --sources map, so an export that names a connection but no
  server (Looker, Omni, ThoughtSpot …) still says which warehouse table or SQL each table reads;
- Pre-check: every summary data source is resolved to where it is (connections.json);
- Semantic model: the compiler builds the model against those details (--connections)."""

from __future__ import annotations

import json
import shutil
from pathlib import Path
from types import SimpleNamespace

import pytest

from bim.pipeline import connections
from bim.pipeline.orchestrator import job_input_dir, job_work_dir
from bim_mcp.paths import agents_dir
from bim_mcp.verify import core as verify
from conftest import settle
from test_compiled import RecordingAgent

FIXTURES = agents_dir() / "compile" / "tests" / "fixtures"
needs_node = pytest.mark.skipif(not shutil.which("node") or not FIXTURES.is_dir(), reason="needs Node.js and BIM_Agents/compile")


def _db(c, name: str, db_type: str, host: str) -> str:  # noqa: ANN001
    r = c.post("/api/data-sources", json={"kind": "db", "dbType": db_type, "name": name, "host": host, "auth": "Key pair"})
    assert r.status_code == 201, r.text
    return r.json()["id"]


def _looker_job(c) -> str:  # noqa: ANN001
    r = c.post("/api/jobs", json={"name": "Retail", "sourceTool": "lk", "targetTool": "pb", "publishTo": "fabric", "runMode": "Automatic"})
    assert r.status_code == 201, r.text
    jid = r.json()["id"]
    shutil.copytree(FIXTURES / "looker" / "complex-retail", job_input_dir(c.app.state.config, jid) / "complex-retail")
    return jid


def _model_m(work: Path) -> str:
    """Every table's Power Query, from the built project's model.bim."""
    out = []
    for bim in (work / "03-write-powerbi" / "build").rglob("model.bim"):
        for t in json.loads(bim.read_text(encoding="utf-8"))["model"]["tables"]:
            for part in t.get("partitions") or []:
                e = part["source"].get("expression")
                out.append("\n".join(e) if isinstance(e, list) else str(e))
    return "\n".join(out)


@needs_node
def test_the_only_database_connection_is_the_looker_warehouse(make_client) -> None:  # noqa: ANN001
    c = make_client(seed=False, agent=RecordingAgent())
    _db(c, "Snowflake_DW", "Snowflake", "acme.eu-west-1 / SALES_DW")
    jid = _looker_job(c)
    assert c.post(f"/api/jobs/{jid}/start").status_code == 200
    settle(c)
    cur = c.get(f"/api/jobs/{jid}").json()
    work = job_work_dir(c.app.state.config, jid)
    assert cur["state"] == "published", (cur["state"], cur.get("error"))

    # BI summary: the compiler got the warehouse, so the tables read real warehouse SQL
    assert json.loads((work / "compile-sources.json").read_text(encoding="utf-8"))["*"] == {"class": "snowflake", "server": "acme.eu-west-1", "dbname": "SALES_DW"}
    s = verify.load_json(work / verify.SUMMARY)
    assert s["data_sources"] and all(d["type"] == "snowflake" and d["host"] == "acme.eu-west-1" for d in s["data_sources"])
    assert any(t["physical"].get("sql") for t in s["tables"])

    # Pre-check recorded where each data source is
    res = connections.load(work)["dataSources"]
    assert res and all(r["complete"] and r["host"] == "acme.eu-west-1" for r in res.values())
    # the model connects to it
    assert 'Snowflake.Databases("acme.eu-west-1"' in _model_m(work)


@needs_node
def test_without_a_warehouse_the_tables_say_so(make_client) -> None:  # noqa: ANN001
    c = make_client(seed=False, agent=RecordingAgent())
    _db(c, "SQL A", "SQL Server", "sql-a / DW")
    _db(c, "SQL B", "SQL Server", "sql-b / DW")  # two: no automatic default
    jid = _looker_job(c)
    assert c.post(f"/api/jobs/{jid}/start").status_code == 200
    settle(c)
    work = job_work_dir(c.app.state.config, jid)
    assert not (work / "compile-sources.json").exists()
    assert verify.load_json(work / verify.SUMMARY)["data_sources"] == []


@needs_node
def test_a_pick_by_source_connection_name_reaches_the_next_summary(make_client) -> None:  # noqa: ANN001
    c = make_client(seed=False, agent=RecordingAgent())
    _db(c, "SQL A", "SQL Server", "sql-a / DW")
    snow = _db(c, "Snowflake_DW", "Snowflake", "acme.eu-west-1 / SALES_DW")
    jid = _looker_job(c)
    r = c.put(f"/api/jobs/{jid}/connections/snowflake_demo", json={"connectionId": snow})
    assert r.status_code == 200 and r.json()["appliesAt"] == "BI summary", r.text
    assert c.post(f"/api/jobs/{jid}/start").status_code == 200
    settle(c)
    work = job_work_dir(c.app.state.config, jid)
    assert json.loads((work / "compile-sources.json").read_text(encoding="utf-8")) == {"snowflake_demo": {"class": "snowflake", "server": "acme.eu-west-1", "dbname": "SALES_DW"}}
    assert verify.load_json(work / verify.SUMMARY)["data_sources"][0]["host"] == "acme.eu-west-1"
    view = c.get(f"/api/jobs/{jid}/connect").json()
    assert view["resolved"] and all(r["complete"] for r in view["resolved"].values())


# ------------------------------------------------------------------ resolve() on its own

def _summary(work: Path, sources: list[dict]) -> None:
    (work / "02-summary").mkdir(parents=True)
    (work / verify.SUMMARY).write_text(json.dumps({"data_sources": sources}), encoding="utf-8")


def _conn(i: str, name: str, db_type: str, host: str) -> SimpleNamespace:
    return SimpleNamespace(id=i, name=name, db_type=db_type, host=host, auth="SQL login")


def test_resolve_order(tmp_path: Path) -> None:
    _summary(tmp_path, [
        {"id": "ds-1", "type": "snowflake", "database": "SALES_DW", "schema": "PUBLIC"},   # no server: matched by database
        {"id": "ds-2", "type": "sqlserver"},                                               # two candidates: asks
        {"id": "ds-3", "type": "postgres", "host": "pg.corp", "database": "app"},          # the source said: kept
        {"id": "ds-4", "type": "oracle", "host": "<server>"},                              # a placeholder is no server
    ])
    conns = [_conn("c1", "Snow", "Snowflake", "acme / SALES_DW"), _conn("c2", "Snow other", "Snowflake", "acme / OTHER"),
             _conn("c3", "SQL A", "SQL Server", "sql-a / DW"), _conn("c4", "SQL B", "SQL Server", "sql-b / DW")]
    r = connections.resolve(tmp_path, conns)
    assert r["ds-1"] == {"type": "snowflake", "host": "acme", "database": "SALES_DW", "schema": "PUBLIC", "auth": "SQL login",
                         "connectionId": "c1", "connectionName": "Snow", "from": "your Snow connection", "complete": True}
    assert not r["ds-2"]["complete"] and [x["connectionName"] for x in r["ds-2"]["candidates"]] == ["SQL A", "SQL B"]
    assert r["ds-3"]["host"] == "pg.corp" and r["ds-3"]["from"] == "summary"
    assert not r["ds-4"]["complete"]

    # a pick wins, and survives the next resolve
    connections.pick(tmp_path, "ds-2", {"connectionId": "c4"})
    connections.pick(tmp_path, "ds-4", {"host": "ora.corp", "schema": "SALES"})
    r = connections.resolve(tmp_path, conns)
    assert (r["ds-2"]["host"], r["ds-2"]["database"], r["ds-2"]["from"]) == ("sql-b", "DW", "your pick")
    assert (r["ds-4"]["host"], r["ds-4"]["schema"], r["ds-4"]["complete"]) == ("ora.corp", "SALES", True)
    assert json.loads((tmp_path / "connections.json").read_text(encoding="utf-8"))["picks"]["ds-2"] == {"connectionId": "c4"}
