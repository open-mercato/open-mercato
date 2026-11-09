# Dashboard v2: Signal Tiles, Attention Queue, Insight Doors, Brief Mode

## TLDR
**Key Points:**
- Turn the Dashboard v2 home from a passive chart grid into a decision surface, based on the research in `.ai/reports/Nietuzinkowe dashboardy UI UX.md`.
- Four concepts, shipped as four phases on `feat/dashboard-v2-analytics-home`:
  1. **Signal or noise** — KPI tiles classify their own time series with XmR (process behaviour) rules instead of relying on a period-over-period percentage badge.
  2. **Insight as a door** — every AI insight shows the detector that produced it, its metric/filters/range, and three exits: show records, ask in context, pin to home.
  3. **Needs attention** — a queue above the grid with ranked exceptions contributed by modules, each with Review / Confirm / Snooze / Dismiss and a count badge.
  4. **Brief / Grid** — a second home mode that renders a written daily brief generated on a schedule from deterministic detectors (numbers computed, LLM only phrases).

**Scope:** `packages/shared/src/lib/analytics/`, `packages/ui/src/backend/charts/`, `packages/ui/src/backend/dashboard/v2/`, `packages/core/src/modules/dashboards/` (widgets, lib, api, data), i18n (en/pl/es/de/ko) mirrored to the create-app template.

**Out of scope:** autonomous agent actions without confirmation, canvas/metric-tree layouts, audio briefs, cross-tenant benchmarks.

## Overview
Research findings that drive the design (sources in the report):
- Point-to-point deltas on noisy daily numbers produce false alarms; XmR natural process limits separate routine variation from signals (Wheeler, Barr; Stancil "BI's third form").
- Shipped products moved the home towards feeds and doors: Linear Pulse / Priority inbox, Mercury insight → chat, Shopify Insights ranked by significance × impact, Business Central "Needs Attention" with Review → Confirm / Stop.
- Trustworthy AI analytics compute numbers deterministically and let the model only phrase them (Tableau Pulse); answers carry provenance labels (Databricks "Trusted", Mixpanel Verified Mode).

## Problem Statement
The current home answers "what are the numbers" but not "what changed that matters" or "what should I do now". Delta badges flag every wobble as red or green, AI insights are text without provenance or next steps, and nothing on the home is actionable.

## Proposed Solution

### Phase 1 — Signal or noise (XmR KPI tiles)
- Pure helper `analyzeProcessBehavior(values, options)` in `@open-mercato/shared/lib/analytics/processBehavior`:
  - centre line = mean of the baseline points; moving range average `mR̄`; natural process limits `centre ± 2.66 · mR̄` (lower limit clamped at 0 for non-negative metrics).
  - Rules evaluated on the window: (1) a point outside the limits, (2) a run of 8 consecutive points on one side of the centre line, (3) 3 of the 4 latest points closer to a limit than to the centre.
  - Returns `{ status: 'insufficient' | 'routine' | 'signal' | 'shift', direction, centre, upper, lower, points, signalIndexes }`; fewer than 7 complete points → `insufficient`.
- The in-progress bucket (the one containing "today") is excluded from evaluation and drawn as a dotted tail.
- KPI series are zero-filled per bucket before analysis so days without orders count as zeros.
- `KpiCard` gets an optional `signal` prop: renders a status chip (`routine` neutral, `signal`/`shift` info or warning by direction) as the primary badge; the percentage delta moves to the muted comparison line. `Sparkline` gets an optional limits band and centre line.
- Revenue, orders, AOV and new-customers KPI widgets compute the signal from the series they already fetch; a widget setting `signalMode` (`xmr` default, `delta`) lets users keep the old badge.

### Phase 2 — Insight as a door
- AI insights payload gains `detector`, `metric`, `filters`, `range`, `provenance` (`verified` when computed by a deterministic detector over a governed metric, `generated` otherwise).
- Card actions: **Show records** (deep link to the filtered list), **Ask in context** (opens the AI chat with 3–5 page-scoped starter questions built from visible widgets), **Pin to home** (adds a widget to the draft layout). Thumbs up/down are stored per user to rank later insights.

### Phase 3 — Needs attention
- New dashboard section above the grid with items contributed by modules through a registry (`attention.ts` auto-discovered, like `analytics.ts`): each contributor returns ranked items `{ id, severity, impact, title, entity, href, actions }` scoped by tenant/org and ACL features.
- First contributors: sales (orders stuck in a status > N hours, overdue invoices), customers (deals without activity, overdue todos), catalog/WMS (stock below reorder level) — only where the module is enabled.
- Item actions: Review (open record), Snooze (until time or new activity), Dismiss; the dismiss rate is recorded per item type to detect noise. Confirm-style actions go through existing module commands only (undo via command log).
- Topbar badge with the open count.

### Phase 4 — Brief / Grid
- Home mode toggle "Brief / Grid" persisted in layout preferences.
- A scheduled worker builds a daily brief per user/org at a fixed hour from Phase 1 signals, Phase 3 items and detector insights; each section leads with one sentence, followed by the supporting sparkline/number, and states "as of HH:MM".
- Brief archive (previous days) and optional digest delivery through the notifications module.

## Architecture
- Calculations live in pure shared helpers so the UI tiles, the attention contributors and the brief worker reuse them.
- No new cross-module ORM relations; contributors live in the owning module and are discovered by the generator.
- All server reads stay tenant/org scoped and ACL-gated; widget data keeps using `/api/dashboards/widgets/data`.

## Data Models
- Phase 1: none (settings stored in the existing layout item `settings`).
- Phase 2: `dashboard_insight_feedback` (user, insight key, vote) — additive table.
- Phase 3: `dashboard_attention_states` (user, item key, state snoozed/dismissed, until, updated_at) — additive table.
- Phase 4: `dashboard_briefs` (user, org, generated_at, payload json) — additive table.

## API Contracts
- Phase 1: none.
- Phase 2: `POST /api/dashboards/insights/feedback`.
- Phase 3: `GET /api/dashboards/attention`, `POST /api/dashboards/attention/state`.
- Phase 4: `GET /api/dashboards/briefs?date=`, `POST /api/dashboards/briefs/generate` (manual refresh).

## Risks & Impact Review
| Risk | Severity | Mitigation | Residual |
|---|---|---|---|
| XmR misreads seasonal or cumulative series as signals | Medium | Daily/weekly granularity only, in-progress bucket excluded, `delta` mode kept as an opt-out, tooltip explains limits | Weekly seasonality still visible as runs on short windows |
| Too few points on short ranges | Low | `insufficient` state falls back to the delta badge | — |
| Attention queue becomes noise (alert fatigue) | High | Severity × impact ranking, snooze/dismiss, dismiss-rate telemetry per item type, contributors off by default per role | Needs tuning with real tenants |
| AI brief states wrong numbers | High | Numbers come only from detectors; LLM receives computed facts and returns phrasing; provenance label on every section | Phrasing errors remain possible |
| Cross-tenant leakage in attention/brief queries | High | Contributors receive the request scope and must filter by tenant/org; integration tests per contributor | — |

## Integration Coverage
- Phase 1: KPI widgets render signal chips for routine / signal / shift / insufficient series (unit tests on the helper and KpiCard; Playwright check of the home tiles).
- Phase 2: insight card actions (show records link, pin to home adds draft item).
- Phase 3: `GET /api/dashboards/attention` scoping and ACL, snooze/dismiss round trip, UI queue counts.
- Phase 4: brief generation endpoint, archive listing, Brief/Grid toggle persistence.

## Final Compliance Report
To be completed per phase.

## Changelog
- 2026-10-25: Draft created from the dashboard UI/UX research.
- 2026-10-25: Phase 1 implemented. `analyzeProcessBehavior` recomputes limits once without first-pass outliers (a single spike must not inflate the baseline), judges only the tail of the window (outside-limits within the last 3 points, trailing run of 8, 3 of the last 4 near a limit) and skips the near-lower-limit rule when the lower limit is clamped at zero. Older outliers are returned as `outsideIndexes` and drawn as dots. Bucketing lives in `dashboards/lib/kpiSignal.ts`; AOV skips empty buckets instead of zero-filling. Fewer than 7 complete periods fall back to the percentage badge. Also fixed: AI insights strip tiles truncated their values in narrow cards (container query, value wraps above the delta).
- 2026-10-25: Phase 2 implemented. `/api/dashboards/insights` returns a per-metric XmR `signal` and deterministic `findings` (`process_behavior`, `period_change`; ranked, max 5) built without the model; cache key versioned. The AI insights widget renders "What changed" cards with a "Computed from data" provenance tag, detector and range chips, and three exits: Show records (list link), Ask AI (opens the assistant launcher with finding-scoped starter questions and context chips via the additive `AiAssistantLauncherOpenDetail` on `om:open-ai-assistant-launcher`), Pin to dashboard (`om:dashboard:pin-widget`, handled by `DashboardScreenV2`: enters draft mode and appends the KPI widget). The AI digest is tagged "Numbers checked against data". Deferred: thumbs feedback table.
- 2026-10-25: Phase 3 implemented without generator changes: `AnalyticsModuleConfig.attention` (additive) declares count rules evaluated through the widget-data service, so tenant/organization scope and entity features apply as for charts. Rules shipped: `sales.orders.unpaid`, `sales.orders.fulfillmentStalled`, `customers.deals.pastCloseDate`. New table `dashboard_attention_states` (migration `Migration20261025175946_dashboards`), `GET /api/dashboards/attention`, `POST /api/dashboards/attention/state` (snooze N hours, dismiss until the count grows, restore; mutation guard wired). Widget `dashboards.attention` (full width, default enabled). Deferred: topbar count badge, agent-proposed actions with confirm/undo, dismiss-rate telemetry.
- 2026-10-25: Phase 4 implemented as an on-demand brief: widget `dashboards.brief` (lead sentence, waiting for a decision, what changed, the numbers with signals, AI commentary, "as of" time) and a Grid/Brief switch in the dashboard header that appears only when the brief widget is in the catalog; the choice is a per-browser flag. Deferred: scheduled generation, brief archive, digest delivery, audio.
- 2026-10-25: Known platform caveat confirmed again: tenants with explicit `dashboard_role_widgets` lists do not see newly registered widgets (`dashboards.attention`, `dashboards.brief`) until an admin adds them to the role lists.
- 2026-10-25: View sharing routes moved from `loadAcl` + `hasFeature` to `rbacService.userHasAllFeatures` / `getEffectiveFeatures`, matching the upstream feature-policy hardening.
- 2026-11-09: Phase 5 implemented (intent metadata on 22 widgets, `lib/compose.ts` guardrails + heuristic, `POST /api/dashboards/compose`, `ComposeViewDialog`, draft banner with "Save as view"). Verified in the browser with the heuristic path; the model path needs a valid provider key (both local keys were invalid, fallback engaged correctly). Catalog payloads now carry `visualization` so thumbnails render before a widget module loads; the module tag is hidden on `sm` cards and in edit mode so titles stop truncating.
- 2026-11-09: Phase 6 implemented. Ask home mode (`dashboards.ask`, chromeless) with a single input, streaming canvas (`@json-render/core` 0.21.4 compiler, `sanitizeGenerativeSpec` on every patch), turn history (Back / Start over), provenance tag and "Save as view", which dispatches `om:dashboard:save-generated-view`; `DashboardScreenV2` turns it into a preset holding one `dashboards.generated` widget and switches to the grid. `POST /api/dashboards/generate` streams JSONL from the model (first-chunk guard: a stream that errors or ends without text falls back) or returns the deterministic canvas built from the Phase 5 keyword picks. Both widgets are hidden from the Add widget drawer and the composer. Verified end to end in the browser on the fallback path: ask → four KPI tiles with signals → save → preset active in the grid → survives reload. Local role widget lists were extended with the two new ids (DB only). Deferred: Chat SDK card output, per-turn patch editing is model-only (the fallback rebuilds from keywords), Playwright coverage.
- 2026-11-09: Five analytic blocks added to the Ask catalog after the Mobbin review: `Funnel`, `Target`, `Leader`, `Breakdown`, `StatusStrip` (`generated-view/blocks.tsx`, shared `useQueryBlockData`). Validation treats them as grouped (Funnel, Leader, Breakdown, StatusStrip) or scalar (Target, which also requires a positive `target`). Raw snake_case status keys render as words. Verified in the browser with a hand-built spec saved as a view (then removed). The composer prompt gained a block-selection rule.
- 2026-11-09: Ask mode start state redesigned: centered column (max-w-3xl), time-of-day greeting with the first name when known, the question as the only heading (size, not weight), a single field with the submit button and an Enter hint inside, and six starter prompts as two-column cards (icon, short question, full request) instead of chips; the explanatory sentence was dropped. The heuristic view name no longer cuts at a comma, so a starter request keeps its meaning as a section title.
- 2026-11-09: Brief rebuilt as a bento page after visual review: greeting and date, one verdict sentence as the only heading, a row of four soft KPI tiles (icon, value, XmR signal badge, delta, sparkline with the natural-limits band fetched through `buildKpiSeriesRequest` + `resolveKpiSignal`), a 3/5 card "Waiting for a decision" with white rows (severity dot, sentence without the trailing count, the count as a large number, Review), a 2/5 card "What changed" where each finding carries its metric's sparkline as evidence, an optional commentary card with bullets in two columns, and a one-line "as of" footer. Surfaces use `bg-muted/40` without borders; rows are `bg-card` with `shadow-xs`. Copy keys `brief.lead.{both,attentionOnly,changesOnly}` avoid number agreement; `brief.kicker` and the explanatory `asOf` sentence were removed (`asOf` is now the short footer).
- 2026-11-09: Ask merged into the Brief (product decision after review: two tabs for one activity meant constant switching). Home modes are Dashboard and Brief again; `dashboards.ask`, the `ask` home mode and the hand-off events were removed. The generative conversation lives in `brief/AskSession.tsx`: submitting the hero box (or a starter card, shown only while the empty box is focused) replaces the brief body with the streaming canvas, its follow-up input, provenance, Back, Start over (returns to the brief) and Save as view; the hero (mark, greeting, verdict) stays on top. Shared bits moved to `brief/useRotatingPlaceholder.ts` (starter keys and icons). The Phase 6 section text still describes the earlier three-mode layout; this entry supersedes it.
- 2026-11-09: Follow-ups on the hero and chrome: the mark is inlined as `OpenMercatoMark` so only the black glyph turns (3D `mark-turn` keyframes with a pause, `motion-reduce:animate-none`) while the gradient tile stays; the prompt box placeholder rotates through the six starter requests until the user types (`useRotatingPlaceholder`, shared with Ask mode); the numbers sentence, the "The numbers" heading with the range caption, the "as of" footer and the "Try one of these" / "To start with" labels were removed as redundant; range labels use short month names. `FancyButton` gained an `ai` intent (pastel brand gradient pill, dark text) used with a leading Sparkles icon on the compose CTAs; documented in `.ai/ui-components.md`. The sidebar returned to white with a light grey active item (`--sidebar-accent`), the canvas stays grey.
- 2026-11-09: Brief hero rebuilt as a welcome screen: a slowly rotating Open Mercato mark (`animate-spin-slow` token, `motion-reduce:animate-none`), the date, a two-line heading (greeting with first name; verdict sentence with the key word in `text-chart-violet` via an `{accent}` placeholder), the numbers line, and a prompt box that hands the request over to Ask mode (`handOffDashboardAsk` stores it under `om:dashboard:ask:pending`, `requestDashboardHomeMode('ask')` switches the mode through `om:dashboard:set-home-mode`, and the Ask canvas runs the pending request once its catalog is loaded). The `brief.lead.*`/`brief.today` keys were replaced by `brief.hero.*`. The Target block footer shows a pace badge with an icon and the attainment percent as a large number.
- 2026-11-09: Design-system change requested with the dashboard work (light mode only): new `--canvas` token (light grey `oklch(0.967 0.002 247)`, equal to `--background` in dark mode) mapped as `bg-canvas`; the app shell content column, top bar and the sticky dashboard header use it, the sidebar uses `bg-sidebar` with the same grey and a white active item (`--sidebar-accent`). `--background` stays white for surfaces. Brief surfaces became white cards (`bg-card shadow-xs`) with muted rows inside. Both `globals.css` files (app and create-app template) carry the tokens; the rule set is in `.ai/ds-rules.md` ("Canvas vs surfaces"). Sidebar item states moved from `bg-muted` to `bg-sidebar-accent` (white on the grey rail). Also from this round: the Add widget drawer uses one three-column tile grid for every group, and the Ask submit arrow is violet (soft tint while idle, full brand violet once the request is long enough).
- 2026-11-09: Second polish round: `StatusStrip` renders status tiles (toned icon badge, label, count, share; title screen-reader only) instead of a proportion bar; severity badges in the attention widget and the brief use icons (triangle, circle alert, info) instead of dots; the dashboard header is sticky with a translucent backdrop, docked under the app top bar via the shell's `--topbar-height` variable; the compose CTAs (header, empty state) use the DS `FancyButton` brand gradient without an icon; `ComposeViewDialog` was rebuilt as a prompt box with the compose button and Enter hint inside, three example rows with icons, a skeleton while composing and a footer only once a proposal exists; the Ask result toolbar (provenance, Back, Start over, Save as view as primary) moved above the canvas; the brief shows the period once above the KPI row and only short end dates under each sparkline.
- 2026-11-09: Canvas and widget polish from review: `GenerativeCanvas` takes `hideRootHeading` (hosts that already show the view name render the root Section's children directly); chart and table blocks are no longer wrapped in a second frame; the Leader block drops unknown groups and adds a stacked share bar with the top three; block labels and captions moved from xs/sm to sm/base, `KpiCard` minimal gained a base-size title and sm-size delta; the attention widget's snooze and hide actions became outline icon buttons with tooltips; brief KPI tiles show the signal badge only for shifts and spikes and otherwise an arrow, the delta and "vs previous period".
- 2026-11-09: Brief follow-ups from review: headline copy reduced to two plain factual sentences per state (decisions waiting or not; numbers changed or within range), no counts, no interpretation; greeting and date merged into one sentence (`brief.today`), a period caption under every sparkline ("{range}, {granularity}" via `describeSeriesPeriod`), KPI tiles and findings are buttons that open `MetricDetailDialog` (value, signal badge, the XmR explanation, a full-width series with the natural-limits band, a dated axis built from `startOfBucket`/`nextBucket`, a legend, Close and "Open report"; Escape closes, Cmd/Ctrl+Enter opens the report). Sparklines inside buttons are wrapped so the Button svg sizing rule does not shrink them. The page-mode title in the header is screen-reader only again.
- 2026-11-09: Data-loss guard: `queueLayoutSave` now refuses to run before the first layout load succeeded (`loadedRef`). Any save issued earlier (a home-mode change, a generated-view save event, a date-range change during a slow load) serialized the empty initial `presets` and wiped the user's saved views; reproduced locally while verifying Ask mode.
- 2026-11-09: Mode switch replaced: the segmented control next to the title gave way to `ModeTabs` in the header's right group (labelled pills with icons: Dashboard / Brief / Ask, the active one filled), the "Grid" label became "Dashboard" in all locales, and page modes show their name as the left title again. Colour balance per DS brand rules: `brand-violet` only on AI touchpoints (Ask starter icons, the AI commentary surface in the brief); KPI tiles, counters and the findings card stay on semantic tokens and sparklines use `chart-1` like every other chart.
- 2026-11-09: Header in page modes (Brief, Ask) reduced to the mode switch on the left and the date range plus refresh on the right: the visible mode title (which duplicated the selected segment) became screen-reader only, the overflow menu and the bottom border are hidden there. The keyword fallback now also indexes the localized widget titles and descriptions (`resolveLocalizedWidgetText`, same key scheme as the client), normalizes "ł", and keeps only matches scoring at least half of the best one.
- 2026-11-09: Home restructured around saved views (product decision: the brief is the default screen and there is no standalone "Dashboard"). The header's left side is a DS `SegmentedControl` listing the brief, every saved view and every shared view (lock icon); a `+` button creates an empty named view and opens the widget drawer for it. The overflow menu gained "Open by default" (stores `homeDefault` = `brief` or a view id in the layout envelope, validated server-side by `resolveHomeDefault`, shown as a star on the tab) and "Delete view" (confirm dialog). On load the default view opens; a shared default view is applied only for users without an explicit default; a legacy layout saved outside any view becomes the view "My dashboard" in memory and is persisted by the next regular save. The per-browser home-mode flag, `PresetSwitcher` and the `mode.grid` / `mode.label` / `presets.{defaultView,empty,saveCurrent,label}` keys were removed; "Save as view" from a composed draft no longer overwrites the open view (it keeps the pre-draft tiles). The brief widget is hidden from the Add widget drawer.
- 2026-11-09: Grid cards restyled to the brief look (reference screenshot from review): `WidgetCardV2` and generated-view blocks are `rounded-2xl bg-card shadow-xs` without a border (a border only with an accent), titles are base size regular weight, the module tag shows only in edit mode. `KpiCard` minimal renders an icon chip (`size-8 rounded-lg bg-muted`), a tabular value without bold, the delta as a coloured arrow and percent followed by "vs previous period", the sparkline in `chart-1` with an optional dated axis (`axisLabels`, passed by the four analytics KPI widgets from the dashboard range via `formatShortDate`, now exported from `lib/formatters.ts`), and the routine signal badge is hidden. The Leader block no longer stretches to the card height (its rows were clipped). Brief starters are chips (icon + question) under the prompt box, always visible. The sticky header now covers the main padding so nothing shows between the top bar and the tabs. Widget thumbnails vary per widget: `VisualizationIllustration` takes `seed` (the widget id drives the sparkline shape, bar heights, donut share, list tone and sample numbers) and `icon` (a chip with the widget's icon).
- 2026-11-09: Translation cleanup. Korean had 251 dashboard strings still in English (app, template, dashboards and customers modules); all translated. Grouped status slugs from dictionaries (`in_fulfillment`, `partial`, `won`) were shown raw in blocks and charts; a shared `lib/groupValueLabel.ts` resolves them through the new `dashboards.analytics.values.*` vocabulary (5 locales) in blocks, the custom metric, orders by status and the pipeline summary. Number and date formatting in the AI insights, brief, findings, custom metric and KPI count formatters now uses the app locale instead of the browser locale (an English UI showed `824,1 tys.`). Local demo data: the test view was removed and the block showcase view retitled in English.
- 2026-11-09: Chrome and tools. The top bar is white; pages can portal a toolbar into a new full-width app shell slot under it (`APP_SHELL_SUBHEADER_SLOT_ID`, `useAppShellSubheaderSlot` in `packages/ui/src/backend/appShellSlots.ts`), and the dashboard view bar (tabs, range, refresh) renders there: white, 56px, border edge to edge. View actions moved to `DashboardToolbar`, a floating dock: add widget, describe a view, edit, then default star, share, reset and delete as icons with tooltips; while editing it holds undo, redo, add, describe, reset, cancel and save. Reset and delete always confirm. Field primitives no longer turn grey on hover (`hover:bg-muted/40` replaced by a border hover in input, textarea, select, color, counter, date, date range, digit and time pickers). `TileHeader` (charts) gives every card, block and KPI tile the same icon chip and muted title; `LineChart` and `TopNTable` gained `bare` to drop their inner frame; the custom metric renders its own header; AI insights got its card back. A new empty view opens `EmptyViewCreator` (prompt with rotating suggestions accepted by Tab, three example chips, a quiet manual option) that starts the contextual composer with the goal; the dock hides add and describe while the view is empty. AI prompt boxes take a violet focus ring. The brief hero mark became a glassy orb in the brand gradient (`BriefOrb`, orb keyframe tokens in both `globals.css`), with a one-line greeting and shorter verdict copy.
- 2026-11-09: The view bar has a "Tools" switch (DS `Switch`, left of the date range) that shows or hides the floating dock; the choice is a per-viewer browser setting (`om:dashboard:tools-visible`) and editing always shows the dock. The tile settings panel became a compact properties panel (label and control rows, round colour swatches). The brief tab lost its icon; the hero shows the date and the greeting on one line.
- 2026-11-09: Custom metric "Describe with AI" no longer dead-ends when the provider fails or is missing: `POST /api/dashboards/analytics/custom-metric/ai` falls back to `buildHeuristicConfig` (keyword matching over the caller's analytics catalog for records, measure, grouping, then the existing prompt hints for granularity, presets and chart type), and the wizard uses any returned config before showing the unavailable note. Verified: "orders per day" yields a daily bar of order counts with the local invalid provider key.
- 2026-11-09: Money values now carry their currency everywhere on the dashboard. `InsightMetric.currency` (additive, from the widget data response; insights cache version bumped to 3) feeds the brief tiles, the metric detail dialog, sparkline signal labels and the AI insights tiles. Generated blocks and the custom metric format sum, avg, min and max with the response currency (`metadata.currency`, which the data service sets only when every row shares the scope currency); counts stay plain numbers.

## Phase 5 — Contextual home (added 2026-11-09)

Direction change requested on 2026-11-09: the home follows the "contextual interface" model from aidesign.guide — a view is assembled at runtime from a stated goal, out of the real widgets, under machine-readable rules, and reviewed by the user before it persists. Static grids stay as they are; only the goal-driven path composes at runtime.

- **Intent layer (the missing rung).** `DashboardWidgetMetadata.intent` (additive, `packages/shared/src/modules/dashboard/widgets.ts`): `answers[]`, `whenToUse`, `whenNotToUse`, `alternativeTo[]`, `pairsWith[]`, `maxPerView`, `placement` (`top | middle | bottom`). Written for 22 widgets across dashboards, customers, sales and staff. The text is agent-facing and lives next to the component, so the purpose knowledge is in files rather than in a reviewer's head.
- **Composer with guardrails.** `dashboards/lib/compose.ts`: `toComposerWidget` (what the model may see), `buildComposerSystemPrompt`, `composeHeuristically` (deterministic keyword fallback), `validateComposition` (drops unknown and disallowed widgets, enforces `maxPerView` and `alternativeTo`, caps KPI tiles at 4 and items at 12, sanitizes settings per widget, orders by placement band with section headers inheriting the band of their group, removes headers that introduce fewer than two widgets). Every repair is returned as a typed note so nothing changes silently.
- **API.** `POST /api/dashboards/compose` (`dashboards.configure`): resolves the caller's allowlist, builds the composer catalog and the analytics catalog, asks the model (`generateObject`, 20 s timeout) or falls back to the heuristic composer, validates, and returns `{ view, repairs, source: model | heuristic, aiAvailable }`. Nothing is persisted.
- **UI.** `ComposeViewDialog` (header "Describe a view", empty-state primary CTA, example goals, preview with thumbnails and per-widget rationale, repair notes, provenance tag). Applying opens the result as a draft in the existing edit session (undo keeps the previous layout); each card shows its rationale under the title; a banner offers "Save as view {name}", which stores the composition as a named preset. Cancel discards it.
- **Trust.** The provenance tag states whether a model or keyword matching composed the view; the banner asks for review before saving; the user's allowlist and the analytics catalog bound what the composer can place, so the composer grants nothing the user could not add manually.
- **Tests.** `lib/__tests__/compose.test.ts` covers the guardrail pass and the heuristic composer.
- **Deferred.** Trust levels per generated surface (Part 4 of the series), a pattern registry beyond per-widget intent (Part 3), and MCP exposure of the intent catalog (Part 5).

## Phase 6 — Ask mode: generative canvas (added 2026-11-09)

Requested on 2026-11-09 after the Vercel json-render / Chat SDK announcement: keep the build path (Phase 5 composes from whole widgets) and add a second mode in which the page assembles itself from design-system building blocks while the user watches, is edited in place by further sentences, and is saved as an ordinary view. Two modes, one saved artifact.

### Experience

- The header switch becomes Grid / Brief / Ask (`DashboardHomeMode` gains `'ask'`; per-browser flag as before).
- Ask mode shows one line at the top ("What do you want to know today?") and nothing else until the user types. The answer streams into the canvas: tiles land first, charts draw, tables fill (json-render JSONL patches rendered progressively).
- Every further sentence ("weekly instead", "add margin per channel", "hide cancelled") is sent with the current spec and returns a revised spec; each turn is a history step with undo back to any earlier turn.
- "Save as view" turns the canvas into a named preset holding one `dashboards.generated` widget (full width) whose settings carry the spec and the goal, so the result lives in the grid like any other widget and can be mixed with hand-placed ones.
- Provenance stays visible: a quiet tag says whether a model or the deterministic fallback produced the canvas, and a one-line "Adjusted by rules" note lists anything validation dropped.

### Building blocks (the catalog)

`packages/core/src/modules/dashboards/lib/generative/catalog.ts` — one `defineCatalog` shared by the server prompt and the client registry, props as zod schemas:

| Type | Props | Renders with |
|---|---|---|
| `Section` | `title`, `description?` | heading row + children |
| `Grid` | `columns` (2–4) | CSS grid wrapper + children |
| `Metric` | `title`, `query` | `CustomMetricWidgetClient` with `visualization: 'kpi'` |
| `Chart` | `title`, `kind` (`line`/`bar`/`donut`), `query` | `CustomMetricWidgetClient` |
| `Table` | `title`, `query` | `CustomMetricWidgetClient` with `visualization: 'table'` |
| `Funnel` | `title`, `query` (grouped) | stages sorted by value, conversion between neighbours, end-to-end rate (`blocks.tsx`) |
| `Target` | `title`, `query` (scalar), `target` | value vs target, progress bar, pace badge: ahead / on track / behind, reached / missed once the range ends |
| `Leader` | `title`, `query` (grouped) | top group, share of total, runner-up |
| `Breakdown` | `title`, `query` (grouped) | rows with horizontal bar, value and share |
| `StatusStrip` | `title`, `query` (grouped) | compact row of label + count cells |
| `Text` | `body` | paragraph(s) |
| `Widget` | `widgetId` | the existing dashboard widget module in view mode (attention queue, pipeline, lists) |

The five analytic blocks were added on 2026-11-09 after the Mobbin pattern review (`.ai/reports/2026-11-09-dashboard-widget-patterns-mobbin.md`); they share one data hook (`useQueryBlockData`) that reuses the custom metric request builder, so the data path is unchanged.

`query` is the custom-metric settings subset (`entityType`, `metricField?`, `aggregate`, `groupByField?`, `granularity?`, `limit?`, `dateRangePreset?`), so the data path, tenant scoping and feature checks are exactly those of the custom metric widget. No new data endpoints.

### Guardrails

Props validate against the catalog schemas while streaming (invalid elements are skipped, not rendered). A semantic pass runs on the finished spec and again on save: `entityType`/fields must exist in the caller's analytics catalog (`sanitizeAiConfig`), `Widget.widgetId` must be in the caller's allowlist, caps of 24 elements and 6 `Metric`s, `Grid` columns clamped. Every drop is a typed note shown under the canvas. The model never receives more than the user could place by hand.

### API

`POST /api/dashboards/generate` (`dashboards.configure`): `{ goal, spec?: current spec, instructions?: previous turns }`. With a configured provider it streams the model's JSONL patches (`streamText`, system prompt = `catalog.prompt()` + analytics catalog + allowed widget ids + locale), header `x-om-generate-source: model`. Without one it returns a complete spec built deterministically (Phase 5 heuristic picks mapped to `Widget` elements under a `Section`), header `x-om-generate-source: heuristic`. Nothing is persisted. The client reads the stream with `apiFetch` (the pattern `useAiChat` already uses).

### Where the code lives

- Catalog, validation, heuristic spec, prompt: `packages/core/src/modules/dashboards/lib/generative/*` (+ unit tests).
- Ask canvas: widget-style module `dashboards.ask` (chromeless, like `dashboards.brief`) rendered by `DashboardScreenV2` in ask mode, so `@json-render/react` stays a `@open-mercato/core` dependency and `packages/ui` is untouched beyond the mode switch and one DOM event.
- Saving: the canvas dispatches `om:dashboard:save-generated-view` (`{ name, goal, spec }`, same family as `om:dashboard:pin-widget`); `DashboardScreenV2` creates the preset with a `dashboards.generated` item and switches to it.
- Generated widget: `widgets/dashboard/generated-view/` (`dashboards.generated`, full width, multiple instances, not default-enabled) renders the spec through the shared registry in the same folder (`registry.tsx`, `GenerativeCanvas`). The folder is not named `generated/` because that path is ignored by ESLint and treated as build output.
- Dependencies (approved 2026-11-09): `@json-render/core` and `@json-render/react` pinned to `0.21.4` (the repo's 5-day release-age gate in `.yarnrc.yml` quarantines 0.22.0 until it ages; the API used here is identical); zod 4 and React 19.2 peers already match. Both widgets are hidden from the Add widget drawer and from the Phase 5 composer (`HOST_ONLY_WIDGETS`).
- Catalog context: `DashboardCatalogProvider` / `useDashboardCatalog` (`packages/ui/src/backend/dashboard/catalogContext.tsx`) exposes the viewer's resolved catalog (ids, loader keys, titles, allowlist) to widgets rendered inside the dashboard, so the canvas can embed widgets and re-check the allowlist without another request. The layout and catalog APIs now also return each widget's `visualization`.

### Risks

- Library churn: pinned version, thin adapter around the parser/renderer so a swap stays local.
- Model drift: streaming output that violates the catalog is skipped element by element; the semantic pass is deterministic and tested.
- Frozen role widget lists hide `dashboards.ask` and `dashboards.generated` until an admin adds them (same caveat as Phase 3/4).
- Chat SDK (Slack/Teams cards) is explicitly out of this phase; the catalog is designed so `@json-render/chat` can consume the same spec later.

### Tests

Unit: catalog validation and semantic pass, heuristic spec builder, patch application order. Playwright (to add with the PR): ask → canvas renders → save as view → view appears in grid; fallback path without provider.
