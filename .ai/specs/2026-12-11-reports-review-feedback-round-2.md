# Reports: Review Feedback Round 2 (builder, charts, dashboards, embeds)

> **Status:** Draft, ready for implementation, 2026-12-11.
> **Source:** reviewer feedback document "Reports module feedback" (16 points with screenshots, 2026-12-11), recorded against `feat/reports-analytics-functional-reqs`.
> **Applies to:** `packages/core/src/modules/reports/` (paths below are relative to it unless prefixed). The reports module is not on `main` yet, so its own definition schema, embed placement values and widgets can change without a deprecation bridge. Shared contracts that are on `main` are not changed (see D-12).
> **Related specs:** `2026-05-15-reports-and-analytics-module.md` (parent), `2026-12-02-reports-authoring-parity.md` (computed fields, buckets), `2026-12-02-reports-dashboards-v2.md` (dashboard grid, tiles, home widget), `2026-12-02-reports-record-page-embeds.md` (record-page embeds; superseded on placements by this spec), `2026-12-02-reports-exports-and-pdf.md` (export writers).

## TLDR

A hands-on review of the reports builder, dashboards and embeds produced 16 points. This spec answers all of them in four phases, shipped as six PRs (see D-1):

1. **Builder polish (P1):** the measure picker leads with numeric and money fields, computed fields are edited where they are used and live in the field palette, formula money values show a currency, enum group keys sort in their defined order, reports and dashboards can be duplicated, weekly buckets read `W49 (30.11–06.12)`.
2. **Report model (P2a, P2b):** a funnel chart, a "Stack by" field for bar / line / area charts, and grouped reports with a Details zone that expands inline under one "Show details" toggle and exports with details.
3. **Dashboards, embeds, home screen (P3):** dashboard settings move into a Settings dialog, the "N tiles" line goes, tile resizing stops flickering and content fits the tile, record-page embeds move to the existing bottom-of-page spots, and the home-screen widgets get a cleaner header plus a separate "Report dashboard" widget.
4. **Onboarding (P4a, P4b):** a report-builder AI agent with report and dashboard mutation tools, and starter reports plus a "Company Dashboard" seeded on `mercato init` with example data.

## Overview

The reviewer built real reports against the demo data: a sales pipeline by stage, weekly orders, a stacked chart by order status, a company dashboard, a record-page embed and a home-screen widget. The issues are mostly authoring friction and presentation. Two point at model gaps: there is no way to break a chart down by a second dimension, and no way to list records under groups. Every item below was checked against the code on 2026-12-11.

## Decisions

| ID | Question | Decision |
|----|----------|----------|
| D-1 | Scope | One spec, four phases shipped as six PRs: P1, P2a, P2b, P3, P4a, P4b. P1, P2a, P2b and P3 each work alone. P4a (AI) works alone; its prompt documents only the definition features that have landed. P4b (seed) requires P1 and P2a, because the seed uses defined order, the funnel and stack by. |
| D-2 | #1 measure picker | Numeric / money fields first (all aggregations). Date / datetime fields next (count, count distinct, min, max). Other fields in a collapsed "Count only" section offering `count` / `count_distinct`. |
| D-3 | #2 computed fields | Remove the "Computed fields" tab. Computed fields live in a "Computed" section at the top of the field palette: create, edit, delete there, then drag into any zone. Chips of computed fields get an edit (pencil) action next to remove. |
| D-4 | #4 enum order | Without an explicit sort, enum group keys sort in their defined order. The sort editor gets a "Defined order" direction. |
| D-5 | #5 clone | "Save as…" on the report page, "Duplicate" row action in the reports list, and the same on dashboards. Schedules, snapshots, embeds, materialization and shares are not copied. |
| D-6 | #6 funnel | New reusable `FunnelChart` in `packages/ui/src/backend/charts/` (a new file, as `AreaChart` / `ComboChart` / `ScatterChart` were added on this branch). Each step shows its value, % of the first step and % of the previous step. |
| D-7 | #8 grouped details | Grouped reports get a Details zone (the existing `fields` list). The result opens aggregated; one "Show details" toggle expands every group inline. The per-row "Show records" button is removed. |
| D-8 | #13 record embeds | Embeds render in the bottom-of-page spots that already exist on `main`. The after-header spots this branch added to core pages are removed, as are the tab and sidebar placements. "Customise analytics" lives in the bottom section, for `reports.embed.manage` only. |
| D-9 | #14 home widget | No change to `DashboardScreen` or `DashboardWidgetMetadata`. Within the reports module: drop the widget description (compact header), keep the artifact name as the body heading, add a second widget "Report dashboard" (default size `lg`) that renders the dashboard with its own responsive grid. |
| D-10 | #15 AI | Mutation tools for reports and dashboards (approval via the pending-action card), read tools the agent needs, and a dedicated `reports.report_builder` agent. |
| D-11 | #16 seed | `seedExamples`, which `mercato init` runs by default (skipped with `--no-examples`), like other modules' demo content. |
| D-12 | Core boundary | No changes to pre-existing core module pages, `DashboardScreen`, `DashboardWidgetMetadata` or the injection-widget contract. Host modules change only declarative files this branch added (`reports.ts`, `reportEmbedHosts` in `extension-points.ts`). Branch-added lines in core pages are reverted. |

## Problem Statement

| # | Feedback | Today (verified 2026-12-11) |
|---|----------|------------------------------|
| 1 | Measure picker lists every field | "Add measure" (`backend/reports/[id]/page.tsx:2951`) lists all dataset fields: id, text, enum, fk |
| 2 | Computed field cannot be edited from the zone; separate tab | Edit only in the "Computed fields" tab (`backend/reports/[id]/components/ComputedFieldsPanel.tsx`). A computed field removed from a zone cannot be added back from the tab |
| 3 | Formula money values lack currency | `formula.kind = 'money'` gets no `currency` / `currencyField` (`lib/columns.ts`), so `formatMoney` (`lib/format.ts:173`) prints a plain number |
| 4 | Enum group keys sort alphabetically | SQL sorts on the raw value. `labelSource` carries no order. Deal stages have an order in `CustomerPipelineStage.position` |
| 5 | No Save as / Clone | No duplicate command or route |
| 6 | No funnel chart | `chartTypeSchema`: bar, line, pie, donut, area, scatter, combo |
| 7 | Week bucket label "Week of Nov 30, 2026" | `formatDateBucket` (`lib/format.ts:127`) |
| 8 | Grouped report needs Groups / Details / Measures, global expand, export with details | `grouped.fields` exists and feeds the per-group "Show records" drill (`lib/authoring.ts:275`, `ResultView.tsx:333`). The builder has no Details zone, there is no inline expand, and export is aggregate only. `hideDetails` means something else: it hides leaf group rows when subtotals are on |
| 9 | Stacked bar by a second dimension is impossible | `stacked` stacks measures only (`lib/chart-spec.ts:188`). A second group key duplicates X categories |
| 10 | Dashboard metadata in the sidebar | `DashboardSettingsPanel.tsx` puts name, description, parameters, filters, auto-refresh and run-as in the edit sidebar above the report picker |
| 11 | Tile resize flickers; content cropped with scrollbars | `DashboardGrid.tsx` measures width with `ResizeObserver` (`:70-111`) and re-lays out on every change. Tile bodies overflow with scrollbars |
| 12 | "N tiles" under the dashboard title | Header subtitle in `dashboards/[id]/page.tsx` |
| 13 | Record-page embed looks odd; "Customise analytics" injected into core pages | This branch added `detail:*:after-header` `InjectionSpot`s to 5 customers pages and the sales document page. The host renders the button above every record for embed managers. Embeds are half-width |
| 14 | Home widget: generic header, one instance, poor dashboard layout | The header shows `metadata.title` + `description` ("Report / Show a saved report…"). `DashboardScreen` hides widgets already in the layout. A dashboard renders as stacked tables |
| 15 | Report-builder AI agent | `ai-tools.ts` has run / export / describe / embed / alert tools, but no tool to create or update a report or dashboard. No `ai-agents.ts` |
| 16 | Starter reports and Company Dashboard | `setup.ts` seeds only the public root folder and scheduler jobs |

## Proposed Solution

### P1 Builder polish

**#1 Measure picker (D-2).** `MeasurePicker` groups the dataset fields by the aggregations they allow. The groups mirror `allowedAggregations` in `lib/authoring.ts`, which stays the single rule:
- **Numbers:** numeric and money fields, numeric row formulas and range buckets. All aggregations; picking one adds `sum`, the current default.
- **Dates:** date / datetime fields (the `ORDERED_KINDS`). `count`, `count_distinct`, `min`, `max`; picking one adds `max`, e.g. "latest order date".
- **Count only:** everything else, in a collapsed section. Picking one adds `count_distinct` (`count` for `id`).

The aggregation select on each measure offers only the aggregations its field allows. The server already rejects `sum` / `avg` on non-numeric fields (`lib/authoring.ts:436`); this step adds a test, with no server change. Search applies across all groups.

**#2 Computed fields (D-3).**
- Delete the "Computed fields" tab (`backend/reports/[id]/components/ComputedFieldsPanel.tsx`) and its tab entry.
- Add a "Computed" section at the top of the field palette with "+ Bucket" and "+ Formula". Each entry has edit and delete icon buttons with `aria-label`, and is draggable like a dataset field.
- A computed-field chip in any zone (Group by, Measures, Columns; Details once P2b lands) gets an edit icon button next to remove, which opens `BucketEditorDialog` / `FormulaEditorDialog`.
- "+ Add computed field" in a zone creates the field and places it in that zone, as today.
- Deleting a computed field that a zone, sort, filter or conditional format still uses asks for confirmation (`useConfirmDialog`) and removes those references.

**#3 Currency for formula money (column metadata).** In `lib/columns.ts`, a `money` formula inherits the currency of the money fields its expression references (`lib/formula.ts` parses the field refs):
- All referenced money fields share one `currency` or `currencyField`: copy it onto the formula column.
- Mixed or none: no currency, so it formats as a plain number (today's behaviour), and the formula dialog shows the hint "Mixed currencies: shown without a symbol".

Measures over a formula already copy the source's money metadata (`lib/columns.ts:85`). Summary formulas get the same rule over their measure aliases (unit-tested in P1.3). The formula preview in the dialog uses the same column metadata.

**#4 Defined enum order (D-4).**
- DSL (`packages/shared/src/modules/reports/dsl.ts`, added on this branch) gains an optional `orderSource` on enum fields, in one of two forms:
  - `{ kind: 'value', entityType, valueField, orderField, where? }`: an order column on the entity whose `valueField` equals the enum value. This mirrors `labelSource`.
  - `{ kind: 'foreignKey', field, entityType, orderField }`: the row has a sibling FK (`field`) to an entity with an order column. Use this when the enum value itself has no order.
- Precedence: `orderSource` if declared, then the static `options` order, then none.
- **Customers.** Deals store `pipeline_stage` as a dictionary value (`negotiations`; see the seed in `customers/cli.ts:293`), while stage names are labels ("Negotiations"). Matching on value would therefore fail. Customers declares the FK form on `deal.pipeline_stage`: `{ kind: 'foreignKey', field: 'pipeline_stage_id', entityType: 'customers:customer_pipeline_stage', orderField: 'order' }`.
- **Audit.** Phase step P1.4 audits the other enum fields in `customers/reports.ts`, `sales/reports.ts` and `catalog/reports.ts`, and declares `orderSource` where the host has an order column.
- **Resolution per run.** The executor loads the ordered list through the query engine, scoped to the run's tenant and organization. With several organizations in scope, it uses the run's selected organization; if there is none, it orders by the lowest position and, on ties, by the organization id, so the result is deterministic.
  - `value` form: an ordered value list; SQL sorts with `array_position($1::text[], key::text) NULLS LAST, key`.
  - `foreignKey` form: stage ids ordered by `orderField`; SQL sorts groups by `MIN(array_position($1::uuid[], <fk column>)) NULLS LAST, key`.
  - Values not in the list sort last, alphabetically.
- **Cache.** The list is cached with the dataset's result-cache tags plus a tag for the `orderSource` entity type. The data-change subscriber invalidates it when stages are reordered.
- **When to apply it:**
  - With no explicit sort, enum group keys (and a chart's X when it is an enum) use defined order.
  - With an explicit sort, the sort wins.
  - The sort schema's `dir` gains `'defined'`, offered in `SortEditor` only for enum fields with a resolvable order.
- The order applies to group rows, chart categories and pivot axes. P2a reuses it for funnel steps and series.

**#5 Duplicate (D-5).**
- Commands: `reports.report.duplicate` and `reports.dashboard.duplicate`. Each copies name (input), description, dataset, definition, parameters and `columnFormats` into a target folder the caller can edit. Dashboards copy layout, tiles, dashboard parameters, filters and auto-refresh. The caller becomes the owner.
- Run-as is not copied: the copy runs as viewer and needs `reports.dashboard.run_as` to change it.
- Undo deletes the copy.
- Routes: `POST /api/reports/reports/{id}/duplicate` and `POST /api/reports/dashboards/{id}/duplicate`, with body `{ name, folderId }`. The report route also accepts optional `definition` and `parameters`, validated exactly like create; "Save as…" sends the unsaved draft there. The caller must be able to view the source and edit the target folder. `reports.author` is required.
- UI:
  - The report page header gets a "Save as…" button next to Save. With unsaved changes it duplicates the current draft definition, not the saved one.
  - The reports list and dashboards list get a "Duplicate" row action (`RowActions` id `duplicate`).
  - The dashboard header gets "Duplicate".
  - All use one `DuplicateDialog` (name + folder; `Cmd/Ctrl+Enter`, `Escape`) and navigate to the copy.

**#7 Week label.** `formatDateBucket` `week` renders the ISO week number and the Monday–Sunday range:
- Current week-year: `W49 (30.11–06.12)`.
- Other week-years: `W49 2025 (01.12–07.12)`.
- Day/month order follows the locale (`Intl.DateTimeFormat` with `day: '2-digit', month: '2-digit'`), so en-US reads `W49 (11/30–12/06)`.
- The template is translatable: `reports.format.week` = `W{week} ({from}–{to})`, `reports.format.weekWithYear`.
- Postgres `date_trunc('week')` already starts weeks on Monday (ISO), so bucket values do not change. Exports keep the raw bucket date.

The reviewer's example `W48 (31.11-06.12)` describes the week starting Monday 30 Nov 2026, which is ISO week 49.

### P2 Report model

P2a = funnel and stack by. P2b = grouped details.

**#6 Funnel chart (D-6, P2a).**
- `chartTypeSchema` gains `funnel`. It needs exactly one `yField`, and `xField` is a group key.
- Steps follow the result row order (report sort; enum defined order by default per #4). With `showLegend` off, labels sit on the steps.
- `buildChartRenderPlan` returns `{ kind: 'funnel', data: Array<{ name, value, pctOfFirst, pctOfPrevious }> }`. Percentages are computed in `lib/chart-spec.ts` so the PDF and the UI agree.
- Empty or zero first step: `pctOfFirst` is null (shown as "—").
- `packages/ui/src/backend/charts/FunnelChart.tsx` is a new file on Recharts `Funnel`. Colors come from DS chart tokens via `resolveChartColor`, with the existing tooltip and legend primitives. It is exported from `charts/index.ts`.
- `ReportChart.tsx`, `CompactReportChart.tsx` and `lib/pdf/chart-svg.ts` render it: the PDF draws centered horizontal bars of decreasing width with the same labels.
- The chart type list in the builder adds "Funnel".

**#9 Stack by (series breakdown, P2a).**
- `chartSpecSchema` gains `seriesField?: string`. It must be a group key other than `xField`. It is allowed for `bar`, `line` and `area`, and needs exactly one `yField`.
- `buildChartRenderPlan` turns long rows into wide ones: one category per distinct `seriesField` value. Series order: defined order (#4), else the series total descending.
- Series are capped at `CHART_SERIES_MAX = 12`. The rest are summed into a localized "Other" series.
- Labels use `formatReportValue`, so enum labels and FK labels resolve.
- `stacked` then stacks the series; without it, bars are clustered.
- Builder: a "Stack by" select under X lists the other group keys plus "None". Picking a field that is not grouped adds it to `groupBy`.
- With two or more group keys and no "Stack by", the chart section shows the hint "Pick a 'Stack by' field to break bars down by {field}".
- Combo, pie, donut, scatter and funnel ignore `seriesField`; the validator rejects it there.
- The PDF chart SVG and dashboard / embed / home renderings share the plan, so they need no separate change.

**#8 Grouped details (D-7, P2b).**
- **Builder.** Grouped reports show three zones: Group by, Details (`definition.fields`, already in the schema) and Measures. Details accepts dataset fields, join fields and row formulas.
- **Rename.** The existing `hideDetails` (hides leaf group rows when subtotals show) is renamed `subtotalsOnly` to avoid the clash. `lib/definition-migrate.ts` maps the old key on read, and the UI label becomes "Subtotals only".
- **Result.**
  - The result opens aggregated.
  - When Details is non-empty, the result toolbar shows one "Show details" toggle (state kept in the `?details=1` URL param, not saved).
  - When on, each group row is followed by its detail rows. Detail cells sit under the Details columns, and group key cells on detail rows are empty.
  - Detail rows are visually indented and carry record links (`lib/record-links.ts`).
  - The per-row "Show records" column (`ResultView.tsx:333-476`) and its drill wiring in `page.tsx` are removed. Chart point drill and metric drill stay.
- **Execution.** `POST /api/reports/reports/{id}/run` and `POST /api/reports/preview` accept `details: boolean`. With `details`, the executor runs a second, bounded detail query (one statement, `limit cap + 1`):
  - Same `FROM` / joins / filters / cross filters / parameters as the aggregate.
  - `SELECT` the bucketed group-key expressions (same granularity SQL) plus the Details fields.
  - Restricted to the group-key tuples the aggregate returned: an inner join against `unnest($k0::<type>[], …) WITH ORDINALITY` (one bound array per group key) using `IS NOT DISTINCT FROM` per key, so blank (NULL) groups get their details too. At most the group cap; tuples are bound parameters.
  - Ordered by the group order, then the dataset `defaultSort` (plain fields), then the record id.
  - Field ACL and encryption follow the `flat_list` path. SQL returns record ids, group keys and non-base columns; base and encrypted fields are hydrated through the QueryEngine by id, which decrypts (`lib/execute.ts:1259-1371`). Field ACL applies through `lib/field-redact.ts`.
  - The response gains `details: { rows, truncated, cap, fields, columns, hiddenFields? }` (`rows[]._group` = index into `rows`, `rows[].id` = record id). Interactive runs cap detail rows at `OM_REPORTS_DETAIL_ROWS_MAX` (default 2 000, shown with `TruncationNotice`); exports use the export row limits.
  - The "Other" group and rollup subtotal rows have no detail rows.
  - Async and materialized runs include details only when asked. Materialized grouped results are aggregate-only, so a details run reads live data and shows the existing tier badge.
- **Export.** `POST /api/reports/reports/{id}/export` accepts `details: boolean` (default false). The export dialog shows "Aggregated / With details" when the report has Details fields. Column layout: group keys | detail fields | measures.
  - XLSX: group-key cells are merged vertically across the group row and its detail rows.
  - CSV / JSON / XML / Markdown: group row with measures, then detail rows with empty group-key and measure cells. JSON / XML also add a `rowType: 'group' | 'detail'` field.
  - PDF: detail rows indented under each group.
  - Schedules gain `exportDetails` on the schedule row (migration). It is delivered the same way.
- **Embeds and dashboard tiles** show the aggregate only. "Open report" leads to the full result.

### P3 Dashboards, embeds, home screen

**#10 Dashboard settings dialog.**
- The edit sidebar keeps only the report picker (and tile kinds).
- A "Settings" button (gear icon, with `aria-label`) in the header's top-right action group opens `DashboardSettingsDialog`. It holds name, description, dashboard parameters, dashboard filters, auto-refresh and run-as (the current `DashboardSettingsPanel` fields), with `Cmd/Ctrl+Enter` to save and `Escape` to cancel.
- In view mode the button shows for users who can edit the dashboard; saving goes through the same `reports.dashboard.update` path with optimistic locking (`updatedAt`).

**#12** The "N tiles" subtitle is removed. The "As of" line stays.

**#11 Resize flicker and fit.** The likely causes are in `DashboardGrid.tsx`; step P3.3 confirms them by reproducing before fixing.
- **(a) Width feedback.** The page scrollbar appears or disappears as tiles grow, which changes the observed width, which re-lays out the grid.
  - Fix: observe the width of a container whose width does not depend on the scrollbar (the page content wrapper, `contentRect.width` rounded to whole pixels).
  - Ignore changes under 1 px, and batch updates through `requestAnimationFrame`.
- **(b) Live content re-render.** Tile content re-renders on every pointer move of a resize.
  - Fix: during move / resize, the tile keeps its committed size and a placeholder outline shows the target (the "w × h" badge already exists). The new rect is committed on drop.
  - Tile content is memoized by tile id + committed size.
- **Fit.**
  - Chart tiles fill the tile body (`height: 100%`) and never scroll.
  - Table tiles use compact density, truncate cells with a tooltip (`TruncatedCell`), and scroll vertically inside the body only. Horizontal overflow is hidden.
  - Summary and metric tiles scale text by tile height using DS text sizes (`text-sm` → `text-3xl` steps, no arbitrary values).
  - The minimum size per tile mode rises where a chart cannot draw (chart tiles 3 × 3).

**#13 Record-page embeds at the bottom (D-8, D-12).**
- **Placement.** `embedPlacementSchema` becomes `['bottom']`. The entity default becomes `'bottom'`. A migration sets `placement = 'bottom'` on existing rows and changes the column default.
- **Host spots (all already on `main`):**

  | Host | Spot |
  |------|------|
  | Company / person / deal (v2 pages) | `detail:customers.{company,person,deal}:footer` |
  | Sales order / quote | `sales.document.detail.{order,quote}:details` (below the Details section) |
  | Catalog product | `crud-form:catalog.product` (unchanged) |

  The legacy `customers/companies/[id]` and `customers/people/[id]` pages have no footer spot and get no embeds.
- **Revert.** Remove the `InjectionSpot spotId="detail:*:after-header"` lines this branch added to `customers/.../companies-v2/[id]`, `companies/[id]`, `deals/[id]`, `people-v2/[id]`, `people/[id]` and `sales/.../documents/[id]/page.tsx`, so those files match `main`.
- **Host declarations.** `reportEmbedHosts` in `customers/`, `sales/` and `catalog/extension-points.ts` declare `placements: { bottom: <spot> }`. `packages/shared/src/modules/reports/embed-hosts.ts` (branch-added) narrows the placement type, and `defineReportEmbedHosts` requires `bottom` instead of `after-header` (`embed-hosts.ts:52-71`).
- **Host identity.** The host `spotId` (e.g. `detail:customers.company:after-header`) stays as the stable identity key stored in `reports_embeds.host_spot_id`, so existing rows need no migration. It is only an id; the spot actually rendered comes from `placements.bottom`. The `:after-header` suffix is legacy naming and stays to avoid a key migration.
- **Removed widgets.** Delete the `record-embed-tab` and `record-embed-sidebar` widgets and their `injection-table.ts` entries. The tab placement can come back once core supports hiding an empty injected tab; that change is out of scope.
- **Rendering.** The host widget renders one full-width section titled "Analytics":
  - A responsive grid of embed cards: one column below `lg`, two columns from `xl` for report embeds. Dashboard embeds always span full width.
  - "Customise analytics" (ghost button) sits in the section header for `reports.embed.manage` holders.
  - With no embeds, non-managers see nothing. Managers see a one-line `EmptyState` with the button.
  - The configurator drops the placement picker.
- `__tests__/embed-spots.test.ts` checks the new spot set.

**#14 Home-screen widgets (D-9).**
- **"Report" widget (`reports.dashboard.report`).**
  - Metadata `description` is removed, so the header shows only "Report". The body heading is the report or dashboard name with "Open report" / "Open dashboard".
  - Settings keep accepting both artifact types, so existing layouts keep working.
- **New "Report dashboard" widget (`reports.dashboard.dashboard`).**
  - Metadata `defaultSize: 'lg'`; its settings picker lists dashboards only.
  - It renders the dashboard with its own grid (`backend/reports/dashboards/[id]/grid.ts` breakpoint layouts chosen by the widget's measured width), not stacked tables.
  - It reuses `EmbeddedDashboard.tsx`, extended to use the grid layout.
- Users can now have one report and one dashboard on the home screen. More reports belong in a report dashboard.
- Out of scope (core): dynamic widget titles, multiple instances of one widget, and a size picker in `DashboardScreen`. These are a separate proposal against `packages/ui/src/backend/dashboard/` and `packages/shared/src/modules/dashboard/widgets.ts`.

### P4 Onboarding

P4a = AI agent and tools. P4b = starter content; it requires P1 and P2a.

**#15 Report-builder agent (D-10).** New tools in `ai-tools.ts`. All tools check the same ACL and folder access as the routes.

| Tool | Kind | Behaviour |
|------|------|-----------|
| `reports.list_datasets` | read | Datasets the caller may use, with labels |
| `reports.list_reports` | read | Reports the caller can view: id, name, type, folder |
| `reports.preview_report` | read, needs `reports.author` | Runs an unsaved definition through the preview path (row cap 50), returns columns + rows or validation issues |
| `reports.create_report` | mutation | `reports.report.create` command; input = name, folderId?, datasetId, definition, parameters? |
| `reports.update_report` | mutation | `reports.report.update` with `updatedAt` for the optimistic lock |
| `reports.create_dashboard` | mutation | `reports.dashboard.create` |
| `reports.add_dashboard_tile` | mutation | `reports.dashboard.update`, appends a tile at the first free grid slot |

- Mutation tools set `isMutation: true` and go through `prepareMutation`, so the pending-action card shows the definition summary before anything is saved. They require `reports.author`. `preview_report` also requires `reports.author`, like `POST /api/reports/preview`; the other read tools require `reports.view`.
- `ai-agents.ts` defines `reports.report_builder`:
  - Structured `PromptTemplate` with the role, scope, data, tools, mutation policy and response style sections.
  - `mutationPolicy: 'confirm-required'`.
  - Allowed tools: the above plus `reports.describe_dataset`, `reports.run_report`, `reports.list_dashboards`.
  - Prompt flow: pick a dataset → describe it → draft the definition → `preview_report` → fix issues → ask to save.
- The prompt documents the definition shapes that have landed; `seriesField`, `funnel` and Details are added to the prompt in the PR that ships them, or in P4a if P2 is already merged.

**#16 Starter content (D-11).** `setup.ts` gains `seedExamples`, run by `mercato init` unless `--no-examples` is passed.
- **Re-run guard.** Skip everything when the organization already has any report or dashboard. The guard does not rely on a translated folder name; `mercato init` seeds a fresh tenant, so this never hides real content.
- **Folder.** Create a public "Examples" folder under the public root, named in the tenant locale.
- **Owner.** The owner of the seeded reports and dashboard is the organization's first user holding the `admin` or `superadmin` role, resolved through the auth module's DI query service (no cross-module ORM import). If none is found, log at `info` and skip.
- **Dataset availability.** Each report is created only if its dataset is registered (customers / sales enabled).

| Name | Type | Dataset | Definition |
|------|------|---------|------------|
| Open sales pipeline | grouped | customers deals | filter status = open; group by `pipeline_stage` (defined order); measures: count, sum `value_amount`, sum formula "Weighted value" (`value_amount * probability / 100`, money) |
| Sales pipeline funnel | chart (funnel) | customers deals | same filter; X `pipeline_stage`; Y sum `value_amount` |
| Weekly orders by status | chart (bar, stacked) | sales orders | `placed_at` last 12 weeks (relative date), granularity week; X `placed_at`; Stack by `status`; Y count |
| Top customers | grouped | sales orders | group by customer name (join); sum `grand_total_net_amount`; sort desc; limit 10 |
| **Company Dashboard** | dashboard | — | 2 × 2 grid with the four reports (pipeline table, funnel, weekly orders, top customers) |

The seed uses the same commands as the UI (`reports.report.create`, `reports.dashboard.create`) with a system command context, so validation and events stay identical.

## Architecture

- **No new module dependencies.** Host modules change only declarative files this branch added. Core pages lose the branch's `after-header` lines.
- **Definition changes are additive inside the module:** `chart.seriesField`, chart type `funnel`, sort `dir: 'defined'`, `subtotalsOnly` (renamed from `hideDetails` with a read shim), and run / preview / export `details` flags.
- **Detail query** lives in `lib/sql/` next to the aggregate builder and reuses its FROM / filter / bucket SQL, so the two cannot disagree on group membership. Group-key tuples are bound as parameters, never interpolated.
- **Order resolution** (`orderSource`) runs with the run's tenant / organization scope and is cached with the result cache's dataset tags, so it is invalidated by the same data-change subscriber.
- **The funnel** is a UI primitive plus a render-plan kind. The PDF SVG renderer gets a matching branch.

### Frontend Architecture Contract

| Item | Contract |
|------|----------|
| Server / client boundary | Unchanged: backend pages are client components as today. No new server components. |
| `"use client"` ledger | New client files: `components/DuplicateDialog.tsx` (dialog state), `backend/reports/dashboards/[id]/DashboardSettingsDialog.tsx` (dialog state), `widgets/dashboard/dashboard/widget.client.tsx` (home widget), `packages/ui/src/backend/charts/FunnelChart.tsx` (Recharts). Deleted: `ComputedFieldsPanel.tsx`, `record-embed-tab/widget.client.tsx`, `record-embed-sidebar/widget.client.tsx`. |
| Client blob guardrail | `FunnelChart` is lazy-loaded through the existing chart lazy pattern (`BarChart` → `BarChartImpl`); no new dependency (Recharts already present). |
| Budgets | Report page bundle must not grow by more than 15 kB gzip; measure with `yarn build:app` route stats before/after P1 and P2. |
| Hydration / interactivity tests | Integration tests below cover the toggle, dialogs, drag of a computed field, and the dashboard resize commit. |
| Providers | None added. |

## Data Models

| Change | Where | Migration |
|--------|-------|-----------|
| `reports_embeds.placement` values → `'bottom'`, default `'bottom'` | `data/entities.ts` | Yes: update rows, alter default |
| `reports_schedules.export_details boolean not null default false` | `data/entities.ts` | Yes |
| Report definition JSON: `chart.seriesField`, `chart.type = 'funnel'`, `sort[].dir = 'defined'`, `subtotalsOnly` | `data/validators.ts`, `lib/definition-migrate.ts` | No (JSON; `hideDetails` mapped on read) |
| DSL enum field `orderSource` | `packages/shared/src/modules/reports/dsl.ts` (branch-added) | No |

No new entities. Every new user-editable surface reuses existing entities that already carry `updated_at` and optimistic locking.

## API Contracts

| Route | Change |
|-------|--------|
| `POST /api/reports/reports/{id}/duplicate` | New. Body `{ name: string(1..200), folderId: uuid }`. 201 `{ id }`. 403 when the source is not viewable or the folder not editable. OpenAPI documented. |
| `POST /api/reports/dashboards/{id}/duplicate` | New, same shape. |
| `POST /api/reports/reports/{id}/run`, `POST /api/reports/preview` | Body gains `details?: boolean`. Response gains `details?: { rows: Row[]; truncated: boolean; cap: number; fields: string[]; columns: ReportColumnDescriptor[]; hiddenFields?: string[] }` (grouped reports with Details fields only; ignored for other types). |
| `POST /api/reports/reports/{id}/export` | Body gains `details?: boolean`. |
| `POST/PUT /api/reports/schedules` | Body gains `exportDetails?: boolean`. |
| `POST/PUT /api/reports/embeds` | `placement` accepts only `'bottom'` (optional, defaulted). |

All changes are additive to routes that are not on `main` yet.

## ACL

There are no new features. Duplicate requires `reports.author`, plus folder view on the source and edit on the target. AI mutation tools and `reports.preview_report` require `reports.author`; the other read tools require `reports.view`. Export with details requires `reports.export`, as export does today.

## Events

`reports.report.created` and `reports.dashboard.created` are emitted by the duplicate commands, which reuse the create path. There are no new event IDs.

## i18n

New keys go under `reports.*` in en / pl / de / es / ko:
- measure picker groups
- the computed palette
- "Save as…" / "Duplicate"
- funnel labels and percentages
- "Stack by" and its hint
- "Show details", "Subtotals only" and "With details"
- the week format
- the dashboard Settings dialog
- the "Analytics" section
- the "Report dashboard" widget
- agent title and prompt labels
- seed report names (seeded in the tenant locale through `resolveTranslations`)

Removed keys for the computed tab and tab/sidebar placements are deleted from every locale.

## Implementation Plan

### Phase P1: Builder polish (one PR)
1. **P1.1 Measure picker groups.** UI grouping derived from `allowedAggregations`, plus a validator test for non-numeric `sum`. *Test:* unit test of the field partition; TC-REPORTS-041 (picker groups, date `max` measure, count-only aggregation options).
2. **P1.2 Computed fields in the palette.** Delete the tab, add the palette section, chip edit action, delete confirmation. *Test:* TC-REPORTS-042 (create formula in the palette, drag to Measures, edit from the chip, delete with references).
3. **P1.3 Formula money currency.** `lib/columns.ts` inheritance and the dialog hint. *Test:* unit tests for same / mixed / no currency, row formulas and summary formulas. TC-REPORTS-042 asserts the `$` on "SUM · Weighted value".
4. **P1.4 Defined enum order.** DSL `orderSource` (value and foreignKey forms), SQL `array_position`, cache tag, sort `dir: 'defined'`, `SortEditor` option, customers `pipeline_stage` FK declaration, audit of the other enum fields. *Test:* unit tests of the SQL builder (both forms, org scoping) and of cache invalidation; TC-REPORTS-043 (deals created with dictionary-value stages group in pipeline order with no sort; explicit sort overrides; reordering a stage changes the order).
5. **P1.5 Duplicate.** Commands, routes, OpenAPI, `DuplicateDialog`, row actions, report "Save as…" with the draft definition, dashboard "Duplicate". *Test:* command unit tests (copy scope incl. dashboard parameters, undo); TC-REPORTS-044 (API + UI duplicate of report and dashboard; "Save as…" keeps unsaved changes; schedules not copied; 403 for a non-editable folder).
6. **P1.6 Week label.** `formatDateBucket` with ISO week and range. *Test:* unit tests for year boundary (`W01` across Dec/Jan, `W53`), current vs other week-year, en-US vs pl locale.

### Phase P2a: Funnel and stack by (one PR)
1. **P2.1 FunnelChart primitive.** `packages/ui/src/backend/charts/FunnelChart.tsx` and export. *Test:* UI unit test (renders steps, percentages, empty state).
2. **P2.2 Funnel in reports.** Schema, render plan with percentages, `ReportChart`, `CompactReportChart`, PDF SVG, builder option. *Test:* `chart-spec` unit tests; TC-REPORTS-045 (funnel report renders on the report page and as a dashboard tile, PDF export succeeds).
3. **P2.3 Stack by.** Schema, pivot in the render plan, series cap and "Other", builder select and hint. *Test:* `chart-spec` unit tests (order, cap, Other, enum labels); TC-REPORTS-046 (orders by week stacked by status renders one bar per week with status segments).

### Phase P2b: Grouped details (one PR)
4. **P2.4 Details zone and `subtotalsOnly` rename.** Builder zone, migrate shim, Details chip edit action from P1.2. *Test:* `definition-migrate` unit test; TC-REPORTS-047 builder part (drag a field and a row formula into Details, save, reload).
5. **P2.5 Detail query and run / preview `details`.** SQL builder, ACL / redaction, truncation, materialized fallback. *Test:* SQL builder unit tests (tuple restriction, granularity buckets, Other excluded); TC-REPORTS-047 (API: details rows match group membership; field ACL hides a restricted detail field).
6. **P2.6 Result UI toggle, "Show records" removal.** *Test:* TC-REPORTS-047 UI part (toggle expands all groups, URL param, no per-row button).
7. **P2.7 Export with details** (all writers, XLSX merged cells, schedules `exportDetails`, migration). *Test:* writer unit tests per format; TC-REPORTS-048 (XLSX merges, CSV blanks, schedule with details delivers).

### Phase P3: Dashboards, embeds, home (one PR)
1. **P3.1 Dashboard Settings dialog**, sidebar trimmed. *Test:* TC-REPORTS-049 (open dialog from header, edit name and filters, `Escape` cancels, 409 conflict surfaced).
2. **P3.2 Remove "N tiles".** Covered by TC-REPORTS-049.
3. **P3.3 Resize flicker and fit.** Reproduce first, then the width-source fix, commit-on-drop, memoized content and tile fit rules. *Test:* unit test of the layout commit; TC-REPORTS-050 (resize a tile: content does not re-run during drag, final size persisted, no body horizontal scrollbar).
4. **P3.4 Embeds to the bottom.** Placement enum, migration (unit test: rows move to `bottom`, default changed), host declarations, revert core-page lines (diff vs `main` must be empty for those six files), delete tab/sidebar widgets, section rendering, configurator update. *Test:* `embed-spots.test.ts`; TC-REPORTS-051 (company page shows the Analytics section at the bottom; manager sees "Customise analytics"; non-manager with no embeds sees nothing; order page renders an embed under Details).
5. **P3.5 Home widgets.** Description removal, new "Report dashboard" widget with grid layout. *Test:* TC-REPORTS-052 (add both widgets; dashboard widget shows tiles side by side at `lg`).

### Phase P4a: AI agent (one PR)
1. **P4.1 Read tools and mutation tools.** *Test:* tool unit tests (ACL, folder access, `prepareMutation` payload, optimistic lock on update).
2. **P4.2 `reports.report_builder` agent.** Run `yarn generate`. *Test:* agent registry test (allowed tools exist, mutation policy). Manual check in the AI chat is listed in QA notes.

### Phase P4b: Starter content (one PR, after P1 and P2a)
3. **P4.3 `seedExamples`.** *Test:* unit test (skips when reports exist, without datasets or without an owner); TC-REPORTS-053 on a fresh `mercato init` app with examples (Examples folder has the four reports and Company Dashboard, all run without errors).

Integration tests are self-contained: each creates its own reports, dashboards, embeds and records through the API and deletes them in teardown. TC-REPORTS-053 is the exception: it asserts the seed of a fresh init and creates nothing.

### QA notes

- **P4a manual check (AI chat, needs an AI provider key).** As a user with `reports.view` + `reports.author`, open the AI launcher (Cmd/Ctrl+L), pick "Report Builder" and ask "Build a report of open deals grouped by pipeline stage with the deal count and total value". Expect: `reports.list_datasets` → `reports.describe_dataset` → `reports.preview_report` (preview rows shown as a table, issues fixed without operator help) → a question whether to save → a pending-action card whose diff lists Name, Folder ("My Reports"), Dataset (label), Type and the one-line Definition summary. Confirm: the report exists at the returned `/backend/reports/<id>` link. Then ask "Add it to a new dashboard called QA Board" (card shows the tile at (0, 0) 6×4; confirm; the dashboard opens with the tile). Then ask to rename the report, edit the report in the builder before confirming the card, and confirm: the action fails with "changed by someone else", nothing is saved, and the agent re-reads the report before proposing again. A user with only `reports.view` does not see the agent.

## Risks & Impact Review

| Risk | Severity | Area | Mitigation | Residual |
|------|----------|------|------------|----------|
| Detail query returns rows from groups the aggregate did not show (bucket or filter mismatch) | High | Correctness | Shared FROM / filter / bucket SQL with the aggregate, tuple restriction, unit tests on granularity and joins | Low |
| Details bypass field ACL or encryption | High | Security | Same redaction path as `flat_list`; integration test with a restricted field; tenant / org scope from the run context only | Low |
| Large detail sets slow interactive runs | Medium | Performance | Off by default, `OM_REPORTS_DETAIL_ROWS_MAX` cap with truncation notice, keyset paging, exports via the export job | Low |
| `orderSource` lookup crosses tenants | High | Security | Lookup scoped by run tenant / org, cache keys include tenant / org | Low |
| Removing tab / sidebar placements loses existing dev embeds | Low | Data | Migration moves them to `bottom`; module not on `main` | None |
| Reverting core-page lines breaks a dev workflow relying on after-header | Low | UX | Bottom section is the replacement; test asserts the six files match `main` | None |
| Series pivot hides data past 12 series | Medium | UX | "Other" series sums the rest; legend shows "Other" | Low |
| Duplicate copies a definition referencing fields the new owner cannot see | Medium | Security | Runs apply the viewer's field ACL as today; duplicate requires view on the source | Low |
| AI agent creates reports without review | Medium | Data | `confirm-required` policy, pending-action card, `reports.author` required | Low |
| `orderSource` ordering is stale after stages are reordered | Medium | Correctness | Cache tagged with the `orderSource` entity type; TC-REPORTS-043 reorders a stage | Low |
| Seed runs before customers / sales data exists | Low | Setup | Seed creates definitions only; reports run against whatever data exists; skips missing datasets | None |
| Resize fix misdiagnoses the flicker | Medium | UX | P3.3 starts with a reproduction and records the cause in the As-built notes | Low |

## Final Compliance Report

| Rule | Status |
|------|--------|
| Singular naming (commands `reports.report.duplicate`, `reports.dashboard.duplicate`; events reuse `*.created`) | Pass |
| No cross-module ORM relations (`orderSource` by entity type through the query engine; seed owner via auth DI service) | Pass |
| Tenant / organization scoping on every new query | Pass (detail query, order lookup, duplicate, tools) |
| Zod validation for new inputs (`duplicate`, `details`, `exportDetails`, `seriesField`, tool inputs) | Pass |
| Undoability (duplicate undo deletes the copy; other mutations reuse undoable commands) | Pass |
| Optimistic locking on edits (Settings dialog, `update_report` tool) | Pass |
| Encryption (no new sensitive columns; details reuse the encrypted read path) | Pass |
| Canonical primitives (`apiCall`, `useGuardedMutation` in non-CrudForm dialogs, `RowActions`, `EmptyState`, `useConfirmDialog`, DS chart tokens) | Pass |
| Design System (no status colors or arbitrary sizes; icon buttons with `aria-label`; dialogs `Cmd/Ctrl+Enter` / `Escape`) | Pass (verify with `om-ds-guardian` per phase) |
| Backward compatibility: shared contracts on `main` untouched; reports-internal changes pre-release | Pass |
| i18n: no hard-coded strings | Pass |
| Integration coverage for every new API path and key UI path | Pass (TC-REPORTS-041..053) |


## Implementation Status

| Phase | Status | Date | Notes |
|-------|--------|------|-------|
| P1 Builder polish | Done | 2026-12-11 | Items 1–6 implemented with unit tests. Integration (ephemeral env, 2026-12-11): TC-REPORTS-032, 036, 039 (updated) and 041–044 (new) pass |
| P2a Funnel and stack by | Done | 2026-12-11 | P2.1–P2.3 implemented with unit tests. Integration (ephemeral env, 2026-12-11): TC-REPORTS-045 and 046 pass |
| P2b Grouped details | Done (unit-verified) | 2026-12-11 | P2.4–P2.7 implemented with unit tests. TC-REPORTS-047 / 048 written and TC-REPORTS-009 / 032 / 035 / 038 updated; integration run pending |
| P3 Dashboards, embeds, home | Done (unit-verified) | 2026-12-11 | P3.1–P3.5 implemented with unit tests. TC-REPORTS-049–052 written and TC-REPORTS-006 / 014 / 022 / 023 / 024 / 031 / 033 updated (TC-REPORTS-038 still needs the P3 update: filters in the settings dialog, render URL `placement=bottom`); integration run pending |
| P4a AI agent | Done (unit-verified) | 2026-12-11 | P4.1–P4.2 implemented with unit tests; manual AI-chat check listed in QA notes, not yet run |
| P4b Starter content | Done (unit-verified) | 2026-12-11 | P4.3 implemented with unit tests. TC-REPORTS-053 written; integration run pending |

### Integration (full suite)

Full `TC-REPORTS-` run on the ephemeral env (2026-12-11): 225 passed, 14 failed, 55 skipped. No product regression was found; every fix is test-side.

- **Test updates for this branch:** TC-REPORTS-033 lists the seven P4a tools (both admin and employee hold `reports.view` + `reports.author`; the employee still lacks `create_record_embed`). TC-REPORTS-052 found the dashboard widget card by its empty-state text, which is gone in settings mode; it now finds the card by its settings form. TC-REPORTS-053 got extra reports because TC-REPORTS-012 / 013 / 014 / 026 took "the first public folder", and the seeded "Examples" sorts before the public root (`kind, position, name`); they now pick the public root (`parentFolderId` null).
- **Environment (Chromium):** TC-REPORTS-025: the PDF header markup is unchanged from the base branch (checked by rendering both versions); Chrome 158 emits `(`, `UTC`, `)` as separate text runs, so pdfjs reads "( UTC )". The test's text normalisation now joins parentheses.
- **Environment (no scheduler):** the ephemeral app runs workers but not the scheduler (`AUTO_SPAWN_SCHEDULER=false`), so TC-REPORTS-026, 027 (capture now, prune), 028 (abandoned materialisation refresh), 034 (schedule / alert / snapshot ticks) and 037 (1b, 2c, 4b) waited for ticks that never came. They now send the tick the scheduler would send (`__integration__/helpers/schedulerTicks.ts`, shared with TC-REPORTS-048). With the ticks, 026, 028, 048 and most of 034 / 037 pass.
- **Environment (second queue consumer):** a `yarn dev` running in the same checkout starts `queue worker --all --with-scheduler` on the same local queue directory (`apps/mercato/.mercato/queue`) as the ephemeral app. The local strategy does not support two consumers: the dev worker takes some jobs and runs them against the dev database. This caused the intermittent timeouts in TC-REPORTS-029 (background JSON / CSV exports), the TC-REPORTS-034 Polish-panel async run, and single lost ticks in 027 / 034 / 037 (queue state counts that do not match the ephemeral worker's log; failures that appear only in the queue state). Stop `yarn dev` before running the integration suite.
- **Re-runs (2026-12-11, `yarn dev` still running):** 012 / 013 / 014 / 025 / 033 / 052 / 053 pass (033: MCP tests skip without a server); 026 (11 / 11), 028, 029 (6 / 6 in one run, one lost export in another), 048 pass; 027 and 034 pass in full in one run, and 037 lost a different tick in each of two runs (1b, then 4b). Each failure was a job taken by the dev worker.

### Phase P1 — Detailed Progress

- [x] P1.1 Measure picker: Numbers / Dates / collapsed Count only (`measureFieldGroup`, `measureAggregationOptions`, `defaultMeasureAggregation` in `lib/authoring.ts`). Default aggregation per group; the aggregation select offers only what the field allows; validator test for `sum` / `avg` on non-numeric fields (`__tests__/measure-picker.test.ts`).
- [x] P1.2 Computed fields: "Computed fields" tab and `ComputedFieldsPanel.tsx` deleted. A "Computed" section tops the field palette (`components/ComputedPalette.tsx`): +Bucket / +Formula / +Summary formula, edit and delete icon buttons, draggable buckets and formulas. Computed chips and measure rows get a pencil. Deleting a referenced field confirms (`useConfirmDialog`) and strips every reference (`removeComputedField`, `computedFieldReferenceCount`).
- [x] P1.3 Money formulas inherit currency (`lib/formula-currency.ts`): row formulas (descriptor `currency` / `currencyField`, flat-list companion column, aggregate currency checks) and summary formulas (from the resolved measure currencies). Formula dialog hint "Mixed currencies: shown without a symbol."
- [x] P1.4 Defined enum order: DSL `orderSource` (`value` / `foreignKey`), `Sort.dir: 'defined'`, per-run org-scoped resolution (`lib/enum-order.ts`), SQL rank `_o<i>` in `lib/sql/build.ts`, sort editor "Defined order". Customers `deal.pipeline_stage` uses `foreignKey` → `customers:customer_pipeline_stage.position`. Dataset invalidation also matches the order-source entity.
- [x] P1.5 Duplicate: commands `reports.report.duplicate` / `reports.dashboard.duplicate` (undo deletes the copy), routes `POST /api/reports/reports/{id}/duplicate` and `POST /api/reports/dashboards/{id}/duplicate`, `components/DuplicateDialog.tsx`, "Save as…" in the builder header (sends the draft), Duplicate row actions on both lists and on the dashboard header.
- [x] P1.6 Week label `W49 (30.11–06.12)` / `W49 2025 (…)` (`reports.format.week` / `reports.format.weekWithYear`).
- [x] Integration (2026-12-11, `yarn mercato test:integration` against the ephemeral env): TC-REPORTS-032, 036, 039, 041, 042, 043, 044 pass. No product bugs found; three test assumptions were corrected: TC-REPORTS-043 "Save as…" waited for a `?view=configure` URL the builder was already on (now waits for a different report id); TC-REPORTS-044 created a grouped report with no measures (the API requires one; it now starts with a count measure and checks the three picked ones); its money-formula preview sorted by the encrypted deal `title`, which the SQL path refuses (`field_not_aggregatable`), so it sorts by `value_amount`.

### Phase P2a — Detailed Progress

- [x] P2.1 `FunnelChart` (`packages/ui/src/backend/charts/FunnelChart.tsx`, lazy `FunnelChartImpl.tsx` on Recharts `Funnel`), exported from `charts/index.ts` with `computeFunnelSteps`. Unit test `charts/__tests__/FunnelChart.test.tsx` (steps, percentages, legend mode, empty state).
- [x] P2.2 Funnel in reports: `chartTypeSchema` `funnel` (exactly one `yField`), plan kind `funnel` with `pctOfFirst` / `pctOfPrevious` (`funnelPercentages`, `buildFunnelData` in `lib/chart-spec.ts`), `ReportChart` (and so `CompactReportChart`, dashboard tiles, home widget), PDF SVG (`funnelSvg`: centered bars of decreasing width, step labels with value and percentages), builder chart type "Funnel".
- [x] P2.3 Stack by: `chart.seriesField` (validator: bar / line / area, a `groupBy` key other than X, one `yField`), long → wide pivot (`buildSeriesPivotData`), `CHART_SERIES_MAX = 12` with a localized "Other" series, series labels via `formatReportValue`, builder "Stack by" select (group keys + other fields, which are added to Group by) and the hint; `reconcileChartDefinition`, `limitChartYFields` and `syncChartYFields` drop an invalid Stack by and keep one Y field.
- [x] Unit tests: `__tests__/chart-funnel-stack-by.test.ts` (funnel percentages, order, cap, Other, labels, PDF funnel SVG, reconcile, validator), `__tests__/chart-series-order-execute.test.ts` (defined order in the run meta), `__tests__/report-chart-funnel.test.tsx` (localized step labels, `de` locale).
- [x] TC-REPORTS-045 (funnel on the report page and as a dashboard tile, PDF export) and TC-REPORTS-046 (orders by week stacked by status, builder select and hint): pass on the first run (2026-12-11, ephemeral env).

### Phase P2b — Detailed Progress

- [x] P2.4 Details zone in `GroupedCanvas` (`definition.fields`; dataset, join and row-formula fields; computed chips keep the edit action). `hideDetails` → `subtotalsOnly` in the shared DSL, validators, `applyRollupVisibility`, `GroupedTotalsOptions` ("Subtotals only") and the authoring helpers; `migrateLegacyDefinitionKeys` / `normalizeStoredDefinition` / `subtotalsOnlyOf` in `lib/definition-migrate.ts` read the old key.
- [x] P2.5 Detail query: `buildDetailStatement` group restriction (`DetailGroupRestriction`, `groupKeyParameter`) in `lib/sql/build.ts`, `runGroupDetail` in `lib/sql/aggregate.ts`, orchestration in `lib/group-details.ts` (`runGroupDetails`, QueryEngine hydration in chunks of 500, `readDetailRowsMax`, `remapDetailGroups`). `executeReport` takes `details: { maxRows }` and resolves FK / enum labels of the detail rows; result cache key includes it. Run and preview accept `details` (run skips the materialized read when it is set).
- [x] Field ACL: restricted Details fields are hidden (`hiddenDetailFields`, `withoutDetailFields`, `redactHiddenDetailFields` in `lib/field-redact.ts`; `redactDetailFieldsForRun` checks join targets). Runtime ACL pre-checks (export route, export file access, download route, dashboard run-as) use the redacted definition; save-time checks stay strict.
- [x] P2.6 Result UI: "Show details" switch (edit preview and run view) kept in `?details=1`; `ResultTable` lists Details rows under each group (group keys | Details | measures, indented, record links, empty group / measure cells); `DetailsTruncationNotice`; hidden-field note. The per-row "Show records" column, `showRecordsDrill` and the records drill wiring in `page.tsx` are removed (the `records: true` run option stays in the API).
- [x] P2.7 Export: `details` on `POST /export` (sync and queued, `ExportBuildJob.details`), "Aggregated / With details" in the Export menu. `expandResultWithDetails` lays rows out for every writer: XLSX `<mergeCells>` (one-shot and streaming, top-aligned cells), CSV / Markdown blanks, JSON / XML `rowType`, PDF indented rows (HTML class and pdf-lib fallback). Schedules: `exportDetails` (`reports_schedules.export_details`, `Migration20261211120000`, snapshot), API list / create / update, the schedule form checkbox, worker delivery.
- [x] Unit tests: `group-details-sql.test.ts` (tuple join, NULL, granularity, date / datetime compare, scope), `group-details-run.test.ts` (innermost groups only, RBAC-hidden rows, hidden Details fields incl. joins and formulas, `hideDetails` shim), `group-details-export.test.ts` (CSV / JSON / XML / Markdown / XLSX merges incl. streaming split / PDF), `authoring-ui-results.test.tsx` (Details rows, toggle, `?details=1`), `schedule-execute.test.ts` (`exportDetails`).
- [ ] Integration: TC-REPORTS-047, TC-REPORTS-048 and the updated TC-REPORTS-009 / 032 / 035 / 038 — written, not yet run.

### Phase P3 — Detailed Progress

- [x] P3.1 `DashboardSettingsDialog.tsx`: name, description, dashboard parameters, filters, auto-refresh and run-as, opened by the gear "Dashboard settings" icon button in the header (`dashboard-settings-open`). Saves through `useGuardedMutation` with `buildOptimisticLockHeader(updatedAt)`; a 409 goes to `surfaceRecordConflict` (refresh reloads the dashboard). `Cmd/Ctrl+Enter` saves, `Escape` cancels. The edit sidebar keeps only "Add tile". The composer Save sends layout + filters (mappings) with the lock header; `updatedAt` / `version` are re-read after each save.
- [x] P3.2 "N tiles" subtitle removed (the description shows when set); "As of" line kept.
- [x] P3.3 Resize: `useElementSize.ts` (rounded sizes, sub-pixel changes ignored, one update per animation frame); the page breakpoint is measured on the page wrapper; `DashboardGrid` commits move / resize on drop (`dragTargetRect`, `commitDrag`), draws a dashed placeholder with a `w × h` badge, freezes drag metrics at drag start and memoizes tile content per committed rect. `TileBody` fits content (`chart` / `scale`: no scroll; `scroll`: vertical only); compact tables with `TruncatedCell`; headline values scale with `valueTextClassForHeight`; chart tiles have a 3 × 3 minimum (`CHART_TILE_MIN_SIZE`).
- [x] P3.4 Placement enum `['bottom']` (validators, render route, AI tools, commands, entity default), `Migration20261211130000` (rows → `bottom`, default `'bottom'`, `reports:embed` reindex) + snapshot. `defineReportEmbedHosts` requires `bottom`; hosts declare `placements: { bottom: … }` (customers footers, sales `…:details`, catalog form). The six core pages are byte-identical to `main`. `record-embed-tab` / `record-embed-sidebar` widgets deleted; the host widget renders one "Analytics" section (1 column, 2 from `xl`; dashboards and tall reports full width) with "Customise analytics" (ghost button) for managers, a one-line empty state for managers without embeds, nothing for other users. Configurator placement picker removed.
- [x] P3.5 "Report" widget description removed. New `reports.dashboard.dashboard` "Report dashboard" widget (`defaultSize: 'lg'`, settings list dashboards only via `ReportWidgetSettingsForm` `lockedType`). `EmbeddedDashboard` lays tiles out with the dashboard's own breakpoint layout picked by the measured width (`embeddedDashboardLayout`, `embeddedBreakpointForWidth`); `EmbedCard` loads the dashboard layout itself when no render payload provides it.
- [x] Unit tests: `dashboard-grid.test.ts` (drag target, commit, min size, breakpoints, value text), `dashboard-element-width.test.tsx` (rAF batching, sub-pixel), `dashboard-grid-editor.test.tsx` (content memo, min size), `embed-placement-migration.test.ts`, `embed-spots.test.ts`, `embed-analytics-section.test.tsx`, `record-page-embeds.test.ts` (embedded layout), `embed-render-reload.test.tsx`, `ai-tools.test.ts`.
- [ ] Integration: TC-REPORTS-049–052 and the updated TC-REPORTS-006 / 014 / 022 / 023 / 024 / 031 / 033 — written, not yet run. TC-REPORTS-038 still adds its dashboard filter in the edit sidebar and waits for an `after-header` render URL; it needs the same P3 update.

### Phase P4a — Detailed Progress

- [x] P4.1 Tools in `lib/ai-builder-tools.ts`, appended to `aiTools` in `ai-tools.ts`: `reports.list_datasets` (translated labels, `q` filter), `reports.list_reports` (folder names, permission, `updatedAt`, link; `reportId` adds definition and parameters), `reports.preview_report` (`POST /api/reports/preview`, `limit: 50`; zod and save-time issues returned as `path: message` lines), and the mutations `reports.create_report`, `reports.update_report` (`updatedAt` required, optimistic lock), `reports.create_dashboard` (optional initial tiles), `reports.add_dashboard_tile` (report / metric / text tile at `findFreeSlot` of the 12-column grid). Reads need `reports.view`; preview and the mutations need `reports.view` + `reports.author`, checked wildcard-aware (`authorizeFeatures`) in every handler and approval preview. Mutations are `isMutation: true` with a `loadBeforeRecord` that validates and returns the card diff (definition summary from `summarizeDefinition`; field labels `reports.ai.builder.fields.*` in en / pl / de / es / ko).
- [x] Shared tool runtime moved to `lib/ai-tool-runtime.ts` (context and definition types, API runner seam, `failure`, `capRows`, `requireToolFeatures`, `approvedRecordVersion`, `withToolContext`); `ai-tools.ts` re-exports the public names. `reports.list_dashboards` now returns `updatedAt`; `reports.describe_dataset` marks enum fields with a defined order (`definedOrder: true`).
- [x] P4.2 `ai-agents.ts`: `reports.report_builder` (structured `PromptTemplate`: role, scope, data, tools, mutation policy, response style; `mutationPolicy: 'confirm-required'`, `readOnly: false`, `requiredFeatures: ['reports.view', 'reports.author']`; allowed tools = the seven new tools + `reports.describe_dataset`, `reports.run_report`, `reports.list_dashboards`, `meta.describe_agent`). The DATA section embeds the definition TypeScript shape (`REPORT_DEFINITION_TYPES`, also in the tool input descriptions) and the landed features: flat list, grouped with Details `fields` / `subtotalsOnly` / totals / Other, week granularity, pivot, chart incl. `funnel` and `chart.seriesField`, summary, filters / `filterLogic` / relative dates / cross filters, buckets and formulas, `sort` `dir: 'defined'`. `yarn generate` lists the agent in `ai-agents.generated.ts`.
- [x] Unit tests: `__tests__/ai-builder-tools.test.ts` (ACL incl. `reports.author` for preview and mutations, wildcard and super-admin grants, tool bound into preview contexts, folder access and default folder, invalid definitions refused before the card, save-time issues, approval payloads, lock on the read version and conflict on a 409, tile placement 2 × 2 and first free slot, summary and issue formatting), `__tests__/ai-agents.test.ts` (allowed tools exist, mutation tools whitelisted, features declared, prompt sections and documented features), `__tests__/ai-tools.test.ts` (tool inventory).
- [ ] Manual AI-chat check (QA notes) — not run (needs a provider key and a running app).

### Phase P4b — Detailed Progress

- [x] P4.3 `seedExamples` in `setup.ts` (ensures the public root, resolves the translator with `resolveTranslations()`, then calls `seedReportExamples` in `lib/seed-examples.ts`):
  - Re-run guard: any non-deleted report or dashboard in the organization skips everything (`hasReportsContent`).
  - Dataset availability: only examples whose dataset is registered (`listAllDatasets`) and visible to the owner are created; none → skip.
  - Owner: `resolveSeedOwner` reads the organization's users through the QueryEngine (`E.auth.user`, oldest first) and picks the first one for whom `rbacService.userHasAllFeatures(['reports.admin'])` holds (admin role grant, or a super admin through `isSuperAdmin`); none → `info` log and skip.
  - Writes go through `commandBus.execute` with a seed command context (`auth.sub` = owner, `systemActor: true`): `reports.folder.create` (public "Examples" under the public root), `reports.report.create` per example, `reports.dashboard.create` ("Company Dashboard", 2 × 2 grid of 6 × 4 report tiles in creation order). A failing report is logged (`warn` + `reportError`) and the rest, including the dashboard, still seed.
  - Names, descriptions, the folder name and the measure aliases (column headers) come from `reports.examples.*` in en / pl / de / es / ko.
- [x] Unit tests: `__tests__/seed-examples.test.ts` (4 reports + dashboard created as the first admin with the seed context; every report input passes `reportCreateSchema` and `assertDefinitionSavable` against the real customers / sales dataset declarations, also with translated aliases; dashboard input passes `dashboardCreateSchema` with the 2 × 2 layout; skips on existing reports, on an existing dashboard, without datasets (all or per dataset), without an owner, without the public root; idempotent second call; one failing report).
- [x] Integration: TC-REPORTS-053 (Examples folder holds the four reports and the Company Dashboard, every report runs, the dashboard run returns four `ok` tiles; creates nothing; skips when the app was initialized with `--no-examples`) — passes (2026-12-11) once TC-REPORTS-012 / 013 / 014 / 026 stopped writing into the first public folder (see Integration (full suite)).

### As-built notes (deviations)

- **Order field is a column name.** `orderSource.orderField` (and `valueField` / `where` keys) name SQL columns, because the QueryEngine selects columns: pipeline stages use `position`, not the ORM property `order`.
- **No cross-request cache of order lists.** The order list is read once per run (memoized within the run). Customers pipeline-stage commands emit no events, so a tag-invalidated cache would go stale on reorder. `datasetsAffectedByEvent` still matches the order-source entity, so a future stage event invalidates cached results; until then a cached run result (result cache TTL) can show the old order after a reorder. Preview is never cached.
- **Static options also go to SQL.** Precedence is `orderSource`, then static `options`, then none; both orders rank groups in SQL, so Top N / limits keep the defined order. An explicit `asc` / `desc` now sorts A–Z / Z–A (the old "Option order" label was wrong once a sort was set); `defined` is the explicit defined-order choice. Flat lists treat `defined` as `asc`; the record-list tile sort schema stays `asc` / `desc`.
- **Audit of other enums.** Customers `status`, `source`, `lifecycle_stage` etc. are dictionary values without a position column (`customer_dictionary_entries` has none), so no order source. Sales statuses carry `status_entry_id` → `dictionaries:dictionary_entry.position`, but that fk is not a dataset field and is not guaranteed to be set; left for a follow-up. Catalog enums have no order source.
- **Range buckets are "Count only".** The server treats bucket values as text and rejects `sum` / `avg`, so buckets sit in Count only, not Numbers.
- **Summary formulas moved into the palette** (non-draggable, with "+ Summary formula") because removing the tab would otherwise drop their UI.
- **Palette delete is labelled "Delete {name}"** so it does not collide with the chip "Remove {name}".
- **Duplicate reuses the create commands.** The duplicate commands check view on the source (403), then build a create input and run the create command (folder edit check, dataset ACL, tile checks). An invalid source or draft definition answers 400. Dashboards whose tiles reference reports the caller cannot view are refused (403), as on create. `cacheTtlSeconds` is not copied.
- **The old list "Duplicate"** (client-side POST of "Copy of …") is replaced by the dialog; its default name is now "{name} (copy)".

- **P2a: defined series order travels in the run meta.** The executor sets `meta.columns[].definedOrder` (values of the Stack by field sorted by the run's enum ranks, `definedOrderValues` in `lib/enum-order.ts`) when the field has a defined order (`orderSource` or static options). `ReportColumnDescriptor.definedOrder` is a new optional field in the branch-added shared DSL. Without it, series sort by total descending.
- **P2a: the cap counts "Other".** A Stack by chart draws at most 12 series in total: past 12 values, the 11 largest by total stay (shown in defined order when there is one) and the rest are summed into "Other". "Other" sums the values whatever the aggregation, as the spec states; for `avg` / `min` / `max` measures it is an approximation.
- **P2a: pivoted series use synthetic keys** (`__series_<n>`, `__series_other`) in the raw plan; the display plan renames them to the formatted series labels. A missing week / status combination is null, not 0.
- **P2a: funnel labels are an HTML column beside the Recharts funnel** (equal step heights, so rows line up) rather than Recharts `LabelList` text on the trapezoids: this keeps labels readable on narrow steps and testable. `showLegend` follows the builder checkbox default (on unless unchecked): with the legend on, step names move to a color legend and the step labels show value and percentages; with it off, names sit on the step labels. Below a 200 px plot (record-page compact embeds) the labels collapse to one line (name · value · % of first).
- **P2a: funnel percentages are ratios** (1 = 100%), formatted with `Intl.NumberFormat(locale, { style: 'percent' })`; the first step shows no "% of previous".
- **P2a: TC-REPORTS-045 funnels deals by probability** (10 / 50 / 90 → 4 / 2 / 1) so the step order and percentages are deterministic without seeding pipeline stages; TC-REPORTS-046 creates its own two order statuses.

- **P2b: `unnest` arrays instead of a `VALUES` list.** One bound array per group key (`text[]`, `date[]`, `timestamptz[]`) keeps the parameter count constant whatever the group count. Keys compare as text (bucket labels, custom fields, plain values), `::date` (kind `date`) or `date_trunc('milliseconds', ::timestamptz)` (kind `datetime`). A `timestamptz` column declared kind `date` compares by its server-zone day.
- **P2b: one bounded statement, not keyset pages.** The detail query reads `cap + 1` rows in one statement; paging would re-run the tuple join per page. Detail rows are not paged in the UI; past the cap the result says so (`DetailsTruncationNotice`) and exports read up to the export row limit.
- **P2b: within-group order is the dataset default sort, then id.** A grouped report's `sort` addresses group keys and measures, which are constant inside a group.
- **P2b: restricted Details fields are hidden, not refused.** A Details column never feeds the aggregate, so the run continues without it and lists it in `details.hiddenFields`. A file exported with details stores the definition it was built from; downloads re-check those columns strictly.
- **P2b: what gets no details.** Snapshot datasets, async-escalated runs and embeds / dashboard tiles return the aggregate only. A details run never reads a materialized result; it uses the result cache with a details-aware key.
- **P2b: the `records: true` run option stays.** Only the per-row "Show records" UI is removed; API callers (TC-REPORTS-010 / 035 / 038) keep it.
- **P2b: `yarn generate` not run.** No auto-discovered file was added; the entity change is a new column on an existing entity.

- **P3: flicker root cause (from the code).** `DashboardGrid` re-placed every tile on each pointer move (`placeTile` on the live preview), so every tile's content, including Recharts `ResponsiveContainer`, re-rendered per move. Pushed-down tiles grew the page, which toggled the page scrollbar; that changed the `ResizeObserver` width of the grid and of the page-level width hook, so `colWidth` (and the cell delta from `pixelDeltaToCells`, and in view mode the lg / md breakpoint) changed mid-drag and the tiles snapped back and forth. The fix keeps tiles at their committed rects while dragging, freezes the drag metrics at drag start, rounds / batches size observations, measures the breakpoint on the page wrapper and memoizes tile content.
- **P3: only chart tiles get the 3 × 3 minimum** (report tiles with a chart definition not in summary mode); a move never enlarges a tile below the minimum. Pie and scatter charts keep their fixed intrinsic heights from the ui package; inside a chart tile they are clipped and centered.
- **P3: tall report embeds also span both columns** of the Analytics section, like dashboards.
- **P3: embedded breakpoints** for the home widget and record-page dashboards are new thresholds (`md` from 480 px, `lg` from 960 px of widget width), not the page breakpoints. Record pages keep 36 px rows; the home widget uses 56 px rows.
- **P3: the home "Report" widget with a dashboard** now also renders the tile grid (layout and tile report names read through `/api/reports/dashboards` and `/api/reports/reports`), instead of the whole-dashboard run.
- **P3: embeds keep the host identity key.** Stored `hostSpotId` values (`detail:<entity>:after-header`) are unchanged; only `placement` moves to `bottom`. The render route rejects a retired placement with 400.

- **P4a: tools write through the CRUD routes.** Like the existing reports tools, the mutations call `POST` / `PUT /api/reports/reports` and `/api/reports/dashboards` in-process (AI API runner), which run the `reports.report.create` / `update` and `reports.dashboard.create` / `update` commands with the route's mutation guards and optimistic-lock header (`expectedUpdatedAt` = the version approved on the card, else the `updatedAt` the model passed).
- **P4a: definitions are validated twice before a card.** The AI API runner drops the message of route errors shaped `{ error: { code, message } }` (the preview route's shape) and reports only "Request failed", so the tools first run the request zod schema and the commands' save-time check (`assertDefinitionSavable`, live ACL via `resolveAccessForUser`) in-process and return those issues; remaining preview route failures get a status-based hint. Changing the runner's error normalization is a shared ai-assistant change and was left out.
- **P4a: `loadBeforeRecord` gets the tool bound.** The pending-action preview and the confirm-time recheck call `loadBeforeRecord` without `ctx.tool`, which the AI API runner dereferences; `withToolContext` binds the definition when it is missing. This also fixes the approval preview of the existing `reports.cancel_execution`.
- **P4a: create cards target the folder.** `reports.create_report` / `reports.create_dashboard` previews use the target folder as the record (`entityType: 'reports.folder'`, no version).
- **P4a: the lock is the version the model read.** `update_report` (required `updatedAt`) and `add_dashboard_tile` (optional `updatedAt`, else the version at preview) store that version as the pending action's record version and send it as the write's optimistic-lock header, so a report or dashboard changed since it was read fails the confirmed write with `optimistic_lock_conflict` (409 from the CRUD guard → a tool error telling the model to re-read). `loadBeforeRecord` deliberately does not throw on a version mismatch: the confirm route runs it again in its recheck inside a generic catch, where a throw would answer 500 instead of a conflict. The cost: a model that proposes from a stale read gets a card that fails on confirm, not an immediate refusal.
- **P4a: default folder and tile sizes.** Without `folderId` the tools save into the caller's own "My Reports" root. Report tiles default to 6 × 4 (four make the 2 × 2 grid of the P4b seed), metric tiles 3 × 2, text tiles 4 × 2; tile ids follow the composer (`tile_<n>`).
- **P4a: no agent i18n keys.** `AiAgentDefinition` has no label keys (label, description and suggestions are plain strings, as in the customers agents); only the approval-card field labels are translated.

- **P4b: "open" deals are `open` and `in_progress`.** The default `deal_status` dictionary has `open`, `in_progress`, `win`, `lost` and `closed`; the customers demo deals use `open` and `in_progress` for live deals, so both pipeline reports filter `status in (open, in_progress)` instead of `status = open`.
- **P4b: Top customers groups by `customer_entity_id`.** `customers.entities.display_name` is encrypted by default, and the SQL path refuses to group by encrypted fields (`field_not_aggregatable`). The fk `customer_entity_id` joins `customer_entity` with `labelField: display_name`, so the result shows customer names through the fk label lookup. Orders without a customer are filtered out (`is_not_null`).
- **P4b: owner by feature, not role name.** "First user holding admin or superadmin" is resolved as the oldest organization user whose live ACL grants `reports.admin` (admin role default, or super admin via `isSuperAdmin`), because role names are mutable (lesson: determine super-admin via `isSuperAdmin`) and creating a public folder requires `reports.admin` anyway. Users are read through the QueryEngine and `rbacService`; `lib/access.ts` (pre-existing) is reused for the owner's dataset visibility.
- **P4b: "Weekly orders" covers the current week and the 11 before** (`relative_date` `within`, `start_of_week`, offset −11 weeks), i.e. 12 week buckets.
- **P4b: chart tiles are `inline` report tiles.** A report tile whose report is a chart renders the chart (the "chart tile" of P3); `inline` keeps the tile title, which `chart-only` hides.
- **P4b: measure aliases are translated labels** (e.g. "Total value"), because an author alias is the column header; the formula keeps the identifier alias `weighted_value` with a translated `label`.
- **P4b: locale.** `resolveTranslations()` outside a request uses the forced app locale (`OM_FORCE_LOCALE`) or the default locale, like the staff module seed; there is no per-tenant locale setting to read.

## Changelog

- 2026-12-11: skeleton with feedback inventory and open questions.
- 2026-12-11: open questions answered (D-1..D-12); full design, phases and tests written.
- 2026-12-11: scope-cohesion review applied. P2 and P4 split into P2a / P2b and P4a / P4b with stated dependencies. Measure picker keeps `min` / `max` for dates. `orderSource` gains a foreignKey form (deals store dictionary values), org scoping and a cache tag. "Save as…" sends the draft definition. The detail query matches NULL keys and hydrates through the QueryEngine. The embed host `spotId` stays as the identity key. `preview_report` requires `reports.author`. The seed re-run guard no longer uses the folder name.
- 2026-12-11: Phase P1 implemented (Implementation Status, P1 progress and as-built notes added).
- 2026-12-11: Phase P2a implemented (funnel chart, Stack by); unit tests green, TC-REPORTS-045 / 046 written, pending run.
- 2026-12-11: P1 and P2a integration specs run on the ephemeral env: TC-REPORTS-032, 036, 039, 041–046 pass (three test-side fixes in 043 / 044, no product changes). P1 marked Done.
- 2026-12-11: Phase P2b implemented (grouped Details, `subtotalsOnly`, exports and schedules with details); unit tests green, TC-REPORTS-047 / 048 written, pending run.
- 2026-12-11: Phase P3 implemented (dashboard settings dialog, resize fix and tile fit, embeds at the bottom, "Report dashboard" home widget); unit tests green, TC-REPORTS-049–052 written and seven existing specs updated (TC-REPORTS-038 pending), pending run.
- 2026-12-11: Phase P4a implemented (`reports.report_builder` agent; list / preview / create / update / dashboard tools behind the approval card); unit tests green, manual AI-chat check listed in QA notes.
- 2026-12-11: Phase P4b implemented (starter "Examples" folder with four reports and the Company Dashboard seeded by `seedExamples`); unit tests green, TC-REPORTS-053 written, pending run.
- 2026-12-11: Full reports integration run triaged (Implementation Status → Integration (full suite)). Test-side fixes only: TC-REPORTS-025 / 033 / 052 / 053 (via 012 / 013 / 014 / 026), and scheduler ticks sent by the tests (026 / 027 / 028 / 034 / 037 / 048).
