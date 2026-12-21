"""Uploads for every source tool, taken the way ATA (the Any-to-Any Accelerator) takes them.

ATA/app/lib/converters.mjs lists, per converter, the files an upload may hold (the `accept` lists below
are copied from it), and ATA/app/lib/jobs.mjs unpacks only .zip uploads; packed files are read by
whatever reads the source. Here the agent reads them, so a packed file also gets a readable copy next to
it, the way a Qlik .qvf gets an unbuild folder (qvf.mjs):

  .twbx / .tdsx   unzipped to <name>/ (the .twb or .tds and its Data/ folder). Packaged text and Excel
                  files are also gathered in <name>/packaged-data/: the report reads them, and the
                  Validation stage computes the number checks from them (like the .qvf's data).
                  Extracts (.hyper) need Tableau to read; as ATA says, land them in the warehouse first.
  .pbit           unzipped to <name>/, with DataModelSchema (UTF-16) written out as model.bim and
                  Report/Layout as report-layout.json.
  .pbix           refused with ATA's message: its model is binary.

Only Qlik Sense also has a reader here (core.analyse_input); other uploads are described (files, notes)
and read by the agent in Pre-check.
"""

from __future__ import annotations

import json
import shutil
from pathlib import Path
from typing import Any

from .core import ReadError, unpack_zip

#: ToolId → what an upload may hold (ATA's accept list) and what to tell the reviewer.
UPLOADS: dict[str, dict[str, str]] = {
    "ql": {"accept": ".qvf,.zip", "hint": "the app’s .qvf file, or a .zip of a `qlik app unbuild` or `corectl unbuild` folder"},
    "tb": {"accept": ".twb,.twbx,.tds,.tdsx,.zip", "hint": "a Tableau workbook: a .twb or .twbx file (or a .zip of them)",
           "help": "A .twbx is unpacked here; the data packaged in it (text and Excel files) is what the report reads and what the numbers are checked against."},
    "pb": {"accept": ".pbit,.bim,.json,.zip", "hint": "a Power BI project folder (.pbip, as a .zip), a .pbit template or a model.bim",
           "help": "In Power BI Desktop: File → Save as → Power BI project (.pbip), or File → Export → Power BI template (.pbit). A .pbix can’t be read."},
    "lk": {"accept": ".lkml,.lookml,.zip", "hint": "the LookML project folder (models, views and dashboards), as a .zip"},
    "ts": {"accept": ".tml,.yaml,.yml,.json,.zip", "hint": "exported TML: the model, its tables and the Liveboards"},
    "om": {"accept": ".view,.topic,.yaml,.yml,.json,.zip", "hint": "the Omni model files (views, topics, relationships) and the dashboard export JSON"},
    "md": {"accept": ".json,.csv,.zip", "hint": "the Mode report JSON, and query result CSVs if you have them"},
    "hx": {"accept": ".yaml,.yml,.csv,.zip", "hint": "the Hex project’s YAML export (in Hex: … → Export → YAML)"},
    "mb": {"accept": ".json,.zip", "hint": "database metadata, dashboard and question JSON from the Metabase API"},
    "st": {"accept": ".py,.toml,.zip", "hint": "the Streamlit app folder (as a .zip) or its .py file",
           "help": "The Python is read, never run."},
    "do": {"accept": ".json,.zip", "hint": "a Domo discovery folder (cards, pages, Beast Modes, DataSets) or raw card definitions",
           "help": "DataSets live inside Domo: land them in your warehouse first."},
    "qs": {"accept": ".json,.zip", "hint": "describe-analysis-definition (or dashboard) JSON, plus describe-data-set JSON for each dataset"},
    "ss": {"accept": ".json,.dash,.smodel,.zip", "hint": "the Sisense data model export and the dashboards (with widgets)"},
    "gd": {"accept": ".json,.zip", "hint": "the GoodData declarative workspace layout JSON"},
    "ms": {"accept": ".json,.zip", "hint": "a MicroStrategy bundle.json (dossier, schema and metrics) or a data model definition"},
    "sf": {"accept": ".json,.zip", "hint": "the Spotfire manifest (spotfire-manifest.json) and its source map"},
    "cg": {"accept": ".xml,.json,.zip", "hint": "the Cognos report specification (XML), or a .zip of the export"},
}

DATA_FILES = {".csv", ".txt", ".tsv", ".tab", ".xlsx", ".xls", ".json"}
PACKAGED_DATA = "packaged-data"
NOTES = "upload.json"


def known(tool: str | None) -> bool:
    return tool in UPLOADS


def accepts(tool: str, name: str) -> bool:
    low = name.lower()
    return any(low.endswith(ext) for ext in UPLOADS[tool]["accept"].split(","))


def _files(root: Path) -> list[Path]:
    return sorted(p for p in root.rglob("*") if p.is_file() and "__MACOSX" not in p.parts)


def check(tool: str, root: Path) -> None:
    """Refuses an upload the source's reader can't use, with ATA's wording."""
    files = _files(root)
    names = [p.name.lower() for p in files]
    if tool == "tb" and not any(n.endswith((".twb", ".twbx", ".tds", ".tdsx")) for n in names):
        raise ReadError("Upload a .twb or .twbx file.")
    if tool == "pb":
        model = any(n.endswith((".pbit", ".bim")) or n == "report-bundle.json" for n in names) or \
            any(part.lower().endswith((".semanticmodel", ".report")) for p in files for part in p.relative_to(root).parts[:-1]) or \
            any(n.endswith(".json") for n in names)
        if not model and any(n.endswith(".pbix") for n in names):
            raise ReadError("A .pbix file can’t be read: its model is binary. In Power BI Desktop, save it as a Power BI project "
                            "(.pbip) or export a template (.pbit).")
        if not model:
            raise ReadError("No Power BI model was found in the upload. Upload a PBIP folder, a .pbit or a model.bim.")


def _unpacked(packed: Path) -> Path:
    return packed.with_name(packed.stem)


def _unzip(packed: Path) -> Path:
    out = _unpacked(packed)
    try:
        unpack_zip(packed.read_bytes(), out)
    except ReadError as e:
        raise ReadError(f"{packed.name} couldn’t be unpacked: {e}") from None
    return out


def _utf16_json(raw: bytes) -> Any:
    for enc in ("utf-16-le", "utf-16", "utf-8-sig"):
        try:
            return json.loads(raw.decode(enc).lstrip("﻿"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            continue
    return None


def prepare(tool: str, root: Path) -> list[str]:
    """Readable copies of the packed files in the upload (see the module docstring). Returns notes for the
    reviewer and the agent."""
    notes: list[str] = []
    for packed in [p for p in _files(root) if p.suffix.lower() in (".twbx", ".tdsx")]:
        out = _unzip(packed)
        inner = [p for p in _files(out) if p.suffix.lower() in (".twb", ".tds")]
        data = [p for p in _files(out) if p.suffix.lower() in DATA_FILES and PACKAGED_DATA not in p.parts and p not in inner]
        hyper = [p for p in _files(out) if p.suffix.lower() in (".hyper", ".tde")]
        if data:
            dest = out / PACKAGED_DATA
            dest.mkdir(exist_ok=True)
            for f in data:
                shutil.copy2(f, dest / f.name)
        notes.append(f"Unpacked {packed.name} to {out.name}/: "
                     + (", ".join(p.name for p in inner) or "no workbook inside")
                     + (f"; {len(data)} packaged data file(s) ({', '.join(f.name for f in data[:6])}{' …' if len(data) > 6 else ''}), "
                        f"gathered in {out.name}/{PACKAGED_DATA}/" if data else "")
                     + (f"; {len(hyper)} extract(s) ({', '.join(h.name for h in hyper[:4])}) that need Tableau to read: land that data "
                        "in your warehouse and point the report there" if hyper else "") + ".")
    for packed in [p for p in _files(root) if p.suffix.lower() == ".pbit"]:
        out = _unzip(packed)
        wrote = []
        for inner, target in (("DataModelSchema", "model.bim"), ("Report/Layout", "report-layout.json")):
            f = out / inner
            doc = _utf16_json(f.read_bytes()) if f.is_file() else None
            if doc is not None:
                (out / target).write_text(json.dumps(doc, ensure_ascii=False, indent=1), encoding="utf-8")
                wrote.append(target)
        notes.append(f"Unpacked {packed.name} to {out.name}/" + (f" and wrote {' and '.join(wrote)} from it" if wrote else "")
                     + ". A template holds no data: the report reads the original sources.")
    return notes


def packaged_data(root: Path | None) -> Path | None:
    """The data packaged in an uploaded .twbx (gathered by prepare()), when there is any."""
    if not root or not root.is_dir():
        return None
    for d in sorted(root.rglob(PACKAGED_DATA)):
        if d.is_dir() and any(f.is_file() for f in d.iterdir()):
            return d
    return None


def describe(tool: str, root: Path, name: str | None = None) -> dict[str, Any]:
    """Checks and prepares an upload for a source without a reader here; what to show for it."""
    if tool not in UPLOADS:
        raise ReadError("This source can’t be uploaded yet; pick its report from a connection instead.")
    check(tool, root)
    notes = prepare(tool, root)
    files = [str(p.relative_to(root)).replace("\\", "/") for p in _files(root)]
    out = {"upload": name or (files[0] if len(files) == 1 else f"{len(files)} files"), "files": files[:200], "fileCount": len(files),
           "notes": notes, "input": UPLOADS[tool]["hint"], "accept": UPLOADS[tool]["accept"], "help": UPLOADS[tool].get("help"),
           "packagedData": str(packaged_data(root)) if packaged_data(root) else None}
    (root.parent / NOTES).write_text(json.dumps(out, ensure_ascii=False), encoding="utf-8")
    return out


def described(root: Path) -> dict[str, Any] | None:
    f = root.parent / NOTES
    try:
        return json.loads(f.read_text(encoding="utf-8")) if f.is_file() else None
    except (OSError, json.JSONDecodeError):
        return None


def forget(root: Path) -> None:
    (root.parent / NOTES).unlink(missing_ok=True)
