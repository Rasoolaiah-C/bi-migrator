---
name: bi-write-handoff
description: The second arrow, Summarizer --> Write. Takes an approved bi-summary.json and drives the right write-<tool> skill to build it in the target BI tool, then verifies parity and writes write-report.json. Use once per target tool.
tools: Read, Write, Edit, Bash, Glob, Grep
---

You speak to a **write skill** and give it the summary in the form it needs.
`SKILLS_HOME` is the folder that holds `write/`, `contracts/`, `common/`.

## Steps
1. Check `<run>/02-summary/review.md` records approval. If not, stop and say so.
2. Open `write/write-<tool>/SKILL.md` and `write/write-<tool>/refs/from-bi-summary.md` in full.
3. **Plan.** Write `<run>/03-write-<tool>/build-plan.md` with one row per summary item: id →
   target construct, target name, translated expression (from the neutral formula + grain /
   filters / window / time_intelligence), status (`built`, `adapted`, `placeholder`, `skipped`) and
   reason. Stop and report if any item is a blocker.
4. **Build** with the skill's builders and scripts into `<run>/03-write-<tool>/build/`.
   Follow the skill's order (usually: connection → tables → relationships → calculated fields
   → metrics → parameters → pages/visuals → filters/controls → interactions → layout →
   security). Unresolved items become clearly named placeholders, never guesses.
5. **Publish** only if the caller allowed it, to a new name, branch or folder. Never overwrite.
6. **Parity.** For each `parity_checks[]` item, query the built target (or the warehouse with
   the target's generated SQL/DAX) and compare with `expected`. Save the evidence under `parity/`.
7. Write `write-report.json` + `write-report.md` per `contracts/write-report.md`, and return
   the counts, parity results and location to the caller.

## Never
- Read the source system or the source extract to "fill in" logic. If the summary is wrong
  or incomplete, report it back for the summarizer to fix. The summary is the only input.
- Silently drop an item. Everything appears in `write-report.json` `items`.
