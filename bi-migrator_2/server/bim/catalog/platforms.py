"""Platforms and migration routes, built from skills/capability-matrix.json.

Every route goes through the hub:  read-<source>  →  bi-summarizer  →  write-<target>.
Any reader can feed any writer, so a route exists for every reader × writer except a
tool onto itself (17 × 5 − 5 = 80).

The web app's ToolId codes (ql, pb, tb…) are kept as the API's ids; the matrix's keys
(qlik, powerbi, tableau…) are the skill-folder names.
"""

from __future__ import annotations

import json
from functools import lru_cache
from typing import Any

from bim_mcp.paths import skills_dir

# Web ToolId → matrix key, display name used in the app.
TOOL_IDS: dict[str, tuple[str, str]] = {
    "ql": ("qlik", "Qlik Sense"),
    "tb": ("tableau", "Tableau"),
    "pb": ("powerbi", "Power BI"),
    "lk": ("looker", "Looker"),
    "ts": ("thoughtspot", "ThoughtSpot"),
    "do": ("domo", "Domo"),
    "om": ("omni", "Omni"),
    "qs": ("quicksight", "Amazon QuickSight"),
    "st": ("streamlit", "Streamlit"),
    "cg": ("cognos", "IBM Cognos Analytics"),
    "gd": ("gooddata", "GoodData"),
    "hx": ("hex", "Hex"),
    "mb": ("metabase", "Metabase"),
    "ms": ("microstrategy", "Strategy (MicroStrategy)"),
    "md": ("mode", "Mode"),
    "ss": ("sisense", "Sisense"),
    "sf": ("spotfire", "Spotfire"),
}
KEY_TO_ID = {key: tid for tid, (key, _) in TOOL_IDS.items()}
STAGES = ["BI summary", "Pre-check", "Semantic model", "Visuals and pages", "Validation", "Publish"]
MATURITY_ORDER = ["gold", "live", "foundation", "scaffold"]

# How far each writer is along, from its readiness note in the matrix:
# Power BI, QuickSight and Streamlit have deterministic builders;
# Omni and Tableau are agent-authored (the agent writes the YAML / .twb).
WRITER_MATURITY = {"powerbi": "live", "quicksight": "live", "streamlit": "live",
                   "omni": "foundation", "tableau": "foundation"}


@lru_cache(maxsize=1)
def matrix() -> dict[str, Any]:
    """The skills' capability matrix. Without skills/ there is nothing to read or write: no platforms, no routes
    (Settings → Check this computer says the skills are missing)."""
    root = skills_dir()
    if not root:
        return {"architecture": None, "read": {}, "write": {}, "routes": []}
    return json.loads((root / "capability-matrix.json").read_text(encoding="utf-8"))


def writer(tool: str) -> str:
    """Fabric is a Power BI publish option, not its own writer."""
    return "pb" if tool == "fb" else tool


def _maturity(read_key: str, write_key: str) -> str:
    """A route is as far along as the weaker of its reader and its writer."""
    r = matrix()["read"][read_key].get("origin_maturity", "foundation")
    w = WRITER_MATURITY.get(write_key, "foundation")
    rank = lambda m: MATURITY_ORDER.index(m) if m in MATURITY_ORDER else len(MATURITY_ORDER)  # noqa: E731
    return max(r, w, key=rank)


@lru_cache(maxsize=1)
def routes() -> dict[tuple[str, str], dict[str, Any]]:
    m = matrix()
    out: dict[tuple[str, str], dict[str, Any]] = {}
    for rk in m["read"]:
        for wk in m["write"]:
            src, tgt = KEY_TO_ID.get(rk), KEY_TO_ID.get(wk)
            if rk == wk or not src or not tgt:
                continue
            out[(src, tgt)] = {
                "source": src, "target": tgt, "readKey": rk, "writeKey": wk,
                "read": f"read-{rk}", "write": f"write-{wk}",
                "skill": f"read-{rk} → bi-summarizer → write-{wk}",
                "maturity": _maturity(rk, wk),
            }
    return out


def route(source: str, target: str) -> dict[str, Any] | None:
    return routes().get((source, writer(target)))


def catalog() -> dict[str, Any]:
    m = matrix()
    platforms = []
    for tid, (key, name) in TOOL_IDS.items():
        r, w = m["read"].get(key), m["write"].get(key)
        if not r and not w:
            continue
        platforms.append({
            "id": tid, "key": key, "name": name, "display": (r or w)["display"],
            "read": bool(r), "write": bool(w), "reads": r and r.get("reads"), "writes": w and w.get("writes"),
            "readiness": w and w.get("readiness"),
            "assessment": bool(r and r.get("assessment")), "extractToWarehouse": bool(r and r.get("extract_to_warehouse")),
        })
    order = lambda kv: (kv[0][0], MATURITY_ORDER.index(kv[1]["maturity"]), kv[0][1])  # noqa: E731
    return {
        "architecture": m.get("architecture"),
        "platforms": platforms,
        "sources": [p["id"] for p in platforms if p["read"]],
        "targets": [p["id"] for p in platforms if p["write"]],
        "pairs": [{k: v for k, v in r.items() if k not in ("readKey", "writeKey")} for _, r in sorted(routes().items(), key=order)],
        "stages": STAGES,
    }
