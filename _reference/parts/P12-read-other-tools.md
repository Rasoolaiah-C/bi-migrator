# P12 — Read skills: Cognos, GoodData, Hex, Metabase, Mode, Omni, Sisense, Spotfire, Streamlit, ThoughtSpot

Partition: `BIM_Agents/read/read-{cognos,gooddata,hex,metabase,mode,omni,sisense,spotfire,streamlit,thoughtspot}/`
(ROOT = `bi-migrator_1/`). Written section by section; each tool follows the 9-part structure
(Overview, Tree, File-by-file, Rubric, Flows, Dependency edges, Glossary/env, Warnings, Assumptions).

## 0. Common context (applies to all 10 tools)

- **Role.** A read skill is a folder of markdown + scripts that a Claude Code agent (`agents/bi-read-handoff`) is pointed at
  during the BI Migrator **Pre-check** stage (run folder `01-read/`). The server links (not copies) the skill folder into a
  per-run plugin and sets `SKILLS_HOME` to `BIM_Agents/` (BIM_AGENTS.md "Stages"). The agent reads `SKILL.md`, runs the
  scripts, and itself writes `01-read/source-extract.json` (the reader scripts emit native formats only; README "Provenance").
- **How the server finds a skill.** `server/bim_mcp/paths.py:38 read_skill(tool_key)` → `read/read-<tool_key>`;
  `server/bim/pipeline/agent.py:230` puts `read/read-{ctx.read_key}` into the agent prompt; `server/bim/pipeline/needs.py:73`
  lists "read-<key> skill" as a run prerequisite; `server/bim/platforms.py:84` names the route
  `read-<rk> → bi-summarizer → write-<wk>`. The catalog entries are in `server/bim/catalog/seed.json` (kind `skill`,
  `source: read/read-<tool>`, `builtIn: true`, usedBy "Migration agent") and `server/bim/catalog/capability-matrix.json`
  (a copy of `BIM_Agents/capability-matrix.json`).
- **No server/compiler code imports any file of these 10 skills.** Grep across `server/`, `BIM_Agents/compile/`, `BIM_Agents/agents/`
  and `web/src` finds only: catalog/matrix entries, `web/src/app/core/customize.store.ts` (names read-gooddata/read-thoughtspot
  as UI examples), `BIM_Agents/compile/frontends/cognos-direct/model.mjs` + `compile/tests/frontend-cognos-direct.test.mjs`
  (comments saying fixtures are copies of `read-cognos/samples`). The compiler (`BIM_Agents/compile/frontends/<tool>-direct/`)
  re-implements reading in Node and uses its **own** fixture copies under `compile/tests/fixtures*/<tool>/`, and
  `server/tests/test_compiled_sources.py:26-30` uses those fixture names (`mode/e2e-sales`, `hex/complex-retail`, …).
  So every script/sample in this partition is **"used by agents only"** (via SKILL.md instructions) or **nothing**.
- **capability-matrix.json `read` entries** (origin_maturity): cognos live, gooddata live, hex live, metabase live,
  mode foundation, omni foundation, sisense live, spotfire foundation, streamlit gold, thoughtspot live. All have
  `assessment: true`, `extract_to_warehouse: false`.
- **Compiler status (HANDOVER):** direct readers exist for ThoughtSpot, Omni, Mode, Hex, Metabase, Streamlit (2–6 Dec) and
  Sisense, GoodData, Spotfire, Cognos (9 Dec). Cognos has no ATA fallback; `compiled.py` treats Cognos as compiled.
- **`dup-dashboards.py` (288 lines)** is a byte-identical shared file present in 9 of the 10 skills (all except Sisense). It is
  documented once in §0.1 and referenced from each tool.
- **`copied_from`** in each MANIFEST.json records the original path inside the ATA ("any-to-any accelerator") plugin
  repository; the only remaining "sigma" strings in `read-*` are these keys (HANDOVER 9-Dec).

### 0.1 Shared file: `assessment/scripts/dup-dashboards.py` (288 lines, md5 7adc83b7…, identical in 15 read skills)

Present in this partition at `read-{cognos,gooddata,hex,metabase,mode,omni,spotfire,streamlit,thoughtspot}/assessment/scripts/dup-dashboards.py`
(**not** in read-sisense). Also in read-domo, looker, microstrategy, powerbi, qlik, quicksight.

- **Purpose.** Tool-neutral duplicate/consolidation detector for an assessment readout: "these N dashboards look like
  the same report rebuilt — migrate once". Pure (no network).
- **Input.** JSON list `[{id, name, sources[], fields[], viz[], usage}]` (only `id`+`name` required); a dict is tolerated
  as `{"dashboards"|"liveboards"|"items": [...]}` (`main`, :261-263). With `--render`, input is an already-detected
  `{groups, summary}` or a wrapper with `duplicate_dashboards` (:256-258).
- **Constants.** `_VARIANT` (:37-42) — name tokens stripped before comparing (copy, v2, final, q1, month names, years 2018–2026,
  monthly…). `EMIT_FLOOR=0.45` (:46), `CONSOLIDATE_FIELD=0.70` (:49), `CONSOLIDATE_SOURCE=0.50` (:50), `REVIEW_SCORE=0.55` (:51).
- **Functions.**
  - `_norm_name_tokens(name)` :54 — lowercase, split on non-alnum, drop variant tokens and pure digits; falls back to all tokens.
  - `_norm_set(xs)` :60 — set of lowercase alnum-only keys.
  - `_jaccard(a, b)` :69 — 0 when either empty.
  - `_prep(dashboards)` :77 — normalises each dashboard.
  - `_pair_score(a, b)` :92 — weights name .30, field .40, viz .10, source .20, renormalised onto signals present in **both**;
    returns `(score, {name_similarity, field_overlap, viz_overlap, source_overlap})`.
  - `detect(dashboards)` :112 — union-find over pairs that pass the **pooling guard** (share a source OR name Jaccard ≥ 0.6)
    and score ≥ EMIT_FLOOR; groups = connected components ≥ 2; recommendation `consolidate` when weakest pair's field
    overlap ≥ .70 and source overlap ≥ .50, else `review`; members sorted by usage desc (survivor first);
    `conversions_avoided = size-1`. Returns `{groups, summary:{dashboards_scanned, duplicate_groups, dashboards_in_groups, conversions_avoided}}`.
  - `render_md(result)` :189, `render_html(result)` :209 (inline-styled `<section class="dup-dashboards">`), `_esc(t)` :236.
  - `main()` :240.
- **CLI.** `--in <file|->` (required), `--out`, `--html`, `--md` (Markdown to **stderr**), `--md-stdout`, `--html-stdout`, `--render`.
  Always writes a `[dup-dashboards] N group(s), M conversion(s) avoidable` line to stderr.
- **Defects.** Docstring (:26) says `--md` prints to stdout; code (:245, :281) prints to stderr. The `elif max_score >= REVIEW_SCORE`
  branch (:158-161) and the `else` both yield `"review"` — `REVIEW_SCORE` has no effect (dead logic). Docstring lists the
  original 7 tools; it is copied into 15.
- **Callers in this partition:** Cognos `score-coverage.mjs:539` (subprocess `python3`), Spotfire `assess.py:730` — **broken path**
  (looks in `read-spotfire/scripts/dup-dashboards.py`, file is in `assessment/scripts/`; see Spotfire), ThoughtSpot
  `scan.py:256` and `render_html.py:28` (importlib). Hex/Mode/Omni assessment SKILL.md mention it as a manual step.
  GoodData, Metabase, Streamlit ship it but no script in their skill calls it (Metabase's `score-coverage.mjs` – checked below).
- **Importance:** 25% (readout nicety; never in the migration path). Reverse deps: agents only.

