# Self-Service Report Builder

Extends: .ai/specs/implemented/SPEC-011-2026-01-26-dashboard-analytics-widgets.md
Extends: .ai/specs/implemented/SPEC-010-2026-01-27-dashboard-widget-visibility.md

## 📝 TLDR

Business administrators and operations managers need to answer recurring operational questions—such as *"Show order value by account owner, only for customers from Germany, compared with the previous month, and click through to the matching orders"*—without waiting for a developer to hard-code a new dashboard widget. Today, Open Mercato's analytics engine (`AnalyticsRegistry` + `WidgetDataService`) already executes scoped aggregations, period comparisons, and Recharts visualizations, but every widget's dataset, metric, grouping, and filters are fixed in TypeScript and limited to a single table. This specification proposes a **Self-Service Report Builder** inside the `dashboards` module that extends the registered analytics catalog with allowlisted relations, per-bucket period comparison, saved & shareable report definitions, clickable record drill-down into module list views, and dashboard pinning—all built on the existing chart, filter, encryption, and RBAC primitives.

## 📝 Resolved assumptions (autonomous defaults)

This specification was authored under `om-spec-writing --autonomous`. Every architectural open question was resolved with the most reversible, lowest-blast-radius default and is surfaced below for review before implementation:

| # | Question | Applied default | Why | Confirm? |
|---|----------|-----------------|-----|----------|
| Q1 | Should the report builder live inside the existing `dashboards` module or a new standalone `reports` module? | Extend `packages/core/src/modules/dashboards` (`/backend/dashboards/reports`, `/api/dashboards/reports*`). | Reuses `AnalyticsRegistry`, `WidgetDataService`, `DashboardLayout`, `dashboards` DI, and `analytics.view` without adding a parallel analytics module or cross-module direct imports; extracting later is additive. | reversible |
| Q2 | Should registered relations, builder UI, drill-down, and dashboard pinning be one spec or split? | One cohesive spec split into 4 independently shippable phases (1: engine & catalog, 2: saved reports & builder UI, 3: drill-down drawer & list handoff, 4: dashboard pinning). | The target workflow requires relations + comparison + drill-down end to end, while phasing ensures every PR merges safely with working software. | reversible |
| Q3 | How deep should registered relations go in v1, and how do we prevent `SUM`/`COUNT` fan-out? | Max **2 declared hops** with `cardinality: 'many_to_one' \| 'one_to_one'` only (no `one_to_many` fan-out); customer primary address uses an allowlisted `one_to_one` predicate (`is_primary = true`, deterministic `DISTINCT ON`). | Guarantees aggregation totals never inflate via accidental 1-to-N joins while covering `sales:orders → customer.ownerUserId` and `customer.primaryAddress.country`. | reversible |
| Q4 | How should filters on encrypted columns (`customer_addresses.country`, `sales_orders.shipping_address_snapshot`) execute in v1? | Reuse `WidgetDataService`'s existing bounded application-side decrypt scan (`ENCRYPTED_GROUP_SCAN_LIMIT = 20_000`, fail-closed `422` on overflow and `503` when KMS/DEK is unavailable) without schema changes or plaintext shadow columns. | Preserves strict at-rest encryption guarantees and zero ciphertext leakage; optional keyed-hash or projection indexes can be added later without changing report definitions. | reversible |
| Q5 | Should clicking a chart bucket navigate directly to the module list page or open an inline drawer first? | **Two-stage drill-down**: clicking a bar/slice/row opens a `<Drawer>` showing matching records via `POST /api/dashboards/reports/drilldown`, with an **"Open in {Module} list"** button handing off to the owning module's `<DataTable>` via native filters or `?ids=` (capped at `MAX_DRILLDOWN_URL_IDS = 100`, ~3.7 KB, staying safely below 8 KB HTTP request-line limits, with an explicit truncation notice). | Works immediately for cross-relation filters (e.g. Germany + owner) that target list pages do not expose natively, while keeping all domain actions on the owning module's existing `<DataTable>`. | reversible |
| Q6 | What access level do recipients of a shared report receive in v1? | Recipients receive **view / run / duplicate ("Save a copy")** access; only the report owner or `dashboards.reports.manage_all` holders can edit or delete the original. Executing a report ALWAYS enforces the viewer's own dataset & relation `requiredFeatures`. | Prevents accidental edits to shared team reports and eliminates any risk of privilege escalation through sharing. | reversible |
| Q7 | Should EAV custom fields (`cf_*`) be queryable in v1? | **No — deferred to post-v1.** v1 is strictly scoped to registered `analytics.ts` datasets, `fieldMappings`, allowlisted `jsonbFields`, and declared `relations`. | Matches the brief's v1 boundary and avoids EAV join complexity already noted in `packages/core/src/modules/staff/analytics.ts`. | reversible |

## 📝 Problem Statement

After an Open Mercato deployment goes live, a large share of recurring change requests are not new domain features—they are new operational views and analytical breakdowns:

- *"Show order value by account owner, only for German customers, compared against last month, and let me click straight into the matching orders."*
- *"Show average quote value by sales channel for Q4, excluding cancelled quotes, shared with the Sales Leads role."*
- *"Show open deal pipeline value by stage for a specific owner, pinned to the team's dashboard."*

Today in Open Mercato:
1. **Analytics widgets are code-locked**: In `packages/core/src/modules/sales/widgets/dashboard/orders-by-status/widget.client.tsx`, `entityType: 'sales:orders'`, `metric: { field: 'id', aggregate: 'count' }`, and `groupBy: { field: 'status' }` are hard-coded. End users can only change `dateRange` and `variant` (`donut` / `pie`).
2. **Single-table ceiling**: `AnalyticsEntityConfig` (`packages/shared/src/modules/analytics.ts`) maps columns on one table only. Queries like *"orders grouped by customer's account owner (`customer_entities.owner_user_id`), filtered by customer country"* cannot be expressed because `sales:orders` has no declared relation to `customers:entities` or primary addresses.
3. **Scalar-only period comparison**: `WidgetDataService.fetchWidgetData` (`packages/core/src/modules/dashboards/services/widgetDataService.ts`) already executes a parallel comparison query, but only computes scalar `comparison.value` / `change` / `direction`—not per-group comparison buckets needed to compare each account owner against the previous month.
4. **No insight-to-action bridge**: Existing `@open-mercato/ui/backend/charts` components (`BarChart`, `LineChart`, `PieChart`, `TopNTable`) are display-only; clicking a bar or row cannot inspect the underlying records or open them in the owning module's list view with available actions.
5. **No self-service persistence or sharing**: Business admins cannot save a custom analytical view, share it with specific roles/users, or pin it to a dashboard without deploying code.

## 📝 Prior spec drift

Before designing on top of `SPEC-011-2026-01-26-dashboard-analytics-widgets.md`, we verified its contract against live code:

| Prior spec & section | What SPEC-011 says | What live code does | Code reference |
|---|---|---|---|
| `SPEC-011` § Data Models | `requiredFeatures?: string[]` is optional; no `currencyField` on `AnalyticsEntityTypeConfig`. | `requiredFeatures: string[]` is mandatory (entities missing it are skipped by `DefaultAnalyticsRegistry`); `currencyField?: string` exists and drives strict row-currency uniformity checks. | `packages/shared/src/modules/analytics.ts#L12-L43`, `packages/core/src/modules/dashboards/services/analyticsRegistry.ts#L34-L72` |
| `SPEC-011` § Architecture | Only single `POST /api/dashboards/widgets/data` SQL path described. | Live code also ships `POST /api/dashboards/widgets/data/batch`, `runWidgetDataBeforeInterceptors`, `MAX_SET_FILTER_VALUES = 200`, `MAX_WIDGET_GROUPS = 100`, and application-side encrypted group scanning (`ENCRYPTED_GROUP_SCAN_LIMIT = 20_000`) failing closed with `422` / `503`. | `packages/core/src/modules/dashboards/services/widgetDataService.ts#L59-L86`, `packages/core/src/modules/dashboards/api/widgets/data/batch/route.ts` |
| `SPEC-010` § Widget Visibility | Static catalog from `loadAllWidgets()` + `DashboardScreen` prevents adding a `widgetId` twice. | Confirmed in `DashboardScreen.tsx#L184-L187`: `availableWidgets` filters out any `widgetId` already present in `layout`. Supporting multiple pinned saved reports requires an additive `allowMultiple?: boolean` flag on `DashboardWidgetMetadata`. | `packages/ui/src/backend/dashboard/DashboardScreen.tsx#L184-L187`, `packages/shared/src/modules/dashboard/widgets.ts#L8-L21` |

## 📝 Proposed Solution

Adapt the Retool operational-app loop (**curated data → metric/grouping/filter → visual → click-through to records & actions**) directly onto Open Mercato's existing analytics primitives—without building a second charting library or an unrestricted SQL join engine.

### Market-leader comparison (research summary)

| Reference product | What it gets right that we adopt | Complexity we deliberately skip in v1 |
|---|---|---|
| **Metabase** (Query Builder) | Guided step-by-step builder (Dataset → Metric → Group → Filter → Compare → Visualize), semantic labels over raw column names, and click-through drill-through ("View these records"). | Free-form SQL editor, arbitrary ad-hoc multi-table joins, custom formula language, scheduled email/Slack digests. |
| **Lightdash / Cube** (Semantic Layer) | Developer-registered datasets, typed fields, and explicit cardinality-safe join declarations that prevent `SUM`/`COUNT` fan-out and enforce per-dataset ACLs. | External YAML/dbt compilation layer, separate query microservice, materialized rollup tables. |
| **Retool** (Operational tooling) | Closing the loop from chart bucket → actionable record list so operators act directly on the filtered slice (approve, fulfill, export, open detail). | Arbitrary JS transformers, custom canvas layout scripting, raw SQL writeback queries. |

### Alternatives considered and rejected

1. **Arbitrary SQL / dynamic join builder across all ORM tables**: Rejected for v1. Arbitrary joins expose unintended tables, risk tenant-scope omissions, break on encrypted columns, and create silent `SUM` inflation on 1-to-N joins. Allowlisted declarations in module `analytics.ts` files preserve module isolation and strict RBAC.
2. **Forking or replacing `@open-mercato/ui/backend/charts`**: Rejected. Open Mercato already ships DS-compliant `KpiCard`, `BarChart`, `LineChart`, `PieChart`, and `TopNTable` with loading/error/empty states and semantic `chart-*` tokens. Adding optional click callbacks (`onItemClick` / `onRowClick`) keeps one charting stack.
3. **Duplicating target module actions inside the report builder**: Rejected. Re-implementing order status changes, shipments, or exports inside `dashboards` would violate module isolation. The two-stage drill-down (`<Drawer>` preview → **"Open in Orders list"** with `?ids=` / native filters) hands off cleanly to the owning module's existing `<DataTable>`.

## 📝 Delta

### Capability: self-service-reports

#### ADDED Requirement: Registered analytics catalog discovery
The system SHALL expose an authenticated catalog endpoint returning only registered datasets, fields, allowlisted JSONB leaves, and declared 1–2 hop relations for which the caller holds all required ACL features.

##### Scenario: Catalog hides unauthorized datasets and relations
- WHEN a user with `analytics.view` and `sales.orders.view` (but without `customers.view`) calls `GET /api/dashboards/analytics/catalog`
- THEN `sales:orders` is returned with its own mapped fields and `shippingAddressSnapshot.country` / `region` leaves, while the `customer` relation (requiring `customers.view`) is omitted from the catalog response.

#### ADDED Requirement: Registered-relation grouping and filtering
The system SHALL allow analytics queries and saved reports to group by and filter on fields reached through declared `many_to_one` and `one_to_one` relations (up to 2 hops), enforcing tenant/organization scoping, soft-delete filtering, relation ACL checks, and fail-closed encrypted-field handling on every joined table.

##### Scenario: Orders value by account owner for German customers
- WHEN an authorized user runs a report on `sales:orders` with `metric: { field: 'grandTotalGrossAmount', aggregate: 'sum' }`, `groupBy: { field: 'customer.ownerUserId', resolveLabels: true }`, `filters: [{ field: 'customer.primaryAddress.country', operator: 'eq', value: 'DE' }]`, and `dateRange: { field: 'placedAt', preset: 'this_month' }`
- THEN the system verifies `sales.orders.view` and `customers.view`, joins `customer_entities` and primary `customer_addresses` scoped to the caller's tenant and organization(s), decrypts encrypted country/owner-name values safely (failing closed with `422` above `ENCRYPTED_GROUP_SCAN_LIMIT` or `503` if KMS is unavailable), and returns summed order values per account owner with decrypted display names and uniform-currency metadata.

##### Scenario: Undeclared relation or cross-tenant join attempt is rejected
- WHEN a request references a relation path not declared in `AnalyticsRegistry` (e.g. `customer.activities.body`) or a relation whose `requiredFeatures` the caller lacks
- THEN the system rejects the request with `400` (invalid field/relation) or `403` (missing feature) and executes no query.

#### ADDED Requirement: Per-bucket period-over-period comparison
The system SHALL return optional per-bucket comparison values (`comparison.value`, `comparison.change`, `comparison.direction`) on grouped `WidgetDataResponse.data` items when both `groupBy` and `comparison` are requested.

##### Scenario: Compare orders by owner against previous month
- WHEN a grouped query includes `dateRange: { field: 'placedAt', preset: 'this_month' }` and `comparison: { type: 'previous_period' }`
- THEN each returned group item includes its current-period `value` alongside `comparison: { value, change, direction }` computed from the previous-month bucket with the same `groupKey`, and the overall response retains its existing top-level `comparison` object.

#### ADDED Requirement: Saved report CRUD and role/user sharing
The system SHALL allow authorized users to create, update, soft-delete, duplicate, and undo saved report definitions with visibility `private`, `shared` (explicit users and/or roles in the same tenant/organization), or `organization`, while always enforcing dataset and relation ACLs at execution time.

##### Scenario: Shared report respects recipient dataset permissions
- WHEN Admin shares a `sales:orders` report with Role "Support" and a user in Role "Support" lacks `customers.view` (needed by the report's `customer.ownerUserId` grouping)
- THEN the report appears in the user's shared library as read-only, and opening it shows an explicit permission notice (`403`) rather than leaking aggregated customer-owner data.

##### Scenario: Concurrent edit conflict on a saved report
- WHEN two admins open the same saved report and the second saves after the first has updated it
- THEN the write returns `409 Conflict` via optimistic locking (`updatedAt`) and surfaces `surfaceRecordConflict` without silently overwriting the first admin's changes.

#### ADDED Requirement: Interactive drill-down from report result to record list
The system SHALL allow users to click any chart bar, slice, KPI card, or summary table row to open a drill-down `<Drawer>` listing the matching records for that bucket, and to hand off those matching records into the owning module's list view with all available module actions.

##### Scenario: Click account owner bar to inspect and open German orders
- WHEN a user clicks the bar for account owner "Anna Nowak" in the German orders report
- THEN a `<Drawer>` opens with the matching orders returned by `POST /api/dashboards/reports/drilldown` (respecting the exact report filters, date range, bucket key, and tenant/org scope), each row links to `/backend/sales/orders/{id}`, and clicking "Open in Sales Orders" navigates to `/backend/sales/orders` narrowed to those matching orders (with an explicit notice when total matches exceed `MAX_DRILLDOWN_URL_IDS = 100`).

#### ADDED Requirement: Pin saved reports to user dashboard
The system SHALL allow users with `dashboards.configure` and `dashboards.reports.view` to pin one or more saved reports onto their `DashboardScreen` using the `dashboards.saved-report` widget, fetching data through `WidgetDataBatchProvider`.

##### Scenario: Multiple distinct saved reports pinned on one dashboard
- WHEN a user pins Report A and Report B onto their dashboard
- THEN both widgets coexist in `DashboardLayout`, execute through `/api/dashboards/widgets/data/batch`, allow inline date-range override, and support click-to-drill-down.

#### MODIFIED Requirement: Dashboard widget catalog multiple-instance support
The system SHALL allow `DashboardScreen` and `PUT /api/dashboards/layout` to host multiple layout items sharing the same `widgetId` when that widget declares `allowMultiple: true` in `DashboardWidgetMetadata`, while preserving single-instance deduplication for all existing widgets whose `allowMultiple` is unset or `false`.

##### Scenario: Existing single-instance widget behavior preserved
- WHEN a widget without `allowMultiple: true` (e.g. `sales.dashboard.ordersByStatus`) is already in `DashboardLayout`
- THEN `DashboardScreen` continues to exclude it from the "Add widget" picker, whereas `dashboards.saved-report` (`allowMultiple: true`) remains addable for each distinct saved report.

Frozen by: `packages/ui/src/backend/dashboard/__tests__/DashboardScreen.test.tsx`, `packages/core/src/modules/dashboards/api/layout/__tests__/route.test.ts`

#### MODIFIED Requirement: Sales documents list multi-ID filtering
The system SHALL support filtering `/api/sales/orders` and `/api/sales/quotes` (via shared `packages/core/src/modules/sales/api/documents/factory.ts`) and `SalesDocumentsTable` (`/backend/sales/orders`, `/backend/sales/quotes`) by `?ids=uuid1,uuid2,...` (validated with `isUuidListParam` / `parseIdsParam` / `mergeIdFilter`, capped at `MAX_IDS_PER_REQUEST = 200` on the API and `MAX_DRILLDOWN_URL_IDS = 100` in drill-down URLs, failing closed to zero rows on malformed-only lists) alongside all existing document list filters.

##### Scenario: Orders list opens pre-narrowed from report drill-down
- WHEN `/backend/sales/orders?ids=<id1>,<id2>` is opened
- THEN `SalesDocumentsTable` passes `ids` to `/api/sales/orders`, displays an active drill-down filter chip with a "Clear filter" action, and enables all existing order row actions, bulk actions, and exports on the narrowed result set.

Frozen by: `packages/core/src/modules/sales/api/orders/__tests__/route.test.ts`, `packages/core/src/modules/sales/api/quotes/__tests__/route.test.ts`

## 📝 Architecture

### System reach and module boundaries

Everything in this feature extends the existing `dashboards` module and additive contracts in `@open-mercato/shared` and `@open-mercato/ui`—no new parallel analytics service, no cross-module ORM relations, and graceful degradation when optional domain modules (`sales`, `customers`, `catalog`, `staff`) are disabled.

```mermaid
flowchart LR
    classDef existing fill:#e5e7eb,color:#111,stroke:#9ca3af
    classDef updated fill:#fef3c7,color:#111,stroke:#d97706
    classDef newComp fill:#2f6feb,color:#fff,stroke:#1b4fb0

    M["Domain modules analytics.ts\n(sales, customers, catalog, staff)"]:::updated
    REG["AnalyticsRegistry\n(dashboards/services)"]:::updated
    WDS["WidgetDataService +\nRelation & Encrypted Filter Engine"]:::updated
    SR["SavedReportService +\nSavedReport / Share Entities"]:::newComp
    DD["ReportDrillDownService\n(/api/dashboards/reports/drilldown)"]:::newComp
    CAT["Catalog API\n(/api/dashboards/analytics/catalog)"]:::newComp
    UI["Report Builder & Library UI\n(/backend/dashboards/reports/*)"]:::newComp
    CHARTS["@open-mercato/ui/backend/charts\n(Bar/Line/Pie/Kpi/TopN + onItemClick)"]:::updated
    DASH["DashboardScreen +\ndashboards.saved-report widget"]:::updated
    ORDERS["Owning Module List\n(e.g. /backend/sales/orders?ids=...)"]:::existing

    M -->|"auto-discovered via yarn generate"| REG
    REG --> CAT
    REG --> WDS
    REG --> DD
    CAT --> UI
    SR --> UI
    UI --> WDS
    UI --> CHARTS
    CHARTS -->|"bucket click"| DD
    DD -->|"Open in list (?ids=...)"| ORDERS
    SR -->|"pin reportId"| DASH
    DASH -->|"batched useWidgetData"| WDS
```

**Takeaway:** Domain modules stay completely decoupled from `dashboards`—they only declare optional `relations`, `jsonbFields`, and `drillDown` metadata inside their own `analytics.ts` file. `dashboards` owns the builder UI, saved report persistence, sharing, query execution, and drill-down drawer, and delegates record-level actions back to each owning module's existing list route.

### Cross-module touchpoints & decoupling

| Touchpoint | Sanctioned mechanism | Owner | Module-absent behavior |
|---|---|---|---|
| Domain datasets, relations & drill-down metadata | Auto-discovered `<module>/analytics.ts` via `yarn generate` | Each domain module (`sales`, `customers`, etc.) | Dataset/relation simply does not appear in `AnalyticsRegistry` or catalog. |
| Cross-module label resolution (`ownerUserId → users.name`, `customerEntityId → customer_entities.display_name`) | Declared `labelResolvers` resolved via `findWithDecryption` with tenant/org scope | `dashboards` (`WidgetDataService`) | Falls back to unlabelled group key or omits relation when target module is absent. |
| Saved report shares referencing users & roles | Foreign key UUID (`principal_id`) + `principal_type` (`'user' \| 'role'`), read via `findWithDecryption` against `auth` entities | `dashboards` (`SavedReportService`) | Deleted/missing principal IDs are skipped gracefully on read. |
| Base currency detection | Existing soft-optional `resolveOptionalBaseCurrencyResolver(container)` | `dashboards` | Renders `UnlabelledAmountNotice` when `currencies` module is absent or rows mix currencies. |
| Drill-down to target list page | Declarative `drillDown.listPath` + `?ids=` query parameter on target CRUD route | Owning module declares `drillDown`; `dashboards` builds link | If a dataset omits `drillDown`, the chart stays interactive-read-only with no broken link. |
| Query interceptors | Existing `runWidgetDataBeforeInterceptors` invoked on both `preview` and `drilldown` | `dashboards` | Any module intercepting `dashboards/widgets/data` automatically governs report previews and drill-downs. |

### Relation & Encrypted-Filter Query Engine

1. **Typed allowlisted relation contract (`@open-mercato/shared/modules/analytics`)**:
   ```ts
   export type AnalyticsRelationConfig = {
     targetEntityId: string
     localField: string
     foreignField: string
     cardinality: 'many_to_one' | 'one_to_one'
     organizationScoped?: boolean          // default true — adds rel.organization_id = ANY(?::uuid[])
     softDeletable?: boolean               // default true — adds rel.deleted_at IS NULL
     filterWhere?: Array<{ column: string; value: string | number | boolean }> // structured equality predicates only; no raw SQL
     orderBy?: Array<{ column: string; direction: 'asc' | 'desc' }>            // for one_to_one LATERAL tie-breaking (+ implicit id DESC)
     requiredFeatures?: string[]
     labelKey?: string
   }
   ```
2. **Allowlisted join planner (`packages/core/src/modules/dashboards/lib/relations.ts`)**:
   - Parses dot-separated field paths (e.g. `customer.ownerUserId`, `customer.primaryAddress.country`, `shippingAddressSnapshot.country`).
   - **Strict JSONB allowlist**: JSONB leaf paths are accepted **only** when the base field has `type: 'jsonb'` AND the exact leaf path is declared in `AnalyticsFieldMapping.jsonbFields` (`assertSafeIdentifier` runs additionally as defense-in-depth). Undeclared JSONB keys (e.g. street, phone, email, tax ID inside address snapshots) are rejected with `400` so PII leaves can never be probed ad hoc.
   - Enforces a hard ceiling of `MAX_RELATION_HOPS = 2`, rejects cycles, rejects any hop whose `cardinality` is not `'many_to_one' | 'one_to_one'`, and validates every table/column identifier with `assertSafeIdentifier`.
   - Emits deterministic aliases (`rel_0`, `rel_1`) with **mandatory per-alias scope predicates** (`rel_i.tenant_id = ?`, `rel_i.organization_id = ANY(?::uuid[])` when `organizationScoped !== false`, `rel_i.deleted_at IS NULL` when `softDeletable !== false`):
     - `many_to_one` emits a direct scoped `LEFT JOIN`.
     - `one_to_one` with `filterWhere` (e.g. `customer_addresses` where `is_primary = true`) emits `LEFT JOIN LATERAL (SELECT ... FROM "table" WHERE foreign_col = parent.local_col AND tenant_id = ? AND organization_id = ANY(?::uuid[]) AND ... ORDER BY ..., id DESC LIMIT 1) AS rel_i ON true` so PostgreSQL uses the `(tenant_id, organization_id, entity_id)` index per matched base row without a full-table sort and can **never** duplicate a base row.
   - Collects the union of `requiredFeatures` across the base entity and every traversed relation; the API layer verifies `rbacService.userHasAllFeatures(...)` before building SQL.
3. **Per-bucket comparison alignment (`WidgetDataService`)**:
   - For **categorical `groupBy`** with `limit` (Top N): after fetching the current period's top-N buckets (`mainGroupKeys`), execute the comparison-period aggregation constrained to `groupKey IN (...mainGroupKeys)` without an independent `LIMIT`, guaranteeing that buckets ranked `#(N+1)+` in the prior period still receive their true prior-period value instead of a false `null`.
   - For **time-bucketed `groupBy`** (`granularity: 'day' | 'week' | 'month' | 'quarter' | 'year'`): align comparison buckets to current buckets by shifted period offset/index rather than exact ISO date-string equality.
   - If **either** the current period or the comparison period overflows `ENCRYPTED_GROUP_SCAN_LIMIT`, the entire request fails closed with `422 WidgetDataScanLimitError`.
4. **Encrypted column detection across base + joined tables & SQL-NULL parity**:
   - Before executing SQL `WHERE` or `GROUP BY`, `WidgetDataService` maps every referenced field (including JSONB leaf paths → owning entity + base JSONB `dbColumn`) and computes the **union** of `TenantDataEncryptionService.getEncryptedFieldNames(entityId, tenantId, orgId, { ignoreRuntimeHealth: true })` across every `orgId` in `scope.organizationIds` (plus `null` tenant-default map).
   - **Fast path (all filter & groupBy columns are plaintext)**: executes single parameterized PostgreSQL query.
   - **Encrypted path (any filter or groupBy column—on base or joined table—is encrypted at rest)**: pushes all plaintext predicates (tenant, org, `deleted_at`, date range, plaintext filters) into SQL, selects the needed raw column values (capped at `ENCRYPTED_GROUP_SCAN_LIMIT + 1 = 20_001` rows), decrypts with `getReadDeks(tenantId)` before extracting any JSONB leaf, evaluates encrypted filters + groups in memory using `ExactDecimal`, and **fails closed** with `422 WidgetDataScanLimitError` on overflow or `503 WidgetDataEncryptionUnavailableError` if KMS/DEK is unavailable.
   - **SQL three-valued `NULL` parity**: the in-memory encrypted filter evaluator enforces exact SQL `NULL` semantics (`eq`/`neq`/`gt`/`gte`/`lt`/`lte`/`in`/`not_in` against `NULL`—including unmatched `LEFT JOIN` rows—evaluate to `false`; only `is_null` matches `NULL` and `is_not_null` matches non-null), verified by differential tests against the SQL path.
   - **Drill-down parity**: `ReportDrillDownService` uses the **exact same** relation planner and encrypted-predicate evaluator to select matching base record IDs (`ORDER BY dateColumn DESC, id DESC`), guaranteeing that clicking a bucket of 18 orders always shows those exact 18 orders.

### Caching & Performance Strategy

| Endpoint / Operation | Cache Strategy | TTL | Tenant/Org Scope & Tags | Invalidation & Miss Behavior |
|---|---|---|---|---|
| `GET /api/dashboards/analytics/catalog` | DI `container.resolve('cache')` | 300s | Key includes `tenantId`, `organizationIds`, sorted hash of granted analytics features; tags: `tenant:<id>`, `analytics-catalog` | Miss recomputes from in-memory `AnalyticsRegistry` (<2ms); invalidated on module registration. |
| `POST /api/dashboards/reports/preview` & `/api/dashboards/widgets/data` | DI `cache` (existing `WidgetDataService`) | 120s (`WIDGET_DATA_CACHE_TTL`) | Key hashes the **post-resolution, post-interceptor** `WidgetDataRequest` + `{ tenantId, organizationIds }` (+ `userId` whenever an interceptor mutated the request) so user-narrowing interceptors cannot poison cross-user cache entries; tags: `tenant:<id>`, `org:<id>`, `widget-data`, `widget-data:<entityType>` | Miss runs aggregation query; inherits existing `widget-data` tag invalidation on domain writes. |
| `GET /api/dashboards/reports` & `[id]` | DI `cache` (short read cache) or direct indexed query | 60s | Key includes `tenantId`, `organizationIds`, `userId`, sorted role-ids hash; tags: `tenant:<id>`, `org:<id>`, `saved-reports` | Every write command (`create`/`update`/`delete`/`duplicate`) invalidates `saved-reports` + `saved-report:<id>` for `tenant:<id>` / `org:<id>`. |
| `POST /api/dashboards/reports/drilldown` | No cross-user cache (live operational list) | 0s | Scoped query with `LIMIT pageSize + 1` (max `pageSize <= 100`) | Direct DB execution; encrypted filter scan bounded at 20,000 base rows (`422` above cap). |

**Query cardinality & indexes**:
- Base analytics tables already index `(tenant_id, organization_id, placed_at/created_at)`; Phase 1 adds a verification check / covering partial index on `customer_addresses (tenant_id, organization_id, entity_id) WHERE is_primary = true` if absent, and `sales_orders (tenant_id, organization_id, customer_entity_id, placed_at) WHERE deleted_at IS NULL`.
- `dashboard_saved_reports` and `dashboard_saved_report_shares` are small tenant-scoped configuration tables (typically <500 rows/org); all list endpoints paginate (`pageSize <= 100`) and avoid `N+1` queries by batch-fetching share principals in 2 queries (one for users via `findWithDecryption`, one for roles).
- Foreground execution is justified because SQL aggregations return ≤100 groups (`MAX_WIDGET_GROUPS`) and encrypted scans are hard-capped at `20_000` rows. Background worker export/scheduling is explicitly out of scope for v1.

## 📝 Data Model

### New entities in `packages/core/src/modules/dashboards/data/entities.ts`

#### 1. `SavedReport` (`tableName: 'dashboard_saved_reports'`)

| Column | Type | Constraints | Notes |
|---|---|---|---|
| `id` | `uuid` | PK, `gen_random_uuid()` | Report identifier |
| `tenant_id` | `uuid` | `NOT NULL` | Tenant isolation boundary |
| `organization_id` | `uuid` | `NOT NULL` | Mandatory organization scope |
| `owner_user_id` | `uuid` | `NOT NULL` | Creator user UUID (FK ID only, no ORM relation to `auth.User`) |
| `name` | `text` | `NOT NULL` | Display title (max 160 chars via Zod) |
| `description` | `text` | `NULL` | Optional business description (max 500 chars) |
| `entity_type` | `text` | `NOT NULL` | Registered dataset ID (e.g. `sales:orders`) |
| `definition_json` | `jsonb` | `NOT NULL` | Schema-versioned `SavedReportDefinition` (`version: 1`, bounded arrays: max 12 filters, max 100 group limit) |
| `visibility` | `text` | `NOT NULL`, default `'private'` | `'private' \| 'shared' \| 'organization'` |
| `created_at` | `timestamptz` | `NOT NULL`, default `now()` | Audit timestamp |
| `updated_at` | `timestamptz` | `NOT NULL`, default `now()` | Optimistic locking version (`If-Unmodified-Since` / `updatedAt`) |
| `deleted_at` | `timestamptz` | `NULL` | Soft delete (undoable) |

Indexes:
- `dashboard_saved_reports_scope_idx` on `(tenant_id, organization_id, updated_at DESC) WHERE deleted_at IS NULL`
- `dashboard_saved_reports_owner_idx` on `(tenant_id, organization_id, owner_user_id) WHERE deleted_at IS NULL`
- `dashboard_saved_reports_entity_idx` on `(tenant_id, organization_id, entity_type) WHERE deleted_at IS NULL`

#### 2. `SavedReportShare` (`tableName: 'dashboard_saved_report_shares'`)

| Column | Type | Constraints | Notes |
|---|---|---|---|
| `id` | `uuid` | PK, `gen_random_uuid()` | Share row ID |
| `report_id` | `uuid` | `NOT NULL`, FK → `dashboard_saved_reports(id)` ON DELETE CASCADE | Same-module relation |
| `tenant_id` | `uuid` | `NOT NULL` | Tenant isolation |
| `organization_id` | `uuid` | `NOT NULL` | Organization scope |
| `principal_type` | `text` | `NOT NULL` | `'user' \| 'role'` |
| `principal_id` | `uuid` | `NOT NULL` | Target user or role UUID (FK ID only, no cross-module ORM relation) |
| `created_at` | `timestamptz` | `NOT NULL`, default `now()` | Audit timestamp |
| `updated_at` | `timestamptz` | `NOT NULL`, default `now()` | Optimistic locking |
| `deleted_at` | `timestamptz` | `NULL` | Soft delete |

Indexes:
- `dashboard_saved_report_shares_live_uq` UNIQUE partial index on `(report_id, principal_type, principal_id) WHERE deleted_at IS NULL`
- `dashboard_saved_report_shares_principal_idx` on `(tenant_id, organization_id, principal_type, principal_id) WHERE deleted_at IS NULL`

#### Data Model Graph

```mermaid
flowchart LR
    classDef newEntity fill:#2f6feb,color:#fff,stroke:#1b4fb0
    classDef existingEntity fill:#e5e7eb,color:#111,stroke:#9ca3af

    entity_1["SavedReport\n(dashboard_saved_reports)"]:::newEntity
    entity_2["SavedReportShare\n(dashboard_saved_report_shares)"]:::newEntity
    entity_3["DashboardLayout\n(dashboard_layouts)"]:::existingEntity
    entity_4["User\n(users — FK ID only)"]:::existingEntity
    entity_5["Role\n(roles — FK ID only)"]:::existingEntity

    entity_1 -->|"1-n (same-module FK)"| entity_2
    entity_1 -.->|"n-1 owner_user_id (FK ID)"| entity_4
    entity_2 -.->|"n-1 principal_id when user (FK ID)"| entity_4
    entity_2 -.->|"n-1 principal_id when role (FK ID)"| entity_5
    entity_3 -.->|"n-n settings.reportId in layout_json"| entity_1
```

### Sensitive data & encryption

- `dashboard_saved_reports` and `dashboard_saved_report_shares` store workspace configuration metadata and opaque UUIDs—no PII columns, credentials, or contact records—so they do not require `encryption.ts` field entries (consistent with `dashboard_layouts` and `perspectives`).
- When resolving share targets (`auth:user`) or grouped/filtered analytics columns (`sales:sales_order` snapshots, `customers:customer_entity.display_name`, `customers:customer_address.country`, `auth:user.name`), **all reads MUST go through `findWithDecryption` or `WidgetDataService`'s `TenantDataEncryptionService` path**—never raw SQL plaintext assumptions or hand-rolled crypto.
- Report `definition_json` is validated by strict Zod schemas and never echoed into raw HTML (eliminating XSS vectors).

### Commands & Undo Contract

All writes in `dashboards` execute through registered `CommandHandler`s (`packages/core/src/modules/dashboards/commands/reports.ts`) using singular command IDs and `withAtomicFlush` / transactional `em`. **`SavedReport` is the optimistic-lock aggregate root**: share edits mutate `SavedReport.updatedAt` in the same transaction so `ReportBuilderClient` and `ReportShareDialog` validate a single `updatedAt` token without false `409`s.

- **Write-time sharing authorization**: Inside the update transaction, compare the effective visibility and active set of (principal type, principal ID) pairs with the persisted report after acquiring the optimistic lock. Omitted fields retain their current values. Require `dashboards.reports.share` for any effective change, including revocations and visibility reductions. `dashboards.reports.manage_all` bypasses ownership only and does not grant sharing permission. Apply the same check to update undo when it would restore visibility or shares. An unauthorized write returns `403` before changing the report or share rows, emitting events, or invalidating caches. Definition-only updates and unchanged sharing fields remain valid for owners with `dashboards.reports.create`.
- **Write-time principal validation**: `dashboards.report.create` and `dashboards.report.update` verify that every `shares[].principalId` resolves to an active `User` or `Role` within the caller's `tenant_id` (and accessible organization scope for users), returning a uniform `400 Invalid share target` without leaking whether an unknown UUID belongs to another tenant.
- **Multi-organization ("All organizations") scope**: Creating a saved report requires a concrete active `organization_id` (`400` if none is selected in the workspace switcher); listing reports under "All organizations" returns visible reports across the caller's `organizationIds`; executing a saved report always scopes data queries to the caller's active `organizationIds` (intersected with the caller's RBAC org scope).

| Command ID | Payload | Undo behavior | Side effects & reversibility |
|---|---|---|---|
| `dashboards.report.create` | `SavedReportCreateInput` + optional `shares` | Soft-deletes the created `SavedReport` and the exact `createdShareIds` created by this command. | Emits `dashboards.report.created` (append-only audit/event, non-reversible); invalidates `saved-reports` cache tag (re-invalidated on undo). |
| `dashboards.report.update` | `id`, `updatedAt` (optimistic lock), patched fields + optional `shares` | Restores exact `before` snapshot of `SavedReport` and reconciles `SavedReportShare` rows by soft-deleting added IDs and un-deleting only the exact `removedShareIds` (avoiding `dashboard_saved_report_shares_live_uq` collisions). | Emits `dashboards.report.updated` + `dashboards.report.shared` if shares changed; invalidates `saved-reports` + `saved-report:<id>`. |
| `dashboards.report.delete` | `id`, `updatedAt` | Restores `deletedAt = null` on `SavedReport` and **only** the exact `activeShareIds` captured in the pre-delete snapshot (never resurrecting shares that had been revoked prior to deletion). | Emits `dashboards.report.deleted`; invalidates `saved-reports` + `saved-report:<id>`. Pinned `DashboardLayout` tiles referencing a deleted report render a non-destructive "Report deleted — remove tile" empty state rather than mutating other users' layouts. |
| `dashboards.report.duplicate` | `sourceReportId`, optional `name` | Runs `assertCanViewSavedReport(sourceReportId)` before cloning into caller's private report; undo soft-deletes the newly created copy. | Emits `dashboards.report.created`; invalidates `saved-reports`. |

### Events (`packages/core/src/modules/dashboards/events.ts`)

Declared via `createModuleEvents({ moduleId: 'dashboards', events } as const)` with singular IDs:
- `dashboards.report.created`
- `dashboards.report.updated`
- `dashboards.report.deleted`
- `dashboards.report.shared`

### ACL features (`packages/core/src/modules/dashboards/acl.ts`)

Additive feature IDs (wired into `dashboards/setup.ts` `defaultRoleFeatures`):
- `dashboards.reports.view` — View & run saved reports and open the report builder preview (default: `admin`, `employee`)
- `dashboards.reports.create` — Create, edit, duplicate, and delete own saved reports (default: `admin`, `employee`)
- `dashboards.reports.share` — Share saved reports with users, roles, or organization (default: `admin`)
- `dashboards.reports.manage_all` — Edit or delete any saved report in the organization (default: `admin`)

## 📝 API Contracts

All routes export `metadata` (per-method `requireAuth` and `requireFeatures`) and `openApi: OpenApiRouteDoc`, validate all inputs with Zod schemas in `packages/core/src/modules/dashboards/data/validators.ts`, and scope every query to `tenantId` + `organizationId(s)`.

**Shared visibility authorization guard (`assertCanViewSavedReport`)**: Every route that accepts a `reportId` (`GET /reports/[id]`, `POST /reports/[id]/duplicate`, `POST /reports/[id]/pin`, `POST /reports/preview` with `reportId`, and `POST /reports/drilldown` with `reportId`) MUST execute `assertCanViewSavedReport(em, { reportId, userId, roleIds, tenantId, organizationIds, canManageAll })` before reading or executing the report. Reports invisible to the caller (e.g. another user's `private` report or foreign-tenant ID) return **`404 Not Found`** so private report UUIDs cannot be enumerated (preventing IDOR).

### 1. `GET /api/dashboards/analytics/catalog`

- **Auth**: `requireAuth: true`, `requireFeatures: ['analytics.view']`
- **Response (`200`)**:
  ```ts
  {
    datasets: Array<{
      entityId: string              // e.g. 'sales:orders'
      labelKey: string
      descriptionKey?: string
      defaultDateField: string
      currencyField?: string
      supportsDrillDown: boolean
      drillDownListPath?: string
      fields: Array<{
        path: string                // e.g. 'grandTotalGrossAmount', 'shippingAddressSnapshot.country', 'customer.ownerUserId'
        labelKey: string
        type: 'numeric' | 'text' | 'uuid' | 'timestamp' | 'jsonb'
        roles: Array<'metric' | 'dimension' | 'filter' | 'date'>
        relationPath?: string[]     // e.g. ['customer'] or ['customer', 'primaryAddress']
        hasLabelResolver: boolean
        valueOptions?: { kind: 'dictionary' | 'enum' | 'entity'; ... }
      }>
      relations: Array<{
        key: string                 // e.g. 'customer'
        labelKey: string
        targetEntityId: string
        cardinality: 'many_to_one' | 'one_to_one'
      }>
    }>
  }
  ```
- **Errors**: `401`, `403`, `500`.

### 2. `GET / POST / PUT / DELETE /api/dashboards/reports`

- Implemented via `makeCrudRoute` (`packages/core/src/modules/dashboards/api/reports/route.ts`) with `indexer: { entityType: 'dashboards:saved_report' }`, optimistic locking (`updatedAt`), and command handlers above.
- **Visibility pre-filtering on `GET`**: Inside `list.buildFilters`, `SavedReportVisibilityService.resolveVisibleReportIds(...)` queries live report IDs visible to the caller (`ownerUserId = me`, OR `visibility = 'organization'`, OR active `SavedReportShare` matching caller's `userId` or role IDs within `tenantId` + `organizationIds`, OR all org reports if caller holds `dashboards.reports.manage_all`) and narrows the `makeCrudRoute` query via `mergeIdFilter` — keeping full `QueryEngine` pagination/sorting/search while enforcing share-table visibility accurately.
- **Auth**:
  - `GET`: `requireFeatures: ['dashboards.reports.view']`. Pagination capped at `pageSize <= 100`.
  - `POST`: `requireFeatures: ['dashboards.reports.create']` (+ `dashboards.reports.share` if `visibility !== 'private'` or `shares.length > 0`).
  - `PUT` / `DELETE`: `requireFeatures: ['dashboards.reports.create']` AND (caller is `ownerUserId` OR holds `dashboards.reports.manage_all`) (otherwise `403`). `PUT` additionally requires `dashboards.reports.share` for an effective visibility or membership change, as enforced by the command.
- **`SavedReportDefinition` Zod contract** (`definition_json`):
  ```ts
  {
    version: z.literal(1),
    metric: z.object({
      field: z.string().min(1),
      aggregate: z.enum(['count', 'sum', 'avg', 'min', 'max']),
    }),
    groupBy: z.object({
      field: z.string().min(1),
      granularity: dateGranularitySchema.optional(),
      limit: z.number().int().min(1).max(100).optional(),
      resolveLabels: z.boolean().optional(),
    }).optional(),
    filters: z.array(widgetDataFilterSchema).max(12).default([]),
    dateRange: z.object({
      field: z.string().min(1),
      preset: dateRangePresetSchema,
    }).optional(),
    comparison: z.object({
      type: z.enum(['previous_period', 'previous_year']),
    }).optional(),
    presentation: z.object({
      chartType: z.enum(['bar', 'line', 'pie', 'kpi', 'table']),
      layout: z.enum(['vertical', 'horizontal']).optional(),
      variant: z.enum(['pie', 'donut']).optional(),
      showArea: z.boolean().optional(),
      showLegend: z.boolean().optional(),
    }),
  }
  ```
- **Errors**: `400` (invalid definition / undeclared field / invalid share principal), `401`, `403`, `404`, `409` (optimistic lock conflict), `500`.

### 2b. `GET /api/dashboards/reports/[id]` and `POST /api/dashboards/reports/[id]/duplicate`

- **`GET /api/dashboards/reports/[id]`**:
  - **Auth**: `requireAuth: true`, `requireFeatures: ['dashboards.reports.view']` + `assertCanViewSavedReport` (`404` when private/invisible).
  - **Response (`200`)**: Full `SavedReport` (including `updatedAt` for optimistic locking), `canEdit: boolean`, `canShare: boolean`, and resolved `shares: Array<{ principalType: 'user' | 'role'; principalId: string; label: string }>` (user names decrypted via `findWithDecryption`).
- **`POST /api/dashboards/reports/[id]/duplicate`**:
  - **Auth**: `requireAuth: true`, `requireFeatures: ['dashboards.reports.view', 'dashboards.reports.create']` + `assertCanViewSavedReport` (`404` when invisible).
  - **Request**: `{ name?: string }` (defaults to translated `"{originalName} (Copy)"`).
  - **Execution**: Runs `dashboards.report.duplicate` command via `runRouteMutationGuards` (`resourceKind: 'dashboards.saved_report'`, `operation: 'create'`), creating a new `private` copy owned by the caller.
  - **Response (`201`)**: `{ id: string, name: string, updatedAt: string }`.

### 3. `POST /api/dashboards/reports/preview`

- **Auth**: `requireAuth: true`, `requireFeatures: ['analytics.view', 'dashboards.reports.view']` + `assertCanViewSavedReport` (when `reportId` is provided) + dataset & traversed-relation `requiredFeatures`.
- **Request**: Discriminated union — `{ reportId: uuid, overrides?: { dateRange?, comparison? } }` OR inline `{ entityType, metric, groupBy?, filters?, dateRange?, comparison? }`.
- **Execution**: Runs `runWidgetDataBeforeInterceptors`, then `WidgetDataService.fetchWidgetData(...)`.
- **Response (`200`)**: Extended `WidgetDataResponse` where each `data[]` item additively carries optional:
  ```ts
  comparison?: {
    value: number | null
    change: number
    direction: 'up' | 'down' | 'unchanged'
  }
  ```
  plus `metadata.comparisonPeriod?: { start: string; end: string }` and `metadata.currentPeriod?: { start: string; end: string }`.
- **Errors**: `400`, `401`, `403`, `404` (unknown or invisible `reportId`), `422` (encrypted scan limit exceeded), `503` (KMS/DEK unavailable), `500`.

### 4. `POST /api/dashboards/reports/drilldown`

- **Auth**: `requireAuth: true`, `requireFeatures: ['analytics.view', 'dashboards.reports.view']` + `assertCanViewSavedReport` (when `reportId` is provided) + dataset & traversed-relation `requiredFeatures`.
- **Request**: Discriminated union (mutually exclusive `reportId` vs inline `query`, preventing precedence ambiguity):
  ```ts
  (
    | { reportId: string; overrides?: { dateRange?: WidgetDataRequest['dateRange']; comparison?: WidgetDataRequest['comparison'] } }
    | { query: WidgetDataRequest }
  ) & {
    bucket?: {                  // omitted when drilling down from KPI total
      groupKey: string | number | null
      period?: 'current' | 'comparison'
    }
    page?: number               // default 1
    pageSize?: number           // default 20, max 100
  }
  ```
- **Response (`200`)**:
  ```ts
  {
    entityType: string
    bucketLabel: string
    total: number
    page: number
    pageSize: number
    items: Array<{
      id: string
      number?: string | null
      title: string
      subtitle?: string | null
      status?: string | null
      amount?: number | null
      currencyCode?: string | null
      date?: string | null
      detailHref: string
    }>
    listAction: {
      href: string              // e.g. '/backend/sales/orders?ids=uuid1,uuid2,...'
      matchedIdsCount: number
      totalCount: number
      truncatedToMaxIds: boolean // true when totalCount > MAX_DRILLDOWN_URL_IDS (100)
    } | null
  }
  ```
- **Errors**: `400`, `401`, `403`, `404`, `422`, `503`, `500`.

### 5. `POST /api/dashboards/reports/[id]/pin`

- **Auth**: `requireAuth: true`, `requireFeatures: ['dashboards.configure', 'dashboards.reports.view']` + `assertCanViewSavedReport` (`404` when invisible).
- Custom write route wired through `runRouteMutationGuards` (`resourceKind: 'dashboards.layout'`, `operation: 'update'`).
- Appends a `dashboards.saved-report` tile with `settings: { reportId: id }` using the shared layout transaction below. Repeated pins return the current matching item unless `duplicate: true` is requested. The UI offers undo only when the request actually added an item.
- **Response (`200`)**: `{ ok: true, layoutItemId: string, created: boolean, layoutRevision: string }`.

#### Shared dashboard layout write contract

- Serialize operations in a transaction using a PostgreSQL transaction-scoped advisory lock keyed by the canonical resolved tuple `(userId, tenantId, organizationId)`, including explicit null members. Acquire it before loading the layout. Use this same path for pin, full save, item patch, remove, undo, and any GET path that persists defaults or pruning. Re-read inside the transaction. This lock exists before a layout row does and also covers nullable scopes where the current uniqueness constraint alone cannot prevent duplicate rows.
- First pin initializes the layout once from the same authorized defaults as GET and appends the requested report in the same transaction. An unavailable widget registry produces a retryable `503` without creating a row. A concurrent initializer uses the committed row and never reseeds it.
- Store a server-generated opaque UUID revision on each persisted layout and rotate it on every effective mutation, including write-on-read normalization. Add `layoutRevision` to layout reads and successful writes. Reads without a persisted layout can return `null`; use the literal `absent` header value for a conditional first save. First creation changes that token. Keep existing request and response shapes and make the new fields additive.
- DashboardScreen sends the revision from its editable snapshot on full PUT and item PATCH using the optional `X-OM-Dashboard-Layout-Revision` header. Compare it under the same lock before applying changes. A mismatch returns `409` with no writes. Refresh and surface the conflict before the user reapplies edits. The dashboard refreshes its revision after pin, remove, undo, and item updates.
- Existing unconditional PUT callers retain replacement behavior for existing widget types. For report tiles introduced in Phase 4, unconditional PUT preserves the server's current instances and settings, ignores incoming report tile entries, and deterministically appends the preserved tile sequence after the submitted legacy widgets. PATCH retains existing behavior for legacy widgets. For report tiles it requires a revision and preserves the report ID. A matching conditional PUT can reorder or resize existing report tiles but must preserve their membership and report IDs. Only pin creates report tiles.
- Add guarded `DELETE /api/dashboards/layout/[itemId]` alongside the existing PATCH method for explicit report-tile removal and pin undo. Require the current revision, enforce the scoped layout and `dashboards.configure`, and remove only the named report tile. Undo sends the ID and revision returned by the successful pin. A revision conflict refreshes the dashboard and lets the user explicitly remove the tile from the current layout. A no-op pin never offers undo.

### 6. Existing endpoints extended additively (100% backward compatible)

- `POST /api/dashboards/widgets/data` and `POST /api/dashboards/widgets/data/batch`: accept declared relation dot-paths and allowlisted `jsonbFields` in `groupBy.field` and `filters[].field`, and return additive per-bucket `comparison` on `data[]` items when `comparison` is requested. Existing single-table requests and consumers continue working unchanged.
- `GET /api/sales/orders` and `GET /api/sales/quotes` (shared `sales/api/documents/factory.ts`): add optional `ids` comma-separated UUID query param validated with `isUuidListParam` and applied via `parseIdsParam` + `mergeIdFilter` (failing closed to zero rows on malformed-only lists).

## 📝 UI/UX

### Proposed visual mockups (illustrative proposals — pending owner review)

> **Status:** Proposal mockups generated for design review; not yet an accepted `Prototype:` baseline.

| # | Screen / state | Proposal mockup |
|---|---|---|
| 1 | **Report Builder Workspace** — Orders value by account owner (Germany, vs. previous month), grouped BarChart with delta badges, live config rail | [mockup-01-report-builder.png](assets/self-service-report-builder/mockup-01-report-builder.png) ([HTML](assets/self-service-report-builder/mockup-01-report-builder.html)) |
| 2 | **Record Drill-Down Drawer** — Clicking "Anna Nowak" bar opens matching German orders with quick open links + "Open in Sales Orders (18)" CTA | [mockup-02-drilldown-drawer.png](assets/self-service-report-builder/mockup-02-drilldown-drawer.png) ([HTML](assets/self-service-report-builder/mockup-02-drilldown-drawer.html)) |
| 3 | **Share Report Dialog & Reports Library** — Role/user sharing modal with RBAC enforcement notice over the Saved Reports `<DataTable>` | [mockup-03-share-and-library.png](assets/self-service-report-builder/mockup-03-share-and-library.png) ([HTML](assets/self-service-report-builder/mockup-03-share-and-library.html)) |
| 4 | **Pinned Report on Dashboard** — Saved report rendered inside the existing Dashboard grid alongside built-in analytics widgets (`orders-by-status`, `revenue-kpi`) | [mockup-04-dashboard-pinned-report.png](assets/self-service-report-builder/mockup-04-dashboard-pinned-report.png) ([HTML](assets/self-service-report-builder/mockup-04-dashboard-pinned-report.html)) |

### User flows & screen architecture

1. **Saved Reports Library (`/backend/dashboards/reports`)**:
   - Wrapped in `<Page>`, `<PageHeader>` with primary CTA `New report` (`/backend/dashboards/reports/new`), and `<PageBody>`.
   - Uses `<DataTable entityId="dashboards:saved_report">` with columns: Report name, Dataset (`Badge`), Presentation (`Bar` / `Line` / `Donut` / `KPI` / `Table`), Visibility (`StatusBadge`), Owner, Updated, and `<RowActions>` (`open`, `edit`, `duplicate`, `pin`, `delete` with `useConfirmDialog()`).
   - Filter tabs (`<Tabs variant="underline">` with `TabsTrigger count`): **All**, **My reports**, **Shared with me**.
   - Empty states use `<ListEmptyState>` (zero reports) and `<FilteredEmptyResults>` (filters matched nothing).

2. **Self-Service Report Builder (`/backend/dashboards/reports/new` & `/backend/dashboards/reports/[id]`)**:
   - Mobile-first responsive split layout: stacked on mobile, `lg:grid-cols-[360px_1fr]` on desktop.
   - **Left configuration panel (`ReportConfigPanel`)** organized into `<CollapsibleSection>` blocks:
     1. **Data source**: Registered dataset `<Select>` (only RBAC-allowed datasets from `/api/dashboards/analytics/catalog`), showing allowed relation chips.
     2. **Metric**: Field `<Select>` + Aggregate `<Select>` (`Count`, `Sum`, `Average`, `Min`, `Max`).
     3. **Grouping**: Dimension `<Select>` grouped into *Dataset fields* and *Related entities* (e.g. `Customer → Account Owner`), plus conditional Date Granularity (`Day` / `Week` / `Month` / `Quarter`) and Top N `Input` (`1–100`).
     4. **Filters**: Add/remove filter rows (`Field`, `Operator`, `Value`), rendered as active chips (`<ActiveFilterChips>` pattern). Selecting `Customer → Primary Address → Country` with `equals` `DE` renders a clear human-readable chip `Customer — Country = DE`.
     5. **Date range & Comparison**: Reuses `<DateRangeSelect>` + comparison toggle (`None` / `Previous period` / `Previous year`).
     6. **Presentation**: 5-option segmented control (`Bar`, `Line`, `Pie / Donut`, `KPI`, `Table`) with chart-specific sub-options (vertical/horizontal orientation, donut/pie variant, legend toggle).
   - **Right live canvas (`ReportPreviewCanvas`)**:
     - Sticky header with editable title, visibility pill, **Share** (`variant="outline"`), **Pin to dashboard** (`variant="outline"`), and **Save** (`variant="default"`, `Cmd/Ctrl+Enter`).
     - Reuses existing `@open-mercato/ui/backend/charts`:
       - `BarChart` (vertical/horizontal; when comparison is active, plots Current Period in `chart-blue` and Previous Period in `chart-cyan` / muted series plus delta tooltip)
       - `LineChart` (optional area fill)
       - `PieChart` (`pie` / `donut`)
       - `KpiCard` (headline number + `DeltaBadge` trend)
       - `TopNTable` (group label, current value, previous value, `DeltaBadge`, row click)
     - Always passes `loading` and `error` straight to chart primitives and renders `<UnlabelledAmountNotice>` below monetary charts when `metadata.currency` is `null`.
     - Explicit states:
       - **Unsaved/blank state**: guided `<EmptyState>` with one-click starter templates (including *"Order value by account owner (DE, MoM)"*).
       - **Loading**: built-in chart `loading` prop (`<Spinner>`).
       - **Scan limit (`422`) / KMS unavailable (`503`) / Forbidden (`403`)**: `<Alert status="warning"|"error" style="light">` with actionable remediation copy (e.g. narrow the date range, retry later, or request missing feature).
       - **Optimistic lock conflict (`409`)**: both `ReportBuilderClient` and `ReportShareDialog` are non-`CrudForm` writers and MUST wrap save/share/delete calls with `useGuardedMutation` + `withScopedApiRequestHeaders(buildOptimisticLockHeader(report.updatedAt), ...)` and handle errors via `surfaceRecordConflict(err, t)`.

3. **Record Drill-Down (`ReportDrillDownDrawer`)**:
   - Built on DS `<Drawer>` (`DrawerContent`, `DrawerHeader`, `DrawerBody`, `DrawerFooter`) — never a hand-rolled fixed overlay.
   - Triggered by clicking any bar/slice/row (or keyboard `Enter`/`Space` on focusable summary rows or accessible "Inspect records" row actions).
   - Displays bucket header (e.g. `Anna Nowak — €48,200 (+14.2% vs. previous month)`), active filter context badges, paginated compact table of matching records (`LoadingMessage` / `EmptyState` / `ErrorMessage`), per-row link to detail page, and footer primary button **"Open in Sales Orders (18)"** navigating to `/backend/sales/orders?ids=...`.
   - When `truncatedToMaxIds: true` (`total > 100`), renders an inline `<Alert status="information" style="lighter">` noting that the full list view will open the first 100 most recent matching records (staying safely under HTTP URL length limits).

4. **Share Dialog (`ReportShareDialog`)**:
   - Standard `<Dialog>` supporting `Cmd/Ctrl+Enter` to save and `Escape` to cancel.
   - Visibility radio group (`Private`, `Specific people & roles`, `Everyone in organization`), async comboboxes for roles and users, and an inline `<Alert status="information" style="lighter">` explaining that viewers still require the dataset's ACL permissions.

5. **Design System & Accessibility guarantees**:
   - Semantic tokens only (`bg-card`, `border-border`, `text-foreground`, `text-muted-foreground`, `status-*` for outcomes, `chart-blue`/`chart-emerald`/`chart-amber`/`chart-rose`/`chart-violet`/`chart-cyan` for chart series, `accent-indigo` for active selection states). Zero hardcoded Tailwind status shades, zero arbitrary text sizes or spacing, zero `dark:` overrides on semantic tokens.
   - All page-body icons from `lucide-react` (`size-4` default); every icon-only button carries a translated `aria-label`; `page.meta.ts` uses `React.createElement('svg', ...)` for sidebar nav icon.
   - All strings localized via `useT()` / `resolveTranslations()` in `packages/core/src/modules/dashboards/i18n/{en,pl,de,es}.json`.

### Frontend Architecture Contract

#### 1. Server/Client Boundary Map

| Route / surface | Server root | Client islands | Data owner | Notes |
|---|---|---|---|---|
| `/backend/dashboards/reports` | `backend/dashboards/reports/page.tsx` (Server Component) | `SavedReportsTableClient` | `/api/dashboards/reports` via `apiCall` | No page-root `"use client"`; `page.meta.ts` declares `requireAuth: true`, `requireFeatures: ['dashboards.reports.view']`. |
| `/backend/dashboards/reports/new` | `backend/dashboards/reports/new/page.tsx` (Server Component) | `ReportBuilderClient` | `/api/dashboards/analytics/catalog`, `/api/dashboards/reports/preview`, `/api/dashboards/reports` | Thin server shell passes `mode="create"`; `page.meta.ts` declares `requireAuth: true`, `requireFeatures: ['dashboards.reports.create', 'analytics.view']`. |
| `/backend/dashboards/reports/[id]` | `backend/dashboards/reports/[id]/page.tsx` (Server Component) | `ReportBuilderClient` | `/api/dashboards/reports/[id]`, `/api/dashboards/reports/preview`, `/api/dashboards/reports/drilldown` | Thin server shell passes `reportId` param; `page.meta.ts` declares `requireAuth: true`, `requireFeatures: ['dashboards.reports.view']`; follows `loading → notFound → error → ready`. |
| `/backend` (existing Dashboard) | `apps/mercato/src/app/(backend)/backend/page.tsx` | `SavedReportWidgetClient` (lazy-loaded via `lazyDashboardWidget`) | `WidgetDataBatchProvider` (`useWidgetData`) | Zero impact on initial bundle when no saved report is pinned. |

#### 2. `"use client"` Ledger

| File | Reason | Imported by | Heavy deps? | Cleanup / hydration risk | Alternative rejected |
|---|---|---|---|---|---|
| `packages/core/src/modules/dashboards/components/reports/SavedReportsTableClient.tsx` | Interactive `DataTable` pagination, tabs, `RowActions`, `useConfirmDialog` | `backend/dashboards/reports/page.tsx` | `@tanstack/react-table` (via `DataTable`) | None (client fetch via `apiCall`, organization-scope effect cleanup) | Server-rendered static HTML table (loses perspectives, search, and row actions) |
| `packages/core/src/modules/dashboards/components/reports/ReportBuilderClient.tsx` | Stateful builder orchestration (config state, debounced preview fetch, keyboard shortcuts) | `reports/new/page.tsx`, `reports/[id]/page.tsx` | None directly (delegates charts to dynamically imported Recharts wrappers) | AbortController cleanup on debounced preview fetches | Full server-action roundtrip per dropdown click (sluggish builder UX) |
| `packages/core/src/modules/dashboards/components/reports/ReportConfigPanel.tsx` | Controlled selects, filter row add/remove, collapsible sections | `ReportBuilderClient.tsx` | None | None | Merging into `ReportBuilderClient` (would exceed 300 LOC blob guardrail) |
| `packages/core/src/modules/dashboards/components/reports/ReportPreviewCanvas.tsx` | Chart interaction (`onItemClick`), presentation rendering | `ReportBuilderClient.tsx` | `@open-mercato/ui/backend/charts` (already `next/dynamic` `ssr: false`) | None | Hand-rolled SVG charts |
| `packages/core/src/modules/dashboards/components/reports/ReportDrillDownDrawer.tsx` | Controlled `<Drawer>` state, pagination fetch, focus restoration | `ReportBuilderClient.tsx`, `SavedReportWidgetClient.tsx` | None | AbortController on drawer close/bucket change | Inline expansion inside chart card (breaks dashboard grid height) |
| `packages/core/src/modules/dashboards/components/reports/ReportShareDialog.tsx` | Controlled `<Dialog>`, async role/user pickers, `Cmd/Ctrl+Enter` / `Escape` | `ReportBuilderClient.tsx`, `SavedReportsTableClient.tsx` | None | None | Separate settings route (breaks builder flow) |
| `packages/core/src/modules/dashboards/widgets/dashboard/saved-report/widget.client.tsx` | `DashboardWidgetComponentProps`, `useWidgetData`, inline date override, drill-down trigger | `widget.ts` via `lazyDashboardWidget` | Charts (`next/dynamic` `ssr: false`) | `cancelled` flag in `useEffect` | Eager static import into `DashboardScreen` |

#### 3. Client Blob Guardrail

- Every new client file stays **under 300 LOC** by splitting the workspace into `ReportBuilderClient` (orchestrator), `ReportConfigPanel` (form controls), `ReportPreviewCanvas` (chart switch + comparison header), `ReportDrillDownDrawer` (drawer + record table), and `ReportShareDialog` (sharing modal).
- Recharts remains dynamically loaded (`ssr: false`) inside existing `@open-mercato/ui/backend/charts/*` wrappers—never imported eagerly at page or provider roots.

#### 4. Budgets

| Budget | Default target | Spec value |
|---|---|---|
| Generated backend page-root `"use client"` | 0 new unallowlisted | `0` (all 3 report routes have Server Component `page.tsx` roots) |
| Touched client page/root files over 300 LOC | 0 unless justified | `0` (split into ≤300 LOC islands above) |
| Heavy browser libraries at page/provider root | 0 | `0` (Recharts stays behind existing `next/dynamic` wrappers) |
| Per-route hydration smoke test | required for changed interactive route | Required Playwright hydration + interaction specs for `/backend/dashboards/reports`, `/backend/dashboards/reports/new`, `/backend/dashboards/reports/[id]`, and `/backend` |
| Performance evidence | static check + one runtime/build/bundle/RSS signal | `yarn check:client-boundaries` + `yarn build:app` route bundle report for `/backend/dashboards/reports*` |

#### 5. Provider / Bootstrap Scope

| Provider/bootstrap | Global? | Scope | Why | Exit criteria to narrow |
|---|---|---|---|---|
| `WidgetDataBatchProvider` (existing) | No | `/backend` DashboardScreen only | Already batches widget data calls; `dashboards.saved-report` consumes it unchanged | Already route-scoped |
| `AnalyticsRegistry` (existing DI) | Server DI | Scoped per request | Extended in-memory with optional `relations`, `jsonbFields`, `drillDown` | Already server-only |

#### 6. Test and Evidence Plan

- Hydration smoke + key interaction Playwright tests (`packages/core/src/modules/dashboards/__integration__/TC-DASH-016-self-service-reports.spec.ts` & `TC-DASH-017-report-drilldown-sharing.spec.ts`) covering:
  - Building *"Order value by account owner, Germany only, vs. previous month"*, saving, reloading without hydration errors.
  - Clicking a bar → drill-down drawer → clicking "Open in Sales Orders" → verifying narrowed `SalesDocumentsTable` + clear chip.
  - Sharing with a role and verifying read-only access + dataset ACL denial when a recipient lacks `customers.view`.
  - A create-only owner can edit the definition, but receives `403` when granting or revoking a share or changing visibility via PUT. Test revocation against an already-shared owned report and assert visibility, recipients and `updatedAt` are unchanged. Verify management without the share feature also cannot change sharing and that a caller with both permissions can.
  - Pinning two saved reports onto `/backend` dashboard and confirming batched execution.
- Phase 4 API integration coverage uses two clients and ordered requests: read revision A, pin from the second client, then PUT the stale revision A and assert `409` and that the pin survives. Submit the same stale layout without a revision and verify the legacy save still preserves the pin. Also test a stale payload after removal cannot recreate the tile, stale PATCH and undo conflict, a current explicit DELETE succeeds, repeated pin yields `created: false`, and two first pins in an empty scope initialize a single row with the allowed defaults and both tiles.
- Static verification: `yarn check:client-boundaries`, `yarn i18n:check-sync`, `yarn i18n:check-usage`, `yarn typecheck`, `yarn test`, `yarn build:app`.

#### 6a. Phase-to-endpoint integration coverage (required shipping gate)

Each phase MUST ship the executable API integration tests below in the same implementation change as its endpoints; a later UI test or service/route unit test does not satisfy this gate. Paths are relative to `packages/core/src/modules/` and name planned files, not tests already implemented by this design-only PR. Each file creates its own tenant/organization, narrow users/roles and domain records, prefers API fixtures, uses controlled test-provider failures for encryption cases, and removes all records in teardown/`finally`. Fixtures must not depend on seeded/demo records or another test's state.

| Shipping phase | Affected API method/path | Required integration file | Success and boundary coverage |
|---|---|---|---|
| 1 | `GET /api/dashboards/analytics/catalog` | `dashboards/__integration__/TC-DASH-018-report-analytics-api.spec.ts` | Authorized datasets and declared 1/2-hop relations appear; missing authentication/analytics permission is refused; relation-specific ACL denial strips inaccessible fields/relations. A second tenant and organization cannot affect the catalog or its scoped/feature-keyed cache. |
| 1 | `POST /api/dashboards/widgets/data` | `dashboards/__integration__/TC-DASH-019-report-widget-data-api.spec.ts` | Direct relation and JSONB group/filter requests match fixture totals and per-bucket comparison keys; duplicate primary-address fixtures do not inflate sums. Missing base or traversed-relation permission returns `403`. Foreign tenant/organization and soft-deleted joined rows never contribute. Reject undeclared/unsafe relation and JSONB identifiers; assert encrypted scan-cap `422` and unavailable-key `503` with no ciphertext or partial totals. Preserve legacy single-table requests and interceptor narrowing. |
| 1 | `POST /api/dashboards/widgets/data/batch` | `dashboards/__integration__/TC-DASH-020-report-widget-batch-api.spec.ts` | Exercise the batch route directly rather than delegating proof to the single endpoint. Apply the same relation ACL, tenant/org, identifier, comparison and encrypted failure fixtures to each item. A denied or encrypted-failure item returns its documented per-item failure without leaking data or discarding successful siblings; a successful sibling does not bypass the failed item's guards. |
| 2 | `GET / POST / PUT / DELETE /api/dashboards/reports` | `dashboards/__integration__/TC-DASH-021-saved-report-api.spec.ts` | Independently exercise every method: scoped visibility-filtered list/pagination, private create, definition update and deletion. Check narrow-feature refusal, foreign-scope exclusion, non-owner refusal, `manage_all` ownership bypass and unchanged state on rejected writes. Cover share grant/revocation/visibility changes requiring the share feature, invalid principals, optimistic-lock `409` on stale update/delete, and command undo restoring the intended snapshots without resurrecting revoked shares. |
| 2 | `GET /api/dashboards/reports/[id]`; `POST /api/dashboards/reports/[id]/duplicate` | `dashboards/__integration__/TC-DASH-021-saved-report-api.spec.ts` | Detail includes `updatedAt` and correct edit/share capabilities. Invisible/private and foreign-tenant report IDs return `404` on both entry points. Authorized duplication creates a caller-owned private copy; missing view/create features is refused and no copy is created. |
| 2 | `POST /api/dashboards/reports/preview` | `dashboards/__integration__/TC-DASH-022-report-preview-api.spec.ts` | Cover inline and saved-report discriminants, valid overrides and malformed inputs; apply the executing caller's dataset/relation permissions, visibility and scope. Verify successful totals, private/foreign report `404`, permission `403`, encrypted `422`/`503` and post-interceptor user-specific cache isolation. |
| 3 | `POST /api/dashboards/reports/drilldown` | `dashboards/__integration__/TC-DASH-023-report-drilldown-api.spec.ts` | Cover inline and saved-report modes, current/comparison periods, null buckets and pagination capped at 100. Records and totals match aggregation under the same filters; the list handoff marks truncation above 100. Check report visibility, missing dataset/relation permissions, foreign tenant/org exclusion, invalid input and encrypted `422`/`503` without ciphertext. |
| 3 | `GET /api/sales/orders`; `GET /api/sales/quotes` | `sales/__integration__/TC-SALES-REPORT-001-drilldown-ids.spec.ts` | Request each list API directly with matching, absent, malformed-only and mixed-scope IDs. Preserve existing filters, pagination, permissions and tenant/org scoping; malformed-only IDs return zero rows and never widen the query. Verify the advertised drilldown ID subset resolves to the same visible records. |
| 4 | `POST /api/dashboards/reports/[id]/pin` | `dashboards/__integration__/TC-DASH-024-report-pin-api.spec.ts` | Authorized pin creates the expected tile/revision; a repeated pin is a no-op (`created: false`), while explicit duplication follows its contract. Test invisible/foreign reports, missing configure/view permission, unavailable widget registry `503` without creating a row, and concurrent first pins producing one scoped layout with authorized defaults and both tiles. |
| 4 | `GET / PUT /api/dashboards/layout`; `PATCH / DELETE /api/dashboards/layout/[itemId]` | `dashboards/__integration__/TC-DASH-025-report-layout-api.spec.ts` | Exercise every method with two independent clients. Include GET initialization/pruning writes, nullable scope, the `absent` first-save token, stale PUT/PATCH/DELETE `409` with no mutation, legacy unconditional PUT preserving report tiles, conditional reorder/resize preserving membership/report IDs, authorized explicit removal and revision-checked pin undo. Stale payloads cannot recreate removed tiles; wrong-user/tenant/org and missing configure permission cannot read or alter another layout. |

The existing Phase 2/3 UI flows (`TC-DASH-016`/`TC-DASH-017`) and Phase 4 ordered layout races remain required in addition to this direct API matrix. Phase 1 cannot ship after only unit tests: catalog, single-widget and batch-widget integration cases must all pass on that phase's implementation head.

## 📝 Edge Cases & Failure Scenarios

| Scenario | Trigger | System behavior | User-visible experience |
|---|---|---|---|
| **Mixed currencies in order sum** | Tenant has both EUR and USD German orders in the selected period. | `WidgetDataService.resolveCurrencyLabel` detects >1 currency and returns `metadata.currency = null`. | Chart renders unlabelled numeric totals + existing `<UnlabelledAmountNotice>` warning beneath the chart. |
| **Encrypted filter / group scan exceeds 20,000 rows** | Broad date range (`this_year`) + filter on encrypted `customer.primaryAddress.country` matches >20,000 base orders. | Fails closed with `422 WidgetDataScanLimitError` (never returns silently truncated totals). | `<Alert status="warning" style="light">` explains the 20,000-row encrypted scan limit and prompts narrowing the date range or adding a plaintext filter (e.g. status/channel). |
| **KMS / tenant DEK unavailable during encrypted report run** | KMS outage while querying encrypted `country` or `ownerUserId` labels. | Fails closed with `503 WidgetDataEncryptionUnavailableError`; no ciphertext ever reaches chart labels or filters. | `<Alert status="error" style="light">` with Retry button; never shows ciphertext strings. |
| **Bucket matches >100 records on drill-down** | User clicks "Open in Sales Orders" on a bucket containing 450 orders. | `listAction.href` passes top 100 most recent IDs (`MAX_DRILLDOWN_URL_IDS = 100`, ~3.7 KB query string) and sets `truncatedToMaxIds: true`. | Drawer footer and target orders list banner explicitly inform the user that the first 100 matching orders are loaded (ordered newest first). |
| **Deleted saved report still referenced by a dashboard tile** | Owner deletes a shared report that another user pinned to `/backend`. | `SavedReportWidgetClient` receives `404` on report metadata fetch. | Tile renders compact `<EmptyState>` ("This report is no longer available") with a "Remove from dashboard" button when `canConfigure` is true. |
| **Dataset or relation disabled after report was saved** | Module `customers` disabled or user's `customers.view` feature revoked. | Preview and drill-down return `403` (missing feature) or `400` (dataset unavailable). | Clear `<Alert status="error">` naming the missing dataset/permission instead of a generic 500. |
| **Concurrent edit on saved report** | Two users edit the same report simultaneously. | `PUT /api/dashboards/reports` checks `updatedAt` and returns `409`. | `surfaceRecordConflict` surfaces the shared `RecordConflictBanner` with reload prompt. |
| **Duplicate primary address rows on a customer** | Data anomaly leaves two `customer_addresses` rows with `is_primary = true`. | Relation join uses `LEFT JOIN LATERAL (... ORDER BY is_primary DESC, updated_at DESC, id DESC LIMIT 1) ON true`. | Each order joins at most one address row; `SUM(grand_total_gross_amount)` is never double-counted. |

## 📝 Risks & Impact Review

| Risk | Severity | Impact & blast radius | Mitigation | Residual risk | Operational detection |
|---|---|---|---|---|---|
| **SQL injection via relation paths or JSONB keys** | High | Arbitrary SQL execution in `buildAggregationQuery` / drill-down SQL builder. | Every table, schema, alias, column, and JSONB path segment MUST pass `assertSafeIdentifier` + allowlist lookup in `AnalyticsRegistry`; all filter values remain bound parameters. Dedicated unit & integration injection tests. | Low | Static review + unit tests in `dashboards/__tests__/relations.test.ts` |
| **Cross-tenant or cross-org data leak via joined tables** | Critical | Aggregating or filtering rows from another tenant/org on a joined relation table. | Join planner unconditionally injects `tenant_id = ?`, `organization_id = ANY(?::uuid[])`, and `deleted_at IS NULL` onto **every** joined alias, not just the base table. Covered by multi-tenant integration tests. | Low | Integration test asserting zero cross-tenant leakage across 2-hop relations |
| **Privilege escalation through report sharing** | High | Viewer runs a shared report whose dataset/relation requires features they lack. | Execution endpoints (`preview`, `drilldown`, `widgets/data`) ALWAYS authorize the **executing caller's** features against base entity + all traversed relations, never the report owner's features. | Low | `TC-DASH-017` negative RBAC test |
| **Row-duplication (`SUM` inflation) on joins** | High | Silent financial over-reporting if a joined relation has >1 row per base record. | Engine permits only `many_to_one` and `one_to_one` relations; `one_to_one` with `filterWhere` compiles to `LEFT JOIN LATERAL (... ORDER BY ..., id DESC LIMIT 1) ON true`. | Low | Unit test comparing joined sum vs unjoined base sum |
| **Query latency on large tables** | Medium | Slow report previews when grouping across joined tables over wide date ranges. | Existing 120s cache, `MAX_WIDGET_GROUPS = 100`, `ENCRYPTED_GROUP_SCAN_LIMIT = 20_000`, covering indexes on `sales_orders` and `customer_addresses`. | Medium (very large encrypted datasets >20k rows require narrowing filters until future keyed-hash country projection) | Structured latency logs + telemetry spans in `widgetDataService.ts` |
| **Backward compatibility of `AnalyticsEntityConfig` & chart props** | Medium | Breaking downstream modules that export `analytics.ts` or consume `BarChart`/`PieChart`. | Every new field on `AnalyticsEntityConfig`, `AnalyticsFieldMapping`, `WidgetDataItem`, `DashboardWidgetMetadata`, and `@open-mercato/ui/backend/charts` props is strictly **optional / additive**. | Very low | Typecheck + existing `dashboards` & `ui` test suites |

### Migration & Backward Compatibility

All contract touches are **strictly additive**:
- `AnalyticsEntityConfig` (`@open-mercato/shared/modules/analytics`): adds optional `labelKey`, `descriptionKey`, `relations`, `drillDown`; `AnalyticsFieldMapping` adds optional `labelKey`, `roles`, `jsonbFields`, `valueOptions`. Zero breaking changes to existing `analytics.ts` files.
- `WidgetDataResponse.data[]`: adds optional `comparison` object per bucket; existing consumers ignoring it remain unaffected.
- `DashboardWidgetMetadata` (`@open-mercato/shared/modules/dashboard/widgets`): adds optional `allowMultiple?: boolean` (defaults to `false`, preserving current single-instance behavior).
- `@open-mercato/ui/backend/charts`: adds optional `onItemClick` (`BarChart`, `LineChart`, `PieChart`) and `onRowClick` (`TopNTable`).
- Database migration adds two new tables (`dashboard_saved_reports`, `dashboard_saved_report_shares`) and non-destructive covering indexes—no existing columns are modified or dropped. Phase 4 adds a revision column to `dashboard_layouts` and initializes existing rows. Its rollback removes the revision column while retaining layout data. Legacy layout request bodies and existing widget editing continue to work under the shared layout write contract.

## 📋 Phasing

- **Phase 1 — Analytics Relation Engine, Per-Bucket Comparison & Catalog API**: Extend `AnalyticsEntityConfig` + `AnalyticsRegistry`, add 1–2 hop allowlisted joins + encrypted filter support + per-bucket comparison to `WidgetDataService`, add `GET /api/dashboards/analytics/catalog`, and wire `sales:orders` / `customers:entities` relations & drill-down metadata. *(Independently shippable; existing dashboard widgets gain relation/comparison capability with zero regressions.)*
- **Phase 2 — Saved Reports Persistence, Sharing & Self-Service Builder UI**: Add `SavedReport` + `SavedReportShare` entities, migrations, commands with undo, `makeCrudRoute` CRUD API, `POST /api/dashboards/reports/preview`, ACL features, i18n keys, Saved Reports Library (`/backend/dashboards/reports`), Builder Workspace (`/backend/dashboards/reports/new`, `/[id]`), and Share Dialog. *(Independently shippable; admins can build, save, and share reports end to end.)*
- **Phase 3 — Interactive Chart Drill-Down & Module List Handoff**: Add optional `onItemClick` / `onRowClick` props to `@open-mercato/ui/backend/charts`, implement `POST /api/dashboards/reports/drilldown` + `ReportDrillDownDrawer`, and add `?ids=` filtering + active drill-down chip to `/api/sales/orders` and `SalesDocumentsTable`. *(Independently shippable; completes the target Retool-like insight-to-action loop.)*
- **Phase 4 — Pin Saved Reports onto Dashboard**: Add additive `allowMultiple?: boolean` to `DashboardWidgetMetadata`, update `DashboardScreen` + layout validation, ship `dashboards.saved-report` widget + `POST /api/dashboards/reports/[id]/pin`, and archive the Delta capability file. *(Independently shippable; closes the dashboard integration loop.)*

## 📋 Implementation Plan

### Phase 1 — Analytics Relation Engine, Per-Bucket Comparison & Catalog API

1. **Extend shared analytics types & registry** (`packages/shared/src/modules/analytics.ts`, `packages/core/src/modules/dashboards/services/analyticsRegistry.ts`):
   - Add optional `labelKey`, `descriptionKey`, `relations`, `drillDown` on `AnalyticsEntityConfig` and optional `labelKey`, `roles`, `jsonbFields`, `valueOptions` on `AnalyticsFieldMapping`.
   - Extend `AnalyticsRegistry` with `resolveFieldPath(entityId, fieldPath)` (resolving up to 2 relation hops, validating identifiers, returning traversed relations + union of `requiredFeatures`).
   - *Verify*: Unit tests in `packages/core/src/modules/dashboards/__tests__/analytics-registry-relations.test.ts` (valid 1-hop/2-hop paths, rejected cycles, rejected >2 hops, rejected unsafe identifiers).
2. **Add relation join planner, encrypted filter scan & per-bucket comparison** (`packages/core/src/modules/dashboards/lib/relations.ts`, `lib/aggregations.ts`, `services/widgetDataService.ts`, `api/widgets/data/schema.ts`):
   - Emit scoped `LEFT JOIN` (and `DISTINCT ON` for `one_to_one` filtered lookups) with mandatory `tenant_id`, `organization_id`, and `deleted_at IS NULL` per alias.
   - Extend encrypted-column scan in `WidgetDataService` to cover encrypted filter fields on base and joined tables (same `ENCRYPTED_GROUP_SCAN_LIMIT = 20_000` + `422`/`503` fail-closed contract).
   - Map `comparisonResult.data` onto `mainResult.data[i].comparison` when `groupBy` and `comparison` are both present.
   - *Verify*: Unit tests for SQL generation, multi-tenant join scoping, non-duplicating `one_to_one` sum, encrypted country filter, and per-bucket comparison math.
3. **Register initial relations & ship Catalog API** (`packages/core/src/modules/sales/analytics.ts`, `packages/core/src/modules/customers/analytics.ts`, `packages/core/src/modules/dashboards/api/analytics/catalog/route.ts`):
   - Add `ownerUserId` (with `users` label resolver) and `primaryAddress` (`one_to_one` `customer_addresses` where `is_primary = true`) to `customers:entities`.
   - Add `customer` relation, `shippingAddressSnapshot.country`/`region` `jsonbFields`, and `drillDown` metadata to `sales:orders`.
   - Ship `GET /api/dashboards/analytics/catalog` with `metadata`, `openApi`, DI cache, and RBAC filtering of datasets and relations.
   - *Verify*: Route unit tests confirming unauthorized relations are stripped from catalog and `403` is returned when querying them directly; run `yarn generate` and `yarn typecheck`. Ship and run Phase 1 catalog, single-widget and batch-widget API integration tests from the phase-to-endpoint matrix before this independently shippable phase is complete.

### Phase 2 — Saved Reports Persistence, Sharing & Self-Service Builder UI

4. **Add entities, migration, ACL, events & setup grants** (`packages/core/src/modules/dashboards/data/entities.ts`, `migrations/`, `acl.ts`, `events.ts`, `setup.ts`, `data/validators.ts`):
   - Add `SavedReport` and `SavedReportShare` entities, generate and review scoped migration + snapshot.
   - Add `dashboards.reports.{view,create,share,manage_all}` to `acl.ts` and `setup.ts` `defaultRoleFeatures`.
   - Add `dashboards/events.ts` with `dashboards.report.{created,updated,deleted,shared}`.
   - *Verify*: `yarn generate`, `yarn workspace @open-mercato/core build`, unit tests for Zod definition bounds (max 12 filters, valid aggregates/presentations).
5. **Implement report commands, CRUD route & preview endpoint** (`packages/core/src/modules/dashboards/commands/reports.ts`, `api/reports/route.ts`, `api/reports/[id]/route.ts`, `api/reports/preview/route.ts`):
   - Implement `dashboards.report.{create,update,delete,duplicate}` with full undo snapshots, optimistic locking (`updatedAt`), and DI cache invalidation.
   - Expose `makeCrudRoute` at `/api/dashboards/reports` (`indexer: { entityType: 'dashboards:saved_report' }`) + detail route + `POST /api/dashboards/reports/preview` wired through `runWidgetDataBeforeInterceptors`.
   - *Verify*: Route & command unit tests (visibility filtering, share sync, undo restores state, `409` conflict, `403` when non-owner tries to edit, `403` when recipient lacks dataset feature).
6. **Build Saved Reports Library, Builder Workspace & Share Dialog** (`packages/core/src/modules/dashboards/backend/dashboards/reports/**`, `components/reports/**`, `i18n/{en,pl,de,es}.json`):
   - Create thin Server Component roots (`page.tsx`, `new/page.tsx`, `[id]/page.tsx`) + `page.meta.ts` + modular `<300 LOC` client islands (`SavedReportsTableClient`, `ReportBuilderClient`, `ReportConfigPanel`, `ReportPreviewCanvas`, `ReportShareDialog`).
   - Add starter preset for the target scenario (*"Order value by account owner (DE, vs. previous month)"*).
   - *Verify*: `yarn generate`, `yarn i18n:check-sync`, `yarn i18n:check-usage`, `yarn check:client-boundaries`, Playwright integration test `TC-DASH-016-self-service-reports.spec.ts` (self-contained API fixtures + cleanup).

### Phase 3 — Interactive Chart Drill-Down & Module List Handoff

7. **Characterize `/api/sales/orders` and `/api/sales/quotes` list filtering** (Delta MODIFIED requirement freeze):
   - Add characterization tests in `packages/core/src/modules/sales/api/orders/__tests__/route.test.ts` and `packages/core/src/modules/sales/api/quotes/__tests__/route.test.ts` pinning current query filtering behavior before adding `?ids=`; commit alone.
   - *Verify*: Characterization tests pass green on unchanged code.
8. **Add `?ids=` filtering to Sales Documents API & table** (`packages/core/src/modules/sales/api/documents/factory.ts`, `components/documents/SalesDocumentsTable.tsx`):
   - Add `ids` param validated with `isUuidListParam` and merged via `parseIdsParam` + `mergeIdFilter` (fail closed on malformed-only list); render active drill-down filter chip with "Clear filter" in `SalesDocumentsTable`.
   - Update the Step 7 characterization tests to assert the new `?ids=` behavior.
   - *Verify*: Sales unit tests pass green.
9. **Add interactive click callbacks to chart primitives** (`packages/ui/src/backend/charts/{BarChart,BarChartImpl,LineChart,LineChartImpl,PieChart,PieChartImpl,TopNTable}.tsx`):
   - Add optional `onItemClick?: (item: BarChartDataItem | PieChartDataItem, meta?: { category?: string; index?: number }) => void` on `BarChart`/`LineChart`/`PieChart` (so clicking a "Current period" vs "Previous period" series passes the clicked `category` into `bucket.period`) and `onRowClick?: (row: T) => void` on `TopNTable`, with pointer cursor and keyboard focusable affordances when supplied.
   - *Verify*: `@open-mercato/ui` unit tests pass with zero breaking changes.
10. **Implement `POST /api/dashboards/reports/drilldown` & `ReportDrillDownDrawer`** (`packages/core/src/modules/dashboards/services/reportDrillDownService.ts`, `api/reports/drilldown/route.ts`, `components/reports/ReportDrillDownDrawer.tsx`):
    - Reuse the exact relation planner & encrypted filter evaluator to return paginated matching records (`pageSize <= 100`) and `listAction` (`href` capped at `MAX_DRILLDOWN_URL_IDS = 100`, `truncatedToMaxIds`).
    - Wire click handlers from `ReportPreviewCanvas` into `ReportDrillDownDrawer`.
    - *Verify*: Unit tests for drill-down parity with aggregation totals + `>100` truncation flag; Playwright `TC-DASH-017-report-drilldown-sharing.spec.ts` verifying bar click → drawer → "Open in Sales Orders" handoff.

### Phase 4 — Pin Saved Reports onto Dashboard & Archive Delta

11. **Characterize `DashboardScreen` and `PUT /api/dashboards/layout` single-instance widget rules** (Delta MODIFIED requirement freeze):
    - Add characterization tests in `packages/ui/src/backend/dashboard/__tests__/DashboardScreen.test.tsx` and `packages/core/src/modules/dashboards/api/layout/__tests__/route.test.ts` asserting current single-instance widget behavior before adding `allowMultiple`; commit alone.
    - *Verify*: Characterization tests pass green on unchanged code.
12. **Support `allowMultiple` widgets & ship `dashboards.saved-report` widget + pin endpoint** (`packages/shared/src/modules/dashboard/widgets.ts`, `packages/ui/src/backend/dashboard/DashboardScreen.tsx`, `packages/core/src/modules/dashboards/api/layout/route.ts`, `packages/core/src/modules/dashboards/widgets/dashboard/saved-report/*`, `api/reports/[id]/pin/route.ts`):
    - Add optional `allowMultiple?: boolean` to `DashboardWidgetMetadata`; update `DashboardScreen`, `api/layout/route.ts`, and the Step 11 characterization tests.
    - Ship `dashboards.saved-report` widget (`useWidgetData` batched fetch, inline date override, click-to-drill-down `<Drawer>`, deleted-report fallback) and guarded `POST /api/dashboards/reports/[id]/pin`. Implement the shared layout transaction, revision checks, and explicit DELETE for report tile removal and undo.
    - *Verify*: Unit tests + Playwright test pinning two distinct saved reports onto `/backend` and verifying batch load + drill-down, plus the Phase 4 layout API integration cases above.
13. **Archive the Delta** (implementation PR final step):
    - Write `.ai/specs/capabilities/self-service-reports.md` from `## 📝 Delta` once Phases 1–4 are complete, and run full validation gate (`yarn build:packages`, `yarn generate`, `yarn i18n:check-sync`, `yarn i18n:check-usage`, `yarn typecheck`, `yarn test`, `yarn build:app`).

## Final Compliance Report — 2026-12-07

### AGENTS.md Files Reviewed
- `AGENTS.md` (root)
- `BACKWARD_COMPATIBILITY.md`
- `packages/core/AGENTS.md`
- `.ai/ds-rules.md`
- `.ai/ui-components.md`
- `.ai/ui-backend-components.md`
- `.ai/skills/om-spec-writing/references/frontend-architecture-contract.md`

### Compliance Matrix

| Rule Source | Rule | Status | Notes |
|---|---|---|---|
| root `AGENTS.md` | No direct ORM relationships between modules | Compliant | `SavedReport.ownerUserId` and `SavedReportShare.principalId` use FK UUIDs only; cross-module analytics joins are allowlisted SQL joins in `AnalyticsRegistry`. |
| root `AGENTS.md` | Always filter tenant-scoped entities by `organization_id` | Compliant | Both new entities carry non-null `tenant_id` + `organization_id`; relation join planner enforces tenant + org scoping on every joined alias. |
| root `AGENTS.md` | Support optimistic locking (default ON) on every new user-editable entity | Compliant | `SavedReport` and `SavedReportShare` include `updated_at`; edit/delete flows send `updatedAt` and surface `409` via `surfaceRecordConflict`. |
| root `AGENTS.md` (Design System Rules) | Semantic tokens only, Tailwind text/spacing scale, lucide-react icons, no `dark:` overrides on semantic tokens | Compliant | UI/UX section enforces semantic tokens, `chart-*` series palette, `accent-indigo` selection, `lucide-react` icons, and `aria-label` on icon-only controls. |
| `.ai/ds-rules.md` + `.ai/ui-backend-components.md` | Reuse shared primitives (`DataTable`, `KpiCard`, `BarChart`, `LineChart`, `PieChart`, `TopNTable`, `DateRangeSelect`, `Drawer`, `Dialog`, `Alert`, `StatusBadge`, `CollapsibleSection`, `EmptyState`, `useConfirmDialog`, `flash`) | Compliant | Every UI surface maps to existing shared primitives; zero parallel chart or drawer implementations. |
| `packages/core/AGENTS.md` → API Routes | CRUD routes use `makeCrudRoute` with `indexer: { entityType }`; custom write routes wire `runRouteMutationGuards`; all routes export `metadata` + `openApi` | Compliant | `/api/dashboards/reports` uses `makeCrudRoute` with `indexer`; `/api/dashboards/reports/[id]/pin` wires `runRouteMutationGuards`; all endpoints export `metadata` + `openApi`. |
| `packages/core/AGENTS.md` → Encryption | Sensitive / GDPR fields declared in `encryption.ts` and read via `findWithDecryption` | Compliant | New entities hold workspace metadata/UUIDs only; all reads of encrypted domain/auth columns (`users.name`, `customer_addresses.country`, `sales_orders` snapshots) use `findWithDecryption` or `WidgetDataService`'s fail-closed decryption path. |
| `packages/ui/AGENTS.md` | HTTP via `apiCall`/`apiCallOrThrow` (never raw `fetch`); dashboard widgets fetch via `useWidgetData` | Compliant | Specified across Library, Builder, Drawer, and `dashboards.saved-report` widget. |
| `packages/cache/AGENTS.md` | DI-resolved `cache` with tenant/org-scoped tags and write invalidation | Compliant | Caching & Performance table defines TTLs, scoped keys/tags, and write invalidations. |
| `packages/events/AGENTS.md` | Cross-module/domain events via `createModuleEvents` with singular event IDs | Compliant | `dashboards.report.{created,updated,deleted,shared}` declared in `dashboards/events.ts`. |
| `BACKWARD_COMPATIBILITY.md` | No breaking changes to `AnalyticsEntityConfig`, `DashboardWidgetMetadata`, chart components, or existing APIs | Compliant | All type, API, and component extensions are strictly optional/additive; documented in § Migration & Backward Compatibility. |
| `frontend-architecture-contract.md` | Server/Client boundary map, `"use client"` ledger, blob guardrail, budgets, provider scope, test plan | Compliant | Full 6-part contract included in § Frontend Architecture Contract. |

### Internal Consistency Check

| Check | Status | Notes |
|---|---|---|
| Data models match API contracts | Pass | `SavedReport` + `SavedReportShare` columns match `makeCrudRoute`, `preview`, `drilldown`, and `pin` payloads. |
| API contracts match UI/UX section | Pass | Catalog, Builder, Share dialog, Drill-down drawer, and Dashboard pin all map 1:1 to declared endpoints. |
| Risks cover all write operations | Pass | Covers SQL injection, multi-tenant join isolation, sharing privilege escalation, join fan-out, optimistic locking, and BC. |
| Commands defined for all mutations | Pass | `dashboards.report.{create,update,delete,duplicate}` + guarded `pin` route with undo contracts. |
| Cache strategy covers all read APIs | Pass | Catalog, preview/widget-data, saved reports list/detail, and explicit no-cache policy for live drill-down. |

### Non-Compliant Items
None.

### Verdict
- **Fully compliant**: Approved — ready for review and phased implementation.

## Changelog

### 2026-12-07 — Initial autonomous specification
- Created specification for Self-Service Report Builder extending `SPEC-011` and `SPEC-010`, including registered relation joins, per-bucket period comparison, saved/shared reports, two-stage record drill-down, and dashboard pinning.

### 2026-12-08 — PR review changes
- Required direct API integration coverage in each shipping phase, including Phase 1 catalog/single/batch entry points, with named files, isolated fixtures, scope/ACL failures, encrypted failures and layout conflicts.
- Enforced sharing permissions for saved-report updates and documented the shared layout revision protocol, first-pin initialization, legacy save behavior, explicit removal, and regression coverage.

### Review — 2026-12-07
- **Reviewer**: Agent (fresh-context adversarial subagent)
- **Scope Cohesion**: PASS — single cohesive capability cleanly split across 4 independently shippable phases.
- **Security**: Remediated 2 Critical + 1 High findings — added shared `assertCanViewSavedReport` IDOR guard (returning `404` on invisible private reports) across `preview`, `drilldown`, `pin`, `duplicate`, and `[id]`; tightened JSONB leaves to strict `jsonbFields` allowlist; added write-time tenant/org validation on `SavedReportShare.principalId`.
- **Performance**: Remediated High finding — switched `one_to_one` filtered joins from full-table `DISTINCT ON` to `LEFT JOIN LATERAL (... ORDER BY ..., id DESC LIMIT 1) ON true`; fixed per-bucket comparison alignment under Top-N `limit` and date granularity; capped `?ids=` URL handoff at `MAX_DRILLDOWN_URL_IDS = 100`.
- **Cache**: Remediated Medium finding — cache key hashes post-interceptor resolved query (and `userId` when an interceptor mutates the request).
- **Commands**: Remediated High + Medium findings — `delete` undo snapshots exact active `shareIds` (never resurrecting revoked shares); `SavedReport` designated as optimistic-lock root with `withScopedApiRequestHeaders`; `pin` uses `SELECT ... FOR UPDATE` on `DashboardLayout`.
- **Risks**: Passed — added multi-org encrypted field union, SQL three-valued `NULL` parity, and `PUT /api/dashboards/layout` + `sales/quotes` characterization tests.
- **Verdict**: Approved.
