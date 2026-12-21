---
name: read-streamlit
description: Read-only extraction from Streamlit for the BI hub. Inventories the Streamlit estate (assessment), extracts a chosen object's model, calculations, visuals, filters, layout and security, and hands them on as source-extract.json for the BI Summarizer. Never writes to Streamlit.
---

# Read from Streamlit

**Pipeline position:** `read-streamlit` → `source-extract.json` → [`bi-summarizer`](../../bi-summarizer/SKILL.md) → any `write-<tool>`

## What can be read
Streamlit app Python source, read statically: queries, transforms, charts, widgets, pages.

## How to use
1. **Choose what to migrate** (optional):
   `assessment/` is a complete read-only skill. `cd assessment` and follow its `SKILL.md` to inventory the estate and get a value/cost-ranked shortlist. Its complexity scores were calibrated against the original converters' coverage; treat them as relative effort, not a promise.
2. **Extract the object.** Run the entry-point scripts below from this folder (`cd read/read-streamlit`).
   Save untouched artifacts to `<run>/01-read/raw/` and script outputs to `<run>/01-read/native/`.
3. **Hand off.** Map the native outputs to `<run>/01-read/source-extract.json` per
   [`../../contracts/source-extract.md`](../../contracts/source-extract.md). Copy expressions verbatim and do not interpret them.
   The [`bi-read-handoff`](../../agents/bi-read-handoff.md) agent does this step.
   How Streamlit constructs read into English is covered in [`../../bi-summarizer/refs/source-constructs.md`](../../bi-summarizer/refs/source-constructs.md).

## Entry points
| Script | What it does (from its header) |
|---|---|
| `converter/analyzer.py` | Safe, dependency-free static analysis for Streamlit projects. |
| `converter/model.py` | Serializable intermediate representation for Streamlit projects. |

Example exports for dry runs without credentials are in the project's `test-data/streamlit/` folder (they no longer ship inside this skill).

## Credentials

Environment variables read by these scripts (set only the ones your access method needs; check each script's header): `SNOWFLAKE_CONNECTION_TTL`.

## Runtime
Node 18+ for `.mjs`, Python 3.10+ for `.py`, Ruby 3.x for `.rb`, bash for `.sh`. Scripts use
paths relative to this folder. `MANIFEST.json` lists every file and its origin.

Maturity of the logic these readers came from: **gold**.
