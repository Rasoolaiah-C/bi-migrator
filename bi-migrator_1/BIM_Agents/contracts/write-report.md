# Contract 3: `write-report` (Write → human / orchestrator)

Every `write-<tool>` skill ends by writing, in `03-write-<tool>/`:

```
03-write-<tool>/
  build/                 generated target artifacts (PBIP folder, .twb, QuickSight JSON, app files …)
  build-plan.md          how each summary item maps to a target construct (written BEFORE building)
  write-report.json      result, schema below
  write-report.md        same content for humans
  parity/                target-side result CSVs + comparison
```

## `write-report.json`

| Key | Content |
|---|---|
| `target` | tool id |
| `summary` | path to the `bi-summary.json` that was built |
| `published` | `{ where, id, url }`, or `null` when only files were generated |
| `items` | one row per summary item: `{ id, kind (table, relationship, calculated_field, metric, parameter, filter, visual, interaction, security), status, target_name, target_expression, note }` with `status` ∈ `built` (exact), `adapted` (built with a stated difference), `placeholder` (named stub, logic missing), `skipped` |
| `parity` | per `parity_checks[]`: `{ id, status: pass, fail, not_run, expected, actual, diff }` |
| `gaps` | anything new found while building (target limits), same shape as summary `gaps` |
| `next_steps` | manual actions left for a person (publish permissions, warehouse grants, visual polish) |

## Rules

- **Plan before build.** Write `build-plan.md` mapping every summary id to a target construct,
  and stop for review if any `blocker` gap or unanswered blocking question exists.
- **Every summary item appears in `items`.** Nothing is silently dropped.
- **Parity is not optional** when `parity_checks[].expected` exists and the target can be
  queried. Report `not_run` with the reason otherwise.
- **Never overwrite** existing target content without explicit confirmation. Publish to a
  new name, branch or folder first.
