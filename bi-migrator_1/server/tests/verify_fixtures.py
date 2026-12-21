"""A migration run folder shaped by BIM_Agents' contracts: Read → BI Summary → Write (Power BI)."""

from __future__ import annotations

import json
from pathlib import Path

TARGET = "powerbi"

EXTRACT = {
    "extract_version": "1.0",
    "source": {"tool": "qlik", "object_type": "app", "object_id": "sales", "object_name": "Sales Analysis",
               "extracted_at": "2026-11-27T09:00:00Z", "reader": "read-qlik"},
    "connections": [{"id": "dw", "type": "sqlserver", "database": "SalesDW", "schema": "dbo"}],
    "tables": [
        {"id": "Sales", "name": "Sales", "connection": "dw", "physical": {"database": "SalesDW", "schema": "dbo", "table": "FactSales"},
         "columns": [{"name": "Amount", "type": "number"}, {"name": "Region", "type": "text"}, {"name": "OrderDate", "type": "date"}]},
    ],
    "relationships": [],
    "calculations": [
        {"id": "m-total", "name": "Total Sales", "kind": "measure", "expression": "Sum(Amount)", "language": "qlik-expr"},
        {"id": "m-ytd", "name": "Sales YTD", "kind": "measure", "expression": "Sum({<Year={$(=Max(Year))}>} Amount)", "language": "qlik-expr"},
    ],
    "pages": [{"id": "sheet-overview", "name": "Overview", "visuals": [
        {"id": "kpi-total", "title": "Total sales", "native_type": "kpi"},
        {"id": "bar-region", "title": "Sales by region", "native_type": "barchart"},
        {"id": "waterfall-1", "title": "Bridge", "native_type": "waterfallchart"},
    ]}],
    "security": [{"native": "Section Access: REGION"}],
    "unsupported": [{"item": "section-access", "reason": "Section access is read as text only."}],
}

GAPS = [
    {"item": "waterfall-1", "english": "The waterfall bridge has no neutral equivalent; shown as a table.", "severity": "degraded",
     "suggestion": "Rebuild as a waterfall by hand."},
    {"item": "section-access", "english": "Row-level security (section access on REGION) isn’t carried over.", "severity": "degraded",
     "suggestion": "Recreate as a security role."},
]

SUMMARY = {
    "summary_version": "1.0",
    "source": {"tool": "qlik", "object_type": "app", "object_name": "Sales Analysis", "extract": "01-read/source-extract.json"},
    "purpose": {"english": "Sales by region for the sales team.", "audience": "Sales managers"},
    "data_sources": [{"id": "dw", "type": "sqlserver", "database": "SalesDW", "schema": "dbo"}],
    "tables": [{"id": "Sales", "name": "Sales", "english": "Order lines.", "grain": "one row per order line",
                "physical": {"database": "SalesDW", "schema": "dbo", "table": "FactSales"}, "source_ref": "Sales",
                "columns": [{"name": "Amount", "type": "number", "role": "measure_base"}, {"name": "Region", "type": "text", "role": "dimension"},
                            {"name": "OrderDate", "type": "date", "role": "date"}]}],
    "relationships": [],
    "calculated_fields": [],
    "metrics": [
        {"id": "total_sales", "name": "Total Sales", "english": "Sum of order amounts.", "formula": "SUM(${Sales.Amount})",
         "confidence": "exact", "source_ref": "m-total", "source_expression": "Sum(Amount)", "source_language": "qlik-expr"},
        {"id": "sales_ytd", "name": "Sales YTD", "english": "Sales in the latest year so far.", "formula": "SUM(${Sales.Amount})",
         "time_intelligence": {"type": "ytd", "date": "Sales.OrderDate"}, "confidence": "interpreted",
         "notes": "Assumes the latest year in the data is the current year.",
         "source_ref": "m-ytd", "source_expression": "Sum({<Year={$(=Max(Year))}>} Amount)", "source_language": "qlik-expr"},
    ],
    "pages": [{"id": "overview", "name": "Overview", "english": "Headline sales and the regional split.", "source_ref": "sheet-overview", "visuals": [
        {"id": "kpi_total", "title": "Total sales", "kind": "kpi", "english": "Total sales.", "fields": {"values": ["metric:Total Sales"]},
         "source_ref": "kpi-total", "position": {"col": 0, "row": 0, "width": 4, "height": 3}},
        {"id": "bar_region", "title": "Sales by region", "kind": "bar", "english": "Sales by region, largest first.",
         "fields": {"x": ["Sales.Region"], "values": ["metric:Total Sales"]}, "source_ref": "bar-region",
         "position": {"col": 4, "row": 0, "width": 8, "height": 6}},
    ]}],
    "parity_checks": [
        {"id": "pc_total", "english": "Total sales over everything.", "metric": "Total Sales", "source_ref": "kpi-total"},
        {"id": "pc_region", "english": "Total sales by region.", "metric": "Total Sales", "by": ["Sales.Region"], "source_ref": "bar-region"},
    ],
    "gaps": GAPS,
    "open_questions": [],
}


def write_read(work: Path, extract: dict | None = None) -> None:
    d = work / "01-read"
    (d / "native").mkdir(parents=True, exist_ok=True)
    (d / "source-extract.json").write_text(json.dumps(extract or EXTRACT), encoding="utf-8")
    (d / "read-notes.md").write_text("# Read notes\nRead the uploaded export with read-qlik.\n", encoding="utf-8")


def write_summary(work: Path, summary: dict | None = None) -> None:
    d = work / "02-summary"
    d.mkdir(parents=True, exist_ok=True)
    (d / "bi-summary.json").write_text(json.dumps(summary or SUMMARY), encoding="utf-8")
    (d / "bi-summary.md").write_text("# Sales Analysis\n", encoding="utf-8")
    (d / "review.md").write_text("# Review\n\n- **Status:** waiting for review\n", encoding="utf-8")


def write_build(work: Path, target: str = TARGET) -> None:
    d = work / f"03-write-{target}"
    (d / "build" / "Sales.SemanticModel").mkdir(parents=True, exist_ok=True)
    (d / "build" / "Sales.pbip").write_text("{}", encoding="utf-8")
    ids = ["Sales", "total_sales", "sales_ytd", "kpi_total", "bar_region"]
    (d / "build-plan.md").write_text("| id | target |\n|---|---|\n" + "".join(f"| {i} | built |\n" for i in ids), encoding="utf-8")


def write_report(work: Path, all_pass: bool = True, target: str = TARGET, parity: list[dict] | None = None) -> None:
    d = work / f"03-write-{target}"
    d.mkdir(parents=True, exist_ok=True)
    items = [{"id": i, "kind": k, "status": "built"} for i, k in
             (("Sales", "table"), ("total_sales", "metric"), ("sales_ytd", "metric"), ("kpi_total", "visual"), ("bar_region", "visual"))]
    if parity is None:
        parity = [{"id": "pc_total", "status": "pass"},
                  {"id": "pc_region", "status": "pass" if all_pass else "fail", "diff": {"West": [81092.77, 76410.25]}}]
    report = {"target": target, "summary": "02-summary/bi-summary.json", "published": None, "items": items, "parity": parity,
              "gaps": [], "next_steps": ["Publish by hand."]}
    (d / "write-report.json").write_text(json.dumps(report), encoding="utf-8")
    (d / "write-report.md").write_text("# Write report\n", encoding="utf-8")


def write_all(work: Path, all_pass: bool = True) -> None:
    write_read(work)
    write_summary(work)
    write_build(work)
    write_report(work, all_pass)
