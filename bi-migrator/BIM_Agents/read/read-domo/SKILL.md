---
name: read-domo
description: Read-only extraction from Domo for the BI hub. Inventories the Domo estate (assessment), extracts a chosen object's model, calculations, visuals, filters, layout and security, and hands them on as source-extract.json for the BI Summarizer. Never writes to Domo.
---

# Read from Domo

**Pipeline position:** `read-domo` → `source-extract.json` → [`bi-summarizer`](../../bi-summarizer/SKILL.md) → any `write-<tool>`

## What can be read
DataSets (schemas, connector lineage), Beast Modes, cards, pages, rendered card visuals; API/upload DataSets landed to Snowflake.

## How to use
1. **Choose what to migrate** (optional):
   `assessment/` is a complete read-only skill. `cd assessment` and follow its `SKILL.md` to inventory the estate and get a value/cost-ranked shortlist. Its complexity scores were calibrated against the original converters' coverage; treat them as relative effort, not a promise.
2. **Extract the object.** Run the entry-point scripts below from this folder (`cd read/read-domo`).
   Save untouched artifacts to `<run>/01-read/raw/` and script outputs to `<run>/01-read/native/`.
3. **Land non-warehouse data** (extracts, uploads, Import mode) with `extract-to-warehouse/` (`domo-import-to-snowflake`). Each is a complete skill with its own `SKILL.md`.
4. **Hand off.** Map the native outputs to `<run>/01-read/source-extract.json` per
   [`../../contracts/source-extract.md`](../../contracts/source-extract.md). Copy expressions verbatim and do not interpret them.
   The [`bi-read-handoff`](../../agents/bi-read-handoff.md) agent does this step.
   How Domo constructs read into English is covered in [`../../bi-summarizer/refs/source-constructs.md`](../../bi-summarizer/refs/source-constructs.md).

## Entry points
| Script | What it does (from its header) |
|---|---|
| `scripts/domo-capture-visuals.rb` | Phase 1b — visual capture for domo-to-sigma. |
| `scripts/domo-discover.rb` | Phase 1 discovery for domo-to-sigma. |
| `scripts/get-domo-token.sh` | Obtain a Domo PUBLIC-API bearer token via OAuth2 client-credentials. |
| `scripts/lib/domo-api.mjs` | Domo public API (https://api.domo.com): OAuth client credentials (DOMO_CLIENT_ID, |
| `scripts/lib/domo_rest.rb` | Domo REST wrapper for domo-to-sigma. Covers BOTH API surfaces: |
| `scripts/lib/domo_sigma_util.rb` | Shared helpers for the Domo→Sigma build scripts (build-dm.rb, build-workbook.rb). |
| `scripts/lib/ruby_compat.rb` | ruby_compat.rb — makes the skills' documented Ruby 2.6 floor actually true. |
| `scripts/lib/sigma_rest.rb` | Sigma REST API wrapper with automatic 401 retry + token refresh. |

`samples/` holds example source artifacts (exports, fixtures) for dry runs without credentials.

## Credentials

Environment variables read by these scripts (set only the ones your access method needs; check each script's header): `DOMO_ACCESS_TOKEN`, `DOMO_CLIENT_ID`, `DOMO_CLIENT_SECRET`, `DOMO_DEV_TOKEN`, `DOMO_DISCOVERY_DIR`, `DOMO_INSTANCE`, `DOMO_SCOPE`, `TABLEAU_PAT_NAME`, `TABLEAU_PAT_SECRET`.

Some helper scripts also accept `SIGMA_*` variables. They are carried over from the original converters and are **not needed for reading**.

## Runtime
Node 18+ for `.mjs`, Python 3.10+ for `.py`, Ruby 3.x for `.rb`, bash for `.sh`. Scripts use
paths relative to this folder. `MANIFEST.json` lists every file and its origin.

Maturity of the logic these readers came from: **gold**.
