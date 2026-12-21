"""bim-read for Qlik Sense: read an app export, score it, and list what's in it.

`extract()` runs the read-qlik skill's own parsers (qdisc.mjs + qvs.mjs), imported from BIM_Agents
at run time by read_qlik.mjs: nothing is vendored, so editing the skill changes what is read.
`analyse()` turns that into what BI Migrator shows on the Analysis and Scope tabs, using the
skill's complexity rubric (read-qlik/assessment/refs/complexity-scoring.md):

    features are auto / manual / unhandled;  cost = 10·unhandled + 3·manual
    value = 10 × (charts + master measures / 4)   (usage isn't in an export)
    score = value / (1 + cost)
    tag: unhandled ≥ 1 → needs-gap-scout; score ≥ 20 and nothing manual → migrate-first;
         score ≥ 10 → easy-win; else moderate

Reads files only. Never connects to Qlik.
"""

from __future__ import annotations

import json
import re
import shutil
import subprocess
from collections import Counter, OrderedDict
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from ..paths import read_skill

HERE = Path(__file__).resolve().parent / "qlik"
SHIM = HERE / "read_qlik.mjs"
QVF_SHIM = HERE / "qvf_unbuild.mjs"  # ATA's .qvf reader (qvf.mjs, qvfdata.mjs), copied next to it
TARGET_NAMES = {"pb": "Power BI", "tb": "Tableau", "qs": "Amazon QuickSight", "st": "Streamlit", "om": "Omni"}


class ReadError(Exception):
    pass


def looks_like_export(folder: Path) -> bool:
    return any((folder / f).exists() for f in ("corectl.yml", "objects", "charts.json", "layout.json"))


def find_export(root: Path) -> Path | None:
    """The export folder at or (one or two levels) under root, e.g. after unzipping."""
    if looks_like_export(root):
        return root
    for depth in ("*", "*/*"):
        for p in sorted(root.glob(depth)):
            if p.is_dir() and looks_like_export(p):
                return p
    return None


def find_qvfs(root: Path) -> list[Path]:
    """The .qvf files at or (one or two levels) under root."""
    return sorted(p for depth in ("*", "*/*", "*/*/*") for p in root.glob(depth)
                  if p.is_file() and p.suffix.lower() == ".qvf")


def unbuild_qvf(qvf: Path, timeout: int = 120) -> Path:
    """Write a .qvf out as an unbuild folder beside it (same name, no extension), with ATA's reader."""
    node = shutil.which("node")
    if not node:
        raise ReadError("Node.js isn’t installed; the Qlik reader needs it.")
    out_dir = qvf.with_suffix("")
    if out_dir.exists():
        shutil.rmtree(out_dir)
    try:
        out = subprocess.run([node, str(QVF_SHIM), str(qvf), str(out_dir)], capture_output=True, text=True, encoding="utf-8",
                             errors="replace", timeout=timeout, stdin=subprocess.DEVNULL)
    except subprocess.TimeoutExpired:
        raise ReadError(f"Reading {qvf.name} took longer than {timeout} s.") from None
    try:
        data = json.loads(out.stdout or "{}")
    except json.JSONDecodeError:
        raise ReadError((out.stderr or f"the .qvf reader returned no output for {qvf.name}").strip()[:500]) from None
    if "error" in data:
        raise ReadError(f"{qvf.name}: {data['error']}")
    return out_dir


def skill_lib() -> Path | None:
    """The read-qlik skill's parsers in BIM_Agents (read/read-qlik/scripts/lib)."""
    d = read_skill("qlik")
    lib = d / "scripts" / "lib" if d else None
    return lib if lib and (lib / "qdisc.mjs").is_file() and (lib / "qvs.mjs").is_file() else None


def extract(folder: Path, timeout: int = 120) -> dict[str, Any]:
    node = shutil.which("node")
    if not node:
        raise ReadError("Node.js isn’t installed; the Qlik reader needs it.")
    lib = skill_lib()
    if not lib:
        raise ReadError("The read-qlik skill isn’t in BIM_Agents (qdisc.mjs and qvs.mjs not found).")
    try:
        out = subprocess.run([node, str(SHIM), str(folder), str(lib)], capture_output=True, text=True, encoding="utf-8",
                             errors="replace", timeout=timeout, stdin=subprocess.DEVNULL)
    except subprocess.TimeoutExpired:
        raise ReadError(f"Reading the export took longer than {timeout} s.") from None
    try:
        data = json.loads(out.stdout or "{}")
    except json.JSONDecodeError:
        raise ReadError((out.stderr or "the reader returned no output").strip()[:500]) from None
    if "error" in data:
        raise ReadError(data["error"])
    return data


# ---------------------------------------------------------------- rubric

# (label, tier, pattern) — tier: manual (+3) or unhandled (+10)
EXPR_RULES: list[tuple[str, str, re.Pattern[str]]] = [
    ("Set analysis", "manual", re.compile(r"\{\s*[$1]?\s*<", re.I)),
    ("Binning (Class)", "manual", re.compile(r"\bClass\s*\(", re.I)),
    ("TOTAL qualifier", "manual", re.compile(r"\(\s*TOTAL\b", re.I)),
    ("Aggr", "unhandled", re.compile(r"\bAggr\s*\(", re.I)),
    ("Dual", "unhandled", re.compile(r"\bDual\s*\(", re.I)),
    ("Selection functions", "unhandled", re.compile(r"\b(GetSelectedCount|GetFieldSelections|GetCurrentSelections|GetPossibleCount|GetAlternativeCount|GetExcludedCount)\s*\(", re.I)),
    ("Range functions", "unhandled", re.compile(r"\bRange(Sum|Avg|Count|Max|Min|Only|Concat|Fractile|Mode|Stdev|Skew|Kurtosis|NullCount|NumericCount|TextCount|MissingCount|Correl|IRR|NPV|XIRR|XNPV)\s*\(", re.I)),
    ("Inter-record functions", "unhandled", re.compile(r"\b(Above|Below|Before|After|RowNo|ColumnNo|NoOfRows|Top|Bottom|First|Last|Column)\s*\(", re.I)),
    ("Rank", "manual", re.compile(r"\b(Rank|HRank)\s*\(", re.I)),
]
FLAG = {"Set analysis": "SET", "Aggr": "AGGR"}

AUTO_VIZ = {"barchart", "linechart", "combochart", "piechart", "kpi", "table", "pivot-table", "scatterplot", "gauge",
            "text-image", "filterpane", "listbox", "treemap", "auto-chart", "sn-table", "sn-pivot-table"}
MANUAL_VIZ = {
    "mekko": ("Mekko chart", "Stacked column chart · AppSource Marimekko"),
    "funnel": ("Funnel", "Power BI funnel chart"),
    "sankey": ("Sankey", "AppSource “Sankey Chart” · Decomposition tree"),
    "map": ("Map", "Azure Map with geocoded locations · Filled map"),
    "boxplot": ("Box plot", "AppSource box and whisker chart"),
    "waterfallchart": ("Waterfall", "Power BI waterfall chart"),
    "distributionplot": ("Distribution plot", "Scatter chart with a jitter column"),
    "histogram": ("Histogram", "Column chart over a binned field (DAX bins or Power Query groups)"),
    "bulletchart": ("Bullet chart", "AppSource bullet chart · KPI with target"),
    "container": ("Container", "Bookmarks with a button navigator"),
    "action-button": ("Button", "Power BI button with a bookmark or page navigation"),
}
SKIP_VIZ = {"singlepublic", "sheet", "story", "bookmark"}


def _classify_expr(expr: str) -> list[tuple[str, str]]:
    return [(label, tier) for label, tier, rx in EXPR_RULES if expr and rx.search(expr)]


def _sheet_of(ir: dict[str, Any]) -> dict[str, str]:
    """object id → sheet title (cells on the sheet, and the children of filter panes on it)."""
    out: dict[str, str] = {}
    for s in ir.get("sheets", []):
        for c in s.get("cells", []):
            out[c["objectId"]] = s["title"]
            for ch in (ir["objects"].get(c["objectId"]) or {}).get("children") or []:
                out[ch] = s["title"]
    return out


def _src_label(src: dict[str, Any]) -> str:
    k = src.get("kind")
    if k == "sql":
        where = ".".join(x for x in (src.get("database"), src.get("schema"), src.get("table")) if x)
        return f"SQL · {src.get('connection') or 'database'}{(' · ' + where) if where else ' · custom query'}"
    if k in ("qvd", "qvx", "csv", "excel"):
        return f"{k.upper() if k != 'excel' else 'Excel'} · {src.get('path')}"
    if k == "resident":
        return f"Resident · {src.get('from')}"
    if k == "inline":
        return "Inline data in the script"
    if k == "autogenerate":
        return "Generated in the script"
    return f"Not supported · {src.get('detail') or k}"


def analyse(data: dict[str, Any], target: str = "pb", read_from: str = "App export") -> dict[str, Any]:
    ir, s = data["ir"], data["script"]
    to = TARGET_NAMES.get(target, "the target")
    objects = {k: o for k, o in ir.get("objects", {}).items() if o.get("vizType") not in SKIP_VIZ}
    sheet_of = _sheet_of(ir)
    counts: Counter[tuple[str, str]] = Counter()

    # Master measures
    measures = []
    for i, m in enumerate(ir.get("masterMeasures", []), 1):
        found = _classify_expr(m.get("expr", ""))
        for c in found:
            counts[c] += 1
        flags = sorted({FLAG[label] for label, _ in found if label in FLAG})
        manual = "; ".join(f"{label} has no direct {to} equivalent" for label, tier in found if tier == "unhandled") or None
        measures.append({"id": f"ms:{m.get('id') or i}", "cat": "Master measures", "name": m.get("title") or f"Measure {i}",
                         "detail": m.get("expr", ""), **({"flags": flags} if flags else {}), **({"manual": manual} if manual else {})})

    # Visuals
    visuals, no_eq = [], []
    unmapped_n, unmapped_objs = 0, []
    for oid, o in objects.items():
        viz = o.get("vizType") or "object"
        flags: set[str] = set()
        notes: list[str] = []
        for m in o.get("measures", []):
            if m.get("master"):
                continue  # counted with the master measure
            for label, tier in _classify_expr(m.get("expr", "")):
                counts[(label, tier)] += 1
                if label in FLAG:
                    flags.add(FLAG[label])
                if tier == "unhandled":
                    notes.append(f"{label} in “{m.get('label') or m.get('expr')}”")
        if viz in MANUAL_VIZ:
            counts[("Visuals to recreate", "manual")] += 1
            name, options = MANUAL_VIZ[viz]
            if viz == "map":
                flags.add("MAP")
            no_eq.append({"name": o.get("title") or oid, "kind": name, "why": f"No built-in {to} visual matches a Qlik {name.lower()} exactly.", "options": options})
            notes.append(f"{name}: recreate with the closest {to} visual")
        elif viz not in AUTO_VIZ:
            counts[("Extensions", "unhandled")] += 1
            flags.add("EXTENSION")
            no_eq.append({"name": o.get("title") or oid, "kind": f"Extension · {viz}", "why": "A custom or third-party object with no built-in equivalent.", "options": "Rebuild with a native visual · AppSource custom visual"})
            notes.append(f"extension “{viz}”")
        if o.get("unmapped"):
            unmapped_n += len(o["unmapped"])
            unmapped_objs.append(o.get("title") or oid)
        title = o.get("title") or (o.get("listbox") or {}).get("label") or oid
        detail = viz + (f" · {len(o.get('dims', []))} dim, {len(o.get('measures', []))} measure" if o.get("dims") or o.get("measures") else "")
        visuals.append({"id": f"obj:{oid}", "cat": "Visuals", "sheet": sheet_of.get(oid, "Not on a sheet"), "name": title, "detail": detail,
                        **({"flags": sorted(flags)} if flags else {}), **({"manual": "; ".join(notes)} if notes else {})})

    section_access = bool(s.get("sectionAccess") or ir.get("sectionAccess"))
    if section_access:
        counts[("Section access", "manual")] += 1
    for g in s.get("gaps", []):
        counts[("Load script gaps", "manual")] += 1

    # Score (rubric)
    manual = sum(n for (_, tier), n in counts.items() if tier == "manual")
    unhandled = sum(n for (_, tier), n in counts.items() if tier == "unhandled")
    charts = sum(1 for o in objects.values() if o.get("measures"))
    auto = sum(1 for m in measures if "flags" not in m and "manual" not in m) + sum(1 for v in visuals if "manual" not in v)
    cost = 10 * unhandled + 3 * manual
    value = 10 * (charts + len(measures) / 4)
    score = value / (1 + cost)
    tag = ("needs-gap-scout" if unhandled else "migrate-first" if score >= 20 and not manual
           else "easy-win" if score >= 10 else "moderate")
    drivers = sorted(
        ({"l": label, "pts": n * (10 if tier == "unhandled" else 3), "n": n, "tier": tier} for (label, tier), n in counts.items()),
        key=lambda d: -d["pts"],
    )
    level = "Low" if cost < 20 else "Medium" if cost < 80 else "High"

    # Tables, fields, variables
    tables, table_items = [], []
    live_tables = [t for t in s.get("tables", []) if not t.get("dropped")]
    for i, t in enumerate(live_tables, 1):
        src = " + ".join(dict.fromkeys(_src_label(x) for x in t.get("sources", [])))
        rows = ir.get("tableRows", {}).get(t["name"])
        fields = len(t.get("fields", [])) or len(ir.get("tableFields", {}).get(t["name"], []))
        tables.append({"name": t["name"], "source": src, "fields": fields, "rows": f"{rows:,}" if isinstance(rows, int) and rows else "—"})
        table_items.append({"id": f"tb:{t['name']}", "cat": "Tables", "name": t["name"], "detail": src})
    variables = [{"name": k, "def": v.get("value", ""), "where": "Load script"} for k, v in (s.get("variables") or {}).items()]
    variables += [{"name": k, "def": v.get("value", ""), "where": "The app"} for k, v in (ir.get("variables") or {}).items() if k not in (s.get("variables") or {})]
    script = ir.get("script") or ""
    script_lines = script.count("\n") + 1 if script else 0
    tabs = len(re.findall(r"^///\$tab ", script, re.M)) or (1 if script else 0)

    # Pre-checks
    checks: list[dict[str, str]] = []
    if section_access:
        checks.append({"check": "Section access", "state": "warn", "detail": f"The script has a Section Access part (row-level security). {to} needs RLS roles instead.",
                       "todo": "It is rebuilt by hand and listed as a gap to sign off. Never drop it silently."})
    for g in s.get("gaps", []):
        checks.append({"check": "Load script", "state": "warn", "detail": g.get("detail", ""), "todo": "Listed as a gap; rebuild it in Power Query or the warehouse."})
    if s.get("warnings"):
        checks.append({"check": "Load script", "state": "pass", "detail": "; ".join(s["warnings"])[:400], "todo": ""})
    if unmapped_n:
        checks.append({"check": "Chart settings", "state": "warn", "detail": f"{unmapped_n} chart setting(s) have no {to} mapping yet, in {', '.join(unmapped_objs[:4])}{'…' if len(unmapped_objs) > 4 else ''}.",
                       "todo": "Each is reported during conversion so nothing visible is dropped silently."})
    if ir.get("format") == "unbuild":
        checks.append({"check": "Row counts", "state": "warn", "detail": "An unbuild export has no data, so row counts are unknown.", "todo": "Number checks in Validation compare the real data."})
    conns = ir.get("connections") or {}
    # CONNECT statements, plus the lib://<connection>/ folders file loads read from
    used = list(dict.fromkeys([*(s.get("connections") or []),
                               *(src["connection"] for t in s.get("tables", []) for src in t.get("sources", []) if src.get("connection"))]))
    missing = [c for c in used if c not in conns]
    if missing:
        checks.append({"check": "Data connections", "state": "warn", "detail": f"The script uses {', '.join(missing)}, which the export doesn’t describe.",
                       "todo": f"Add them in Connections so {to} reads the same database."})
    elif used:
        checks.append({"check": "Data connections", "state": "pass", "detail": f"{len(used)} used by the script, all described in the export (connection strings are redacted).", "todo": ""})
    n_expr = len(measures) + sum(len(o.get("measures", [])) for o in objects.values())
    checks.append({"check": "Expressions", "state": "pass" if not unhandled else "warn",
                   "detail": f"{n_expr} expressions read; {unhandled} use features with no direct {to} equivalent." if unhandled else f"All {n_expr} expressions read; none needs a feature {to} lacks.",
                   "todo": "Review them at the Semantic model gate." if unhandled else ""})

    sheet_items = [{"id": f"sheet:{sh['id']}", "cat": "Sheets", "name": sh["title"], "detail": f"{len(sh.get('cells', []))} objects"} for sh in ir.get("sheets", [])]
    scope = table_items + measures + sheet_items + visuals
    if section_access:
        scope.append({"id": "sec:section-access", "cat": "Security", "name": "Section access", "detail": "Row-level security in the load script",
                      "manual": f"Rebuild as {to} RLS roles"})

    inventory = [
        {"l": "Sheets", "n": len(ir.get("sheets", []))},
        {"l": "Objects", "n": len(objects)},
        {"l": "Tables", "n": len(tables)},
        {"l": "Fields", "n": sum(t["fields"] for t in tables)},
        {"l": "Master measures", "n": len(measures)},
        {"l": "Master dimensions", "n": len(ir.get("masterDims", []))},
        {"l": "Variables", "n": len(variables)},
        {"l": "Data connections", "n": len(conns) or len(used)},
    ]
    return {
        "source": "qlik", "app": ir.get("appName") or "Qlik app", "format": ir.get("format"),
        "readAt": datetime.now(UTC).isoformat().replace("+00:00", "Z"),
        "inventory": inventory,
        "complexity": {"level": level, "score": min(100, cost), "cost": cost, "value": round(value, 1), "rank": round(score, 2), "tag": tag,
                       "buckets": {"auto": auto, "manual": manual, "unhandled": unhandled}, "drivers": drivers},
        "facts": [
            {"k": "Read from", "v": read_from},
            {"k": "Export type", "v": "qlik / corectl unbuild" if ir.get("format") == "unbuild" else "ATA discovery folder"},
            {"k": "Reader", "v": "bim-read · read-qlik qdisc.mjs + qvs.mjs", "mono": True},
            {"k": "Load script", "v": f"{script_lines:,} lines, {tabs} section{'s' if tabs != 1 else ''}"},
        ],
        "preChecks": checks,
        "noEquivalent": no_eq,
        "tables": tables,
        "measures": measures,
        "variables": variables,
        "script": script[:200_000],
        "scriptLines": script_lines,
        "connections": [{"name": k, "type": v.get("type", "")} for k, v in conns.items()],
        "scopeItems": scope,
        "scopeCategories": [c for c in OrderedDict.fromkeys(i["cat"] for i in scope)],
    }
