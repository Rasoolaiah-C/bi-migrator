# Power BI / Fabric Assessment

A skill that inventories a Power BI / Fabric tenant and produces a
migration-readiness readout. Run it before deciding which Power BI reports to
migrate with BI Migrator.

**READ-ONLY.** Every call is a GET (plus one read-only Scanner-API probe). The
skill never writes to Power BI or to any migration target.

## What it produces

A directory (`/tmp/pbi-assessment-<tenant>/`) with:

- `readout.md` — a 12-section markdown report: environment counts, per-workspace
  on-capacity flags, **per-semantic-model DAX complexity** (measures / calc
  columns / calc tables / RLS / DirectQuery / warehouse sources), per-report
  visual complexity, refresh history, a value-ranked **migration shortlist**,
  and a per-report complexity table.
- `inventory.json` — raw environment + per-model + per-report metadata.
- `complexity.json` — per-report DAX/visual complexity scoring.
- `shortlist.json` — the migration shortlist as machine-readable JSON.
- `migration-plan.json` — per-report `recommended_path` + DM clusters, used to
  pick what BI Migrator converts.
- `raw-tmsl/`, `raw-pbir/` — decoded model + report definitions (delete after review).

Nothing in this directory is uploaded anywhere.

## Prerequisites

- A Power BI / Fabric account on the tenant you want to assess (any user — no
  admin role required for the core readout)
- Python venv at `/tmp/pbiauth` with `msal`, `requests`, `truststore` (shared
  with the `read-powerbi` scripts). Install: `pip install -r scripts/requirements.txt`
- A signed-in token cached at `/tmp/pbiauth/cache.bin` (any `read-powerbi`
  extract seeds it; otherwise the skill signs you in once via device code)

For the **usage axis** (views, distinct users), you need the **Fabric
Administrator** role. Without it the skill runs in complexity-only mode and says
so — it never fails.

## How to run

Follow [`SKILL.md`](./SKILL.md). The steps are:

1. Probe whether you have the Fabric Administrator role (gates the usage section)
2. Inventory workspaces, items, semantic models (TMSL), reports (PBIR), refresh history
3. Score per-report DAX-convertibility + visual complexity
4. *(admin only)* Pull per-report usage via the Activity Events API
5. Cross-tabulate into a value/cost-ranked migration shortlist
6. Render `readout.md` and the JSON files into `/tmp/pbi-assessment-<tenant>/`
7. Compose `migration-plan.json` for the BI Migrator hand-off

The DAX-convertibility scoring was calibrated against the original ATA
converters; treat it as relative effort, not a promise.

## Auth — the no-Entra-app recipe

This skill uses device-code sign-in against a Microsoft first-party public
client (the well-known PowerBI Desktop client), so it needs **no Entra app
registration and no admin consent**. `truststore.inject_into_ssl()` is
mandatory on corp networks that MITM-inspect TLS.

## What this is NOT

- **Not** a write tool. It cannot and will not modify Power BI or any target.
- **Not** a complete tenant audit. It covers the signals that matter for
  migration scoping, scoped to **what the signed-in user can access**. A
  tenant-wide sprawl scan needs the Scanner API (Fabric Administrator).
- **Not** the converter. It scopes; BI Migrator converts. The
  `migration-plan.json` is the hand-off between them.

## Privacy

This skill sends report/model metadata (not warehouse rows) through the
Anthropic API. Critically, it pulls **full TMSL (DAX expressions + RLS role
definitions)** and **PBIR (visual config)** — richer and more sensitive than the
Tableau assessment's `.twb` scan. See [`PRIVACY.md`](./PRIVACY.md) for the full
disclosure to review with your privacy/legal team before running.

## Reusing this for migration

Reports in `migration-plan.json` are pre-grouped into DM clusters (one target
data model per Power BI semantic model), so a cluster's reports can share a
single converted data model.
