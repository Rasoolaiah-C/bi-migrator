---
name: read-microstrategy
description: Read-only extraction from MicroStrategy (Strategy One) for the BI hub. Inventories the MicroStrategy (Strategy One) estate (assessment), extracts a chosen object's model, calculations, visuals, filters, layout and security, and hands them on as source-extract.json for the BI Summarizer. Never writes to MicroStrategy (Strategy One).
---

# Read from MicroStrategy (Strategy One)

**Pipeline position:** `read-microstrategy` → `source-extract.json` → [`bi-summarizer`](../../bi-summarizer/SKILL.md) → any `write-<tool>`

## What can be read
Schema objects (attributes, facts, tables), metrics, cubes, dossiers and reports (MicroStrategy REST).

## How to use
1. **Choose what to migrate** (optional):
   `assessment/` is a complete read-only skill. `cd assessment` and follow its `SKILL.md` to inventory the estate and get a value/cost-ranked shortlist. Its complexity scores were calibrated against the original converters' coverage; treat them as relative effort, not a promise.
2. **Extract the object.** Run the entry-point scripts below from this folder (`cd read/read-microstrategy`).
   Save untouched artifacts to `<run>/01-read/raw/` and script outputs to `<run>/01-read/native/`.
3. **Hand off.** Map the native outputs to `<run>/01-read/source-extract.json` per
   [`../../contracts/source-extract.md`](../../contracts/source-extract.md). Copy expressions verbatim and do not interpret them.
   The [`bi-read-handoff`](../../agents/bi-read-handoff.md) agent does this step.
   How MicroStrategy (Strategy One) constructs read into English is covered in [`../../bi-summarizer/refs/source-constructs.md`](../../bi-summarizer/refs/source-constructs.md).

## Entry points
| Script | What it does (from its header) |
|---|---|
| `scripts/extract-cube.py` | extract-cube.py — Path B (super-cube / Quick Cube rehost) data extractor. |
| `scripts/extract_datamodel.py` | Extract the complete 'Orders Data Model' definition -> datamodel_definition.json. |
| `scripts/lib/mstr-api.mjs` | MicroStrategy REST (same env as microstrategy-to-sigma): MSTR_BASE_URL, MSTR_USERNAME, |
| `scripts/microstrategy-render-source.py` | microstrategy-render-source.py — render a MicroStrategy dossier to a single |
| `scripts/mstr.py` | Minimal MicroStrategy (Strategy One) REST client. Zero dependencies. |

`samples/` holds example source artifacts (exports, fixtures) for dry runs without credentials.

## Credentials

Environment variables read by these scripts (set only the ones your access method needs; check each script's header): `MSTR_BASE_URL`, `MSTR_LOGIN_MODE`, `MSTR_PASSWORD`, `MSTR_PROJECT_ID`, `MSTR_USERNAME`, `MSTR_WORKDIR`, `TABLEAU_PAT_NAME`, `TABLEAU_PAT_SECRET`.

Some helper scripts also accept `SIGMA_*` variables. They are carried over from the original converters and are **not needed for reading**.

## Runtime
Node 18+ for `.mjs`, Python 3.10+ for `.py`, Ruby 3.x for `.rb`, bash for `.sh`. Scripts use
paths relative to this folder. `MANIFEST.json` lists every file and its origin.

Maturity of the logic these readers came from: **live**.
