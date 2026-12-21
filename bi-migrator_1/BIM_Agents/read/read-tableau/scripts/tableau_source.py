#!/usr/bin/env python3
"""Pure-Python Tableau datasource classification and extract-manifest coverage checks."""

from __future__ import annotations

import argparse
import json
import os
import re
import xml.etree.ElementTree as ET
from collections import Counter
from pathlib import Path
from typing import Any

EMBEDDED_CLASSES = {
    "excel-direct",
    "textscan",
    "hyper",
    "ogrdirect",
    "csv",
    "msexcel",
}
NONDATA_CLASSES = {"mapbox", "tableau-map", "wms", "wms-server"}
WRAPPER_CLASSES = {"federated"}
PUBLISHED_CLASSES = {"sqlproxy"}


def _local_name(tag: str) -> str:
    return tag.rsplit("}", 1)[-1]


def _descendants(node: ET.Element, name: str):
    return (item for item in node.iter() if _local_name(item.tag) == name)


def _real_relations(connection: ET.Element) -> list[dict]:
    relations = []
    for relation in _descendants(connection, "relation"):
        relation_type = str(relation.get("type") or "table").lower()
        table = str(relation.get("table") or "")
        text = str(relation.text or "").strip()
        real = (
            relation_type == "text"
            and bool(text)
            or relation_type == "table"
            and bool(table)
            and table not in {"[sqlproxy]", "[Extract].[Extract]"}
        )
        relations.append(
            {
                "type": relation_type,
                "table": table or None,
                "has_text": bool(text),
                "real": real,
            }
        )
    return relations


def classify_datasource(datasource: ET.Element, index: int) -> dict:
    """Classify one top-level datasource without consulting any sibling."""
    name = str(datasource.get("name") or datasource.get("caption") or f"datasource-{index}")
    caption = str(datasource.get("caption") or name)
    connections = list(_descendants(datasource, "connection"))
    classes = [
        str(connection.get("class") or "").lower()
        for connection in connections
        if connection.get("class")
    ]
    ignored = sorted(
        {value for value in classes if value in NONDATA_CLASSES | WRAPPER_CLASSES}
    )
    effective = [
        value
        for value in classes
        if value not in NONDATA_CLASSES and value not in WRAPPER_CLASSES
    ]
    top_connection = next(
        (item for item in datasource if _local_name(item.tag) == "connection"),
        connections[0] if connections else None,
    )
    top_class = str(top_connection.get("class") or "").lower() if top_connection is not None else ""
    relations = _real_relations(top_connection) if top_connection is not None else []
    has_real_relation = any(item["real"] for item in relations)
    embedded = sorted({value for value in effective if value in EMBEDDED_CLASSES})
    published = sorted({value for value in effective if value in PUBLISHED_CLASSES})
    live = sorted(
        {
            value
            for value in effective
            if value not in EMBEDDED_CLASSES and value not in PUBLISHED_CLASSES
        }
    )

    is_parameter = name.lower().startswith("parameters") or caption.lower().startswith(
        "parameters"
    )
    if is_parameter or (not effective and classes and set(classes) <= NONDATA_CLASSES):
        classification = "ignored"
    elif top_class == "sqlproxy":
        classification = "published-sqlproxy"
    elif embedded and not live and not published:
        classification = "embedded-file-extract"
    elif live and not embedded and not published:
        classification = "live-warehouse"
    elif sum(bool(group) for group in (embedded, live, published)) > 1:
        classification = "mixed"
    else:
        classification = "unsupported"

    hyper_files = sorted(
        {
            os.path.basename(str(connection.get("dbname") or ""))
            for connection in connections
            if str(connection.get("dbname") or "").lower().endswith(".hyper")
        }
    )
    return {
        "index": index,
        "name": name,
        "caption": caption,
        "classification": classification,
        "connection_classes": classes,
        "effective_classes": effective,
        "ignored_classes": ignored,
        "embedded_classes": embedded,
        "live_classes": live,
        "published_classes": published,
        "hyper_files": hyper_files,
        "relations": relations,
        "evidence": {
            "top_connection_class": top_class or None,
            "has_real_relation": has_real_relation,
            "dbname_values": [
                connection.get("dbname")
                for connection in connections
                if connection.get("dbname")
            ],
            "server_values": [
                connection.get("server")
                for connection in connections
                if connection.get("server")
            ],
        },
    }


def classify_workbook(path: str | Path) -> dict:
    root = ET.parse(path).getroot()
    parent = next(
        (item for item in root.iter() if _local_name(item.tag) == "datasources"),
        None,
    )
    datasources = []
    if parent is not None:
        datasources = [
            classify_datasource(item, index)
            for index, item in enumerate(parent, 1)
            if _local_name(item.tag) == "datasource"
        ]
    active = [
        item["classification"]
        for item in datasources
        if item["classification"] != "ignored"
    ]
    unique = set(active)
    if not active:
        classification = "unsupported"
    elif len(unique) == 1:
        classification = active[0]
    else:
        classification = "mixed"
    counts = Counter(active)
    return {
        "contract_version": 1,
        "classification": classification,
        "datasources": datasources,
        "summary": {
            "total": len(datasources),
            "active": len(active),
            "ignored": len(datasources) - len(active),
            "by_classification": dict(sorted(counts.items())),
        },
    }


def embedded_datasources(classification: dict) -> list[dict]:
    """Include embedded members of datasource- or workbook-level mixed shapes."""
    return [
        item
        for item in classification.get("datasources") or []
        if item.get("classification") == "embedded-file-extract"
        or item.get("embedded_classes")
    ]


def _manifest_matches(datasource: dict, entry: dict) -> bool:
    identity = {
        str(datasource.get("name") or "").strip().casefold(),
        str(datasource.get("caption") or "").strip().casefold(),
    }
    identity.discard("")
    entry_identity = {
        str(entry.get("datasource") or "").strip().casefold(),
        str(entry.get("caption") or "").strip().casefold(),
    }
    entry_identity.discard("")
    if identity & entry_identity:
        return True
    hyper = str(entry.get("hyper") or "").strip().casefold()
    return bool(
        hyper
        and hyper
        in {
            str(value).strip().casefold()
            for value in datasource.get("hyper_files") or []
        }
    )


def validate_manifest_coverage(classification: dict, manifest: Any) -> dict:
    entries = [item for item in manifest or [] if isinstance(item, dict)] if isinstance(manifest, list) else []
    required = embedded_datasources(classification)
    coverage = []
    for datasource in required:
        matched = [
            entry
            for entry in entries
            if _manifest_matches(datasource, entry)
            and str(entry.get("sf_table") or "").strip()
            and isinstance(entry.get("columns"), dict)
            and bool(entry["columns"])
        ]
        coverage.append(
            {
                "datasource": datasource.get("name"),
                "caption": datasource.get("caption"),
                "covered": bool(matched),
                "tables": sorted(
                    str(entry["sf_table"]) for entry in matched
                ),
            }
        )
    return {
        "valid": bool(entries) and all(item["covered"] for item in coverage),
        "manifest_entries": len(entries),
        "embedded_datasources": len(required),
        "coverage": coverage,
        "missing_datasources": [
            item["datasource"] for item in coverage if not item["covered"]
        ],
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--twb", required=True)
    parser.add_argument("--out", required=True)
    args = parser.parse_args()
    try:
        result = classify_workbook(args.twb)
        Path(args.out).write_text(
            json.dumps(result, indent=2, ensure_ascii=False) + "\n",
            encoding="utf-8",
        )
    except (OSError, ValueError, ET.ParseError) as exc:
        print(f"FATAL: {exc}", file=os.sys.stderr)
        return 1
    print(f"{result['classification']}: wrote {args.out}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
