---
name: read-powerbi
description: Read-only extraction from Power BI for the BI hub. Inventories the Power BI estate (assessment), extracts a chosen object's model, calculations, visuals, filters, layout and security, and hands them on as source-extract.json for the BI Summarizer. Never writes to Power BI.
---

# Read from Power BI

**Pipeline position:** `read-powerbi` → `source-extract.json` → [`bi-summarizer`](../../bi-summarizer/SKILL.md) → any `write-<tool>`

## What can be read
Semantic models (TMSL model.bim / TMDL), DAX measures, calculated columns and tables, Power Query (M), relationships, RLS roles, reports (PBIR / legacy Report-Layout), bookmarks; from .pbix/.pbit/PBIP files or Power BI Service / Fabric workspaces. Import-mode data can be landed to Snowflake.

## How to use
1. **Choose what to migrate** (optional):
   `assessment/` is a complete read-only skill. `cd assessment` and follow its `SKILL.md` to inventory the estate and get a value/cost-ranked shortlist. Its complexity scores were calibrated against the original converters' coverage; treat them as relative effort, not a promise.
2. **Extract the object.** Run the entry-point scripts below from this folder (`cd read/read-powerbi`).
   Save untouched artifacts to `<run>/01-read/raw/` and script outputs to `<run>/01-read/native/`.
3. **Land non-warehouse data** (extracts, uploads, Import mode) with `extract-to-warehouse/` (`powerbi-import-to-snowflake`). Each is a complete skill with its own `SKILL.md`.
4. **Hand off.** Map the native outputs to `<run>/01-read/source-extract.json` per
   [`../../contracts/source-extract.md`](../../contracts/source-extract.md). Copy expressions verbatim and do not interpret them.
   The [`bi-read-handoff`](../../agents/bi-read-handoff.md) agent does this step.
   How Power BI constructs read into English is covered in [`../../bi-summarizer/refs/source-constructs.md`](../../bi-summarizer/refs/source-constructs.md).

## Entry points
| Script | What it does (from its header) |
|---|---|
| `scripts/export-pbi-pages.py` | export-pbi-pages.py — download the SOURCE Power BI report's rendered pages |
| `scripts/extract-bookmarks.py` | extract-bookmarks.py — normalize Power BI report bookmarks to bookmarks.json. |
| `scripts/extract-model-pbix.py` | extract-model-pbix.py — LOCAL semantic-model front door for a `.pbix` file. |
| `scripts/extract-pbir.py` | extract-pbir.py — pull a Power BI report's PBIR and emit a normalized signals.json. |
| `scripts/extract-report-classic.py` | extract-report-classic.py — adapter for the CLASSIC single-file report layout. |
| `scripts/fabric-auth-check.py` | _T = os.environ.get("PBI_TENANT", "organizations")  # #347: guest/B2B tenant via PBI_TENANT |
| `scripts/fabric-extract-batch.py` | fabric-extract-batch.py — pooled estate extraction (the assessment-fleet / |
| `scripts/fabric-extract.py` | fabric-extract.py — extract a semantic model's TMSL (and, optionally, its |
| `scripts/lib/powerbi/calctable.mjs` | DAX calculated tables that a warehouse can generate itself: CALENDAR(DATE(..), DATE(..)) and |
| `scripts/lib/powerbi/daxfmt.mjs` | DAX identifier / literal quoting + the shared "no faithful translation" error. |
| `scripts/lib/powerbi/daxparse.mjs` | DAX tokenizer + parser -> AST. Translation is per target (powerbi-to-omni, powerbi-to-tableau). |
| `scripts/lib/powerbi/mparse.mjs` | Power Query (M) partition expression -> where the data lives in the warehouse. |
| `scripts/lib/powerbi/pbi-read.mjs` | Read a Power BI semantic model + report from any of: |
| `scripts/lib/powerbi/tmdl.mjs` | Minimal TMDL reader (Power BI Project "definition/" folder) -> TMSL-shaped model |
| `scripts/lib/powerbi/zip.mjs` | Minimal zip reader (store + deflate) for .twbx / .tdsx / .pbit / .pbix packages. No deps. |
| `scripts/pbi-freshness.py` | pbi-freshness.py — SOURCE-FRESHNESS PREFLIGHT for powerbi-to-sigma (bead fmte). |
| `scripts/pbi_fabric.py` | pbi_fabric.py — shared FAST-DISCOVERY layer for the powerbi-to-sigma scripts. |

`samples/` holds example source artifacts (exports, fixtures) for dry runs without credentials.

## Credentials

Environment variables read by these scripts (set only the ones your access method needs; check each script's header): `AUTHORIZE_URL`, `AUTH_SERVER`, `CLIENT_ID`, `CLI_TOKEN`, `CONVERTER_PATH`, `PBI_ACCESS_TOKEN`, `PBI_BAND_MAX`, `PBI_ESTATE_CACHE`, `PBI_MCP_DIR`, `PBI_TENANT`, `PBI_TOKEN_CACHE`, `REGISTER_URL`, `TABLEAU_PAT_NAME`, `TABLEAU_PAT_SECRET`, `TOKEN_URL`, `TU_HOST`.

Some helper scripts also accept `SIGMA_*` variables. They are carried over from the original converters and are **not needed for reading**.

## Runtime
Node 18+ for `.mjs`, Python 3.10+ for `.py`, Ruby 3.x for `.rb`, bash for `.sh`. Scripts use
paths relative to this folder. `MANIFEST.json` lists every file and its origin.

Maturity of the logic these readers came from: **live**.
