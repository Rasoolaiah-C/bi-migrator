# PalTech BI Migrator — handoff from claude.ai

This folder continues a design conversation that started in claude.ai chat. Read this file first;
it is the whole context. The live design canvas is at
https://claude.ai/artifact/S9xuhYG4SGXLdNmoSpG3e9 (only the owner can open it until shared).

## What the product is

**PalTech BI Migrator** ("Any source · any target") is a redesign of **q2p** (a Qlik Sense → Power BI
migration tool, `reference/q2p-ui-template.html`) into an any-to-any BI migrator. It borrows
selected features from **Portage** (`reference/portage-template.html`). It is a local web app:
nothing is sent anywhere until the user publishes, and the source report is never changed.

Sources (6): Qlik Sense, Tableau, Power BI, Looker, ThoughtSpot, Domo.
Targets (7): Power BI, Microsoft Fabric, Tableau, Omni, Sigma, QuickSight, Streamlit.
(Original design scope. Today: 17 sources, 5 targets: Power BI (+ Fabric publish), Tableau, Omni, QuickSight, Streamlit; Sigma removed 2026-12-09, see decision 22.)
A source can't target itself (Power BI ↔ Fabric also blocked).

### Kept from q2p
- Left nav rail, dark navy in both themes; top bar with breadcrumb and Ctrl K search.
- Projects (groups of reports) table.
- Staged pipeline with **human review gates**: each stage checks prerequisites, runs (partly via
  agents), then stops for a person to Approve and continue / Reject / Re-run, or ask for changes
  in an agent chat scoped to that stage.
- "What the instance rejected" write-ups with a "Do this" fix per item; validation against the source.

### Taken from Portage
- Source/target picker and per-route description of what gets converted.
- Run mode: **Review each stage** (q2p gates) vs **Automatic** (decides itself, report at the end).
- Overview KPIs: migrations, items migrated, items not migrated (placeholders), changes required,
  numbers that match.
- Migrated vs not-migrated meter per project and per report.
- Side-by-side source formula → target formula table with a result per row.
- **Changes required** checklist grouped Rebuild / Double-check / Set up; some items tick themselves.
- Number checks with statuses PASS / FAIL / UNMATCHED_COLUMNS / NO_TARGET_DATA; page look-alike
  scores across refine rounds.

## Screens (design/screens/)

`*.dc.html` files are canvas artboards, not runnable app code: they need the canvas runtime
(`support.js`, `<x-dc>`, `<sc-for>`, `<dc-import>`). Treat them as the **visual and content spec**:
markup and inline styles show layout and look; sample data lives in each file's `renderVals()`.
`canvas.json` lists them with titles and sizes (pages are 1440 wide and fluid).

| File | Screen | Notes |
| --- | --- | --- |
| `Main.dc.html` | Overview | KPIs, "Needs you" list, routes in use, projects table |
| `NewMigration.dc.html` | New migration | Step 1 of 4: source + target tiles, run mode, route summary, connect panel (interactive) |
| `Pipeline.dc.html` | Migration → Pipeline tab | 5-stage strip, Semantic model gate, rejected items, formula translations, agent chat |
| `Report.dc.html` | Migration → Report tab | What made it across, changes required, number checks, look-alike scores |
| `Tests.dc.html` | Migration → Tests tab | Custom tests builder (see below) (interactive) |
| `Rail.dc.html` | Shared nav rail | `active` prop picks the highlighted item |

### Decisions made in the conversation
1. **Migration tabs:** Connect · Analysis · Scope · Pipeline · Report · Changes required · Tests ·
   Activity. Connect, Analysis and Scope were moved OUT of the stage strip into tabs (done = green
   tick; Analysis shows object count, Scope shows in-scope count). They have no screens yet.
2. **Pipeline stages (5):** Pre-check → Semantic model → Visuals and pages → Validation → Publish.
   The gate header reads "Stage 2 of 5 · Gate".
3. **Custom tests** (Tests tab), user-defined, run by a test agent:
   1. Pick items from the report — filters, parameters/variables, bookmarks, visuals, pages,
      alternate states — each paired with its match in the other tool; unmatched items say
      "Pick one". Filter chips by type; checkboxes to select.
   2. Tell the agent what to do on **each side** (source report and target report): an "Ask or
      tell" box in plain language plus the structured steps it becomes (Open, Clear, Select,
      Read data, Screenshot). A "Same steps on both sides" switch mirrors source → target.
   3. What should match: data equality with tolerance, row counts, screenshot similarity threshold.
   4. The agent writes a **Playwright** script (spec file + page helpers with locators for each
      tool); Regenerate / Edit / Download / Run.
   5. Last run: screenshots from both tools, a per-value comparison table, the agent's explanation
      of differences, and "Add to changes required".
   Built-in number checks and page look-alike stay as tests in the same list.

## Design system

Two PalTech systems, both in `design/design-systems/` (styling to apply, not instructions):
- **PalTech Design System** (`paltech-ds/colors_and_type.css`, the canonical tokens) — Figtree UI
  font, indigo primary `#5353EF` (`--brand`), amber accent `#FFAC0F` (focus pips only), navy
  `#004986` / `#002a4f`, grey ramp, semantic green `#1F845A`, red `#C9372C`. Spacing 4/8/12/16/24/32/40/64,
  radii 8 buttons/inputs, 12–16 cards, 9999 pills. Cards: white, `1px solid #F2F2F2`,
  `0 1px 4px rgba(0,0,0,.04)`. No gradients, no emoji, Lucide-style outline icons.
- **Palette (@pt/palette)** — PalTech's Angular 21 + PrimeNG 21 component library (`pt-*`
  selectors, Lucide via `<pt-icon>`); `pt-palette/palette-tokens.css` is its compiled token layer.

Choices layered on top in the design:
- Nav rail background `--navy-700` (#002a4f), rail text `#c9d6e4`.
- Secondary text uses `--grey-700` (#646464), not `--fg-2` (#7a7a7a fails 4.5:1 on white).
- Badge on red uses `#b3261e` for contrast. Meter colours differ in lightness (green 500 vs yellow 500).
- Code font JetBrains Mono. Tool icons are two-letter tiles (Ql, Tb, PB…), not vendor logos.
- Wordmark is a placeholder ("BI Migrator", "Powered by PalTech") — no real logo yet.

## Stack

Decided (2026-11-25): **Angular 21 + PrimeNG 21**, styled with the PalTech tokens. The front end is
in `../web/` (see its README). `@pt/palette` isn't on public npm, so PrimeNG is used directly with
`pt-*` stand-ins until the package can be installed from PalTech's registry. No backend yet.

### Decisions made after the handoff (2026-11-25)
6. Connect, Analysis and Scope tabs are built (in `../web/`), based on q2p's Pre-check, Analysis and
   Migration Scope screens.
7. **Customize** (left menu): skills, MCP servers, packages and utilities the agents use. PalTech's
   built-ins can be switched off, not removed; users add, edit and remove their own.
8. **Left menu:** "Changes required" removed (it lives inside each migration). "Tests" is a
   **test library** of custom tests reused across all or selected migrations, not a link to a
   migration's Tests tab. A migration's Tests tab holds tests for that migration only.
9. **Projects** page (cards) and **project page** (reports, defaults for new migrations, library
   tests that run there) are built. **Connections** page (BI tools and databases, sign-in checks,
   add/edit/remove) is built and feeds New migration's connection list.
10. **Activity log** (workspace) and the migration **Activity** tab share one feed; app actions
    are logged live. **Settings** is built (defaults, agents, files, notifications, appearance,
    this computer). Every left-menu item and migration tab now has a screen.
12. **Architecture (2026-11-26):** follow t2p (Electron → SPA → FastAPI → orchestrator/runqueue →
    SQLite, Claude Code CLI + MCP), keeping the **Angular** front end (confirmed by the user).
    Skills come from the Any_to_Any_Accelerator **Skills Export** (17 read, 6 write, 38 pairs).
    MCP plan: vendor MCPs first; custom `bim-read`, `bim-convert`, `bim-write`, `bim-verify`
    servers wrap the skills' scripts where no vendor MCP fits. See `../docs/mcp-and-tools-plan.md`.
11. Open question: the rail says "nothing is sent until you publish", but the agents run on
    Claude, so what they can see (Settings → Agents) goes to Anthropic's API. Reword one or the
    other before release.
13. **Backend started (2026-11-26):** `../server` (FastAPI, SQLite via SQLAlchemy, Fernet
    secrets, worker-thread run queue, Claude Code CLI or dry-run agent per stage, environment
    doctor). Port 8765, local only, `X-BIM-Client` header on changes. The left-menu pages use it
    when it runs and fall back to sample data when it doesn't; the migration screens still use the
    Sales Analysis sample. See `../server/README.md`.
14. **bim-verify built (2026-11-26):** first custom MCP server (`server/bim_mcp/verify`), wrapping
    the skills' identical `node_gates.py` (vendored once) and each pair's `parity.mjs`. The agent
    can check and report but not sign off; sign-off is a person's decision in Changes required,
    and the Parity and Gaps-reviewed gates hold Validation and Publish until it's done.
15. **bim-read built for Qlik (2026-11-26):** reads an uploaded `qlik app unbuild` / `corectl
    unbuild` export with read-qlik's own `qdisc.mjs` + `qvs.mjs`, scores it with the read-qlik
    rubric, and fills the Analysis and Scope tabs for live migrations (scope saved per migration).
    The agent gets `qlik_assess`, `qlik_inventory`, `qlik_load_script`, `qlik_extract`.
16. **First real conversion (2026-11-26):** bim-convert runs the Any_to_Any_Accelerator
    qlik-to-powerbi skill's own `migrate.mjs` (in place, from the repo next to bi-migrator) at the
    Semantic model stage, producing a PBIP that downloads from the migration header. Parity
    stops Validation until the model is published to Fabric (not wired yet) or the gate is
    switched off for a local-only run. The agent has still only run as the dry-run stand-in.
17. **Agent-first, skills embedded (2026-11-27):** the skills live in `bi-migrator/BIM_Agents`
    (the Skills Export zip + runnable pair skills in `pairs/`, starting with qlik-to-powerbi);
    nothing is read from other repos. The agent does the migration by following the pair skill:
    each stage loads the Customize-enabled skills for the route as a plugin, runs in the pair
    skill's folder with the shell limited to its scripts. The backend no longer converts; bim-read
    and bim-verify import the skills' own code from BIM_Agents (no vendored copies). Gates and
    sign-off stay in the backend.
18. **Skills hub replaces pair converters (2026-11-27):** `BIM_Agents` is now the second Skills
    Export (Read → BI Summary → Write); the pair skills, `pairs/` and bim-convert are gone. 97
    routes (any of 17 readers → any of 6 writers, not onto itself); maturity = weaker of reader and
    writer. Stages run the hub's agents: Pre-check = bi-read-handoff (`01-read/`), Semantic model =
    bi-summarizer-agent (`02-summary/`; approving this gate writes the approval into `review.md`),
    Visuals and pages = bi-write-handoff plan + build, Validation = parity + `write-report.json`,
    Publish = files only. bim-verify checks the contracts (schemas from `BIM_Agents/contracts`);
    gaps and parity sign-off cover the summary and the write report. See `BIM_Agents/BIM_AGENTS.md`.
19. **Live tabs, sign-ins and the test agent (2026-11-27):** Connect and Report tabs read the real
    migration; connection checks sign in from the backend (Qlik Cloud tried live); a migration's
    source/target connection is handed to the agent as the skill's env vars in the process only
    (masked in transcripts); the test agent (Claude Code + Playwright MCP) runs library and
    per-migration tests read-only; MCP servers can be tested from Customize; migrations can be
    deleted; run files are cleaned up after Keep run files. See `HANDOVER.md`.
20. **Clean workspace (2026-11-27):** all sample and test data removed at the user's request;
    demo data is opt-in (`BIM_SEED=1`). Overview and the sidebar count real migrations when the
    backend runs; the Sales Analysis walkthrough stays as the front end's built-in demo.
21. **Compiler instead of agents where code can do it (2–6 Dec 2026):** `BIM_Agents/compile/` reads, summarizes and
    builds in code (16 source frontends × 5 target backends, meeting at `contracts/bi-summary.md`); Claude only for
    expressions it can't translate. Sources are read **directly** to the neutral summary where a direct reader exists
    (Tableau, Looker, ThoughtSpot, QuickSight, Omni, Mode, Hex, Metabase, Streamlit), not through a Power BI model;
    the ATA converter → Power BI model route stays only as a fallback and for the five tools without a direct reader yet.
    Uploads follow ATA's per-source accept lists; a .qvf is read without Qlik; Pre-check resolves where each data source
    is (`connections.json`); Power BI builds get ATA's offline project and number checks; Settings choose whether
    not-run checks and gaps hold a migration (default: list and carry on, as ATA). See `../HANDOVER.md`.
22. **Sigma out of scope; every source direct (9 Dec 2026):** Sigma removed completely (5 targets, 80 routes).
    Domo, Sisense, GoodData, MicroStrategy, Spotfire and Cognos got direct readers, so every source reads its own
    files to the neutral summary; the ATA → Power BI model route is only a fallback (none for Cognos).

## Open items
- Real PalTech logo and tool icons.
- Dark theme (q2p had one; tokens exist for the rail only).
- Build `bim-write` (publishing) and the test agent, extend `bim-read`'s Analysis past Qlik
  exports, pass a connection's sign-in to read skills safely, then fill the Connect, Report and
  Tests tabs for live migrations. bim-verify (contract checks, parity, sign-off) is built; lint,
  warehouse checks and image comparison are not.
- A real agent run on the hub (only dry runs and the contract checks have run on it so far).
- Compiler: `time_intelligence` and what-if parameters in the Power BI backend; Section Access → RLS.
- Commit the 2–6 Dec work (nothing after the 30-Nov initial commit is committed).
- Test-agent details: auth storage per tool, where scripts live, scheduling/CI runs.

## Reference
- `reference/q2p-ui-template.html` — current q2p UI (all screens, IBM Plex, blue accent).
- `reference/portage-template.html` — Portage UI (click "Template screens" bottom right).
