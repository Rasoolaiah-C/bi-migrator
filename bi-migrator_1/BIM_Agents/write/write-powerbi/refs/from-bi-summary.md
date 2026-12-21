# BI Summary → Power BI (PBIP)

Builder: `scripts/lib/powerbi/kit.mjs` (`PbiKit`, source-neutral). Formula translator:
`scripts/lib/powerbi/sqlexpr.mjs` parses the summary's neutral formula straight to DAX.

## Build order (a small Node driver, `build/driver.mjs`, written by the write agent)
```js
import { PbiKit, writeOutputs, migrationReportMd } from '../scripts/lib/powerbi/kit.mjs';
import { parseSql, toDax, TranslationGap } from '../scripts/lib/powerbi/sqlexpr.mjs';
const kit = new PbiKit('bi-summary');
// 1 tables:      kit.addTable({ name, conn, rel, columns })
//                  conn = { class: 'snowflake'|'databricks'|'bigquery'|'redshift'|'postgres'|'sqlserver'|…, server, dbname, schema, warehouse, httpPath, project }
//                  rel  = { kind: 'table', database, schema, table } | { kind: 'sql', sql }
// 2 columns:     kit.addColumn(table, { name, dataType: 'string'|'int64'|'double'|'dateTime'|'boolean', sourceColumn, format })
// 3 relations:   kit.addRelationship({ from: [manyTable, column], to: [oneTable, column], active, bothDirections })
// 4 calc fields: kit.addCalcColumn(table, { name, dax })      dax = toDax(parseSql(formula, {refs:[REF]}), {mode:'row', ...}).dax
// 5 metrics:     kit.addMeasure(home, { name, dax, format })  mode:'measure', then wrap grain / filters / window / time (below)
// 6 parameters:  kit.addParameter({ name, dataType, values | min,max,step, current })
// 7 pages:       const p = kit.page(name); kit.visual(p, { kind, title, category, series, values, rows, columns, x, y, size, position, filters, topN })
// 8 output:      const res = kit.result(name); writeOutputs(outDir, res, { reportMd: migrationReportMd(res, { tool: 'bi-summary', source: name }) })
```
`REF = /^\$\{([^}]+)\}/`. `ctx.resolve(node)` receives `{ t: 'ref', name: 'Orders.Sales' }`
(the text inside `${…}` is in `node.name`). Resolve `Table.Col` → `{kind:'column', table, column, type}`,
`metric:Name` → `{kind:'measure', measure}`, `param:Name` → `{kind:'dax', dax:'[Name Value]'}`.
`TranslationGap` → `kit.addPlaceholder(...)` plus a gap. Never hand-write approximate DAX.

Read the exact option names in `kit.mjs` (`addTable`, `visual` spec comment) before writing the driver.

## Structured fields → DAX wrappers (base = translated formula)
| Summary | DAX |
|---|---|
| `filters: [c1, c2]` | `CALCULATE(base, KEEPFILTERS(c1'), KEEPFILTERS(c2'))` (c' = row-mode DAX of the condition over its column) |
| `grain: fixed [dims]` | `CALCULATE(base, ALLEXCEPT(Home, dims))`. For a row-level use, a calculated column with `CALCULATE(base, ALLEXCEPT(...))` |
| `grain: include [d]` | `SUMX(VALUES(T[d]), base)` (outer aggregation per English) |
| `grain: exclude [d]` | `CALCULATE(base, REMOVEFILTERS(T[d]))` |
| `ignore_filters_on` | `REMOVEFILTERS(T[c])` per column; `["*"]` → `REMOVEFILTERS()` / `ALL(Home)` |
| `window: running_total` order by date | `CALCULATE(base, FILTER(ALLSELECTED(T[d]), T[d] <= MAX(T[d])))` |
| `window: rank` | `RANKX(ALLSELECTED(T[dim]), base, , DESC, Dense)` |
| `window: percent_of_total` | `DIVIDE(base, CALCULATE(base, ALLSELECTED(T[dim])))` |
| `window: moving_average` | `AVERAGEX(WINDOW(-n, REL, 0, REL, ALLSELECTED(T[d]), ORDERBY(T[d])), base)` |
| `window: lookup/difference` | `OFFSET(-1, ...)` inside `CALCULATE`, or `base - CALCULATE(base, OFFSET(...))` |
| `time_intelligence: prior_year` | `CALCULATE(base, SAMEPERIODLASTYEAR('Date'[Date]))` (needs a date table; add one with CALENDAR if absent) |
| `ytd / qtd / mtd` | `TOTALYTD / TOTALQTD / TOTALMTD(base, 'Date'[Date])` |
| `rolling n unit` | `CALCULATE(base, DATESINPERIOD('Date'[Date], MAX('Date'[Date]), -n, UNIT))` |

## Model and report
| Summary | Power BI |
|---|---|
| `tables[].physical` | Power Query partition via `mquery.mjs` (`partitionM`); `{sql}` → native query |
| `relationships` | many-to-one single-direction; `many_to_many` → `bothDirections` + gap note |
| `parameters` | what-if parameter table + slicer (`addParameter`) |
| fixed `filters` | report-level filter or measure filter; user filters → `slicer` visuals |
| visual `kind` | `kpi`→card, `bar`→bar, `column`→column, `stacked_*`→`stacked:true`, `line`, `area`, `combo`, `pie`, `donut`, `scatter`, `map_point`→map, `map_filled`→filledMap, `pivot`→matrix, `table`, `treemap`, `funnel`, `gauge`, `waterfall`, `text`, `filter_control`→slicer |
| `position` (12-col) | `PbiKit.grid({col,row,width,height}, {cols:12, rowH:40})` |
| `security` | RLS role: rule → DAX filter with `USERPRINCIPALNAME()` (`${user:email}`); attributes → a user mapping table |
| `interactions` | cross-filter is default; drill-through/bookmarks → gaps unless trivial |

## Publish and check
- Files: `build/pbip/` opens in Power BI Desktop. `scripts/desktop-check.mjs` (Windows) refreshes and queries every visual locally.
- Service: `fabric.mjs` (`getToken` device-code sign-in, `publishPbip`, `refreshDataset`, `executeQuery`).
- Parity: `parity.mjs` `compareVisual` against `parity_checks[].expected`, using DAX `EVALUATE` via `executeQuery`.
- Gates (optional): `../../common/scripts/doctor.*`, `assert-outputs.*`, `assert-parity.*`.
