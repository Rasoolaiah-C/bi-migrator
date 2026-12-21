"""The source's own data, when the uploaded file carries it, for every connector that has some.

ATA reads the data a packed source file holds instead of asking for it: a Qlik .qvf holds the data of
Qlik's last reload (rebuilt as files by qvfdata.mjs). A Tableau .twbx packages the text and Excel files
its data sources read (bim_mcp.read.uploads gathers them in packaged-data/). Either way:

  - the files are copied to the migration's data folder (Documents/BI Migrator data/<name>), and the
    report reads them there, also after it's downloaded (the BI summary and build agents are told so;
    the compiled Qlik route passes --data-folder itself);
  - Validation computes the number checks from them (datacheck).

Other connectors' uploads hold definitions only (TML, LookML, JSON exports, a .pbit template); their
data stays in the warehouse the report already reads, as in ATA.
"""

from __future__ import annotations

import shutil
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from bim_mcp.read import uploads

from ..core.common import data_folder_for
from . import compiled
from .agent import StageContext


@dataclass(frozen=True)
class SourceData:
    folder: Path
    #: the packed file it came from: ".qvf" or ".twbx"
    kind: str
    #: plain English, e.g. "the data stored in the .qvf"
    label: str


def find(ctx: StageContext) -> SourceData | None:
    q = compiled.qvf_data(ctx)
    if q:
        return SourceData(q, ".qvf", "the data stored in the .qvf")
    if ctx.source == "tb":
        t = uploads.packaged_data(ctx.input_dir)
        if t:
            return SourceData(t, ".twbx", "the data packaged in the .twbx")
    return None


def publish(ctx: StageContext) -> Path | None:
    """Copies the source data to the migration's data folder; returns that folder (None when there's none)."""
    src = find(ctx)
    if not src:
        return None
    dest = data_folder_for(ctx.job_name, ctx.job_id)
    dest.mkdir(parents=True, exist_ok=True)
    for f in src.folder.iterdir():
        if f.is_file():
            shutil.copy2(f, dest / f.name)
    return dest


def before_stage(ctx: StageContext, emit: Any) -> None:
    """For the agent route's summary and build stages: the data folder ready, and said once."""
    if ctx.stage not in ("BI summary", "Semantic model") or ctx.role not in ("summarize", "write", "read"):
        return
    src = find(ctx)
    if not src or src.kind == ".qvf":  # the compiled route publishes the .qvf's data itself
        return
    dest = publish(ctx)
    if dest and ctx.stage == "BI summary":
        emit("system", f"The report will read {src.label}, copied to {dest}.", None)


def prompt_lines(ctx: StageContext) -> list[str]:
    src = find(ctx)
    if not src or ctx.role not in ("summarize", "write"):
        return []
    dest = data_folder_for(ctx.job_name, ctx.job_id)
    return [f"- {src.label[0].upper() + src.label[1:]} is copied to {dest} ({', '.join(sorted(f.name for f in src.folder.iterdir() if f.is_file())[:12])}). "
            "Every table that reads one of these files reads it from that folder: record the folder as the data source's `path` "
            "and the file name as the table's `physical.table`, and build the file connection to it, so the report shows the "
            "same data as the source without asking for it."]
