# Central Empty-Scope Presence Guard & Automatic Write Invalidation for Response Enrichers

> **Issue:** #14136 (follow-up to #14074, #14077, #13709)
> **Status:** Ready for Implementation

## TLDR

**Key Points:**
- Add one strictly additive, opt-in `presenceGuard` contract on `ResponseEnricher` (`{ tables, emptyValue?, when?, ttlMs? }`) evaluated centrally by `enricher-runner` using per-table cached `SELECT EXISTS(...)` probes scoped to `(tenantId, organizationId)`.
- Register one global MikroORM `EventSubscriber` that inspects flushed `UnitOfWork` change sets in O(1) per table and schedules post-commit cache invalidation via `deferAfterTransactionCommit`, keeping empty-to-populated and delete/restore transitions immediately fresh across all write paths and across processes (when backed by Redis).
- Adopt `presenceGuard` across the four hot enrichers from #14074 (`wms.sales-order-inventory`, `integrations.external-id-mapping`, `shipping_carriers.sales-shipment-carrier`, `sales.catalog-image:*`), consolidate the existing manual guard in `wms` (#13709), and migrate the out-of-band Playwright fixture (`externalIdsFixture.ts`) onto an `OM_INTEGRATION_TEST`-gated endpoint in `apps/mercato/src/modules/example`.

**Scope:**
- `packages/shared`: additive `EnricherPresenceGuard` type on `ResponseEnricher`, `watchedTables` registry tracking in `enricher-registry`, central presence-guard evaluation in `enricher-runner`, and global MikroORM `EventSubscriber` (`enricher-presence-subscriber`).
- `packages/core` + `packages/shared/lib/di`: wire the presence subscriber in bootstrap/container initialization; adopt `presenceGuard` in `wms_sales`, `integrations`, `shipping_carriers`, `sales`, and `wms`; add missing `(organization_id, tenant_id)` indexes on `sync_external_id_mappings` and `catalog_product_variants`.
- `apps/mercato/src/modules/example` (+ `packages/create-app/template` parity) & Playwright tests: add `OM_INTEGRATION_TEST`-gated `/api/example/qa-external-id-mappings` endpoint, migrate `externalIdsFixture.ts` (`TC-CRM-UMES-SIDEBAR-001`), extend `TC-SHIP-019`, and add end-to-end presence freshness coverage.
- **Out of Scope (deferred):** per-tenant module enable/disable UI or feature-flag product architecture; production CRUD API for `SyncExternalIdMapping`; changing API response shapes of existing enrichers; forcing non-DB/computed enrichers to opt in.

**Concerns:**
- Touches shared public contract surfaces (`ResponseEnricher`, `enricher-registry`, ORM bootstrap lifecycle) governed by `BACKWARD_COMPATIBILITY.md`; every change is strictly additive-only.
- Rare `UnitOfWork`-bypassing writes (audited across the repo: zero raw SQL writes and zero `em.upsert`/`em.insert`/`em.nativeInsert`/`em.nativeUpdate` on the 10 watched tables; only one `em.nativeDelete(SyncExternalIdMapping, ...)` in `sync_akeneo`) do not fire `afterFlush`; because deletes can only cause a temporary redundant read (never hide new rows), the 30 s TTL is the deliberate safety net with no manual invalidation boilerplate required.

---

## Overview

In multi-tenant and full-module Open Mercato deployments (`apps/mercato/src/modules.ts`), optional modules such as `wms`, `wms_sales`, `integrations`, `shipping_carriers`, and `catalog` are registered globally for the entire installation even when a specific `(tenantId, organizationId)` has zero rows in their backing tables.

This specification defines a single framework-level mechanism that eliminates wasted DB connections, `em.fork()` overhead, and decryption queries on empty tenant/organization scopes while guaranteeing immediate read-after-write freshness through ORM-level post-commit cache invalidation. Operators gain headroom under high concurrency (eliminating the `umes.enricher_timeout` storms observed in #14074), and module authors opt in with 1–4 declarative lines instead of copying ~100 lines of bespoke caching and invalidation glue per enricher.

> **Market Reference**: Studied **Hibernate / Doctrine Second-Level Cache (`UpdateTimestampsCache` / `TimestampRegion`)** and **Odoo (`ormcache` lifecycle invalidation)**.
> - *Adopted*: Central ORM flush/commit lifecycle listener keyed by physical table name so every write path (`makeCrudRoute`, commands, services, background workers) invalidates automatically without per-module manual invalidation boilerplate; declarative opt-in metadata on extensions with strict fail-open semantics.
> - *Rejected*: Global un-scoped table timestamps (causes cross-tenant cache thrashing when Tenant A writes to a table that is empty for Tenant B — we partition strictly by `(table, tenantId, organizationId)`), ORM-level full result-set caching (breaks Open Mercato's encryption and ACL boundaries), and process-local-only signaling (Open Mercato's DI `@open-mercato/cache` with Redis propagates invalidations across instances natively).

---

## Problem Statement

1. **Empty-scope enricher saturation (#14074):** Under 100–200 VU saturation in a sales workload where all 19 target tables of `wms`, `integrations`, `shipping_carriers`, and `catalog` held `0` rows, unguarded enrichers triggered `834–882` `umes.enricher_timeout` errors and `30–51` slow-threshold warnings (`wms.sales-order-inventory`, `integrations.external-id-mapping` with `targetEntity: '*'`, `shipping_carriers.sales-shipment-carrier`, and `sales.catalog-image:*`).
2. **Duplication and stale-`false` regressions (#14077 vs #13709):** Copying the manual ~100-line existence cache from `wms/data/enrichers.ts` (#13709) into every hot enricher duplicates cache resolution, SQL probing, logging, and telemetry across modules — and makes it trivially easy to miss write-path invalidation, causing 30-second stale-`false` regressions right after a first write (e.g., hiding `_carrier` after `POST /api/shipping-carriers/shipments` and breaking `TC-CRM-UMES-SIDEBAR-001`).
3. **Heterogeneous empty behavior:** Existing enrichers do not share one uniform empty response:
   - `shipping_carriers.sales-shipment-carrier` and `sales.catalog-image:*` return records unmodified when empty.
   - `integrations.external-id-mapping` returns `{ ...record, _integrations: {} }` when empty, even though its error/timeout `fallback` is `{}`.
   - `wms.sales-order-inventory` checks a per-tenant integration toggle (`isSalesOrderInventoryEnabled`) first — returning unmodified records when disabled, and `{ ...record, ...EMPTY_ENRICHMENT }` when enabled and empty.
4. **Out-of-band integration test fixture:** `TC-CRM-UMES-SIDEBAR-001` writes `SyncExternalIdMapping` rows via `externalIdsFixture.ts`, which opens a standalone `MikroORM.init` directly against Postgres outside the running app process. With presence caching enabled on `integrations.external-id-mapping`, any prior read caches `false` in the app's process-local memory cache and causes the test to fail for 30 s.

---

## Proposed Solution

Introduce a three-part central mechanism:

1. **Declarative opt-in on `ResponseEnricher`:** Add an optional `presenceGuard` descriptor (`{ tables, emptyValue?, when?, ttlMs? }`). Enrichers omitting `presenceGuard` behave identically to today.
2. **Central per-table presence evaluation in `enricher-runner`:** On enricher registration, `enricher-registry` validates all declared table names and maintains a process-wide `watchedTables: ReadonlySet<string>` on `globalThis`. Before invoking `enrichOne`/`enrichMany` (and before read-through delta caching), `enricher-runner` evaluates `when` (if present), checks per-table cached presence keys `umes:presence:<table>:<tenantId>:<organizationId>` under `runWithCacheTenant(tenantId, ...)`, executes a single batched primary-DB `SELECT EXISTS(...)` query for any cache-missed tables, and short-circuits when all declared tables are empty.
3. **Global post-commit MikroORM invalidation subscriber:** Register one idempotent MikroORM `EventSubscriber` on the ORM `EventManager`. On `afterFlush`, non-watched tables exit in O(1) via `watchedTables.has(tableName)`. For watched tables, inserts, deletes, and updates touching lifecycle/scope columns (`deleted_at`, `organization_id`, `tenant_id`) schedule a deduplicated post-commit `cache.delete(...)` via `deferAfterTransactionCommit`.

### Design Decisions

| Decision | Rationale |
|----------|-----------|
| Structured `presenceGuard: { tables, emptyValue?, when?, ttlMs? }` | Cleanly separates normal empty-scope payloads (`{ _integrations: {} }`) from error/timeout `fallback` (`{}`), supports conditional enrichers (`wms.sales-order-inventory`'s toggle) in one declarative surface, and stays 1-line simple (`presenceGuard: { tables: ['carrier_shipments'] }`) for standard enrichers. |
| Per-table cache keys (`umes:presence:<table>:<tenant>:<org>`) | Allows multi-table enrichers across modules (`wms` and `wms_sales` sharing `wms_inventory_balances`) to share cached flags, keeps invalidation strictly per physical table, and avoids a reverse `table -> enrichers` invalidation map. |
| Batched SQL probe for cache-missed tables only | On a warm populated org, hitting any single cached `true` table short-circuits with 0 DB queries; on a cold empty org, all missed tables for an enricher are probed in 1 SQL round trip (`SELECT EXISTS(...) AS t_0, EXISTS(...) AS t_1`) rather than N sequential queries. |
| Always `cache.delete` (never `cache.set(..., true)`) on post-commit invalidation | Eliminates races with concurrent deletes and handles inserts of already-soft-deleted rows or insert+delete pairs within one transaction; the next read re-establishes ground truth once from primary DB. |
| Filter `UPDATE` change sets to lifecycle/scope columns (`deleted_at`, `organization_id`, `tenant_id`) | Prevents high-frequency updates on populated tables (e.g. `wms_inventory_balances.quantity_on_hand`, shipment status updates) from thrashing presence cache keys while still catching 100% of soft-deletes, restores, and scope transfers. |
| 30 s TTL safety net for non-`UnitOfWork` SQL (no manual module helpers) | Audited across all 10 watched tables: 0 raw SQL inserts/updates/deletes, 0 `em.upsert`/`em.insert`/`em.nativeInsert`/`em.nativeUpdate` calls, and only 1 `em.nativeDelete` (`sync_akeneo` bulk reset, which only deletes rows and can never hide new data). Relying on the 30 s TTL avoids creating a manual invalidation API that authors can forget to call. |
| Per-record `emptyValue` cloning + in-flight probe coalescing | Cloning `emptyValue` (`structuredClone` or factory) prevents nested-object aliasing/mutation across records or tenants; single-flight in-flight coalescing per `(table, tenantId, organizationId)` prevents 200-VU stampedes on 30 s TTL expiry. |
| `OM_INTEGRATION_TEST`-gated fixture endpoint in `apps/mercato/src/modules/example` | Keeps test-only code completely out of `@open-mercato/core`, matches sibling `example/api/qa-events` and `command-recovery-fixture` conventions, returns `404` when `OM_INTEGRATION_TEST` is off, and exercises the real app ORM → `EventSubscriber` → cache invalidation path in `TC-CRM-UMES-SIDEBAR-001`. |
| Consolidate `wms` (#13709) in the same spec (Phase 5) | Removes ~70 lines of duplicated manual existence-caching boilerplate in `wms/data/enrichers.ts` so the codebase has one canonical mechanism. |

### Alternatives Considered

| Alternative | Why Rejected |
|-------------|--------------|
| Flat `presenceTables: string[]` reusing `enricher.fallback` | Conflates timeout/error fallback with normal empty state (breaks `integrations.external-id-mapping` where `fallback` is `{}` but empty output is `{ _integrations: {} }`) and cannot express `wms_sales`'s integration toggle. |
| Per-enricher cache keys with reverse `table -> enricherIds` invalidation | Prevents sharing cached presence of `wms_inventory_balances` between `wms` and `wms_sales` and complicates invalidation bookkeeping. |
| Exported manual `invalidateEnricherPresence(...)` wired across modules | Introduces a second invalidation discipline developers must remember; unnecessary when zero production raw-SQL inserts exist on watched tables and 30 s TTL bounds rare bulk deletes. |
| Disabling presence cache globally under `OM_INTEGRATION_TEST=true` | Would prevent the general E2E suite from exercising presence-guard invalidation and could mask regressions like #14077 until production. |
| Adding a production CRUD API for `SyncExternalIdMapping` solely for tests | Introduces an unrequested product API subject to `BACKWARD_COMPATIBILITY.md` maintenance obligations. |

---

## User Stories / Use Cases

- **Platform Operator** running a multi-tenant Open Mercato deployment wants unused optional modules to skip DB/decryption work on empty `(tenantId, organizationId)` scopes so high-concurrency endpoints (100–200 VU) do not suffer `umes.enricher_timeout` storms.
- **Tenant User** who creates their first carrier shipment, WMS warehouse/balance, catalog product, or external ID mapping wants the very next list/detail API read to immediately reflect the enriched fields (`_carrier`, `_wms`, `_integrations`, `catalog_snapshot.thumbnailUrl`) with zero 30-second stale window.
- **Module Author** writing a `ResponseEnricher` wants to declare `presenceGuard: { tables: [...] }` in 1–4 lines and get cached empty-scope short-circuiting, fail-open resilience, observability, and automatic post-commit invalidation for free.

---

## Architecture

### Request Read & Write-Invalidation Flow

```mermaid
sequenceDiagram
    participant Client
    participant Runner as enricher-runner
    participant Registry as enricher-registry (watchedTables)
    participant Cache as DI Cache (runWithCacheTenant)
    participant PrimaryDB as PostgreSQL (Primary)
    participant UoW as MikroORM afterFlush
    participant AfterCommit as deferAfterTransactionCommit

    Note over Client,PrimaryDB: Read Path (applyResponseEnrichers / applyResponseEnricherToRecord)
    Client->>Runner: GET /api/sales/orders (tenantId, orgId)
    Runner->>Runner: ACL + disabledTenantIds + detailOnly filter
    alt enricher.presenceGuard declared
        opt presenceGuard.when defined
            Runner->>Runner: await when(context)
            Note right of Runner: returns false → skip enricher (leave record unmodified)
        end
        Runner->>Cache: parallel get(umes:presence:<table>:<tenant>:<org>)
        alt any cached value === true
            Runner->>Runner: present = true (0 DB queries)
        else some tables missed
            Runner->>PrimaryDB: SELECT EXISTS(...) AS t_0, ... (missed tables only)
            Runner->>Cache: set(key, bool, ttl=30s, tags) for each probed table
        end
        alt all tables === false
            Runner-->>Client: merge emptyValue (if any), skip enrichOne/enrichMany
        else any table === true (or fail-open on error)
            Runner->>Runner: run read-through cache / enrichOne / enrichMany
        end
    end

    Note over UoW,Cache: Write Path (any route, command, service, or worker)
    UoW->>Registry: watchedTables.has(changeSet.meta.tableName)
    alt non-watched table
        UoW-->>UoW: O(1) fast return (0 allocations)
    else watched table + (CREATE | DELETE | lifecycle/scope UPDATE)
        UoW->>AfterCommit: deferAfterTransactionCommit(em, invalidateScopes)
        Note right of AfterCommit: dropped automatically on rollback
        AfterCommit->>Cache: runWithCacheTenant(tenantId, () => cache.delete(key))
    end
```

### Component Responsibilities

#### 1. Registry & Table Allowlist (`packages/shared/src/lib/crud/enricher-registry.ts`)
- Maintain a `GLOBAL_WATCHED_TABLES_KEY = '__openMercatoEnricherWatchedTables__'` (`ReadonlySet<string>`) on `globalThis` alongside `__openMercatoResponseEnrichers__` so HMR and duplicated Next.js server chunks see the same set.
- Whenever `registerResponseEnrichers(entries)` runs (including overrides applied via `applyResponseEnricherOverridesToEntries`), rebuild the `Set<string>` from all registered `entry.enricher.presenceGuard?.tables ?? []`.
- **Strict declaration validation:** when `presenceGuard` is defined:
  - `tables` MUST be non-empty (`tables.length > 0`) — an empty array would otherwise cause `.every(...)` checks to silently disable the enricher forever. Throw on empty `tables` during `registerResponseEnrichers` and fail open (`shouldRun: true`) at runtime if an unregistered enricher is invoked via `preFilteredEntries`.
  - Every declared table name MUST match `VALID_SQL_TABLE_NAME = /^[a-z][a-z0-9_]{0,62}$/`. Invalid table names throw during `registerResponseEnrichers` (fail fast at boot/test registration) and fail open at runtime if bypassed.
  - `presenceGuard` MUST NOT be combined with `cacheableOnListHit: true` (the presence subscriber invalidates `umes:presence:*` keys, not CRUD list caches); reject this combination at registration time.
- Export `getEnricherWatchedTables(): ReadonlySet<string>` and `isEnricherWatchedTable(tableName: string): boolean`.

#### 2. Presence Evaluator (`packages/shared/src/lib/crud/enricher-presence.ts`)
Central module in `packages/shared` (zero domain dependencies; imports `runWithCacheTenant` from `@open-mercato/cache`, `createLogger` from `../logger`, and telemetry helpers from `../telemetry/runtime`; automatically exported via `packages/shared/package.json` wildcard `./*/*/*`):
- **Cache key format:**
  `umes:presence:${tableName}:${tenantId}:${organizationId}`
  (always executed inside `runWithCacheTenant(tenantId, ...)` so tenant key partitioning, `REDIS_KEY_PREFIX`, and `CACHE_PERSISTENCE_ENCRYPTION_MODE` record sealing all work transparently).
- **Cache tags:**
  `['umes:presence', `umes:presence:${tableName}`, `tenant:${tenantId}`, `organization:${organizationId}`]`
- **Default TTL:** `DEFAULT_PRESENCE_TTL_MS = 30_000` (overridable per enricher via positive finite `presenceGuard.ttlMs`).
- **Probe timeout budget:** `presenceGuard` evaluation (cache read + DB `EXISTS` probe) is bounded by `Math.min(enricher.timeout ?? DEFAULT_TIMEOUT, 500)` ms (with timer cleanup in `finally`). On probe timeout, log a throttled warning + `reportTelemetryError` (`umes.presence_probe_timeout`) and **fail open** (`shouldRun: true`) so a degraded Redis/DB pool cannot stall a request past the enricher's budget.
- **Single-flight stampede coalescing:** Maintain a process-local `Map<string, Promise<boolean>>` keyed by `${tableName}\0${tenantId}\0${organizationId}` (cleaned up in `finally`) so when a 30 s TTL expires under 100–200 VU saturation, concurrent misses share one in-flight primary-DB `SELECT EXISTS` probe instead of issuing 200 duplicate queries.
- **Evaluation algorithm (`evaluateEnricherPresence(enricher, context, cache)`):**
  1. **Empty `tables` / empty scope fail-open:** if `!tables.length` or `!context.tenantId || !context.organizationId` (empty string sentinel), return `{ shouldRun: true, reason: 'fail_open_scope' }` without querying or caching.
  2. **Missing EM/connection or missing cache fail-open:** if `cache` is null or `em.getConnection?.().execute` is unavailable, return `{ shouldRun: true, reason: 'fail_open_unavailable' }`.
  3. **Cache read pass:** Deduplicate `tables` and verify `VALID_SQL_TABLE_NAME`; inside `runWithCacheTenant(tenantId, ...)`, read cached booleans for all declared tables via `Promise.all`.
     - If ANY `cache.get` throws → log throttled `logger.warn` + `reportTelemetryError(err, { module: 'umes', code: 'umes.presence_cache_read_failed' })` and **fail open** (`shouldRun: true`).
     - If ANY table has cached `true` → return `{ shouldRun: true, reason: 'hit_present' }` immediately (0 DB queries).
     - If ALL tables have cached `false` → return `{ shouldRun: false, reason: 'hit_empty' }` immediately (0 DB queries).
  4. **Batched DB probe for cache-missed tables only (with single-flight coalescing):**
     - Reuse any active in-flight promise for `(table, tenantId, organizationId)`; batch remaining uncoalesced missed tables into one parameterized SQL statement on the **primary** connection (`em.getConnection().execute(sql, params)`) so read-after-write immediately following invalidation never observes read-replica lag:
       ```sql
       select
         exists (
           select 1 from "table_0"
           where organization_id = ? and tenant_id = ? and deleted_at is null
           limit 1
         ) as "t_0",
         exists (
           select 1 from "table_1"
           where organization_id = ? and tenant_id = ? and deleted_at is null
           limit 1
         ) as "t_1"
       ```
     - Parse each `t_i` column defensively (`boolean`, `number`, `'t'/'f'/'true'/'false'/'1'/'0'`); unparseable or missing value defaults to `true` (fail-open).
     - If the SQL query throws (e.g. timeout, connection error, `42P01` undefined table during migration lag, or `42703` missing `deleted_at`) → log throttled `logger.warn` + `reportTelemetryError(err, { module: 'umes', code: 'umes.presence_query_failed' })` and **fail open** (`shouldRun: true`) without caching the error.
  5. **Cache write pass:** Inside `runWithCacheTenant(tenantId, ...)`, write each probed table's boolean result (`cache.set(key, flag, { ttl, tags })`). Cache write failures are logged (throttled) and reported (`umes.presence_cache_write_failed`) without failing the read.
  6. Return `{ shouldRun: anyPresent, reason: anyPresent ? 'miss_present' : 'miss_empty' }`.

#### 3. Integration into `enricher-runner.ts`
In both `applyResponseEnrichers` (list) and `applyResponseEnricherToRecord` (detail):
- In `applyResponseEnrichers`, short-circuit immediately when `items.length === 0` before running `when`, presence probes, or enricher execution (returning `{ items, _meta: { enrichedBy: [] } }` without unnecessary DB/cache work).
- Evaluate `presenceGuard` **before** `read-through` delta cache lookup and **before** `runObservedEnricher`:
  1. If `enricher.presenceGuard.when` is provided, evaluate it inside the enricher's error/timeout guard:
     - If `when(enricherContext)` resolves to `false`: skip the enricher completely (leave `currentItems` / `currentRecord` untouched, do **not** apply `emptyValue`, do **not** add to `enrichedBy` — matching `wms.sales-order-inventory` when its toggle is off).
     - If `when(enricherContext)` throws: handled identically to an enricher failure (rethrow if `critical`, otherwise log + `reportTelemetryError` + apply `fallback` if any).
  2. Call `evaluateEnricherPresence(enricher, enricherContext, cache)` (bounded by the probe timeout budget).
  3. If `!presence.shouldRun`:
     - If `presenceGuard.emptyValue !== undefined`: produce a fresh clone per record (`typeof emptyValue === 'function' ? emptyValue() : structuredClone(emptyValue)`) and merge `{ ...item, ...freshEmptyValue }` onto each record so nested objects (e.g. `_integrations: {}`, `EMPTY_ENRICHMENT`) are never aliased across records, requests, or tenants.
     - Otherwise leave `currentItems` / `currentRecord` unmodified.
     - Push `enricher.id` to `enrichedBy`, record `om.enricher.presence_guard` counter, and `continue` to the next enricher (zero `em.fork()`, zero decryption, zero `read-through` cache key serialization).
  4. `resolveListCacheEnricherPlan` compatibility: `presenceGuard` cannot be combined with `cacheableOnListHit: true` (enforced at registration); for cross-module enrichers (`cacheableOnListHit: false`), `presenceGuard` accelerates every list-cache-hit re-run from multi-query DB work down to a single cached boolean check.

#### 4. Global MikroORM Write-Invalidation Subscriber (`packages/shared/src/lib/crud/enricher-presence-subscriber.ts`)
- Follows the exact lifecycle and HMR-safety patterns of `registerTenantEncryptionSubscriber` (`packages/shared/src/lib/encryption/subscriber.ts`) and `transactionCommitSubscriber` (`packages/shared/src/lib/db/afterCommit.ts`).
- `registerEnricherPresenceSubscriber(em, cacheResolver)`:
  - Guards against duplicate registration per `EventManager` using a `WeakSet<object>` stored under `Symbol.for('@open-mercato/shared/crud/enricherPresenceSubscriberManagers')` on `globalThis`.
  - Stores a process-default cache resolver on `globalThis` (updated during `bootstrap()` / `bootstrapProcessRoot()`), and at invalidation time resolves `cache` in priority order:
    1. Explicit `cache` passed to `registerEnricherPresenceSubscriber` (supports isolated unit / pg-integration tests),
    2. Current request-scope container's `cache` via `getRequestScopeContainer()` (supports `OM_CACHE_SINGLETON=off` and per-request DI overrides),
    3. Process-singleton cache registered by `bootstrap()` / `bootstrapProcessRoot()` (supports detached flushes).
- `afterFlush(args: FlushEventArgs)`:
  1. Read `watchedTables = getEnricherWatchedTables()`. If `watchedTables.size === 0`, return immediately.
  2. Iterate `args.uow.getChangeSets()`. For each `changeSet`:
     - `const tableName = changeSet.meta?.tableName`
     - If `!tableName || !watchedTables.has(tableName)` → `continue` (O(1) fast path, zero allocations for non-watched tables).
     - Inspect `changeSet.type`:
       - `'create'` | `'delete'` | `'delete_early'`: always relevant.
       - `'update'` | `'update_early'`: relevant **only if** `changeSet.payload` contains any of `deleted_at`, `deletedAt`, `organization_id`, `organizationId`, `tenant_id`, `tenantId`. (Skips hot data-column updates such as balance quantities or shipment statuses.)
     - Extract `(tenantId, organizationId)` from `changeSet.entity` (checking `tenantId`/`tenant_id`/`tenant?.id` and `organizationId`/`organization_id`/`organization?.id`), plus from `changeSet.originalEntity` when `changeSet.type` is an update/delete (so an org/tenant move invalidates both old and new scopes).
     - Add `${tableName}\0${tenantId}\0${organizationId}` into a local `Set<string>` (deduplicates bulk flushes of N rows into 1 invalidation per unique `(table, tenant, org)`).
  3. If the deduplicated set is empty, return.
  4. Schedule post-commit invalidation via `await deferAfterTransactionCommit(args.em, async () => { ... })`:
     - Inside the post-commit callback, resolve `cache`; if unavailable (e.g., detached flush under `OM_CACHE_SINGLETON=off`), emit a throttled `logger.warn` (`'Presence cache unavailable during post-commit invalidation'`) + increment `om.enricher.presence_guard` with `result: 'invalidate_unavailable'` and return without throwing.
     - For each `(tableName, tenantId, organizationId)` tuple, run:
       ```ts
       await runWithCacheTenant(tenantId, () =>
         cache.delete(buildEnricherPresenceCacheKey(tableName, tenantId, organizationId)),
       )
       ```
     - Wrap each deletion in `try/catch`: on failure, log throttled `logger.warn` + `reportTelemetryError(err, { module: 'umes', code: 'umes.presence_cache_invalidate_failed' })`. Never reject a committed write (the 30 s TTL bounds staleness).
- **Registration points:**
  - `packages/core/src/bootstrap.ts` → both `bootstrap(container)` (register on `em` + bind default cache resolver) and `bootstrapProcessRoot(root)` (bind default cache resolver).
  - `packages/shared/src/lib/di/container.ts` → `attachRequestPresenceSubscriber(container)` right beside `attachRequestEncryptionSubscriber(container)` so every request-scoped EM (including worker jobs and `bootstrapProcessRoot` paths) has the subscriber attached once per `EventManager`.

#### 5. Observability & Structured Logging
- **Logger:** `createLogger('shared').child({ component: 'umes.presence' })` — throttled warnings (`30_000` ms per failure code/table) to prevent log floods during cache or DB incidents. Never log PII, payloads, or secrets.
- **Telemetry metrics (via `recordTelemetryMetric`):**
  - Counter `om.enricher.presence_guard` (`unit: '{check}'`) with strictly closed, low-cardinality labels:
    - `enricher.id` (registered enricher ID)
    - `result`: `'hit_empty' | 'hit_present' | 'miss_empty' | 'miss_present' | 'when_disabled' | 'fail_open'`
    - Never include `tenantId` or `organizationId` in metric labels (per `packages/shared/AGENTS.md`).
- **Telemetry error codes (via `reportTelemetryError` with `module: 'umes'`):**
  - `umes.presence_cache_read_failed`
  - `umes.presence_cache_write_failed`
  - `umes.presence_query_failed`
  - `umes.presence_probe_timeout`
  - `umes.presence_cache_invalidate_failed`

### Commands & Events
- **No new commands or domain events** are required for the presence guard itself (it is a read-side performance guard coupled to the ORM persistence lifecycle, not a domain mutation).
- For the test-only fixture endpoint in `example` (`/api/example/qa-external-id-mappings`), mutations run through the app's `EntityManager` (non-undoable QA fixture gated behind `OM_INTEGRATION_TEST=true`, matching `example/api/qa-events` and `integrations/api/post/test-oauth-grants`).

---

## Data Models

No new entities or tables are introduced. All 10 watched tables across the 5 target enricher files already declare `organization_id`, `tenant_id`, and `deleted_at`:

| Table | Owning Module | Adopting Enricher(s) | Existing `(organization_id, tenant_id)` Index | Action |
|---|---|---|---|---|
| `wms_inventory_reservations` | `wms` | `wms.sales-order-inventory` | `wms_inventory_reservations_org_tenant_idx` | None |
| `wms_inventory_balances` | `wms` | `wms.sales-order-inventory`, `wms.catalog-product-inventory`, `wms.catalog-variant-inventory` | `wms_inventory_balances_org_tenant_idx` | None |
| `wms_warehouses` | `wms` | `wms.sales-order-inventory` | `wms_warehouses_org_tenant_idx` | None |
| `wms_sales_order_warehouse_assignments` | `wms` | `wms.sales-order-inventory` | `wms_sowa_org_tenant_idx` | None |
| `wms_asns` | `wms` | `wms.sales-order-inventory` | `wms_asns_org_tenant_idx` | None |
| `wms_product_inventory_profiles` | `wms` | `wms.catalog-product-inventory`, `wms.catalog-variant-inventory` | `wms_inventory_profiles_org_tenant_idx` | None |
| `carrier_shipments` | `shipping_carriers` | `shipping_carriers.sales-shipment-carrier` | `(organizationId, tenantId, unifiedStatus)` | None |
| `catalog_products` | `catalog` | `sales.catalog-image:*` | `catalog_products_org_tenant_idx` | None |
| `catalog_product_variants` | `catalog` | `sales.catalog-image:*` | Leading column is `product_id` (not `organization_id`) | **Add index** `catalog_product_variants_org_tenant_idx` on `(organization_id, tenant_id)` |
| `sync_external_id_mappings` | `integrations` | `integrations.external-id-mapping` | Leading columns are `internal_entity_type` / `integration_id` | **Add index** `sync_external_id_mappings_org_tenant_idx` on `(organization_id, tenant_id)` |

**Why the two additive indexes matter:** Under multi-tenant noisy-neighbor load (Tenant A has 500k mappings/variants; Tenant B has 0), `SELECT EXISTS(SELECT 1 FROM <table> WHERE organization_id = ? AND tenant_id = ? AND deleted_at IS NULL LIMIT 1)` would fall back to a sequential scan without a leading `(organization_id, tenant_id)` index. With the index, every cold presence probe is a sub-millisecond index lookup returning at most 1 row (`LIMIT 1`). Generate migrations via `yarn db:generate` (normal additive `CREATE INDEX` migrations committed with snapshots).

**Semantic parity verified:** All 5 adopting enricher modules (`wms_sales`, `integrations`, `shipping_carriers`, `sales`, `wms`) already filter strictly by `organization_id = context.organizationId AND tenant_id = context.tenantId AND deleted_at IS NULL` (verified in source — none read soft-deleted rows or `organization_id IS NULL` rows). Future adopters declaring `presenceGuard` MUST only name tables with `(organization_id, tenant_id, deleted_at)` columns; a unit/boot metadata check test verifies every watched table against MikroORM entity metadata so a missing column cannot cause silent per-request `42703` fail-open regressions.

**Sensitive data / Encryption:** Presence flags store only a non-sensitive boolean (`true`/`false`) keyed by opaque table name and scope UUIDs — zero PII, credentials, or domain payloads. Because all cache reads/writes run under `runWithCacheTenant(tenantId, ...)`, they automatically obey `CACHE_PERSISTENCE_ENCRYPTION_MODE` when cache sealing is enabled.

---

## API Contracts

### 1. Additive `ResponseEnricher` Contract (`packages/shared/src/lib/crud/response-enricher.ts`)

```ts
/**
 * Declarative empty-scope presence guard for a response enricher.
 *
 * When configured, the enricher runner checks cached per-(tenantId, organizationId)
 * row existence across `tables` (OR semantics) before calling `enrichOne`/`enrichMany`.
 * When all declared tables are empty for the scope, the enricher is short-circuited
 * and `emptyValue` (if provided) is shallow-merged onto each record.
 *
 * Cached presence flags are automatically invalidated post-commit by the global
 * MikroORM presence subscriber whenever a watched table receives an insert, delete,
 * or lifecycle/scope update (`deleted_at`, `organization_id`, `tenant_id`).
 */
export interface EnricherPresenceGuard {
  /**
   * Physical SQL table names that back this enricher (must contain
   * `organization_id`, `tenant_id`, and `deleted_at` columns and match
   * `/^[a-z][a-z0-9_]{0,62}$/`).
   */
  tables: readonly string[]

  /**
   * Optional empty-scope payload (or factory returning one) merged into each record
   * when all `tables` are empty for the scope (distinct from error/timeout `fallback`).
   * Static objects are cloned per record (`structuredClone`) to prevent nested-object
   * aliasing across items or requests. Omit to return records unmodified on empty scope.
   */
  emptyValue?: Record<string, unknown> | (() => Record<string, unknown>)

  /**
   * Optional predicate evaluated before the presence probe (e.g. a per-tenant
   * integration toggle). Returning `false` skips the enricher completely and
   * leaves records unmodified (does NOT apply `emptyValue`).
   */
  when?: (context: EnricherContext) => boolean | Promise<boolean>

  /**
   * Cache TTL safety net in milliseconds. Default: 30_000 (30 s).
   */
  ttlMs?: number
}

export interface ResponseEnricher<TRecord = any, TEnriched = any> {
  // ... all existing fields unchanged ...
  /**
   * Optional empty-scope presence guard evaluated centrally by the enricher runner.
   * Omit to preserve existing unconditional execution.
   */
  presenceGuard?: EnricherPresenceGuard
}
```

### 2. Test-Only Integration Fixture Endpoint (`apps/mercato/src/modules/example/api/qa-external-id-mappings/route.ts`)

Mirrors `apps/mercato/src/modules/example/api/qa-events/route.ts` and `command-recovery-fixture/route.ts` (and mirrored into `packages/create-app/template/src/modules/example/api/qa-external-id-mappings/route.ts` via `yarn template:sync:fix`).

- **Gate:** Enabled **only** when `parseBooleanWithDefault(process.env.OM_INTEGRATION_TEST, false) === true`. Returns `404 { error: 'Not found' }` for all callers when disabled.
- **Metadata & Auth:**
  ```ts
  export const metadata = {
    POST: { requireAuth: true, requireFeatures: ['integrations.manage'] },
    PATCH: { requireAuth: true, requireFeatures: ['integrations.manage'] },
    DELETE: { requireAuth: true, requireFeatures: ['integrations.manage'] },
  }
  ```
- **Scope Enforcement & Decoupling:** Always resolves `(tenantId, organizationId)` from `resolveOrganizationScopeForRequest(container, auth, req)` (returns `400` if organization scope is missing; never trusts arbitrary tenant/org IDs from body). Resolves `SyncExternalIdMapping` via `tryResolve(container, 'SyncExternalIdMapping')` (already registered in `packages/core/src/modules/integrations/di.ts`, returning `503` if `integrations` is disabled) so `example` has zero direct ORM entity imports across modules and stays clean under `module-decoupling.test.ts` and `create-app` standalone builds.
- **Mutation Guards:** Every handler runs `runRouteMutationGuards(...)` before writing to `em` and awaits `result.runAfterSuccess(...)` after commit (per `packages/core/AGENTS.md`).
- **OpenAPI:** Exports `openApi: OpenApiRouteDoc` with `exampleTag`.
- **Operations (Zod-validated):**
  - `POST /api/example/qa-external-id-mappings`
    - Request: `{ integrationId: string (min 1, max 120), entityType: string (min 1, max 120), entityId: string (uuid), externalId: string (min 1, max 500), syncStatus?: 'synced' | 'pending' | 'error' | 'not_synced' }`
    - Behavior: creates and flushes `SyncExternalIdMapping` via the app's request-scoped `em`, triggering the real MikroORM `EventSubscriber` post-commit invalidation.
    - Response `201`: `{ id: string }`
  - `PATCH /api/example/qa-external-id-mappings`
    - Request: `{ id: string (uuid), externalId: string (min 1, max 500), syncStatus?: 'synced' | 'pending' | 'error' | 'not_synced' }`
    - Behavior: loads scoped record (`id`, `tenantId`, `organizationId`, `deletedAt: null`), updates fields, and flushes via `em`.
    - Response `200`: `{ ok: true }` (`404` if not found in scope)
  - `DELETE /api/example/qa-external-id-mappings`
    - Request: `{ id: string (uuid) }`
    - Behavior: loads scoped record (`id`, `tenantId`, `organizationId`), removes it via `em.remove(mapping).flush()`, triggering post-commit invalidation.
    - Response `200`: `{ ok: true }` (`404` if not found in scope)
  - Errors: `400` (validation / missing organization scope), `401` (unauthenticated), `403` (missing `integrations.manage`), `404` (flag off or record not in scope).

---

## Internationalization (i18n)

N/A — Pure backend infrastructure (`packages/shared`, `packages/core` enrichers) and an `OM_INTEGRATION_TEST`-gated QA fixture endpoint. Zero user-facing UI strings are added or changed.

## UI/UX

N/A — No frontend pages, components, layouts, providers, or styles are modified. Consequently, the Frontend Architecture Contract (`references/frontend-architecture-contract.md`) and Design System component/token rules are N/A for this specification.

## Configuration

| Setting | Default | Purpose |
|---|---|---|
| `presenceGuard.ttlMs` (per enricher) | `30_000` ms | TTL safety net for cached per-table presence booleans; covers rare `UnitOfWork`-bypassing writes (e.g. `em.nativeDelete`) and cross-process convergence when `CACHE_STRATEGY=memory`. |
| `OM_INTEGRATION_TEST` (existing env var) | `false` | Gates `/api/example/qa-external-id-mappings`; returns `404` whenever unset or false. No new environment variables are introduced. |

---

## Migration & Backward Compatibility

Reviewed against [`BACKWARD_COMPATIBILITY.md`](../../BACKWARD_COMPATIBILITY.md):

1. **`ResponseEnricher` (`packages/shared/src/lib/crud/response-enricher.ts`):** Strictly **additive-only** — adds optional `presenceGuard?: EnricherPresenceGuard` and exports `EnricherPresenceGuard`. Every existing enricher continues compiling and executing unchanged.
2. **`enricher-registry.ts` (`packages/shared/src/lib/crud/enricher-registry.ts`):** Existing exports (`registerResponseEnrichers`, `getResponseEnrichers`, `getEnrichersForEntity`) keep their exact signatures and return types. Adds additive exports `getEnricherWatchedTables` and `isEnricherWatchedTable`.
3. **ORM / Bootstrap lifecycle (`packages/core/src/bootstrap.ts`, `packages/shared/src/lib/di/container.ts`):** Additive subscriber registration (`registerEnricherPresenceSubscriber`) with `WeakSet` idempotency guard; no changes to existing DI token names or signatures.
4. **`hasAnyWmsInventoryData` (`packages/core/src/modules/wms/lib/inventoryRead.ts`):** Retained as an exported function in Phase 5 rather than removed in one release; annotated with `@deprecated Use ResponseEnricher.presenceGuard instead. earliest-removal=0.14.0` and documented in an `upgrade-notes/unreleased/` fragment per the Deprecation Protocol.
5. **Database migrations:** Two additive `CREATE INDEX` migrations (`sync_external_id_mappings_org_tenant_idx` and `catalog_product_variants_org_tenant_idx`). Zero schema-breaking changes, zero data backfill required, fully backward-compatible for rolling deploys.
6. **API response shapes:** Preserved byte-for-byte for all 5 adopting enricher modules (`wms_sales`, `integrations`, `shipping_carriers`, `sales`, `wms`).

---

## Implementation Plan

### Phase 1: Core Presence Guard Contract, Registry & Runner (`packages/shared`)
1. Add `EnricherPresenceGuard` interface and optional `presenceGuard?: EnricherPresenceGuard` field to `ResponseEnricher` in `packages/shared/src/lib/crud/response-enricher.ts`.
2. Update `packages/shared/src/lib/crud/enricher-registry.ts` to validate declared `presenceGuard.tables` against `/^[a-z][a-z0-9_]{0,62}$/`, rebuild the `globalThis`-backed `watchedTables` `ReadonlySet<string>` inside `registerResponseEnrichers`, and export `getEnricherWatchedTables` / `isEnricherWatchedTable`.
3. Create `packages/shared/src/lib/crud/enricher-presence.ts` implementing `buildEnricherPresenceCacheKey`, `buildEnricherPresenceCacheTags`, `evaluateEnricherPresence` (per-table cache lookup under `runWithCacheTenant`, batched primary-DB `SELECT EXISTS(...)` for missed tables, defensive boolean parsing, fail-open error handling, throttled structured logging, and `om.enricher.presence_guard` counter + error telemetry).
4. Wire `presenceGuard` evaluation (including `when`, `emptyValue`, and `enrichedBy` accounting) into `applyResponseEnrichers` and `applyResponseEnricherToRecord` in `packages/shared/src/lib/crud/enricher-runner.ts`.
5. Add unit tests (`packages/shared/src/lib/crud/__tests__/enricher-presence.test.ts` and runner tests) covering empty short-circuit (with and without `emptyValue`), populated pass-through, multi-table OR semantics, partial cache hit + single batched miss query, `when` predicate (`false` skips without `emptyValue`), TTL expiry, invalid table-name rejection, empty scope fail-open, and cache/DB error fail-open.

### Phase 2: Global MikroORM Post-Commit Invalidation Subscriber (`packages/shared` + `packages/core`)
1. Create `packages/shared/src/lib/crud/enricher-presence-subscriber.ts` implementing `registerEnricherPresenceSubscriber` and `setEnricherPresenceDefaultCache` using `afterFlush`, O(1) `watchedTables.has(tableName)`, lifecycle/scope column filtering on `UPDATE`, scope extraction (including `originalEntity` on scope moves), per-flush deduplication, and `deferAfterTransactionCommit` + `runWithCacheTenant` post-commit `cache.delete`.
2. Wire `registerEnricherPresenceSubscriber` and `setEnricherPresenceDefaultCache` in `packages/core/src/bootstrap.ts` (`bootstrap` and `bootstrapProcessRoot`) and `packages/shared/src/lib/di/container.ts` (alongside `attachRequestEncryptionSubscriber`).
3. Add unit tests (`packages/shared/src/lib/crud/__tests__/enricher-presence-subscriber.test.ts`) verifying O(1) skip for non-watched tables, post-commit invalidation on `CREATE`/`DELETE`/soft-delete `UPDATE`/restore `UPDATE`/org-move `UPDATE`, skip on non-lifecycle `UPDATE`, bulk flush deduplication, rollback safety (no invalidation when transaction rolls back), idempotent registration, and fail-open behavior when `cache.delete` throws.

### Phase 3: Supporting Indexes & Hot Enricher Adoption (#14074)
1. Add `@Index({ name: 'sync_external_id_mappings_org_tenant_idx', properties: ['organizationId', 'tenantId'] })` to `SyncExternalIdMapping` (`packages/core/src/modules/integrations/data/entities.ts`) and `@Index({ name: 'catalog_product_variants_org_tenant_idx', properties: ['organizationId', 'tenantId'] })` to `CatalogProductVariant` (`packages/core/src/modules/catalog/data/entities.ts`), and generate migrations via `yarn db:generate`.
2. Adopt `presenceGuard` in the four #14074 enricher files:
   - `packages/core/src/modules/wms_sales/data/enrichers.ts` (`wms.sales-order-inventory`): `tables: ['wms_inventory_reservations', 'wms_inventory_balances', 'wms_warehouses', 'wms_sales_order_warehouse_assignments', 'wms_asns']`, `emptyValue: EMPTY_ENRICHMENT`, `when: isSalesOrderInventoryEnabled`, `ttlMs: WMS_ENRICHER_CACHE_TTL_MS`.
   - `packages/core/src/modules/integrations/data/enrichers.ts` (`integrations.external-id-mapping`): `tables: ['sync_external_id_mappings']`, `emptyValue: { _integrations: {} }`.
   - `packages/core/src/modules/shipping_carriers/data/enrichers.ts` (`shipping_carriers.sales-shipment-carrier`): `tables: ['carrier_shipments']`.
   - `packages/core/src/modules/sales/data/enrichers.ts` (`sales.catalog-image:sales:sales_quote_line` & `sales.catalog-image:sales:sales_order_line`): `tables: ['catalog_products', 'catalog_product_variants']`.
3. Add/update unit tests for all four enrichers verifying `presenceGuard` metadata, empty short-circuit output parity, and non-empty pass-through.

### Phase 4: Integration Fixture Migration & E2E Freshness Coverage
1. Create `apps/mercato/src/modules/example/api/qa-external-id-mappings/route.ts` (gated by `OM_INTEGRATION_TEST=true`, `integrations.manage`, Zod validation, `runRouteMutationGuards`, `openApi`), plus unit tests in `apps/mercato/src/modules/example/api/qa-external-id-mappings/__tests__/route.test.ts` (including 404 when flag is off, auth/feature checks, tenant/org scoping).
2. Mirror into `packages/create-app/template` via `yarn template:sync:fix` and run `yarn generate`.
3. Migrate `packages/core/src/modules/customers/__integration__/helpers/externalIdsFixture.ts` to call `/api/example/qa-external-id-mappings` (using the admin token from `TC-CRM-UMES-SIDEBAR-001.spec.ts`) and add `'example'` to `integrationMeta.dependsOnModules` in `TC-CRM-UMES-SIDEBAR-001.spec.ts`.
4. Extend `packages/core/src/modules/shipping_carriers/__integration__/TC-SHIP-019.spec.ts` with a pre-read of `GET /api/sales/shipments` before `createShipment()` to prove empty-read → write → immediate re-read freshness (`_carrier` visible without waiting 30 s).
5. Add self-contained Playwright integration tests verifying empty-read → write → immediate re-read freshness across `integrations`, `wms_sales`, and `sales` catalog-image enrichers (creating and cleaning up their own fixtures).

### Phase 5: Consolidate `wms` (#13709)
1. Adopt `presenceGuard: { tables: ['wms_product_inventory_profiles', 'wms_inventory_balances'], emptyValue: EMPTY_CATALOG_ENRICHMENT, ttlMs: WMS_ENRICHER_CACHE_TTL_MS }` on `wms.catalog-product-inventory` and `wms.catalog-variant-inventory` in `packages/core/src/modules/wms/data/enrichers.ts`, and remove the duplicated private `hasCachedWmsInventoryData` / `buildInventoryExistenceCacheKey` / `resolveCache` boilerplate.
2. Mark `hasAnyWmsInventoryData` in `packages/core/src/modules/wms/lib/inventoryRead.ts` as `@deprecated` (`earliest-removal=0.14.0`) and add an `upgrade-notes/unreleased/` fragment.
3. Update `packages/core/src/modules/wms/data/__tests__/enrichers.cache-behavior.test.ts` to test via the central `enricher-runner` presence guard while preserving the existing `hasAnyWmsInventoryData` compatibility unit tests.

### File Manifest

| File | Action | Purpose |
|---|---|---|
| `packages/shared/src/lib/crud/response-enricher.ts` | Modify | Add `EnricherPresenceGuard` type and optional `presenceGuard` property |
| `packages/shared/src/lib/crud/enricher-registry.ts` | Modify | Validate declared tables and maintain `watchedTables` on `globalThis` |
| `packages/shared/src/lib/crud/enricher-presence.ts` | Create | Per-table cached `SELECT EXISTS` evaluator, fail-open handling, telemetry |
| `packages/shared/src/lib/crud/enricher-presence-subscriber.ts` | Create | Global MikroORM `EventSubscriber` with post-commit invalidation |
| `packages/shared/src/lib/crud/enricher-runner.ts` | Modify | Integrate `presenceGuard` (`when`, presence check, `emptyValue`) |
| `packages/shared/src/lib/di/container.ts` | Modify | Attach presence subscriber on request container EM |
| `packages/core/src/bootstrap.ts` | Modify | Register presence subscriber & process-default cache in `bootstrap` / `bootstrapProcessRoot` |
| `packages/core/src/modules/integrations/data/entities.ts` | Modify | Add `sync_external_id_mappings_org_tenant_idx` |
| `packages/core/src/modules/catalog/data/entities.ts` | Modify | Add `catalog_product_variants_org_tenant_idx` |
| `packages/core/src/modules/{integrations,catalog}/migrations/*` | Create | Generated migrations + snapshots (`yarn db:generate`) |
| `packages/core/src/modules/wms_sales/data/enrichers.ts` | Modify | Declare `presenceGuard` on `wms.sales-order-inventory` |
| `packages/core/src/modules/integrations/data/enrichers.ts` | Modify | Declare `presenceGuard` on `integrations.external-id-mapping` |
| `packages/core/src/modules/shipping_carriers/data/enrichers.ts` | Modify | Declare `presenceGuard` on `shipping_carriers.sales-shipment-carrier` |
| `packages/core/src/modules/sales/data/enrichers.ts` | Modify | Declare `presenceGuard` on `sales.catalog-image:*` |
| `packages/core/src/modules/wms/data/enrichers.ts` | Modify | Migrate `wms.catalog-{product,variant}-inventory` onto `presenceGuard` |
| `packages/core/src/modules/wms/lib/inventoryRead.ts` | Modify | Deprecate `hasAnyWmsInventoryData` (`earliest-removal=0.14.0`) |
| `apps/mercato/src/modules/example/api/qa-external-id-mappings/route.ts` | Create | `OM_INTEGRATION_TEST`-gated fixture endpoint for `SyncExternalIdMapping` |
| `packages/create-app/template/src/modules/example/api/qa-external-id-mappings/route.ts` | Create | Template parity mirror (`yarn template:sync:fix`) |
| `packages/core/src/modules/customers/__integration__/helpers/externalIdsFixture.ts` | Modify | Switch from direct Postgres ORM to `/api/example/qa-external-id-mappings` |
| `packages/core/src/modules/customers/__integration__/TC-CRM-UMES-SIDEBAR-001.spec.ts` | Modify | Pass auth token to fixture and add `'example'` to `dependsOnModules` |
| `packages/core/src/modules/shipping_carriers/__integration__/TC-SHIP-019.spec.ts` | Modify | Add pre-read before `createShipment()` to verify immediate post-write freshness |
| `packages/shared/src/lib/crud/__tests__/enricher-presence*.test.ts` | Create | Unit tests for evaluator, runner integration, and MikroORM subscriber |
| `packages/core/src/modules/{wms,wms_sales,integrations,shipping_carriers,sales}/data/__tests__/*` | Modify/Create | Unit tests for adopted enrichers |
| `upgrade-notes/unreleased/*` | Create | Deprecation notice for `hasAnyWmsInventoryData` |

### Testing Strategy
- **Unit tests (`packages/shared` & `packages/core`):**
  - Presence evaluator: cache hit (`true`/`false`), partial miss batched SQL, empty scope fail-open, cache read/write failure fail-open, SQL error (`42P01` / timeout) fail-open, TTL expiry, invalid SQL identifier rejection, `when` returning `false` vs throwing.
  - MikroORM subscriber: O(1) ignore for unwatched tables, `CREATE` / `DELETE` / soft-delete `UPDATE` / restore `UPDATE` / org-transfer `UPDATE` invalidation, ignore non-lifecycle `UPDATE`, bulk flush deduplication, transaction rollback & savepoint rollback safety, fail-open on `cache.delete` error.
  - QA fixture route (`apps/mercato/src/modules/example/api/qa-external-id-mappings/__tests__/route.test.ts`): returns `404` when `OM_INTEGRATION_TEST` is off, enforces `integrations.manage` and organization scope, validates payloads with Zod.
- **PostgreSQL integration tests:** real MikroORM transaction commit + rollback + savepoint rollback against Postgres verifying `afterFlush` + `deferAfterTransactionCommit` invalidates presence cache only on commit.
- **Playwright E2E tests (self-contained fixtures + cleanup):**
  - `TC-CRM-UMES-SIDEBAR-001.spec.ts`: passes with `integrations.external-id-mapping` presence guard enabled (verifying create → immediate read → update → delete → immediate empty read).
  - `TC-SHIP-019.spec.ts`: pre-reads `/api/sales/shipments` on an empty scope (primes `false`), creates carrier shipment via `POST /api/shipping-carriers/shipments`, and immediately re-reads `/api/sales/shipments` asserting `_carrier` is present.
  - New self-contained E2E coverage for `wms_sales` (empty order list read → create warehouse/balance/reservation → immediate re-read shows `_wms`) and `sales` catalog-image enricher (empty line read → create catalog product/media → immediate re-read reflects updated thumbnail).

---

## Risks & Impact Review

### Data Integrity Failures
- **Rolled-back transaction:** Because invalidation runs strictly via `deferAfterTransactionCommit(args.em, ...)`, a rolled-back transaction or savepoint drops its pending callback and never mutates cache state.
- **Concurrent write + cache fill race:** A concurrent read probing `EXISTS` (`false`) while another request commits an insert could briefly write a stale `false` after `cache.delete` ran. Bounded strictly by the 30 s TTL safety net and low probability (sub-millisecond window on first-ever write in an org).
- **Non-`UnitOfWork` writes & reference deletes:** `em.nativeDelete` / `em.nativeInsert` / `em.nativeUpdate` / `em.upsert` / `em.insert` and raw SQL bypass `afterFlush`. Verified across the entire repo: zero raw SQL writes and zero `upsert`/`insert`/`nativeInsert`/`nativeUpdate` calls touch any of the 10 watched tables, and the lone `em.nativeDelete` (`sync_akeneo`) deletes rows only (worst case: 30 s of normal enricher execution, never hidden data). Similarly, `em.remove(em.getReference(Entity, id))` yields a delete change set without `tenantId`/`organizationId`; skipping invalidation on that delete is safe and bounded by the 30 s TTL.

### Cascading Failures & Side Effects
- **Cache outage or serialization failure:** Both read (`evaluateEnricherPresence`) and invalidation (`afterFlush` post-commit) fail open — reads fall through to normal enricher execution and committed writes never fail due to a cache error.
- **DB probe failure / missing table during rolling migration:** Caught and failed open (`shouldRun: true`) with throttled warning + telemetry error so enrichers degrade to their pre-guard behavior.
- **Circular dependencies:** Zero circularity — `enricher-presence.ts` and `enricher-presence-subscriber.ts` live in `@open-mercato/shared` (depending only on `@open-mercato/cache` and `@mikro-orm/core`), never importing from `@open-mercato/core`.

### Tenant & Data Isolation Risks
- **Isolation boundary:** Every cache key encodes both `tenantId` and `organizationId` (`umes:presence:<table>:<tenantId>:<organizationId>`), every cache call runs inside `runWithCacheTenant(tenantId, ...)`, and every SQL `EXISTS` query binds `organization_id = ? AND tenant_id = ? AND deleted_at IS NULL`.
- **Empty sentinel guard:** `context.tenantId === ''` or `context.organizationId === ''` immediately fails open without reading or writing any cache key, preventing cross-tenant/global key collisions.
- **Noisy neighbor:** Tenant A's high-frequency writes only invalidate `(table, tenantA, orgA)` and never evict Tenant B's cached `false`. Adding `(organization_id, tenant_id)` indexes on `sync_external_id_mappings` and `catalog_product_variants` keeps Tenant B's cold probe O(log N) even if Tenant A holds millions of rows.

### Migration & Deployment Risks
- **Zero-downtime deploy & index lock impact:** Strictly additive TypeScript contracts and two additive `CREATE INDEX` migrations (`sync_external_id_mappings_org_tenant_idx`, `catalog_product_variants_org_tenant_idx`). Old and new app instances can share the same Redis cache and DB safely during rolling deployment. Note that standard MikroORM `CREATE INDEX` takes a `SHARE` lock (briefly blocking writes on those two tables during migration); for large existing production installations with 500k+ rows in `sync_external_id_mappings` or `catalog_product_variants`, operators may pre-create the same named indexes with `CREATE INDEX CONCURRENTLY IF NOT EXISTS` before running migrations.
- **Multi-instance convergence:** Under `CACHE_STRATEGY=redis`, `cache.delete` propagates across all app replicas immediately. Under `CACHE_STRATEGY=memory` (single-instance dev/test or misconfigured multi-instance), staleness is bounded by the 30 s TTL.

### Operational Risks
- **Observability:** `om.enricher.presence_guard` counter (`result` enum) plus four `umes.presence_*_failed` error codes and throttled `logger.warn` entries give immediate visibility into hit rates, fail-open spikes, and cache/DB issues without high-cardinality labels.
- **Blast radius:** Failure of the presence guard degrades cleanly to pre-change behavior (enrichers run directly); it cannot corrupt domain records or break API responses.

### Risk Register

#### Stale-`false` window from concurrent read/write race
- **Scenario**: Request A runs a cold `SELECT EXISTS` seeing `false` just before Request B commits the first row and runs `cache.delete`; Request A then writes `false` to cache.
- **Severity**: Medium
- **Affected area**: First-ever write into an empty `(tenantId, organizationId)` scope for an opted-in enricher.
- **Mitigation**: Keep the cold-probe-to-`cache.set` window minimal, run probes on the primary connection (avoiding replica lag), and cap TTL at 30 s.
- **Residual risk**: Sub-millisecond race window on the first row in an org; self-heals within 30 s (or immediately on a second write). Acceptable given fail-safe TTL bound.

#### Missing `(organization_id, tenant_id)` index causing sequential scan on noisy-neighbor table
- **Scenario**: Tenant A has 500k rows in `sync_external_id_mappings` or `catalog_product_variants`; Tenant B has 0 rows and runs a cold presence probe every 30 s.
- **Severity**: High
- **Affected area**: `integrations.external-id-mapping` and `sales.catalog-image:*` cold reads under multi-tenant load.
- **Mitigation**: Ship additive composite `(organization_id, tenant_id)` indexes on `sync_external_id_mappings` and `catalog_product_variants` in Phase 3 alongside enricher adoption.
- **Residual risk**: Negligible once indexed; index size overhead is minimal.

#### Test-only QA endpoint exposed in production
- **Scenario**: `/api/example/qa-external-id-mappings` is accidentally reachable in a production deployment.
- **Severity**: High
- **Affected area**: `sync_external_id_mappings` table integrity in `apps/mercato` / standalone apps.
- **Mitigation**: Hard-gated by `parseBooleanWithDefault(process.env.OM_INTEGRATION_TEST, false)` returning `404` before any logic, PLUS `requireAuth: true`, `requireFeatures: ['integrations.manage']`, `resolveOrganizationScopeForRequest`, and `runRouteMutationGuards`. Isolated inside `apps/mercato/src/modules/example` (never in `@open-mercato/core`).
- **Residual risk**: Only reachable if an operator explicitly sets `OM_INTEGRATION_TEST=true` in production AND a caller has `integrations.manage`; matches existing `qa-events` and `command-recovery-fixture` security posture.

#### High-frequency `UPDATE` traffic invalidating populated presence keys
- **Scenario**: A busy tenant updates `wms_inventory_balances` or `carrier_shipments` hundreds of times per second, causing excessive cache deletes and cold `EXISTS` re-probes.
- **Severity**: Medium
- **Affected area**: Populated tenants using WMS or shipping carriers under load.
- **Mitigation**: In `afterFlush`, `UPDATE` change sets trigger invalidation ONLY when `payload` touches `deleted_at`/`deletedAt`, `organization_id`/`organizationId`, or `tenant_id`/`tenantId`, and per-flush scopes are deduplicated into a `Set`.
- **Residual risk**: Bulk soft-deletes still invalidate once per flush per unique `(table, tenant, org)` — expected and O(1).

#### SQL identifier injection via misconfigured `presenceGuard.tables`
- **Scenario**: A third-party enricher passes an invalid or crafted table string into `presenceGuard.tables`.
- **Severity**: High
- **Affected area**: Raw `SELECT EXISTS` SQL construction in `enricher-presence.ts`.
- **Mitigation**: Strict allowlist validation (`/^[a-z][a-z0-9_]{0,62}$/`) enforced both at `registerResponseEnrichers` (throws) and before SQL construction (double-quoted identifier; rejects and fails open if bypassed), with `organization_id` and `tenant_id` strictly bound as `?` parameters.
- **Residual risk**: None for SQL injection; a valid-syntax nonexistent table name hits `42P01` and fails open with throttled warning + telemetry.

---

## Final Compliance Report — 2026-12-23

### AGENTS.md Files Reviewed
- `AGENTS.md` (root)
- `packages/shared/AGENTS.md`
- `packages/core/AGENTS.md`
- `packages/cache/AGENTS.md`
- `packages/create-app/AGENTS.md`
- `BACKWARD_COMPATIBILITY.md`

### Compliance Matrix

| Rule Source | Rule | Status | Notes |
|-------------|------|--------|-------|
| root `AGENTS.md` | No direct ORM relationships between modules | Compliant | No ORM relations added; `example` QA fixture resolves `SyncExternalIdMapping` via DI (`tryResolve`), never cross-module ORM imports |
| root `AGENTS.md` | Filter by `organization_id` (and `tenant_id`) | Compliant | Every `SELECT EXISTS` probe binds `organization_id = ? AND tenant_id = ? AND deleted_at IS NULL`; empty string sentinels fail open without caching |
| root `AGENTS.md` | Follow `BACKWARD_COMPATIBILITY.md` before touching any contract surface | Compliant | `ResponseEnricher.presenceGuard` and registry exports are strictly additive-only; `hasAnyWmsInventoryData` is deprecated with `earliest-removal=0.14.0` + `upgrade-notes/unreleased/` fragment |
| root `AGENTS.md` | Structured logging (`createLogger`) and `reportError` on caught errors | Compliant | Uses `createLogger('shared').child({ component: 'umes.presence' })` + `reportTelemetryError` (`umes.presence_*_failed`) on every catch |
| root `AGENTS.md` | Self-contained integration tests shipped with the feature | Compliant | Phase 4 updates `TC-CRM-UMES-SIDEBAR-001`, extends `TC-SHIP-019`, and adds self-contained E2E coverage for `wms_sales` and `sales` with full fixture cleanup |
| root `AGENTS.md` (UI/DS/i18n/Money/Encryption) | DS tokens, shared UI primitives, i18n, `Money` value objects, `encryption.ts` maps | N/A | Backend infrastructure + boolean presence cache only; zero UI files, zero user-facing strings, zero monetary fields, zero new PII/encrypted columns |
| `packages/shared/AGENTS.md` | Zero domain imports from `@open-mercato/core`; precise types (no `any`); low-cardinality telemetry labels (never `tenantId`) | Compliant | `enricher-presence*.ts` live in `packages/shared`, depend only on `@open-mercato/cache` and `@mikro-orm/core`, export strict `EnricherPresenceGuard`, and emit only closed `result` + `enricher.id` labels |
| `packages/core/AGENTS.md` | Every API route file MUST export `openApi`; custom write routes MUST wire `runRouteMutationGuards`; declarative `metadata` with `requireAuth`/`requireFeatures` | Compliant | `apps/mercato/src/modules/example/api/qa-external-id-mappings/route.ts` exports `openApi`, declares `metadata` (`requireAuth: true`, `requireFeatures: ['integrations.manage']`), validates with Zod, and wires `runRouteMutationGuards` |
| `packages/cache/AGENTS.md` | Resolve cache via DI (`container.resolve('cache')`), scope via `runWithCacheTenant`, attach tenant/org tags, post-commit invalidation outside `withAtomicFlush` | Compliant | All cache reads/writes/deletes resolve DI `cache`, run inside `runWithCacheTenant(tenantId, ...)`, attach `tenant:` / `organization:` / `umes:presence` tags, and invalidate strictly post-commit via `deferAfterTransactionCommit` |
| `packages/create-app/AGENTS.md` | Mirror template equivalents (`yarn template:sync:fix`) | Compliant | Phase 4 mirrors `apps/mercato/src/modules/example/api/qa-external-id-mappings/route.ts` into `packages/create-app/template` |

### Internal Consistency Check

| Check | Status | Notes |
|-------|--------|-------|
| Data models match API contracts | Pass | All 10 watched tables verified to have `(organization_id, tenant_id, deleted_at)`; missing leading indexes added in Phase 3 |
| API contracts match UI/UX section | Pass | No UI changes; response shapes of all 5 adopting enrichers preserved byte-for-byte |
| Risks cover all write operations | Pass | Covers `CREATE`, `DELETE`, lifecycle/scope `UPDATE`, rollback/savepoint safety, `nativeDelete` / `getReference` delete edge cases, concurrent race, and QA endpoint exposure |
| Commands defined for all mutations | Pass | Presence guard performs zero domain mutations; QA fixture endpoint is `OM_INTEGRATION_TEST`-gated non-undoable test driver matching `qa-events` / `test-oauth-grants` |
| Cache strategy covers all read APIs | Pass | Per-table key format, tags, 30 s TTL, single-flight coalescing, probe timeout budget, primary-DB read-after-write, and fail-open paths fully specified |

### Non-Compliant Items

None.

### Verdict

- **Fully compliant**: Approved — ready for implementation

## Changelog

### 2026-12-23
- Initial specification incorporating decisions on `presenceGuard` contract (`{ tables, emptyValue?, when?, ttlMs? }`), per-table cache keys with 30 s TTL safety net, `apps/mercato/src/modules/example` QA fixture endpoint, and `wms` (#13709) consolidation.

### Review — 2026-12-23
- **Reviewer**: Agent (full Spec Checklist audit + fresh-context `research` subagent for §1 scope cohesion)
- **Scope Cohesion (§1)**: `COHESIVE` — single platform capability (centralized empty-scope presence guard + automatic ORM invalidation + immediate adopters/fixture migration).
- **Security**: Passed — strict SQL table identifier allowlist + parameterized scope bindings; per-record `emptyValue` cloning prevents cross-request/tenant object mutation; QA fixture endpoint hard-gated by `OM_INTEGRATION_TEST=true`, `integrations.manage`, `resolveOrganizationScopeForRequest`, and `runRouteMutationGuards`.
- **Performance**: Passed — added leading `(organization_id, tenant_id)` indexes on `sync_external_id_mappings` and `catalog_product_variants`, single-flight in-flight probe coalescing against 200-VU TTL-expiry stampedes, probe timeout cap (`<= 500 ms` fail-open), `items.length === 0` fast-path, and `UPDATE` lifecycle/scope column filtering.
- **Cache**: Passed — per-table keys under `runWithCacheTenant`, post-commit `deferAfterTransactionCommit` `cache.delete`, explicit ban on `presenceGuard` + `cacheableOnListHit: true`, and throttled telemetry when cache is unavailable on invalidation.
- **Commands**: Passed — zero new domain mutations; QA fixture uses DI-resolved `SyncExternalIdMapping` (decoupled).
- **Risks**: Passed — audited all `upsert`/`insert`/`native*`/raw SQL writes across the 10 watched tables and documented `getReference` delete + `CREATE INDEX` lock considerations.
- **Verdict**: Approved
