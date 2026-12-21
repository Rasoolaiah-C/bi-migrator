"""Validation from a .qvf: the offline project check and number checks against the data stored in the .qvf."""

from __future__ import annotations

import json
import shutil
from pathlib import Path
from types import SimpleNamespace

import pytest

from bim.pipeline import datacheck
from bim.core.settings import Settings
from bim_mcp.verify import core as verify

pytestmark = pytest.mark.skipif(not shutil.which("node"), reason="Node.js not installed")

CSV = "Region,Sales,Order Date\nWest,100.5,2020-01-05\nWest,200,2021-03-01\nEast,50,2020-07-09\nEast,,2021-11-30\n"
T = "Orders"


def model(data: Path, sales_dax: str = "SUM('Orders'[Sales])") -> dict:
    m = [
        "let",
        f'    Source = Csv.Document(File.Contents("{(data / "orders.csv").as_posix()}"), [Delimiter = ",", Encoding = 65001, QuoteStyle = QuoteStyle.Csv]),',
        "    Data = Table.PromoteHeaders(Source, [PromoteAllScalars = true]),",
        '    Typed = Table.TransformColumnTypes(Data, {{"Sales", type number}, {"Order Date", type datetime}}, "en-US")',
        "in",
        "    Typed",
    ]
    return {"model": {"tables": [{
        "name": T,
        "columns": [
            {"name": "Region", "sourceColumn": "Region", "dataType": "string"},
            {"name": "Sales", "sourceColumn": "Sales", "dataType": "double"},
            {"name": "Order Date (source)", "sourceColumn": "Order Date", "dataType": "dateTime"},
            {"name": "Order Date", "type": "calculated", "expression": "'Orders'[Order Date (source)]"},
            {"name": "Order Date Year", "type": "calculated",
             "expression": "IF((ISBLANK('Orders'[Order Date])), BLANK(), YEAR('Orders'[Order Date]))"},
        ],
        "measures": [
            {"name": "Sum of Sales", "expression": sales_dax},
            {"name": "Margin", "expression": "DIVIDE(SUM('Orders'[Sales]), 2)"},
        ],
        "partitions": [{"name": T, "mode": "import", "source": {"type": "m", "expression": m}}],
    }]}}


SUMMARY = {
    "data_sources": [{"id": "ds-1", "type": "textscan", "connection": {"class": "textscan", "delimiter": ",", "encoding": 65001}}],
    "tables": [{"name": T, "data_source": "ds-1", "physical": {"table": "orders.csv"}, "columns": [
        {"name": "Region", "physical_name": "Region"}, {"name": "Sales", "physical_name": "Sales"},
        {"name": "Order Date (source)", "physical_name": "Order Date"}]}],
    "calculated_fields": [
        {"name": "Order Date", "table": T, "formula": "${Orders.Order Date (source)}"},
        {"name": "Order Date Year", "table": T,
         "formula": "CASE WHEN (${Orders.Order Date} IS NULL) THEN NULL ELSE YEAR(${Orders.Order Date}) END"},
    ],
    "metrics": [{"name": "Sum of Sales", "formula": "SUM(${Orders.Sales})"},
                {"name": "Margin", "formula": "SUM(${Orders.Sales}) / 2"}],
    "parity_checks": [
        {"id": "pc-total", "metric": "Sum of Sales", "by": [], "english": "Sum of Sales in total."},
        {"id": "pc-region", "metric": "Sum of Sales", "by": ["Orders.Region"], "english": "Sum of Sales by Region."},
        {"id": "pc-year", "metric": "Sum of Sales", "by": ["Orders.Order Date Year"], "english": "Sum of Sales by year."},
        {"id": "pc-margin", "metric": "Margin", "by": [], "english": "Margin."},
    ],
}


def setup(tmp: Path, sales_dax: str = "SUM('Orders'[Sales])") -> SimpleNamespace:
    """A run folder as BI Migrator lays it out: the .qvf's data under the export, the build, the summary."""
    export = tmp / "input" / "App"
    (export / "data").mkdir(parents=True)
    (export / "data" / "orders.csv").write_text(CSV, encoding="utf-8")
    work = tmp / "work"
    sm = work / "03-write-powerbi" / "build" / "App.SemanticModel"
    sm.mkdir(parents=True)
    (sm / "model.bim").write_text(json.dumps(model(export / "data", sales_dax)), encoding="utf-8")
    (work / "02-summary").mkdir(parents=True)
    (work / "02-summary" / "bi-summary.json").write_text(json.dumps(SUMMARY), encoding="utf-8")
    run_dir = tmp / "5-validation-1"
    run_dir.mkdir()
    return SimpleNamespace(stage="Validation", write_key="powerbi", export_dir=export, work_dir=work, run_dir=run_dir,
                           settings=Settings(), source="ql", input_dir=tmp / "input", job_name="App", job_id="JOB-1", role="write")


def offline(ctx: SimpleNamespace) -> dict[str, dict]:
    data = json.loads((ctx.work_dir / "03-write-powerbi" / datacheck.OFFLINE).read_text(encoding="utf-8"))
    return {c["id"]: c for c in data["checks"]}


def test_numbers_are_checked_against_the_qvf_data(tmp_path: Path) -> None:
    ctx = setup(tmp_path)
    assert datacheck.applies(ctx)
    events: list[str] = []
    ok, why = datacheck.run(ctx, lambda kind, text, data: events.append(text))
    assert ok, why
    c = offline(ctx)
    assert c["pc-total"]["status"] == "pass" and c["pc-total"]["expected"] == c["pc-total"]["actual"] == 350.5
    assert c["pc-region"]["status"] == "pass" and c["pc-region"]["expected"] == {"groups": 2, "total": 350.5}
    assert c["pc-year"]["status"] == "pass" and c["pc-year"]["actual"]["groups"] == 2
    # a measure the check can't evaluate offline is left for Power BI Desktop, with the reason
    assert c["pc-margin"]["status"] == "not_run" and "needs" in c["pc-margin"]["note"]
    project = json.loads((ctx.work_dir / "03-write-powerbi" / datacheck.PROJECT).read_text(encoding="utf-8"))
    assert project["ok"] and project["fail"] == 0
    assert any("Number checks from the .qvf data: 3 match, 0 differ, 1 need Power BI Desktop" in e for e in events)


def test_a_wrong_translation_is_caught(tmp_path: Path) -> None:
    ctx = setup(tmp_path, sales_dax="COUNTA('Orders'[Region])")
    ok, _ = datacheck.run(ctx, lambda *a: None)
    c = offline(ctx)
    assert ok and c["pc-total"]["status"] == "fail" and (c["pc-total"]["expected"], c["pc-total"]["actual"]) == (350.5, 4)
    assert c["pc-region"]["diff"]["mismatches"] == 2


def test_results_go_into_the_write_report_and_the_gate(tmp_path: Path) -> None:
    ctx = setup(tmp_path)
    datacheck.run(ctx, lambda *a: None)
    # what the Validation agent wrote, before the results are merged
    out = ctx.work_dir / "03-write-powerbi"
    agent = {"target": "powerbi", "items": [], "parity": [{"id": "pc-total", "status": "not_run", "note": "reading data isn't allowed",
                                                          "target_query": "EVALUATE ROW(...)"}],
             "next_steps": ["Run parity-queries.dax by hand."]}
    (out / "write-report.json").write_text(json.dumps(agent), encoding="utf-8")
    (out / "write-report.md").write_text("# Write report\n", encoding="utf-8")
    (ctx.run_dir / "stage-result.json").write_text(json.dumps({"summary": "Wrote the report.", "stats": {},
                                                               "issues": [{"item": "parity (all)", "problem": "not run"}]}), encoding="utf-8")
    counts = datacheck.merge(ctx)
    assert counts == {"pass": 3, "fail": 0, "not_run": 1}
    report = json.loads((out / "write-report.json").read_text(encoding="utf-8"))
    total = next(p for p in report["parity"] if p["id"] == "pc-total")
    assert total["status"] == "pass" and total["target_query"] == "EVALUATE ROW(...)"  # the agent's query is kept
    assert report["next_steps"] == ["Run parity-queries.dax by hand."]  # one check still needs Desktop
    assert "## Number checks from the .qvf data" in (out / "write-report.md").read_text(encoding="utf-8")
    line = datacheck.update_stage_result(ctx, counts)
    sr = json.loads((ctx.run_dir / "stage-result.json").read_text(encoding="utf-8"))
    assert line.startswith("Number checks from the data stored in the .qvf: 3 match, 0 differ, 1 need")
    assert sr["stats"]["Parity passed"] == 3 and [i["item"] for i in sr["issues"]] == ["pc-margin"]
    # the Parity gate: the check that couldn't run is skipped by default, or held for a sign-off
    assert verify.assert_parity(ctx.work_dir, "powerbi", skip_not_run=True).ok
    assert not verify.assert_parity(ctx.work_dir, "powerbi").ok


def test_tolerance_setting() -> None:
    assert datacheck.tolerance("± 0.5%") == 0.005 and datacheck.tolerance("exact") == 0 and datacheck.tolerance("1 %") == 0.01


def test_no_source_data_project_check_only(tmp_path: Path) -> None:
    """Data in a warehouse (no .qvf or .twbx data): ATA's project check still runs and is listed, never stopping the stage."""
    ctx = setup(tmp_path)
    shutil.rmtree(ctx.export_dir / "data")
    assert datacheck.applies(ctx)
    events: list[str] = []
    ok, why = datacheck.run(ctx, lambda kind, text, data: events.append(text))
    assert ok, why
    project = json.loads((ctx.work_dir / "03-write-powerbi" / datacheck.PROJECT).read_text(encoding="utf-8"))
    assert project["fail"] >= 1  # the model's file isn't on this computer
    assert not (ctx.work_dir / "03-write-powerbi" / datacheck.OFFLINE).exists() and datacheck.merge(ctx) is None
    assert any("not stopping the migration" in e for e in events)


def test_tableau_packaged_data(tmp_path: Path) -> None:
    """A .twbx's packaged files are checked the same way as a .qvf's data."""
    ctx = setup(tmp_path)
    packaged = tmp_path / "input" / "Sales" / "packaged-data"
    packaged.mkdir(parents=True)
    shutil.move(str(ctx.export_dir / "data" / "orders.csv"), packaged / "orders.csv")
    shutil.rmtree(tmp_path / "input" / "App")
    sm = ctx.work_dir / "03-write-powerbi" / "build" / "App.SemanticModel" / "model.bim"
    sm.write_text(json.dumps(model(packaged)), encoding="utf-8")
    ctx.export_dir, ctx.source = None, "tb"
    events: list[str] = []
    ok, why = datacheck.run(ctx, lambda kind, text, data: events.append(text))
    assert ok, why
    c = offline(ctx)
    assert c["pc-total"]["status"] == "pass" and "the .twbx data: the Tableau formula" in c["pc-total"]["note"]
    assert any("Number checks from the .twbx data: 3 match" in e for e in events)
    out = ctx.work_dir / "03-write-powerbi"
    (out / "write-report.json").write_text(json.dumps({"target": "powerbi", "items": [], "parity": []}), encoding="utf-8")
    (out / "write-report.md").write_text("# Write report\n", encoding="utf-8")
    datacheck.merge(ctx)
    assert "| Tableau formula |" in (out / "write-report.md").read_text(encoding="utf-8")
