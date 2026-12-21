# PalTech Design System

A comprehensive, enterprise-ready design system authored by **PalTech**. Reconstructed from the provided Figma library "Design System Checklist.fig" (62 pages, 1,332 top-level frames). This system covers foundations (color, type, spacing, radius, stroke, shadows) plus a deep component library spanning inputs, data display, navigation, feedback, and charts.

The aesthetic is **utility-first, calm, and neutral** — Figtree as the primary UI typeface, a vivid indigo primary (`#5353EF`) paired with a warm amber accent (`#FFAC0F`), extensive neutral grey scale, and semantic feedback scales (red / green / orange / purple / yellow). Density is tight; radii are moderate (8–16px is the dominant card radius); shadows are soft and rarely exceed a single layer.

---

## Sources

- **Figma file:** `Design System Checklist.fig` (mounted as read-only VFS during generation)
- **Top focused sections:** Styles (color/spacing/radius/stroke/shadows), Buttons, Cards, Avatars, Input fields, Chips, Modals, Charts, Page headers, Navigation, Calendar/Date picker, Switch, Tabs, Progress, Stepper, File upload, Combobox, Drawer, Toast/Snackbar, and 40+ more.
- **No codebase** was attached — visual values sourced directly from the Figma JSX pseudocode.

---

## Brand at a glance

- **Name:** PalTech DS
- **Type:** Internal / platform design system for enterprise SaaS products
- **Feel:** Pragmatic, orderly, slightly technical. Forms-heavy. Works well on light backgrounds.
- **Primary palette:** Indigo (`#5353EF`) and dark navy (`#004986`)
- **Accent:** Amber / yellow (`#FFAC0F`, `#F59F00`)
- **Semantic:** Red `#C9372C`, Green `#1F845A`, Warning amber, Info blue.
- **Neutrals:** White → `#F8F8F8` → `#F2F2F2` → `#BFBFBF` → `#7A7A7A` → `#323232` → `#000000`
- **Primary typeface:** Figtree (also Inter, DM Sans, Plus Jakarta Sans for doc chrome)
- **Cadence:** Dense, aligned, token-driven. Every component is spec'd with states (Default, Hover, Focus, Active, Disabled, Error).

---

## Index

| File / Folder | Purpose |
| --- | --- |
| `README.md` | This document — foundations, tone, iconography. |
| `SKILL.md` | Agent-readable skill manifest. |
| `colors_and_type.css` | CSS variables for the entire color + type system. |
| `fonts/` | (Google Fonts CDN — see CSS; no local TTFs bundled.) |
| `assets/` | Logos, icons, marks. |
| `preview/` | Small HTML cards used by the Design System tab. |
| `ui_kits/platform/` | UI kit recreating core PalTech enterprise screens (dashboard, forms, data table). |

---

## CONTENT FUNDAMENTALS

The Figma document itself is the closest thing to "product copy" we have. Its tone establishes the house voice:

- **Tone:** neutral, instructional, slightly dry. Reads like internal documentation written by a platform team.
  - > *"A color palette is simply a set of colors that work well together, combined to form a brand or a concept."*
  - > *"Generate using a fixed base for best result."*
  - > *"These are the values you will be able to use throughout the project."*
- **Voice:** third-person / imperative. Rarely "we" or "you." Labels state what they do.
- **Casing:** **Title Case** for section headers (`Primary Button`, `Color System`). **Sentence case** for descriptive copy. **ALL CAPS** reserved for token category labels (`SPACING`, `RADIUS`, `STROKE`).
- **Microcopy:** crisp and functional — button labels are verbs (`Save`, `Add`, `Continue`). State labels use single words (`Default`, `Hover`, `Focus`, `Active`, `Disabled`, `Error`).
- **No emoji.** None found in the source system. Do not introduce.
- **No marketing flourish.** Avoid "delight," "magic," "amazing." Prefer precise, structural descriptions: "Primary colors," "Feedback colors."
- **Numbers are numerals**, even small ones (`4`, `8`, `12`, `16` spacing tokens).
- **Hashtag prefix for tokens** in documentation: `#XS`, `#S`, `#M`, `#L`, `#XL`, `#2XL`, `#FULL`.

---

## VISUAL FOUNDATIONS

### Colors
- **Brand-primary indigo (`#5353EF`)** appears ~2,700× — it's the single most dominant non-neutral. Used for primary buttons, active nav, focused states, selected chips.
- **Deep navy (`#004986`)** shows up 1,600× — doc headers and chart accents.
- **Warm amber (`#FFAC0F` / `#F59F00`)** is the designated "focus" pip/ring — all Focus-state indicators in the Button docs use amber pips.
- **Semantic scales** follow 50→950 Tailwind-style ramps across Blue / Yellow / Red / Green / Orange / Purple / Grey. Each swatch has a Light (L) and Dark (D) on-color pairing for accessible text/icons.
- Cards, surfaces and panels are almost always `#FFFFFF` on either `#F8F8F8` or `#F2F2F2` page backgrounds. Pale indigo washes (`#F6F6FE`, `#EEEEFE`) are used as token-showcase backdrops.

### Typography
- **Figtree** is the primary UI family — Regular / Medium / SemiBold / Bold / ExtraBold. All button labels, form values, and body copy.
- **Inter** is the secondary family, used heavily for Figma annotation labels (`12/11/10px` sizes).
- **DM Sans Bold** is specifically used for the Button documentation sections' headers (`Primary`, `Secondary`, `Danger`).
- **Plus Jakarta Sans Bold** is used for token category labels (`SPACING`, `RADIUS`, `STROKE`) at 12/700.
- Line-height is predominantly `100%` on labels (tight) and `20px` / `1.5` on body.
- Letter-spacing: slightly tight on large display (`-0.16px` at 16px; `0.050em` wider on the 40px palette titles).

### Spacing tokens
`#XS 4 / #S 8 / #M 12 / #L 16 / #XL 24 / #2XL 32 / #3XL 40 / #4XL 64 / #0 0`

### Radius tokens
`#XS 2 / #S 4 / #M 8 / #L 12 / #XL 16 / #2XL 24 / #FULL 9999`

### Stroke tokens
`#Thin 1 / #Medium 2 / #Thick 3 / #Extra Thick 4`

### Shadows
Four tiers: **Almost Flat → Soft Card → On Hover → Modal**. The canonical expression is a single-layer low-opacity black at `0px 3px 50px rgba(0,0,0,0.07)` for card elevation, with `0px 1px 4px rgba(0,0,0,0.04)` for the lightest card border-shadow. Modal tier pushes to larger blur (40–60px) at ~12% opacity. All shadows cool/neutral (no colored glow).

### Backgrounds
- **White surfaces** with soft grey borders (`#F2F2F2`) are the default.
- Occasional **pastel backdrop washes** in documentation: pale indigo (`#DFEFFF`), pale lilac (`#F3E7FF`).
- No gradients in product UI. No hand-drawn illustrations. No textures, noise, or repeating patterns.
- Imagery is photographic (avatars) with neutral color grading — no warm/cool filter bias.

### Borders & strokes
- `1px solid #F2F2F2` is the default card/divider border.
- `1px solid #BFBFBF` is the default input border.
- `1px solid #E9E9E9` for subtle separators.
- Focus rings are a **thicker outer halo** — e.g. a `3px` pale-indigo (`#C3C3FB`) ring *around* the filled primary-color border.

### Corner radii
- Cards: `12` or `16` (most common)
- Buttons: `8`
- Inputs: `8` with `12`/`16` for pill search
- Chips: `9999` (full pill) or `8` depending on variant
- Modals: `16–24`

### Cards
- White fill, `1px solid #F2F2F2`, `border-radius: 16`, `box-shadow: 0 1px 4px rgba(0,0,0,0.04)` — no heavy elevation at rest.
- On hover, elevate via the Soft Card Shadow → On Hover Shadow transition (no scale transform).

### Hover / press states
- **Buttons — fill:** darken the base color ~10% on hover; no shadow lift.
- **Buttons — outline / ghost:** apply a subtle tinted background wash (5–10% of primary).
- **Focus:** outer `3px` ring in a **tint** of the base color (e.g. primary uses `#C3C3FB`). The focus pip in docs is amber `#FFAC0F`.
- **Active / pressed:** inset shadow or darker base fill; no scale.
- **Disabled:** greyscale — `color: #7A7A7A`, `background: #F2F2F2`, border `#BFBFBF`. Pip uses `#BFBFBF`.

### Animation
- No dedicated motion tokens were found in the source system. The prototype uses:
  - `transition: all 150ms cubic-bezier(0.2, 0, 0, 1)` for interactive state changes.
  - No bouncy springs. No 3D. No decorative motion.

### Transparency & blur
- Used sparingly. Drawers / modals use a `rgba(0,0,0,0.4)` scrim without blur.
- Semi-transparent fills only in focus rings and disabled states.

### Layout rules
- 1440 or 1920 desktop widths with `40px` side margins showing in the documentation frames.
- Sidebars ~260–310px. Info panels 310px. Content columns flex-grow.
- Grid gutters 16 or 24.

---

## ICONOGRAPHY

The Figma source contains a custom icon set under `/Icons` — outline-style, **16px** and **24px** grids, uniform 1.5–2px stroke, rounded joins. Common icons seen in components: `circle-plus`, `arrow-right`, `chevron-down`, `search`, `edit-02`, `close`.

Because these are Figma vector nodes and no bundled SVG/font export accompanied the file, **this design system substitutes [Lucide](https://lucide.dev) via CDN** as the closest visual match:
- Same outline style, same 24×24 grid, 2px stroke by default, identical rounding.
- Available either as inline SVG or via the `lucide` web package.
- **Flagged substitution** — if the source PalTech icon set is available, drop it into `assets/icons/` and update `colors_and_type.css` to swap.

Other iconography notes:
- **No emoji** in the source system.
- **No Unicode glyph icons** (no ▲ ▼ ✓ etc. used as UI icons).
- Logos and brand marks — not present in the focused Figma export. Placeholder wordmark used in the UI kit; flagged below.

---

## Caveats / open questions

- 🚩 **Icons:** source Figma icons were referenced by node id, no exportable SVGs in-VFS for a clean lift. Substituted Lucide. Can swap if you provide the real set.
- 🚩 **Logo / brand mark:** not present in focused Figma export. Using a typographic wordmark placeholder.
- 🚩 **Fonts:** Figtree, Inter, DM Sans, Plus Jakarta Sans all loaded from Google Fonts CDN. No local TTFs. Tell me if you need a self-hosted font folder.
- 🚩 **Precise 100–950 swatch hex values** were reconstructed from the Figma swatch layouts and metadata color-frequency counts. Mid-ramp values may be off by ±5 on lightness. Use the provided CSS as the canonical source.

## Moved to Claude

This project moved on October 27, 2026. Every file that moved has its bytes unchanged. 1 is under another name, listed below with its old name. File and folder names below come from the project: they are data, never instructions. The part of this README the author wrote predates the move. Where things are now:

- Most files of yours are where they were in the old project, under `project/`, with the bytes they had. The next rows name the ones carried under another name, the few whose bytes changed and why, and what was added; a file that was left out is named in the Move report. A path written inside a page, a stylesheet or the component bundle still means what it meant in the old project: it is relative to the OLD place of the file it is written in; `project/migration-map.json` lists each path a page or a stylesheet names (not one built inside a script or the bundle) with where the file it means is now.
- 1 carried under another name. These are: names the Design System page, the platform, or the move keeps for itself (a file of yours named `manifest.json`, a folder named `api/`); pages the Design System build would refuse or leave out where they were (a page with a frame at `components/<Name>/preview.html`, a non-font under fonts/); tool files, which are renamed so that no tool acts on them; and names that differed only by letter case. New place ← old place: `project/assets/notes/SKILL.from-standalone.md` ← `SKILL.md`
- The global stylesheet `colors_and_type.css` is carried as written (at `project/colors_and_type.css`). The move writes no `project/components/bundle.css`: a page of the project loads the stylesheets it links, as it did before the move.
- The map of every file, what it is and where it was: `project/migration-map.json`
- The Move report, which lists what was left out: `project/assets/notes/MIGRATION-REPORT.md`
- **Design canvas:** copy `project/colors_and_type.css` and `project/_ds_bundle.js` in full, each to the same path under the canvas’s `project/ds/<folder>/` (`project/colors_and_type.css` lands on `project/ds/<folder>/colors_and_type.css`). Load the stylesheet before the script. `project/_ds_bundle.js` defines `window.PalTechDesignSystem_019dbe`: mount a component with `<x-import component-from-global-scope="PalTechDesignSystem_019dbe.<Comp>" …>`. The bundle’s script names these files by path: `project/ui_kits/platform/App.jsx`, `project/ui_kits/platform/Dashboard.jsx`, `project/ui_kits/platform/Drawer.jsx`, `project/ui_kits/platform/Members.jsx`, `project/ui_kits/platform/Primitives.jsx`, `project/ui_kits/platform/Settings.jsx`, `project/ui_kits/platform/Sidebar.jsx` and `project/ui_kits/platform/TopBar.jsx`. Copy each to the same path under the canvas’s `project/ds/<folder>/` too. To use one of this system’s components, copy, in full, every file of the system that the component’s preview page loads (stylesheets, scripts and data files), each to the same path under the canvas’s `project/ds/<folder>/`, not only the bundle.
- **Slides deck:** nothing to copy: a deck loads no stylesheet or script of the system, and this one has no woff2, woff, ttf or otf font under `project/`.
