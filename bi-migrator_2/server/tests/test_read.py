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
from conftest import TEST_DATA, settle

FIX = TEST_DATA / "qlik" / "samples"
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
    a = qlik.analyse(qlik.extract(FIX / "retail-orders"), target="tb")
    assert a["format"] == "discovery" and a["complexity"]["tag"] == "easy-win" and a["complexity"]["level"] == "Low"
    assert any(c["check"] == "Data connections" and c["state"] == "warn" for c in a["preChecks"])
    assert not any("singlepublic" in i["detail"] for i in a["scopeItems"])
    assert "Tableau" in next(c for c in a["preChecks"] if c["check"] == "Expressions")["detail"]


def test_not_an_export(tmp_path: Path) -> None:
    (tmp_path / "readme.txt").write_text("hi")
    assert qlik.find_export(tmp_path) is None
    with pytest.raises(core.ReadError, match="No Qlik app found"):
        core.analyse_input("ql", tmp_path, "pb", "x")
    with pytest.raises(core.ReadError, match="can’t read"):
        core.analyse_input("tb", tmp_path, "pb", "x")


def fake_qvf(title: str = "Order Summary") -> bytes:
    """A stand-in .qvf: zlib-compressed JSON blocks (script, app, sheet with a chart) between binary bytes."""
    import zlib
    blocks = [
        {"qScript": "Orders:\nLOAD OrderID, Amount FROM [lib://Data/orders.csv] (txt, utf8, embedded labels, delimiter is ',');\n"},
        {"qTitle": title},
        {"qMetaData": {"qType": "sheet"}, "qRoot": {"qProperty": {"qInfo": {"qId": "s1", "qType": "sheet"}, "qMetaDef": {"title": "Overview"}},
                                                     "qChildren": [{"qProperty": {"qInfo": {"qId": "c1", "qType": "barchart"}}}]}},
    ]
    return b"QVF\x00" + b"\x00\x11".join(zlib.compress(json.dumps(b).encode()) for b in blocks) + b"\x00" * 16


def test_qvf_upload_is_read(tmp_path: Path) -> None:
    # a .qvf uploaded on its own
    n = core.unpack_upload(fake_qvf(), tmp_path / "a", "Order Summary (1).qvf")
    assert n == 1 and (tmp_path / "a" / "Order Summary (1).qvf").is_file()
    a = core.analyse_input("ql", tmp_path / "a", "pb", "x")
    assert a["app"] == "Order Summary"
    assert (tmp_path / "a" / "Order Summary (1)" / "corectl.yml").is_file()
    # ... and a .qvf inside a .zip (what the error was about)
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        z.writestr("Order Summary (1).qvf", fake_qvf())
    core.unpack_upload(buf.getvalue(), tmp_path / "b", "Order Summary.zip")
    assert core.analyse_input("ql", tmp_path / "b", "pb", "x")["app"] == "Order Summary"
    # a .qvf with nothing readable in it
    core.unpack_upload(b"QVF\x00" + bytes(range(256)), tmp_path / "c", "empty.qvf")
    with pytest.raises(core.ReadError, match="empty.qvf: This .qvf has no load script"):
        core.analyse_input("ql", tmp_path / "c", "pb", "x")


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
        "available": False, "reason": "no-input", "source": "Qlik Sense", "input": core.READERS["ql"]["input"], "accept": ".qvf,.zip"}
    assert _upload(client, jid, b"x", "text/plain").status_code == 415
    assert _upload(client, jid, b"not a zip").status_code == 422
    r = _upload(client, jid, zip_folder(FIX / "sales-advanced-unbuild", "Sales Advanced/"))
    assert r.status_code == 200 and r.json()["app"] == "Sales Advanced"
    a = client.get(f"/api/jobs/{jid}/analysis").json()
    assert a["available"] and a["facts"][0]["v"] == "Uploaded export · sales.zip" and len(a["scopeItems"]) == 32
    assert client.get(f"/api/jobs/{jid}").json()["todo"] == 32
    # Reading the export starts the BI summary by itself, so the upload isn't necessarily the newest entry.
    assert "added the Qlik Sense export “Sales Advanced”" in [a["text"] for a in client.get(f"/api/activity?job={jid}").json()]
    settle(client)  # scope is locked while the BI summary that the upload started is running
    # Scope keys come from the analysis
    hist = "obj:hist"
    assert client.put(f"/api/jobs/{jid}/scope", json={"excluded": [hist]}).json()["excluded"] == [hist]
    assert client.delete(f"/api/jobs/{jid}/source").status_code == 204
    assert client.get(f"/api/jobs/{jid}/analysis").json()["reason"] == "no-input"


def _zip(files: dict[str, bytes]) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        for name, data in files.items():
            z.writestr(name, data)
    return buf.getvalue()


TWB = b"<?xml version='1.0'?><workbook><datasources/></workbook>"


def fake_twbx() -> bytes:
    """A packaged workbook as Tableau writes one: the .twb, a packaged text file and an extract."""
    return _zip({"Sales.twb": TWB, "Data/Sales/orders.csv": b"Region,Sales\nWest,1\n", "Data/Extracts/sales.hyper": b"\0"})


def _put(c: TestClient, jid: str, data: bytes, name: str):  # noqa: ANN202
    return c.put(f"/api/jobs/{jid}/source", content=data, headers={"Content-Type": "application/octet-stream", "X-Filename": name})


def test_other_sources_take_their_own_files(client: TestClient) -> None:
    """Every source takes the files ATA takes for it; packed ones get a readable copy, and the agent reads them."""
    jid = _job(client, sourceTool="tb")
    a = client.get(f"/api/jobs/{jid}/analysis").json()
    assert (a["reason"], a["accept"]) == ("no-input", ".twb,.twbx,.tds,.tdsx,.zip")
    assert _put(client, jid, b"x", "notes.txt").status_code == 422  # not a file Tableau uploads take
    assert "Upload a .twb or .twbx" in _upload(client, jid, zip_folder(FIX / "sales-advanced-unbuild")).json()["detail"]
    r = _put(client, jid, fake_twbx(), "Sales.twbx")
    assert r.status_code == 200, r.text
    up = r.json()
    assert up["reason"] == "uploaded" and "Sales.twbx" in up["files"] and "Sales/Sales.twb" in up["files"]
    assert "Sales/packaged-data/orders.csv" in up["files"] and up["packagedData"]
    assert "1 packaged data file(s)" in up["notes"][0] and "sales.hyper" in up["notes"][0]  # extracts: land them in the warehouse
    assert client.get(f"/api/jobs/{jid}/analysis").json()["reason"] == "uploaded"
    assert client.delete(f"/api/jobs/{jid}/source").status_code == 204
    assert client.get(f"/api/jobs/{jid}/analysis").json()["reason"] == "no-input"


def test_power_bi_template_and_pbix(client: TestClient) -> None:
    jid = _job(client, sourceTool="pb", targetTool="tb")
    pbix = _zip({"DataModel": b"\0binary", "Report/Layout": "{}".encode("utf-16-le")})
    assert "its model is binary" in _put(client, jid, _zip({"Sales.pbix": pbix}), "sales.zip").json()["detail"]
    schema = json.dumps({"name": "m", "model": {"tables": [{"name": "Orders"}]}}).encode("utf-16-le")
    r = _put(client, jid, _zip({"DataModelSchema": schema, "Report/Layout": '{"sections": []}'.encode("utf-16-le")}), "Sales.pbit")
    assert r.status_code == 200, r.text
    root = client.app.state.config.runs_dir / jid / "input"
    assert json.loads((root / "Sales" / "model.bim").read_text(encoding="utf-8"))["model"]["tables"][0]["name"] == "Orders"
    assert (root / "Sales" / "report-layout.json").is_file() and "model.bim" in r.json()["notes"][0]


def test_every_source_with_a_reader_takes_uploads() -> None:
    from bim.catalog.platforms import TOOL_IDS, route
    from bim_mcp.read import uploads

    sources = {s for s in TOOL_IDS for t in TOOL_IDS if s != t and route(s, t)}
    assert sources and all(uploads.known(s) for s in sources), sources - set(uploads.UPLOADS)


def test_bim_read_offered_with_the_input(client: TestClient) -> None:
    jid = _job(client)
    _upload(client, jid, zip_folder(FIX / "sales-advanced-unbuild"))
    orch = client.app.state.orchestrator
    with client.app.state.sessions() as db:
        from bim.core.models import Job
        from bim.pipeline.agent import build_prompt

        ctx = orch._context(db, db.get(Job, jid), "BI summary", 1, None, role="read")  # the read pass is offered bim-read
    srv = next(s for s in ctx.mcp if s.name == "bim-read")
    assert srv.argv[-1] == "read" and srv.plain_env["BIM_INPUT_ROOT"] == str(ctx.input_dir)
    assert ctx.input_dir and ctx.export_dir and f"(original, read-only: {ctx.export_dir}). Don't copy it again" in build_prompt(ctx)
    client.post(f"/api/jobs/{jid}/start")
    settle(client)
    assert client.get(f"/api/jobs/{jid}").json()["state"] == "waiting"
