# 14 Compile frontends — direct readers A (cognos-direct, domo-direct, gooddata-direct, hex-direct, looker-direct)

## Scope

All paths relative to R = `BIM_Agents/compile/frontends/`. All files are hand-written ES modules (`.mjs`), all read fully, line by line.

| path | bytes | lines | kind | status |
|---|---|---|---|---|
| `cognos-direct/index.mjs` | 10905 | 158 | code | read fully |
| `cognos-direct/core.mjs` | 18420 | 276 | code | read fully |
| `cognos-direct/expr.mjs` | 13055 | 249 | code | read fully |
| `cognos-direct/lower.mjs` | 16139 | 265 | code | read fully |
| `cognos-direct/model.mjs` | 32089 | 449 | code | read fully |
| `cognos-direct/report.mjs` | 33054 | 455 | code | read fully |
| `cognos-direct/xml.mjs` | 3805 | 74 | code | read fully |
| `cognos-direct/zip.mjs` | 1597 | 32 | code | read fully |
| `domo-direct/index.mjs` | 53060 | 733 | code | read fully |
| `domo-direct/beast.mjs` | 23655 | 392 | code | read fully |
| `gooddata-direct/index.mjs` | 72977 | 943 | code | read fully |
| `gooddata-direct/lower.mjs` | 14892 | 207 | code | read fully |
| `gooddata-direct/maql.mjs` | 12075 | 236 | code | read fully |
| `hex-direct/index.mjs` | 26360 | 328 | code | read fully |
| `looker-direct/index.mjs` | 89615 | 1268 | code | read fully |
| `looker-direct/sql.mjs` | 13020 | 187 | code | read fully |

16 files, ~6,200 lines. No byte-identical duplicates (md5sum checked; `cognos-direct/zip.mjs` md5 `8fe2413f…` differs from `vendor/ata-powerbi/zip.mjs` / `tableau/vendor/powerbi/zip.mjs` `413a3076…`; `cognos-direct/xml.mjs` `e3375166…` differs from `tableau/vendor/xml.mjs` `72608f3c…` — they are independent small XML/zip readers, not copies).

## Overview

Every "direct" frontend turns one BI tool's own export files into the neutral `bi-summary.json` contract (summary_version 1.0) **without** going through the ATA converter / Power BI model route. Each exposes one async entry point `xxxDirectToSummary(input, opts) -> { summary, residue }`, registered in `BIM_Agents/compile/compile.mjs` `DIRECT` map:

```
compile.mjs DIRECT = {
  looker:   { dir: 'looker-direct',   fn: 'lookerDirectToSummary' },
  hex:      { dir: 'hex-direct',      fn: 'hexDirectToSummary' },
  domo:     { dir: 'domo-direct',     fn: 'domoDirectToSummary' },
  gooddata: { dir: 'gooddata-direct', fn: 'gooddataDirectToSummary' },
  cognos:   { dir: 'cognos-direct',   fn: 'cognosDirectToSummary' },   // only route for Cognos (no ATA)
  ... (tableau, thoughtspot, quicksight, omni, mode, metabase, streamlit, sisense, microstrategy, spotfire: other slices)
}
```

How compile.mjs calls them (`readSource(a, opts, report)`, compile.mjs:79-104):

```
compile({from, to, app, run, sources?, extract?, name?, data-folder?, reader?})
  └ stage summary|all:
      sources  = JSON.parse(--sources file)            (else undefined)
      extract  = <run>/01-read/source-extract.json     (if it exists, or --extract)
      feOpts   = { sources, dataFolder: a['data-folder'], name: a.name, extract }
      readSource:
        mode = --reader (auto|direct|ata), default auto
        if mode=='ata' or !hasDirect(from) -> ATA route (FRONTENDS[from]); Cognos has none -> error
        else  res = await import(`./frontends/${dir}/index.mjs`)[fn](path.resolve(app), feOpts)
              validateSummary(res.summary) must be ok, else throw
              report.reader = { used: 'direct' }
        on throw: mode=='direct' -> rethrow; auto -> console.error('fallback: the direct X reader failed (...)') and ATA route
      summary.generated_by = { tool:'bim-compile', route, at }
      resolveResidue(summary, res.residue, {mode: --llm off|claude, ...})   (core/fallback.mjs)
      validateSummary -> write 02-summary/bi-summary.json, bi-summary.md, review.md
```

Note: compile.mjs never passes `dialect` (Cognos), `dataFolder` is passed but only some readers use it.

Common contract shared by all five readers (all import from `../../core/neutral.mjs`):
- `N` node builders, `render`, `tidy`, `walkN`, `refsIn`, `pretty`, `english`, `structureEnglish`, `Residue` (Error subclass: "can't lower faithfully -> fallback lane").
- Neutral formula text = ANSI SQL-like with `${Table.Column}`, `${metric:Name}`, `${param:Name}`, `${field:...}` references.
- An item that can't be lowered is emitted as a metric/calculated field with `formula: null`, `confidence: 'unresolved'`, a gap (`severity: 'degraded'`) and a `residue[]` entry `{ id, kind, name, source_expression, reason }` that `core/fallback.mjs` (`resolveResidue`) later tries to fill (LLM or placeholder).
- `confidence`: `exact` | `interpreted` (with `notes`) | `unresolved`.
- Optional `extract` (BI Migrator Read agent output `01-read/source-extract.json`) is reconciled so every extract id is either mentioned in the summary, tagged via `source_refs`, or listed as a gap "Source X has no counterpart in this summary."

Per-reader pipelines (detail in File-by-file):

```
cognos-direct:  file|folder|.zip ─cognosFiles─> [{name,text}]
                 classify: JSON {querySubject|useSpec}=data module | JSON {pages[].blocks..}=print blueprint
                           XML <project>=Framework Manager | XML <report>=report spec
                 Reader(core.mjs) ← model.mjs readDataModule / readFrameworkManager
                                 ← lowerCalc for every model calc   (expr.mjs parse → lower.mjs)
                                 ← report.mjs readReport (queries, prompts, layout → pages/visuals/filters)
                                 ← index.mjs readBlueprint
                 → summary + residue
domo-direct:    folder/file ─> cards (JSON), pages, datasets (schema JSON / CSV), Beast Modes
                 beast.mjs parseBeast (MySQL-ish) → isAggregate → lowerRow / lowerMetric
gooddata-direct: declarative layout (ldm, analytics: metrics/insights/dashboards) JSON/YAML
                 maql.mjs parseMaql → lower.mjs lowerMetric (BY ALL → grain, WHERE → filters, FOR PREVIOUS → time intelligence)
hex-direct:     project YAML → cells (SQL / input / chart / table / python) ; SQL via mode-direct/common.mjs + looker-direct/sql.mjs lowerSql
looker-direct:  LookML (.lkml/.lookml + dashboards) → own LookML parser → views/explores/dashboards
                 sql.mjs lowerSql (SQL expr with ${TABLE}/${field} refs → neutral)
```
