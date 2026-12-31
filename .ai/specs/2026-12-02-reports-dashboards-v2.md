# Reports: Dashboards v2

> **Status:** Implemented (2026-12-07). Phases 1-4 on PR #1. QA pass 2026-12-07: TC-REPORTS-001..023 pass on an ephemeral app (Postgres, queue workers); TC-REPORTS-005, -012 (API), -013 and -022 (UI) cover dashboards. 20 concurrent opens of an 8-tile dashboard over 1M rows: first tile p95 344 ms from cache, 1.34 s when every viewer bypasses the cache (As-built note 16). Run-as row visibility checked in the browser with a second user (TC-REPORTS-023). Spec 5 of the roadmap `.ai/specs/2026-12-02-reports-scale-and-salesforce-parity.md`. Depends on spec 3 (tiers, cache, materialisation). Extended QA 2026-12-08: TC-REPORTS-001..035 pass on an ephemeral app (178 in the full run, TC-REPORTS-028b's 6 against an app restarted with small limits and S3Mock); bugs found in the round were fixed on PR #1 with unit and integration tests.
> **Decisions applied:** D6 (add "run as specified user"), D7 (materialised tiles).

## TLDR

- Tiles run one by one through a per-tile endpoint with progressive loading, per-tile states and concurrency limits, instead of one request that waits for the slowest tile.
- New tile kinds: `metric` (value, target, thresholds, delta vs previous period), `gauge`, `text` (markdown), `record_list`.
- Dashboard filters with value pickers mapped to fields in each tile's dataset; drill-down from any tile to its report with the clicked values as filters.
- "As of", manual and auto refresh, breakpoint layouts for tablet and phone.
- Dashboard identity like Salesforce: **run as viewer** (default) or **run as specified user** (D6), optionally "let viewers with `reports.dashboard.view_as` choose the user".

## Overview

PR #1 has a 12-column `@dnd-kit` grid with move/resize, report-only tiles, dashboard parameters with per-tile bindings, and one `POST /dashboards/:id/run` that executes every tile through `Promise.all` without limits or timeouts. Tile ACL is fixed in spec 1.

## Problem Statement

- The slowest tile blocks the whole dashboard; N heavy tiles run in parallel per viewer.
- Only report tiles; no KPI with targets, no text.
- No dashboard filters with value lists, no drill-down with filters, no refresh policy or "as of".
- Mobile stacks tiles in insertion order.
- Teams cannot share one consistent view (for example a manager's pipeline) with members who individually see less.

## Proposed Solution

### 1. Per-tile execution

- `POST /api/reports/dashboards/:id/tiles/:tileId/run { params, filters }` runs one tile in the `interactive` tier on first paint and the `run` tier on refresh.
- The page renders the layout immediately, then requests visible tiles first (`IntersectionObserver`), at most 2 in flight per page (the server's per-user interactive slots).
- Per-tile states: loading skeleton, result, `too_heavy` ("Run in background"), `forbidden`, error with retry. Materialised tiles (spec 3) return in one read with `asOf`.
- The all-tiles endpoint stays for PDF and schedules only (concurrency 4, `async` tier).

### 2. Tile kinds

| Kind | Config | Execution |
|---|---|---|
| `report` | existing (`inline`, `summary`, `chart-only` become real render variants) | report run |
| `metric` | report + measure alias, label, target (number or parameter), thresholds `[{ upTo, tone }]`, comparison `previous_period | same_period_last_year | none` | one aggregate; comparison runs a second aggregate with the date filter shifted (the date filter must be a `date_range` parameter or filter) |
| `gauge` | report + measure, min, max, bands | one aggregate |
| `text` | markdown (sanitised, no HTML, links only http/https and internal) | none |
| `record_list` | dataset + filters + up to 5 columns + sort + limit (≤ 20), row links to record pages | flat list first page |

Tones use DS semantic status tokens (`success`, `warning`, `error`, `neutral`).

### 3. Dashboard filters

- Up to 5 filters per dashboard. Each filter: label, value source (`dataset.field` for distinct values, or a static list), selection mode (single, multi, date range), default.
- Per tile mapping: `filterId -> field` in the tile's dataset (for example "Owner" maps to `sales.orders.owner_user_id` and `customers.deals.owner_user_id`). Unmapped tiles ignore the filter and show an icon with a tooltip.
- Distinct values: `GET /api/reports/datasets/:id/values?field=&search=&limit=` (spec 2 aggregate with one dimension, limit ≤ 200, FK labels resolved).
- Filters coexist with dashboard parameters; filters are appended as AND conditions to each mapped tile's definition at run time.

### 4. Drill-down

- Clicking a bar, slice, point, table group or metric opens `/backend/reports/:reportId?drill=<base64 filters>&params=...`, which runs the report with the extra filters (not saved). Grouped and chart reports drill to the next grouping level or to the flat list of records (spec 7).

### 5. Refresh and "as of"

- Dashboard header: "As of <oldest tile asOf>", Refresh (all tiles, `run` tier), auto-refresh off / 5 / 15 / 60 min (minimum 5 min, paused when the tab is hidden).
- Each tile shows its own "as of" on hover.

### 6. Layout

- Keep the 12-column grid and `@dnd-kit` interactions.
- Store breakpoint layouts: `lg` (12 cols), `md` (6 cols), `sm` (1 col). When `md`/`sm` are not edited, derive them by reflowing in `(y, x)` order.
- Edit mode adds tile kind picker, duplicate tile, and keyboard move/resize (arrow keys) for accessibility.

### 7. Dashboard identity (D6)

| Mode | Who sees what | Who can set it |
|---|---|---|
| `viewer` (default) | Each viewer sees data per their own ACL | any editor |
| `specified_user` | Every viewer sees data as `runAsUserId` (feature set, row visibility and field ACL of that user) | `reports.dashboard.run_as` (admins by default) |
| `specified_user` + `allowViewAs` | Viewers with `reports.dashboard.view_as` may switch the running user to themselves or to users below them in the org tree | `reports.dashboard.run_as` |

Rules:
- The running user is evaluated **live**: if they lose access to a report, the tile shows `forbidden`.
- Setting `runAsUserId` requires that the setter can view every tile report and that the run-as user is active in the same tenant/org.
- Viewer access to the dashboard itself still follows folder ACL; run-as only changes whose data the tiles show.
- Field ACL: fields hidden from the run-as user are hidden; fields visible to the run-as user but hidden from the viewer are **still hidden** from the viewer (field ACL is the intersection of the run-as user and the viewer). This prevents a dashboard from becoming a PII bypass.
- Drill-down from a `specified_user` dashboard opens the report as the **viewer** (Salesforce behaviour), with a notice that numbers may differ.
- Every change of mode or run-as user is audited (`reports.dashboard.run_as_changed` event, audit log entry).
- Materialisation (spec 3) of a `specified_user` dashboard is computed once for that user and shared by all viewers.
- Limit `OM_REPORTS_RUN_AS_DASHBOARDS_PER_TENANT` (default 50).

## Data Models

### ReportDashboard (`reports_dashboards`), changed
- `layout_json`: tiles gain `kind` and kind config; `breakpoints` `{ md?: TileLayout[], sm?: TileLayout[] }`.
- `filters_json` jsonb: dashboard filters and per-tile mappings.
- `run_as_mode` text not null default `'viewer'`, `run_as_user_id` uuid null, `allow_view_as` boolean default false.
- `refresh_interval_minutes` int null.
- `last_executed_at` written without bumping `updated_at` (spec 1).

## API Contracts

| Method & path | Change |
|---|---|
| `POST /api/reports/dashboards/:id/tiles/:tileId/run` | new; `{ params, filters, viewAsUserId? }`; per-tile result with `asOf`, `materialized`, `status` |
| `POST /api/reports/dashboards/:id/run` | embeds, PDF and schedules; concurrency 4; per-tile `status`; `runAs` in the response; body takes `filters` and `viewAsUserId` like the per-tile run (As-built note 20) |
| `GET /api/reports/datasets/:id/values` | new; distinct values for filters |
| `PUT /api/reports/dashboards/:id` | validates tile kinds, filters, run-as rules |
| `GET /api/reports/dashboards/:id/run-as` | new; current identity (`mode`, `runAsUserId`, `runAsUserName`, `allowViewAs`) |
| `PUT /api/reports/dashboards/:id/run-as` | new; `reports.dashboard.run_as`; audited |
| `POST /api/reports/reports/:id/run` | gains `drill` (≤ 10 AND filters, not saved, never cached) |

AI/MCP tools: `reports.run_dashboard_tile`, `reports.list_dashboards`, `reports.export_dashboard` (As-built note 22).

## ACL

- New features: `reports.dashboard.run_as` (set running user), `reports.dashboard.view_as` (switch running user when allowed).

## Events

- `reports.dashboard.run_as_changed` (persistent, audited).

## i18n

New keys `reports.dashboard.tile.kind.*`, `reports.dashboard.filters.*`, `reports.dashboard.runAs.*`, `reports.dashboard.refresh.*`, `reports.dashboard.asOf` in all locales.

## Implementation Plan

### Phase 1: Execution
1. Per-tile endpoint + progressive loading + per-tile states + concurrency.
2. Real render variants for `summary` / `chart-only`; mobile order fix.

### Phase 2: Tile kinds
1. `metric` with thresholds and comparison; `gauge`; `text`; `record_list`.

### Phase 3: Filters and drill-down
1. Filter model + mapping UI + values endpoint.
2. Drill-down links from charts, tables and metrics.

### Phase 4: Refresh, layout, identity
1. "As of", refresh, auto-refresh.
2. Breakpoint layouts + keyboard move/resize.
3. Run-as modes, field ACL intersection, audit event, materialisation for run-as dashboards.

### Testing Strategy
- Unit: layout reflow, threshold tone resolution, period shift maths, filter-to-definition merge, run-as permission rules, field ACL intersection.
- Integration: tiles load progressively with one slow tile; run-as dashboard shows the run-as user's rows to a viewer but hides fields the viewer cannot see; drill-down runs as viewer; filters with values.

## Risks & Impact Review

#### Run-as dashboard exposes data beyond the viewer's access
- **Scenario:** a manager's dashboard is shared with a team; members see aggregated data of colleagues.
- **Severity:** High (intended capability, but must be deliberate)
- **Affected area:** row-level visibility
- **Mitigation:** dedicated feature, admins only by default, audit on every change, field ACL intersection, drill-down as viewer, UI banner "Data shown as <user>".
- **Residual risk:** an admin shares too broadly; visible in audit log.

#### Tile fan-out
- **Severity:** Medium
- **Mitigation:** 3 in flight per page, tenant semaphore (spec 3), materialisation for heavy dashboards.

## Implementation Status

| Phase | Item | Status | Where |
|---|---|---|---|
| 1 | Per-tile endpoint, one shared tile runner that never throws (per-tile `status` `ok`/`too_heavy`/`forbidden`/`error`) | Done | `api/dashboards/[id]/tiles/[tileId]/run/route.ts`, `lib/dashboard-tile-run.ts`, `lib/dashboard-request.ts` |
| 1 | Progressive loading: ≤ 2 in flight, visible tiles first (`IntersectionObserver`), `interactive` on first paint, `run` + cache bypass on Refresh, retry, debounced re-run on parameter/filter change | Done | `lib/tile-queue.ts`, `backend/reports/dashboards/[id]/useDashboardTiles.ts` |
| 1 | All-tiles endpoint on the shared runner, concurrency 4 | Done | `api/dashboards/[id]/run/route.ts` |
| 1 | Real `summary` (table, ≤ 10 rows) / `chart-only` (no header) variants; mobile order by reflow | Done | `backend/reports/dashboards/[id]/page.tsx`, `lib/dashboard-layout.ts` |
| 2 | `metric` (target number/parameter, thresholds, previous period / same period last year), `gauge` (SVG, bands), `text` (safe markdown), `record_list` (≤ 5 columns, ≤ 20 rows, record links) | Done | `lib/dashboard-tiles.ts`, `lib/markdown.ts`, `backend/reports/dashboards/[id]/TileKinds.tsx`, `TileSettingsDialog.tsx`, `data/validators.ts` |
| 2 | Non-report tiles in the dashboard PDF | Done | `lib/export-job.ts` |
| 3 | Filters (≤ 5; field or static source; single / multi / date range; defaults), per-tile mappings, ignored-filter icon | Done | `lib/dashboard-filters.ts`, `DashboardFiltersBar.tsx`, `DashboardSettingsPanel.tsx` |
| 3 | `GET /datasets/:id/values` | Done | `api/datasets/[id]/values/route.ts`, `lib/dataset-values.ts` |
| 3 | Drill-down from table groups, cartesian chart points and metrics; report page runs `drill` with a notice | Done | `lib/drill.ts`, `widgets/ReportChart.tsx`, `ReportResultView.tsx`, `api/reports/[id]/run/route.ts`, `backend/reports/[id]/page.tsx` |
| 4 | "As of" (header = oldest tile, tile on hover), Refresh, auto-refresh 5/15/60 paused when hidden | Done | `useDashboardTiles.ts`, `page.tsx` |
| 4 | Breakpoint layouts `lg`/`md`/`sm` (stored when edited, reflow otherwise), layout switcher + reset, kind picker, duplicate tile, keyboard move/resize | Done | `lib/dashboard-layout.ts`, `DashboardGrid.tsx`, `grid.ts`, `page.tsx` |
| 4 | Run-as modes, view-as, live running-user check, field ACL intersection, setter rules, tenant limit, audit + `reports.dashboard.run_as_changed`, banner | Done | `lib/dashboard-run-as.ts`, `commands/dashboard.ts`, `api/dashboards/[id]/run-as/route.ts`, `events.ts`, `acl.ts`, `setup.ts` |
| 4 | Migration (`filters_json`, `run_as_mode`, `run_as_user_id`, `allow_view_as`, `refresh_interval_minutes`) | Done | `migrations/Migration20261206120000.ts` + snapshot |
| — | AI tools `reports.list_dashboards`, `reports.run_dashboard_tile` | Done | `ai-tools.ts` |
| — | i18n (en/de/es/ko/pl) | Done | `i18n/*.json` |
| — | Unit tests | Done | `__tests__/dashboards-v2-lib.test.ts`, `dashboard-tile-run.test.ts`, `validators.test.ts`, `ai-tools.test.ts`, `dashboard-view.test.tsx`, `embed-card-run.test.tsx` |
| - | Integration test `TC-REPORTS-005` (per-tile runs, filters, values, drill, run-as API) | Done: passes (QA run 2026-12-07) | `__integration__/TC-REPORTS-005.spec.ts` |
| - | Browser checks: dashboard create and tile add (TC-REPORTS-022), progressive load under 20 concurrent viewers (HTTP bench, As-built note 16) | Done (2026-12-07); builder layout, tile kinds, filters and breakpoints in TC-REPORTS-024 (2026-12-08) | |
| - | Run-as row visibility checked in a browser with a second user | Done (2026-12-07): TC-REPORTS-023 | employee sees own time entries in viewer mode, the admin's under run-as; run-as does not open a dataset the viewer may not see |

## As-built notes

Deviations from the design above, and choices made where the spec was open:

1. **The all-tiles endpoint runs on the `run` tier, not `async`.** `runInTier` has no async tier; a tile over budget answers `too_heavy`. The endpoint also stays the embed host's data source (record-page embeds of dashboards), not only PDF and schedules.
2. **A `too_heavy` tile shows the shared "too heavy" notice** with the row estimate and a link to the report; there is no per-tile "Run in background" button (the report page has it).
3. **Materialised results are read only when no dashboard filter narrows the tile**, because materialisations are computed for the report's own filters. For `specified_user` dashboards the materialisation is read with the running user's visibility fingerprint, so one result is shared by all viewers whenever it matches that user (D7). Metric and gauge tiles always run their single aggregate (cached).
4. **Metric comparison** binds parameters first, then shifts every bound date range (`between` literal or `gte` + `lte` pair). Whole calendar months shift by their month count (Q2 → Q1, March → February); other ranges shift by their own duration; "same period last year" keeps month ends (29 Feb → 28 Feb). Without a date range the tile shows "comparison needs a date range" (`comparisonAvailable: false`).
5. **Dashboard filters** are validated by zod (≤ 5, unique ids, mappings only to declared filters). Mappings pointing at a field the tile's dataset does not have are reported as ignored instead of failing. A `date_range` filter needs no value source; the editor stores it with a placeholder static source. The filter bar offers the date range tokens; a custom `{ from, to }` range is accepted by the API (and AI tool) but has no picker yet.
6. **Distinct values** need `reports.view`; they run in the `interactive` tier, refuse date, JSON and encrypted fields, search text fields in SQL and other kinds (FK labels) by label after the aggregate, and enforce the viewer's field ACL.
7. **Drill-down** adds `drill` (≤ 10 filters, ops `eq`/`in`/`is_null`/`gte`/`lte`) to the report run; drilled runs are never cached, materialised or escalated (over budget answers `too_heavy`), and "Count all" is hidden while drilled. The drill carries the tile's dashboard filters and parameters. Pie and donut charts do not drill (no point click handler in the chart component); drilling to the next grouping level or to the flat record list stays with spec 7. Drill-down always runs as the viewer; from a `specified_user` dashboard the report page shows a notice that numbers may differ.
8. **Record links** come from a new optional `Dataset.recordHref` (`{id}` template), set for `sales.orders`, `sales.quotes`, `customers.deals` and `catalog.products` (an additive DSL change). Record lists add the `id` column only when the dataset has a link.
9. **View-as "below in the org tree"** means the target user's home organization is in the viewer's organization subtree (`descendantIds`); viewing as yourself is always allowed. The view-as picker lists principals from `/api/reports/share-principals?scope=subtree` (users of the active organization and the organizations below it); the server enforces the rule, and the live candidate check accepts a view-as target whose home organization is below the dashboard's (QA DASH-02). The run-as user picker uses the organization-only list: a run-as user must belong to the dashboard's organization.
10. **Running-user validity is checked live** on every tile run: a deleted user or a user moved to another tenant/organization answers `409 run_as_user_invalid`, and the tiles show the error until an admin changes the identity.
11. **`reports.dashboard.run_as` and `reports.dashboard.view_as` are granted to `admin` only** by default. Existing tenants need `yarn mercato auth sync-role-acls`. Switching a dashboard back to `viewer` also needs `reports.dashboard.run_as`.
12. **The dashboard PDF runs as the dashboard identity** (superseded on 2026-12-08, see note 21). Until then it ran as the exporting user.
13. **Breakpoints in the editor:** the layout switcher (Desktop / Tablet / Phone) narrows the canvas to preview `md` / `sm`. Moving a tile there stores that breakpoint's layout; "Reset to automatic layout" removes it. Tiles added after a breakpoint was edited are appended by reflow below the edited ones.
14. **Keyboard:** a focused tile moves with the arrow keys and resizes with Shift + arrows (one cell per press, clamped to the grid).
15. **Tile concurrency (QA PERF-06):** the page sends at most 2 tile requests (matching `OM_REPORTS_USER_INTERACTIVE_CONCURRENCY`, default 2), not 3. A result-cache hit answers before the concurrency slot and the `EXPLAIN` guard are taken. A busy server answers the tile with 429 `reports_busy` and `Retry-After`; the tile queue backs off (growing, jittered, max 8 s, 4 retries) instead of rendering an error. Datasets without per-user row rules (sales, catalog, wms, customers entities and deals) declare `rowScope: 'organization'`, so viewers with the same features share one cached result; a registered `*.querying` subscriber turns the scope back to per user.

16. **Concurrency benchmark (2026-12-07).** 20 viewers open an 8-tile dashboard over 1M orders at once, each with 2 tiles in flight and 429 back-off, as the page does (host and data as in spec 3 As-built note 17). Warm cache: first tile p95 344 ms, all tiles p95 1.4 s, at most 2 active DB connections. Every viewer pressing Refresh at once: first tile p95 1.34 s, all tiles p95 3.6 s, at most 3 active DB connections, no failed tile and no 429. Run-as needs the dataset to be visible to both the running user and the viewer (`loadTileDataset`), like the field ACL intersection: a viewer without a dataset's feature keeps "no access" under run-as (TC-REPORTS-023). Concurrent identical tile runs share one computation (spec 3 As-built notes 18 and 19); before that the refresh case had a first-tile p95 of 12.8 s.

17. **Dashboard list pages in SQL (QA 2026-12-08).** `GET /api/reports/dashboards` filters `folder_id in` the folders the user may view (`lib/visible-folders.ts`) and pages with `findAndCount` (`updated_at desc, id desc`). Before, it loaded every dashboard of the organization and filtered and paged in memory. Reports list the same way.

18. **Dashboard list: Folder column and Move (QA 2026-12-08).** The list shows each dashboard's folder by name and, for dashboards the user may edit, a "Move…" row action. The dialog offers only folders the user may edit, never the current one, and saves with `PUT /api/reports/dashboards { id, folderId }` (the destination folder's edit right is checked by the command; undoable). The dashboard page has an "Export PDF" button in view mode (exports spec As-built note 20).

19. **Chart drill sends the stored value (QA 2026-12-08).** A chart point click read the x value from the displayed data, which holds the formatted label (FK name, dictionary label, date). Once enum values showed their dictionary label, clicking the "In progress" bar drilled on `status = 'In progress'` and matched nothing. `chartDrillValue` (`widgets/ReportChart.tsx`) reads the value at the same index from the raw plan. Covered by TC-REPORTS-038 and `chart-presentation.test.tsx`.

20. **The all-tiles run takes filters and view-as (QA 2026-12-08).** `dashboardRunSchema` had neither `filters` nor `viewAsUserId`, so zod stripped them and `POST /api/reports/dashboards/:id/run` (embeds, scripts) ran every tile unfiltered and as the dashboard's own identity, although `prepareDashboardRun` accepts both. The schema now matches `dashboardTileRunSchema` on these two fields and the route's openApi documents the request body. Covered by `dashboard-run-route.test.ts`.

21. **Dashboard PDF runs as the dashboard identity (QA 2026-12-08).** The identity resolution is split out of the route prologue: `resolveDashboardRunIdentity` (`lib/dashboard-request.ts`) returns `{ ok: true, identity, runAccess } | { ok: false, code }` (`run_as_user_missing`, `view_as_forbidden`, `run_as_user_invalid`), and the routes keep their HTTP mapping (403 / 409) through `dashboardIdentityErrorResponse`. The export job resolves it live after the folder check, with the requester's view-as selection (`viewAsUserId` on the export body and job payload; the dashboard page sends its current "View as" choice). Report tiles load and check the report as the running user, need the dataset visible to both identities and pass `assertViewerFieldAcl` before the rows are read as the running user; metric, gauge and record-list tiles run with `runAccess` and the requester as `viewerAccess`, as on screen. A report's name heads its tile only when the requester may run the report too. An identity that does not resolve fails the export with that code (the export route answers it up front with the same 403 / 409). The PDF adds a "Run as" criterion with the running user's name (else email) when it is not the requester. The file's meta carries `runAs: { viewAsUserId }`; the download re-resolves the identity live and checks each rendered tile report as the running user with the requester's dataset visibility and field ACL intersected (`canDownloadExecutionFile`, which now takes the container). Covered by `dashboard-pdf-identity.test.ts`.

22. **AI tool `reports.export_dashboard` (QA 2026-12-08).** Mirrors `reports.export_report`: `dashboardId`, optional `params`, `filters`, `viewAsUserId`, `timeZone`; calls `POST /api/reports/dashboards/:id/export` with `format: 'pdf'` through the API operation runner, needs `reports.view` + `reports.export`, and returns the execution id with a hint to poll `reports.get_execution`. No agent allowlist lists report tools, so nothing else needed the name.

## Changelog

### 2026-12-02
- Draft created (decisions D6, D7).

### 2026-12-03
- Phases 1–4 implemented on PR #1 (per-tile execution and progressive loading, metric/gauge/text/record-list tiles, dashboard filters and values endpoint, drill-down, as-of and refresh, breakpoint layouts and keyboard editing, run-as / view-as identity, AI tools). Unit tests added; `TC-REPORTS-005` written. Status: In progress until the integration test and UI QA run against a live app.

### 2026-12-07
- QA pass: TC-REPORTS-001..022 pass on an ephemeral app; TC-REPORTS-022 adds the dashboard, schedule, snapshot and embed forms in the browser.
- Concurrency benchmark recorded (As-built note 16).
- TC-REPORTS-023: run-as with a second user in the browser. The auto-refresh and run-as selects in the dashboard settings got accessible names.

### 2026-12-08
- Extended QA: TC-REPORTS-024 (dashboard builder UI, 8 tests) passes; dashboard list pages in SQL (As-built note 17).
- Dashboard list: Folder column and Move… (As-built note 18); Export PDF button on the dashboard page. Covered by TC-REPORTS-040.
- Chart drill sends the stored x value, not its label (As-built note 19).
- QA 2026-12-08: the all-tiles run keeps `filters` and `viewAsUserId` (As-built note 20); the dashboard PDF runs as the dashboard identity with the requester's field ACL intersected and the download re-checks it (note 21, replaces note 12); AI tool `reports.export_dashboard` (note 22).
