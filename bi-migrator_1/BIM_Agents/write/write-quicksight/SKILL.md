---
name: write-quicksight
description: Build Amazon QuickSight content from an approved BI Summary (bi-summary.json). Translates the summary's plain-English + neutral-formula logic into Amazon QuickSight constructs, builds and optionally publishes, then verifies parity against the summary's checks. Works for any source tool, because it only reads the BI Summary.
---

# Write to Amazon QuickSight

**Pipeline position:** any `read-<tool>` → [`bi-summarizer`](../../bi-summarizer/SKILL.md) → `bi-summary.json` → `write-quicksight`

## What gets written
Amazon QuickSight data source, datasets (joins, custom SQL, calculated fields), analysis (sheets, visuals, filter groups, controls, parameters) and dashboard, deployed with the AWS CLI.

**Readiness:** Deterministic builder. `QsKit` builds the definition from neutral calls; `qsdeploy.mjs` deploys it.

## How to use
1. Input: `<run>/02-summary/bi-summary.json` with approval recorded in `review.md` ([contract](../../contracts/bi-summary.md)).
2. Mapping guide: **[`refs/from-bi-summary.md`](refs/from-bi-summary.md)**, neutral formula + grain / filters / window / time intelligence → Amazon QuickSight.
3. Write a small Node driver that walks `bi-summary.json` and calls `QsKit` (see `refs/from-bi-summary.md`).
4. Write `<run>/03-write-quicksight/build-plan.md` first (every summary id → target construct), then build into `build/`.
5. Verify `parity_checks` and write `write-report.json` / `.md` per [`../../contracts/write-report.md`](../../contracts/write-report.md).
The [`bi-write-handoff`](../../agents/bi-write-handoff.md) agent runs these steps.

## Building blocks
| Script | What it does (from its header) |
|---|---|
| `scripts/lib/quicksight/qsdeploy.mjs` | Deploy a converter's quicksight/ output to Amazon Quick Sight through the AWS CLI. |
| `scripts/lib/quicksight/qskit.mjs` | Amazon Quick Sight (QuickSight API) builder for the *-to-quicksight converters. |
| `scripts/lib/quicksight/qsparity.mjs` | Parity: source-tool numbers vs Amazon Quick Sight numbers, per visual. |

Optional gates shared by the Node builders: [`../../common/`](../../common/README.md).

## Credentials

Environment variables read by these scripts: `AWS_ACCOUNT_ID`, `AWS_DEFAULT_REGION`, `AWS_REGION`.

## Runtime
Node 18+ for `.mjs`, Python 3.10+ for `.py`, Ruby 3.x for `.rb`. `MANIFEST.json` lists every file and its origin.
