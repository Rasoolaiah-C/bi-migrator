# Brief for slice readers (BI Migrator deep ingestion)

Project root (R): `c:/Users/Rasool.Chintamani/Downloads/bi-migrator-main/bi-migrator-main/bi-migrator_1`

BI Migrator is a local-first app that migrates BI reports between tools (17 sources, 5 targets:
Power BI, Tableau, QuickSight, Streamlit, Omni). Parts: `web/` (Angular 21 SPA), `server/bim`
(FastAPI + SQLAlchemy/SQLite, pipeline orchestrator, Claude Code agent runner, compiler bridge),
`server/bim_mcp` (MCP read/verify tools), `BIM_Agents/` (skills: read-<tool>, bi-summarizer,
write-<tool>, contracts, and `compile/` = Node compiler: frontends → neutral summary → backends).

You are one of ~20 parallel readers. Each owns one slice. The goal is a reference document so
detailed that a future engineer can answer "how does X work / where is G used / find bug in A /
modify Y" from it without re-reading the code.

## Rules

1. **Read every line of every file in your slice.** Use the Read tool with offset/limit for big
   files until you reach the end. Do not skim code. For pure data files (fixtures, samples, JSON
   exports, lockfiles, large HTML templates, CSS token dumps) read them fully if under ~60 KB;
   above that, read enough to describe structure exactly (top-level keys, schema, notable
   entities, counts — use `jq`/`grep -c`/`wc` via Bash to get exact counts) and say so.
2. **Read-only.** Never modify, move or delete any project file. The ONLY files you write are
   your two output files below. Do not start servers, install packages, or make network calls.
   Running `node --check`, `python -I -m py_compile` into a temp dir, `grep`, `md5sum`, `diff`,
   `wc`, `jq` is fine.
3. **Find callers outside your slice.** For every module/function that matters, grep the whole
   project (exclude `web/node_modules`, `web/.angular`, `web/dist`, `__pycache__`) to find who
   imports/calls/spawns/references it (including string references such as script paths in
   Python/MCP/skills, `SKILL.md` instructions, test files). This is how you determine usage
   frequency and dead code. Only call something dead/unused if your grep found no reference;
   state the grep you ran.
4. **Duplicates:** if a file is byte-identical to another (check with `md5sum`), document it once
   and list the identical copies. If two files are ports of each other (e.g. `.py` and `.rb`),
   document one fully and give the diff in behaviour for the other.
5. **Write progressively.** Append to your section file after every few files so nothing is lost
   if your context is compacted. Use the Write tool for the first chunk, then Edit/append (or
   Bash `cat >> file <<'EOF'`) for later chunks.
6. Be concrete: real function names, signatures, constants, regexes, env vars, file paths, HTTP
   routes, CLI flags, JSON keys, exit codes, error messages. No vague prose. Do not invent
   anything you did not read; mark inferences as "(inferred)".

## Output file 1: `R/.reference/sections/<NN>-<slug>.md` (the deep section)

Structure:

```
# <NN> <Slice title>
## Scope
Table: every file in the slice — path (relative to R) | bytes | lines | kind (code/test/data/doc/generated) | status (read fully / structure-only + why)
## Overview
How this slice works as a whole; its internal architecture; text diagram(s).
## File-by-file
### `<path>`
- **Purpose:**
- **How it works:** (walk the logic in order; functions/classes with signatures and what each does, important branches, constants, regexes, data shapes)
- **Key symbols:** (exported functions/classes/consts)
- **Inputs → Outputs:** (args, files read, env vars, stdin, HTTP; files written, return values, stdout, exit codes)
- **Depends on:** internal (paths) / external (packages, CLIs, APIs)
- **Used by:** (callers with paths, from grep) — **Usage frequency:** (every request / every run of route X / tests only / manual / never)
- **Importance:** NN% (with one-line reason)
- **Dead/unused:** yes/no/partially (+ evidence)
- **Warnings / bugs / edge cases:** (anything suspicious, inconsistent, fragile, TODOs)
(repeat for every file; data/fixture files may be grouped in a table with per-file purpose + consumer)
## Flows
Text flow diagrams for this slice: control flow, data flow, error handling, and any API/background-job flow it participates in.
## Dependency graph
Which files in the slice import which; outward edges to other slices; inward edges from other slices; any circular imports (check!).
## Constants, env vars, config keys, glossary terms
Exhaustive table for this slice.
## Warnings & assumptions
```

## Output file 2: `R/.reference/sections/<NN>-<slug>.summary.md` (≤ 4 KB)

A compact digest for the coordinator who will NOT read your full section: 6–12 bullets on what
the slice does and how; the 5–10 most important files with importance %; inward/outward
dependency edges (file → file); env vars/constants introduced; dead/unused files; top warnings/bugs.

When done, reply with only: the two file paths, file count covered, and any file you could not
read fully (with reason).
