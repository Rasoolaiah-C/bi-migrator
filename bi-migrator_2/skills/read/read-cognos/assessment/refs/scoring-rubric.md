# Cognos coverage scoring rubric

`score-coverage.mjs` classifies every feature into one of four buckets by
detecting the signals the original ATA Cognos converter
(`cognos.ts` + `cognos-report.ts`) acted on — the scoring is calibrated against
those converters. It does not run any converter; it mirrors what that converter
translated cleanly vs. flagged. Each detected gap is
recorded with a count, the reason, and the remediation shown in the readout.

## Buckets

| Bucket | Meaning | Converter behavior |
|---|---|---|
| **auto** | Converts cleanly, zero touch | emitted directly (table, column, metric, relationship, chart, control, supported DSL) |
| **hint** | Converts, but needs one one-time decision (no logic rebuild) | converts; a setup choice (land a file in the warehouse, dedupe layered subjects) |
| **manual** | Brief re-creation in the target | converter passes through + warns; you rebuild it by hand |
| **unhandled** | No clean target analog — needs a human design decision | converter emits a flagged placeholder + a loud warning |

## Cost / value / tag (same framework as every `*-assessment` skill)

- `cost  = 10·n_unhandled + 3·n_manual + 1·n_hint`
- `value = 10 · n_features`  *(proxy — CA exposes no view counts; see `usage-telemetry.md`)*
- `score = value / (1 + cost)`
- complexity: `n_unhandled>0 → high`; else `n_manual>0 → medium`; else `low`
- tag: `n_unhandled≥1 → needs-review`; else `(manual+unhandled)==0 → migrate-first`; else `score≥10 → easy-win`; else `moderate`
- `pct_auto_migratable = (n_auto + n_hint) / n_features` — hint is a decision, not rework, so it counts as auto-migratable.

## Module signals (from `cognos.ts`)

| Signal | Bucket | Reason | Remediation |
|---|---|---|---|
| query subject (`querySubject.ref` tail) | auto | → target warehouse table | — |
| plain column item / measure item (`usage:fact/measure` + `regularAggregate≠none`) | auto | → target column / measure | — |
| translatable calc — `total/average/count/min/max`, `if/then/else`, `_add_days`/`_add_months`/`_add_years`/`_days_between`/`extract`, `substring/substr/upper/lower/trim/substitute`, `\|\|`, `cast(… as char/text)`, `coalesce` | auto | maps via `translateCognosExpr` | — |
| single equi-join (`link.leftRef = link.rightRef`) | auto | → DM relationship | — |
| file-backed source (`useSpec.type:"file"`) | hint | uploaded file backs the module | land the file in the warehouse first (original upload is not re-downloadable via REST), then point the DM at the warehouse table |
| layered module (base + presentation subjects, `useSpec.type:"module"`) | hint | both layers convert | dedupe to the physical-table layer in the target to avoid redundant tables |
| `CASE … WHEN … END` | manual | converter maps searched `CASE`→nested `If()` and simple `CASE`→`Switch()`, but warns when nested/non-standard | budget a review pass; re-author by hand only where the warning fires |
| aggregate `… for …` scope | manual | partitioned aggregates don't convert directly — the plain aggregate is kept and the partition is dropped (with a warning) | re-create the grouping as a grouped visual, a model measure, or a custom-SQL source |
| composite / non-equi join (`link[]` length > 1, or expression with `and`/`or`/inequality) | manual | converter does single equi-joins only | re-create the relationship + keys by hand |
| `running-total`/`running-count`/`running-average`/`running-difference`/`moving-total`/`moving-average`/`rank`/`percentile`/`quantile`/`tertile` | unhandled | window/running calc | `running-*`/`moving-*`/`rank` map onto the target's window functions with any `for` partition needing a check; the rest need hand authoring |
| `GetResourceString(...)` | unhandled | localization-resource lookup | replace with the literal label or model a lookup table |
| unmapped `bareword()` function | unhandled | no confirmed target mapping | review/translate by hand |

## Framework Manager signals (from `cognos-fm.ts`)

Scored **whole-model**, while the converter runs one presentation subject area at a time
(`cli.mjs model.xml --list`). Treat these counts as the estate-wide size and gap profile,
not a single migration unit. Input is `model.xml` — the `.cpf` is only a workspace pointer,
and `IDlog.xml` / `log.xml` are edit history.

| Signal | Bucket | Reason | Remediation |
|---|---|---|---|
| query subject (any layer) | auto | resolves to a target warehouse table or custom-SQL source, scoped per subject area | — |
| table passthrough (`Select * From [ds].TABLE`) | auto | → warehouse-table source, fully qualified from the `<dataSource>` catalog/schema | — |
| alias shortcut (`treatAs: alias`) | auto | a role-playing dimension becomes its own target table, keeping join grain correct; a presentation shortcut resolves through | — |
| passthrough query item (bare `refobj` / `refobjViaShortcut`) | auto | a plain physical column — no translation needed (~95% of items on real models) | — |
| equi-join / composite join (`mincard`/`maxcard`) | auto | → DM relationship (source = many side); a multi-column equi-join becomes one relationship with several key pairs | — |
| custom-SQL query subject | hint | query subject defined by a query, not a table | converts to a `sql` source with `[ds].TABLE` rewritten to `catalog.schema.table`; review the statement — warehouse dialect differences are not translated |
| `determinant` | hint | declares uniqueness / multi-grain aggregation | not converted; verify aggregate correctness where a dimension joins at more than one grain |
| embedded model filter (`filterDefinition`) | manual | filter applied on every query | not applied to the target model; re-create as a data-model filter if it is a governance rule |
| `parameterMap` | manual | session-parameter substitution | not translated; review any SQL or filter that depends on it |
| `securityView` | manual | package-scoped include/exclude/hide over model objects — **object** security, not row-level | re-create as target folder/document permissions or column-level security (not row-level security) |
| non-equi join | manual | condition is not a conjunction of equalities | only equi-joins convert; re-create by hand or push into a custom-SQL source |
| runtime macro in query-subject SQL (`#sq($account.personalInfo.email)#`) | unhandled | FM's row-level-security idiom, passed through **verbatim** | the statement will NOT execute until you replace it (→ `CurrentUserEmail()`) and apply the rule via the RLS flow. A model still containing `#…#` is unshippable |
| DMR `dimension` / hierarchy / level | unhandled | OLAP dimensional metadata | no hierarchy equivalent is converted; re-author drill paths in the target report |
| logical subject spanning several physical tables | unhandled | not expressible as one target table source | converter sources from the dominant table and reports the dropped items; split the subject or author a custom-SQL source |

## Report signals (from `cognos-report.ts` + `format-shapes.md`)

| Signal | Bucket | Reason | Remediation |
|---|---|---|---|
| `<list>` | auto | → target table | — |
| `<crosstab>` | auto | → target pivot/matrix | — |
| RAVE2 viz `clusteredBar/stackedBar/clusteredColumn/stackedColumn/line/spline/area/pie/donut/clusteredCombination/bubble/scatter` | auto | → native target chart | — |
| `tiledmap` | auto | → target region-map / point-map | — |
| `prompt('p')` / `?p?` | auto | → target filter control | — |
| `Total(x)` / `Summary(x)` footers | auto | → `Sum([x])` etc. | — |
| detail / summary filter | manual | not auto-applied | re-create as a target visual/page filter |
| drill-through | manual | — | re-implement as a target action |
| runtime macro `# … prompt(…,'token') … #` | unhandled | builds the column/SQL at runtime (e.g. swap-measure picker) | model as a target parameter/control plus a switch expression; flagged as a placeholder |
| `treemap` / `network` / `wordcloud` / `packedBubble` | unhandled | no common native target visual | data preserved as a flagged table; re-pick the closest target visual |
| `rank()` in a data item | unhandled | window function | re-author as a rank window function in the target |

## Calibrating against the bundled samples

Running against `fixtures/` (plus `sample-data-module.module.json`, which no longer ships with this skill: it is in the BI Migrator project at `test-data/cognos/direct/`) should flag, at minimum:
- **go-sales-performance** — the swap-measure runtime macro (multiple `#…prompt(…,'token')…#`).
- **sales-overview**, **hospital-admissions** — `rank()` + `treemap`.
- **global-sales** — `network` viz; **product-line-revenue** — `wordcloud` + `packedBubble`.
- **hospital** module — `GetResourceString` localization.
- **telco-churn**, **sample-data-module**, **hospital** modules — `CASE…WHEN…END`.
- **prof-services** module — an aggregate `… for …` window scope.

If those don't show up, the scorer regressed.
