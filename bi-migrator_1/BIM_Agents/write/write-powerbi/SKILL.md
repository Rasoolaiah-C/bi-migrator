---
name: write-powerbi
description: Build Power BI content from an approved BI Summary (bi-summary.json). Translates the summary's plain-English + neutral-formula logic into Power BI constructs, builds and optionally publishes, then verifies parity against the summary's checks. Works for any source tool, because it only reads the BI Summary.
---

# Write to Power BI

**Pipeline position:** any `read-<tool>` → [`bi-summarizer`](../../bi-summarizer/SKILL.md) → `bi-summary.json` → `write-powerbi`

## What gets written
A Power BI Project (PBIP): semantic model (TMSL, Power Query partitions, relationships, DAX measures and calculated columns, what-if parameters, RLS) + PBIR report (pages, visuals, slicers). Optional publish to a Fabric / Power BI workspace; optional local check in Power BI Desktop.

**Readiness:** Deterministic builder. `PbiKit` builds the model + report from neutral calls, and `sqlexpr.mjs` translates the summary's neutral formulas to DAX.

## How to use
1. Input: `<run>/02-summary/bi-summary.json` with approval recorded in `review.md` ([contract](../../contracts/bi-summary.md)).
2. Mapping guide: **[`refs/from-bi-summary.md`](refs/from-bi-summary.md)**, neutral formula + grain / filters / window / time intelligence → Power BI.
3. Write a small Node driver that walks `bi-summary.json` and calls `PbiKit` (see `refs/from-bi-summary.md`).
4. Write `<run>/03-write-powerbi/build-plan.md` first (every summary id → target construct), then build into `build/`.
5. Verify `parity_checks` and write `write-report.json` / `.md` per [`../../contracts/write-report.md`](../../contracts/write-report.md).
The [`bi-write-handoff`](../../agents/bi-write-handoff.md) agent runs these steps.

## Building blocks
| Script | What it does (from its header) |
|---|---|
| `scripts/desktop-check.mjs` | Render check: open the converted project in Power BI Desktop (Windows), refresh it, run |
| `scripts/lib/powerbi/args.mjs` | Tiny --flag value parser shared by the CLIs. |
| `scripts/lib/powerbi/daxfmt.mjs` | DAX identifier / literal quoting + the shared "no faithful translation" error. |
| `scripts/lib/powerbi/desktop.mjs` | Render check in Power BI Desktop (Windows): open a generated PBIP, refresh it, query every |
| `scripts/lib/powerbi/fabric.mjs` | Fabric / Power BI REST: device-code sign-in (no app registration), LRO polling, |
| `scripts/lib/powerbi/kit.mjs` | Source-neutral Power BI builder: semantic model (TMSL), report spec, parity plan, |
| `scripts/lib/powerbi/mquery.mjs` | Connection + table -> Power Query (M) partition expression. |
| `scripts/lib/powerbi/parity.mjs` | Parity: source-tool chart data (CSV) vs Power BI DAX results, per visual. |
| `scripts/lib/powerbi/pbip.mjs` | Report spec + TMSL -> Power BI Project (PBIP) file map: { relativePath: string }. |
| `scripts/lib/powerbi/sqlexpr.mjs` | SQL-style expression -> DAX. Parses the expression dialect most BI tools share for |
| `scripts/lib/powerbi/sqlreport.mjs` | Helpers for SQL-first source tools (Mode, Hex, Metabase native questions, Streamlit): |
| `scripts/lib/powerbi/zip.mjs` | Minimal zip reader (store + deflate) for .twbx / .tdsx / .pbit / .pbix packages. No deps. |

Optional gates shared by the Node builders: [`../../common/`](../../common/README.md).

## Credentials

Environment variables read by these scripts: `CLIENT_ID`, `FABRIC_ACCESS_TOKEN`, `PBI_CLIENT_ID`, `PBI_DESKTOP_EXE`, `PBI_TENANT`, `PBI_TOKEN_CACHE`, `POWERBI_ACCESS_TOKEN`.

## Runtime
Node 18+ for `.mjs`, Python 3.10+ for `.py`, Ruby 3.x for `.rb`. `MANIFEST.json` lists every file and its origin.
