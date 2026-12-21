---
name: bi-summarizer
description: Turn any BI tool's source extract (source-extract.json from a read-<tool> skill) into a tool-neutral, plain-English BI Summary (bi-summary.md + bi-summary.json) that any write-<tool> skill can build from. Use after a read skill finishes and before any write skill starts; also use to review, correct or extend an existing summary.
---

# BI Summarizer: the plain-English hub

```
read-<A> ──source-extract.json──▶ bi-summarizer ──bi-summary.md/json──▶ write-<B>
```

The summarizer is the only stage that *interprets* logic. Readers copy faithfully;
writers build faithfully; this stage decides what the content **means**.

## Inputs
- `01-read/source-extract.json` ([contract](../contracts/source-extract.md))
- `01-read/raw/`, `01-read/native/`, `01-read/data/`, `01-read/screenshots/` when present
- [`refs/source-constructs.md`](refs/source-constructs.md): how each source tool's constructs translate into English + neutral formulas

## Outputs (in `02-summary/`)
- `bi-summary.json`: validates against [`../contracts/bi-summary.schema.json`](../contracts/bi-summary.schema.json)
- `bi-summary.md`: rendered with [`templates/bi-summary.template.md`](templates/bi-summary.template.md)
- `review.md`: open questions + reviewer sign-off (name, date, decisions)

## Procedure

1. **Load and inventory.** Count tables, calculations, pages and visuals in the extract. Every
   extract id must end up in the summary (as an item, a gap, or explicitly "not migrated:
   unused"). Note the `unsupported[]` items immediately as `gaps`.
2. **Purpose.** From titles, page names and visuals, write 2–4 sentences: who uses this and which
   questions it answers. Mark guesses as guesses.
3. **Data model.** For each table: plain-English description and **grain** ("one row per
   order line"), physical location, columns with neutral types and roles. Relationships as
   English sentences plus structured keys/cardinality. Flag fan-out risks (many-to-many,
   inactive relationships, role-playing dates) in `gaps` or `notes`.
4. **Logic, one item at a time, dependencies first** (topological order of `depends_on`):
   - Classify: row-level → `calculated_fields`; aggregated → `metrics`; groups/bins/sets → calculated fields with `CASE`.
   - Write `english` **first**, in business terms, including how blanks and zero-division behave.
   - Write `formula` per [`../contracts/neutral-formula.md`](../contracts/neutral-formula.md). Put grain, metric-level filters, windows and period comparisons in structured fields.
   - Set `confidence`. `interpreted` needs a `notes` line that states the assumption. `unresolved` needs `formula: null` plus a `gaps[]` entry.
   - Copy `source_expression` / `source_language` verbatim and set `source_ref`.
5. **Parameters and filters.** Each gets English, scope, neutral condition and control kind.
   Distinguish *fixed* filters (always applied) from *user* filters (control-driven).
6. **Pages and visuals.** Neutral `kind`, field roles, sort, top-N, and a one-sentence `english`
   ("bar chart ranking the top 10 products by profit, descending"). Convert positions to the
   12-column grid: `col = round(x / page_width * 12)`, and `width` likewise; rows ≈ 40 px.
7. **Interactions, security, theme.** Write RLS rules in English plus a neutral rule using
   `${user:email}` / `${user:attribute:<name>}`.
8. **Parity checks.** At least one per page (prefer the page's headline KPI + one breakdown).
   Fill `expected` from `01-read/data/` when the source numbers were captured.
9. **Self-check, then render.** Check that every formula reference resolves to a summary table,
   column, metric or parameter. Check there are no source-tool words outside `source_*` / `notes`.
   Check every visual field exists. Check that a `gaps` entry exists for every `unresolved`
   item. Validate the JSON against the schema, then render `bi-summary.md`.
10. **Review gate.** Put blocking questions in `open_questions` with `blocking: true`. The
    orchestrator does not start any writer until `review.md` records approval.

## Quality bar
- A reader who has never seen the source tool understands every page from `bi-summary.md` alone.
- A writer can build every `exact` item without opening the source extract.
- No silent loss: `items in extract` = `items in summary` + `items in gaps`.

## Tooling
No scripts are required. To validate JSON: `python -m jsonschema -i bi-summary.json ../contracts/bi-summary.schema.json`
(`pip install jsonschema`), or any draft-2020-12 validator.
Worked example: [`examples/`](examples/).
