# BI Summary → Sigma

Canonical spec shapes: `authoring/sigma-data-models/` (data model) and
`authoring/sigma-workbooks/` (workbook). Always check the field shapes there; this file
only maps summary concepts to Sigma constructs.

## Build order
1. Auth: `authoring/sigma-api/` (`scripts/get_token.py`, `scripts/browser-login.sh`).
2. Connection: find the Sigma connection for `data_sources[]` (GET `/v2/connections`), and check each `tables[].physical` exists (`authoring/sigma-api/scripts/list-table-columns.sh`).
3. Reuse check: `scripts/find-or-pick-dm.rb` lists existing data models over the same tables before you build a new one.
4. **Data model** (one per summary): warehouse-table elements for `tables`, `relationships`, calculated columns for `calculated_fields`, `metrics`, DM-level fixed `filters`, column-level security. POST via the data-models API.
5. Read back the DM (GET its spec) and confirm every column/metric compiled. Fix and re-post before continuing.
6. **Workbook**: one page per `pages[]`, elements sourced from the DM, controls for user filters and parameters, layout last. Validate with `authoring/sigma-workbooks/scripts/validate-spec.sh`, POST `/v2/workbooks/spec`, then `verify-workbook.sh`.
7. Parity: `scripts/verify-warehouse.rb`, `scripts/verify-anchors.rb`, `scripts/probe-controls.rb`. Optional visual QA: `scripts/sigma-export-png.py`, `visual-similarity.py`.
8. RLS last: user attributes + filter (see security below).

## Formulas (neutral → Sigma)
| Neutral | Sigma |
|---|---|
| `${Table.Col}` | `[Table/Col]` in a DM with relationships, `[Col]` inside the same element |
| `${metric:Name}` | reference the metric by name `[Name]` where metrics are available, else inline its formula |
| `${param:Name}` | `[Name]` (the control id / name of the parameter control) |
| `SUM AVG MIN MAX MEDIAN` | `Sum Avg Min Max Median` |
| `COUNT` / `COUNT_DISTINCT` | `Count` / `CountDistinct` |
| `CASE WHEN c THEN a ELSE b END` | `If(c, a, b)` (nest for multiple branches) or `Switch(...)` |
| `COALESCE` / `ZEROIFNULL` | `Coalesce` / `Zn` |
| `x / NULLIF(y,0)` | `x / y` (Sigma returns null on divide by zero); keep `If(y = 0, Null, x / y)` when explicit |
| `DATE_TRUNC('month', d)` | `DateTrunc("month", d)` |
| `DATEADD('year', n, d)` / `DATEDIFF('day', a, b)` | `DateAdd("year", n, d)` / `DateDiff("day", a, b)` |
| `\|\|` / `CONCAT` | `&` / `Concat` |
| `'text'` | `"text"` |
| `IN (...)` | `In(x, a, b, …)` |

## Structured fields
| Summary | Sigma |
|---|---|
| metric `filters` | `SumIf(value, condition)`, `CountIf(condition)`, or `Sum(If(cond, value))` |
| `grain: fixed [dims]` | a child/grouped element at that grain, then `Lookup(...)` back. Or, inside a table element, put the calc at the grouping level for `dims` |
| `grain: include/exclude` | grouping levels in the element (calc at a finer/coarser grouping level) |
| `ignore_filters_on` | compute in an element whose filters exclude those controls (control targets), or a grouping-level calc above the filtered level. Note as `adapted` if approximate |
| `window: running_total` | `CumulativeSum([m])` within the sort/grouping |
| `window: rank / dense_rank` | `Rank([m], "desc")` / `RankDense(...)` |
| `window: percent_of_total` | `PercentOfTotal([m])` |
| `window: moving_average` | `MovingAvg([m], preceding, following)` |
| `window: lookup / difference` | `Lag([m], n)`, `[m] - Lag([m], 1)` |
| `time_intelligence: prior_year / prior_period` | metric `timeline` (DM) or `DateLookback([m], [date], 1, "year")` |
| `ytd / qtd / mtd` | `SumIf` with `DateTrunc` bounds, or the metric timeline comparisons |

## Model and report
| Summary | Sigma |
|---|---|
| `tables[].physical.table` | warehouse-table element; `physical.sql` → custom SQL element |
| `relationships` | DM relationships (many-to-one from fact to dimension) |
| `calculated_fields` | calculated columns on the element of `table` |
| `metrics` | DM `metrics[]` on the home table element (+ `format`) |
| `parameters` | workbook controls (number/text/list/date) referenced in formulas |
| `filters` (fixed) | DM element filter; (user) workbook control targeting the elements in `applies_to` |
| `pages` | workbook pages; `kind` → `kpi` = KPI element, `bar/column/line/area/combo/pie/donut/scatter/map_*/funnel/gauge` = chart kinds, `table` = table element, `pivot` = pivot table, `text` = text element |
| `position` (12-col grid) | workbook layout grid (Sigma uses 24 columns: double `col` / `width`) |
| `interactions.cross_filter` | control targets / element actions |
| `security` | user attributes + `CurrentUserAttributeText("region")` / `CurrentUserEmail()` in a DM row filter |
