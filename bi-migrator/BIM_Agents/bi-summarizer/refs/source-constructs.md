# Source constructs → plain English + neutral formula

How to read each source tool's logic into the BI Summary. Structured targets (`grain`,
`filters`, `window`, `time_intelligence`) are defined in `../../contracts/bi-summary.md`.
When a construct is listed as **gap**, record it under `gaps` with the English behaviour.

## Cross-tool patterns (check these first)

| Source behaviour | English pattern | Summary encoding |
|---|---|---|
| Aggregate of a ratio vs ratio of aggregates | "total profit divided by total sales" (ratio of sums) | `SUM(a)/SUM(b)`, never `AVG(a/b)` unless the source really averages row ratios |
| Distinct count | "number of different customers" | `COUNT_DISTINCT(${T.c})` |
| Blank/zero handling | "blank when sales are zero" | `NULLIF` / `COALESCE` explicitly in formula |
| Value fixed at a level | "each customer's first order date, whatever the chart shows" | `grain.type: fixed` |
| Ignores a filter | "share of all regions even when one region is selected" | `grain.ignore_filters_on` |
| Running / rank / % of total | "cumulative sales by month" | `window` |
| Year-over-year / YTD | "sales in the same period last year" | `time_intelligence` |
| Bins / groups / sets | "order size band: Small < 100, Medium < 1000, else Large" | calculated field with `CASE` |
| Data blending / multiple sources joined at view time | "sales joined to targets by region at chart level" | relationship + `gaps` note (degraded) if grain differs |

## Tableau (`tableau-calc`)
| Construct | English | Neutral |
|---|---|---|
| Row calc `[Sales]-[Cost]` | per-row | calculated field, refs `${Table.Col}` |
| Aggregate `SUM([Sales])/SUM([Profit])` | metric | metric formula |
| `{FIXED [Customer] : MIN([Order Date])}` | "per customer, regardless of view" | `MIN(...)` + `grain: fixed [Customer]`; if used row-level, a calculated field with `grain` noted |
| `{INCLUDE [x] : …}` / `{EXCLUDE [x] : …}` | finer / coarser than the view | `grain: include/exclude` |
| Table calcs `RUNNING_SUM`, `RANK`, `WINDOW_AVG`, `LOOKUP`, `INDEX`, `TOTAL` | window | `window` + addressing (Compute Using) → `partition_by`/`order_by`. Partition is **view-dependent**: record it from the worksheet's shelves |
| `ATTR(x)` | "the single value, or * if several" | `CASE WHEN MIN(x)=MAX(x) THEN MIN(x) END` (interpreted) |
| `IIF`, `IF/ELSEIF`, `ZN`, `IFNULL`, `DATETRUNC`, `DATEPART`, `DATEADD`, `DATEDIFF` | direct | CASE / COALESCE / DATE_TRUNC / DATEADD / DATEDIFF |
| Parameters `[Parameters].[P]` | user input | `${param:P}` |
| Context filters, extract filters, data source filters | "always restricted to …" | fixed `filters` (scope global, condition) |
| Sets / groups / bins | membership | calculated field `CASE` / `IN (...)`; dynamic sets → gap if top-N by formula (use `top_n`) |
| Blending (secondary source) | view-level left join on linking fields | relationship + note |
| Dashboard actions (filter, highlight, URL, set, parameter) | interactions | `interactions[]` |
| Measure Names / Measure Values | several metrics on one axis | list multiple metrics in `values` |

## Power BI (`dax`, `m`)
| Construct | English | Neutral |
|---|---|---|
| Measure `SUM(T[c])`, `DIVIDE(a,b)` | metric | `SUM(...)`, `a / b` (writers make division safe) |
| Calculated column | row-level | calculated field |
| `CALCULATE(m, T[c] = "x")` | "m, only for x" | metric + `filters` |
| `CALCULATE(m, ALL(T))`, `REMOVEFILTERS`, `ALLSELECTED`, `ALLEXCEPT` | ignores filters / fixed level | `grain.ignore_filters_on` / `grain: fixed` (ALLEXCEPT → fixed on the kept columns) |
| `SUMX(T, a*b)` | sum of a row-level product | `SUM(${T.a} * ${T.b})` |
| `SUMX(VALUES(T[c]), m)` | m evaluated per c, then summed | `grain: include [c]` + outer agg SUM |
| `RANKX`, `TOPN`, `WINDOW`, `OFFSET`, `INDEX` | window | `window` |
| `SAMEPERIODLASTYEAR`, `DATEADD(..,-1,YEAR)`, `TOTALYTD`, `DATESYTD`, `DATESMTD` | period comparisons | `time_intelligence` (needs a date column; note the date table) |
| `USERELATIONSHIP` | uses the inactive relationship | note on metric + relationship `active:false` |
| `SELECTEDVALUE(P[Value])` of a what-if table | parameter | `${param:Name}` |
| `SWITCH(TRUE(), …)` | conditional | CASE |
| Calculation groups, field parameters | dynamic metric switching | gap (degraded) + parameter-driven CASE where possible |
| Power Query (M) steps | physical source / transformations | `tables[].physical`; non-trivial M transformations → `{sql}` or gap |
| RLS role DAX `[Email] = USERPRINCIPALNAME()` | security | `rule: "${T.Email} = ${user:email}"` |
| Bookmarks, drill-through pages, tooltips pages | interactions | `interactions[]` / gaps |

## Qlik Sense (`qlik-expr`, load script)
| Construct | English | Neutral |
|---|---|---|
| Load script `LOAD … FROM/SQL SELECT` | table source | `physical.sql` (translate Qlik-only transforms or gap) |
| Associative model (same field name = key) | implicit relationships | explicit `relationships`; synthetic keys/loops → gap |
| `Sum(Sales)` | metric | `SUM` |
| Set analysis `Sum({<Year={2024}>} Sales)` | "sales for 2024 only, ignoring selection on Year" | metric `filters` + `grain.ignore_filters_on: [Year]` |
| `{1}` set / `TOTAL` qualifier | all data / ignore chart dims | `ignore_filters_on: ["*"]` / `window: percent_of_total` or grain |
| `Aggr(Sum(Sales), Customer)` | per-customer intermediate | `grain: fixed/include [Customer]` |
| `Above()`, `RangeSum(Above(...))`, `Rank()` | window | `window` |
| Variables `$(vX)` | expand inline, or parameter if user-set | inline / `${param:}` |
| Master items (dimensions/measures) | reusable logic | calculated fields / metrics |
| Section access | security | `security[]` |
| Alternate states, "only possible values" behaviour | gap | `gaps` |

## ThoughtSpot (TML formulas)
| Construct | English | Neutral |
|---|---|---|
| Model/worksheet joins | relationships | `relationships` |
| `sum(sales)`, `unique count(x)` | metric | `SUM`, `COUNT_DISTINCT` |
| `group_aggregate(sum(sales), {customer}, query_filters())` | fixed level, respects filters | `grain: fixed [customer]` |
| `group_aggregate(..., query_groups(), {})` | ignores filters | `grain.ignore_filters_on: ["*"]` |
| `cumulative_sum`, `moving_average`, `rank` | window | `window` |
| `if … then … else` | conditional | CASE |
| Liveboard filters / parameters | filters / params | `filters`, `parameters` |
| Search-answer tokens (`top 10`, `last 12 months`) | sort/top-N/relative date | visual `top_n` / filter `relative_date` |
| RLS rules (`ts_username`) | security | `${user:email}` |

## Amazon QuickSight (calculated fields)
| Construct | English | Neutral |
|---|---|---|
| `sum({sales})`, `distinct_count`, `ifelse` | metric / CASE | direct |
| `sumOver(sum(x), [dims], PRE_AGG/POST_AGG_FILTER)` | level-aware | `grain` (PRE_AGG → fixed before filters, note it) |
| `runningSum`, `rank`, `percentOfTotal`, `periodOverPeriodDifference`, `periodToDateSum` | window / time | `window` / `time_intelligence` |
| Dataset joins, custom SQL, data prep calcs | model | `relationships`, `physical.sql`, calculated fields |
| Parameters + controls, FilterGroups (scope: sheet/visual) | params / filters | `parameters`, `filters` with scope |
| RLS dataset, column-level security | security | `security[]` / gap (CLS) |

## Looker (LookML)
| Construct | English | Neutral |
|---|---|---|
| `view` + `sql_table_name` / `derived_table: sql:` | table | `physical.table` / `physical.sql` (resolve `${TABLE}` and Liquid; Liquid templating → gap if dynamic) |
| `dimension: sql: ${TABLE}.x ;;` | column / calc field | column or calculated field (replace `${field}` refs with `${Table.Col}`) |
| `dimension_group: type: time` | date parts | date column + derived fields via `DATE_TRUNC` |
| `measure: type: sum/count/count_distinct/average` | metric | matching aggregate |
| `type: number` measure `${a}/${b}` | metric on metrics | `${metric:a} / ${metric:b}` |
| measure `filters: [status: "shipped"]` | filtered metric | `filters` |
| `sum_distinct`, symmetric aggregates | fan-out protection | metric note + relationship cardinality; gap if not representable |
| `explore` joins `sql_on`, `relationship:` | relationships | `relationships` (keep cardinality!) |
| `access_filter`, `sql_always_where`, `always_filter` | security / fixed filters | `security[]` / global `filters` |
| Dashboard tiles, `listen:` filters | visuals, filters | `pages`, `filters` |

## IBM Cognos (data modules, report specs)
| Construct | English | Neutral |
|---|---|---|
| Data module query subjects, relationships | tables, relationships | direct |
| Calculations (Cognos expressions `total([Revenue] for [Year])`) | metric with grain | `total(... for X)` → `grain: fixed [X]` |
| `running-total`, `rank`, `percentage` | window | `window` |
| Filters (detail vs summary) | row vs aggregate filter | `filters` (detail → condition on rows; summary → note) |
| Report pages, lists, crosstabs, charts, prompts | pages, table/pivot/charts, parameters | direct; prompt pages → `parameters` + `filters` |
| Framework Manager models | as data module | same; macros/session params → gap |

## MicroStrategy (schema objects, metrics)
| Construct | English | Neutral |
|---|---|---|
| Attributes (ID/DESC forms), facts, logical tables | columns + tables | columns; attribute ID forms → keys for relationships |
| Metric `Sum(Revenue) {~+}` | metric at report level | `grain: view` |
| Level/dimensionality `{Year}`, `{~+, Region-}` | fixed/include/exclude | `grain` |
| Conditional metric (filter) | filtered metric | `filters` |
| Transformations (last year, MTD) | time | `time_intelligence` |
| Compound metrics `M1/M2` | metric on metrics | `${metric:M1} / ${metric:M2}` |
| `RunningSum`, `Rank`, `OLAP` functions | window | `window` |
| Prompts, selectors, dossier chapters/pages | params, filters, pages | direct |
| Security filters | security | `security[]` |

## Sisense (JAQL / formulas)
| Construct | English | Neutral |
|---|---|---|
| ElastiCube tables, custom SQL tables, relationships | model | direct |
| `SUM([Revenue])`, `DUPCOUNT`, `COUNT` (distinct in Sisense!) | metric | `SUM`; Sisense `COUNT` = **distinct** → `COUNT_DISTINCT`; `DUPCOUNT` → `COUNT` |
| Measured value `([Revenue], [Year]=2024)` | filtered metric | `filters` |
| `ALL([dim])` | ignore filter | `ignore_filters_on` |
| `RSUM`, `RANK`, `PASTYEAR`, `YTDSUM`, `GROWTH` | window / time | `window` / `time_intelligence` |
| Dashboard filters, widget filters, data security | filters, security | direct |

## GoodData (MAQL)
| Construct | English | Neutral |
|---|---|---|
| LDM datasets, attributes, facts, references | tables, columns, relationships | direct |
| `SELECT SUM({fact/amount})` | metric | `SUM` |
| `… WHERE {label/region} = "West"` | filtered metric | `filters` |
| `BY {attribute}` / `BY ALL {attribute}` | fixed level / ignore | `grain` / `ignore_filters_on` |
| `RUNSUM`, `RANK`, `FOR PREVIOUS({date})` | window / time | `window` / `time_intelligence` |
| Insights (visualization objects), dashboards, filter contexts | visuals, pages, filters | direct |
| Data filters (user/workspace) | security | `security[]` |

## Domo (Beast Modes)
| Construct | English | Neutral |
|---|---|---|
| DataSet (connector, upload, DataFlow output) | table | `physical`; non-warehouse DataSets must be landed first (read-domo/extract-to-warehouse) |
| Beast Mode (SQL-like: `SUM(CASE WHEN …)`) | metric / calc field | mostly verbatim neutral formula |
| `FIXED (BY …)` window clauses | fixed level | `grain` |
| `SUM(SUM(x)) OVER (ORDER BY …)` | window | `window` |
| Card types, page layout, page filters / variables | visuals, pages, filters, params | direct |
| PDP policies | security | `security[]` |

## Hex (project export)
| Construct | English | Neutral |
|---|---|---|
| SQL cells | table with `physical.sql` | describe the query's grain in English |
| Python cells | gap (degraded) unless pure filtering/renaming | `gaps` |
| Chart / Explore cells | visuals over a SQL table | `pages[].visuals` |
| Single-value / METRIC cells | KPI visual + metric | `kpi` + metric |
| Input parameters (dropdown, date, text) | parameters + filters | `parameters`, `filters` |
| App layout | page grid | positions |

## Mode (reports)
| Construct | English | Neutral |
|---|---|---|
| Queries (SQL, Liquid params `{{ p }}`) | tables with `physical.sql`; params → `${param:p}` | Liquid control flow → gap |
| Charts (per query), Notebook (Python) charts | visuals / gap | direct / `gaps` |
| Report filters, parameters | filters, params | direct |

## Metabase (MBQL / native SQL)
| Construct | English | Neutral |
|---|---|---|
| Native SQL question | table with `physical.sql` | template tags `{{x}}` → `${param:x}` |
| MBQL question (source-table, joins, aggregation, breakout, filter) | metric + visual | aggregation → metric; breakout → visual dims; filter → `filters` |
| Models, segments, metrics (legacy) | tables / filters / metrics | direct |
| Custom expressions `[Sales] - [Cost]`, `SumIf`, `CountIf`, `CumulativeSum` | calc / filtered metric / window | direct |
| Dashboard cards, filters wired to cards | visuals, filters `applies_to` | direct |
| Sandboxing / row permissions | security | `security[]` |

## Streamlit (Python, read statically)
| Construct | English | Neutral |
|---|---|---|
| `session.sql(...)` / `pd.read_sql` / `st.connection().query()` | table with `physical.sql` | describe grain |
| pandas transforms (`groupby().agg`, `merge`, filters) | metric / relationship / filter | translate when simple; otherwise gap |
| `st.metric`, `st.bar_chart`, `st.line_chart`, `st.altair_chart`, `st.dataframe` | visuals | `kpi`, `bar`, `line`, … `table` |
| `st.selectbox`, `st.multiselect`, `st.slider`, `st.date_input` | parameters / filters | control kinds |
| `st.columns`, `st.tabs`, pages | layout | positions / pages |

## Spotfire (expressions)
| Construct | English | Neutral |
|---|---|---|
| Data tables (information links, SQL, files), relations | tables, relationships | direct; file-based tables → land first or gap |
| `Sum([Sales])`, `UniqueCount`, `If(...)`, `Case` | metric / CASE | direct |
| `OVER (AllPrevious([Axis.X]))`, `OVER (Intersect(...))` | running total / level | `window` / `grain` |
| `THEN` post-aggregation, `[Axis.X]` references | view-dependent | `window` + note (interpreted) |
| Filtering schemes, filters panel, marking | filters / interactions | `filters`, `interactions` (marking → cross_filter) |
| Document properties | parameters | `parameters` |
| IronPython / data functions (TERR/Python) | gap | `gaps` |

## Omni (model YAML)
| Construct | English | Neutral |
|---|---|---|
| Views (`sql_table_name`, `sql:` derived) | tables | `physical` |
| Dimensions (`sql: ${view.col}`) | columns / calc fields | `${Table.Col}` refs |
| Measures `aggregate_type: sum`, `sql:` | metrics | aggregate + formula |
| Measure `filters:` | filtered metric | `filters` |
| Topics, relationships (`join_from_view`, `on_sql`, `relationship_type`) | relationships | direct |
| Dashboards (tiles, query views, controls) | pages, visuals, filters | direct |
| `access_filters`, user attributes | security | `${user:attribute:<name>}` |
