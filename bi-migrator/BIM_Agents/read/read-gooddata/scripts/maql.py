#!/usr/bin/env python3
"""maql.py — MAQL → Sigma formula translator.

Scoped to the constructs the converter handles cleanly; everything else is
returned as UNHANDLED with the raw MAQL (flag, never fake). The hard MAQL
surface — BY / WITHIN / BY ALL context and FOR time transforms — is detected and
flagged here, to be measured by gap-scout, not silently mis-translated.

translate(maql, syms) -> {"ok": bool, "formula": str|None, "reason": str|None}
  syms = {"fact": {id: "Display Name"}, "attribute": {id:.}, "metric": {id:.}}
"""
import re, os, sys

# ── documentation-grounded aggregation catalog (SINGLE SOURCE OF TRUTH) ──────
# The MAQL scalar aggregate map is loaded from refs/catalogs/aggregation.json — the
# SAME catalog build_workbook.py loads, so the two copies of this map can never drift
# ([bead]). Keys upper-cased to match the (SUM|AVG|MIN|MAX|MEDIAN) regex;
# COUNT is carried for coverage but resolved compositionally in count_attr (COUNT of
# an attribute -> CountDistinct). Loader: shared/lib/coverage_catalog.py.
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "lib"))
import coverage_catalog as _cc  # noqa: E402
_AGG_CAT = _cc.load(_cc.default_catalog_dir(__file__), "aggregation")
AGG = {r["source"].upper(): r["sigma"] for r in _AGG_CAT.rows if r.get("sigma")}
# Hard MAQL surface, categorized so flags are actionable (not just "unsupported").
# These are workbook-level constructs, NOT data-model metrics — they route to the
# workbook builder, not the DM. category drives gap-scout / assessment reporting.
# Cited: refs/maql-mapping.md + GoodData MAQL docs (context keywords + FOR time).
TIME_KW = ["FOR PREVIOUS", "FOR NEXT", "FOR "]      # -> Sigma DateLookback in a date-grouped element
CONTEXT_KW = ["BY ALL", "WITHIN", " BY "]            # -> Sigma grouping / Level-scoped aggregate
# MAQL scalar functions with a same-arity Sigma function (case-insensitive rename).
SCALAR_FN = {"IFNULL": "Coalesce", "ABS": "Abs", "ROUND": "Round", "FLOOR": "Floor",
             "CEILING": "Ceiling", "TRUNC": "Trunc", "SQRT": "Sqrt", "EXP": "Exp", "LN": "Ln",
             "LOG": "Log", "POWER": "Power", "SIGN": "Sign", "GREATEST": "Greatest", "LEAST": "Least"}
# MAQL running / ranking / statistical functions: they need an ordered, grouped
# workbook element (Sigma window functions), never a context-free DM metric.
WINDOW_FN = {"RUNSUM", "RUNAVG", "RUNMIN", "RUNMAX", "RUNCOUNT", "RUNVAR", "RUNSTDEV", "RANK",
             "PERCENTILE", "CORREL", "COVAR", "COVARP", "RSQ", "SLOPE", "INTERCEPT", "FORECAST",
             "TOP", "BOTTOM", "PREVIOUS", "NEXT", "THIS"}
_AGG_NAMES = {"SUM", "AVG", "MIN", "MAX", "MEDIAN", "COUNT"}


def _ref(syms, kind, gid):
    name = syms.get(kind, {}).get(gid)
    return f"[{name}]" if name else None


def _predicate(c):
    """MAQL WHERE predicate syntax -> Sigma boolean syntax: `x IN (a, b)` -> In(x, a, b),
    `NOT IN` -> Not(In()), IS [NOT] NULL -> IsNull()/IsNotNull(), `<>` -> `!=`,
    AND/OR/NOT keywords lower-cased (Sigma infix logical operators)."""
    c = re.sub(r"(\[[^\]]+\])\s+NOT\s+IN\s*\(([^()]*)\)", r"Not(In(\1, \2))", c, flags=re.I)
    c = re.sub(r"(\[[^\]]+\])\s+IN\s*\(([^()]*)\)", r"In(\1, \2)", c, flags=re.I)
    c = re.sub(r"(\[[^\]]+\])\s+IS\s+NOT\s+NULL\b", r"IsNotNull(\1)", c, flags=re.I)
    c = re.sub(r"(\[[^\]]+\])\s+IS\s+NULL\b", r"IsNull(\1)", c, flags=re.I)
    c = c.replace("<>", "!=")
    c = re.sub(r"\b(AND|OR|NOT)\b", lambda m: m.group(1).lower(), c, flags=re.I)
    return c


def _check_functions(body):
    """Return (category, reason) for a function the translator cannot honour, else None."""
    for fn in re.findall(r"\b([A-Za-z_]+)\s*\(", body):
        up = fn.upper()
        if up in _AGG_NAMES or up in SCALAR_FN or up in ("IN", "NOT"):
            continue
        if up in WINDOW_FN:
            return ("WINDOW", f"'{up}' is a running/ranking function → Sigma window function in a "
                              "sorted, grouped workbook element (workbook-level, not a DM metric)")
        return ("UNHANDLED", f"MAQL function '{up}' has no Sigma mapping")
    if re.search(r"\b(CASE|WHEN|IF)\b", body, re.I):
        return ("UNHANDLED", "MAQL CASE/IF expression is not translated")
    return None


def translate(maql, syms):
    src = " ".join(maql.split())
    body = re.sub(r"^\s*SELECT\s+", "", src, flags=re.I).strip()

    up = body.upper()
    for kw in TIME_KW:
        if kw in up:
            return {"ok": False, "formula": None, "category": "TIME_INTEL",
                    "reason": f"time transform '{kw.strip()}' → Sigma DateLookback in a date-grouped workbook element (workbook-level, not a DM metric)"}
    for kw in CONTEXT_KW:
        if kw in up:
            return {"ok": False, "formula": None, "category": "CONTEXT",
                    "reason": f"context aggregation '{kw.strip()}' → Sigma workbook grouping / Level-scoped aggregate (workbook-level, not a DM metric)"}

    bad = _check_functions(body)
    if bad:
        return {"ok": False, "formula": None, "category": bad[0], "reason": bad[1]}

    # WHERE filter -> conditional aggregate (SumIf/AvgIf/.../CountDistinctIf).
    # Split off the WHERE clause and translate the predicate; aggregates below
    # then emit their *If variants. MEDIAN+WHERE has no Sigma *If → unhandled.
    cond = None
    parts = re.split(r"\sWHERE\s", body, maxsplit=1, flags=re.I)
    if len(parts) == 2:
        body, where = parts[0].strip(), parts[1].strip()
        c = re.sub(r"\{label/([^.}]+)\.[^}]+\}", lambda m: _ref(syms, "attribute", m.group(1)) or m.group(0), where)
        c = re.sub(r"\{label/([^}]+)\}", lambda m: _ref(syms, "attribute", m.group(1)) or m.group(0), c)
        c = re.sub(r"\{attribute/([^}]+)\}", lambda m: _ref(syms, "attribute", m.group(1)) or m.group(0), c)
        # a WHERE on a fact ({fact/net_revenue} > 500) is a row predicate too
        c = re.sub(r"\{fact/([^}]+)\}", lambda m: _ref(syms, "fact", m.group(1)) or m.group(0), c)
        if re.search(r"\{[^}]+\}", c):
            return {"ok": False, "formula": None, "category": "UNHANDLED",
                    "reason": f"WHERE predicate has an unresolved reference: {where[:60]}"}
        cond = _predicate(c.strip())
        if re.search(r"\bMEDIAN\b", body, re.I):
            return {"ok": False, "formula": None, "category": "UNHANDLED",
                    "reason": "MEDIAN with WHERE has no Sigma conditional-aggregate equivalent"}

    out = body
    # same-arity scalar functions (IFNULL -> Coalesce, ...)
    out = re.sub(r"\b([A-Za-z_]+)\s*\(",
                 lambda m: (SCALAR_FN.get(m.group(1).upper(), m.group(1))) + "(", out)
    # COUNT({attribute/x}) -> CountDistinct([Name]) (GoodData COUNT of an attribute = distinct)
    def count_attr(m):
        r = _ref(syms, "attribute", m.group(1))
        if not r: return m.group(0)
        return f"CountDistinctIf({r}, {cond})" if cond else f"CountDistinct({r})"
    out = re.sub(r"COUNT\(\s*\{attribute/([^}]+)\}\s*\)", count_attr, out, flags=re.I)

    # AGG({fact/x}) and AGG(<expr of facts>) -> Sigma agg (conditional when WHERE present)
    def agg_fact(m):
        fn = AGG[m.group(1).upper()]
        inner = m.group(2)
        return f"{fn}If({inner}, {cond})" if cond else f"{fn}({inner})"
    # first resolve fact refs to column names inside any expression
    def fact_ref(m):
        r = _ref(syms, "fact", m.group(1))
        return r if r else m.group(0)
    out = re.sub(r"\{fact/([^}]+)\}", fact_ref, out)
    out = re.sub(r"(SUM|AVG|MIN|MAX|MEDIAN)\(([^()]*)\)", agg_fact, out, flags=re.I)

    # metric refs -> reference other DM metrics by name
    def metric_ref(m):
        r = _ref(syms, "metric", m.group(1))
        return r if r else m.group(0)
    out = re.sub(r"\{metric/([^}]+)\}", metric_ref, out)

    # leftover unresolved object refs => unhandled
    leftover = re.search(r"\{(fact|attribute|metric|label)/([^}]+)\}", out)
    if leftover:
        return {"ok": False, "formula": None, "category": "UNHANDLED",
                "reason": f"unresolved MAQL reference {leftover.group(0)}"}

    return {"ok": True, "formula": out.strip(), "category": "AUTO", "reason": None}


if __name__ == "__main__":
    syms = {"fact": {"net_revenue": "Net Revenue", "net_profit": "Net Profit"},
            "attribute": {"order_id": "Order Id", "region": "Region"},
            "metric": {"m_net_revenue": "Net Revenue", "m_order_count": "Order Count"}}
    for q in ["SELECT SUM({fact/net_revenue})",
              "SELECT COUNT({attribute/order_id})",
              "SELECT {metric/m_net_revenue} / {metric/m_order_count}",
              "SELECT {metric/m_net_revenue} / (SELECT {metric/m_net_revenue} BY ALL {attribute/region})"]:
        print(q, "->", translate(q, syms))
