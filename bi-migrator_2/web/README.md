# PalTech BI Migrator — web front end

Angular 21 (standalone components, signals, zoneless) + PrimeNG 21, styled with the PalTech Design
System tokens. Built from the design handoff in `../bi-migrator-handoff/` (see its `CLAUDE.md`).

```
npm install
npm start          # http://localhost:4200
npm run build      # production build in dist/web
```

## Backend

The backend is in `../server` (FastAPI + SQLite; see its README). `npm start` proxies `/api` to it
on port 8765 (`proxy.conf.json`). The left menu says which mode you're in:

- **Backend connected**: Projects, Connections, Customize, the Test library, Activity log and
  Settings load from and save to the backend (`src/app/core/api.service.ts`; each store's
  `reload()`). Settings → This computer runs the backend's environment doctor. Connection and MCP
  secrets go straight to the backend, encrypted, and never come back.
- **Sample data · backend not running**: everything works in memory as before; a reload resets it.

Migrations are live too (`migration.store.ts`):
- **New migration** creates the migration and starts Pre-check (`POST /api/jobs`), then opens it.
- **Pipeline**: stages, status, Start, Approve, Reject, Re-run and Stop go to the backend; the
  page polls every second while a stage runs. What's typed in the message box goes with Reject or
  Re-run; notes sent from it reach the agent on the next re-run. Checks and system lines show in
  the chat with a "Check ·" or "System ·" label.
- **Activity** shows that migration's events. Projects and the Activity log link to every migration.
- **Changes required** (live migrations): the converter's gaps and the number checks that didn't
  match, from bim-verify. Each needs a decision and a reason; Validation waits for the number
  checks and Publish for the gaps, and the page offers the re-run once all are signed off
  (`pages/migration/gap-review.ts`). The Pipeline tab links here when a stage is waiting.
- **Analysis and Scope** (live migrations, Qlik source): upload the app export (.zip) there, or
  in New migration's "Upload a file or folder" (it's read before Pre-check starts). bim-read's
  results fill the same designs the sample uses (`pages/migration/analysis.*`, `scope.*`,
  `source-upload.ts`); leaving items out is saved to the backend, and leaving out a sheet leaves
  out its visuals. Other sources say bim-read can't read them yet.
- Connect, Report and Tests need bim-write / bim-verify lint and the test agent; for migrations
  other than the sample they say so and link to the sample's version.
- Sales Analysis (JOB-2026-0112-01) runs live as well and keeps its sample tabs; its Semantic
  model results are labelled as sample figures.

Without the backend, only the Sales Analysis sample opens, and its stages run on a timer.

## What is real and what is sample data

Without the backend, everything shown is sample data lifted from the design artboards
(`src/app/core/sample-data.ts`). State lives in `src/app/core/migration.store.ts` (signals), so
the tabs agree with each other within a session; a reload resets it.

Works in the browser:
- New migration: source/target tiles (blocked routes disabled), run mode, sign-in vs upload,
  route summary. "Start migration" opens the sample migration.
- Pipeline: Approve / Reject / Re-run move through the 5 stages (a short timer stands in for a run);
  the agent chat records messages and the planned-change buttons.
- Changes required: ticking items updates the tab badge, the rail count and the Overview KPI.
  "Download migration notes" saves the checklist as Markdown.
- Tests: item filters and selection, the "Same steps on both sides" switch, script file tabs,
  Download script, and "Add to changes required".
- Overview: project filters; Ctrl K focuses search.
- Migration → Connect: source and target sign-in details and checks, data sources, this computer.
- Migration → Analysis: what was read from the source, complexity, pre-checks, visuals with no
  equivalent, and folding detail sections (tables, measures, variables, load script).
- Migration → Scope: include or leave out objects by type; leaving out a sheet leaves out its
  visuals; the in-scope count updates the Scope tab badge.
- Platforms come from the Skills Export's `capability-matrix.json` (`src/app/core/tools.ts`):
  17 sources, 5 targets (Power BI, Tableau, QuickSight, Streamlit, Omni), 80 routes with maturity.
  New migration only offers those targets, shows the route's maturity, and offers Fabric as a
  Power BI publish option. Sigma was removed from scope on 9-Dec-2026.
- Customize (left menu): built-ins follow `../docs/mcp-and-tools-plan.md`: the 26 skills from
  the Skills Export, official vendor MCP servers and the planned
  `bim-read/convert/write/verify` servers (marked "not built yet"), the runtimes and CLIs, and the
  stage gates and checks. Built-ins can be switched off but not removed; your own can be added,
  edited and removed. MCP secret values are never shown back, only their names.
- Projects: cards with status, progress and counts rolled up from each project's reports; search,
  filter, sort; New project. Project page: reports table, defaults for new migrations (run mode,
  publish-to connection), and the library tests that run there. "Add a report" opens New migration
  with the project picked.
- Connections: BI tools and databases with sign-in checks; add, edit, remove (warns when
  migrations use it). Secrets are never kept or shown: the field is cleared on save and on close.
  New migration's connection list comes from here, and "Add a connection…" opens this page with
  the tool picked.
- Activity log (left menu) and each migration's Activity tab: who did what, grouped by day, with
  type and person/agent filters, search, details, and CSV export of what's shown. Actions taken
  in the app (gate decisions, checklist ticks, scope, connections, Customize, library tests,
  projects, settings) are added as they happen. History is in memory, so a reload resets it.
- Settings: migration defaults (run mode, which stages stop, tolerance, look-alike threshold),
  agent models and what the agents can see, files, notifications, date format, and checks of
  this computer. Saved in this browser's localStorage. New migration, New project and the Test
  library start from these defaults.
- Tests (left menu) is the **test library**: custom tests reused across all or selected migrations.
  A migration's own Tests tab is separate; its tests belong to that migration only.

Buttons that need the backend (Run test, Regenerate, New project, Download files, …) show a toast
saying so rather than pretending.

## Layout

| Path | What |
| --- | --- |
| `src/styles/paltech-tokens.css` | Copy of `paltech-ds/colors_and_type.css` (font import moved to `index.html`) |
| `src/styles.css` | Global classes: cards, buttons, pills, tables, meters |
| `src/app/core/` | Tool list and route rules, sample data, store, toasts |
| `src/app/ui/` | Rail, `pt-icon`, `pt-tool-tile`, changes checklist |
| `src/app/pages/` | One folder per screen: Overview, New migration, migration shell and its 8 tabs, Projects, Connections, Test library, Customize, Activity, Settings |

## About @pt/palette

`@pt/palette` isn't on the public npm registry. Until it is installed from PalTech's registry, the
app uses PrimeNG 21 directly (Aura preset recoloured to the PalTech indigo ramp, in a `primeng`
CSS layer so app styles win) plus small stand-ins named like the real components (`pt-icon`,
`pt-tool-tile`). Swap those for the real `<pt-*>` components once the package is available.

## Not built yet (open items from the handoff)

Dark theme (shown as "not available yet" in Settings); real logo and tool icons; live content for
Connect, Analysis, Scope, Report, Changes required and Tests (needs the `bim-*` servers).

Connect, Analysis, Scope, Customize, the Test library, Projects, Connections, Activity and Settings had no artboards in the handoff; they were
designed in code in the same style, with content based on q2p's Pre-check, Analysis and Migration
Scope screens. Worth a design review.
