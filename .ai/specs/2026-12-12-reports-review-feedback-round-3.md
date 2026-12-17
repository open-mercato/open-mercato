# Reports: Review Feedback Round 3 (fresh Run, enum labels, seed tiles, band editor)

> **Status:** Implemented, 2026-12-12 (uncommitted; see Implementation Status).
> **Source:** reviewer feedback document "261207 Reports module feedback" (9 points with screenshots), recorded against `feat/reports-feedback-round-2`.
> **Applies to:** `packages/core/src/modules/reports/` (paths below are relative to it unless prefixed). The reports module is not on `main` yet, so its own files, the reports DSL (`packages/shared/src/modules/reports/dsl.ts`) and the host `reports.ts` files added on this branch can change without a deprecation bridge.
> **Related specs:** `2026-12-11-reports-review-feedback-round-2.md` (previous round: D-4 defined enum order, D-9 home widget, D-11 seed, D-12 core boundary), `2026-12-02-reports-dashboards-v2.md` (metric and gauge tiles), `2026-12-02-reports-execution-tiers-and-preview.md` (result cache, materialisation).

## TLDR

The reviewer sent nine points, and the maintainer added a tenth. Six are fixed in the reports module and ship as **one PR**:

1. **Run returns fresh data (#2).** The report page's Run button bypasses the result cache.
2. **Enum labels (#3).** Sales statuses show their dictionary labels (`In fulfillment`, not `in_fulfillment`), through a new `dictionary` form of `labelSource` / `orderSource`. A value with no label anywhere is shown humanized.
3. **Computed fields at the bottom of the field palette (#4).**
4. **Company Dashboard seeds a gauge and a metric (#5):** order bookings against a target (about 45%) and sales qualified leads.
5. **Band editor (#6):** bands read in ascending order as ranges, with a colour bar preview.
6. **Collapsible dashboard edit panel (#10, added by the maintainer):** the "Add tile" panel in dashboard edit mode collapses to a rail, as the report builder's field panel does.

The other four need no change here. #1 is a local `.env` setting. #7 is the platform convention. #8 and #9 are upstream `DashboardScreen` issues; the reviewer asked to leave them (see Out of Scope).

## Overview

The reviewer ran the round-2 build against the demo data: the seeded Company Dashboard, the "Weekly orders by status" chart, a gauge tile and the home-page report widgets. Every point was checked against the code on 2026-12-12. The triage:

| # | Point | Verdict | Where |
|---|-------|---------|-------|
| 1 | "Runtime degraded" banner: the `search` fulltext index failed for `example:todo` with "Authorization header is missing" | Not a code bug. `apps/mercato/.env` sets `MEILISEARCH_HOST` but no `MEILISEARCH_API_KEY`, while the Meilisearch container runs with `MEILISEARCH_MASTER_KEY` (root `.env`), so it refuses unauthenticated index calls. Fix locally: set `MEILISEARCH_API_KEY` in `apps/mercato/.env` to the master key | Local env, no change |
| 2 | Report still shows `in_fulfillment` after the order became `approved` and Run was clicked | Real. See Problem Statement | Module |
| 3 | Legend shows raw enum values | Real. See Problem Statement | Module, DSL, `sales/reports.ts` |
| 4 | Computed fields above dataset fields | Real | Module |
| 5 | Seeded dashboard lacks a gauge and a metric | Real | Module |
| 6 | Gauge bands are hard to define | Real | Module |
| 7 | Home-page report widget settings have no Save button | Platform convention: every home widget saves on each change, and ✕ closes the panel (customers and dashboards widgets do the same). Kept as is (D-6) | No change |
| 8 | `PATCH /api/dashboards/layout/{itemId}` 404 after adding a widget | Upstream race in `packages/ui/src/backend/dashboard/DashboardScreen.tsx`: the layout `PUT` that stores a new widget is queued on `saveQueueRef`, but `patchWidgetSettings` (`:265`) is not. Picking a report right after adding sends the `PATCH` first, and the route answers "Layout item not found" (`dashboards/api/layout/[itemId]/route.ts:101`). The `failed to pipe response` trace in the same log is the SSE stream (`/api/events/stream`) cancelled on navigation, unrelated | Upstream, out of scope (D-7) |
| 9 | Cannot place several report widgets on the home page | Upstream: `DashboardScreen.availableWidgets` (`:192`) hides every widget id already in the layout, so each widget can be placed once | Upstream, out of scope (D-7) |
| 10 | Dashboard edit left panel could be collapsible, like the report builder's field panel (added by the maintainer on 2026-12-12) | Real. The panel is always 1 of 4 columns in edit mode | Module |

## Decisions

| ID | Question | Decision |
|----|----------|----------|
| D-1 | #2 Run and the cache | The Run and "Run in background" buttons send `refresh: true`. Opening the report, drill-down, load-more, the auto-preview, dashboards (auto-refresh), embeds and home widgets keep reading the cache. `refresh` also skips the materialisation read, as it already does on the dashboard page. |
| D-2 | #3 labels for dictionary-backed enums | The DSL gains `{ kind: 'dictionary', dictionaryKey }` for `labelSource` and `orderSource`. It resolves the `dictionaries` module's dictionary by key in the run's scope. Sales status fields declare it, which also gives them their defined order. |
| D-3 | #3 fallback | An enum value with no label from any source is shown humanized when it is lower snake case (`in_fulfillment` → `In fulfillment`). Applies to tables, charts, PDF and CSV / XLSX exports (they already use labels); JSON export keeps raw values. |
| D-4 | #5 gauge | Summary report "Orders booked, last 30 days" (sum of `grand_total_net_amount`). The gauge `max` is the target, computed at seed time as the seeded value ÷ 0.45 rounded up to two significant digits, so the needle starts near 45%. If the value is 0, the fallback is a fixed 10 000. Bands: up to ⅓ of the target is `error`, up to ⅔ `warning`, then `success`. |
| D-5 | #5 metric | Summary report "Sales qualified leads": count of deals whose `pipeline_stage` is `sales_qualified_lead`. Metric tile, no comparison. |
| D-6 | #7 Save button | Keep the platform convention: no change. |
| D-7 | #8, #9 | Out of scope for this spec and PR. They stay documented under Out of Scope, with no upstream issue or PR filed from this work. |
| D-8 | Scope | One spec, one PR. The six fixes (#2–#6, #10) are independent, small and all in the reports module. |

## Problem Statement

| # | Today (verified 2026-12-12) |
|---|------------------------------|
| 2 | `buildRunRequestBody` (`backend/reports/[id]/components/authoring-helpers.ts:580`) never sets `refresh`, so `executeRun` (`backend/reports/[id]/page.tsx:1088`) reads the result cache (`lib/result-cache.ts:156`). The dashboard page sends `refresh: true` on manual refresh (`backend/reports/dashboards/[id]/useDashboardTiles.ts:112`). The data-change subscriber (`subscribers/data-change-invalidate.ts`) is meant to drop the entry anyway, but it is debounced 30 s per tenant and dataset set (leading + trailing). A second order event inside the window delays the invalidation by up to 30 s. |
| 3 | `sales/reports.ts` declares `status`, `fulfillment_status`, `payment_status` (orders), and the order line, quote, quote line, invoice, payment and shipment `status` fields as `kind: 'enum'` with no `labelSource` or `options`. Sales statuses are entries of the shared `dictionaries` module (`Dictionary.key = 'sales.order_status'`, see `sales/lib/dictionaries.ts`). `labelSource.where` filters columns of the label entity only, and an entry row carries `dictionary_id`, which differs per tenant, not the key. `enumLabel` (`lib/format.ts:193`) therefore falls back to the raw value. The chart pipeline already names "Stack by" series with `formatValue` (`lib/chart-spec.ts:589`), so labels appear once they resolve. |
| 4 | `<ComputedPaletteSection>` renders above the dataset field list (`backend/reports/[id]/page.tsx:2079`). |
| 5 | `lib/seed-examples.ts` seeds four report tiles in a 2 × 2 grid. The `metric` and `gauge` tile kinds exist (`data/validators.ts:799`). |
| 10 | In edit mode the dashboard page (`backend/reports/dashboards/[id]/page.tsx:958`) uses `grid lg:grid-cols-4`. The "Add tile" `<aside>` takes one column and cannot be hidden, so the grid being arranged gets only ¾ of the width. The report builder already has the pattern: `fieldsCollapsed` state persisted in `localStorage` (`om:reports:builder:fields-sidebar`, `backend/reports/[id]/page.tsx:720`), a `PanelLeftClose` button in the panel header, and a `CollapsedFieldsRail` with a `PanelLeftOpen` button (`:2176`). |
| 6 | `ThresholdEditor` (`backend/reports/dashboards/[id]/TileSettingsDialog.tsx:65`) lists bands in the order they were added. Each row has an "Up to" input whose empty value means "and above", so a typical setup reads 20 (empty) → 3 → 1 top-down while the preview under it reads 0 → 1 → 3 → 20. Nothing shows where a band starts. The same editor serves metric thresholds (no bounds). |

## Proposed Solution

### #2 Run returns fresh data (D-1)

- `buildRunRequestBody` gains `refresh?: boolean` and writes `refresh: true` when set.
- `executeRun(mode, { refresh })`: `handleRun` and `handleRunInBackground` pass `refresh: true`. The auto-run on open (`page.tsx:1297`) and drill (`page.tsx:1290`) do not.
- No server change. `POST /api/reports/reports/{id}/run` already accepts `refresh` (`data/validators.ts:720`): it skips the cache read, still stores the fresh result, and skips the materialisation read (`api/reports/[id]/run/route.ts:138`).
- The fresh result replaces the cached entry, so a reload or another viewer afterwards sees it too.
- The debounce window stays. It bounds invalidation cost on bulk imports, and an explicit Run now bypasses it. This is documented in the module README.

### #3 Enum labels from dictionaries (D-2, D-3)

**DSL** (`packages/shared/src/modules/reports/dsl.ts`):
- `DatasetEnumField.labelSource` becomes a union. The existing shape (no `kind`) keeps its meaning. The new member is `{ kind: 'dictionary'; dictionaryKey: string }`.
- `EnumOrderSource` gains `{ kind: 'dictionary'; dictionaryKey: string }`. The order is entry `position`, then `label`.
- A dictionary source names the `dictionaries` module's entities, not its classes. The reports module reads them through the QueryEngine (`dictionaries:dictionary`, `dictionaries:dictionary_entry`) and never imports the dictionaries module, so no cross-module ORM link is added.

**Resolution** (one shared helper, `lib/dictionary-source.ts`):
1. `queryEngine.query('dictionaries:dictionary', { filters: [{ field: 'key', op: 'eq', value }], fields: ['id'] })` in the run's tenant and organization. This is the same scope and `extensions.userFeatures` as the existing label lookups.
2. `queryEngine.query('dictionaries:dictionary_entry', { filters: [dictionary_id eq id, value in values], fields: ['value', 'label', 'position'] })`. Labels are bounded by `LOOKUP_PAGE_SIZE`, the same as today. The order read pages like `readOrderedColumn` in `lib/enum-order.ts`.
3. Results are memoised per run (key: dictionary key), so a report that both labels and orders a field reads the dictionary once. There is no cross-request cache, as in `lib/enum-order.ts` today.
- `lib/fk-labels.ts` `resolveEnumLabels` and `lib/enum-order.ts` `resolveEnumOrders` branch on `kind === 'dictionary'`.
- `dictionaries` is listed before `reports` in `apps/mercato/src/modules.ts` and sales seeds its statuses into it, so the module is present wherever sales datasets exist. A lookup can still fail (the viewer's features, a missing dictionary in a customised tenant, a query error). Then labels fall back (D-3) and order falls back to `options` / none, per the existing "labels are cosmetic, never throw" contract.

**Invalidation:** `lib/data-invalidation.ts` `enumOrderEntities` (renamed `enumSourceEntities`) adds `dictionaries:dictionary_entry` for fields with a dictionary label or order source. `dictionaries.entry.updated` already matches it (`entry` is a suffix of `dictionary_entry`), so an entry edit through the dictionaries module's own commands drops cached results of sales datasets. As built: sales manages its statuses through `registerDictionaryEntryCommands` (`dictionaries/commands/factory.ts`), which emits no events, so renaming a sales status label does not invalidate. The cached result keeps the old label until the result cache TTL (5 min) or the next Run (D-1). Making the factory emit events is a `dictionaries` module change, out of scope here. The event carries no dictionary key, so an edit to any dictionary's entries also drops them. That over-matches but is never stale: dictionary edits are rare admin actions, and the existing 30 s debounce caps the cost.

**Sales declarations** (`sales/reports.ts`, branch-added):

| Dataset field | `dictionaryKey` |
|---------------|-----------------|
| `sales.orders.status`, `sales.quotes.status`, `sales.invoices.status` | `sales.order_status` |
| `sales.orders.fulfillment_status` | `sales.order_status` (as built, see below) |
| `sales.shipments.status` | `sales.shipment_status` |
| `sales.orders.payment_status`, `sales.payments.status` | `sales.payment_status` |
| `sales.order_lines.status`, `sales.quote_lines.status` | `sales.order_line_status` |

As built (step 2.4 check against the sales module):
- `fulfillment_status` uses `sales.order_status`, not `sales.shipment_status`. The sales UI has no fulfillment-status picker, and the only writer (the sales example seed) writes `in_fulfillment` / `fulfilled` / `pending`, which exist only in `sales.order_status`.
- Invoices have no status dictionary or UI of their own, so `sales.order_status` stays.
- The seeded order `payment_status` values (`partial`, `unpaid`, `paid`) are in no dictionary, so they show humanized (D-3).

Each field gets both `labelSource` and `orderSource`. Step 2.4 checks every mapping against what the sales UI uses for that column (`sales/lib/statusHelpers.ts`, the document pages). A field that the sales UI resolves differently gets that dictionary, or no source if it uses none.

**Fallback** (`lib/format.ts`): `enumLabel` returns `humanizeEnumValue(raw)` instead of `raw` when no label is found. `humanizeEnumValue` changes only values matching `^[a-z][a-z0-9]*(_[a-z0-9]+)*$`: it replaces `_` with a space and upper-cases the first letter. `USD`, `PL-01` and mixed-case values pass through unchanged. Sorting, filters, drill and the JSON export keep using raw values.

### #4 Computed fields at the bottom

- In the field sidebar (`page.tsx`), `<ComputedPaletteSection query={query} />` moves after the dataset field list and the "hidden by ACL" note.
- The section stays outside the scrolling list (`max-h-[70vh]`), so it stays visible. Its "+ Bucket" / "+ Formula" buttons are unchanged.
- Boy Scout: the touched list keeps `max-h-[70vh]`; there is no DS equivalent (viewport units are not on the spacing scale), so it is listed as an accepted exception in the compliance report.

### #5 Gauge and metric on the Company Dashboard (D-4, D-5)

New example reports (keys added to `ExampleReportKey`):

| Key | Dataset | Definition |
|-----|---------|------------|
| `ordersBooked` | `sales.orders` | `summary`; measure `sum(grand_total_net_amount)` aliased "Booked (net)"; filter `relative_date` `placed_at` `within` `today` −30 `day` |
| `salesQualifiedLeads` | `customers.deals` | `summary`; measure `count(id)` aliased "Sales qualified leads"; filter `literal` `pipeline_stage` `eq` `sales_qualified_lead` |

Tile layout (`buildExampleDashboardLayout`, grid 12 columns, row height 80):

| Tile | Kind | x, y, w, h | Config |
|------|------|------------|--------|
| `tile_1` | `metric` → `salesQualifiedLeads` | 0, 0, 6, 3 | `measure` = alias, `comparison: 'none'` |
| `tile_2` | `gauge` → `ordersBooked` | 6, 0, 6, 3 | `min: 0`, `max` = target, `bands` per D-4 |
| `tile_3`–`tile_6` | `report` (`inline`) | the existing 2 × 2 grid, shifted down by 3 rows | unchanged |

**Target at seed time:**
- After creating `ordersBooked`, `seedReportExamples` runs it once through `executeReport` (`lib/execute.ts:889`), as the seed owner and in the seed scope, the same path the AI run tool uses.
- `target = roundUpTo2SignificantDigits(value / 0.45)`. For example, 18 734 → 41 631 → 42 000.
- If the run fails or returns 0, the target is `10000`.
- Step 3.2 confirms that this run sees the orders the sales `seedExamples` wrote earlier in the same `mercato init`. Those orders are dated 2 to 6 days back, inside the 30-day window. If the reports seed reads through a fork that misses them, it flushes or re-forks before the run. TC-REPORTS-053 asserts the seeded gauge `max` is not the 10 000 fallback when demo orders exist, so a silent fallback cannot pass.
- The run happens once, at seed. The gauge does not follow later data; that is expected of demo content, and the tile settings show the target so it can be edited.
- The `reports` module is listed after `sales` and `customers` in `apps/mercato/src/modules.ts`, so their examples exist when the reports seed runs.

**Partial content:** a tile is added only for a report that was created (a dataset may be hidden from the owner). The `report` tiles keep their relative 2 × 2 placement, starting at `y = 3` if either small tile exists, else at `y = 0`.

i18n: `reports.examples.ordersBooked.{name,description}`, `reports.examples.salesQualifiedLeads.{name,description}`, `reports.examples.measures.{bookedNet,salesQualifiedLeads}` in every locale the module ships.

### #6 Band editor

The stored shape stays `{ upTo: number | null; tone }[]`, so tiles keep their data and the renderers, `thresholdRanges` and validators do not change. `ThresholdEditor` is rewritten, and `TileSettingsDialog` changes in one place: the editor reports validity through a new `onValidityChange(valid: boolean)` prop, and the dialog disables Save while the metric thresholds or gauge bands are invalid.

- **Rows in ascending order, as ranges.** Each row reads `From {start}` (read-only: the previous row's end, the gauge `min`, or "lowest" for a metric) · `to [input]` · tone select · remove. The last row's end is read-only "{max}" for a gauge, or "and above" for a metric, and is stored as `upTo: null`.
- **Stable while typing.** Rows re-sort when an input loses focus, not on each keystroke. An end that is not above its start, or (gauge) not below `max`, shows an inline error under the input (`text-status-error-text`). Save is disabled until it is fixed.
- **Add band.** It splits the widest bounded range at its midpoint, or appends `previous + 1` for an unbounded metric. The new band's tone is `warning`. At most 10, as today. With no bands yet: a gauge gets two bands split at the midpoint of `min`–`max` (`warning`, then `success`); a metric gets one band `{ upTo: null, tone: 'success' }`.
- **Changing gauge `min` / `max` after bands exist.** Bands are never dropped or moved automatically. An end that falls outside the new range shows the inline error until the user fixes or removes it.
- **Legacy data.** When the editor opens, a final band stored with a numeric `upTo` equal to `max` is shown as the read-only last row and saved as `upTo: null`. `thresholdRanges` already renders both forms the same.
- **Preview bar.** A horizontal bar from `min` to `max` with one segment per range, in the tone swatch colours the editor already uses (`TONE_SWATCH`, `TileSettingsDialog.tsx:135`; status tokens). Range numbers sit under the segment joins. Metric thresholds, which have no bounds, keep the existing range list as the preview.
- **Presets (gauge only).** Two buttons: "Higher is better" (error → warning → success at ⅓ and ⅔ of the range) and "Lower is better" (the reverse). They replace the current bands after `useConfirmDialog` if bands exist.
- **As built:**
  - Removing the open last band makes the band before it the open last band, so the "to max" / "and above" end always exists.
  - Legacy data with no open band and a last end below `max` is kept as stored. A hint under the bands names the uncoloured range, and "Add band" then appends an open last band instead of splitting.
  - Of several open bands, only the first is kept; the others never affected rendering.
  - The gauge preview is the bar only, without the range list. The gauge button reads "Add band"; the metric button keeps "Add threshold".
  - `ThresholdEditor` lives in its own file (`dashboards/[id]/ThresholdEditor.tsx`). `TileSettingsDialog` applies `Cmd/Ctrl+Enter` only for key presses inside the dialog, so confirming the portalled preset dialog cannot also trigger Apply.
- **Accessibility.** Each input has an `aria-label` naming its band ("End of band 2"). Remove is an `IconButton` with `aria-label`. The bar has `role="img"` and an `aria-label` that lists the ranges. The dialog keeps `Cmd/Ctrl+Enter` / `Escape`.

### #10 Collapsible dashboard edit panel

- **Shared rail.** `CollapsedFieldsRail` moves from `backend/reports/[id]/page.tsx` to `components/CollapsedPanelRail.tsx`. Its props are `onExpand`, `label` and `testId`. The report builder keeps its current label ("Show fields") and test id (`reports-fields-expand`).
- **Dashboard page.** The "Add tile" `<aside>` header gets an `IconButton` with `PanelLeftClose` (`aria-label` "Hide panel", `aria-expanded`, `data-testid="reports-dashboard-panel-collapse"`).
  - Collapsed: the aside is replaced by `<CollapsedPanelRail label="Show panel" testId="reports-dashboard-panel-expand" />`.
  - The edit layout switches from `grid lg:grid-cols-4` to the builder's `flex flex-col gap-4 lg:flex-row lg:items-start`, with the panel at `lg:w-72` and the grid section at `min-w-0 flex-1`. Collapsing therefore gives the grid the full width.
- **Persistence.** The collapsed state is per browser, in `localStorage` under `om:reports:dashboard:edit-panel`, with the same `readJsonFromLocalStorage` / `writeJsonToLocalStorage` helpers as the builder. The default is expanded. It applies in edit mode only; view mode has no panel.
- **Grid behaviour.** `DashboardGrid` already measures its width (`useElementSize`). A collapse or expand is one width change, which the round-2 resize fix handles without flicker. Tile positions are stored in grid columns, not pixels, so the layout does not change.
- i18n: `reports.dashboards.detail.panel.collapse`, `reports.dashboards.detail.panel.expand`.

## Architecture

- **No new routes, entities, commands, events or migrations.** The changes are a client request flag (#2), a DSL union member with its resolver (#3), a component move (#4), seed content (#5) and one component (#6).
- **Cross-module:**
  - Reports reads `dictionaries` entities through the QueryEngine by entity id, with no import of that module. A failed lookup falls back (D-3).
  - `sales/reports.ts` is the host-owned declaration file added on this branch (round-2 D-12 allows declarative host edits).
  - No core page, `DashboardScreen` or shared widget contract changes.
- **Tenant isolation:** every dictionary lookup passes the run's `tenantId` and `organizationId` to the QueryEngine, as the existing label lookups do. Seed runs in the seed scope as the resolved owner.

## Data Models

No schema change. Type changes in the branch-only DSL:

```ts
type EnumLabelSource =
  | { kind?: undefined; entityType: string; valueField: string; labelField: string; where?: Record<string, string> }
  | { kind: 'dictionary'; dictionaryKey: string }

type EnumOrderSource =
  | { kind: 'value'; entityType: string; valueField: string; orderField: string; where?: Record<string, string> }
  | { kind: 'foreignKey'; field: string; entityType: string; orderField: string }
  | { kind: 'dictionary'; dictionaryKey: string }
```

Dashboard layout JSON written by the seed uses the existing `metric` and `gauge` tile schemas.

## API Contracts

No contract change. `POST /api/reports/reports/{id}/run` is now called with `refresh: true` from the Run buttons; the field and its OpenAPI description already exist.

## Integration Coverage

| ID | Path | Covers |
|----|------|--------|
| TC-REPORTS-054 | UI: report page Run | Sequence that defeats the debounce on purpose: create a sales order via API (its `sales.order.created` event opens the 30 s invalidation window), open and run a report grouped by status (result cached), change the order status via API within the same window (that invalidation is deferred to the window's end), then click Run within 30 s of the create. Expect the new status. Without the fix this returns the cached status, so the test fails. Teardown deletes the order and the report |
| TC-REPORTS-055 | UI: chart legend / table | A report on `sales.orders` grouped by `status` shows the dictionary label in the table and in a "Stack by" legend, not the raw value. The humanized fallback is covered by unit tests only, because the sales API may refuse an order status that is not in its dictionary |
| TC-REPORTS-056 | UI: band editor | Gauge tile: add three bands out of order, blur, and the rows read ascending with correct "From" values. An end at or above `max` shows an error and disables Save. The "Higher is better" preset fills three bands. Save, reopen, and the bands persist |
| TC-REPORTS-057 | UI: dashboard edit panel | Create a dashboard (API fixture) and open edit mode. Collapse the panel: the rail shows and the grid section widens. Reload: it is still collapsed. Expand: "Add tile" works and adds a tile. Teardown deletes the dashboard and clears the `localStorage` key |
| TC-REPORTS-053 (update) | Seed | Six reports: the two `toHaveLength(4)` assertions and the type/dataset `toEqual` list gain `summary` / `sales.orders` and `summary` / `customers.deals`. The Company Dashboard has 6 tiles: a metric, a gauge whose `max` is not the 10 000 fallback, and four report tiles |

Unit tests: `humanizeEnumValue`; `buildRunRequestBody` with `refresh`; dictionary label and order resolution (QueryEngine mocked: found, missing entry, missing dictionary, lookup throws); `datasetsAffectedByEvent('dictionaries.entry.updated')` returns sales datasets; seed target rounding and fallback; `buildExampleDashboardLayout` with all and partial tiles; `ThresholdEditor` ordering, add-band split (with and without existing bands), the out-of-range error after a `max` change, legacy final-band normalisation and `onValidityChange` (`@testing-library/react`).

## Implementation Plan

One PR. Each phase leaves the app working.

### Phase 1: Fresh Run and palette order (#2, #4)
1. `buildRunRequestBody` `refresh` flag, `executeRun` option, Run / Run-in-background pass it. Unit test.
2. Move `<ComputedPaletteSection>` to the bottom. Update any E2E locator that relied on its position.
3. README note on the debounce window and Run bypass.

### Phase 2: Dictionary labels (#3)
1. DSL union members and `lib/dictionary-source.ts` with per-run memo. Unit tests.
2. `resolveEnumLabels` and `resolveEnumOrders` handle `kind: 'dictionary'`. `hasDefinedOrder` treats it as resolvable.
3. `enumSourceEntities` in `lib/data-invalidation.ts`. Unit test.
4. `sales/reports.ts` declarations; verify each dictionary key against the sales UI.
5. `humanizeEnumValue` fallback in `enumLabel`. Unit test.
6. TC-REPORTS-055.

### Phase 3: Seed gauge and metric (#5)
1. Two example reports, i18n keys in all locales.
2. Seed-time target run and rounding, layout builder with the top row. Confirm the run sees the orders seeded earlier in the same `mercato init`. Unit tests.
3. Update TC-REPORTS-053 and `__tests__/seed-examples.test.ts`.

### Phase 4: Band editor (#6)
1. Rewrite `ThresholdEditor`: ascending ranges, blur re-sort, validation, add-band split, legacy normalisation, preview bar, presets. Add `onValidityChange`, and `TileSettingsDialog` disables Save while bands are invalid. i18n keys.
2. Component tests, then TC-REPORTS-056.

### Phase 5: Collapsible dashboard edit panel (#10)
1. Extract `CollapsedPanelRail`, switch the builder to it (no visible change; existing builder E2E locators keep working).
2. Dashboard edit layout to flex, collapse button, rail, `localStorage` persistence. i18n keys.
3. TC-REPORTS-057.

### Validation
`yarn generate`, `yarn typecheck`, `yarn lint`, `yarn test` (reports, shared), `yarn i18n:check-hardcoded`, then the reports integration suites (TC-REPORTS-053..056 and the existing suites touching the field palette and dashboards).

## Risks & Impact Review

| Risk | Severity | Area | Mitigation | Residual |
|------|----------|------|------------|----------|
| Run with `refresh` recomputes a heavy report that was served from cache or a materialisation | Medium | Performance | The tier system still applies: a heavy run escalates to a background run with the existing notice. Opening the report, dashboards and embeds keep the cache | A user clicking Run repeatedly costs one query per click, as on dashboards today |
| Dictionary lookup adds two queries per labelled field per run | Low | Performance | Per-run memo covers label and order; lookups are bounded (`LOOKUP_PAGE_SIZE`, order paging); indexed by `dictionary_id` | None material |
| A sales field maps to the wrong dictionary key | Medium | Correctness | Step 2.4 checks each against the sales UI; TC-REPORTS-055 asserts the order status label | Wrong keys fall back to humanized values, never break the run |
| Viewer lacks rights to read dictionary entries through the QueryEngine | Low | Labels | Lookups run with the viewer's features, as today; failure falls back to humanized values | A viewer without access sees `In fulfillment` instead of a custom label |
| Humanizing changes values users already filter or search on | Low | UX | Display only; filters, sort, drill and JSON export use raw values | Exported CSV shows the humanized text for unlabeled values, as it shows labels today |
| Seed target run fails (dataset hidden, executor error) | Low | Seed | Fallback target 10 000; failure logged and reported (`reportError`, code `reports.seed_example_failed`), seeding continues | Gauge needle position is arbitrary on fallback |
| Existing gauge tiles with unsorted bands, or a final band stored with `upTo = max` | Low | Data | Stored shape unchanged; the editor sorts and normalises on open, persisted on the next save | None |
| Any dictionary entry edit invalidates every dataset with a dictionary source | Low | Performance | Edits are rare admin actions; the 30 s debounce per tenant caps the recompute rate; cached results recompute lazily on the next read | One extra recompute per affected report after a dictionary edit |
| A sales status label is renamed; the sales status commands emit no events | Low | Labels | Labels resolve per run; cached results refresh at the 5 min TTL or on Run | Up to 5 min of the old label in cached views |
| Seed target run does not see the just-seeded orders | Medium | Seed | Step 3.2 checks visibility in the same `mercato init`; TC-REPORTS-053 fails on the 10 000 fallback when demo orders exist | None once the test passes |

## Out of Scope

- **#7**: no Save button on home widget settings. Platform convention, kept (D-6).
- **#8**: the upstream `DashboardScreen` race between the queued layout `PUT` and the immediate settings `PATCH`. The fix belongs in `packages/ui/src/backend/dashboard/DashboardScreen.tsx` (chain `patchWidgetSettings` on `saveQueueRef`). Not filed or fixed here (D-7).
- **#9**: upstream `DashboardScreen` allows one instance per widget id. Not filed or fixed here (D-7).
- **#1**: local `MEILISEARCH_API_KEY` setting.

## Final Compliance Report — 2026-12-12

### AGENTS.md Files Reviewed
- `AGENTS.md` (root)
- `packages/core/AGENTS.md` (Module Setup, Cross-Module Coupling, Access Control)
- `packages/ui/AGENTS.md`, `packages/ui/src/backend/AGENTS.md`
- `packages/cache/AGENTS.md`, `packages/events/AGENTS.md`
- `.ai/ds-rules.md`, `.ai/specs/AGENTS.md`, `.ai/qa/AGENTS.md`

### Compliance Matrix

| Rule Source | Rule | Status | Notes |
|-------------|------|--------|-------|
| root AGENTS.md | No direct ORM relationships between modules | Compliant | Dictionaries read by QueryEngine entity id; no import of the dictionaries module |
| root AGENTS.md | Filter by `organization_id` / tenant | Compliant | All lookups pass run scope; seed uses seed scope |
| root AGENTS.md | Never hard-code user-facing strings | Compliant | New labels, seed names, editor copy and errors are i18n keys; `humanizeEnumValue` transforms data, not UI copy |
| root AGENTS.md | `apiCall` for HTTP | Compliant | Run keeps `apiCall` |
| root AGENTS.md (DS rules) | Semantic status tokens, no arbitrary values | Compliant with one exception | Band bar reuses `TONE_SWATCH` / `TONE_ICON` status tokens. Accepted exception: existing `max-h-[70vh]` on the field list (viewport unit, no scale equivalent), untouched in substance |
| `.ai/ds-rules.md` | Dialog `Cmd/Ctrl+Enter` / `Escape`; `aria-label` on icon-only buttons; confirm via `useConfirmDialog` | Compliant | Tile settings dialog keeps shortcuts; preset overwrite uses `useConfirmDialog` |
| packages/core/AGENTS.md → Cross-Module Coupling | Peer reads degrade gracefully | Compliant | Dictionaries lookup failures fall back, never throw |
| packages/core/AGENTS.md → Module Setup | Demo content in `seedExamples` | Compliant | Extends existing `seedExamples`; writes through commands as the resolved owner |
| root AGENTS.md (logging) | A catch that records an error also calls `reportError` | Compliant | Seed target-run failure logs and reports |
| packages/cache/AGENTS.md | Tag-based, tenant-scoped invalidation | Compliant | Dictionary entry events invalidate `reports:data:<tenant>:<dataset>` tags via the existing subscriber |
| `.ai/qa/AGENTS.md` | Self-contained integration tests | Compliant | TC-054/055/056 create and clean their own fixtures |
| BACKWARD_COMPATIBILITY.md | Contract surfaces | N/A | DSL and reports files are branch-only; no `main` contract touched |

### Internal Consistency Check

| Check | Status | Notes |
|-------|--------|-------|
| Data models match API contracts | Pass | No API change; DSL union documented |
| API contracts match UI/UX section | Pass | Run uses the existing `refresh` field |
| Risks cover all write operations | Pass | Only seed writes; covered |
| Commands defined for all mutations | Pass | Seed uses `reports.report.create` / `reports.dashboard.create`; no new mutations |
| Cache strategy covers all read APIs | Pass | Run bypass (D-1) and dictionary-change invalidation specified |

### Verdict
Fully compliant: ready for implementation.

## Implementation Status

| Phase | Status | Date | Notes |
|-------|--------|------|-------|
| Phase 1: Fresh Run and palette order (#2, #4) | Done | 2026-12-12 | Run / Run in background send `refresh: true`; computed section at the bottom; README rows 3.7 and 4.6 |
| Phase 2: Dictionary labels (#3) | Done | 2026-12-12 | DSL `dictionary` sources, `lib/dictionary-source.ts` with one reader per run (`lib/execute.ts`), humanized fallback, nine sales status fields. Deviations recorded under #3 |
| Phase 3: Seed gauge and metric (#5) | Done | 2026-12-12 | Six example reports; metric + gauge top row; target from a seed-time `executeReport` run. The run sees the sales demo orders (shared, flushed seed `em`) |
| Phase 4: Band editor (#6) | Done | 2026-12-12 | `ThresholdEditor.tsx`, validity gates Apply. Deviations recorded under #6; four unused `thresholds.*` keys removed |
| Phase 5: Collapsible dashboard edit panel (#10) | Done | 2026-12-12 | Shared `components/CollapsedPanelRail.tsx`; `om:reports:dashboard:edit-panel` |

### Verification — 2026-12-12
- Unit: `jest src/modules/reports` (core): 138 suites, 1684 tests pass. Shared reports tests pass.
- Typecheck: `tsc --noEmit` clean in `packages/core` and `packages/shared`.
- Lint: no findings in changed files. One pre-existing error in `dashboards/[id]/DashboardFiltersBar.tsx` (`react-hooks/use-memo`, from commit 5dc2565766), untouched here.
- i18n: `i18n:check-sync` in sync; `i18n:check-hardcoded` reports nothing in changed files.
- Integration (managed ephemeral env): `TC-REPORTS-05` batch, 18 passed (TC-REPORTS-050–057, new 054–057 included).
- Regression: `TC-REPORTS-04` batch, 37 passed (field palette, funnel, Stack by, builder). `TC-REPORTS-03` batch: 86 passed, 6 failed, 2 skipped, 23 did not run (serial suites stop after a failure). All six failures time out waiting on background jobs: TC-REPORTS-033 export file, TC-REPORTS-034 scheduler ticks (×4), TC-REPORTS-037 1b runner tick. A `yarn dev` in the same checkout was running `queue worker --all --with-scheduler` on the shared local queue, which is the known environment issue recorded in round 2. No changed file touches exports, schedules, alerts or snapshots. Re-run 033 / 034 / 037 with `yarn dev` stopped to confirm.
- Build: `yarn build:packages` passes (42 tasks).

## Changelog

- **2026-12-12:** Draft. Triage of nine review points; decisions D-1–D-8 from the reviewer's answers; four implementation phases in one PR.
- **2026-12-12:** Review fixes:
  - #6 touches `TileSettingsDialog` too (validity prop) and states rules for add-band with no bands, `min` / `max` changes and legacy final bands.
  - Corrected the `TONE_SWATCH` location.
  - Dropped the "dictionaries module absent" case: it is always present before reports.
  - TC-REPORTS-053 asserts six reports and a non-fallback gauge target.
  - TC-REPORTS-054 spells out the debounce sequence it relies on.
  - The humanized fallback is unit-tested only.
  - Two new risks: over-matching invalidation, and seed-run visibility.
- **2026-12-12:** Added #10 (maintainer request): collapsible "Add tile" panel in dashboard edit mode, reusing the builder's rail pattern. Phase 5, TC-REPORTS-057.
- **2026-12-12:** Implemented all five phases. As-built deviations recorded under #3 (fulfillment status dictionary; sales status renames emit no events) and #6 (band editor edge cases). Verification in Implementation Status.

### Review — 2026-12-12
- **Reviewer**: Agent (fresh-context scope and consistency review)
- **Scope**: Cohesive; the phases are independent and each can be reverted on its own
- **Security**: Passed. No new routes; lookups run in the run scope with the viewer's features
- **Performance**: Passed. Run bypass is bounded by the existing tiers; dictionary lookups are memoised per run
- **Cache**: Passed. Run bypass and dictionary-entry invalidation specified; over-match documented
- **Commands**: Passed. No new mutations; seed uses existing commands
- **Risks**: Passed after fixes
- **Verdict**: Approved
