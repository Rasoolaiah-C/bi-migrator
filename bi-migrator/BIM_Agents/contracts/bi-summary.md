# Contract 2: BI Summary (Summarizer → Write)

The BI Summary is the **plain-English hub** between every reader and every writer. It
is produced by `bi-summarizer/` and consumed by every `write-<tool>` skill. One summary can
be written to several targets.

It is two files with the same content:

| File | For | Rule |
|---|---|---|
| `02-summary/bi-summary.md` | humans: review and approve | follows `bi-summarizer/templates/bi-summary.template.md` |
| `02-summary/bi-summary.json` | writers: build deterministically | validates against [`bi-summary.schema.json`](bi-summary.schema.json) |

The JSON is the source of truth for builds. The markdown is generated from it, or kept in
sync with it, and is what a person signs off on (`02-summary/review.md`).

## Design rules

1. **Tool-neutral.** No source-tool vocabulary outside `source_expression` / `native` fields.
   Say "metric", "calculated field", "page", "visual", "filter control"; never "LOD",
   "measure group", "Liveboard", "Beast Mode".
2. **Every logic-bearing item has `english` + `formula`.** The formula follows
   [`neutral-formula.md`](neutral-formula.md). Grain, metric filters, windows and period
   comparisons go in structured fields, not inside the formula.
3. **Confidence on every logic item:** `exact` (formula is equivalent), `interpreted`
   (equivalent under a stated assumption, which goes in `notes`), `unresolved` (`formula: null`,
   with a `gaps[]` entry).
4. **Traceability.** Every item keeps `source_ref` (the extract id it came from), and logic items
   keep `source_expression` + `source_language` verbatim.
5. **Neutral visual kinds** (below), neutral positions on a 12-column grid, neutral control kinds.
6. **Parity checks.** At least one numeric check per page. These are the numbers every writer must reproduce.

## Sections (JSON key → meaning)

| Key | Content |
|---|---|
| `summary_version` | `"1.0"` |
| `source` | `tool`, `object_type`, `object_name`, `extract` (path to source-extract.json) |
| `purpose` | `english` (what this content is for, the questions it answers), `audience` |
| `data_sources` | warehouse connections: `id`, `type`, `database`, `schema`, `english` |
| `tables` | `id`, `name`, `english`, `grain` (English: "one row per order line"), `physical` (`{database, schema, table}` or `{sql}`), `columns[]`: `name`, `type` (`text number integer date timestamp boolean`), `role` (`dimension key date measure_base`), `english`, `hidden`, `format` |
| `relationships` | `from`, `to` (`Table.Column` or lists), `cardinality` (`many_to_one one_to_one many_to_many`), `join` (`left inner full`), `active`, `english` ("each order belongs to one customer") |
| `calculated_fields` | row-level logic: `id`, `name`, `table`, `type`, `english`, `formula`, `format`, `confidence`, `source_expression`, `source_language`, `notes` |
| `metrics` | aggregated logic: `id`, `name`, `english`, `formula`, `home_table`, `format`, `grain`, `filters`, `window`, `time_intelligence`, `confidence`, `source_expression`, `source_language`, `notes` |
| `parameters` | `id`, `name`, `english`, `type`, `default`, `allowed` (`{kind: list|range|any, values|min,max,step}`), `used_by` |
| `filters` | `id`, `scope` (`global page visual`), `applies_to` (page/visual ids), `field` (`Table.Column` or `metric:Name`), `english`, `condition` (neutral boolean formula, or `null` if user-driven only), `control` (`{kind: dropdown multi_select single_select range date_range relative_date search toggle none, default}`) |
| `pages` | `id`, `name`, `english` (what the page shows / why), `visuals[]` |
| `pages[].visuals[]` | `id`, `title`, `kind` (neutral list below), `english` (what it shows, e.g. "monthly sales trend by region, last 24 months"), `fields` (`x y color size detail rows columns values tooltip label` → lists of `Table.Column` / `metric:Name` / `field:Name`), `sort` (`[{by, direction}]`), `top_n` (`{n, by, field}`), `filters` (ids), `format` (`stacked percent horizontal show_labels axis`), `position` (`{col, row, width, height}` on a 12-column grid, rows ≈ 40px) |
| `interactions` | `kind` (`cross_filter drill_down drill_through navigate highlight url`), `from`, `to`, `english` |
| `security` | `kind: row_level`, `english`, `rule` (neutral boolean formula using `${user:email}` / `${user:attribute:<name>}`), `applies_to` |
| `theme` | `palette` (hex list), `font`, `notes` |
| `parity_checks` | `id`, `english`, `metric`, `by` (dimensions), `filters` (neutral boolean formulas), `expected` (rows if the source data was captured, else omitted), `source_ref` (visual id) |
| `gaps` | `item`, `english` (what behaviour cannot be carried and why), `severity` (`blocker degraded cosmetic`), `suggestion` |
| `open_questions` | questions for the human reviewer; writers stop on unanswered blockers |

## Neutral vocabularies

**Visual kinds:** `table pivot kpi bar column stacked_bar stacked_column line area combo pie
donut scatter bubble map_point map_filled heatmap treemap funnel gauge histogram box
waterfall text image button filter_control`. Use `table` + a `gaps[]` note for anything else.

**Window types:** `running_total rank dense_rank percent_of_total moving_average difference
percent_difference lookup first last cumulative_count`. Fields: `partition_by`, `order_by`,
`frame` (`{preceding, following}` rows), `offset`.

**Time intelligence types:** `prior_year prior_period ytd qtd mtd rolling` + `date`
(`Table.Column`) + `n`/`unit` for rolling windows.

**Grain types:** `view` (default: as grouped by the visual), `fixed` (`dimensions`),
`include` (view + `dimensions`), `exclude` (view − `dimensions`), plus optional
`ignore_filters_on`.
