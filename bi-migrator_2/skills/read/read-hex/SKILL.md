---
name: read-hex
description: Read-only extraction from Hex for the BI hub. Inventories the Hex estate (assessment), extracts a chosen object's model, calculations, visuals, filters, layout and security, and hands them on as source-extract.json for the BI Summarizer. Never writes to Hex.
---

# Read from Hex

**Pipeline position:** `read-hex` → `source-extract.json` → [`bi-summarizer`](../../bi-summarizer/SKILL.md) → any `write-<tool>`

## What can be read
Project export file (YAML): SQL cells, single-value / METRIC cells, EXPLORE charts, input parameters, app layout.

## How to use
1. **Choose what to migrate** (optional):
   `assessment/` is a complete read-only skill. `cd assessment` and follow its `SKILL.md` to inventory the estate and get a value/cost-ranked shortlist. Its complexity scores were calibrated against the original converters' coverage; treat them as relative effort, not a promise.
2. **Extract the object.** Run the entry-point scripts below from this folder (`cd read/read-hex`).
   Save untouched artifacts to `<run>/01-read/raw/` and script outputs to `<run>/01-read/native/`.
3. **Hand off.** Map the native outputs to `<run>/01-read/source-extract.json` per
   [`../../contracts/source-extract.md`](../../contracts/source-extract.md). Copy expressions verbatim and do not interpret them.
   The [`bi-read-handoff`](../../agents/bi-read-handoff.md) agent does this step.
   How Hex constructs read into English is covered in [`../../bi-summarizer/refs/source-constructs.md`](../../bi-summarizer/refs/source-constructs.md).

## Entry points
| Script | What it does (from its header) |
|---|---|
| `converter/hex_yaml.py` | Parse a Hex ".hex.yaml" project export into a plain-dict intermediate form. |

Example exports for dry runs without credentials are in the project's `test-data/hex/` folder (they no longer ship inside this skill).

## Credentials

File-based: no credentials are needed when you start from exported files.

## Runtime
Node 18+ for `.mjs`, Python 3.10+ for `.py`, Ruby 3.x for `.rb`, bash for `.sh`. Scripts use
paths relative to this folder. `MANIFEST.json` lists every file and its origin.

Maturity of the logic these readers came from: **live**.
