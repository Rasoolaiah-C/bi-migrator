# BI Summary → Amazon QuickSight

Builder: `scripts/lib/quicksight/qskit.mjs` (`QsKit`, source-neutral). Deploy:
`qsdeploy.mjs` (`deploy`, AWS CLI). Parity: `qsparity.mjs`.

## Build order (Node driver written by the write agent)
```js
import { QsKit, writeOutputs, migrationReportMd } from '../scripts/lib/quicksight/qskit.mjs';
const kit = new QsKit({ tool: 'bi-summary', name });
const ds = kit.dataset({ key, name, connection });                 // one dataset per fact table (+ its dimensions)
const p  = kit.physical(ds, { kind: 'table'|'sql', catalog, schema, table, sql, name, columns });
const leaf = kit.leaf(ds, p, alias);  kit.join(ds, left, right, 'LEFT', [[lcol, rcol]], alias);  kit.finish(ds, root);
kit.calc(ds, name, expr, { kind, agg });                            // calculated fields (row or aggregate)
kit.param(name, { type, defaults });                                // parameters
const sh = kit.sheet(pageName);
kit.visual(sh, kind, { title, <wells>: [kit.field(ds, col, 'dim'|'measure', { agg })] }, box);
kit.filterGroup(sh, [kit.categoryFilter(ds, col, {...})]); kit.filterControl(sh, filter, { kind });
const res = kit.build({ sources }); writeOutputs(outDir, res, { reportMd: migrationReportMd(res, { tool: 'bi-summary', source: name }) });
```
Visual kinds (`VISUAL_KINDS`): `kpi gauge bar line pie table pivot combo scatter heatmap
treemap funnel waterfall filledMap geoMap`. A visual cannot mix fields from two datasets,
so plan datasets around each page's facts.

## Formulas (neutral → QuickSight calculated field)
| Neutral | QuickSight |
|---|---|
| `${Table.Col}` | `{Col}` (column of the dataset) |
| `${param:Name}` | `${Name}` |
| `SUM AVG MIN MAX` / `COUNT` / `COUNT_DISTINCT` / `MEDIAN` | `sum avg min max` / `count` / `distinct_count` / `median` |
| `CASE WHEN c THEN a ELSE b END` | `ifelse(c, a, b)` (more args for more branches) |
| `COALESCE` | `coalesce` |
| `x / NULLIF(y, 0)` | `ifelse(y = 0, NULL, x / y)` |
| `DATE_TRUNC('month', d)` | `truncDate('MM', d)` |
| `DATEADD('year', n, d)` / `DATEDIFF('day', a, b)` | `addDateTime(n, 'YYYY', d)` / `dateDiff(a, b, 'DD')` |
| `\|\|` | `concat(a, b)` |
| `IN (...)` | `in(x, [a, b])` |

## Structured fields
| Summary | QuickSight |
|---|---|
| metric `filters` | `sumIf(value, condition)`, `countIf` |
| `grain: fixed [dims]` | `sumOver(sum({v}), [{d1}, {d2}], PRE_AGG)` |
| `ignore_filters_on` | `PRE_FILTER` calculation level, or scope the FilterGroup away from the visual |
| `running_total` | `runningSum(sum({v}), [{d} ASC])` |
| `rank` / `dense_rank` | `rank([sum({v}) DESC])` / `denseRank(...)` |
| `percent_of_total` | `percentOfTotal(sum({v}))` |
| `moving_average` | `windowAvg(sum({v}), [{d} ASC], n, 0)` |
| `lookup / difference` | `lag(sum({v}), [{d} ASC], 1)` / `difference(...)` |
| `prior_year` | `periodOverPeriodLastValue(sum({v}), {d}, YEAR, 1)` |
| `ytd / mtd` | `periodToDateSum({v}, {d}, YEAR)` |

## Report and deploy
- `filters` → FilterGroups scoped to `applies_to` visuals/sheets. User controls via `filterControl` (dropdown, date range, slider).
- `position` (12-col) → `box {x, y, w, h}` in px; QsKit maps it onto the 36-column free-form grid.
- `security` → RLS permission dataset (user/group → allowed values). Attribute rules need a mapping table.
- Deploy: `node -e` call to `qsdeploy.deploy({ work, account, region, owner })`, which creates the data source, datasets, analysis and dashboard. Parity: `qsparity.compareVisual` against exported visual CSVs.
