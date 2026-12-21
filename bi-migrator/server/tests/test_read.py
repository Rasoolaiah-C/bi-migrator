from __future__ import annotations

import asyncio
import io
import json
import os
import shutil
import sys
import zipfile
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from bim_mcp.read import core, qlik
from conftest import settle

FIX = Path(__file__).parent / "fixtures" / "qlik"
pytestmark = pytest.mark.skipif(not shutil.which("node"), reason="Node.js not installed")


def zip_folder(folder: Path, prefix: str = "") -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        for p in folder.rglob("*"):
            if p.is_file():
                z.write(p, prefix + p.relative_to(folder).as_posix())
    return buf.getvalue()


# ---------------------------------------------------------------- reader


def test_unbuild_export_is_read_and_scored() -> None:
    a = qlik.analyse(qlik.extract(FIX / "sales-advanced-unbuild"))
    inv = {i["l"]: i["n"] for i in a["inventory"]}
    assert a["app"] == "Sales Advanced" and a["format"] == "unbuild"
    assert inv["Sheets"] == 1 and inv["Objects"] == 14 and inv["Master measures"] == 13 and inv["Tables"] == 4
    cx = a["complexity"]
    labels = {d["l"]: d for d in cx["drivers"]}
    assert labels["Set analysis"]["n"] == 6 and labels["Set analysis"]["pts"] == 18 and labels["Aggr"]["tier"] == "unhandled"
    assert cx["cost"] == 10 * cx["buckets"]["unhandled"] + 3 * cx["buckets"]["manual"]
    assert cx["tag"] == "needs-gap-scout" and cx["level"] == "Medium"
    assert [n["kind"] for n in a["noEquivalent"]] == ["Histogram"]
    orders = next(t for t in a["tables"] if t["name"] == "Orders")
    assert orders["source"] == "SQL · Warehouse · SALES.PUBLIC.ORDERS" and orders["fields"] == 9
    avg = next(m for m in a["measures"] if m["name"] == "Avg Customer Sales")
    assert avg["flags"] == ["AGGR"] and "no direct Power BI equivalent" in avg["manual"]
    assert {i["cat"] for i in a["scopeItems"]} == {"Tables", "Master measures", "Sheets", "Visuals"}
    hist = next(i for i in a["scopeItems"] if i["id"] == "obj:hist")
    assert hist["sheet"] == "Sales Overview" and "Histogram" in hist["manual"]
    assert len({i["id"] for i in a["scopeItems"]}) == len(a["scopeItems"])  # ids are unique
    # lib://Archive (a QVD load) counts as a connection the script uses, not only LIB CONNECT TO
    conn = next(c for c in a["preChecks"] if c["check"] == "Data connections")
    assert conn["detail"].startswith("2 used by the script")


def test_discovery_export_and_target_name() -> None:
    a = qlik.analyse(qlik.extract(FIX / "retail-orders"), target="sg")
    assert a["format"] == "discovery" and a["complexity"]["tag"] == "easy-win" and a["complexity"]["level"] == "Low"
    assert any(c["check"] == "Data connections" and c["state"] == "warn" for c in a["preChecks"])
    assert not any("singlepublic" in i["detail"] for i in a["scopeItems"])
    assert "Sigma" in next(c for c in a["preChecks"] if c["check"] == "Expressions")["detail"]


def test_not_an_export(tmp_path: Path) -> None:
    (tmp_path / "readme.txt").write_text("hi")
    assert qlik.find_export(tmp_path) is None
    with pytest.raises(core.ReadError, match="No Qlik app export"):
        core.analyse_input("ql", tmp_path, "pb", "x")
    with pytest.raises(core.ReadError, match="can’t read"):
        core.analyse_input("tb", tmp_path, "pb", "x")


def test_zip_safety(tmp_path: Path) -> None:
    def zipped(name: str) -> bytes:
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as z:
            z.writestr(name, "x")
        return buf.getvalue()

    for bad in ("../evil.txt", "/abs.txt", "C:/win.txt", "a/../../b.txt"):
        with pytest.raises(core.ReadError, match="unsafe path"):
            core.unpack_zip(zipped(bad), tmp_path / "in")
    with pytest.raises(core.ReadError, match="isn’t a .zip"):
        core.unpack_zip(b"not a zip", tmp_path / "in")
    n = core.unpack_zip(zip_folder(FIX / "sales-advanced-unbuild", "My App/"), tmp_path / "in")
    assert n > 5 and qlik.find_export(tmp_path / "in") == tmp_path / "in" / "My App"
    assert not (tmp_path / "evil.txt").exists()


# ---------------------------------------------------------------- MCP server


def test_mcp_read_tools(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from mcp.server.mcpserver.exceptions import ToolError

    from bim_mcp.read import server

    inp, work = tmp_path / "input", tmp_path / "work"
    shutil.copytree(FIX / "sales-advanced-unbuild", inp / "export")
    monkeypatch.setenv("BIM_INPUT_ROOT", str(inp))
    monkeypatch.setenv("BIM_WORK_ROOT", str(work))

    async def go():  # noqa: ANN202
        names = {t.name for t in await server.server.list_tools()}
        assess = await server.server.call_tool("qlik_assess", {})
        extract = await server.server.call_tool("qlik_extract", {})
        with pytest.raises(ToolError, match="must be inside"):
            await server.server.call_tool("qlik_inventory", {"folder": str(FIX)})
        return names, assess, extract

    names, assess, extract = asyncio.run(go())
    assert names == {"list_readers", "qlik_assess", "qlik_inventory", "qlik_load_script", "qlik_extract"}
    text = json.dumps(assess.model_dump(mode="json") if hasattr(assess, "model_dump") else assess, default=str)
    assert "needs-gap-scout" in text
    saved = json.loads((work / "01-read" / "native" / "qlik-ir.json").read_text(encoding="utf-8"))
    assert saved["ir"]["appName"] == "Sales Advanced"


def test_mcp_read_over_stdio(tmp_path: Path) -> None:
    from mcp import ClientSession, StdioServerParameters
    from mcp.client.stdio import stdio_client

    shutil.copytree(FIX / "crosstab-files-unbuild", tmp_path / "x")
    params = StdioServerParameters(command=sys.executable, args=["-m", "bim_mcp", "read"], env={**os.environ, "BIM_INPUT_ROOT": str(tmp_path)})

    async def go():  # noqa: ANN202
        async with stdio_client(params) as (r, w), ClientSession(r, w) as s:
            await s.initialize()
            return await s.call_tool("qlik_load_script", {})

    res = asyncio.run(asyncio.wait_for(go(), 60))
    text = "".join(getattr(c, "text", "") for c in res.content)
    assert not res.is_error and "CROSSTABLE" in text or "Clinic" in text


# ---------------------------------------------------------------- API and pipeline


def _job(c: TestClient, **kw) -> str:  # noqa: ANN003
    r = c.post("/api/jobs", json={"name": "Qlik read", "sourceTool": "ql", "targetTool": "pb", **kw})
    assert r.status_code == 201, r.text
    return r.json()["id"]


def _upload(c: TestClient, jid: str, data: bytes, ctype: str = "application/zip"):  # noqa: ANN202
    return c.put(f"/api/jobs/{jid}/source", content=data, headers={"Content-Type": ctype, "X-Filename": "sales.zip"})


def test_upload_and_analysis(client: TestClient) -> None:
    jid = _job(client)
    assert client.get(f"/api/jobs/{jid}/analysis").json() == {
        "available": False, "reason": "no-input", "source": "Qlik Sense", "input": core.READERS["ql"]["input"]}
    assert _upload(client, jid, b"x", "text/plain").status_code == 415
    assert _upload(client, jid, b"not a zip").status_code == 422
    r = _upload(client, jid, zip_folder(FIX / "sales-advanced-unbuild", "Sales Advanced/"))
    assert r.status_code == 200 and r.json()["app"] == "Sales Advanced"
    a = client.get(f"/api/jobs/{jid}/analysis").json()
    assert a["available"] and a["facts"][0]["v"] == "Uploaded export · sales.zip" and len(a["scopeItems"]) == 32
    assert client.get(f"/api/jobs/{jid}").json()["todo"] == 32
    assert client.get(f"/api/activity?job={jid}").json()[0]["text"] == "added the Qlik Sense export “Sales Advanced”"
    # Scope keys come from the analysis
    hist = "obj:hist"
    assert client.put(f"/api/jobs/{jid}/scope", json={"excluded": [hist]}).json()["excluded"] == [hist]
    assert client.delete(f"/api/jobs/{jid}/source").status_code == 204
    assert client.get(f"/api/jobs/{jid}/analysis").json()["reason"] == "no-input"


def test_unsupported_source(client: TestClient) -> None:
    jid = _job(client, sourceTool="tb")
    assert client.get(f"/api/jobs/{jid}/analysis").json()["reason"] == "unsupported"
    assert _upload(client, jid, zip_folder(FIX / "sales-advanced-unbuild")).status_code == 422


def test_bim_read_offered_with_the_input(client: TestClient) -> None:
    jid = _job(client)
    _upload(client, jid, zip_folder(FIX / "sales-advanced-unbuild"))
    orch = client.app.state.orchestrator
    with client.app.state.sessions() as db:
        from bim.models import Job
        from bim.pipeline.agent import build_prompt

        ctx = orch._context(db, db.get(Job, jid), "Pre-check", 1, None)
    srv = next(s for s in ctx.mcp if s.name == "bim-read")
    assert srv.argv[-1] == "read" and srv.plain_env["BIM_INPUT_ROOT"] == str(ctx.input_dir)
    assert ctx.input_dir and ctx.export_dir and f"copy what you need into 01-read/raw/): {ctx.export_dir}" in build_prompt(ctx)
    client.post(f"/api/jobs/{jid}/start")
    settle(client)
    assert client.get(f"/api/jobs/{jid}").json()["state"] == "waiting"
