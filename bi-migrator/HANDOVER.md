# BI Migrator: handover (2026-11-27)

PalTech BI Migrator moves a report from any of 17 BI tools to any of 6 through the BIM_Agents
skills hub: **read the source → write a plain-English BI summary a person approves → build the
target**. Agents do the work by following the skills; the app runs the stages, holds the review
gates, checks every hand-off, and keeps sign-offs.

## Run it

```powershell
cd "bi-migrator\server"
$env:BIM_AGENT = "claude"   # "dry-run" walks the stages without doing the work
& "$env:LOCALAPPDATA\bi-migrator\venv\Scripts\python.exe" -m bim.main --port 8765
```

Open http://localhost:8765. The backend serves the built web app (`web/dist`); after changing
the front end, rebuild it with `npx ng build` in `web/`. Data lives in `~/.bi-migrator/`
(database, encrypted secrets key, `runs/<migration>/`).

## Where things are

| Path | What |
| --- | --- |
| `BIM_Agents/` | The skills (Skills Export 2): readers, the BI summarizer, writers, stage agents, contracts. `BIM_AGENTS.md` says how the app uses them. Edit a skill or agent there and the next run uses it. |
| `server/` | FastAPI backend, orchestrator, bim-read and bim-verify MCP servers. `server/README.md` documents every part. |
| `web/` | Angular 21 + PrimeNG front end. |
| `bi-migrator-handoff/CLAUDE.md` | Design decisions (1–19) and open items. |

## How a migration runs

| Stage | Who | Result | Your gate |
| --- | --- | --- | --- |
| (read) | none for a Qlik app: the Analysis reads it and BI Migrator writes the extract at once | `01-read/source-extract.json` | – |
| BI summary | **BI Migrator + quick parallel Claude calls** (`bim/summarize.py`, 25–55 s); the bi-summarizer agent only as a fallback. **Starts by itself right after the read**, before you press Start | `02-summary/` BI summary | none (reviewed at Pre-check) |
| Pre-check | none: rebuilds the extract, checks what the summary says the build needs | checks | **approving it approves the summary** (written to `review.md`) |
| Semantic model | bi-write-handoff + **Power BI Modeling MCP**: part 1 builds the model offline (tables pointing at the actual source), you connect in Power BI Desktop, part 2 adds relationships, measures, hierarchies, RLS in the open file | `03-write-<target>/build-plan.md`, the model in `build/` | connect in Desktop, then check the model |
| Visuals and pages | bi-write-handoff (PbiKit) | the report's pages in `build/` | check the pages |
| Validation | bi-write-handoff | `write-report.json`, number checks | sign off differences |
| Publish | none | files to download | sign off every gap |

A migration that was read but not started stops after the BI summary; **Start** carries on from
Pre-check. **Restart** (migration header) clears what the stages wrote, reads the report again and
runs everything from the BI summary (your answers to its questions are kept).

## What works now

- **Assistant (menu → Assistant).** A chat for anything in the BI space: how the app works, where each
  migration stands and why, planning a migration as epics and stories and creating them in Jira, reading and
  writing Confluence, git work, and general BI questions. It is Claude Code (`bim/assistant.py`,
  `/api/assistant`) with a live snapshot of the app in every message, read-only access to the run folders,
  BIM_Agents and these docs, web search, and every MCP server in Customize ticked for **Assistant**. It asks in
  the app before it changes anything (see approvals below). Conversations keep
  their memory (Claude Code `--resume`), the steps it took show under each answer, and Stop ends a reply. It
  uses the "Test agent and chat model" in Settings (Sonnet by default; about $0.05–0.15 a message, Opus about 5×).
  Built-in servers for it:
  - **Atlassian Rovo MCP (Jira & Confluence)**: Atlassian's official server through `mcp-remote`. Press
    **Test** once in Customize → MCP servers: your browser opens and you sign in to Atlassian yourself (the
    token stays in `~/.mcp-auth`, never in BI Migrator). The Assistant uses it only after that Test passes.
  - **Git MCP** (`@cyanheads/git-mcp-server`, 28 tools): status, diff, log, branches, commit, pull, push, tags
    in any repository you name; pushes use git's own sign-in. Tested: Ready.
  - **bim-app** (BI Migrator's own, `bim_mcp/app`): the Assistant can start, stop, re-run from a stage (with a
    note), restart, answer the summary's questions (one, or all with the recommended options), approve a waiting
    stage, read a source again and test a connection. Deleting or creating migrations and Settings stay manual.
  - Any other MCP server: Customize → Add MCP server, tick "Assistant".
- **Approvals are the app's, not the model's.** Claude Code runs with only read tools allowed and
  `--permission-prompt-tool mcp__bim-app__approve`: every other tool call (a BI Migrator action, a Jira or
  Confluence write, a git commit or push, a file outside BI Migrator's folders) reaches that gate. Reads
  (`get*`, `list*`, `search*`, git status/diff/log …) pass at once; anything else shows an approval card in the
  chat with what it will do, and runs only on **Approve** (or **Approve all like this** for the rest of the
  reply). **Decline** takes an optional note back to the Assistant. Cards wait 15 minutes; Stop declines them.
  Only the web page can decide a card (`X-BIM-Client: web`); bim-app asks with `assistant`. With bim-app
  switched off the Assistant can only read. Not yet tried end to end by a person.

- **The Pipeline is a conversation.** For a live migration the Pipeline tab is one thread: what was
  read, each stage as a short message (with "What converted" / "What was checked" details), the
  questions, the Power BI Desktop step, and your chat with the assistant, in order, with the current
  action at the end and a message box at the bottom. The stage strip stays on top.
- **Questions up front, answered with a click.** The BI summary's questions arrive about a minute after
  the read, each with 2–4 answer options (one recommended) and "Other…". "Use recommended for the rest"
  answers them all. Options can act: "Download the files to a local folder" copies a Qlik app's data
  files (Engine API, temporary session app, exact copies) to `Documents\BI Migrator data\<migration>`.
  Once the blocking ones are answered, a Pre-check that stopped on them carries on by itself.
- **Automatic by default.** When the model's sources need no sign-in (local files), BI Migrator opens
  the project in Power BI Desktop itself, the Modeling MCP refreshes and finishes the model, and the
  finished model is copied into the project, so nobody has to save in Desktop. Sources that need a
  sign-in still stop on the "Connect in Power BI Desktop" step.

- **The BI summary in under a minute.** BI Migrator builds everything mechanical from the extract
  (tables, columns, relationships, pages, visuals with fields and positions, filters, parameters,
  data sources, parity checks, gaps for unreachable data) and Claude writes only the judgement
  (purpose, meanings, neutral formulas, confidence, gaps, questions) in parallel one-shot calls with
  no tools. The rules come from BIM_Agents at run time (`contracts/neutral-formula.md`,
  `bi-summarizer/SKILL.md`, the cross-tool and source sections of `refs/source-constructs.md`).
  Analysis_application: 26 s, $0.21 (the agent: 7 min, $2.39). Asset Management: 52 s, $1.84,
  1–4 unresolved of 80. If the result fails the contract checks, the agent writes it instead.

- New migration for all 97 routes; uploading a Qlik export (Analysis, Scope); real-agent stages.
- **Pick reports from a source connection** in New migration and New project: search, tick
  one or many; each becomes its own migration (Qlik Cloud apps listed live; Tableau, Looker and
  Metabase listing written but untried). New project can add them as ready-to-start or start
  them straight away.
- **Picked Qlik Cloud apps are read straight away** over the Engine API (no data, own session,
  read-only), so Analysis and Scope fill in within seconds; Pre-check starts after the read.
  Analysis → Read again fetches it again.
- **No agent reads a Qlik app**: the source extract is written from what the Analysis read in
  about a second, at no cost (the read agent took 4–6 minutes and $1.30–2.20). Other sources are
  read by the agent at the start of the BI summary stage. Empty Qlik apps aren't started.
- **Each stage checks only what it needs, when it starts** (the "What this stage needs" row in its
  Checks), and each MCP server is offered only to the stage that uses it. The full computer check
  is Settings → Check this computer.
- **Pipeline**: uses the full window width; click any stage that has run to see its result and
  **Re-run from here** (optional note; the stages after it follow). The agent's live output is a
  terminal-style log you can show or hide (all stages, or the one you're viewing).
- **Ask for changes** is a chat button: an assistant answers from the migration's files
  (read-only, the Test model in Settings); your requests also go to the stage's agent on re-run.
- **Delete** a project (its migrations too, or keep them without a project) or a migration, from
  the project page or the migration header.
- **Power BI targets connect to the actual source and are modeled by Microsoft's Power BI
  Modeling MCP** (`npx @microsoft/powerbi-modeling-mcp`, EULA accepted in Customize):
  1. Pre-check records each data source's connection details (type, host, database, schema,
     warehouse, path, sign-in method), never secrets and no data.
  2. Visuals and pages: the MCP creates the model offline with Power Query parameters holding those
     details and tables whose partitions read the real source tables; PbiKit builds the report
     pages; the project is written as PBIP (TMDL).
  3. You: **Connect in Power BI Desktop** card on the Pipeline: open the project, sign in to the
     source with Desktop's own sign-in, refresh, press "I'm connected".
  4. Validation: the agent connects the MCP to the open model and builds relationships, measures,
     calculated columns, hierarchies and RLS from the summary, checking each compiles. Then press
     Save in Desktop. Number checks are "not run" while "What the agent may see" is structure only.
- **Connect tab**: the migration's source and target connections, live sign-in checks, picking a
  connection (its sign-in is handed to the agent safely), the warehouses the extract found, and
  this computer's checks.
- **Report tab**: the BI summary (counts, confidence, open questions), what was built, number
  checks and gaps.
- **Changes required**: sign off gaps and number differences.
- **Tests**: the test agent runs library tests and a migration's own tests (Run, Run all tests).
- **Connections**: real sign-in check for Qlik Cloud (tried with your Live Test: 79 apps), plus
  Tableau, Looker, Metabase, Domo, GoodData and Sisense (written, not tried live).
- **Customize**: switch skills, MCP servers, packages and checks on or off, add your own, and
  test an MCP server.
- **Settings**: check this computer, delete run files now, automatic run-file clean-up.
- Delete a migration (bin icon in its header).

## Not done (needs you or later work)

- **Publishing to the target** (bim-write). For Power BI this needs your Microsoft/Fabric sign-in.
- Sign-in checks for Power BI/Fabric, Sigma, Omni, ThoughtSpot and the other remaining tools.
- Analysis/Scope tabs for uploads other than Qlik (the agent still reads them at Pre-check).
- Layout lint, warehouse checks and image comparison in bim-verify; gap escalation, evidence
  ledger and notes writer.
- Real logo and tool icons; Electron desktop packaging.
- The automated tests (`server/tests`) were last run before this round of changes; run them
  with `python -m pytest` in `server/` when you're ready.

## Starting state

The workspace is empty: all sample and test data was removed on 2026-11-27 (migrations, projects,
sample connections, the sample "Acme" Customize items, library tests, activity). Kept: your
**Live Test** Qlik Cloud connection, the built-in skills, MCP servers, packages and checks, and
your Settings. Demo data is now opt-in (`BIM_SEED=1` on an empty database).

The front end still carries the designed **Sales Analysis** walkthrough
(`/migrations/JOB-2026-0112-01`) as a demo of every screen. The Overview and sidebar show your
real migrations whenever the backend is running.

A real Qlik → Power BI run on the hub (before the clean-up) cost about $1.40 for Pre-check and
$2.50 for Semantic model with Claude Opus 5.5.
