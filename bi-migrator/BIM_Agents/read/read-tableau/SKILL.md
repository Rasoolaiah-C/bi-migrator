---
name: read-tableau
description: Read-only extraction from Tableau for the BI hub. Inventories the Tableau estate (assessment), extracts a chosen object's model, calculations, visuals, filters, layout and security, and hands them on as source-extract.json for the BI Summarizer. Never writes to Tableau.
---

# Read from Tableau

**Pipeline position:** `read-tableau` → `source-extract.json` → [`bi-summarizer`](../../bi-summarizer/SKILL.md) → any `write-<tool>`

## What can be read
Workbooks (.twb/.twbx), published datasources (.tds/.tdsx), calculated fields, LODs, table calcs, parameters, filters, dashboards and layout zones, custom SQL, view data (CSV) for parity, extracts / published-datasource data (landed to Snowflake or Databricks). Access: Tableau REST with a PAT, Tableau MCP, or local files.

## How to use
1. **Choose what to migrate** (optional):
   `assessment/` is a complete read-only skill. `cd assessment` and follow its `SKILL.md` to inventory the estate and get a value/cost-ranked shortlist. Its complexity scores were calibrated against the original converters' coverage; treat them as relative effort, not a promise.
2. **Extract the object.** Run the entry-point scripts below from this folder (`cd read/read-tableau`).
   Save untouched artifacts to `<run>/01-read/raw/` and script outputs to `<run>/01-read/native/`.
3. **Land non-warehouse data** (extracts, uploads, Import mode) with `extract-to-warehouse/` (`tableau-vds-to-cdw`). Each is a complete skill with its own `SKILL.md`.
4. **Hand off.** Map the native outputs to `<run>/01-read/source-extract.json` per
   [`../../contracts/source-extract.md`](../../contracts/source-extract.md). Copy expressions verbatim and do not interpret them.
   The [`bi-read-handoff`](../../agents/bi-read-handoff.md) agent does this step.
   How Tableau constructs read into English is covered in [`../../bi-summarizer/refs/source-constructs.md`](../../bi-summarizer/refs/source-constructs.md).

## Entry points
| Script | What it does (from its header) |
|---|---|
| `scripts/extract-calc-fields.rb` | Phase 1c — Discover calculated fields for a Tableau workbook. |
| `scripts/extract-custom-sql.rb` | Discover the Custom SQL behind a Tableau workbook (or every workbook on the site) |
| `scripts/extract-custom-views.py` | extract-custom-views.py — Tableau Custom Views -> normalized states (bookmarks.json). |
| `scripts/fetch-view-data.rb` | Parse Tableau view CSVs (already on disk) into a signals manifest. |
| `scripts/get-tableau-token.py` | get-tableau-token.py — shell-neutral Tableau token minting (stdlib only). |
| `scripts/get-tableau-token.sh` | Sign in to Tableau via Personal Access Token. |
| `scripts/hydrate-custom-sql.rb` | Hydrate a published-datasource (sqlproxy) Tableau workbook so the converter can |
| `scripts/import-tableau-mcp.rb` | opts = { dashboards: [] } |
| `scripts/land-extracts.py` | land-extracts.py — land embedded Tableau extracts (.twbx hyper payloads) into Snowflake. |
| `scripts/learned-rules.rb` | Load + apply learned translation rules from TWO sources, merged: |
| `scripts/lib/cli_encoding.rb` | cli_encoding.rb — G3: UTF-8 bootstrap for CLI entry points. NOT 2.6-only. |
| `scripts/lib/fcp_normalize.rb` | fcp_normalize.rb — normalize Tableau's forward-compatibility (FCP) element |
| `scripts/lib/mcp_source.rb` | A source-evidence boundary, not an MCP client. The driving agent uses its own |
| `scripts/lib/migration_process.rb` | module MigrationProcess |
| `scripts/lib/powerbi/daxfmt.mjs` | DAX identifier / literal quoting + the shared "no faithful translation" error. |
| `scripts/lib/powerbi/zip.mjs` | Minimal zip reader (store + deflate) for .twbx / .tdsx / .pbit / .pbix packages. No deps. |
| `scripts/lib/py_resolve.rb` | py_resolve.rb — find a REAL Python interpreter, robust to the Windows "Store stub". |
| `scripts/lib/ruby_compat.rb` | ruby_compat.rb — makes the skills' documented Ruby 2.6 floor actually true. |
| `scripts/lib/sigma_rest.py` | Sigma REST API wrapper with automatic 401 retry + token refresh. |
| `scripts/lib/streamlit/sqlgen.mjs` | Warehouse SQL dialects for the *-to-streamlit converters. |
| `scripts/lib/tableau-rest.mjs` | Tableau REST (PAT sign-in): download a workbook, list its views, fetch view data (CSV). |
| `scripts/lib/tableau_rest.py` | Tableau REST API wrapper for tableau-to-sigma when the MCP isn't available. |
| `scripts/lib/tableau_rest.rb` | Tableau REST API wrapper for tableau-to-sigma when the MCP isn't available. |
| `scripts/lib/tcalc-parse.mjs` | Tableau calculation language: tokenizer + parser -> AST, and aggregate classification. |
| `scripts/lib/twb.mjs` | Tableau .twb XML -> neutral intermediate representation (IR). |
| `scripts/lib/twb_xml.rb` | twb_xml.rb — Nokogiri-backed drop-in for the slice of the REXML API the |
| `scripts/lib/workdir_guard.py` | Refuse a migration workdir that lives inside the installed plugin. |
| `scripts/lib/workdir_guard.rb` | workdir_guard.rb — refuse a migration workdir that lives inside the installed |
| `scripts/lib/xml.mjs` | Minimal, dependency-free XML reader for Tableau .twb / .tds files. |
| `scripts/lib/zip_extract.rb` | zip_extract.rb — dependency-free ZIP reader for .twbx (and other zip) members. |
| `scripts/parse-twb-layout.py` | Parse Tableau workbook dashboard layout and worksheet signals. |
| `scripts/parse-twb-layout.rb` | Parse the dashboard layout out of a .twb XML file. |
| `scripts/published_datasource.py` | Resolve and hydrate Tableau published (sqlproxy) datasources without Ruby. |
| `scripts/resolve-published-ds.rb` | Resolve the PUBLISHED data sources (PDS) behind a workbook's sqlproxy connections |
| `scripts/scan-workbook-gaps.rb` | Scan a customer's Tableau .twb (or .twbx after unzip) and emit a markdown gap |
| `scripts/setup-tableau.py` | Persist Tableau PAT credentials without requiring Ruby. |
| `scripts/setup-tableau.rb` | Store Tableau credentials so any coding agent can load them: |
| `scripts/tableau-discover.py` | Discover a Tableau workbook through REST without requiring Ruby. |
| `scripts/tableau-discover.rb` | Phase-1 discovery via the Tableau REST API. Use this when you have a PAT — |
| `scripts/tableau_source.py` | Pure-Python Tableau datasource classification and extract-manifest remapping. |

`samples/` holds example source artifacts (exports, fixtures) for dry runs without credentials.

## Credentials

Environment variables read by these scripts (set only the ones your access method needs; check each script's header): `CLAUDE_CONFIG_DIR`, `NODE_BIN`, `PROGRAM_NAME`, `SITE_ID`, `SNOWFLAKE_KEY_PASSPHRASE`, `SNOWFLAKE_PASSWORD`, `TABLEAU_API_VERSION`, `TABLEAU_AUTH_TOKEN`, `TABLEAU_INSECURE_TLS`, `TABLEAU_MEMBERSHIP_BUDGET`, `TABLEAU_PAT_NAME`, `TABLEAU_PAT_SECRET`, `TABLEAU_SERVER_URL`, `TABLEAU_SITE_CONTENT_URL`, `TABLEAU_SITE_ID`, `TABLEAU_TO_SIGMA_HOME`, `TABLEAU_TO_SIGMA_STARTER_RULES`.

Some helper scripts also accept `SIGMA_*` variables. They are carried over from the original converters and are **not needed for reading**.

## Runtime
Node 18+ for `.mjs`, Python 3.10+ for `.py`, Ruby 3.x for `.rb`, bash for `.sh`. Scripts use
paths relative to this folder. `MANIFEST.json` lists every file and its origin.

Maturity of the logic these readers came from: **gold**.
