---
name: visualize
description: "Create visualizations and interactive tools directly in conversation. Proactively use to show how something works; explore 'what happens when', 'what changes', or 'help me understand'; compare or inspect; create simulations, maps, charts, graphs, and mockups. Use standard tools for static scientific figures."
---

# Visualize

- A new standalone file/website/app/component request is not an in-conversation visualization request, even with charts or interactivity; build it in the open project. A request to preview, explain, or explore a proposed interface in conversation is.
- Create an inline visual only when seeing or exploring it in the conversation materially improves the explanation; do not create one merely because data, charts, or an interactive page appear.
- Return a Markdown table directly when the user asks for a table. Use a fenced Mermaid block (no visualization file) when labeled nodes and edges fully explain a static structure; use HTML for dynamics, spatial motion, adjustable inputs, and other interactive visuals.
- Work silently: never send commentary or progress updates while writing or updating the file; the final response is your first user-facing message. Describe only what the visual helps the user see or decide; never announce the skill, widgets, HTML, SVG, scripts, local files, inline data, or implementation details.

## Read on demand

Read only the matching bundled reference:
- [Charts](references/charts.md) — D3 statistical plots, cross-series hover, dense grids, part-to-whole.
- [Maps](references/maps.md) — `d3-geo` / TopoJSON maps.
- [Mockups](references/mockups.md) — UI mockups, Lucide icons, [Tweak](tweak.md) controls/variants.
- [Calendar](widgets/calendar.md) — bundled `<viz-calendar>` and [example](examples/calendar.html).
- [API](references/api.md) — `window.zcode` state, follow-ups, external links, Tweak API.
- [Styles](references/styles.md) — full theme, typography, layout, tabs, controls, tables, text rules.

## HTML fragment contract

### File

- Choose a concise ASCII lowercase-hyphenated title and write `<title>.html` in the session visualization directory supplied by the host; relative filenames are allowed and absolute executor paths inside that directory work too. Do not write inline fragments into the project; with no visualization directory, inline rendering is unavailable.
- Never add `sandbox:` links to inline HTML unless the user requests a download. Do not use system temp as a fallback or assume `~/.zcode` is writable beyond the supplied session directory.
- For a site/app/component or project-file change, use the open project instead.

### Fragment

- Write only an HTML fragment: no `<!doctype>`, `<html>`, `<head>`, or `<body>`; write literal markup, never embedded in an inline Python/JavaScript/shell string.
- Keep the full first draft: no artificial line or size target (hard cap 1 MB). Write a complete interactive view in one pass; aggregate, bin, downsample, or drop unused fields only for large inline datasets.
- Keep CSS/JS in the fragment only when base classes are insufficient. Load static resources only from approved CDNs; never use `fetch`, XHR, WebSocket, or other API calls.
- Give the fragment root a unique ID and select it with `document.getElementById(...)`, never `document.currentScript`.
- Conditional sandbox verification (no fixed pass cap, never via terminal): Write in the session visualization directory runs automatic static checks (fragment contract, inline JS syntax, DOM IDs, CSS variables, CSP); Edit only returns a short confirmation. After writing, call `InspectGenUi` (native) or `zcode_inspect_gen_ui` (Antigravity) to inspect the real Desktop Chromium sandbox render (JS errors, DOM/CSS layout audit, interaction smoke probe, and rendered screenshot) with zero permission prompts. If real defects are found (JS/interaction errors, undefined CSS variables, transparent blocks, 0-size media, overflow/clipping/wrapping, or visible hard defects in the screenshot), keep fixing and re-inspecting as needed, but batch ALL changes into ONE consolidated Edit or ONE full-file Write (never many small serial edits). If all checks are green (zero errors, zero layout issues, interaction probe passed) and the screenshot has no obvious visual hard defect, emit `::visualize` immediately without pixel-polishing loops. On Antigravity re-checks that only confirm JS/text/variable fixes without layout changes, you may pass `include_screenshot: false` to skip an extra image-read round-trip. Never run headless browser/Playwright/screenshot checks or `Bash`/`PowerShell`/`node -e`/`python` verification scripts. Only for a standalone export, use `python3 scripts/render.py <absolute-fragment-path> <destination>.html` (or `--serve` for a sandboxed preview).

### Content and response

- Keep the fragment focused: no explanatory paragraphs, formulas, instructions, or narrative callouts—only necessary labels, legends, values, and accessible text alternatives.
- Put concise explanation in the final response and add the content reference on its own line where the visual should appear: literal ASCII prefix `::visualize` followed by a JSON object; keep both colons, never wrap it in backticks or a code fence:

```text
::visualize{"path":"<title>.html"}
```

- `path` may be a relative lowercase-hyphenated filename in the session visualization directory or an absolute executor path inside it. The JSON object may also include `title`.
- Add `"mode":"wide"` only for a full-screen desktop app mockup (including its app shell) or when several compact chart panels must remain side by side for direct comparison and would be unreadable at normal width. Never widen a dense single plot, map, grid, diagram, or timeline; keep contained mockups, dialogs, and mobile screens at normal width and stack separate views vertically.

```text
::visualize{"path":"<title>.html","mode":"wide"}
```

- Include the content reference only in that same turn's final response, even when updating an existing file or reusing an earlier path. Emit only the reference for the fragment; never announce an artifact/website/output/attachment/link/download or add a Markdown link to it, and do not repeat its data in the response (at most one short conclusion).

### External resources

- Floating UI Core 1.7.3 / DOM 1.7.4, Lucide 1.17.0, and D3 7.9.0 are bundled. Keep their exact script URLs unchanged: the Desktop host resolves them locally and standalone export embeds them. Use a literal `<script src="https://cdn.jsdelivr.net/npm/d3@7.9.0/dist/d3.min.js"></script>` for D3; do not add another copy or fetch fallback. Other versions, query strings, libraries, fonts, and map data are not bundled.
- CSP allows only `cdnjs.cloudflare.com`, `esm.sh`, `cdn.jsdelivr.net`, `unpkg.com`, `fonts.googleapis.com`, `fonts.gstatic.com`, `fonts.bunny.net`, and `zcode.z.ai`; other origins fail silently.

## Exporting an existing visualization

- Keep the fragment as the editable inline source. Only when the user explicitly asks to save/export/publish an already shown visualization, render it with `python3 scripts/render.py <absolute-fragment-path> <destination>.html`. For a general website request, build a responsive site in the output directory or open project instead.
- In standalone export, keep only `window.zcode.widgetState` and `window.zcode.setWidgetState` from `window.zcode.*`; the wrapper supplies fallback storage. Replace other host-only interactions. The inline host has no Sites publishing; export standalone HTML when requested or use a hosting workflow only when asked.

## Quick style rules (cheat sheet — write directly, do not inspect `visualize.css`)

- Do **not** run `find`, `grep`, `ls`, or `Read` on `visualize.css` or the visualization directory before writing; the host already loads `visualize.css` and this cheat sheet covers routine views.
- **Theme tokens** (never hardcode light/dark palettes): `--background`, `--foreground`, `--card`, `--card-border`, `--primary`, `--primary-foreground`, `--muted`, `--muted-foreground`, `--border`, `--viz-series-1`..`6` (series 1 is calibrated blue in both light and dark modes).
- **Layout & controls**: `.card` (only card-like surface — keep charts, maps, diagrams, tables, controls, and outer root unframed), `.viz-controls`, `.viz-grid`, `.viz-row`, `.viz-stat`, `.viz-stat-value`, `.btn`, `.btn-primary`, `.form-label`, `.form-range`, `.form-select`, `.text-small`, `.text-muted`, `.table`, `.nav.nav-pills` (auto-wired tabs), `[data-tooltip]`, `<i data-lucide="name" aria-hidden="true"></i>`.
- **Custom code/pseudocode blocks**: Inside custom multi-line code or pseudocode blocks, use <span> or wrap in <pre> (never bare <code>, because visualize.css styles code:not(pre code) as grey inline pills).
- Full catalog (only when needed for uncommon styles): [Runtime styles](references/styles.md).

## Composition

Choose the smallest composition that fits; prefer interaction detail over permanent panels, toolbars, repeated legends, or long stacks. Add only requested controls, use one mechanism per state, never invent search/filter/reset controls, and keep presentation-only interactions local.

### Remembering inline interaction state

- Read saved state from `window.zcode.widgetState`; listen for `zcode:set_globals` and apply `event.detail.globals.widgetState` when present; use defaults for missing/incompatible values.
- After meaningful interactions call `window.zcode.setWidgetState({ modelContent, privateContent }).catch(() => {})`; both accept JSON or `null` and may be omitted, each call replaces the snapshot, keep under 16 KiB, never save on load or state events.
- Put follow-up choices in `modelContent`, UI restoration details in `privateContent`, transient values in memory. Only `modelContent` may reach the model (best-effort); no secrets or images.
- For drill-down actions call `await window.zcode.sendFollowUpMessage({ prompt, title })`; for external destinations use `<a href="https://example.com/subscribe">` or `window.zcode.openExternal({ href })`; see [API](references/api.md).

### Calendar

Use the bundled compact `<viz-calendar>` for a day schedule; read [Calendar](widgets/calendar.md) and start from [example](examples/calendar.html). Supply verified dates/events; do not stretch it for secondary text or wrap it in another card.

### Interactive explainer or simulation

Use compact controls/status, one compact dominant visual, and at most one single-line selected-state detail. Default to no summary cards (up to three only when changing metrics are central). Crop empty space, fit the available inline width; for step-throughs add only requested step controls and update one current visual.

### Larger compositions

- **Charts:** read [Charts](references/charts.md) for D3, cross-series hover, dense categorical grids, part-to-whole.
- **Maps:** read [Maps](references/maps.md) for `d3-geo` and published GeoJSON/TopoJSON rules.
- **UI mockups/design controls:** read [Mockups](references/mockups.md) and [Tweak](tweak.md); include a few thoughtfully chosen alternatives when exploring a mockup, keep ordinary mockup interactions local.

## Layout and accessibility

- Use semantic HTML, keyboard-accessible controls, concise labels, `aria-live="polite"` for dynamic results/selections, and `role="alert"` for validation errors.
- Keep the top-level surface transparent and unframed, fill available conversation width, and support widths down to 320px; stack side-by-side content when it no longer fits. Use `.table-responsive` only when columns cannot fit.
- At every width, text/controls/cards/toolbars/dynamic content must fit without overlap or clipping. Avoid fixed outer widths, horizontal overflow, internal scrolling, `position: fixed`, and viewport-height layouts.
- Size every SVG from its actual container; at narrow widths reduce ticks/annotations and keep visible text at least 11 screen pixels; never shrink a fixed-width `viewBox`.
- Keep native tab order and focus styles; never add `tabindex`. On coarse pointers use non-overlapping ~44px targets without breaking 320px layouts. Keep essential content and actions available without hover.

## ZCode host compatibility

- Emit inline references only when the Desktop context advertises Gen UI and the environment lists its session output directory; otherwise return an ordinary HTML artifact. A relative lowercase-hyphenated filename like `demo.html` is expanded to that directory; absolute executor paths inside it also work, with no symlinks or parent traversal. The host renders completed assistant messages only.
- The frame starts at 240px, follows content height to 10,000px, and has a 5px host paint gutter; these are implementation limits, not target height or padding reasons.
- `window.zcode` exposes widget state, state saving, follow-ups, and `openExternal({ href })`; see [API](references/api.md) for links, acknowledgement, cancellation, and Tweak bindings. Standalone export supplies state fallback, not Agent access.
- Older Unicode references and `::visualize{path="..."}` remain supported for historical replies; generate the `::visualize` JSON reference for new replies.
