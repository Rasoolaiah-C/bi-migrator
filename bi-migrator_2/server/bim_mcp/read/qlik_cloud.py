"""Fetch a Qlik Cloud app over the Engine API into an "unbuild" folder that bim-read reads.

The folder has the same files `qlik app unbuild` / `corectl unbuild` write, so the read-qlik
skill's own parsers (qdisc.mjs + qvs.mjs) read it exactly like an uploaded export:

    corectl.yml, app-properties.json, script.qvs, connections.yml (connection strings with any
    password, token or key masked), variables.json, measures.json, dimensions.json,
    objects/<sheet id>.json (each sheet's full property tree), data-references.json (what the load
    script reads: lib:// files, LIB CONNECT targets, SQL tables)

plus, from the REST API, data-model.json (the last reload's table and field names and field types,
no rows, no counts) and lineage.json (where each table was loaded from). Those carry the model when
the load script itself is hidden.

The app is opened without data (qNoData), and only read. The API key is sent only to the
tenant's own address, in the Authorization header.
"""

from __future__ import annotations

import asyncio
import json
import re
import urllib.error
import urllib.request
import uuid
from pathlib import Path
from typing import Any
from urllib.parse import quote, urlsplit

TIMEOUT = 60


class FetchError(Exception):
    pass


class _Engine:
    def __init__(self, ws: Any):
        self.ws, self.n = ws, 0

    async def call(self, handle: int, method: str, params: Any) -> dict[str, Any]:
        self.n += 1
        rid = self.n
        await self.ws.send(json.dumps({"jsonrpc": "2.0", "id": rid, "handle": handle, "method": method, "params": params}))
        while True:
            msg = json.loads(await asyncio.wait_for(self.ws.recv(), TIMEOUT))
            if msg.get("id") != rid:
                continue  # notifications (OnConnected, change events)
            if "error" in msg:
                e = msg["error"]
                raise FetchError(f"{method}: {e.get('message') or e.get('parameter') or e}")
            return msg.get("result") or {}

    async def handle(self, h: int, method: str, params: Any) -> int:
        return (await self.call(h, method, params))["qReturn"]["qHandle"]


async def _list(e: _Engine, doc: int, info_type: str, def_key: str, def_val: dict[str, Any], layout_key: str) -> list[dict[str, Any]]:
    h = await e.handle(doc, "CreateSessionObject", [{"qInfo": {"qType": info_type}, def_key: def_val}])
    layout = (await e.call(h, "GetLayout", []))["qLayout"]
    return list(((layout.get(layout_key) or {}).get("qItems")) or [])


async def _fetch(base: str, api_key: str, app_id: str, dest: Path) -> dict[str, Any]:
    import websockets  # noqa: PLC0415 — installed with uvicorn[standard]

    host = urlsplit(base).netloc
    # A session of our own (identity), so an app someone already has open in another mode still opens.
    url = f"wss://{host}/app/{quote(app_id, safe='')}/identity/bim-read-{uuid.uuid4().hex[:12]}"
    try:
        ws_cm = websockets.connect(url, additional_headers={"Authorization": f"Bearer {api_key}"}, max_size=64 * 1024 * 1024,
                                   open_timeout=TIMEOUT)
        ws = await ws_cm
    except Exception as e:  # noqa: BLE001 — handshake refusals carry the HTTP status
        text = str(e)
        if "401" in text or "403" in text:
            raise FetchError("Qlik Cloud refused the API key for this app (it may not be shared with the key's owner).") from None
        raise FetchError(f"Couldn’t open the app on {host}: {text[:200]}") from None
    try:
        e = _Engine(ws)
        doc = await e.handle(-1, "OpenDoc", {"qDocName": app_id, "qNoData": True})
        props = (await e.call(doc, "GetAppProperties", []))["qProp"]
        script = (await e.call(doc, "GetScript", [])).get("qScript", "")
        conns = (await e.call(doc, "GetConnections", [])).get("qConnections") or []
        variables = await _list(e, doc, "VariableList", "qVariableListDef",
                                {"qType": "variable", "qShowReserved": False, "qShowConfig": False, "qData": {}}, "qVariableList")
        measures = []
        for it in await _list(e, doc, "MeasureList", "qMeasureListDef", {"qType": "measure", "qData": {}}, "qMeasureList"):
            h = await e.handle(doc, "GetMeasure", {"qId": it["qInfo"]["qId"]})
            measures.append((await e.call(h, "GetProperties", []))["qProp"])
        dimensions = []
        for it in await _list(e, doc, "DimensionList", "qDimensionListDef", {"qType": "dimension", "qData": {}}, "qDimensionList"):
            h = await e.handle(doc, "GetDimension", {"qId": it["qInfo"]["qId"]})
            dimensions.append((await e.call(h, "GetProperties", []))["qProp"])
        sheets = await _list(e, doc, "SheetList", "qAppObjectListDef", {"qType": "sheet", "qData": {"title": "/qMetaDef/title"}}, "qAppObjectList")
        trees = []
        for it in sheets:
            h = await e.handle(doc, "GetObject", {"qId": it["qInfo"]["qId"]})
            trees.append((it["qInfo"]["qId"], (await e.call(h, "GetFullPropertyTree", []))["qPropEntry"]))
    finally:
        await ws.close()

    dest.mkdir(parents=True, exist_ok=True)
    (dest / "objects").mkdir(exist_ok=True)
    w = lambda name, obj: (dest / name).write_text(json.dumps(obj, ensure_ascii=False, indent=2), encoding="utf-8")  # noqa: E731
    w("app-properties.json", props)
    (dest / "script.qvs").write_text(script, encoding="utf-8")
    lines = ["connections:"]
    for c in conns:
        lines += [f"  {json.dumps(c.get('qName') or 'connection')}:", f"    type: {c.get('qType') or 'unknown'}",
                  f"    connectionstring: {json.dumps(mask_secrets(c.get('qConnectionString') or ''))}"]
    (dest / "connections.yml").write_text("\n".join(lines) + "\n", encoding="utf-8")
    refs = data_references(script)
    w("data-references.json", {"connections": [{"name": c.get("qName"), "type": c.get("qType"),
                                                "connectionString": mask_secrets(c.get("qConnectionString") or "")} for c in conns],
                               "loads": refs,
                               "note": "Where the load script reads data from. Secrets are masked; no data was read."})
    w("variables.json", [{"qName": v.get("qName"), "qDefinition": v.get("qDefinition")} for v in variables if v.get("qName")])
    w("measures.json", measures)
    w("dimensions.json", dimensions)
    for sid, tree in trees:
        w(f"objects/{re.sub(r'[^A-Za-z0-9_.-]+', '_', sid)}.json", tree)
    (dest / "corectl.yml").write_text(
        "script: script.qvs\nconnections: connections.yml\ndimensions: dimensions.json\nmeasures: measures.json\n"
        "objects: objects/*.json\napp-properties: app-properties.json\n", encoding="utf-8")
    return {"title": props.get("qTitle"), "sheets": len(trees), "measures": len(measures), "dimensions": len(dimensions),
            "variables": len(variables), "scriptLines": script.count("\n") + 1 if script else 0,
            "lastReload": props.get("qLastReloadTime") or None,
            "_empty": (script, measures, dimensions, [t for _, t in trees])}


def _get(base: str, api_key: str, path: str) -> Any:
    req = urllib.request.Request(base.rstrip("/") + path, headers={"Authorization": f"Bearer {api_key}", "Accept": "application/json"})
    with urllib.request.urlopen(req, timeout=TIMEOUT) as r:  # noqa: S310 — https to the tenant only (checked in fetch_app)
        return json.loads(r.read().decode("utf-8"))


_TYPE_TAGS = (("$timestamp", "datetime"), ("$date", "date"), ("$integer", "integer"), ("$numeric", "number"), ("$text", "string"))


def _field_type(tags: list[str]) -> str:
    return next((t for tag, t in _TYPE_TAGS if tag in tags), "unknown")


def _model(base: str, api_key: str, app_id: str) -> tuple[dict[str, Any] | None, list[dict[str, str]] | None]:
    """The last reload's model structure and lineage over REST. Names and types only: no rows, counts or sizes."""
    aid = quote(app_id, safe="")
    model = lineage = None
    try:
        md = _get(base, api_key, f"/api/v1/apps/{aid}/data/metadata")
        tables = [t["name"] for t in md.get("tables") or [] if not t.get("is_system")]
        fields: dict[str, list[dict[str, Any]]] = {t: [] for t in tables}
        for f in md.get("fields") or []:
            if f.get("is_system"):
                continue
            tags = f.get("tags") or []
            for t in f.get("src_tables") or []:
                if t in fields:
                    fields[t].append({"name": f["name"], "type": _field_type(tags), "hidden": bool(f.get("is_hidden")),
                                      "key": "$key" in tags, "tags": [x for x in tags if x.startswith("$")]})
        loose = {t["name"] for t in md.get("tables") or [] if t.get("is_loose")}
        model = {"tables": [{"name": t, "loose": t in loose, "fields": fields[t]} for t in tables],
                 "sectionAccess": bool(md.get("has_section_access")), "directQuery": bool(md.get("is_direct_query_mode")),
                 "note": "Table and field names and types from the app's last reload. No rows, counts or values were read."}
    except (urllib.error.URLError, OSError, ValueError, KeyError):
        pass
    try:
        lin = _get(base, api_key, f"/api/v1/apps/{aid}/data/lineage")
        lineage = [{"discriminator": mask_secrets(x.get("discriminator") or ""), "statement": mask_secrets(x.get("statement") or "")}
                   for x in (lin if isinstance(lin, list) else []) if isinstance(x, dict)]
    except (urllib.error.URLError, OSError, ValueError):
        pass
    return model, lineage


_LOADS = re.compile(r"(?im)^\s*(?:[\w\[\] ]+:\s*)?(?:load|select|sql|lib\s+connect|binary|store|concatenate|join|mapping)\b")


def _bound(node: Any) -> bool:
    """True if any object in a property tree reads fields (a hypercube, list object or field reference)."""
    if isinstance(node, dict):
        if any(k in node for k in ("qHyperCubeDef", "qListObjectDef", "qFieldDefs")):
            return True
        return any(_bound(v) for v in node.values())
    if isinstance(node, list):
        return any(_bound(v) for v in node)
    return False


def nothing_to_migrate(script: str, measures: list[Any], dimensions: list[Any], trees: list[Any],
                       model: dict[str, Any] | None = None) -> str | None:
    """Why an app has nothing to migrate (no load script, model, master items or bound visuals), or None if it has."""
    if _LOADS.search(script or "") or measures or dimensions or _bound(trees) or (model or {}).get("tables"):
        return None
    return ("The app has no data model: its load script only sets the default formats (no LOAD, SQL SELECT or connection), "
            "it has no master measures or dimensions, and its visuals have titles but no fields or expressions. It looks "
            "like an empty or rebuilt shell. Pick the original app, or one that loads data.")


_SECRET = re.compile(r"(?i)\b(pwd|password|passwd|secret|token|apikey|api_key|accountkey|sharedaccesskey|privatekey|private_key_passphrase)\s*=\s*[^;\"]*")


def mask_secrets(conn: str) -> str:
    """A connection string with anything secret-looking replaced by ***."""
    return _SECRET.sub(lambda m: f"{m.group(1)}=***", conn or "")


_LIB = re.compile(r"(?is)\bFROM\s+\[?(lib://[^\]\s;]+)\]?")
_CONNECT = re.compile(r"(?im)^\s*LIB\s+CONNECT\s+TO\s+['\"\[]?([^'\";\]]+)")
_SQL = re.compile(r"(?is)\bSQL\s+SELECT\b.*?\bFROM\s+([\w\.\[\]\"`]+)")


def data_references(script: str) -> list[dict[str, str]]:
    """What the load script reads: library files (lib://…), LIB CONNECT targets and SQL FROM tables."""
    out: list[dict[str, str]] = []
    for m in _CONNECT.finditer(script or ""):
        out.append({"kind": "connect", "target": m.group(1).strip()})
    for m in _LIB.finditer(script or ""):
        out.append({"kind": "file", "target": m.group(1).strip()})
    for m in _SQL.finditer(script or ""):
        out.append({"kind": "sql table", "target": m.group(1).strip()})
    seen: set[tuple[str, str]] = set()
    return [r for r in out if (k := (r["kind"], r["target"])) not in seen and not seen.add(k)]


def fetch_app(tenant_url: str, api_key: str, app_id: str, dest: Path) -> dict[str, Any]:
    """Synchronous wrapper; dest becomes the unbuild folder. Raises FetchError with a plain reason."""
    base = tenant_url if "://" in tenant_url else f"https://{tenant_url}"
    if urlsplit(base).scheme != "https":
        raise FetchError("The tenant address must be https://.")
    try:
        out = asyncio.run(asyncio.wait_for(_fetch(base, api_key, app_id, dest), TIMEOUT * 5))
    except TimeoutError:
        raise FetchError("Qlik Cloud took too long to answer.") from None
    model, lineage = _model(base, api_key, app_id)
    w = lambda name, obj: (dest / name).write_text(json.dumps(obj, ensure_ascii=False, indent=2), encoding="utf-8")  # noqa: E731
    if model:
        w("data-model.json", model)
    if lineage is not None:
        w("lineage.json", lineage)
    empty = nothing_to_migrate(*out.pop("_empty"), model)
    w("bim-fetch.json", {
        "from": "Qlik Cloud Engine API and REST API (BI Migrator, read-only, qNoData)",
        "complete": True,
        "note": "This is the whole app definition: the load script, connections, variables, master items, every sheet's "
                "full property tree (GetFullPropertyTree), the last reload's table and field names (data-model.json) and "
                "where each table was loaded from (lineage.json). There is nothing more to fetch: don't run the skill's "
                "discovery scripts or qlik-cli. No data was read.",
        "lastReload": out.get("lastReload"),
        "nothingToMigrate": empty,
    })
    return {**out, "nothingToMigrate": empty, "modelTables": len((model or {}).get("tables") or [])}


# ---------------------------------------------------------------- data files (when the reviewer asks for them)

_CODEC = {28591: "latin-1", 28592: "iso8859-2", 65001: "utf-8", 1252: "cp1252", 1250: "cp1250", 850: "cp850"}


def file_codepages(script: str) -> dict[str, int]:
    """lib://…/<file> → the codepage the load script reads it with (65001 when it doesn't say)."""
    out: dict[str, int] = {}
    for m in re.finditer(r"(?is)FROM\s+\[?(lib://[^\]\s;]+)\]?\s*\(([^)]*)\)", script or ""):
        cp = re.search(r"codepage\s+is\s+(\d+)", m.group(2), re.I)
        out[m.group(1)] = int(cp.group(1)) if cp else (65001 if re.search(r"\butf8\b", m.group(2), re.I) else 1252 if re.search(r"\bansi\b", m.group(2), re.I) else 65001)
    return out


async def _download(base: str, api_key: str, files: list[tuple[str, int]], dest: Path) -> list[dict[str, Any]]:
    import websockets  # noqa: PLC0415

    host = urlsplit(base).netloc
    url = f"wss://{host}/app/SessionApp_{uuid.uuid4().hex}"
    async with websockets.connect(url, additional_headers={"Authorization": f"Bearer {api_key}"}, max_size=512 * 1024 * 1024,
                                  open_timeout=TIMEOUT) as ws:
        e = _Engine(ws)
        doc = await e.handle(-1, "GetActiveDoc", {})
        # Each file as raw text lines in its own codepage, so the copy keeps the original's text exactly.
        parts = [f"T{i}: LOAD RecNo() as R{i}, @1:n as L{i} FROM [{lib}] (fix, codepage is {cp}, no labels);" for i, (lib, cp) in enumerate(files)]
        await e.call(doc, "SetScript", {"qScript": "\n".join(parts)})
        ok = await e.call(doc, "DoReload", {"qMode": 0, "qPartial": False, "qDebug": False})
        if not ok.get("qReturn"):
            raise FetchError("Qlik Cloud couldn't load the files (check the key's access to the data files).")
        dest.mkdir(parents=True, exist_ok=True)
        out = []
        for i, (lib, cp) in enumerate(files):
            cube = {"qInfo": {"qType": "bim-dl"}, "qHyperCubeDef": {
                "qDimensions": [{"qDef": {"qFieldDefs": [f"R{i}"], "qSortCriterias": [{"qSortByNumeric": 1}]}},
                                {"qDef": {"qFieldDefs": [f"L{i}"]}, "qNullSuppression": False}],
                "qInterColumnSortOrder": [0, 1], "qSuppressZero": False, "qSuppressMissing": False, "qInitialDataFetch": []}}
            h = await e.handle(doc, "CreateSessionObject", [cube])
            rows = (await e.call(h, "GetLayout", []))["qLayout"]["qHyperCube"]["qSize"]["qcy"]
            lines: list[str] = []
            for top in range(0, rows, 5000):
                page = await e.call(h, "GetHyperCubeData", ["/qHyperCubeDef", [{"qTop": top, "qLeft": 0, "qWidth": 2, "qHeight": 5000}]])
                lines += [r[1].get("qText") or "" for r in page["qDataPages"][0]["qMatrix"]]
            data = ("\r\n".join(lines) + "\r\n").encode(_CODEC.get(cp, "utf-8"), errors="replace")
            name = lib.rsplit("/", 1)[-1]
            (dest / name).write_bytes(data)
            out.append({"name": name, "lines": len(lines), "bytes": len(data), "codepage": cp})
        return out


def download_datafiles(tenant_url: str, api_key: str, files: list[tuple[str, int]], dest: Path) -> list[dict[str, Any]]:
    """Copies Qlik Cloud data files (lib://… paths with their codepages) into dest through a temporary session app.
    Nothing is saved in the tenant. Returns name, line count and size per file."""
    base = tenant_url if "://" in tenant_url else f"https://{tenant_url}"
    if urlsplit(base).scheme != "https":
        raise FetchError("The tenant address must be https://.")
    try:
        return asyncio.run(asyncio.wait_for(_download(base, api_key, files, dest), TIMEOUT * 10))
    except TimeoutError:
        raise FetchError("Qlik Cloud took too long to send the files.") from None
