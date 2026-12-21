---
name: write-sigma
description: Build Sigma content from an approved BI Summary (bi-summary.json). Translates the summary's plain-English + neutral-formula logic into Sigma constructs, builds and optionally publishes, then verifies parity against the summary's checks. Works for any source tool, because it only reads the BI Summary.
---

# Write to Sigma

**Pipeline position:** any `read-<tool>` → [`bi-summarizer`](../../bi-summarizer/SKILL.md) → `bi-summary.json` → `write-sigma`

## What gets written
Sigma data models + workbooks through the Sigma REST API (data model spec, workbook spec, pages, controls, layout, RLS), with readback, warehouse parity and visual QA.

**Readiness:** Mature. Includes the canonical Sigma authoring skills (`authoring/`) and the shared Sigma REST, gate and parity scripts used by the original converters.

## How to use
1. Input: `<run>/02-summary/bi-summary.json` with approval recorded in `review.md` ([contract](../../contracts/bi-summary.md)).
2. Mapping guide: **[`refs/from-bi-summary.md`](refs/from-bi-summary.md)**, neutral formula + grain / filters / window / time intelligence → Sigma.
3. Read `authoring/sigma-data-models/SKILL.md` and `authoring/sigma-workbooks/SKILL.md`, authenticate with `authoring/sigma-api/`, then follow `refs/from-bi-summary.md`.
4. Write `<run>/03-write-sigma/build-plan.md` first (every summary id → target construct), then build into `build/`.
5. Verify `parity_checks` and write `write-report.json` / `.md` per [`../../contracts/write-report.md`](../../contracts/write-report.md).
The [`bi-write-handoff`](../../agents/bi-write-handoff.md) agent runs these steps.

## Building blocks
| Script | What it does (from its header) |
|---|---|
| `scripts/assert-phase6-ran.rb` | Hard gate that proves a tableau-to-sigma conversion is actually complete. |
| `scripts/bootstrap.ps1` | bootstrap.ps1 -- ONE command that takes a fresh Windows machine to |
| `scripts/bootstrap.sh` | bootstrap.sh — ONE command that takes a fresh machine to doctor-green |
| `scripts/browser-login.sh` | Interactive browser login for the Sigma API (OAuth 2.1 authorization-code + PKCE). |
| `scripts/build-migration-report.rb` | Build a deterministic, converter-neutral migration completion report from the |
| `scripts/build-parity-plan.rb` | build-parity-plan.rb — emit a parity-plan.json (and a normalized wb-readback.json) |
| `scripts/cleanup-orphan-workbooks.rb` | Review and, only with per-workbook user confirmation, delete orphan Sigma |
| `scripts/doctor.ps1` | doctor.ps1 — environment preflight for the migration skills on Windows. |
| `scripts/doctor.sh` | doctor.sh — environment preflight for the migration skills (macOS / Linux / |
| `scripts/enhance-app-plan.rb` | enhance-app-plan.rb — Phase E app architecture plan. |
| `scripts/enhance-apply.rb` | enhance-apply.rb — Phase E (opt-in) shared engine, part 2 of 2: APPLY. |
| `scripts/enhance-scan.rb` | enhance-scan.rb — Phase E (opt-in) shared engine, part 1 of 2: SCAN. |
| `scripts/enhance-select.rb` | enhance-select.rb — Phase E (opt-in) shared engine, part 1.5 of 3: SELECT. |
| `scripts/escalate-gap.py` | escalate-gap — opt-in GitHub-issue filer for gap-scout escalations. |
| `scripts/find-or-pick-dm.rb` | Phase 1.5 — Reuse existing Sigma data models when one already covers the |
| `scripts/gen-coverage-matrix.py` | gen-coverage-matrix.py — generate refs/<skill>-coverage.md FROM the JSON |
| `scripts/get-token.sh` | Mint a Sigma bearer token. Browser-keychain auth is preferred, then the Sigma |
| `scripts/get_token.py` | Mint and verify Sigma API tokens with browser-first multi-source authentication. |
| `scripts/harvest-theme-registry.py` | harvest-theme-registry.py — build a persistent per-org theme registry. |
| `scripts/intake.rb` | intake.rb — migration front-door. Run this ONCE, first, before discovery. |
| `scripts/lib/actions.py` | actions.py — Python twin of shared/lib/actions.rb. Thin, spec-authorable |
| `scripts/lib/actions.rb` | actions.rb — Ruby twin of shared/lib/actions.py. Thin, spec-authorable |
| `scripts/lib/anchor_values.rb` | anchor_values.rb — PURE canonicalization of printed dashboard values. |
| `scripts/lib/blind_grade.rb` | blind_grade.rb — validation + anti-gaming cross-check for the PR-9 blind |
| `scripts/lib/browser-login-platform.sh` | Cross-platform helpers for browser-login.sh. Safe to source in tests. |
| `scripts/lib/cli_encoding.rb` | cli_encoding.rb — G3: UTF-8 bootstrap for CLI entry points. NOT 2.6-only. |
| `scripts/lib/code_rep.mjs` | Shape adapter for the Sigma WORKBOOK code representation. |
| `scripts/lib/code_rep.py` | Shape adapter for the Sigma WORKBOOK code representation |
| `scripts/lib/code_rep.rb` | shared/lib/code_rep.rb |
| `scripts/lib/composition.py` | composition.py — Python twin of shared/lib/composition.rb. Byte-identical output. |
| `scripts/lib/composition.rb` | composition.rb — Ruby twin of shared/lib/composition.py. Pure composition |
| `scripts/lib/composition_lint.rb` | composition_lint.rb — verify a composed layout XML fragment: each gridRow band |
| `scripts/lib/control_lint.rb` | control_lint.rb — mechanized control-wiring lint for built Sigma workbooks. |
| `scripts/lib/coverage_catalog.py` | coverage_catalog.py — load a documentation-grounded mapping catalog and |
| `scripts/lib/coverage_catalog.rb` | coverage_catalog.rb — Ruby twin of shared/lib/coverage_catalog.py. Loads a |
| `scripts/lib/coverage_gate.rb` | CoverageGate — turns a converter's build-step coverage.json into (a) a |
| `scripts/lib/degradation_ledger.rb` | DegradationLedger — cumulative-degradation accounting → the PARTIAL verdict |
| `scripts/lib/destination_resolver.rb` | Resolves the authenticated user's Sigma "My Documents" inode ID. |
| `scripts/lib/enhance_options.rb` | Pure app-option rollup for Phase E. |
| `scripts/lib/evidence_ledger.rb` | EvidenceLedger — the append-only per-run evidence ledger (PLAN-v4 E3.1). |
| `scripts/lib/export_pool.rb` | export_pool.rb — BOUNDED element CSV export collection (issue #416). |
| `scripts/lib/flip_gate.rb` | FlipGate — pure decision logic for gate 7b (the runtime control flip test). |
| `scripts/lib/kpi_card.py` | kpi_card.py — Python twin of shared/lib/kpi_card.rb. Emits the VERIFIED |
| `scripts/lib/kpi_card.rb` | kpi_card.rb — Ruby twin of shared/lib/kpi_card.py. Emits the VERIFIED |
| `scripts/lib/layout_lint.rb` | layout_lint.rb — mechanized layout-quality lint for built Sigma workbooks. |
| `scripts/lib/metric_binding.py` | metric_binding.py — bind a workbook measure to a governed DM metric. |
| `scripts/lib/metric_binding.rb` | metric_binding.rb — bind a workbook measure to a governed DM metric. |
| `scripts/lib/modeling_advisory.rb` | modeling_advisory.rb — shared, vendor-neutral runtime advisory. |
| `scripts/lib/offramp.rb` | offramp.rb — record every point where a run LEAVES the golden path. |
| `scripts/lib/phase_metrics.rb` | phase_metrics.rb — LOCAL per-phase wall-clock/token capture (reconciled |
| `scripts/lib/plugin_embed.py` | plugin_embed.py — Python twin of shared/lib/plugin_embed.rb. Emits the |
| `scripts/lib/plugin_embed.rb` | plugin_embed.rb — Ruby twin of shared/lib/plugin_embed.py. Emits the VERIFIED |
| `scripts/lib/preflight_lint.rb` | Preflight lint for a workbook spec — catches the two enterprise-class failure modes |
| `scripts/lib/py_resolve.rb` | py_resolve.rb — find a REAL Python interpreter, robust to the Windows "Store stub". |
| `scripts/lib/redact.rb` | redact.rb — credential masking for anything that ECHOES configuration. |
| `scripts/lib/richness.py` | richness.py — Python twin of shared/lib/richness.rb. Independent, |
| `scripts/lib/richness.rb` | richness.rb — Ruby twin of shared/lib/richness.py. Independent, optional |
| `scripts/lib/ruby_compat.rb` | ruby_compat.rb — makes the skills' documented Ruby 2.6 floor actually true. |
| `scripts/lib/scout_gate.mjs` | Shared "run-each-time gap-scout gate" () — Node side. |
| `scripts/lib/scout_gate.py` | Shared run-each-time gap-scout ledger () — Python side. |
| `scripts/lib/scout_gate.rb` | Shared "run-each-time gap-scout gate" (). |
| `scripts/lib/sigma_rest.py` | Sigma REST API wrapper with automatic 401 retry + token refresh. |
| `scripts/lib/sigma_rest.rb` | Sigma REST API wrapper with automatic 401 retry + token refresh. |
| `scripts/lib/styling.py` | styling.py — Python twin of shared/lib/styling.rb. Spec-authorable dashboard |
| `scripts/lib/styling.rb` | styling.rb — Ruby twin of styling.py. Spec-authorable dashboard styling |
| `scripts/lib/trellis_emit.py` | TrellisEmit — the converter-agnostic emitter for Sigma's NATIVE element |
| `scripts/lib/trellis_emit.rb` | TrellisEmit — the converter-agnostic emitter for Sigma's NATIVE element |
| `scripts/lib/warehouse_transforms.py` | Warehouse-specific SQL transforms for Any-to-Any Migration Accelerator. |
| `scripts/lib/warehouse_transforms.rb` | Warehouse-specific SQL transforms for Any-to-Any Migration Accelerator. |
| `scripts/lib/zip_extract.rb` | zip_extract.rb — dependency-free ZIP reader for .twbx (and other zip) members. |
| `scripts/lint-render-integrity.rb` | Fail fast when a workbook code-representation contains a data element that |
| `scripts/pick-destination.rb` | Shared destination picker for the *-to-Any-to-Any Migration Accelerator. |
| `scripts/pick_destination.py` | Shared destination picker for the *-to-Any-to-Any Migration Accelerator (Python port). |
| `scripts/png_health.py` | Deterministic health check for PNG dashboard exports. |
| `scripts/probe-controls.rb` | probe-controls.rb — live flip test proving a workbook's controls actually |
| `scripts/record-visual-check.rb` | record-visual-check.rb — record the outcome of the MANDATORY Phase 6f |
| `scripts/refresh-token.sh` | Headless access-token refresh for the browser-login flow. |
| `scripts/register-plugin.rb` | register-plugin.rb — idempotent Sigma custom-plugin registration helper |
| `scripts/runtime_profile.py` | Resolve a migration skill's executable runtime profile. |
| `scripts/setup.py` | Persist Sigma credentials without requiring Ruby. |
| `scripts/setup.rb` | Store Sigma credentials so any coding agent can load them: |
| `scripts/sigma-export-png.py` | NOTE: authentication is resolved by the shared browser-first Sigma provider. |
| `scripts/verify-anchors.rb` | verify-anchors.rb — the MEASURED value bar for a converted workbook. |
| `scripts/verify-kpi-comparison-e2e.rb` | verify-kpi-comparison-e2e.rb — LIVE proof (needs creds) that the comparative |
| `scripts/verify-kpi-comparison-multirow-e2e.rb` | verify-kpi-comparison-multirow-e2e.rb — MULTI-ROW live proof (needs creds) for |
| `scripts/verify-layout-contract-e2e.rb` | verify-layout-contract-e2e.rb — LIVE go/no-go probe for the 2026-08-07 |
| `scripts/verify-master-detail-e2e.rb` | verify-master-detail-e2e.rb — LIVE GO/NO-GO proof of "master-detail |
| `scripts/verify-plugin-gauge-e2e.rb` | verify-plugin-gauge-e2e.rb — LIVE GO/NO-GO E2E proof of the Sigma custom |
| `scripts/verify-richness-surfaces-e2e.rb` | verify-richness-surfaces-e2e.rb — LIVE GO/NO-GO probe of the NEW WS3 |
| `scripts/verify-styling-surfaces-e2e.rb` | verify-styling-surfaces-e2e.rb — LIVE GO/NO-GO probe of dashboard-STYLING |
| `scripts/verify-trellis-survived.rb` | Round-trip guard for native trellis (SUPERSEDES #451 card-trellis). |
| `scripts/verify-warehouse.rb` | verify-warehouse.rb — RAW-MODE parity: verify the built workbook against the |
| `scripts/verify-ws4-e2e.rb` | verify-ws4-e2e.rb — LIVE GO/NO-GO probe for WS4 (docs/superpowers/specs/ |
| `scripts/verify-ws5-tabbed-e2e.rb` | verify-ws5-tabbed-e2e.rb — LIVE GO/NO-GO probe for WS5 (docs/superpowers/ |
| `scripts/visual-similarity.py` | Deterministic visual-similarity floor for Phase 6 parity verification. |

### Authoring skills (`authoring/`)
- [`authoring/custom-sql-to-data-model/`](authoring/custom-sql-to-data-model/SKILL.md)
- [`authoring/sigma-api/`](authoring/sigma-api/SKILL.md)
- [`authoring/sigma-data-models/`](authoring/sigma-data-models/SKILL.md)
- [`authoring/sigma-plugin-authoring/`](authoring/sigma-plugin-authoring/SKILL.md)
- [`authoring/sigma-workbooks/`](authoring/sigma-workbooks/SKILL.md)

## Credentials

Environment variables read by these scripts: `AGENT_VISION`, `AUTHORIZE_URL`, `AUTH_SERVER`, `BASE_URL`, `BASH_BIN`, `CLIENT_ID`, `CLI_TOKEN`, `FAKE_SIGMA_TOKEN`, `NEXT_PAGE_TOKEN`, `PAGE_TOKEN`, `PROGRAM_NAME`, `REGISTER_URL`, `RUN_WINDOWS_BROWSER_TESTS`, `SCRATCH_DIR`, `SIGMA_ALLOW_INSECURE_BASE_URL`, `SIGMA_API_TOKEN`, `SIGMA_AUTH_METHOD`, `SIGMA_AUTH_MODE`, `SIGMA_BASE_URL`, `SIGMA_CLIENT_ID`, `SIGMA_CLIENT_SECRET`, `SIGMA_CLI_PROFILE`, `SIGMA_CONNECTION_ID`, `SIGMA_E2E_KEEP`, `SIGMA_INSECURE_TLS`, `SIGMA_LOOP_ATTEMPT_CAP`, `SIGMA_PROBE_REPEATER_ELEMENT_ID`, `SIGMA_PYTHON`, `SIGMA_RUNTIME_PROFILE`, `SIGMA_SKIP_BOOTSTRAP_GATE`, `SIGMA_TEST_CONNECTION_ID`, `SIGMA_TOKEN_MINTED_AT`, `SIGMA_TOKEN_PROVIDER`, `SIGMA_TRIAGE_OVERRIDE`, `SIGMA_WORKDIR`, `SIGMA_WRITE_CONNECTION_ID`, `SOURCE_DATE_EPOCH`, `TABLEAU_PAT_NAME`, `TABLEAU_PAT_SECRET`, `TABLE_ID`, `TOKEN_URL`, `TU_HOST`, `VERIFY_ANCHORS_CLI`, `VISUAL_SIMILARITY_SCRIPT`, `WB_ID`.

## Runtime
Node 18+ for `.mjs`, Python 3.10+ for `.py`, Ruby 3.x for `.rb`. `MANIFEST.json` lists every file and its origin.
