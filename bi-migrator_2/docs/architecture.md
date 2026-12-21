# Architecture

BI Migrator is a local app: a web front end, a Python backend, a JavaScript code converter and a folder of agent
skills. Everything runs on the user's computer; nothing is hosted.

```
 browser ── web/ (Angular) ──/api──▶ server/bim (FastAPI, SQLite)
                                        │
                                        ├─ api/            one module per screen
                                        ├─ pipeline/       runs a migration stage by stage
                                        │     ├─ compiled.py ──node──▶ engine/compile.mjs   (code converter)
                                        │     └─ agent.py ──claude -p──▶ Claude Code + skills/  (AI agent)
                                        │                                   │
                                        │                                   └─ MCP: server/bim_mcp (bim-read, bim-verify)
                                        └─ run folder:  01-read/ → 02-summary/ → 03-write-<target>/
```

## The parts

| Part | Language | Job | Entry point |
|---|---|---|---|
| `web/` | TypeScript, Angular 21 | Screens: projects, migrations, review gates, Customize, Settings, Assistant | `web/src/main.ts`; `npm run build` → `web/dist/web/browser`, served by the backend |
| `server/bim/` | Python, FastAPI, SQLAlchemy | API, database, migration pipeline, review gates, sign-offs | `server/bim/main.py` (`python -m bim.main`, port 8765) |
| `server/bim_mcp/` | Python (+ small `.mjs` shims) | MCP servers: `bim-read` reads uploads and `bim-verify` checks hand-offs (given to stage agents); `bim-app` is the Assistant's way to act on the app | `python -m bim_mcp read\|verify\|app` |
| `engine/` | JavaScript (Node.js) | The code converter: reads a source, writes the BI summary, builds the target, without an agent | `engine/compile.mjs` |
| `skills/` | Markdown + scripts | What the AI agent follows for each stage, and the hand-off contracts | `skills/README.md`; agent definitions in `skills/agents/` |

## The middle layer

Every migration goes through one tool-neutral BI summary, defined in `skills/contracts/bi-summary.md` and
`bi-summary.schema.json`. Readers only produce it; writers only consume it. That is why any of the 17 readers can
feed any of the 5 writers (80 routes) and why one approved summary can be written to several targets.

The other contracts are the hand-offs on either side: `source-extract` (Read → Summary), `neutral-formula` (how a
formula is written in the summary) and `write-report` (what a writer built). `server/bim_mcp/verify/` checks every
hand-off against these schemas at run time.

## Two ways a stage runs

| | Code converter (`engine/`) | AI agent (Claude Code + `skills/`) |
|---|---|---|
| Used for | BI summary, Semantic model, Visuals and pages, on every route it covers | Read when BI Migrator can't read an upload itself, anything the converter can't do, Validation |
| Speed | About a second | Minutes |
| Called from | `server/bim/pipeline/compiled.py` | `server/bim/pipeline/agent.py` |
| Switch | `BIM_COMPILE=0` turns it off | `BIM_AGENT=claude` (real), `dry-run` (writes nothing) |

When the converter can't do a stage, the stage falls back to the agent, so turning the converter on never makes a
migration fail that would have worked.

## Where data lives

| What | Where |
|---|---|
| Database, secret key, run folders | `BIM_DATA_DIR` (default `~/.bi-migrator`); each migration in `runs/<job>/work/` |
| Skills the agent uses | `skills/` in this project (`BIM_SKILLS_DIR` to point elsewhere) |
| Code converter | `engine/` in this project (`BIM_ENGINE_DIR`) |
| Built web app | `web/dist/web/browser` (`BIM_WEB_DIR`) |

## Code that is shared, and code that is copied on purpose

- `engine/lib/powerbi/` is the converter's one Power BI library. Before the restructure it existed in up to
  23 places.
- The converter imports a few parsers and writers straight from `skills/` (Tableau, Looker, Metabase and Qlik
  parsers; Tableau, QuickSight and Streamlit writers).
- Four skills keep their own copy of the Power BI library, because the agent receives each skill folder on its own.
  `tools/check_shared_libs.py` checks those copies against `engine/lib/powerbi/`.
- Each read skill keeps its `assessment/` sub-skill: the Customize screen lists it as part of the skill, and the
  read agent has an assessment mode.
