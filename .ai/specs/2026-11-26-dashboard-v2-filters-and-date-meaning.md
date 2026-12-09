# Dashboard v2: Filters, Date Meaning and the Block Assistant

> Status: DRAFT, awaiting approval. Nothing is implemented.

## TLDR

**Key Points:**
- A saved dashboard view can be narrowed by more than the date. Shared dimensions (owner, sales channel) narrow every block that has them; fields of one entity (order status, deal stage) narrow the blocks of that entity. Each block can also carry its own filters and row order.
- Every block says which date it counts by, and blocks whose data has several dates let the user pick one.
- Each block gets one AI field that answers "what changed here" with computed facts and proposes edits to the block (filter, grouping, chart type, colour, a new chart next to it).

**Scope:**
- Analytics catalog: modules declare filter fields, shared dimensions and the dates an entity has. `customers` adds the owner field.
- Data request: optional `viewFilters`, `fieldFilters` and group `sort` on `POST /api/dashboards/widgets/data` and its batch variant. The date is chosen through the existing `dateRange.field`.
- Two new routes: `POST /api/dashboards/analytics/filter-values` and `POST /api/dashboards/blocks/assist`. One new ACL feature, `dashboards.blocks.assist`.
- Block query (filters, sort, date field) stored on the layout item; the filters of a view stored with the view, like its date range; a recipient's own filters for a shared view stored in the recipient's layout.
- Owner filter on orders and quotes through the owner of their customer, with one index in `customers`.

**Boundaries:**
- The home Brief has no filter row (D8).
- Blocks that read their own endpoints (nine list and queue blocks today) are not narrowed; they carry a mark when a shared dimension is active.
- No nested AND/OR groups, no filters on custom fields, no export changes.

**Concerns:**
- Orders and quotes have no owner column. They are narrowed through the customer's current owner, so revenue moves with the customer when the owner changes. The block states that it counts by the customer's owner.
- The spec bundles two capabilities that could ship separately: filters with date meaning (phases 1 to 4) and the block assistant (phase 5). This was decided at the Open Questions gate (D1). An independent review of this draft recommended a split at that seam; the decision stays with the product owner.

## Design Decisions

Resolved at the Open Questions gate on 2026-11-26 (D1 to D4) or taken during design (the rest).

| # | Decision | Rationale |
|---|----------|-----------|
| **D1** | One spec for view filters, block filters with sorting, date meaning and the block assistant | Product decision. The assistant's edit proposals are patches of the block query this spec introduces. Delivery stays phased and the assistant is the last phase. |
| **D2** | View filters: the saved view holds defaults, each viewer can change them for themselves | Product decision. A shared view opens with the same filters for everyone (the date range stays personal, as today), and a recipient can still look at their own slice. |
| **D3** | Owner filter on orders and quotes goes through the owner of their customer | No preference was stated; chosen because it answers the manager's question without waiting for new columns. The relation is one catalog declaration (`via`), replaced by a direct field once sales documents carry an owner. |
| **D4** | The block shows its date, and the user can pick another one where the entity declares several | Product decision. |
| **D5** | View filters are matched to blocks by **dimension** | One "Owner" filter must narrow deals and customers (own column) and orders (through the customer). A dimension id declared in the catalog maps to a different filter field per entity. |
| **D6** | A block that does not apply an active **shared** dimension stays visible and carries a mark | Unnarrowed numbers next to narrowed ones would read as wrong data. Filters on one entity's field (order status) are labelled with the entity and produce no mark on other blocks, because nobody expects deal blocks to follow order status. |
| **D7** | Ownership is not an access boundary for records | Same rule as the deal owner spec (2026-09-24): whoever may read an entity's analytics may narrow it by any owner. Feature guards of the entity still apply, including the target entity of a `via` filter. |
| **D8** | The filter row exists on saved views only | The home Brief states organization facts and has no edit surface to hold defaults. |
| **D9** | The owner's filter change is stored with the view, like its date range; a recipient's change is personal. There is no filter control in edit mode | The view already carries its owner's date range to everyone it is shared with, and filters follow the same rule, so there is one model to learn. Changed during phase 3 from the draft rule (personal outside edit mode, defaults in edit mode), which needed draft and dirty tracking for a second kind of state. |
| **D10** | The model never receives record labels and never writes numbers | Labels (owner names, customer names) are personal data; numbers must equal the governed query. The model works with tokens that the server replaces. |
| **D11** | Assistant proposals are applied to the edit draft, never saved directly | The editor draft with undo exists (2026-08-05 spec); a proposal is one more draft change. |
| **D12** | The assistant field opens from one icon in the block header and is the only AI entry for an existing block | An always visible input on every block would crowd the view. Entries that create something (Describe a view, the Brief question, the description prompt when creating a Custom Metric) stay. When an existing Custom Metric block is edited, the wizard's description prompt is hidden. |
| **D13** | Applied filters are visible as pills; no new UI primitive and no change to shared filter components | Product decision of 2026-11-27. The pill is composed from `ButtonGroup`, `Popover`, `Checkbox`, `SearchInput` and `IconButton`. |
| **D14** | The block query applies to one entity, recorded with it | A block may send several requests. Filters and the date field are attached only to requests of `query.entityType`; view filters are resolved per request. |
| **D15** | A personal filter set replaces the view defaults whole | Merging personal and default filters would make "what am I looking at" unanswerable. An empty personal set means "no filters" and differs from "no personal set". |

## Overview

Dashboard v2 shows ready-made and custom blocks on saved views, all narrowed by one date range. A sales manager needs the same view for three people out of ten, one block narrowed to won deals while the rest stay as they are, and certainty about which date "last 30 days" refers to. A CRM consultant reviewing the dashboard on 2026-11-26 named these gaps, together with one AI field on a block that both explains a change and edits the block.

The server already accepts filters on the governed data route. Missing are the catalog knowledge of what may be filtered, a way to carry filters from the view and the block to that route, and the UI.

> **Market Reference**: Studied open-source dashboard tools and the reporting of established CRM products.
> **Adopted**: filters wired per data source, so a filter narrows only the reports that have the field; owner fields grouped into one filter; view and report filters combined with AND; personal filter changes that do not alter the dashboard for others; a date attribute chosen per report, for example close date in place of created date; a filter built as attribute, condition, value; at most five view filters.
> **Added here**: the view carries default filters shared with every recipient (D2), and a block that does not follow an active shared filter is marked (D6).
> **Rejected**: nested AND/OR filter groups and filters on arbitrary columns. Both multiply the query surface for a need nobody has stated yet.

## Problem Statement

Facts from the code on 2026-11-26:

| Area | State |
|---|---|
| Widget render context | `DashboardWidgetRenderContext` carries `dateRange` and nothing else that narrows data (`packages/shared/src/modules/dashboard/widgets.ts`) |
| Server | `POST /api/dashboards/widgets/data` accepts `filters` with set and scalar operators (`api/widgets/data/schema.ts`). Only attention rules and built-in widget queries use it; no UI sends user-chosen filters |
| Client fetch | Blocks on the shared path call `useWidgetData()` from `packages/ui/src/backend/dashboard/widgetData.tsx`, one seam for every request |
| Blocks on the shared path (13) | Revenue, Orders, AOV, New Customers KPI, Revenue Trend, Orders by Status, Sales by Region, Top Products, Top Customers, Pipeline Summary, Custom Metric, Brief, staff Hours by Project |
| Blocks with their own endpoints (9) | New Orders, New Quotes, New Customers, New Deals, Customer Todos, Next Interactions, Time Reporting, Claims Queue, EUDR Compliance |
| Blocks without a data query of this kind | AI Insights, Attention, Section Header, Generated View |
| Custom Metric settings | entity, metric, aggregate, group by, granularity, limit, visualization, date range mode. No filters, no sort |
| Date field | Each entity declares one default `dateField` in its module's `analytics.ts` (orders `placed_at`, the rest `created_at`). Every request names its date in `dateRange.field`, so the route can already count by another mapped date, but no block offers the choice and the UI never shows which date is used. An unmapped `dateRange.field` is skipped without an error |
| Owner | `customer_entities.owner_user_id` and `customer_deals.owner_user_id` exist, are not in the analytics field mappings and have no index. Sales documents have no owner column |
| Date range storage | Per user, in layout `preferences`, saved through `PUT /api/dashboards/layout` (`dashboards.configure`) |
| Data cache | Key is a hash of request and scope, tags `widget-data` and `widget-data:<entityType>`, TTL 120 s, invalidated only on currency changes |
| AI entry points | `/api/dashboards/generate` (view from a goal), `/compose` (layout from a prompt), `/analytics/custom-metric/ai` (metric from a description), `/insights` (digest). None is attached to an existing block |

## Proposed Solution

1. **The catalog declares what can be filtered and which dates exist.** `AnalyticsEntityConfig` gains two optional lists, `filterFields` and `dateFields`. A filter field may name a shared `dimension` and may be reached through another entity (`via`).
2. **The data request carries three new optional values**: `viewFilters` (by dimension), `fieldFilters` (by filter field id) and `groupBy.sort`. One resolver turns both filter kinds into SQL conditions. View filters the entity does not declare are skipped and reported; an unknown field filter is an error. The date needs no new member: the block's choice is sent as the existing `dateRange.field`.
3. **A block query lives on the layout item** (`query`), next to `accent` and `height`. A provider around each block card feeds the block query and the view filters into `useWidgetData()`, so ready-made blocks on the shared path need no individual change.
4. **A saved view stores its filters in its preferences, next to its date range; a recipient's own set is stored in the recipient's layout** keyed by `<ownerUserId>:<presetId>`.
5. **The block assistant** receives the block's primary request, reruns it through the governed service, computes what moved, and returns facts plus either a sentence or a validated proposal.

**MVP** is phases 1 to 3: filters and date meaning on fields the entities own. Phase 4 (owner on orders) and phase 5 (assistant) follow and are not needed for the MVP to be useful on CRM views, where customers and deals carry the owner.

### Alternatives Considered

| Alternative | Why rejected |
|-------------|--------------|
| Store block filters inside each widget's `settings` | Every widget has its own settings type and `hydrateSettings`, which drop unknown keys; each widget would need an edit. One member on the layout item works for all. |
| Reuse the raw `filters` member for user-chosen filters | It takes any mapped field and cannot express `via`. `fieldFilters` accepts declared filter fields only, which gives server-side enforcement. |
| Match view filters by column name | `owner_user_id` does not exist on orders; status means different things on orders and deals. |
| Add an owner column to sales documents now | Schema change in `sales` plus backfill rules that belong to the CRM field consolidation. |
| Declare each block's entity in widget metadata | A new contract member on every widget. The provider already sees the entity types a block requests. |
| Let the model call the data route as a tool | Unbounded query count and latency. A fixed breakdown over declared filter fields is predictable and cached. |
| Persist personal filters in browser storage | Lost across devices; the layout already stores the per-user date range. |

## User Stories

- A **sales manager** wants to pick three owners on a view so that blocks of customers and deals (and, after phase 4, orders and quotes) show only their records.
- A **sales manager** wants to exclude one sales channel from a view so that marketplace orders do not hide the direct ones.
- A **view author** wants one block narrowed to won deals and listed from the smallest value, or alphabetically, so that the rest of the view stays unchanged.
- A **view author** wants the view to open with the same filters for every recipient so that the team reads the same numbers.
- A **recipient** wants to change the filters for themselves so that they can look at their own slice without changing the view for others.
- A **reader** wants to see at a glance which blocks did not follow the owner filter so that they do not add up numbers of different scope.
- An **analyst** wants to see that a block counts by expected close date and switch it to created date so that "last 30 days" is unambiguous.
- A **user** wants to ask a block why its number changed and get the groups that moved, with numbers equal to the block.
- A **view author** wants to type "show as bars by owner, only won", "make it green" or "add a chart by stage next to it" on a block and review the change before saving.

## Architecture

### Catalog (`packages/shared/src/modules/analytics.ts`)

```ts
export type AnalyticsDateField = {
  /** Key of `fieldMappings` with type `timestamp`. */
  field: string
  labelKey: string
  labelFallback: string
}

export type AnalyticsFilterFieldKind = 'user' | 'option' | 'reference'

export type AnalyticsFilterField = {
  /** Unique within the entity. Block filters and assistant proposals refer to it. */
  id: string
  /** Key of `fieldMappings`; with `via`, the local field holding the related record id. */
  field: string
  kind: AnalyticsFilterFieldKind
  labelKey: string
  labelFallback: string
  /** Shared dimension id. Absent for fields that belong to this entity only. */
  dimension?: string
  /** Narrow through a related analytics entity: local `field` IN (ids of `entityId` whose filter field `filterId` matches). */
  via?: { entityId: string; filterId: string }
}

export type AnalyticsLabelResolverConfig = {
  // existing members unchanged
  /** Used when `labelColumn` is empty for a row. */
  fallbackLabelColumn?: string
  /** The label table is shared by the tenant's organizations (users): look up by tenant only. */
  tenantScoped?: boolean
}

export type AnalyticsEntityConfig = {
  // existing members unchanged
  dateFields?: AnalyticsDateField[]
  filterFields?: AnalyticsFilterField[]
}
```

Rules enforced when declarations are read; a violating entry is dropped with a logged warning. Validation and filter resolution are pure functions over the registry (`lib/declaredFilters.ts`); the `AnalyticsRegistry` interface, which a module may replace through DI, gets no new method:
- `dateFields[].field` and `filterFields[].field` exist in `fieldMappings`; date fields are `timestamp`; filter fields are not `encrypted` and not `jsonb`.
- `entityConfig.dateField` stays the default. Without `dateFields` the entity has one date, labelled by a generic key.
- `via.entityId` is registered and `via.filterId` is a direct (non-`via`) filter field of it. When the target entity is not registered (module disabled) the entry is dropped, so the dimension is not offered for that entity.

Shared dimension ids defined here: `owner`, `salesChannel`.

| Entity | `filterFields` (id: kind, dimension) | `dateFields` |
|---|---|---|
| `customers:entities` | `owner`: user, `owner`; `kind`, `status`, `lifecycleStage`: option | `createdAt` |
| `customers:deals` | `owner`: user, `owner`; `status`, `pipelineStage`, `closureOutcome`: option | `createdAt`, `expectedCloseAt` |
| `sales:orders` | `status`, `fulfillmentStatus`, `paymentStatus`: option; `channel`: reference, `salesChannel`; phase 4: `customerOwner`: user, `owner`, via `customers:entities` / `owner` | `placedAt` |
| `sales:quotes` | `status`: option; `channel`: reference, `salesChannel`; phase 4: `customerOwner` as above | `createdAt`, `validUntil` |
| `sales:order_lines` | `status`: option | `createdAt` |

`customers` adds `ownerUserId: { dbColumn: 'owner_user_id', type: 'uuid' }` to both mappings and a label resolver on `users.name` with `fallbackLabelColumn: 'email'` (decrypted by the resolver like other encrypted label columns) and `tenantScoped: true`, because the resolver otherwise restricts the lookup to the caller's organizations and a user row belongs to one organization or none. `sales` names `customers:entities` by entity id only; nothing is imported across modules.

The date of a deal stage change and the date an offer was sent are not columns of these entities. They arrive as catalog declarations when the data exists (see Deferred).

### Data request (`packages/core/src/modules/dashboards`)

`widgetDataRequestSchema` gains optional members; existing members and their validation do not change:

```ts
const declaredFilterSchema = z.object({
  operator: z.enum(['in', 'not_in']),
  values: setFilterValueSchema,            // existing bound of 200 members
  /** The empty value ("No owner") is a member of the selected set. */
  includeEmpty: z.boolean().optional(),
})

viewFilters: z.array(declaredFilterSchema.extend({ dimension: z.string().min(1).max(120) })).max(5).optional(),
fieldFilters: z.array(declaredFilterSchema.extend({ filterId: z.string().min(1).max(120) })).max(5).optional(),
// inside groupBy:
sort: z.object({ by: z.enum(['value', 'label']), direction: z.enum(['asc', 'desc']) }).optional(),
```

The route bound stays at 200 values per filter. Stored filters are capped lower (50, see Layout state), so the UI never reaches the route bound.

Service behaviour (`widgetDataService.ts`):
- `dateRange.field` keeps its current behaviour, including the silent skip of an unmapped field, because changing it would break existing callers. The UI offers declared `dateFields` only.
- A `fieldFilters` entry must name a declared filter field of the entity, else 400.
- A `viewFilters` entry resolves to the entity's filter field with that dimension. No such field: the entry is skipped and its dimension returned in `skippedViewFilters`.
- Resolution is shared. The selected set is `values` plus, with `includeEmpty`, the empty value. `in` keeps rows inside the set and `not_in` keeps rows outside it, so excluding an owner keeps unowned rows unless the empty value is excluded too. Values for an id column must be record ids, else 400. A `via` field becomes `local_column IN (SELECT id FROM <target table> WHERE <target condition> AND <target scope fields> AND deleted_at IS NULL)`, all values bound as parameters, scope taken from the target entity's `defaultScopeFields` and the caller's tenant and organization ids.
- A `via` filter needs the caller to hold the target entity's `requiredFeatures`. Without them a view filter is skipped and reported; a field filter returns 403.
- All conditions (existing `filters`, `fieldFilters`, resolved `viewFilters`) combine with AND. Two filters on the same field are both applied and may yield no rows.
- `groupBy.sort` with `by: 'value'` replaces the `ORDER BY value DESC NULLS LAST` of the SQL path and the matching order of the encrypted group path, so the limit keeps the smallest groups when ascending. With `by: 'label'` the groups are fetched by value as today (limit at most 100) and ordered by resolved label afterwards. The default stays value descending. Sort is ignored for time-bucketed groups.
- The response adds `skippedViewFilters?: string[]`.
- Cache: the key already hashes the whole request and scope, so the new members partition entries; a unit test pins that requests differing only in `viewFilters`, `fieldFilters` or `sort` never share an entry. Tags and the 120 s TTL are unchanged. Widget data has no per-record invalidation today and none is added.

The batch route applies the same schema per item.

### Layout state (`lib/layoutState.ts`, `packages/shared/src/modules/dashboard/widgets.ts`)

```ts
export type DashboardDeclaredFilter = {
  operator: 'in' | 'not_in'
  values: Array<string | number | boolean>   // max 50 when stored
  includeEmpty?: boolean
}
export type DashboardBlockFilter = DashboardDeclaredFilter & { filterId: string }
export type DashboardViewFilter = DashboardDeclaredFilter & { dimension: string }

export type DashboardBlockQuery = {
  /** Entity the filters and the date field belong to (D14). */
  entityType: string
  filters?: DashboardBlockFilter[]           // max 5
  dateField?: string
  sort?: { by: 'value' | 'label'; direction: 'asc' | 'desc' }
}

export type DashboardLayoutItem = { /* existing */ query?: DashboardBlockQuery }
export type DashboardLayoutPreferences = { /* existing dateRange */
  filters?: DashboardViewFilter[]                          // on a view's preferences: the view's filters, max 5
  viewFilters?: Record<string, DashboardViewFilter[]>       // on the top-level preferences: the user's own sets for shared views
}
```

- A view filter's `dimension` is either a shared dimension id or `<entityId>.<filterId>` for a field of one entity; the service resolves the second form only for that entity and does not report it as skipped elsewhere.
- A saved view keeps its filters in `preset.preferences.filters`; the top-level `preferences.filters` mirrors the open view, as the top-level date range does. The owner changing a filter outside edit mode saves it at once; everyone the view is shared with opens it with those filters.
- `preferences.viewFilters[<ownerUserId>:<presetId>]` is the user's personal set for a view shared with them (D15). No entry: the owner's filters apply. Empty array: no filters. "Reset" deletes the entry. When the owner changes the filters later, existing personal sets stay until reset.
- Normalization validates shapes, enforces the caps (one filter per dimension), drops malformed entries and keeps at most 24 personal sets (the most recently added), which bounds leftovers of shared views that were withdrawn.
- All members are optional, so stored layouts read unchanged.

Persistence: the client sends the whole `preferences` object with the layout PUT, which requires `dashboards.configure`. The route stores preferences as sent, with one exception added here: when the request carries no `viewFilters` key (an older client, a script, the classic dashboard), the stored personal sets are kept; an explicit map, also an empty one, replaces them. The default `employee` role holds `dashboards.configure`. A user of a custom role without it keeps a changed filter in the screen's state until the page reloads; no new write route is added for it.

### Client (`packages/ui/src/backend/dashboard`)

- `BlockQueryProvider` wraps each block card in `DashboardScreenV2` with `{ viewFilters, query }`. `viewFilters` is the personal set or the view defaults; on the home Brief it is empty (D8).
- `useWidgetData()` returns a fetcher that, per request: attaches `viewFilters`; when the request's `entityType` equals `query.entityType`, attaches `query.filters` as `fieldFilters` and, if the request has a `dateRange`, replaces its `field` with `query.dateField`; attaches `query.sort` when the request groups by a non-temporal field and sets no sort of its own. When a request buckets by the entity's default date and the block picked another date, the bucket field is swapped too, so a trend follows the chosen date.
- The provider records, per block: whether `useWidgetData()` was called, the entity types requested, the `dateRange.field` sent for requests of `query.entityType` (or of the first entity when there is no block query), and the union of `skippedViewFilters`.
- **Not-narrowed mark (D6)**: shown when a shared dimension is active and either some request of the block reported it skipped, or the block never called `useWidgetData()` and its metadata has `respectsDashboardDateRange` or a `visualization` (a data block with its own endpoint). Blocks without data (Section Header) never show it. The tooltip lists the dimensions; "skipped for a missing permission" and "not available for this data" share the mark.
- **Data section** in block settings: offered when the block called `useWidgetData()`. It lists the requested entity types that declare filter fields or several dates; with one such entity no entity control is shown, with several a `Select` picks `query.entityType`. Third-party widgets on the shared path get the section the same way.

### Block assistant

`POST /api/dashboards/blocks/assist`, a custom route that persists nothing.

1. **Input**: the prompt, the block (`widgetId`, `query`, `accent`, Custom Metric `settings` when it is one) and the block's **primary request** (the request behind its headline value, chosen by the client as the first request of `query.entityType`, else the first request). The request is validated by `widgetDataRequestSchema` and rerun through the governed service; numbers from the client are never used.
2. **Facts**, computed without the model: the primary value against the comparison period, then the same metric grouped by each of the entity's first four direct filter fields in declaration order (`via` fields excluded), ten groups each, current and comparison period. Groups are ranked by absolute change of their own value and the top five kept. For `avg`, `min` and `max` the groups do not sum to the total and no contribution share is computed. Without a comparison period the facts hold current values only and rank by value. These queries go through the data service and its 120 s cache: at most one plus eight queries per uncached call.
3. **Model input** (D10): the prompt; the entity's filter fields (id, kind, label) and date fields; for `option` fields the raw option values found in step 2 (system values such as `won`); for `user` and `reference` fields only tokens (`g1`, `g2`); the facts with labels and numbers replaced by tokens (`g1`, `v1`); the current block query; the allowed chart kinds and accents; the Custom Metric settings when applicable; whether the caller may edit.
4. **Model output**, one `generateObject` call with a 15 s timeout through `createModelFactory({ moduleId: 'dashboards' })`, schema-bound to exactly one of:
   - `answer`: at most two sentences that may contain tokens. Any digit outside a token discards the text.
   - `proposal` with `target: 'block'`: a `DashboardBlockQuery` patch, an `accent`, and for Custom Metric a settings patch in the existing `customMetricAiConfigSchema`.
   - `proposal` with `target: 'newBlock'`: a Custom Metric configuration plus a block query.
   - `unsupported` with a reason.
   The model chooses between answer and proposal from the prompt; the server turns a proposal into `unsupported` when the caller may not edit.
5. **Validation**: filter ids and date fields exist for the entity; option values are among those sent; tokens map back to ids; the settings patch passes the widget's `hydrateSettings`. Any mismatch returns `unsupported`. Tokens in the sentence are replaced by labels and formatted numbers.
6. **Limits of this version**: a person or customer cannot be named in the prompt ("only Anna's deals"), because the model never sees names; the reply is `unsupported` with a reason the UI turns into a pointer to the block's filters.
7. **Fallback**: on model failure, timeout or a missing provider the reply is an `answer` with facts and no text, `source: 'heuristic'`.
8. **Rate limit**: per user through `@open-mercato/shared/lib/ratelimit`, 20 calls per minute.

The client shows the value and facts first, the sentence under them, and a proposal as a before and after summary with Apply and Discard. Apply writes to the edit draft; outside edit mode it enters edit mode with the change staged. A new block is inserted after the current one with the widget's default size. The caller may edit when they hold `dashboards.configure` and the view is their own; recipients of a shared view get answers only.

### Commands & Events

No new command or event. Writes go through the existing `PUT /api/dashboards/layout` path with its mutation guard and the editor draft with undo. The assistant route writes nothing.

## Data Models

No entity, table or column is added. The dashboard layout envelope (JSON) gains the optional members listed under Layout state. Phase 4 adds one index in the `customers` module, `customer_entities (tenant_id, organization_id, owner_user_id) where deleted_at is null`, read by the `via` subquery. No encryption map changes: nothing personal is newly stored; filter values are user ids, option values and record ids.

## API Contracts

All changes are additive. Every route keeps or gets `metadata` guards and an `openApi` export.

### `POST /api/dashboards/widgets/data` and `/batch`
- Guard: `analytics.view` plus the entity's `requiredFeatures` (unchanged).
- Request adds `viewFilters?`, `fieldFilters?`, `groupBy.sort?`.
- Response adds `skippedViewFilters?`.
- Errors: 400 for an undeclared `filterId`, more than five filters of a kind, more than 200 values; 403 for a `via` field filter without the target entity's features.

### `GET /api/dashboards/analytics/catalog`
- Guard: `dashboards.catalog.view` (unchanged).
- Each entity adds `dateFields: Array<{ field, label, isDefault }>` and `filterFields: Array<{ id, kind, label, dimension, shared, via }>`, labels translated server side. `dimension` is the id a view filter uses (the shared dimension, or `<entityId>.<filterId>`) and `shared` says which of the two it is. The existing `dateField` member stays.

### `POST /api/dashboards/analytics/filter-values`
- Guard: `analytics.view`. Entities the caller lacks features for are left out.
- Request: `{ entityTypes: string[] (1..10), dimension?: string, filterId?: string, search?: string (max 100) }`, exactly one of `dimension` and `filterId`. For a dimension the client sends the entities on the view that declare it directly; `via` entities are answered from their target.
- Response: `{ items: Array<{ value: string, label: string }>, truncated: boolean }`.
- Behaviour: for each entity reads the 100 most frequent values of the field through the data service (all dates, tenant and organization scope) and through the interceptors registered on the data route, so row narrowing by other modules applies. It resolves labels through the catalog resolvers, applies `search` as a case-insensitive substring on the label in memory, returns the first 100 ordered by label, and sets `truncated` when an entity filled its limit or more matched. It exposes exactly the labels a group-by on the same field already exposes on the data route.
- The underlying group requests use the data route cache (120 s); `search` is applied after it.

### `GET` / `PUT /api/dashboards/layout`, `GET /api/dashboards/views/shared`
- Guards unchanged (`dashboards.view` to read, `dashboards.configure` to write).
- Items may carry `query`; a view's `preferences` may carry `filters`; the top-level `preferences` may carry `filters` (mirror of the open view) and `viewFilters`. Shared views return the view's `preferences`, so its filters and each item's `query` reach recipients.

### `POST /api/dashboards/blocks/assist`
- Guard: `requireAuth`, `requireFeatures: ['dashboards.blocks.assist', 'analytics.view']`; the entity's features are checked by the data service.
- Request: `{ prompt: string (1..500), block: { itemId, widgetId, query?, accent?, settings? }, request: WidgetDataRequest, presetId?: string }`.
- Response, a union on `kind`, always with `source: 'model' | 'heuristic'` and `aiAvailable: boolean`:
  - `answer`: `{ value: { current, previous: number | null, change: number | null }, facts: Array<{ filterId, label, current, previous: number | null, change: number | null }>, text: string | null }`
  - `proposal`: `{ proposal: { target: 'block' | 'newBlock', query?, accent?, settings?, summary: string } }`
  - `unsupported`: `{ reason: 'not_editable' | 'invalid' | 'unclear' | 'names_person' }`
- Errors: 400 invalid payload, 403 missing feature, 429 rate limit, 503 analytics registry unavailable.

### ACL
- New feature `dashboards.blocks.assist` (`dependsOn: ['dashboards.view']`) in `acl.ts` and in `setup.ts` `defaultRoleFeatures` for `employee` (admin holds `dashboards.*`). Existing tenants receive it through `yarn mercato auth sync-role-acls`.

## Internationalization (i18n)

Five locales (en, pl, de, es, ko).
- App and create-app template (`apps/mercato/src/i18n`, mirrored with `yarn template:sync:fix`): `dashboard.v2.filters.*`, `dashboard.v2.block.query.*`, `dashboard.v2.block.assist.*`.
- Module files: `customers.analytics.*` and `sales.analytics.*` for filter field and date labels (`owner`, `customerOwner`, `status`, `orderStatus`, `dealStage`, `orderDate`, `createdDate`, `expectedCloseDate`, `validUntil`), `dashboards.analytics.dates.default`. Labels of fields that belong to one entity name the entity ("Deal stage", "Order status").
- Option values keep the labels the data route resolves; raw values are shown when no label exists.
- Keys are added in the phase that first renders them, together with the template sync.

## UI/UX

Before the coding of each UI phase (2, 3, 5) an element by element mapping to existing components is written and approved, per the team's working rule. The outline:

- **View filters** on a saved view: a row of pills under the view bar, in the same sticky header (see the mapping below). There is no filter row on the Brief and none in edit mode.
- **Block header**: the date name as muted text under the title on every block that sent a date-ranged request. A funnel with a count when the block has its own filters. A crossed funnel icon with `SimpleTooltip` for D6. Icon buttons carry `aria-label`.
- **Block settings**: the "Data" section (filter pills, order, date) between the widget's own settings and the appearance settings.
- **Assistant**: a sparkles `IconButton` in the block header, rendered when the user holds `dashboards.blocks.assist` and the block called `useWidgetData()`. It opens a `Popover` with one `Input`, the value, the facts as a compact table with sortable headers, the sentence, and Apply and Discard for a proposal. Loading uses `Spinner`; an answer without facts uses `EmptyState`. No route reports provider availability up front today, so the popover learns it from the first reply, as the Custom Metric wizard does: with `aiAvailable: false` it shows the computed facts and hides the input for the rest of the session.
- Tokens only, text scale sizes, hierarchy by size, lucide icons, no separator dots, no explanatory captions.
- States designed per element: empty, loading, error, no permission, a stored value that no longer exists (shown by its raw id and removable).

### UI mapping for phases 2 and 3

Decided by the product owner on 2026-11-27, after two rejected variants (the list filter builder with conditions and groups, then the basic filter panel in a side sheet): applied filters must stay visible. They are shown as **pills in a row**, one pill per filter, and each part of a pill is editable in place.

| Element | Built from | Notes |
|---|---|---|
| View filter row | A second row under the view bar, inside the same sticky header | Shown when the view has something to filter by or a filter applied. Not shown on the Brief or in edit mode |
| Filter pill | `ButtonGroup` with four segments: field (icon and name), condition, values, remove | Condition is "is" or "is not". The values segment shows the first value and "+n". Remove is an `IconButton` with an `aria-label` naming the field |
| Values list | `Popover` with a `Checkbox` list; `SearchInput` above it when there are more than eight values | Values come from `filter-values` when a pill first opens and for every applied filter on load, so pills show names. Owner and reference fields also offer "No value". A change is applied as it is made; several ticks in a row are sent as one change |
| Add filter | `Button variant="ghost"` with a plus icon and the label "Filter", at the end of the row, opening a `Popover` with the fields that have no filter yet | Picking a field adds its pill with the values list open; a pill left without a value disappears |
| Reset to the owner's filters | `Button variant="ghost"` at the end of the row | Only on a view shared by someone else, once the viewer changed its filters |
| Block: date name | Muted `text-xs` text under the block title | Rendered by the shared `TileHeader` (KPI tiles, Custom Metric) from the block context, and by the card header of `WidgetCardV2` for blocks that use it. Blocks that are a canvas of tiles (the Brief, a generated view) show none |
| Block: own filters indicator | Funnel with a count next to the block's menu button; opens the block settings when the user may edit | `aria-label` from i18n |
| Block: not narrowed by an active shared filter | Crossed funnel icon with `SimpleTooltip` | D6 |
| Block settings, Data section: filters | The same pills, wrapping inside the section | Fields are the entity's filter fields |
| Block settings, Data section: order | One `Select`: largest first, smallest first, A to Z, Z to A | Only for blocks that group by a category |
| Block settings, Data section: date | One `Select` listing the entity's dates | Hidden when the entity has one date |

No new primitive and no change to a shared filter component: the pill is a composition in `packages/ui/src/backend/dashboard/v2/FilterPills.tsx`. Option values are labelled like chart groups (`formatGroupValueLabel`), so a stored `in_progress` reads "In progress". Custom Metric gets the Data section in the block settings like every other block; a separate step in its wizard was not added.

### Frontend Architecture Contract

| Route / surface | Server root | Client islands | Data owner | Notes |
| --- | --- | --- | --- | --- |
| `/backend` dashboard | existing page | existing `DashboardScreenV2`; new leaves below | layout and data routes | No new page-root client file |

| File (new, `packages/ui/src/backend/dashboard/v2/`) | Reason | Imported by | Heavy deps? | Cleanup / hydration risk | Alternative rejected |
| --- | --- | --- | --- | --- | --- |
| `blockQuery.tsx` (phase 2) | React context merged into `useWidgetData`, per-block request record | `WidgetCardV2` | no | none | prop drilling through every widget |
| `FilterPills.tsx`, `analyticsCatalog.ts` (phase 2) | pill row with popovers and a short commit delay; catalog and value loading | block data section, view filter row | no | timer cleared on unmount | none |
| `BlockQuerySection.tsx` (phase 2) | stateful settings form | settings panel, Custom Metric wizard | no | none | none |
| `ViewFilterRow.tsx` (phase 3) | maps view dimensions to pills | `DashboardScreenV2`, placed by `DashboardHeader` as a second row | no | none | server render: depends on viewer input |
| `BlockAssistPopover.tsx` (phase 5) | request state, apply to draft | `WidgetCardV2` through `React.lazy` | no | request aborted on close | eager import: not needed until opened |

Budgets: no new page-root `"use client"`; each new file under 300 lines; no new library; `BlockAssistPopover` is lazy so the base dashboard bundle does not grow with it. `BlockQueryProvider` is scoped to a block card. Evidence before merge: `yarn check:client-boundaries`, a Playwright load of the dashboard with filters applied, and the dashboard route chunk size before and after.

## Migration & Compatibility

- `AnalyticsEntityConfig`, `AnalyticsLabelResolverConfig`, `DashboardLayoutItem`, `DashboardLayoutPreferences`: optional members only. Third-party `analytics.ts` files and widgets keep working; their entities offer no filters until they declare them. `DashboardWidgetRenderContext` and `DashboardWidgetMetadata` are not changed.
- API: new optional request members and new response members; nothing removed or renamed. Two new routes, one new ACL feature. `yarn generate` is run for the new route files.
- One additive index migration in `customers` (phase 4), produced with `yarn db:generate` and shipped with its snapshot; applying it locally needs the maintainer's go-ahead.
- Third-party widgets that fetch without `useWidgetData()` are not narrowed and fall under D6.

## Implementation Plan

Each phase leaves a working application and ships with the listed tests, its i18n keys in five locales and the template sync.

### Phase 1: Catalog and data request (no visible change)
1. Extend the shared analytics types; validate declarations in `analyticsRegistry`.
2. Add direct declarations to `customers` and `sales`, including `ownerUserId` and its label resolver.
3. Add `viewFilters`, `fieldFilters`, `groupBy.sort` and `skippedViewFilters` to schema, service, query builders and batch; `tenantScoped` and `fallbackLabelColumn` in the label resolver.
4. Extend the catalog route; add `filter-values`.
5. Tests: unit (registry, resolver, cache key, sort); TC-DASH-023 to TC-DASH-027.

### Phase 2: Block query and date meaning
1. UI mapping for block header, Data section and value popover, approved.
2. Layout types and normalization for `item.query`.
3. `BlockQueryProvider`, the `useWidgetData()` merge, the per-block record.
4. Date name and filter icon in the block header; Data section; Custom Metric wizard step.
5. Tests: unit (normalization, merge rules); TC-DASH-019; TC-DB2-022. Screenshots at 390, 768, 1024, 1440 in both themes.

### Phase 3: View filters (MVP complete)
1. UI mapping for the filter row, approved.
2. View `preferences.filters`, top-level `preferences.viewFilters`, normalization; shared view read path.
3. Filter pill row, Reset on shared views, the storage rule (D9), the not-narrowed mark (D6).
4. Tests: TC-DASH-021; TC-DB2-020, TC-DB2-021. Manual acceptance from the consultant call: a deals block narrowed to one owner equals the deals list filtered by that owner and exported to CSV.

### Phase 4: Owner through the customer
1. `via` resolution in the service with the target entity's feature check.
2. Owner index migration and snapshot in `customers`.
3. Declarations on `sales:orders` and `sales:quotes`; tooltip naming the customer's owner.
4. Tests: unit (subquery scope, missing feature); TC-DASH-018.

### Phase 5: Block assistant
1. UI mapping for the popover, approved.
2. Fact computation, tokenization and proposal validation as pure functions with tests.
3. Route with rate limit, model call and fallback; ACL feature, role defaults, ACL sync.
4. Popover, apply to draft, answers only for recipients; hide the description prompt when editing an existing Custom Metric.
5. Tests: unit (facts, tokens, digit guard, validation); TC-DASH-020; TC-DB2-023.

### Deferred
- A filter contract for blocks with their own endpoints.
- Stage change date and offer sent date, once the CRM field consolidation defines them.
- Naming people in assistant prompts; nested AND/OR groups; filters on custom fields; team as a dimension.
- A preferences write open to users without `dashboards.configure`.
- A CRM dashboard shared with the whole organization. A per-user CRM starting view shipped on 2026-11-27 (phase 7 of `2026-10-25-dashboard-v2-signal-attention-brief.md`); its composition can be revised after the consultant's recording.
- PDF or print export.

### Integration tests

Playwright, self-contained: fixtures created through the API in setup and removed in teardown.

| Id | Phase | Covers |
|---|---|---|
| TC-DASH-023 | 1 | `widgets/data`: a view filter on a direct field narrows the result; an undeclared dimension is reported in `skippedViewFilters`; `includeEmpty` adds unowned rows |
| TC-DASH-024 | 1 | `widgets/data`: `dateRange.field` set to the deals' expected close date counts by that date; the catalog lists both dates with the default marked |
| TC-DASH-025 | 1 | `widgets/data`: `fieldFilters` narrows; an unknown `filterId` returns 400; `groupBy.sort` ascending with a limit returns the smallest groups |
| TC-DASH-026 | 1 | `analytics/catalog` lists `filterFields` and `dateFields` according to the caller's features |
| TC-DASH-027 | 1 | `analytics/filter-values` returns only values present in the caller's organization and honours `search` |
| TC-DASH-018 | 4 | the owner filter narrows orders through the customer; a caller without `customers.view` gets it skipped |
| TC-DASH-019 | 2 | layout round trip keeps `item.query`; malformed entries are dropped |
| TC-DASH-020 | 5 | `blocks/assist`: facts equal the data route for the same request; no provider returns facts with `aiAvailable: false`; a caller without `dashboards.configure` never gets a proposal; the 21st call in a minute returns 429 |
| TC-DASH-021 | 3 | layout round trip keeps a view's `preferences.filters` and the top-level `preferences.viewFilters`; a write without `viewFilters` keeps the personal sets and an empty map clears them; a shared view returns its filters to the recipient; an unknown operator is refused |
| TC-DB2-020 | 3 | UI: add an owner filter on a view, blocks update, a block with its own endpoint shows the mark, Reset restores the defaults |
| TC-DB2-021 | 3 | UI: a recipient changes a shared view's filter; the author still sees the defaults |
| TC-DB2-022 | 2 | UI: block filter, sort and date changed in settings; the block header shows the date name |
| TC-DB2-023 | 5 | UI: an assistant proposal applied to the draft, undone, then saved |

## Risks & Impact Review

#### Narrowed and unnarrowed numbers on one view
- **Scenario**: An owner filter narrows deals but not a list block; the reader adds the numbers up.
- **Severity**: High
- **Affected area**: Every view with mixed blocks
- **Mitigation**: The D6 mark, from the server's `skippedViewFilters` for blocks on the shared path and from the provider's record for blocks that never used it
- **Residual risk**: A reader may overlook the mark; reduced when list blocks get a filter contract

#### Revenue attributed to the customer's current owner
- **Scenario**: A customer changes owner; last quarter's orders move to the new owner on a narrowed view.
- **Severity**: Medium
- **Affected area**: Order and quote blocks under an owner filter
- **Mitigation**: The tooltip names the customer's owner; the relation is one declaration, replaceable by an order level owner
- **Residual risk**: Historical attribution is not possible until sales documents carry an owner

#### Cross-module read through `via`
- **Scenario**: The owner subquery reads `customer_entities` for a caller who may not see customers, or for another organization.
- **Severity**: High
- **Affected area**: Data route, tenant isolation
- **Mitigation**: The target entity's `requiredFeatures` are required; the subquery is scoped by its `defaultScopeFields` with the caller's tenant and organization ids as bound parameters; without the features the filter is skipped or refused whole. TC-DASH-018
- **Residual risk**: None beyond the existing data route

#### Injection through filter input
- **Scenario**: A crafted dimension, filter id or value reaches SQL.
- **Severity**: High
- **Affected area**: Data route
- **Mitigation**: Dimensions and filter ids resolve only to catalog entries; columns come from `fieldMappings`; values are bound parameters under the existing bound
- **Residual risk**: None

#### Stale narrowed results
- **Scenario**: An owner changes on a customer and cached results keep the old narrowing.
- **Severity**: Low
- **Affected area**: Cached data requests
- **Mitigation**: Entries expire after the existing 120 s TTL
- **Residual risk**: Up to two minutes of the previous narrowing, the staleness every block has now

#### Query cost
- **Scenario**: Several filters, a `via` subquery and the assistant's breakdowns multiply queries on a large tenant.
- **Severity**: Medium
- **Affected area**: Database load
- **Mitigation**: Caps (five filters of a kind per request, 50 stored values, four breakdown fields, ten groups); the `via` subquery reads the owner index added in phase 4; the 120 s cache; the assistant runs on an explicit action and is rate limited
- **Residual risk**: An uncached assistant call costs up to nine queries

#### Personal data sent to the model provider
- **Scenario**: Owner or customer names leave the server in a prompt.
- **Severity**: High
- **Affected area**: Block assistant
- **Mitigation**: D10 tokens for every label; a unit test asserts no resolved label appears in the model input
- **Residual risk**: A user may type a name into the prompt themselves; the reply is `unsupported`, but the text has been sent

#### The model proposes an invalid or unwanted change
- **Scenario**: The proposal names an undeclared field, or changes more than was asked.
- **Severity**: Medium
- **Affected area**: Edit draft
- **Mitigation**: Schema-bound output, catalog validation, the widget's `hydrateSettings`, a before and after summary; nothing is saved without Save; undo covers the draft
- **Residual risk**: A valid but unwanted change the user has to discard

#### A wrong number in the answer
- **Scenario**: The model states a figure that differs from the block.
- **Severity**: High
- **Affected area**: Block assistant
- **Mitigation**: The model has no numbers, only tokens; text with a digit outside a token is discarded
- **Residual risk**: A sentence that misreads direction ("fell" for a rise); the facts table next to it shows the values

#### Removed option or user in a stored filter
- **Scenario**: A view default names an owner who was deleted.
- **Severity**: Low
- **Affected area**: Filter row
- **Mitigation**: The value stays, shown by its id with a remove control; the query matches no rows for it
- **Residual risk**: None

#### Concurrent preference writes
- **Scenario**: Two tabs change filters and the date range at once.
- **Severity**: Low
- **Affected area**: Layout preferences
- **Mitigation**: The client always sends the whole `preferences` object, as for the date range today
- **Residual risk**: Last write wins, as today

## Final Compliance Report — 2026-11-26

### AGENTS.md Files Reviewed
- `AGENTS.md` (root)
- `packages/core/AGENTS.md`
- `packages/ui/AGENTS.md`
- `packages/cache/AGENTS.md` (Always, Ask First, Never)
- `.ai/specs/AGENTS.md`
- `BACKWARD_COMPATIBILITY.md` (types, API routes, ACL features)

### Compliance Matrix

| Rule Source | Rule | Status | Notes |
|-------------|------|--------|-------|
| root AGENTS.md | No direct ORM relationships between modules | Compliant | `via` names an analytics entity id; no import, no relation |
| root AGENTS.md | Filter by `organization_id` | Compliant | Main query and `via` subquery use the entities' scope fields |
| root AGENTS.md | Validate inputs with zod | Compliant | Request, layout and assistant schemas |
| root AGENTS.md | Feature-based guards | Compliant | One new feature; checks through `rbacService` |
| root AGENTS.md | `apiCall`, `useGuardedMutation`, no raw `fetch` | Compliant | Reads through `apiCall`; layout writes keep the guarded path |
| root AGENTS.md | No hard-coded strings, DS tokens, dialog shortcuts | Compliant | Keys listed; primitives named; shortcuts stated |
| root AGENTS.md | Template sync for app i18n | Compliant | Per phase |
| root AGENTS.md | Integration tests ship with the feature | Compliant | Table with phase per test |
| root AGENTS.md | Ask before `yarn db:migrate` | Compliant | Stated for the phase 4 index |
| packages/core/AGENTS.md | Routes export `openApi` and `metadata` | Compliant | New and changed routes |
| packages/core/AGENTS.md | New ACL features in `setup.ts` and synced | Compliant | `dashboards.blocks.assist` |
| packages/core/AGENTS.md | Optional peers degrade gracefully | Compliant | `via` dropped when the target entity is absent |
| packages/core/AGENTS.md | Custom write routes use mutation guards | N/A | No new write route |
| packages/core/AGENTS.md | Encryption maps for sensitive columns | N/A | No new stored column; encrypted fields barred from filters |
| packages/ui/AGENTS.md | Ask before adding a primitive | Compliant | None added (D13) |
| packages/cache/AGENTS.md | Cache through the service; no invalidation change across modules | Compliant | Existing service, tags and TTL; invalidation untouched |
| BACKWARD_COMPATIBILITY.md | Additive-only changes to types and routes | Compliant | Optional members only |
| om-spec-writing | One independently deployable capability | Deviation | Bundled by product decision D1; independent review recommends splitting phase 5 |

### Internal Consistency Check

| Check | Status | Notes |
|-------|--------|-------|
| Data models match API contracts | Pass | Stored filter shapes equal the request shapes they feed |
| API contracts match UI/UX section | Pass | Every control maps to a route member |
| Risks cover all write operations | Pass | Only the layout PUT writes |
| Commands defined for all mutations | Pass | No new mutation |
| Cache strategy covers all read APIs | Pass | Data, batch, filter-values and assistant facts use the data service cache |

### Verdict

Compliant with one recorded deviation (D1). Ready for the pre-implementation audit after approval.

## Changelog

- 2026-11-26: Skeleton with open questions, written after the CRM consultant call.
- 2026-11-26: Questions answered (D1 to D4); full draft with catalog, request contract, layout state, block assistant, phases, tests and risks.
- 2026-11-27: Filter editor changed a second time on the product owner's feedback: applied filters are now pills in a visible row (field, condition, values, remove, with an add button) for the view and inside the block settings. The side sheet and the filter button in the view bar are gone; exclusion and "No value" are available again. Mapping and D13 rewritten.
- 2026-11-27: Phase 3 implemented (uncommitted): filters of a view stored in its preferences and applied to every block request, personal sets for shared views, the filter button and panel in the view bar, the mark on blocks a shared filter does not reach. D9 revised: the owner's change is stored with the view. Also: the view switcher can shrink on narrow screens (it overflowed under the right group before).
- 2026-11-27: Filter editor changed on the product owner's decision from the list filter builder to the basic filter panel (`FilterOverlay`); the block settings were rebuilt on it and the props added to the builder were removed. UI mapping rewritten accordingly.
- 2026-11-27: Phase 2 implemented (uncommitted): block query stored on the layout item and merged into every data request of the block, date name on the block, Data section in the block settings. The batch data route now runs the data route interceptors (fixed on 2026-11-26, see TC-STAFF-014).
- 2026-11-26: UI mapping for phases 2 and 3 added after checking the existing filter family (`AdvancedFilterPanel`, `ActiveFilterChips`); it replaces the hand-built chip and popover of the outline. Awaiting approval, with one open point on a flat mode for the builder.
- 2026-11-26: Phase 1 implemented (uncommitted): catalog declarations, declared filter resolution, group sort, label lookup scope, catalog route members, `filter-values` route, labels in five locales. Unit suites for dashboards, customers and sales pass (1065 tests); TC-DASH-013 to 017 pass against the dev server. Found outside the scope: the batch data route did not run the data route interceptors.
- 2026-11-26: Pre-implementation audit (`analysis/ANALYSIS-2026-11-26-dashboard-v2-filters-and-date-meaning.md`): removed the `dateField` request member in favour of the existing `dateRange.field`, added `tenantScoped` for the users label lookup, kept the registry interface unchanged, defined sort for both query paths.
- 2026-11-26: Revised after an independent review: `fieldFilters` by declared filter id, block query bound to one entity, personal filter lifecycle, mark mechanics, assistant input and response contract, rate limit, MVP named, tests assigned to phases, index migration recorded.

### Review — 2026-11-26
- **Reviewer**: Agent (fresh context, spec file only)
- **Security**: Issues raised on the assistant guard and label exposure; addressed (`analytics.view` on the route, tokens, rate limit)
- **Performance**: Issue raised on assistant query count; bounded to nine and stated
- **Cache**: Issue raised on unsupported invalidation claims; corrected to the existing TTL
- **Commands**: Passed (no new mutation)
- **Risks**: Gaps on session-only filters and mark source; addressed
- **Verdict**: Needs the product owner's confirmation of D1 (reviewer verdict: split phase 5); otherwise ready for approval

## Implementation Status

| Phase | Status | Date | Notes |
|-------|--------|------|-------|
| Phase 1: Catalog and data request | Done, uncommitted | 2026-11-26 | Unit suites green; integration spec TC-DASH-023 to 027 |
| Phase 2: Block query and date meaning | Done, uncommitted | 2026-11-27 | Unit suites green; TC-DASH-019 and TC-DB2-022 pass; checked at 390, 768, 1024 and 1440 px, light and dark |
| Phase 3: View filters | Done, uncommitted | 2026-11-27 | Unit suites green; TC-DASH-021, TC-DB2-020 and TC-DB2-021 pass; checked at 390, 768, 1024 and 1440 px, light and dark |
| Phase 4: Owner through the customer | Not started | | |
| Phase 5: Block assistant | Not started | | |

### Phase 1: Detailed progress
- [x] Shared analytics types (`AnalyticsDateField`, `AnalyticsFilterField`, resolver `fallbackLabelColumn` and `tenantScoped`)
- [x] `lib/declaredFilters.ts`: declaration rules, view and block filter resolution, condition SQL
- [x] `lib/aggregations.ts` and `services/widgetDataService.ts`: declared conditions in all three query paths, `skippedViewFilters`, group sort, label lookup scope and fallback
- [x] Request and response schema; batch route inherits it
- [x] Catalog route: `dateFields`, `filterFields`
- [x] `POST /api/dashboards/analytics/filter-values`
- [x] Declarations and labels in `customers` and `sales` (five locales), generic date label in `dashboards`
- [x] Unit tests: `declaredFilters`, `filterValues`, `aggregations`, `widgetDataService`, catalog route
- [x] Integration spec `TC-DASH-023-027-declared-filters.spec.ts`

### Phase 2: Detailed progress
- [x] Shared types (`DashboardBlockQuery`, `DashboardBlockFilter`, `DashboardViewFilter`) and `normalizeBlockQuery` in `packages/shared/src/modules/dashboard/blockQuery.ts`
- [x] Layout validation, normalization and both item mappers of the layout route carry `item.query`
- [x] `blockQuery.tsx`: request merge, observation, scope; `useWidgetData()` applies it; observations are remembered per block id so a remount with the settings open keeps the Data section
- [x] `analyticsCatalog.ts`: catalog loaded once per page, filter values per field
- [x] Date name in `TileHeader` and in the card header; own-filter count in the block header
- [x] `BlockDataSection` (lazy): filter pills, order, date
- [x] Labels in five locales for the app and the create-app template
- [x] Unit tests: `blockQuery` (shared and ui), `FilterPills`, `layoutState`
- [x] Integration: `TC-DASH-019-block-query-layout.spec.ts`, `TC-DB2-022-block-data-settings.spec.ts`
- [ ] Dashboard route chunk size before and after (not measured; `BlockDataSection` is loaded on demand)

### Phase 3: Detailed progress
- [x] `normalizeViewFilters`, `normalizePersonalViewFilters` (shared); preferences schema and normalization (core)
- [x] Layout PUT keeps the personal sets when the request does not carry them
- [x] Screen state: filters of the open own view mirrored into the active view on save; personal sets for shared views; new views start without filters
- [x] `ViewFilterRow` with `listViewDimensions`; dimensions come from the entities the view's blocks request
- [x] Not-narrowed mark on blocks that skipped a shared dimension or read their own endpoint
- [x] Labels in five locales for the app and the create-app template
- [x] Unit tests: shared normalizers, `layoutState`, layout PUT, `listViewDimensions`
- [x] Integration: `TC-DASH-021-view-filters-layout.spec.ts`, `TC-DB2-020-view-filters.spec.ts`, `TC-DB2-021-shared-view-personal-filters.spec.ts`

Known limits after phase 3: the owner dimension is offered only when a block on the view requests customers or deals (orders alone do not offer it until phase 4); numbers follow a record change within the two-minute data cache; a pill offers "is" and "is not" with a set of values, nothing more.

Found outside the scope and fixed on 2026-11-27: a background reload of the layout (organization scope change) swapped the grid for the skeleton, also in edit mode, so every block remounted and an open filter panel closed. The draft itself was kept. See the changelog of `2026-08-05-dashboard-v2-editor-draft-undo-sharing.md`.

Deviations from the draft, all recorded above: quotes declare `createdAt` and `validUntil` only (the meaning of `placedAt` on a quote is not established); the catalog returns `dimension` plus `shared` instead of a nullable dimension; filter values read 100 values per entity instead of 500.

