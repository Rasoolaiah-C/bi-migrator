# Neutral formula language

Every calculated field, metric, filter condition and security rule in a BI Summary carries
two forms of the same logic:

1. **`english`**: plain-English meaning for humans. This is what a reviewer approves.
2. **`formula`**: a precise, tool-neutral expression that writers translate deterministically.

The neutral formula is **ANSI-style SQL scalar/aggregate expression syntax with
`${...}` references**. It covers the expression dialect most BI tools share (Looker
`sql:`, Omni, Domo Beast Modes, Sisense, QuickSight, ThoughtSpot after field mapping).
`write-powerbi/scripts/lib/powerbi/sqlexpr.mjs` parses it straight to DAX.

## References

| Reference | Meaning | Example |
|---|---|---|
| `${Table.Column}` | a column of a summary table (use the summary table **name**) | `${Orders.Sales}` |
| `${metric:Name}` | another metric, by name | `${metric:Total Sales}` |
| `${field:Name}` | a calculated field, by name | `${field:Order Margin}` |
| `${param:Name}` | the current value of a parameter | `${param:Target Margin}` |

Names are case-sensitive and may contain spaces. Never write warehouse column names
directly; always reference through the summary's tables so writers can re-bind.

## Allowed syntax

- Literals: `'text'` (single quotes, `''` escapes), numbers, `TRUE`, `FALSE`, `NULL`,
  `DATE '2024-01-31'`, `TIMESTAMP '2024-01-31 10:00:00'`.
- Operators: `+ - * / %`, `||`, `= <> != < <= > >=`, `AND OR NOT`, `IS [NOT] NULL`,
  `[NOT] IN (...)`, `BETWEEN`, `LIKE`, `CASE WHEN … THEN … ELSE … END`.
- Aggregates (metrics only): `SUM AVG MIN MAX COUNT COUNT_DISTINCT MEDIAN STDDEV
  STDDEV_POP VARIANCE VAR_POP`, `SUM(CASE WHEN … THEN … END)` for conditional aggregation.
- Null handling: `COALESCE NULLIF ZEROIFNULL NULLIFZERO IFF IF`.
- Math: `ABS ROUND TRUNC FLOOR CEIL MOD POWER SQRT EXP LN LOG LOG10 SIGN GREATEST LEAST`.
- Text: `UPPER LOWER TRIM LENGTH LEFT RIGHT SUBSTR REPLACE CONCAT CONTAINS STARTSWITH
  ENDSWITH POSITION SPLIT_PART`.
- Dates: `CURRENT_DATE CURRENT_TIMESTAMP YEAR QUARTER MONTH WEEK DAY HOUR MINUTE
  DAYOFWEEK DATE_TRUNC('<unit>', d) DATEADD('<unit>', n, d) DATEDIFF('<unit>', a, b)`,
  units `year quarter month week day hour minute second`.
- Type casts: `CAST(x AS NUMBER|INTEGER|TEXT|DATE|TIMESTAMP|BOOLEAN)`.

Division `/` means SQL division. Writers make it divide-by-zero safe (`DIVIDE` in DAX,
`NULLIF` in SQL). Keep SQL NULL semantics; writers are responsible for preserving them.

## What a formula must NOT carry: use structured fields instead

A scalar SQL expression cannot say *at what grain* or *over what window* it is computed.
Those are separate structured fields on a metric (see `bi-summary.md` → Metrics):

| Concept | Structured field | Example |
|---|---|---|
| Fixed / include / exclude level of detail | `grain` | `{ "type": "fixed", "dimensions": ["Customers.Customer ID"] }` |
| Filter applied only to this metric | `filters` (list of boolean formulas) | `["${Orders.Status} = 'Shipped'"]` |
| Ignore some/all report filters | `grain.ignore_filters_on` | `["Orders.Region"]` or `["*"]` |
| Running total, rank, % of total, moving average, difference, lookup | `window` | `{ "type": "running_total", "order_by": ["Orders.Order Date"], "partition_by": [] }` |
| Period comparisons (YoY, MTD, YTD, prior period) | `time_intelligence` | `{ "type": "prior_year", "date": "Orders.Order Date" }` |

So `formula` stays a plain aggregate (`SUM(${Orders.Sales})`), and the writer combines it
with `grain` / `filters` / `window` / `time_intelligence` in the target's idiom
(DAX `CALCULATE`, Tableau LOD, Sigma grouping levels, SQL window functions, and so on).

## When no neutral form exists

Set `formula` to `null`, keep the source expression in `source_expression`, set
`confidence: "unresolved"`, and add a `gaps[]` entry that explains the behaviour in English.
Never invent a formula that only approximates the source. Writers build a clearly named
placeholder for unresolved items and report it.

## Examples

| English | formula + structure |
|---|---|
| Total revenue | `SUM(${Orders.Sales})` |
| Profit ratio: total profit divided by total sales | `SUM(${Orders.Profit}) / SUM(${Orders.Sales})` |
| Average order value | `SUM(${Orders.Sales}) / COUNT_DISTINCT(${Orders.Order ID})` |
| Sales of shipped orders only | `SUM(${Orders.Sales})` + `filters: ["${Orders.Status} = 'Shipped'"]` |
| Each customer's lifetime sales, whatever the view shows | `SUM(${Orders.Sales})` + `grain: {type: fixed, dimensions: [Orders.Customer ID]}` |
| Sales share of the total across all regions | `SUM(${Orders.Sales})` + `window: {type: percent_of_total, partition_by: []}` |
| Sales same period last year | `SUM(${Orders.Sales})` + `time_intelligence: {type: prior_year, date: Orders.Order Date}` |
| Order margin per row (calculated field) | `(${Orders.Sales} - ${Orders.Cost}) / NULLIF(${Orders.Sales}, 0)` |
| Sales above the target parameter? | `CASE WHEN SUM(${Orders.Sales}) >= ${param:Sales Target} THEN 'On target' ELSE 'Below' END` |
