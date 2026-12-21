# BI Summary → Tableau (.twb)

Helpers: `scripts/lib/xmlw.mjs` (Tableau-style XML writer: `el`, `render`, `uuid`) and
`scripts/lib/tableau-rest.mjs` (PAT sign-in, `findProject`, `publishWorkbook`,
`workbookViews`, `viewDataCsv`). The write agent generates the `.twb` XML from the
summary with `xmlw.mjs`. Start from a `.twb` saved by Tableau Desktop for the same
connection type as a structural template, then validate by opening it in Desktop or publishing.

## Build order
1. `<datasource>` per data source: `<connection class="snowflake|databricks|…">` with
   `<relation>` per table (`type="table"`, or `type="text"` for `physical.sql`), using the
   **object model** (`<object-graph>`) for `relationships` (logical-layer relationships, not joins).
2. `<column>` per summary column (`datatype` string|real|integer|date|datetime|boolean, `role` dimension|measure, `type` nominal|quantitative|ordinal).
3. Calculated fields: `<column caption="Name" name="[Calculation_<id>]"><calculation class="tableau" formula="…"/></column>`.
4. Parameters: `<datasource name="Parameters">` columns with `param-domain-type` list|range|any.
5. `<worksheet>` per visual (shelves `rows` / `cols`, marks encodings, filters), `<dashboard>` per page with `<zones>` positions.
6. Publish (optional): `tableau-rest.mjs` → `publishWorkbook` to a **new** name. Parity: `viewDataCsv` per view vs `parity_checks`.

## Formulas (neutral → Tableau calc)
| Neutral | Tableau |
|---|---|
| `${Table.Col}` | `[Col]` (qualify by datasource if ambiguous) |
| `${metric:Name}` / `${field:Name}` | `[Name]` (reference the calc by caption) |
| `${param:Name}` | `[Parameters].[Name]` |
| `CASE WHEN … END` | same syntax (`CASE`/`IF … THEN … ELSEIF … END`) |
| `COUNT_DISTINCT` | `COUNTD` |
| `COALESCE(x, 0)` / `ZEROIFNULL` | `IFNULL(x, 0)` / `ZN(x)` |
| `x / NULLIF(y,0)` | `x / y` (Tableau returns null on /0) or `IF y = 0 THEN NULL ELSE x / y END` |
| `DATE_TRUNC('month', d)` | `DATETRUNC('month', d)` |
| `DATEADD('year', n, d)` / `DATEDIFF('day', a, b)` | `DATEADD('year', n, d)` / `DATEDIFF('day', a, b)` |
| `\|\|` / `CONCAT` | `+` on strings |
| `'text'` | `"text"` |
| `x IN (a,b)` | `x IN (a, b)` (Tableau 2020.2+) |

## Structured fields
| Summary | Tableau |
|---|---|
| metric `filters` | `SUM(IF cond THEN value END)` |
| `grain: fixed [dims]` | `{FIXED [d1], [d2] : base}` (respects context filters only, which matches `ignore_filters_on` for dimension filters) |
| `grain: include/exclude` | `{INCLUDE …}` / `{EXCLUDE …}` |
| `ignore_filters_on` (not via FIXED) | make the other filters context filters, or use `TOTAL()` / table calc. Mark `adapted` |
| `window: running_total` | `RUNNING_SUM(base)` with compute-using = `order_by` (set `<table-calc ordering-type="Rows/Columns/Field">` in the worksheet) |
| `rank / dense_rank` | `RANK(base, 'desc')` / `RANK_DENSE(base, 'desc')` |
| `percent_of_total` | `base / TOTAL(base)` |
| `moving_average` | `WINDOW_AVG(base, -n, 0)` |
| `lookup / difference` | `LOOKUP(base, -1)` / `base - LOOKUP(base, -1)` |
| `prior_year` | `LOOKUP(base, -1)` addressed on YEAR, or `SUM(IF DATEDIFF('year',[d],{MAX([d])})=1 …)`. State the method |
| `ytd / mtd` | `SUM(IF [d] >= DATETRUNC('year', TODAY()) THEN v END)` or `RUNNING_SUM` restarting every year |

## Report
| Summary | Tableau |
|---|---|
| visual `kind` | `bar/column`→Bar mark (`horizontal` flips shelves), `line`, `area`, `pie`/`donut` (pie + dual axis circle), `scatter`→Circle, `map_point`/`map_filled`→map (geographic roles on columns), `table`→text table, `pivot`→crosstab, `kpi`→text mark big number, `heatmap`→square + color, `treemap`→square + size, `histogram`→bins, `gauge/funnel/waterfall`→gap or Gantt-bar workaround |
| `filters` (user) | quick filters on the dashboard (`<zone type="filter">`); fixed → datasource filter |
| `position` (12-col) | dashboard zones in pixels: `x = col/12 * width`, rows × 40 px (Tableau zone units are 100000-based) |
| `interactions.cross_filter` | dashboard filter action (`<action>`) |
| `security` | user filter calc `USERNAME()` / `ISMEMBEROF()` as a datasource filter. Attribute-based rules need an entitlement table (gap otherwise) |
