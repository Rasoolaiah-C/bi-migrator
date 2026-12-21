"""Builds 01-read/source-extract.json for a Qlik app straight from what the Analysis read, with no agent.

Analysis already runs the read-qlik skill's own parsers (qdisc.mjs for the app, qvs.mjs for the load
script) over the export. Everything the extract contract asks for is in that output, so Pre-check
only has to reshape it:

    tables        the load script's tables (or, when the script is hidden, the last reload's model
                  from data-model.json), with their columns and where they load from
    relationships Qlik's associations: a field name shared by two tables
    calculations  master measures and dimensions, and every chart's own measures and calculated dimensions
    parameters    variables
    filters       filter panes and list boxes, and chart-level value filters
    pages         sheets, with each object's bindings and grid position
    connections   the data connections the script reads (host, database … never secrets)
    unsupported   what couldn't be read, with the reason

Values stay verbatim in Qlik's own terms; interpreting them is the summarizer's job. No data is read.
"""

from __future__ import annotations

import json
import re
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

# Script variables Qlik writes into every app (formats and locale): not the report's own parameters.
DEFAULT_VARS = {
    "ThousandSep", "DecimalSep", "MoneyThousandSep", "MoneyDecimalSep", "MoneyFormat", "TimeFormat", "DateFormat",
    "TimestampFormat", "FirstWeekDay", "BrokenWeeks", "ReferenceDay", "FirstMonthOfYear", "CollationLocale",
    "CreateSearchIndexOnReload", "MonthNames", "LongMonthNames", "DayNames", "LongDayNames", "NumericalAbbreviation",
    "HidePrefix", "HideSuffix",
}
FILE_KINDS = {"csv", "qvd", "qvx", "excel"}
# Objects whose meaning lives in properties the parser doesn't map: keep their properties verbatim.
NATIVE_KEEP = {"action-button", "qlik-variable-input", "sn-layout-container", "container", "sn-text", "text-image",
               "sn-shape", "sn-tabbed-container", "variable"}
NATIVE_LIMIT = 6000

_KV = re.compile(r"([A-Za-z][A-Za-z _]*?)\s*=\s*([^;\"]*)")
_HOST = ("host", "server", "data source", "hostname", "address", "account")
_DB = ("database", "initial catalog", "db", "dbname", "catalog", "project")
_DRIVERS = (("sqlserver", ("sqlserver", "sql server", "sqloledb", "mssql", "msoledbsql", "sqlncli")),
            ("snowflake", ("snowflake",)), ("postgres", ("postgres",)), ("mysql", ("mysql",)), ("oracle", ("oracle",)),
            ("databricks", ("databricks", "spark")), ("bigquery", ("bigquery", "google")), ("redshift", ("redshift",)),
            ("teradata", ("teradata",)), ("sap-hana", ("hana",)), ("db2", ("db2",)), ("azure-sql", ("azure",)))


def _load(path: Path) -> Any:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


def parse_connection(name: str, qtype: str, conn: str) -> dict[str, Any]:
    """A data connection's details from its (masked) connection string. Never a secret."""
    pairs = {k.strip().lower(): v.strip() for k, v in _KV.findall(conn or "") if v.strip() and v.strip() != "***"}
    pick = lambda keys: next((pairs[k] for k in keys if k in pairs), None)  # noqa: E731
    hay = f"{qtype} {pairs.get('driver', '')} {pairs.get('provider', '')} {conn}".lower()
    kind = next((t for t, keys in _DRIVERS if any(k in hay for k in keys)), None)
    if not kind:
        kind = "qlik-cloud-files" if (qtype or "").lower() in ("folder", "datafiles") or name.lower() == "datafiles" else (qtype or "unknown").lower()
    out: dict[str, Any] = {"id": name, "type": kind}
    for field, keys in (("host", _HOST), ("port", ("port",)), ("database", _DB), ("schema", ("schema",)),
                        ("warehouse", ("warehouse",)), ("auth", ("authentication", "auth", "authmethod", "authenticator"))):
        v = pick(keys)
        if v:
            out[field] = v
    if kind == "qlik-cloud-files":
        out["note"] = ("Files stored in Qlik Cloud (a data files space). Other tools can't read them there: the target needs "
                       "the same files, or the tables, somewhere it can reach.")
    return out


def _objects_by_sheet(export: Path) -> tuple[dict[str, str], dict[str, dict[str, Any]]]:
    """Every object id → its sheet, and its raw properties, from the export's property trees."""
    sheet_of: dict[str, str] = {}
    props: dict[str, dict[str, Any]] = {}

    def walk(node: dict[str, Any], sheet: str) -> None:
        p = node.get("qProperty") or {}
        qid = (p.get("qInfo") or {}).get("qId")
        if qid:
            sheet_of.setdefault(qid, sheet)
            props[qid] = p
        for c in node.get("qChildren") or []:
            walk(c, sheet)

    for f in sorted((export / "objects").glob("*.json")) if (export / "objects").is_dir() else []:
        tree = _load(f)
        if isinstance(tree, dict) and ((tree.get("qProperty") or {}).get("qInfo") or {}).get("qType") == "sheet":
            walk(tree, tree["qProperty"]["qInfo"]["qId"])
    return sheet_of, props


def _native(p: dict[str, Any]) -> Any:
    slim = {k: v for k, v in p.items() if k not in ("qInfo", "qMetaDef", "qChildListDef", "qExtendsId", "qStateName")}
    text = json.dumps(slim, ensure_ascii=False)
    return slim if len(text) <= NATIVE_LIMIT else {"truncated": True, "json": text[:NATIVE_LIMIT]}


def _table_id(name: str) -> str:
    return re.sub(r"[^A-Za-z0-9_.-]+", "_", name).strip("_") or "table"


def build(export: Path, data: dict[str, Any], *, object_id: str | None = None, server: str | None = None) -> tuple[dict[str, Any], str, dict[str, Any]]:
    """(source-extract.json, read-notes.md, stats) from the export folder and the reader's output."""
    ir, sc = data.get("ir") or {}, data.get("script") or {}
    fetch = _load(export / "bim-fetch.json") or {}
    refs = _load(export / "data-references.json") or {}
    model = _load(export / "data-model.json") or {}
    lineage = _load(export / "lineage.json") or []
    app_props = _load(export / "app-properties.json") or {}
    unsupported: list[dict[str, str]] = []
    notes: list[str] = []

    # ---- connections
    conns: dict[str, dict[str, Any]] = {}
    for c in refs.get("connections") or []:
        if c.get("name"):
            conns[c["name"]] = parse_connection(c["name"], c.get("type") or "", c.get("connectionString") or "")
    for c in (ir.get("connections") or {}).values() if isinstance(ir.get("connections"), dict) else []:
        n = (c or {}).get("name") or (c or {}).get("qName")
        if n and n not in conns:
            conns[n] = parse_connection(n, c.get("type") or c.get("qType") or "", c.get("connectionString") or c.get("qConnectionString") or "")

    def conn_for(src: dict[str, Any]) -> str | None:
        n = src.get("connection")
        if not n:
            return None
        if n not in conns:
            conns[n] = parse_connection(n, "folder" if src.get("kind") in FILE_KINDS else "", "")
        if src.get("kind") in FILE_KINDS and src.get("path"):
            conns[n].setdefault("files", [])
            if src["path"] not in conns[n]["files"]:
                conns[n]["files"].append(src["path"])
        return n

    # ---- tables
    model_types = {f["name"]: f.get("type") for t in model.get("tables") or [] for f in t.get("fields") or []}
    tables: list[dict[str, Any]] = []
    script_tables = [t for t in sc.get("tables") or [] if not t.get("dropped")]
    for t in script_tables:
        srcs = t.get("sources") or []
        src = srcs[0] if srcs else {}
        cn = conn_for(src) if src else None
        physical: dict[str, Any] = {}
        if src.get("kind") == "sql":
            physical = {k: v for k, v in (("database", src.get("database")), ("schema", src.get("schema")), ("table", src.get("table"))) if v}
            if not physical.get("table") and src.get("sql"):
                physical = {"sql": src["sql"]}
        elif src.get("kind") in FILE_KINDS:
            physical = {"table": src.get("path") or src.get("label") or t["name"]}
        row: dict[str, Any] = {
            "id": _table_id(t["name"]), "name": t["name"],
            "columns": [{"name": f["name"], "source_name": f.get("column") or f["name"],
                         **({"type": model_types[f["name"]]} if model_types.get(f["name"]) else {}),
                         **({"expression": f["expr"]} if f.get("expr") else {})} for f in t.get("fields") or []],
            "source_kind": src.get("kind") or "unknown",
        }
        if cn:
            row["connection"] = cn
        if physical:
            row["physical"] = physical
        if src.get("format"):
            row["format"] = src["format"]
        if src.get("where"):
            row["where"] = src["where"]
        if len(srcs) > 1:
            row["sources"] = srcs
        if t.get("star"):
            row["note"] = "LOAD * : the columns are whatever the source has."
        tables.append(row)
    if not script_tables and model.get("tables"):
        notes.append("The load script isn't readable, so the tables come from the app's last reload (names and types only).")
        for t in model["tables"]:
            tables.append({"id": _table_id(t["name"]), "name": t["name"], "source_kind": "reload-model",
                           "columns": [{"name": f["name"], "source_name": f["name"], "type": f.get("type") or "unknown",
                                        "hidden": bool(f.get("hidden"))} for f in t.get("fields") or []],
                           **({"note": "Loose table (no association to the rest of the model)."} if t.get("loose") else {})})
        unsupported.append({"item": "Load script", "reason": "The script is hidden or unavailable, so how each table is loaded "
                            "(sources, transformations) couldn't be read; the tables and fields come from the last reload."})
    for ln in lineage:
        m = re.search(r"lib://([^/\]\s;]+)", ln.get("discriminator") or "")
        if m and m.group(1) not in conns:
            conns[m.group(1)] = parse_connection(m.group(1), "folder" if re.search(r"\.(qvd|csv|xlsx?|txt)\b", ln["discriminator"], re.I) else "", "")

    # ---- relationships: Qlik associates tables on identically named fields
    owners: dict[str, list[str]] = {}
    for t in tables:
        for c in t["columns"]:
            owners.setdefault(c["name"], []).append(t["name"])
    relationships = []
    for field, ts in owners.items():
        ts = list(dict.fromkeys(ts))
        for other in ts[1:]:
            relationships.append({"from": f"{ts[0]}.{field}", "to": f"{other}.{field}", "cardinality": "unknown",
                                  "join_type": "association", "active": True, "native": f"Qlik association on the shared field [{field}]"})
    if any(len(set(v)) > 2 for v in owners.values()):
        notes.append("Some fields are shared by more than two tables; Qlik associates them all (a possible synthetic key or loop).")

    # ---- calculations
    calcs: list[dict[str, Any]] = []
    for m in ir.get("masterMeasures") or []:
        calcs.append({"id": m["id"], "name": m.get("title") or m["id"], "kind": "measure", "expression": m.get("expr") or "",
                      "language": "qlik-expr", **({"format": m["fmt"]} if m.get("fmt") else {}), "folder": "Master measures"})
    for d in ir.get("masterDims") or []:
        expr = d.get("expr") or d.get("field") or ""
        kind = "group" if d.get("drill") else "row" if str(expr).startswith("=") else "alias"
        calcs.append({"id": d["id"], "name": d.get("title") or d["id"], "kind": kind, "expression": expr, "language": "qlik-expr",
                      "folder": "Master dimensions", **({"native": {"drill": d["drill"]}} if d.get("drill") else {})})

    objects: dict[str, dict[str, Any]] = ir.get("objects") or {}
    for oid, o in objects.items():
        for i, m in enumerate(o.get("measures") or []):
            if m.get("master"):
                continue
            calcs.append({"id": f"{oid}.m{i + 1}", "name": m.get("label") or m.get("expr") or f"{oid} measure {i + 1}", "kind": "measure",
                          "expression": m.get("expr") or "", "language": "qlik-expr", **({"format": m["fmt"]} if m.get("fmt") else {}),
                          "folder": f"Chart: {o.get('title') or oid}"})
        for i, d in enumerate(o.get("dims") or []):
            f = d.get("expr") or d.get("field") or ""
            if str(f).startswith("="):
                calcs.append({"id": f"{oid}.d{i + 1}", "name": d.get("label") or f, "kind": "row", "expression": f,
                              "language": "qlik-expr", "folder": f"Chart: {o.get('title') or oid}"})

    # ---- parameters (variables)
    params = []
    script_vars = sc.get("variables") or {}
    for name, v in {**script_vars, **(ir.get("variables") or {})}.items():
        val = (v or {}).get("value") if isinstance(v, dict) else v
        if name in DEFAULT_VARS:
            # Number, date and locale formats the app's values are shown with.
            params.append({"id": name, "name": name, "type": "format setting", "default": val, "native": f"SET {name} (load script)"})
            continue
        where = "load script" if name in script_vars and name not in (ir.get("variables") or {}) else "app variable"
        params.append({"id": name, "name": name, "type": "expression" if str(val or "").startswith("=") else "value",
                       "default": val, "native": f"Qlik variable {name} ({where})"})

    # ---- pages and filters
    sheet_of, raw = _objects_by_sheet(export)
    pages, filters, interactions = [], [], []
    placed: set[str] = set()

    def visual(oid: str, pos: dict[str, Any] | None, parent: str | None = None) -> dict[str, Any]:
        o = objects.get(oid) or {}
        p = raw.get(oid) or {}
        vt = o.get("vizType") or p.get("visualization") or (p.get("qInfo") or {}).get("qType") or "unknown"
        v: dict[str, Any] = {"id": oid, "title": o.get("title") or (p.get("title") if isinstance(p.get("title"), str) else "") or "", "native_type": vt}
        b: dict[str, Any] = {}
        if o.get("dims"):
            b["dimensions"] = [d.get("expr") or d.get("field") for d in o["dims"]]
        if o.get("measures"):
            b["measures"] = [m.get("master") or m.get("expr") for m in o["measures"]]
        if o.get("listbox"):
            b["field"] = o["listbox"].get("field")
        if b:
            v["bindings"] = b
        if o.get("filters"):
            v["filters"] = o["filters"]
        sort = [x.get("sort") for x in (o.get("dims") or []) + (o.get("measures") or []) if x.get("sort")]
        if sort:
            v["sort"] = sort
        if o.get("props"):
            v["format"] = o["props"]
        if pos:
            v["position"] = pos
        if parent:
            v["parent"] = parent
        if o.get("children"):
            v["children"] = o["children"]
        if vt in NATIVE_KEEP and p:
            v["native"] = _native(p)
        if vt == "sn-analysis-autochart" and p:
            # An insight ("auto") chart: what it actually draws is its first recommendation.
            rec = p.get("vizRecommendation")
            try:
                rec = json.loads(rec) if isinstance(rec, str) else rec
                ra = ((rec or [{}])[0].get("recAnalyses") or [{}])[0]
                v["rendered_as"] = ra.get("chartType")
                analysis = (p.get("metadata") or {}).get("analysis") or (p.get("metadata") or {}).get("name") or ra.get("analysis")
                if analysis:
                    v["analysis"] = analysis if isinstance(analysis, str) else json.dumps(analysis)[:200]
            except (ValueError, AttributeError, IndexError, TypeError):
                pass
        if o.get("unmapped"):
            v["unmapped"] = o["unmapped"]
        if o.get("unsupportedFilters"):
            unsupported.append({"item": f"Filters on “{v['title'] or oid}”", "reason": "Chart filters other than value lists: "
                                + ", ".join(map(str, o["unsupportedFilters"]))})
        return v

    for s in sorted(ir.get("sheets") or [], key=lambda x: x.get("rank") or 0):
        vis = []
        for c in s.get("cells") or []:
            oid = c.get("objectId")
            if not oid:
                continue
            placed.add(oid)
            vis.append(visual(oid, {"x": c.get("col", 0), "y": c.get("row", 0), "w": c.get("colspan", 1), "h": c.get("rowspan", 1),
                                    "units": f"grid cells ({s.get('columns', 24)}×{s.get('rows', 12)})"}))
        # Objects inside filter panes and containers aren't in the sheet's cells.
        for oid, sid in sheet_of.items():
            if sid == s["id"] and oid not in placed and oid != s["id"] and oid in objects:
                parent = next((q for q, o in objects.items() if oid in (o.get("children") or [])), None)
                placed.add(oid)
                vis.append(visual(oid, None, parent))
        for v in vis:
            if v["native_type"] == "listbox" and (v.get("bindings") or {}).get("field"):
                filters.append({"id": v["id"], "scope": "page", "target": s["id"], "field": v["bindings"]["field"],
                                "control": "list box" + (f" in filter pane {v['parent']}" if v.get("parent") else "")})
            for f in v.get("filters") or []:
                filters.append({"id": f"{v['id']}.{f.get('field')}", "scope": "visual", "target": v["id"], "field": f.get("field"),
                                "native": f})
            if v["native_type"] == "action-button":
                interactions.append({"from": v["id"], "native": v.get("native") or {}})
        pages.append({"id": s["id"], "name": s.get("title") or s["id"], "size": {"columns": s.get("columns"), "rows": s.get("rows")},
                      "visuals": vis})
    for oid in objects:
        if oid not in placed and objects[oid].get("vizType") not in ("sheet",):
            unsupported.append({"item": f"Object {oid} ({objects[oid].get('vizType')})", "reason": "Not on any sheet (a master visualization or an orphan)."})

    # ---- what couldn't be read
    for w in sc.get("warnings") or []:
        notes.append(f"Load script: {w}")
    for g in sc.get("gaps") or []:
        unsupported.append({"item": "Load script", "reason": g if isinstance(g, str) else json.dumps(g)})
    for t in script_tables:
        for s in t.get("sources") or []:
            if s.get("kind") == "unsupported":
                unsupported.append({"item": f"Table {t['name']}", "reason": f"Source statement not recognised: {s.get('detail', '')}"})
    security = []
    if ir.get("sectionAccess") or sc.get("sectionAccess") or model.get("sectionAccess"):
        security.append({"native": "Section access in the load script", "note": "The rules are in the script's section access part."})

    host = server or ""
    extract = {
        "extract_version": "1.0",
        "source": {"tool": "qlik", "object_type": "app", "object_id": object_id or app_props.get("id") or "",
                   "object_name": ir.get("appName") or app_props.get("qTitle") or export.name, "server": host,
                   "extracted_at": datetime.now(UTC).isoformat(timespec="seconds"),
                   "reader": "read-qlik parsers (qdisc.mjs, qvs.mjs) run by BI Migrator; no agent"},
        "connections": list(conns.values()),
        "tables": tables,
        "relationships": relationships,
        "calculations": calcs,
        "parameters": params,
        "filters": filters,
        "pages": pages,
        "interactions": interactions,
        "security": security,
        "unsupported": unsupported,
        "notes": " ".join(notes) or "Read without an agent from the app's definition. No data was read.",
    }
    stats = {"Tables": len(tables), "Calculations": len(calcs), "Pages": len(pages),
             "Visuals": sum(len(p["visuals"]) for p in pages), "Filters": len(filters), "Not extracted": len(unsupported)}
    md = [f"# Read notes: {extract['source']['object_name']}", "",
          f"- Read by BI Migrator from the export the Analysis read ({fetch.get('from') or 'an uploaded export'}), "
          "with the read-qlik skill's parsers. No agent, no data read.",
          f"- Last reload: {fetch.get('lastReload') or app_props.get('qLastReloadTime') or 'unknown'}.",
          "- Found: " + ", ".join(f"{v} {k.lower()}" for k, v in stats.items()) + ".",
          f"- Connections: {', '.join(c['id'] + ' (' + c['type'] + ')' for c in conns.values()) or 'none referenced'}."]
    md += [f"- {n}" for n in notes]
    if unsupported:
        md += ["", "## Not extracted", ""] + [f"- **{u['item']}**: {u['reason']}" for u in unsupported]
    return extract, "\n".join(md) + "\n", stats
