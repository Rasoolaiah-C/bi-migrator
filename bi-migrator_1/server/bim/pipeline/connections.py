"""Where each data source of the summary really is: resolved at Pre-check, used by the build stages.

The BI summary carries what the source export said about each data source (02-summary/bi-summary.json
`data_sources[]`): a type, often a database and schema, but many exports (Looker, Omni, ThoughtSpot, Domo, Qlik …)
carry no server. Pre-check resolves every data source to connection details, in this order:

  1. the person's pick for this migration (PUT /api/jobs/{id}/connections/{dataSourceId}): one of BI Migrator's
     database connections, or details typed in;
  2. BI Migrator's database connections (Connections → Databases) of the same type: the one whose database matches,
     or the only one of that type;
  3. what the summary already says.

The result is <run>/connections.json (BI Migrator's file, next to answers.json and signoff.json):

  { "dataSources": { "<id>": { "type", "host", "port", "database", "schema", "warehouse", "httpPath", "path",
                                "auth", "from", "connectionId", "connectionName", "complete" } },
    "picks": { "<id>": { "connectionId" } | { "host", "database", ... } } }

The compiler's build stage takes it (compile.mjs --connections), and write agents are told to use it over the
summary. Only where the data is, never secrets: the target asks for the sign-in itself.

Before that, the BI summary stage hands the same knowledge to the compiler's frontend as ATA's `sources` map
(compile.mjs --sources): many exports (Looker, Omni, ThoughtSpot, Mode, Hex, Domo …) name a connection but not the
server, and without it the converter can't say which warehouse table or SQL a table reads. Picks can therefore also be
keyed by the source tool's connection name (Looker `snowflake_demo`) or `*` (every connection); with no pick, the only
database connection in BI Migrator (when there is exactly one) stands for `*`.
"""

from __future__ import annotations

import json
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from bim_mcp.verify import core as verify

FILE = "connections.json"
FIELDS = ("host", "port", "database", "schema", "warehouse", "httpPath", "path", "auth")
# BI Migrator's database types (api/data_sources.DB_TYPES) <-> the summary's data source types
DB_TYPE_TO_KIND = {"SQL Server": "sqlserver", "Snowflake": "snowflake", "PostgreSQL": "postgres", "Oracle": "oracle", "Databricks": "databricks"}
KIND_ALIASES = {"sqlserver": "sqlserver", "sql server": "sqlserver", "mssql": "sqlserver", "azure-sql": "sqlserver", "azure_sqldb": "sqlserver",
                "synapse": "sqlserver", "snowflake": "snowflake", "postgres": "postgres", "postgresql": "postgres", "oracle": "oracle",
                "databricks": "databricks"}
PLACEHOLDER = {"", "<server>", "server", "<host>", "unknown", "none"}


def kind_of(t: Any) -> str:
    return KIND_ALIASES.get(str(t or "").strip().lower(), str(t or "").strip().lower())


def _clean(v: Any) -> Any:
    return None if v is None or (isinstance(v, str) and v.strip().lower() in PLACEHOLDER) else v


def split_host(host: str) -> tuple[str | None, str | None]:
    """A database connection's host as BI Migrator stores it: 'server / database' (database optional)."""
    parts = [p.strip() for p in str(host or "").split(" / ")]
    return (_clean(parts[0]) if parts else None), (_clean(parts[1]) if len(parts) > 1 else None)


def _from_connection(c: Any) -> dict[str, Any]:
    server, database = split_host(c.host)
    return {"host": server, "database": database, "auth": c.auth or None, "connectionId": c.id, "connectionName": c.name}


def load(work: Path) -> dict[str, Any]:
    d = verify.load_json(work / FILE)
    return d if isinstance(d, dict) else {}


def _save(work: Path, d: dict[str, Any]) -> None:
    work.mkdir(parents=True, exist_ok=True)
    (work / FILE).write_text(json.dumps(d, ensure_ascii=False, indent=2), encoding="utf-8")


def pick(work: Path, ds_id: str, value: dict[str, Any] | None) -> None:
    """The person's choice for one data source (None clears it); takes effect at the next resolve."""
    d = load(work)
    picks = d.setdefault("picks", {})
    if value:
        picks[ds_id] = {k: v for k, v in value.items() if v not in (None, "")}
    else:
        picks.pop(ds_id, None)
    _save(work, d)


def _ata_conn(fields: dict[str, Any], kind: str | None) -> dict[str, Any] | None:
    """Details -> one entry of ATA's --sources map ({ class, server, dbname, warehouse, schema, ... })."""
    k = kind or kind_of(fields.get("type"))
    if not k or not (fields.get("host") or fields.get("path")):
        return None
    out = {"class": k, "server": fields.get("host"), "dbname": fields.get("database"), "schema": fields.get("schema"),
           "warehouse": fields.get("warehouse"), "port": fields.get("port"), "httpPath": fields.get("httpPath"), "folder": fields.get("path")}
    return {key: v for key, v in out.items() if v}


def sources_for_compiler(work: Path, db_connections: list[Any], summary_ids: set[str] | None = None, *, auto_default: bool = True) -> dict[str, Any]:
    """ATA's --sources map for the compiler frontend: picks keyed by a source connection name or '*', else the only
    database connection BI Migrator has."""
    by_id = {c.id: c for c in db_connections}
    ids = summary_ids if summary_ids is not None else set((load(work).get("dataSources") or {}).keys())
    out: dict[str, Any] = {}
    for key, p in (load(work).get("picks") or {}).items():
        if key in ids:
            continue  # a summary data source: applied at Pre-check / build, not a source connection name
        if p.get("connectionId") in by_id:
            c = by_id[p["connectionId"]]
            conn = _ata_conn(_from_connection(c), DB_TYPE_TO_KIND.get(c.db_type or ""))
        else:
            conn = _ata_conn(p, kind_of(p.get("type")) or None)
        if conn:
            out[key] = conn
    if auto_default and "*" not in out and len(db_connections) == 1:
        c = db_connections[0]
        conn = _ata_conn(_from_connection(c), DB_TYPE_TO_KIND.get(c.db_type or ""))
        if conn:
            out["*"] = conn
    return out


def resolve(work: Path, db_connections: list[Any]) -> dict[str, dict[str, Any]]:
    """Resolves every data source in the summary and writes connections.json. Returns {id: details}."""
    s = verify.load_json(work / verify.SUMMARY)
    sources = [x for x in ((s or {}).get("data_sources") or []) if isinstance(x, dict) and x.get("id")] if isinstance(s, dict) else []
    d = load(work)
    picks = d.get("picks") or {}
    by_id = {c.id: c for c in db_connections}
    out: dict[str, dict[str, Any]] = {}
    for src in sources:
        kind = kind_of(src.get("type"))
        own = {k: _clean(src.get(k)) for k in FIELDS}
        own["httpPath"] = own.get("httpPath") or _clean((src.get("connection") or {}).get("httpPath"))
        res: dict[str, Any] = {"type": kind, **own, "from": "summary"}
        # a pick for this data source, else the '*' pick for a source that names no server
        p = picks.get(src["id"]) or (picks.get("*") if not own.get("host") else None)
        if p and p.get("connectionId") in by_id:
            res = {**res, **{k: v for k, v in _from_connection(by_id[p["connectionId"]]).items() if v}, "from": "your pick"}
        elif p:
            res = {**res, **{k: v for k, v in p.items() if k in FIELDS and v}, "from": "your pick"}
        else:
            same = [c for c in db_connections if DB_TYPE_TO_KIND.get(c.db_type or "") == kind]
            db = str(own.get("database") or "").lower()
            match = [c for c in same if db and (split_host(c.host)[1] or "").lower() == db] or (same if len(same) == 1 else [])
            if len(match) == 1 and not own.get("host"):
                c = _from_connection(match[0])
                # the connection says the server; the source's own database / schema win when it named them
                res = {**res, **{k: v for k, v in c.items() if v and not own.get(k)}, "from": f"your {match[0].name} connection"}
            elif len(same) > 1 and not own.get("host"):
                res["candidates"] = [{"connectionId": c.id, "connectionName": c.name, "host": c.host} for c in same]
        res["complete"] = bool(res.get("host") or res.get("path"))
        out[src["id"]] = {k: v for k, v in res.items() if v is not None}
    d["dataSources"] = out
    d["resolvedAt"] = datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
    _save(work, d)
    return out


def describe(r: dict[str, Any]) -> str:
    where = " / ".join(str(r[k]) for k in ("host", "database", "schema") if r.get(k)) or r.get("path") or ""
    return f"{r.get('type') or 'unknown'}{f' at {where}' if where else ''}{f'; warehouse {r['warehouse']}' if r.get('warehouse') else ''}" \
           f"{f'; sign-in: {r['auth']}' if r.get('auth') else ''} ({r.get('from')})"
