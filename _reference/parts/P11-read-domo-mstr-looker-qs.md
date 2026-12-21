# P11 — Read skills: Domo, MicroStrategy, Looker, QuickSight

Partition: `BIM_Agents/read/read-domo/` (74 files), `read-microstrategy/` (24), `read-looker/` (71), `read-quicksight/` (32).
ROOT = `bi-migrator_1/`. All paths below are relative to `ROOT/BIM_Agents/read/` unless stated.
(Written incrementally; sections appended as files are read.)

## 0. Common context (all four skills)

- Each `read-<tool>/` is a Claude Code "read skill" consumed by the `bi-read-handoff` agent (Pre-check stage, run folder `01-read/`).
  Standard procedure in every SKILL.md: (1) optional `assessment/` sub-skill to inventory & shortlist; (2) run entry-point scripts from the skill folder,
  raw artifacts → `<run>/01-read/raw/`, script outputs → `<run>/01-read/native/`; (3) (Domo only here) land non-warehouse data via `extract-to-warehouse/`;
  (4) hand-off: agent maps native outputs to `<run>/01-read/source-extract.json` per `contracts/source-extract.md` (copy expressions verbatim).
- No reader script emits `source-extract.json` directly (BIM_Agents/README "Provenance and limits").
- `MANIFEST.json` = `{skill, file_count, copied_from{<ATA plugin path>: [files]}, skipped_variants}`; `file_count` counts files excluding SKILL.md and MANIFEST.json themselves.
- 9-Dec Sigma removal (HANDOVER.md §"What changed on 9-Dec"): Sigma-only files deleted from read-*; `domo_sigma_util.rb` → `domo_util.rb`; `sigmaKindHint` → `kindHint`; Looker LookML→Sigma converter + readiness audit deleted; QuickSight token model deleted; MicroStrategy assessment path fixed to use own `scripts/`. Only remaining "sigma" text should be MANIFEST `copied_from` keys. Known gap: `domo-import-to-snowflake` expects `discovery/dataset-map.json`.
- Compiler path (HANDOVER "2–6 Dec"): `BIM_Agents/compile/frontends/<tool>-direct/` are code readers that read tool files straight to the neutral summary — Looker, QuickSight direct (first, `--reader auto`); Domo & MicroStrategy direct readers added 9-Dec, ATA `<source>-to-powerbi` vendored converter is fallback. Those frontends are separate from these skill folders (see reverse-dep sections).

