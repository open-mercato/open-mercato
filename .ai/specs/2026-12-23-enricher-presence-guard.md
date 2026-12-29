# Central Empty-Scope Presence Guard & Automatic Write Invalidation for Response Enrichers

> **Issue:** #14136 (follow-up to #14074, #14077, #13709)
> **Status:** Ready for Implementation

## TLDR

**Key Points:**
- Add one strictly additive, opt-in `presenceGuard` contract on `ResponseEnricher` (`{ tables, emptyValue?, when?, ttlMs? }`) evaluated centrally by `enricher-runner` using per-table cached `SELECT EXISTS(...)` probes scoped to `(tenantId, organizationId)`.
- Register one global MikroORM `EventSubscriber` that inspects flushed `UnitOfWork` change sets in O(1) per table and schedules post-commit cache invalidation via `deferAfterTransactionCommit`, keeping empty-to-populated and delete/restore transitions immediately fresh across all write paths and across processes (when backed by Redis).
- Adopt `presenceGuard` across the four hot enrichers from #14074 (`wms.sales-order-inventory`, `integrations.external-id-mapping`, `shipping_carriers.sales-shipment-carrier`, `sales.catalog-image:*`), consolidate the existing manual guard in `wms` (#13709), isolate `TC-CRM-UMES-SIDEBAR-001` in a fresh organization (preserving its `example`-free module dependencies), and add an `OM_INTEGRATION_TEST`-gated endpoint in `apps/mercato/src/modules/example` for dedicated `example`-gated empty→populated→deleted freshness coverage.

**Scope:**
- `packages/shared`: additive `EnricherPresenceGuard` type on `ResponseEnricher`, `watchedTables` registry tracking in `enricher-registry`, central presence-guard evaluation with single-flight coalescing and monotonic in-process invalidation generations (pre- and post-`cache.set`) in `enricher-presence` + `enricher-runner`, global MikroORM `EventSubscriber` (`enricher-presence-subscriber`) registered in `mikro.ts`, and loading `enrichers.generated.ts` in `loadBootstrapDataWithActiveEsbuild` (`dynamicLoader.ts`) so worker, scheduler, and CLI/MCP processes populate `watchedTables` and gain intentional CRUD-read enricher parity.
- `packages/core` & docs: bind the process-default cache resolver in `bootstrap.ts`; adopt `presenceGuard` in `wms_sales`, `integrations`, `shipping_carriers`, `sales` (adding the missing `tenant_id` filter in `fetchMediaIds`), and `wms`; add the missing `(organization_id, tenant_id)` index on `sync_external_id_mappings` via a retry-safe concurrent migration; document `presenceGuard` in `packages/core/AGENTS.md` and `apps/docs/docs/framework/widget-injection.md`.
- `apps/mercato/src/modules/example` (+ `packages/create-app/template` parity) & Playwright tests: keep `TC-CRM-UMES-SIDEBAR-001` independent (`dependsOnModules: ['customers', 'integrations']`) via fresh-organization isolation before its first GET; add `OM_INTEGRATION_TEST`-gated `/api/example/qa-external-id-mappings` for a separate `example`-gated `TC-INT-PRESENCE-001.spec.ts` freshness suite; extend `TC-SHIP-019` and add isolated-org end-to-end presence freshness coverage for `wms_sales` and `sales`.
- **Out of Scope (deferred):** per-tenant module enable/disable UI or feature-flag product architecture; production CRUD API for `SyncExternalIdMapping`; forcing non-DB/computed enrichers to opt in; changing response shapes of enrichers other than the explicit `wms.sales-order-inventory` empty-WMS alignment (`stockSummary: []`).

**Concerns:**
- Touches shared public contract surfaces (`ResponseEnricher`, `enricher-registry`, ORM/non-web bootstrap lifecycle, and `wms.sales-order-inventory` empty-WMS response) governed by `BACKWARD_COMPATIBILITY.md`; TypeScript/registry additions are strictly additive-only, and the intentional non-web CRUD-read enricher parity, `wms.sales-order-inventory` empty-WMS `stockSummary: []` alignment, and `hasAnyWmsInventoryData` deprecation are documented in `upgrade-notes/unreleased/` plus a per-PR `upgrade-notes/compatibility-records/` entry.
- Audited all non-`UnitOfWork` write paths (`nativeInsert`/`nativeUpdate`/`nativeDelete`/`upsert`/`insert`/raw SQL) across `packages/` and `apps/` for the 10 watched tables: zero non-UoW inserts, restores, or scope transfers exist. Only three non-UoW statements touch watched tables — two update non-presence columns (`wms/commands/configuration.ts:625` `nativeUpdate(Warehouse, ..., { isPrimary: false })`, `sync_akeneo/lib/catalog-importer.ts:2978-2983` raw SQL `update catalog_product_variants` for media columns) and one deletes rows (`sync_akeneo/lib/delete-imported-products.ts:182-187` `nativeDelete(SyncExternalIdMapping)`). Because none can hide newly inserted rows, the 30 s TTL safety net suffices without manual module invalidation boilerplate.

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
   - `wms.sales-order-inventory` checks a per-tenant integration toggle (`isSalesOrderInventoryEnabled`) first — returning unmodified records when disabled. Today, when enabled on an empty WMS scope, it still queries `sales_order_line` and synthesizes zero-stock rows (`{ catalogVariantId, available: '0', reserved: '0' }`) in `stockSummary`; adopting `presenceGuard` with `emptyValue: EMPTY_ENRICHMENT` (`stockSummary: []`) eliminates all 6/6 queries and aligns it with `wms.catalog-product-inventory` (#13709).
4. **Out-of-band integration test fixture:** `TC-CRM-UMES-SIDEBAR-001` (`dependsOnModules: ['customers', 'integrations']`) writes `SyncExternalIdMapping` rows on the shared admin organization via `externalIdsFixture.ts` (standalone `MikroORM.init` outside the running app process). With presence caching enabled on `integrations.external-id-mapping`, any prior GET read on the shared admin org caches `false` in the app process and causes the test to fail for 30 s. Per `.ai/lessons/keep-independent-integration-coverage-free-of-optional-fixtures.md`, `TC-CRM-UMES-SIDEBAR-001` must stay independent of the optional `example` module (by isolating each test in a fresh home organization via `createFreshOrgActor` with its mapping seeded before any GET read), while empty → cached `false` → create → immediate read → delete freshness coverage for `integrations` runs in a separate `example`-gated spec (`TC-INT-PRESENCE-001.spec.ts`) via `/api/example/qa-external-id-mappings`. (Other specs writing watched tables directly via SQL — `sync_external_id_mappings` in `TC-SX-009.spec.ts`, `TC-SS-001.spec.ts`, `TC-EXAMPLE-FORM-009-erp.spec.ts`, and `carrier_shipments` in `packages/core/src/modules/shipping_carriers/__integration__/helpers/db.ts:78` and `packages/carrier-inpost/src/modules/carrier_inpost/__integration__/TC-INPOST-005.spec.ts:39` — do not assert `_integrations` or `_carrier` enrichment.)

---

## Proposed Solution

Introduce a three-part central mechanism:

1. **Declarative opt-in on `ResponseEnricher`:** Add an optional `presenceGuard` descriptor (`{ tables, emptyValue?, when?, ttlMs? }`). Enrichers omitting `presenceGuard` behave identically to today.
2. **Central per-table presence evaluation in `enricher-runner`:** On enricher registration (in both the web runtime and non-web worker/scheduler/CLI processes via `loadBootstrapDataWithActiveEsbuild`), `enricher-registry` validates all declared table names and maintains a process-wide `watchedTables: ReadonlySet<string>` on `globalThis`. Before invoking `enrichOne`/`enrichMany` (and before read-through delta caching), `enricher-runner` evaluates `when` (if present), checks per-table cached presence keys `umes:presence:<table>:<tenantId>:<organizationId>` under `runWithCacheTenant(tenantId, ...)`, executes a single batched primary-DB `SELECT EXISTS(...)` query for any cache-missed tables (guarded by in-process invalidation generations), and short-circuits when all declared tables are empty.
3. **Global post-commit MikroORM invalidation subscriber:** Register one singleton MikroORM `EventSubscriber` (`enricherPresenceSubscriber`) in the ORM configuration (`packages/shared/src/lib/db/mikro.ts` `subscribers`, alongside `transactionCommitSubscriber`) so every `EntityManager` — including `fork({ freshEventManager: true })` instances in workers, schedulers, and workflows — inherits it automatically. On `afterFlush`, non-watched tables exit in O(1) via `watchedTables.has(tableName)`. For watched tables, inserts, deletes, and updates touching lifecycle/scope columns (`deleted_at`, `organization_id`, `tenant_id`) schedule a deduplicated post-commit generation bump, in-flight probe eviction, and `cache.delete(...)` via `deferAfterTransactionCommit`.

### Design Decisions

| Decision | Rationale |
|----------|-----------|
| Structured `presenceGuard: { tables, emptyValue?, when?, ttlMs? }` | Cleanly separates normal empty-scope payloads (`{ _integrations: {} }`) from error/timeout `fallback` (`{}`), supports conditional enrichers (`wms.sales-order-inventory`'s toggle) in one declarative surface, and stays 1-line simple (`presenceGuard: { tables: ['carrier_shipments'] }`) for standard enrichers. |
| Load `enrichers.generated.ts` in `loadBootstrapDataWithActiveEsbuild` (`dynamicLoader.ts`) | Ensures worker, scheduler, and CLI/MCP processes populate `watchedTables` via the existing `factory.ts:98` `registerResponseEnrichers` path AND gives in-process CRUD reads executed in CLI/MCP/worker contexts (e.g. API-backed AI tools) intentional parity with HTTP CRUD routes — matching `commandInterceptorEntries` and `interceptorEntries` (`dynamicLoader.ts:1849-1862`) without adding a new generated-file contract under `BACKWARD_COMPATIBILITY.md` category 14. Measured on `apps/mercato`: +15.4 KB bundle (+0.07%), +35.7 ms median import inside `Promise.all` (~0.9% of 4 s boot), +0.17 MB RSS. |
| Short-circuit `wms.sales-order-inventory` to `EMPTY_ENRICHMENT` (`stockSummary: []`) on empty WMS | Eliminates all 6/6 SQL queries on empty WMS scopes (instead of leaving 1 `sales_order_line` query), aligns with `wms.catalog-product-inventory` (#13709 / PR #13716), and avoids misleading `available: '0'` rows when WMS has no data. Both UI widgets (`order-items-stock-column` and `sales-order-stock-context`) already handle `stockSummary: []` (`—` / empty notice) and avoid redundant per-variant label lookups. Declared explicitly as an intentional empty-WMS API change with an `upgrade-notes/unreleased/` fragment. |
| Per-table cache keys (`umes:presence:<table>:<tenant>:<org>`) | Allows multi-table enrichers across modules (`wms` and `wms_sales` sharing `wms_inventory_balances`) to share cached flags, keeps invalidation strictly per physical table, and avoids a reverse `table -> enrichers` invalidation map. |
| Batched SQL probe for cache-missed tables only | On a warm populated org, hitting any single cached `true` table short-circuits with 0 DB queries; on a cold empty org, all missed tables for an enricher are probed in 1 SQL round trip (`SELECT EXISTS(...) AS t_0, EXISTS(...) AS t_1`) rather than N sequential queries. |
| Always `cache.delete` (never `cache.set(..., true)`) + monotonic in-process invalidation generations | Eliminates races with concurrent deletes and handles inserts of already-soft-deleted rows or insert+delete pairs within one transaction; process-wide monotonic generation counters (with an `evictionFloor` preventing LRU-eviction aliasing) checked both before and after `await cache.set(...)` (deleting on post-`set` mismatch to close async `sealCacheRecord` races) + in-flight probe eviction guarantee in-process read-after-write freshness at 0 extra cache I/O, while sequential cross-process writes invalidate immediately via Redis and simultaneous cross-process cold-probe collisions remain bounded by the 30 s TTL. |
| Filter `UPDATE` change sets to lifecycle/scope columns (`deleted_at`, `organization_id`, `tenant_id`) | Prevents high-frequency updates on populated tables (e.g. `wms_inventory_balances.quantity_on_hand`, shipment status updates) from thrashing presence cache keys while still catching 100% of soft-deletes, restores, and scope transfers. |
| 30 s TTL safety net for non-`UnitOfWork` SQL (no manual module helpers) | Audited across all 10 watched tables in `packages/` and `apps/`: zero non-UoW inserts, restores, or scope transfers; two non-presence column updates (`wms/commands/configuration.ts:625`, `sync_akeneo/lib/catalog-importer.ts:2978-2983`); one `em.nativeDelete` (`sync_akeneo/lib/delete-imported-products.ts:182-187`, delete-only, never hides new data). Relying on the 30 s TTL avoids a manual invalidation API authors can forget to call. |
| Per-record `emptyValue` cloning + in-flight probe coalescing | Cloning `emptyValue` (`structuredClone` or factory) prevents nested-object aliasing/mutation across records or tenants; single-flight in-flight coalescing per `(table, tenantId, organizationId)` prevents 200-VU stampedes on 30 s TTL expiry. |
| `OM_INTEGRATION_TEST`-gated fixture endpoint in `apps/mercato/src/modules/example` + fresh-org isolation in `TC-CRM-UMES-SIDEBAR-001` | Keeps test-only code completely out of `@open-mercato/core`, matches sibling `example/api/qa-events` and `command-recovery-fixture` conventions, uses `beforeAuth` to return `404` for all callers when `OM_INTEGRATION_TEST` is off, and powers a separate `example`-gated freshness spec (`TC-INT-PRESENCE-001.spec.ts`) while keeping `TC-CRM-UMES-SIDEBAR-001.spec.ts` free of optional `example` dependencies per `.ai/lessons/keep-independent-integration-coverage-free-of-optional-fixtures.md`. |
| Consolidate `wms` (#13709) in the same spec (Phase 5) | Removes ~70 lines of duplicated manual existence-caching boilerplate in `wms/data/enrichers.ts` so the codebase has one canonical mechanism. `WMS_INVENTORY_CACHE_TAG` stays intact for read-through delta caches while presence invalidation runs automatically across all processes via the ORM subscriber. |

### Alternatives Considered

| Alternative | Why Rejected |
|-------------|--------------|
| Flat `presenceTables: string[]` reusing `enricher.fallback` | Conflates timeout/error fallback with normal empty state (breaks `integrations.external-id-mapping` where `fallback` is `{}` but empty output is `{ _integrations: {} }`) and cannot express `wms_sales`'s integration toggle. |
| Generate a static `enricher-presence-tables.generated.ts` manifest for non-web processes | Saves only ~35 ms / 0.17 MB once at worker startup while adding a new CLI generator, `create-app` template mirror, and `BACKWARD_COMPATIBILITY.md` category 14 generated-file contract. |
| Preserve synthetic zero-stock `stockSummary` rows in `wms.sales-order-inventory` on empty WMS | Leaves 1 `sales_order_line` DB query + `em.fork()` on every `/api/sales/orders` request, misrepresents missing WMS data as `0` stock, triggers unnecessary client-side variant label fetches, and diverges from `wms.catalog-product-inventory` (#13709). |
| Shared Redis invalidation epoch/marker per cold probe | Adds an extra cache round trip to every cold probe and requires atomic `INCR`/CAS semantics not exposed by `@open-mercato/cache` (`get/set/delete/deleteByTags` only) solely to narrow an ultra-rare same-millisecond cross-process collision on an org's very first row. |
| Per-enricher cache keys with reverse `table -> enricherIds` invalidation | Prevents sharing cached presence of `wms_inventory_balances` between `wms` and `wms_sales` and complicates invalidation bookkeeping. |
| Exported manual `invalidateEnricherPresence(...)` wired across modules | Introduces a second invalidation discipline developers must remember; unnecessary when zero production non-UoW inserts exist on watched tables and 30 s TTL bounds rare bulk deletes. |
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
            Runner->>Cache: set(key, bool, ttl=30s, tags) if generation unchanged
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
        AfterCommit->>Runner: bump generation + evict in-flight probe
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
- **Probe timeout budget:** `presenceGuard` evaluation (cache read + DB `EXISTS` probe) is bounded by `Math.min(enricher.timeout ?? DEFAULT_TIMEOUT, 500)` ms (with timer cleanup in `finally`). This `<= 500 ms` probe budget is additive to `runObservedEnricher`'s own timeout (while `when`, when present, executes inside the enricher's timeout guard). On probe timeout, log a throttled warning + `reportTelemetryError` (`umes.presence_probe_timeout`) and **fail open** (`shouldRun: true`) so a degraded Redis/DB pool cannot stall a request by more than `500 ms` before falling back to normal enricher execution.
- **Single-flight stampede coalescing & monotonic in-process invalidation generations:** Maintain process-local state on `globalThis` alongside `watchedTables` so HMR chunks share state, keyed by `${tableName}\0${tenantId}\0${organizationId}`:
  - `inFlightProbes: Map<string, Promise<boolean>>` (cleaned up in `finally` only if the map still holds the same promise) so when a 30 s TTL expires under 100–200 VU saturation, concurrent misses share one in-flight primary-DB `SELECT EXISTS` probe instead of issuing 200 duplicate queries.
  - `invalidationGenerations: Map<string, number>` paired with a process-wide monotonic counter `nextGeneration` (starts at `0`) and `evictionFloor` (starts at `0`). Cap the map at 10,000 entries; whenever the oldest entry is evicted, advance `evictionFloor = Math.max(evictionFloor, evictedGen)` and read missing keys as `getGeneration(key) = map.get(key) ?? evictionFloor`. Because `evictionFloor` is monotonic, evicting a bumped key can never alias back to its pre-bump generation (at worst a concurrent probe skips `cache.set`, fail-safe). Export internal helper `invalidateEnricherPresenceInProcess(tableName, tenantId, organizationId)` that sets `invalidationGenerations.set(key, ++nextGeneration)` (evicting oldest if over cap) AND deletes any entry from `inFlightProbes` immediately before `cache.delete`.
  - **Read-after-write guarantee (including async cache sealing):** Each cold probe snapshots `startGen = getGeneration(key)` for every uncoalesced table BEFORE issuing `SELECT EXISTS`. Before calling `cache.set(key, flag, ...)`, it verifies `getGeneration(key) === startGen`; if unchanged, it awaits `cache.set(...)`, and **immediately after `await cache.set(...)` resolves**, it re-checks `getGeneration(key) !== startGen` and calls `cache.delete(key)` on mismatch (closing the async window in `packages/cache/src/service.ts:267-299` where `set` awaits `sealCacheRecord` under `CACHE_PERSISTENCE_ENCRYPTION_MODE=write`). Post-commit reads start a fresh probe instead of joining the evicted in-flight promise. This guarantees in-process read-after-write freshness at 0 extra cache I/O on the normal path. Sequential cross-process writes (e.g. a worker writing after the web process cached `false`) invalidate immediately via Redis `cache.delete`; only a simultaneous cross-process collision during a cold probe window (5–500 ms) remains bounded by the 30 s TTL safety net.
- **Evaluation algorithm (`evaluateEnricherPresence(enricher, context, cache)`):**
  1. **Empty `tables` / empty scope fail-open:** if `!tables.length` or `!context.tenantId || !context.organizationId` (empty string sentinel), return `{ shouldRun: true, reason: 'fail_open_scope' }` without querying or caching.
  2. **Missing EM/connection or missing cache fail-open:** if `cache` is null or `em.getConnection?.().execute` is unavailable, return `{ shouldRun: true, reason: 'fail_open_unavailable' }`.
  3. **Cache read pass:** Deduplicate `tables` and verify `VALID_SQL_TABLE_NAME`; inside `runWithCacheTenant(tenantId, ...)`, read cached booleans for all declared tables via `Promise.all`.
     - If ANY `cache.get` throws → log throttled `logger.warn` + `reportTelemetryError(err, { module: 'umes', code: 'umes.presence_cache_read_failed' })` and **fail open** (`shouldRun: true`).
     - If ANY table has cached `true` → return `{ shouldRun: true, reason: 'hit_present' }` immediately (0 DB queries).
     - If ALL tables have cached `false` → return `{ shouldRun: false, reason: 'hit_empty' }` immediately (0 DB queries).
  4. **Batched DB probe for cache-missed tables only (with single-flight coalescing & generation snapshot):**
     - Reuse any active in-flight promise for `(table, tenantId, organizationId)`; snapshot `startGen` for each remaining uncoalesced table and batch them into one parameterized SQL statement on the **primary** connection (`em.getConnection().execute(sql, params)`) so read-after-write immediately following invalidation never observes read-replica lag. *(Read-replica note: `getConnection()` defaults to `'write'` and calls `markPrimarySticky()` at `packages/shared/src/lib/db/replica-driver.ts:467`, routing subsequent reads in that sticky scope to primary — an accepted cost because probes run only on cold cache misses, at most once per 30 s per `(table, tenant, org)`, with 0 calls on warm hits.)*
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
  5. **Cache write pass (pre- and post-`set` generation-guarded):** Inside `runWithCacheTenant(tenantId, ...)`, for each probed table whose current `getGeneration(key) === startGen`, await `cache.set(key, flag, { ttl, tags })`. Skip `cache.set` if the generation already advanced; if `getGeneration(key) !== startGen` **after** `await cache.set(...)` resolves (e.g. an invalidation committed while `sealCacheRecord` awaited), immediately call `cache.delete(key)` so no stale `false` survives. Cache write/cleanup failures are logged (throttled) and reported (`umes.presence_cache_write_failed`) without failing the read.
  6. Return `{ shouldRun: anyPresent, reason: anyPresent ? 'miss_present' : 'miss_empty' }`.

#### 3. Integration into `enricher-runner.ts`
In both `applyResponseEnrichers` (list) and `applyResponseEnricherToRecord` (detail):
- In `applyResponseEnrichers`, scope the `currentItems.length === 0` fast-path **strictly inside the enricher loop to enrichers declaring `presenceGuard`**: when `currentItems.length === 0 && enricher.presenceGuard`, skip `when`, presence probes, and `enrichMany`, push `enricher.id` to `enrichedBy` (matching existing `enrichMany([], ctx)` return behavior), and `continue`. Enrichers omitting `presenceGuard` execute identically to today (preserving 100% `_meta.enrichedBy` and behavior parity).
- Evaluate `presenceGuard` **before** `read-through` delta cache lookup and **before** `runObservedEnricher`:
  1. If `enricher.presenceGuard.when` is provided, evaluate it inside the enricher's error/timeout guard:
     - If `when(enricherContext)` resolves to `false`: skip the enricher without applying `emptyValue` or probing presence, leave `currentItems` / `currentRecord` untouched, record `om.enricher.presence_guard` (`result: 'when_disabled'`), and **push `enricher.id` to `enrichedBy`** (matching current `enricher-runner.ts:569,670` behavior where a disabled `wms.sales-order-inventory` returns unmodified records and its ID is still recorded in `enrichedBy`).
     - If `when(enricherContext)` throws: handled identically to an enricher failure (rethrow if `critical`, otherwise log + `reportTelemetryError` + apply `fallback` if any).
     - **Cost note for `wms.sales-order-inventory`:** Because `when` (`isSalesOrderInventoryEnabled`) runs before `read-through` (preventing disabled tenants from receiving `emptyValue` on empty WMS scopes), every non-empty `/api/sales/orders` request performs 1 feature-toggle cache `get` (60 s TTL, `0` DB queries on cache hit; `2` DB queries on miss or when `OM_FEATURE_TOGGLES_CACHE_DISABLED=true`), including on populated read-through hits where previously a hit skipped the toggle check.
  2. Call `evaluateEnricherPresence(enricher, enricherContext, cache)` (bounded by the probe timeout budget).
  3. If `!presence.shouldRun`:
     - If `presenceGuard.emptyValue !== undefined`: produce a fresh clone per record (`typeof emptyValue === 'function' ? emptyValue() : structuredClone(emptyValue)`) and merge `{ ...item, ...freshEmptyValue }` onto each record so nested objects (e.g. `_integrations: {}`, `EMPTY_ENRICHMENT`) are never aliased across records, requests, or tenants.
     - Otherwise leave `currentItems` / `currentRecord` unmodified.
     - Push `enricher.id` to `enrichedBy`, record `om.enricher.presence_guard` counter, and `continue` to the next enricher (zero `em.fork()`, zero decryption, zero `read-through` cache key serialization).
  4. `resolveListCacheEnricherPlan` compatibility: `presenceGuard` cannot be combined with `cacheableOnListHit: true` (enforced at registration); for cross-module enrichers (`cacheableOnListHit: false`), `presenceGuard` accelerates every list-cache-hit re-run from multi-query DB work down to a single cached boolean check.

#### 4. Global MikroORM Write-Invalidation Subscriber (`packages/shared/src/lib/crud/enricher-presence-subscriber.ts`) & Non-Web Bootstrap
- Follows the exact lifecycle and HMR-safety patterns of `transactionCommitSubscriber` (`packages/shared/src/lib/db/afterCommit.ts`) and `registerTenantEncryptionSubscriber` (`packages/shared/src/lib/encryption/subscriber.ts`).
- Export a singleton `enricherPresenceSubscriber: EventSubscriber` registered directly in ORM configuration (`packages/shared/src/lib/db/mikro.ts:496` `subscribers: [transactionCommitSubscriber, enricherPresenceSubscriber]`), plus `registerEnricherPresenceSubscriber(em, cacheResolver)` (with a `globalThis` `WeakSet` idempotency guard) for isolated unit/pg-integration tests that create standalone MikroORM instances outside `getOrm()`.
  - **Why ORM-config registration matters:** In MikroORM 7.1.14, `em.fork({ freshEventManager: true })` (used by `packages/shared/src/lib/di/container.ts:469,645`, `packages/scheduler/src/modules/scheduler/lib/databaseContext.ts:23`, and `packages/core/src/modules/workflows/lib/activity-executor.ts:2023`) builds its `EventManager` from `config.get('subscribers')` only and drops runtime-attached subscribers. Registering in `mikro.ts` guarantees every `EntityManager` fork across web, workers, schedulers, and workflows automatically inherits `enricherPresenceSubscriber`.
- Cache resolution priority at invalidation time (process-default resolver stored on `globalThis`, bound by `setEnricherPresenceDefaultCache` in `packages/core/src/bootstrap.ts` `bootstrap()` and `bootstrapProcessRoot()`):
  1. Explicit `cache` passed to `registerEnricherPresenceSubscriber` (unit / pg-integration tests),
  2. Current request-scope container's `cache` via `getRequestScopeContainer()` (supports `OM_CACHE_SINGLETON=off` and per-request DI overrides),
  3. Process-singleton cache bound by `bootstrap()` / `bootstrapProcessRoot()` (detached flushes, scheduler/worker jobs).
- **Non-web bootstrap (`packages/shared/src/lib/bootstrap/dynamicLoader.ts`):**
  - Add `'enrichers.generated'` to `BOOTSTRAP_GENERATED_ENTRIES` and load `enrichers.generated.ts` via `loadOptionalGeneratedModule` inside `loadBootstrapDataWithActiveEsbuild` (with `onLoadFailure` reporting `shared.response_enrichers_load_failed` and rethrowing, matching `interceptors.generated.ts`), returning `enricherEntries`.
  - `packages/shared/src/lib/bootstrap/factory.ts:98,127` already passes `data.enricherEntries` (alongside `sinkEnrichers`) to `registerResponseEnrichers(...)`, so worker, scheduler, and CLI/MCP processes populate `watchedTables` identically to the web app.
  - **Intentional non-web CRUD-read parity:** Just like `commandInterceptorEntries` and `interceptorEntries` (`dynamicLoader.ts:1849-1862`), registering `enricherEntries` in non-web processes means in-process CRUD reads executed in CLI, MCP, or worker contexts (for example API-backed AI tools or workflow `CALL_OPEN_MERCATO` calls) now also execute matching response enrichers and include their enriched namespaces (`_wms`, `_integrations`, `_carrier`, etc.) — matching HTTP CRUD behavior and short-circuiting via `presenceGuard` on empty scopes. Documented in Migration & Backward Compatibility and `upgrade-notes/unreleased/`.
- `afterFlush(args: FlushEventArgs)`:
  - **Whole-body error boundary:** Wrap the **entire** `afterFlush` body (including `deferAfterTransactionCommit`, which can throw on untracked savepoints at `packages/shared/src/lib/db/afterCommit.ts:78-80`) in `try/catch`; on any unexpected error, emit throttled `logger.warn` + `reportTelemetryError(err, { module: 'umes', code: 'umes.presence_cache_invalidate_failed' })` and never reject a database flush or commit.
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
     - For each `(tableName, tenantId, organizationId)` tuple, first call `invalidateEnricherPresenceInProcess(tableName, tenantId, organizationId)` (bumps generation counter and evicts any in-flight probe so in-process reads immediately re-probe).
     - Resolve `cache`; if unavailable (e.g., detached flush under `OM_CACHE_SINGLETON=off`), emit a throttled `logger.warn` (`'Presence cache unavailable during post-commit invalidation'`) + increment `om.enricher.presence_guard` with `{ 'enricher.id': '__subscriber__', result: 'invalidate_unavailable' }` and return without throwing.
     - For each `(tableName, tenantId, organizationId)` tuple, run:
       ```ts
       await runWithCacheTenant(tenantId, () =>
         cache.delete(buildEnricherPresenceCacheKey(tableName, tenantId, organizationId)),
       )
       ```
     - Wrap each deletion in `try/catch`: on failure, log throttled `logger.warn` + `reportTelemetryError(err, { module: 'umes', code: 'umes.presence_cache_invalidate_failed' })`. Never reject a committed write (the 30 s TTL bounds staleness).

#### 5. Observability & Structured Logging
- **Logger:** `createLogger('shared').child({ component: 'umes.presence' })` — throttled warnings (`30_000` ms per failure code/table) to prevent log floods during cache or DB incidents. Never log PII, payloads, or secrets.
- **Telemetry metrics (via `recordTelemetryMetric`):**
  - Counter `om.enricher.presence_guard` (`unit: '{check}'`) with strictly closed, low-cardinality labels:
    - `enricher.id` (registered enricher ID, or closed sentinel `'__subscriber__'` for subscriber-level invalidation events)
    - `result`: `'hit_empty' | 'hit_present' | 'miss_empty' | 'miss_present' | 'when_disabled' | 'fail_open' | 'invalidate_unavailable'`
    - Never include `tenantId` or `organizationId` in metric labels (per `packages/shared/AGENTS.md`).
- **Telemetry error codes (via `reportTelemetryError` with `module: 'umes'`):**
  - `umes.presence_cache_read_failed`
  - `umes.presence_cache_write_failed`
  - `umes.presence_query_failed`
  - `umes.presence_probe_timeout`
  - `umes.presence_cache_invalidate_failed`
  - Plus bootstrap load failure code `shared.response_enrichers_load_failed` (module `'shared'`) if `enrichers.generated.ts` fails to compile/import in non-web bootstrap.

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
| `catalog_product_variants` | `catalog` | `sales.catalog-image:*` | `catalog_product_variants_sku_unique` on `(organization_id, tenant_id, sku)` (`entities.ts:835`) | None (leading `(organization_id, tenant_id)` already indexed) |
| `sync_external_id_mappings` | `integrations` | `integrations.external-id-mapping` | Leading columns are `internal_entity_type` / `integration_id` | **Add index** `sync_external_id_mappings_org_tenant_idx` on `(organization_id, tenant_id)` |

**Why the additive index matters:** Under multi-tenant noisy-neighbor load (Tenant A has 500k mappings; Tenant B has 0), `SELECT EXISTS(SELECT 1 FROM "sync_external_id_mappings" WHERE organization_id = ? AND tenant_id = ? AND deleted_at IS NULL LIMIT 1)` would fall back to a sequential scan without a leading `(organization_id, tenant_id)` index. With the index, every cold presence probe is a sub-millisecond index lookup returning at most 1 row (`LIMIT 1`). Ship as a retry-safe, non-transactional concurrent index migration (`isTransactional(): boolean { return false }`) executing `DROP INDEX CONCURRENTLY IF EXISTS "sync_external_id_mappings_org_tenant_idx"` followed by `CREATE INDEX CONCURRENTLY "sync_external_id_mappings_org_tenant_idx" ON "sync_external_id_mappings" ("organization_id", "tenant_id")` (per `.ai/lessons/concurrent-index-migrations-must-recover-from-invalid-build-stubs.md`) alongside the entity `@Index` declaration and MikroORM snapshot.

**Semantic parity & tenant-filter fix:** Four of the five adopting enricher modules (`wms_sales`, `integrations`, `shipping_carriers`, `wms`) already filter strictly by `organization_id = context.organizationId AND tenant_id = context.tenantId AND deleted_at IS NULL`. In `packages/core/src/modules/sales/data/enrichers.ts`, `fetchMediaIds` currently filters only by `organization_id` and `deleted_at IS NULL` (omitting `tenant_id`). As part of Phase 4 adoption, add `.where('tenant_id', '=', tenantId)` (and guard empty `tenantId`/`organizationId` sentinels) in `fetchMediaIds` per root `AGENTS.md`, bringing all 5 adopting modules into strict `(organization_id, tenant_id, deleted_at IS NULL)` parity. Future adopters declaring `presenceGuard` MUST only name tables with `(organization_id, tenant_id, deleted_at)` columns; a unit/boot metadata check test verifies every watched table against MikroORM entity metadata so a missing column cannot cause silent per-request `42703` fail-open regressions.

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

Follows the `apps/mercato/src/modules/example/api/*` QA fixture convention (and mirrored into `packages/create-app/template/src/modules/example/api/qa-external-id-mappings/route.ts` via `yarn template:sync:fix`).

- **Pre-Auth Gate (`beforeAuth`):** Export `beforeAuth` (`ApiRouteBeforeAuth`, executed by `packages/core/src/api/dispatcher.ts:749-759` before authentication) checking `parseBooleanWithDefault(process.env.OM_INTEGRATION_TEST, false) === true`. Returns `404 { error: 'Not found' }` for **all callers** (authenticated and unauthenticated alike) when disabled.
- **Metadata & Auth:**
  ```ts
  export const metadata = {
    POST: { requireAuth: true, requireFeatures: ['integrations.manage'] },
    PATCH: { requireAuth: true, requireFeatures: ['integrations.manage'] },
    DELETE: { requireAuth: true, requireFeatures: ['integrations.manage'] },
  }
  ```
- **Request-Path Cost & Decoupling (per `.ai/lessons/request-path-work-runs-per-call.md`):**
  - **Auth source:** Consume the dispatcher-provided `ctx.auth` (`HandlerContext`, `dispatcher.ts:110-113,961`) directly — do **not** call `getAuthFromRequest(req)` a second time (unlike legacy `qa-events`).
  - **Container creation:** Create exactly **1** `createRequestContainer()` per handler invocation (disposed in `finally`).
  - **Scope resolution:** Call `resolveOrganizationScopeForRequest({ container, auth: ctx.auth, request: req })` (single object argument; reuses the dispatcher's bound feature scope when available, incurring 0 extra DB queries; returns `400` if organization scope is missing; never trusts arbitrary tenant/org IDs from body).
  - **Entity decoupling:** Resolve `SyncExternalIdMapping` via `tryResolve(container, 'SyncExternalIdMapping')` (already registered in `packages/core/src/modules/integrations/di.ts`, returning `503` if `integrations` is disabled) so `example` has zero direct ORM entity imports across modules and stays clean under `module-decoupling.test.ts` and `create-app` standalone builds.
  - **Expected SQL statements per handler (excluding dispatcher auth/RBAC):** `POST`: 1 `INSERT` (batched single flush); `PATCH`: 1 scoped `SELECT` + 1 `UPDATE`; `DELETE`: 1 scoped `SELECT` + 1 `DELETE` (no loops, no N+1).
- **Mutation Guards:** Every handler runs `runRouteMutationGuards(...)` before writing to `em` and awaits `result.runAfterSuccess(...)` after commit (per `packages/core/AGENTS.md`).
- **OpenAPI:** Exports `openApi: OpenApiRouteDoc` with `exampleTag`.
- **Operations (Zod-validated):**
  - `POST /api/example/qa-external-id-mappings`
    - Request: `{ integrationId: string (min 1, max 120), entityType: string (min 1, max 120), entityId: string (uuid), externalId: string (min 1, max 500), syncStatus?: 'synced' | 'pending' | 'error' | 'not_synced' }`
    - Behavior: creates and flushes `SyncExternalIdMapping` via the app's request-scoped `em`, triggering the real MikroORM `EventSubscriber` post-commit invalidation.
    - Response `201`: `{ id: string }`
  - `PATCH /api/example/qa-external-id-mappings`
    - Request: `{ id: string (uuid), externalId: string (min 1, max 500), syncStatus?: 'synced' | 'pending' | 'error' | 'not_synced' }`
    - Behavior: loads scoped record via `findOneWithDecryption(em, SyncExternalIdMapping, { id, tenantId, organizationId, deletedAt: null }, undefined, { tenantId, organizationId })` (per root `AGENTS.md`), updates fields, and flushes via `em`.
    - Response `200`: `{ ok: true }` (`404` if not found in scope)
  - `DELETE /api/example/qa-external-id-mappings`
    - Request: `{ id: string (uuid) }`
    - Behavior: loads scoped record via `findOneWithDecryption(em, SyncExternalIdMapping, { id, tenantId, organizationId }, undefined, { tenantId, organizationId })`, removes it via `em.remove(mapping).flush()`, triggering post-commit invalidation.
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
| `presenceGuard.ttlMs` (per enricher) | `30_000` ms | TTL safety net for cached per-table presence booleans; covers rare `UnitOfWork`-bypassing deletes (`em.nativeDelete`), simultaneous cross-process cold-probe collisions, and separate-process convergence (workers/CLI vs web) when `CACHE_STRATEGY=memory` (even on a single host). |
| `OM_INTEGRATION_TEST` (existing env var) | `false` | Gates `/api/example/qa-external-id-mappings` via `beforeAuth`; returns `404` for all callers whenever unset or false. No new environment variables are introduced. |

---

## Migration & Backward Compatibility

Reviewed against [`BACKWARD_COMPATIBILITY.md`](../../BACKWARD_COMPATIBILITY.md):

1. **`ResponseEnricher` (`packages/shared/src/lib/crud/response-enricher.ts`):** Strictly **additive-only** — adds optional `presenceGuard?: EnricherPresenceGuard` and exports `EnricherPresenceGuard`. Every existing enricher continues compiling and executing unchanged (including `_meta.enrichedBy` on empty lists and disabled `when` predicates).
2. **`enricher-registry.ts` (`packages/shared/src/lib/crud/enricher-registry.ts`):** Existing exports (`registerResponseEnrichers`, `getResponseEnrichers`, `getEnrichersForEntity`) keep their exact signatures and return types. Adds additive exports `getEnricherWatchedTables` and `isEnricherWatchedTable`.
3. **ORM / Bootstrap lifecycle (`packages/shared/src/lib/db/mikro.ts`, `packages/shared/src/lib/bootstrap/dynamicLoader.ts`, `packages/core/src/bootstrap.ts`):** Additive `enricherPresenceSubscriber` in `mikro.ts` `subscribers`, additive `enricherEntries` loading in `loadBootstrapDataWithActiveEsbuild` (using existing `enrichers.generated.ts` — no new generated-file contract under category 14), and additive default cache binding in `bootstrap.ts`; no changes to existing DI token names or signatures.
   - **Intentional non-web CRUD-read enricher parity (Phase 2):** Because `factory.ts:98,127` registers `enricherEntries` in the process-wide enricher registry, CLI, MCP, and worker processes executing CRUD routes in-process (e.g. API-backed AI tools, matching `commandInterceptorEntries` and `interceptorEntries` at `dynamicLoader.ts:1849-1862`) will now run matching response enrichers and may return additive `_wms`, `_integrations`, `_carrier`, etc. fields (and incur their queries on populated scopes, while `presenceGuard` short-circuits empty scopes). Documented in an `upgrade-notes/unreleased/` fragment so operators and MCP/CLI consumers know this parity is intentional.
4. **`hasAnyWmsInventoryData` (`packages/core/src/modules/wms/lib/inventoryRead.ts`):** Retained as an exported function in Phase 5 rather than removed in one release; annotated with `@deprecated Use ResponseEnricher.presenceGuard instead. earliest-removal=0.14.0` and documented in an `upgrade-notes/unreleased/` fragment per the Deprecation Protocol.
5. **Database migrations:** One retry-safe, non-transactional concurrent index migration for `sync_external_id_mappings_org_tenant_idx` (`DROP INDEX CONCURRENTLY IF EXISTS` + `CREATE INDEX CONCURRENTLY`). Zero schema-breaking changes, zero write-blocking `SHARE` locks, zero data backfill required. (`catalog_product_variants` already has `catalog_product_variants_sku_unique` leading with `(organization_id, tenant_id)`.)
6. **API response shapes & intentional `wms.sales-order-inventory` empty-WMS alignment:**
   - **Preserved byte-for-byte:** `integrations.external-id-mapping`, `shipping_carriers.sales-shipment-carrier`, `sales.catalog-image:*`, `wms.catalog-product-inventory`, `wms.catalog-variant-inventory`, and all non-opted-in enrichers (including `_meta.enrichedBy`).
   - **Intentional empty-WMS change (`wms.sales-order-inventory`, Phase 4):** When all 5 WMS tables are empty for `(tenantId, organizationId)`, `_wms.stockSummary` now returns `[]` (`EMPTY_ENRICHMENT`) instead of synthesizing `{ catalogVariantId, available: '0', reserved: '0' }` rows per order-line variant. This matches `wms.catalog-product-inventory` (#13709 / PR #13716) and both existing UI widgets (`order-items-stock-column` renders `—`; `sales-order-stock-context` shows its empty-stock notice without issuing N variant-label API calls). Documented in an `upgrade-notes/unreleased/` fragment for consumers inspecting `_wms.stockSummary` on WMS-empty organizations.
7. **Compatibility change record (`BACKWARD_COMPATIBILITY.md` → Change Records):** Ship `upgrade-notes/compatibility-records/{YYYY-MM-DD}-enricher-presence-guard.md` (`kind: compatibility-record`) summarizing additive `ResponseEnricher.presenceGuard` (§2/§3), intentional non-web CRUD-read enricher parity (§12/§14), `wms.sales-order-inventory` empty-WMS `stockSummary: []` alignment (§7), and `hasAnyWmsInventoryData` deprecation (§3).

---

## Implementation Plan

### Phase 1: Core Presence Guard Contract, Registry & Runner (`packages/shared`)
- **Depends on:** None.
1. Add `EnricherPresenceGuard` and optional `presenceGuard` on `ResponseEnricher` (`packages/shared/src/lib/crud/response-enricher.ts`).
2. Update `packages/shared/src/lib/crud/enricher-registry.ts` with table/option validation (`tables.length > 0`, `VALID_SQL_TABLE_NAME`, disallow `cacheableOnListHit: true`), `globalThis` `watchedTables`, and `getEnricherWatchedTables` / `isEnricherWatchedTable`.
3. Create `packages/shared/src/lib/crud/enricher-presence.ts` implementing the cache key/tag helpers, `evaluateEnricherPresence`, single-flight coalescing, monotonic in-process invalidation generations (`nextGeneration` + `evictionFloor`, pre- and post-`cache.set` re-check with `cache.delete` on mismatch, `invalidateEnricherPresenceInProcess`), additive `<= 500 ms` probe timeout budget, fail-open handling, and telemetry defined in Architecture §2 & §5.
4. Wire `presenceGuard` (scoped `items.length === 0` fast-path for guarded enrichers only, `when` predicate preserving `enrichedBy`, cloned `emptyValue`) into `applyResponseEnrichers` and `applyResponseEnricherToRecord` in `packages/shared/src/lib/crud/enricher-runner.ts`.
5. Add unit tests (`packages/shared/src/lib/crud/__tests__/enricher-presence.test.ts` and runner tests) covering empty short-circuit (with/without `emptyValue`), populated pass-through, multi-table OR semantics, partial hit + single batched miss query, single-flight coalescing, monotonic generation guard (including LRU eviction floor and a delayed `cache.set` resolving after invalidation to verify post-`set` `cache.delete`), `when` predicate (`false` keeps `enrichedBy` without `emptyValue`; throw follows error path), `items.length === 0` parity for opted-in vs non-opted-in enrichers, TTL expiry, invalid declarations, empty scope fail-open, and cache/DB/timeout fail-open.
- **Exit gate:** `yarn workspace @open-mercato/shared test src/lib/crud/__tests__/enricher-presence src/lib/crud/__tests__/enricher-runner.test.ts src/lib/crud/__tests__/enricher-registry.test.ts` passes; `packages/shared` typecheck passes.

### Phase 2: Global MikroORM Post-Commit Invalidation Subscriber & Non-Web Bootstrap (`packages/shared` + `packages/core`)
- **Depends on:** Phase 1.
1. Create `packages/shared/src/lib/crud/enricher-presence-subscriber.ts` exporting singleton `enricherPresenceSubscriber`, `registerEnricherPresenceSubscriber`, and `setEnricherPresenceDefaultCache` implementing the whole-body `try/catch` `afterFlush` hook, lifecycle/scope filtering, `originalEntity` scope-move handling, deduplication, `deferAfterTransactionCommit`, `invalidateEnricherPresenceInProcess`, and `runWithCacheTenant` `cache.delete` (Architecture §4).
2. Register `enricherPresenceSubscriber` in `packages/shared/src/lib/db/mikro.ts` (`subscribers: [transactionCommitSubscriber, enricherPresenceSubscriber]`) and bind `setEnricherPresenceDefaultCache` in `packages/core/src/bootstrap.ts` (`bootstrap` and `bootstrapProcessRoot`).
3. Update `packages/shared/src/lib/bootstrap/dynamicLoader.ts` to include `'enrichers.generated'` in `BOOTSTRAP_GENERATED_ENTRIES` and load `enrichers.generated.ts` in `loadBootstrapDataWithActiveEsbuild` (reporting `shared.response_enrichers_load_failed` on load error), returning `enricherEntries`. Add an `upgrade-notes/unreleased/` fragment documenting intentional non-web (CLI/MCP/worker) in-process CRUD-read enricher parity.
4. Add unit tests (`packages/shared/src/lib/crud/__tests__/enricher-presence-subscriber.test.ts` and `dynamicLoader` test, including an in-process CRUD read under non-web bootstrap verifying enricher parity) + a PostgreSQL integration test (commit, rollback, savepoint rollback, `fork({ freshEventManager: true })`). (The separate-process worker/CLI → web Redis invalidation test runs in Phase 4 once `integrations` and `wms_sales` declare `presenceGuard`.)
- **Exit gate:** `enricher-presence-subscriber`, `dynamicLoader` (including non-web in-process CRUD read parity), and Postgres commit/rollback/`freshEventManager` tests all pass.

### Phase 3: QA Fixture Endpoint & Independent `TC-CRM-UMES-SIDEBAR-001` Isolation (`apps/mercato` + `packages/create-app` + `customers` E2E)
- **Depends on:** Phase 2 (lands before `integrations.external-id-mapping` adopts `presenceGuard` so `TC-CRM-UMES-SIDEBAR-001` never breaks between phases).
1. Create `apps/mercato/src/modules/example/api/qa-external-id-mappings/route.ts` per API Contracts §2 (`beforeAuth` flag gate, `ctx.auth`, 1 `createRequestContainer()`, `resolveOrganizationScopeForRequest({ container, auth: ctx.auth, request: req })`, DI `SyncExternalIdMapping`, `findOneWithDecryption` with `{ tenantId, organizationId }` in `PATCH`/`DELETE`, `runRouteMutationGuards`, Zod, `openApi`) plus unit tests in `apps/mercato/src/modules/example/api/qa-external-id-mappings/__tests__/route.test.ts` (404 when flag off for unauthenticated & authenticated callers, auth/feature checks, org scoping, Zod validation).
2. Mirror into `packages/create-app/template` via `yarn template:sync:fix` and run `yarn generate`.
3. Add an additive `organizations?: 'home' | 'home+other' | 'fresh'` mode and `createFreshOrgActor(request, { label, features })` export to `packages/core/src/helpers/integration/scopedActorFixtures.ts` that creates a fresh organization, creates a role scoped to `[freshOrgId]` with the requested explicit features, creates a user whose **home organization** is `freshOrgId` (matching `TC-CRM-5935-internal-activities.spec.ts:288-297`), mints `token` via `withCredentialIsolatedRequest((req) => getAuthToken(req, email, password))` (asserting `getTokenContext(token).organizationId === freshOrgId`), provides `openSession(page)` (via `setAuthSessionCookies(page, token)` setting `om_selected_org = freshOrgId`), and deletes user → role → fresh org in `cleanup()`. Because the actor's JWT home org IS `freshOrgId`, all existing shared fixture helpers (`createPersonFixture`, `createCompanyFixture`, `createDealFixture`, `createSalesOrderFixture`, `createSalesQuoteFixture`, `createOrderLineFixture`, `createProductFixture`, `createVariantFixture`, shipping `createShipment`) and `getTokenScope(actor.token)` target the fresh org directly without modifying any of those 9 helpers.
4. Update `packages/core/src/modules/customers/__integration__/TC-CRM-UMES-SIDEBAR-001.spec.ts` to isolate each test (`person`, `company`, `deal`) via `createFreshOrgActor(request, { label: 'crm-sidebar', features: ['customers.*', 'integrations.view'] })`, pass `{ tenantId: actor.tenantId, organizationId: actor.homeOrgId }` (matching `getTokenScope(actor.token)`) to `createExternalIdsFixture` **before** any GET read on that fresh org so `false` is never cached, authenticate the browser via `await actor.openSession(page)` instead of `login(page, 'admin')`, and run `await actor.cleanup()` in `finally` (keeping `integrationMeta = { dependsOnModules: ['customers', 'integrations'] }` free of `'example'` per `.ai/lessons/keep-independent-integration-coverage-free-of-optional-fixtures.md`).
- **Exit gate:** `qa-external-id-mappings` unit tests, `yarn template:sync`, `module-decoupling.test.ts`, and `TC-CRM-UMES-SIDEBAR-001.spec.ts` pass (including when `example` is disabled).

### Phase 4: Supporting Index, Hot Enricher Adoption (#14074) & E2E / Cross-Process Freshness Coverage (`packages/core`)
- **Depends on:** Phase 2, Phase 3.
1. Add `@Index({ name: 'sync_external_id_mappings_org_tenant_idx', properties: ['organizationId', 'tenantId'] })` to `SyncExternalIdMapping` (`packages/core/src/modules/integrations/data/entities.ts`), generate snapshot via `yarn db:generate`, and author the migration as non-transactional retry-safe `DROP INDEX CONCURRENTLY IF EXISTS` + `CREATE INDEX CONCURRENTLY` (Data Models).
2. Adopt `presenceGuard` in the four #14074 enricher files:
   - `packages/core/src/modules/wms_sales/data/enrichers.ts` (`wms.sales-order-inventory`): `tables: ['wms_inventory_reservations', 'wms_inventory_balances', 'wms_warehouses', 'wms_sales_order_warehouse_assignments', 'wms_asns']`, `emptyValue: EMPTY_ENRICHMENT`, `when: isSalesOrderInventoryEnabled`, `ttlMs: WMS_ENRICHER_CACHE_TTL_MS`. Retain the defensive `isSalesOrderInventoryEnabled(context)` guard inside `enrichMany` so direct callers and existing unit tests (`packages/core/src/modules/wms_sales/data/__tests__/enrichers.test.ts`) bypassing `enricher-runner` still honor the toggle (on populated cache-miss requests it hits the already-warm 60 s feature-toggle cache at 0 extra DB queries). Add an `upgrade-notes/unreleased/` fragment documenting the intentional empty-WMS `stockSummary: []` alignment.
   - `packages/core/src/modules/integrations/data/enrichers.ts` (`integrations.external-id-mapping`): `tables: ['sync_external_id_mappings']`, `emptyValue: { _integrations: {} }`.
   - `packages/core/src/modules/shipping_carriers/data/enrichers.ts` (`shipping_carriers.sales-shipment-carrier`): `tables: ['carrier_shipments']`.
   - `packages/core/src/modules/sales/data/enrichers.ts` (`sales.catalog-image:sales:sales_quote_line` & `sales.catalog-image:sales:sales_order_line`): `tables: ['catalog_products', 'catalog_product_variants']`, and add `.where('tenant_id', '=', tenantId)` + empty-sentinel guard to `fetchMediaIds`.
3. Add/update unit tests for all four enrichers verifying `presenceGuard` metadata, 0 enricher SQL queries on warm empty scope, 1 batched probe on cold empty scope, `wms.sales-order-inventory` returning `EMPTY_ENRICHMENT` (`stockSummary: []`) on an order **with variant lines** when WMS tables are empty, `sales.catalog-image` tenant isolation, and a metadata test asserting every watched table has `(organization_id, tenant_id, deleted_at)`.
4. Add the separate-process worker/CLI → web Redis invalidation test (bootstrapped via `bootstrapFromAppRoot`, now with real `sync_external_id_mappings` / `wms_inventory_balances` guards declared), extend `packages/core/src/modules/shipping_carriers/__integration__/TC-SHIP-019.spec.ts`, add the separate `example`-gated freshness spec `packages/core/src/modules/integrations/__integration__/TC-INT-PRESENCE-001.spec.ts` (`dependsOnModules: ['customers', 'integrations', 'example']`) exercising `/api/example/qa-external-id-mappings` (empty → cached `false` → `POST` → immediate read → `DELETE` → immediate empty read), and add isolated-org freshness specs for `wms_sales` and `sales` (Testing Strategy). Verify Playwright discovery selects `TC-CRM-UMES-SIDEBAR-001.spec.ts` with `example` disabled and enabled while `TC-INT-PRESENCE-001.spec.ts` is selected only when `example` is enabled.
- **Exit gate:** All 4 enricher unit test suites, watched-table metadata test, separate-process worker/CLI → web Redis invalidation test, `TC-CRM-UMES-SIDEBAR-001.spec.ts`, `TC-INT-PRESENCE-001.spec.ts`, `TC-SHIP-019.spec.ts`, and the new `wms_sales` / `sales` E2E freshness tests pass.

### Phase 5: Consolidate `wms` (#13709) & Update Documentation
- **Depends on:** Phase 2, Phase 4.
1. Adopt `presenceGuard: { tables: ['wms_product_inventory_profiles', 'wms_inventory_balances'], emptyValue: EMPTY_CATALOG_ENRICHMENT, ttlMs: WMS_ENRICHER_CACHE_TTL_MS }` on `wms.catalog-product-inventory` and `wms.catalog-variant-inventory` in `packages/core/src/modules/wms/data/enrichers.ts`, and remove the duplicated private `hasCachedWmsInventoryData` / `buildInventoryExistenceCacheKey` / `resolveCache` boilerplate. (`WMS_INVENTORY_CACHE_TAG` stays intact on `cache.tags` for read-through delta caches; presence keys invalidate automatically across web and worker processes via Phase 2.)
2. Mark `hasAnyWmsInventoryData` in `packages/core/src/modules/wms/lib/inventoryRead.ts` as `@deprecated` (`earliest-removal=0.14.0`) and add an `upgrade-notes/unreleased/` fragment.
3. Update `packages/core/src/modules/wms/data/__tests__/enrichers.cache-behavior.test.ts` to verify via the central `enricher-runner` presence guard (including ORM-subscriber invalidation) while preserving `hasAnyWmsInventoryData` compatibility tests.
4. Document the full `ResponseEnricher.presenceGuard` contract (fields, table requirements, `cacheableOnListHit` constraint, automatic post-commit invalidation) in `apps/docs/docs/framework/widget-injection.md` (`## UMES Phase D — Response Enrichers`), and add only a concise 1-line pointer in `packages/core/AGENTS.md` (`## Response Enrichers`) while trimming redundant prose in `### List cache behavior (cacheableOnListHit)` (lines 677–681, e.g., removing the verbose `example.customer-todo-count` example sentence that repeats the rule at line 688, freeing > 200 bytes) so `packages/core/AGENTS.md` net growth stays `<= 0` bytes (within its 67-byte baseline headroom, never relying on `--update-baseline`). Add the per-PR `upgrade-notes/compatibility-records/{YYYY-MM-DD}-enricher-presence-guard.md` record covering all contract surfaces (Migration & Backward Compatibility §7).
- **Exit gate:** `packages/core/src/modules/wms/data/__tests__/enrichers*.test.ts` pass, `yarn agents:check-budget` and the full validation gate (`yarn generate`, `yarn build:packages`, `yarn typecheck`, `yarn lint`, `yarn test`) pass, and the #14074 load check confirms `0` `umes.enricher_timeout` errors.

### File Manifest

| File | Action | Purpose |
|---|---|---|
| `packages/shared/src/lib/crud/response-enricher.ts` | Modify | Add `EnricherPresenceGuard` type and optional `presenceGuard` property |
| `packages/shared/src/lib/crud/enricher-registry.ts` | Modify | Validate declared tables/options and maintain `watchedTables` on `globalThis` |
| `packages/shared/src/lib/crud/enricher-presence.ts` | Create | Per-table cached `SELECT EXISTS` evaluator, single-flight coalescing, in-process generations, telemetry |
| `packages/shared/src/lib/crud/enricher-presence-subscriber.ts` | Create | Global MikroORM `EventSubscriber` with whole-body error boundary and post-commit invalidation |
| `packages/shared/src/lib/crud/enricher-runner.ts` | Modify | Integrate `presenceGuard` (scoped empty-list fast path, `when`, presence check, cloned `emptyValue`) |
| `packages/shared/src/lib/db/mikro.ts` | Modify | Register `enricherPresenceSubscriber` in ORM `subscribers` alongside `transactionCommitSubscriber` |
| `packages/shared/src/lib/bootstrap/dynamicLoader.ts` | Modify | Load `enrichers.generated.ts` in `loadBootstrapDataWithActiveEsbuild` so non-web processes populate `watchedTables` and gain intentional CRUD-read enricher parity |
| `packages/core/src/bootstrap.ts` | Modify | Bind process-default cache resolver via `setEnricherPresenceDefaultCache` in `bootstrap` / `bootstrapProcessRoot` |
| `packages/core/src/modules/integrations/data/entities.ts` | Modify | Add `sync_external_id_mappings_org_tenant_idx` |
| `packages/core/src/modules/integrations/migrations/*` | Create | Retry-safe non-transactional concurrent index migration + snapshot |
| `packages/core/src/modules/wms_sales/data/enrichers.ts` | Modify | Declare `presenceGuard` on `wms.sales-order-inventory` (retaining defensive toggle check in `enrichMany`) |
| `packages/core/src/modules/integrations/data/enrichers.ts` | Modify | Declare `presenceGuard` on `integrations.external-id-mapping` |
| `packages/core/src/modules/shipping_carriers/data/enrichers.ts` | Modify | Declare `presenceGuard` on `shipping_carriers.sales-shipment-carrier` |
| `packages/core/src/modules/sales/data/enrichers.ts` | Modify | Declare `presenceGuard` on `sales.catalog-image:*` and add `tenant_id` filter to `fetchMediaIds` |
| `packages/core/src/modules/wms/data/enrichers.ts` | Modify | Migrate `wms.catalog-{product,variant}-inventory` onto `presenceGuard` |
| `packages/core/src/modules/wms/lib/inventoryRead.ts` | Modify | Deprecate `hasAnyWmsInventoryData` (`earliest-removal=0.14.0`) |
| `apps/mercato/src/modules/example/api/qa-external-id-mappings/route.ts` | Create | `OM_INTEGRATION_TEST`-gated (`beforeAuth`) fixture endpoint for `SyncExternalIdMapping` |
| `packages/create-app/template/src/modules/example/api/qa-external-id-mappings/route.ts` | Create | Template parity mirror (`yarn template:sync:fix`) |
| `packages/core/src/helpers/integration/scopedActorFixtures.ts` | Modify | Add `organizations: 'fresh'` mode and `createFreshOrgActor` (user home org = fresh org, `openSession`, full cleanup) so existing shared fixture helpers work unmodified in isolated orgs |
| `packages/core/src/modules/customers/__integration__/TC-CRM-UMES-SIDEBAR-001.spec.ts` | Modify | Isolate each test via `createFreshOrgActor` (`['customers.*', 'integrations.view']`, `actor.openSession(page)`) with mapping seeded before first GET; keeps `dependsOnModules: ['customers', 'integrations']` (no `'example'`) |
| `packages/core/src/modules/integrations/__integration__/TC-INT-PRESENCE-001.spec.ts` | Create | Separate `example`-gated (`['customers', 'integrations', 'example']`) empty → cached `false` → `POST` → read → `DELETE` freshness spec using `/api/example/qa-external-id-mappings` |
| `packages/core/src/modules/shipping_carriers/__integration__/TC-SHIP-019.spec.ts` | Modify | Add isolated-org pre-read after creating host shipment to verify immediate post-write freshness |
| `packages/shared/src/lib/crud/__tests__/enricher-presence*.test.ts` | Create | Unit & integration tests for evaluator (incl. delayed `cache.set`), runner integration, subscriber, non-web CRUD read parity, and separate-process worker invalidation |
| `packages/core/src/modules/{wms,wms_sales,integrations,shipping_carriers,sales}/data/__tests__/*` | Modify/Create | Unit tests for adopted enrichers + watched-table schema metadata verification |
| `packages/core/AGENTS.md` | Modify | Add concise 1-line `presenceGuard` pointer under `## Response Enrichers` and trim redundant prose in lines 677–681 (net growth `<= 0` bytes) |
| `apps/docs/docs/framework/widget-injection.md` | Modify | Document full `presenceGuard` contract under `## UMES Phase D — Response Enrichers` |
| `upgrade-notes/unreleased/*` | Create | Upgrade notes for non-web CRUD-read enricher parity (Phase 2), `wms.sales-order-inventory` empty-WMS `stockSummary: []` alignment (Phase 4), and `hasAnyWmsInventoryData` deprecation (Phase 5) |
| `upgrade-notes/compatibility-records/*` | Create | Per-PR compatibility change record (`kind: compatibility-record`) covering `presenceGuard`, non-web enricher parity, `wms.sales-order-inventory` empty `stockSummary: []`, and `hasAnyWmsInventoryData` deprecation |

### Acceptance Criteria & Traceability

| ID | Requirement | Phase | Verification Oracle / Test |
|---|---|---|---|
| AC-1 | Warm empty-scope read executes `0` enricher SQL statements (and `0` `em.fork()`); cold empty-scope read executes `1` batched `SELECT EXISTS(...)` statement per enricher | 1, 4, 5 | Unit tests asserting `execute` call count (`1` cold, `0` warm) across all 5 adopting enrichers |
| AC-2 | #14074 empty-scope saturation eliminated under 100–200 VU sales load | 4, 5 | Release load check repeating the #14074 100–200 VU empty-scope scenario: `0` `umes.enricher_timeout` errors (down from 834–882) and `0` slow-threshold warnings on guarded enrichers |
| AC-3 | Immediate in-process read-after-write freshness on `CREATE`, `DELETE`, soft-delete, restore, org/tenant move — including concurrent cold-probe and async `cache.set` sealing races | 1, 2, 4 | Subscriber unit tests, Postgres commit/rollback/`freshEventManager` test, monotonic generation-guard + delayed-`cache.set` unit tests, and isolated-org Playwright E2E tests |
| AC-4 | Immediate cross-process freshness when worker/scheduler/CLI writes the first row under Redis, plus intentional non-web in-process CRUD-read enricher parity | 2, 4 | Phase 2: `dynamicLoader` test (`enricherEntries` loaded + in-process CRUD read parity); Phase 4: separate-process worker/CLI → web Redis invalidation test |
| AC-5 | Strict fail-open resilience: cache/DB/timeout errors and `afterFlush` / `deferAfterTransactionCommit` errors never break reads or committed writes | 1, 2 | Unit tests injecting throws/timeouts on `cache.get`, `cache.set`, `cache.delete`, `execute`, and `deferAfterTransactionCommit` |
| AC-6 | Tenant isolation & BC parity: `sales.catalog-image` filters by `tenant_id`; non-opted-in enrichers and `_meta.enrichedBy` unchanged; `wms.sales-order-inventory` empty-WMS `stockSummary: []` and non-web parity documented | 1, 2, 4 | Runner BC unit tests (`items.length === 0`, `when: false`), `sales.catalog-image` cross-tenant unit test, `wms_sales` order-with-lines empty-WMS test + upgrade notes |
| AC-7 | `TC-CRM-UMES-SIDEBAR-001` passes continuously without depending on `example`; `TC-INT-PRESENCE-001` proves empty → populated → deleted freshness via `/api/example/qa-external-id-mappings`; QA route returns `404` pre-auth when `OM_INTEGRATION_TEST` is off | 3, 4 | `qa-external-id-mappings` unit tests (`beforeAuth` 404, single container, `ctx.auth`), `TC-CRM-UMES-SIDEBAR-001.spec.ts` (with `example` off/on), and `TC-INT-PRESENCE-001.spec.ts` |
| AC-8 | `wms` (#13709) consolidated onto `presenceGuard` without losing cross-process invalidation or `hasAnyWmsInventoryData` BC; docs & compatibility record updated | 5 | `packages/core/src/modules/wms/data/__tests__/enrichers.cache-behavior.test.ts`, deprecation upgrade note, compatibility record, `yarn agents:check-budget`, and `packages/core/AGENTS.md` / `widget-injection.md` updates |

### Testing Strategy
- **Unit tests (`packages/shared` & `packages/core`):**
  - Presence evaluator & runner: cache hit (`true`/`false`), partial miss batched SQL (`1` query cold, `0` warm), single-flight coalescing, monotonic generation guard (`nextGeneration` + `evictionFloor` under LRU cap eviction) AND delayed `cache.set` resolving after an in-process invalidation (verifying post-`set` `cache.delete` closes async sealing races), empty scope fail-open, cache read/write failure fail-open, SQL error (`42P01` / timeout) fail-open, TTL expiry, invalid SQL identifier / `cacheableOnListHit` rejection, `when` returning `false` (preserves `enrichedBy`, skips `emptyValue`) vs throwing, `items.length === 0` parity for opted-in vs non-opted-in enrichers.
  - MikroORM subscriber & non-web loader: O(1) ignore for unwatched tables, `CREATE` / `DELETE` / soft-delete `UPDATE` / restore `UPDATE` / org-transfer `UPDATE` invalidation, ignore non-lifecycle `UPDATE`, bulk flush deduplication, transaction & savepoint rollback safety, whole-body `afterFlush` error boundary, `fork({ freshEventManager: true })` inheritance, `loadBootstrapDataWithActiveEsbuild` loading `enrichers.generated.ts`, and an in-process CRUD read under non-web bootstrap verifying intentional enricher parity.
  - Adopters: `wms.sales-order-inventory` with an order containing variant lines on empty WMS tables asserting `EMPTY_ENRICHMENT` (`stockSummary: []`) and `0` DB queries on warm cache (plus direct `enrichMany` disabled-toggle test); `sales.catalog-image` cross-tenant isolation test; metadata test asserting every watched table has `(organization_id, tenant_id, deleted_at)`.
  - QA fixture route (`apps/mercato/src/modules/example/api/qa-external-id-mappings/__tests__/route.test.ts`): `beforeAuth` returns `404` when `OM_INTEGRATION_TEST` is off (for both unauthenticated and authenticated callers), enforces `integrations.manage` and organization scope, uses `ctx.auth` with 1 request container, validates payloads with Zod.
- **PostgreSQL & separate-process integration tests:**
  - Phase 2: Real MikroORM commit + rollback + savepoint rollback + `fork({ freshEventManager: true })` against Postgres verifying post-commit invalidation.
  - Phase 4: Separate-process worker/CLI test: prime cached `false` in a reader process (Redis), spawn a child process bootstrapped via `bootstrapFromAppRoot` that inserts the first row into a Phase 4 guarded table (`sync_external_id_mappings` or `wms_inventory_balances`), and verify the reader process immediately observes the populated scope without waiting for the 30 s TTL.
- **Playwright E2E tests (isolated-org fixtures + cleanup):**
  - **Freshness test protocol (prevents vacuous passes):** Every freshness test (`TC-SHIP-019`, `TC-INT-PRESENCE-001`, and new `wms_sales` / `sales` specs) uses `createFreshOrgActor(request, { label, features })` (from `scopedActorFixtures.ts`, giving the actor its own fresh home organization so existing shared fixture helpers work unmodified; feature sets: `TC-INT-PRESENCE-001` `['customers.*', 'integrations.view', 'integrations.manage']`, `TC-SHIP-019` `['sales.*', 'shipping_carriers.*']`, `wms_sales` `['sales.*', 'catalog.*', 'wms.*']`, `sales` `['sales.*', 'catalog.*']`):
    - **Standard sequence (`TC-SHIP-019`, `TC-INT-PRESENCE-001`, `wms_sales`):** (1) create a fresh isolated org (`0` pre-existing rows in watched tables), (2) create the host record first (customer / sales shipment / sales order) so `items.length >= 1` and the presence probe actually executes and caches `false`, (3) pre-read the list/detail API asserting empty enrichment, (4) write the first watched-table row via the app API, (5) immediately re-read asserting the enriched payload appears without waiting 30 s, and (6) clean up all fixtures + `actor.cleanup()` in `finally`.
    - **`sales` catalog-image sequence (`sales.catalog-image:sales:sales_quote_line`):** Because a catalog product ID is server-generated and cannot be referenced before the product exists, (1) in a fresh isolated org create a quote and add line 1 **without** `productId` (`items.length === 1` so `presenceGuard` runs before `enrichMany`), (2) read `GET /api/sales/quote-lines?quoteId=...` to prime cached `false` for `catalog_products` and `catalog_product_variants`, (3) create the org's first product via `POST /api/catalog/products` with `defaultMediaId` set (UUID), (4) add line 2 on the same quote referencing `productId` with **no** `thumbnailUrl` in `catalogSnapshot` (so `thumbnailUrl` can only come from the enricher), (5) immediately `GET /api/sales/quote-lines?quoteId=...` and assert line 2's `catalog_snapshot.product.thumbnailUrl` is populated without waiting 30 s, and (6) clean up in `finally`.
  - **Independent vs `example`-gated `integrations` coverage:** `TC-CRM-UMES-SIDEBAR-001.spec.ts` keeps `dependsOnModules: ['customers', 'integrations']` (no `'example'`), isolating each test via `createFreshOrgActor` (`['customers.*', 'integrations.view']`, `actor.openSession(page)`) with its mapping seeded via `externalIdsFixture.ts` using `{ tenantId: actor.tenantId, organizationId: actor.homeOrgId }` before any GET read on that org; `TC-INT-PRESENCE-001.spec.ts` (`dependsOnModules: ['customers', 'integrations', 'example']`) runs via `/api/example/qa-external-id-mappings` verifying empty → cached `false` → create → immediate read → update → delete → immediate empty read. Verify discovery selects `TC-CRM-UMES-SIDEBAR-001.spec.ts` with `example` both disabled and enabled, and `TC-INT-PRESENCE-001.spec.ts` only when `example` is enabled. (Other specs inserting directly into watched tables via SQL — `sync_external_id_mappings` in `TC-SX-009.spec.ts`, `TC-SS-001.spec.ts`, `TC-EXAMPLE-FORM-009-erp.spec.ts`, and `carrier_shipments` in `packages/core/src/modules/shipping_carriers/__integration__/helpers/db.ts:78` and `packages/carrier-inpost/src/modules/carrier_inpost/__integration__/TC-INPOST-005.spec.ts:39` — do not assert `_integrations` or `_carrier` enrichment and require no migration unless those assertions are added later.)
- **Release performance check:** Repeat the #14074 100–200 VU empty-scope sales load scenario and record `umes.enricher_timeout` counts and slow-threshold warnings before vs after.

---

## Risks & Impact Review

### Data Integrity Failures
- **Rolled-back transaction:** Because invalidation runs strictly via `deferAfterTransactionCommit(args.em, ...)`, a rolled-back transaction or savepoint drops its pending callback and never mutates cache state.
- **Concurrent write + cache fill race:** Within a single process, monotonic per-key invalidation generations (`nextGeneration` + `evictionFloor` avoiding LRU-eviction aliasing) checked both before and after `await cache.set(...)` (deleting on post-`set` mismatch to close async `sealCacheRecord` races under `CACHE_PERSISTENCE_ENCRYPTION_MODE=write`) + in-flight probe eviction eliminate the race completely (a cold probe started before commit cannot leave a stale `false` behind, and post-commit reads never join the pre-commit promise). Across separate processes, sequential writes invalidate immediately via Redis; only a simultaneous cross-process collision during a cold probe window (5–500 ms probe budget) on a scope's very first row can briefly cache `false`, bounded by the 30 s TTL safety net (or immediate on the next write).
- **Non-`UnitOfWork` writes & reference deletes:** `em.nativeDelete` / `em.nativeInsert` / `em.nativeUpdate` / `em.upsert` / `em.insert` and raw SQL bypass `afterFlush`. Verified across `packages/` and `apps/` for all 10 watched tables: zero non-UoW inserts, restores, or scope transfers; two non-presence column updates (`packages/core/src/modules/wms/commands/configuration.ts:625` `nativeUpdate(Warehouse, ..., { isPrimary: false })`, `packages/sync-akeneo/src/modules/sync_akeneo/lib/catalog-importer.ts:2978-2983` raw SQL media update on `catalog_product_variants`); and one delete (`packages/sync-akeneo/src/modules/sync_akeneo/lib/delete-imported-products.ts:182-187` `nativeDelete(SyncExternalIdMapping)`, delete-only — worst case 30 s of normal enricher execution, never hidden data). Similarly, `em.remove(em.getReference(Entity, id))` yields a delete change set without `tenantId`/`organizationId`; skipping invalidation on that delete is safe and bounded by the 30 s TTL.

### Cascading Failures & Side Effects
- **Cache outage, serialization failure, or `afterFlush` error:** Both read (`evaluateEnricherPresence`) and the entire `afterFlush` subscriber body (including `deferAfterTransactionCommit` and `cache.delete`) are wrapped in fail-open error boundaries — reads fall through to normal enricher execution and committed writes never fail due to a subscriber or cache error.
- **DB probe failure / missing table during rolling migration:** Caught and failed open (`shouldRun: true`) with throttled warning + telemetry error so enrichers degrade to their pre-guard behavior.
- **Circular dependencies:** Zero circularity — `enricher-presence.ts` and `enricher-presence-subscriber.ts` live in `@open-mercato/shared` (depending only on `@open-mercato/cache` and `@mikro-orm/core`), never importing from `@open-mercato/core`.

### Tenant & Data Isolation Risks
- **Isolation boundary:** Every cache key encodes both `tenantId` and `organizationId` (`umes:presence:<table>:<tenantId>:<organizationId>`), every cache call runs inside `runWithCacheTenant(tenantId, ...)`, and every SQL `EXISTS` query binds `organization_id = ? AND tenant_id = ? AND deleted_at IS NULL`. Phase 4 also closes the missing `tenant_id` predicate in `sales/data/enrichers.ts` (`fetchMediaIds`).
- **Empty sentinel guard:** `context.tenantId === ''` or `context.organizationId === ''` immediately fails open without reading or writing any cache key, preventing cross-tenant/global key collisions.
- **Noisy neighbor:** Tenant A's high-frequency writes only invalidate `(table, tenantA, orgA)` and never evict Tenant B's cached `false`. Adding `sync_external_id_mappings_org_tenant_idx` (joining the existing leading `(organization_id, tenant_id)` indexes on the other 9 tables, including `catalog_product_variants_sku_unique`) keeps Tenant B's cold probe O(log N) even if Tenant A holds millions of rows.

### Migration & Deployment Risks
- **Zero-downtime deploy & retry-safe concurrent index:** Strictly additive TypeScript contracts and one non-transactional concurrent index migration (`DROP INDEX CONCURRENTLY IF EXISTS` + `CREATE INDEX CONCURRENTLY`) on `sync_external_id_mappings` — zero write-blocking `SHARE` locks and safe to retry after an interrupted build. Old and new app instances can share the same Redis cache and DB during rolling deployment; while draining old instances (without `enricherPresenceSubscriber`) write a scope's first row, new instances' cached `false` keys remain bounded by the 30 s TTL until all writers run the new build.
- **Multi-process & multi-instance convergence:** Under `CACHE_STRATEGY=redis`, `cache.delete` propagates immediately across all web replicas AND separate worker/scheduler/CLI processes. Under `CACHE_STRATEGY=memory`, separate processes (workers/CLI vs web, even on a single host) do not share in-process memory, so cross-process staleness is bounded by the 30 s TTL.

### Operational Risks
- **Observability:** `om.enricher.presence_guard` counter (`result` enum including `invalidate_unavailable`) plus five `umes.presence_*` error codes (and `shared.response_enrichers_load_failed` on bootstrap load error) and throttled `logger.warn` entries give immediate visibility into hit rates, fail-open spikes, and cache/DB issues without high-cardinality labels.
- **Blast radius:** Failure of the presence guard degrades cleanly to pre-change behavior (enrichers run directly); it cannot corrupt domain records or break API responses.
- **Read-replica sticky-primary side effect:** Cold presence probes call `em.getConnection()` (default `'write'`), which invokes `markPrimarySticky()` (`packages/shared/src/lib/db/replica-driver.ts:467`) and routes subsequent reads in that sticky scope to primary. Accepted because probes execute only on cold cache misses (at most once per 30 s per `(table, tenant, org)`, `0` calls on warm hits) and primary routing guarantees read-after-write consistency immediately after invalidation.

### Risk Register

#### Stale-`false` window from concurrent cross-process cold-probe race
- **Scenario**: Process A runs a cold `SELECT EXISTS` seeing `false` (5–500 ms probe budget) in the exact same milliseconds that Process B commits the scope's very first row and runs `cache.delete`; Process A then writes `false` to Redis. (In-process races — including async `sealCacheRecord` `cache.set` awaits — are closed by monotonic invalidation generations + post-`set` re-check + in-flight probe eviction.)
- **Severity**: Low (Medium without generation guard; reduced to Low once in-process races are eliminated)
- **Affected area**: Simultaneous cross-process first-ever write into an empty `(tenantId, organizationId)` scope.
- **Mitigation**: Monotonic in-process generation counters (`nextGeneration` + `evictionFloor`), pre- and post-`cache.set` re-check (`cache.delete` on mismatch), and in-flight probe eviction close single-process races; probes run on the primary connection (avoiding replica lag); TTL is capped at 30 s.
- **Residual risk**: Simultaneous cross-process cold-probe collision on the first row in an org self-heals within 30 s (or immediately on a second write).

#### Non-web (CLI / MCP / worker) in-process CRUD reads executing response enrichers
- **Scenario**: Loading `enrichers.generated.ts` in `loadBootstrapDataWithActiveEsbuild` causes `factory.ts:98,127` to register response enrichers in CLI, MCP, and worker processes; API-backed AI tools or workers executing CRUD reads in-process now run matching enrichers and return their `_wms`/`_integrations`/`_carrier` fields.
- **Severity**: Medium
- **Affected area**: In-process CRUD reads executed inside CLI, MCP, or worker processes.
- **Mitigation**: Intentional parity with HTTP CRUD routes (matching `commandInterceptorEntries` and `interceptorEntries` at `dynamicLoader.ts:1849-1862`); empty scopes short-circuit with 0 DB queries via `presenceGuard`; covered by a Phase 2 unit/integration test and documented in `upgrade-notes/unreleased/`.
- **Residual risk**: Populated scopes add enricher fields and queries to non-web in-process CRUD reads, matching HTTP API behavior.

#### Missing `(organization_id, tenant_id)` index causing sequential scan on noisy-neighbor table
- **Scenario**: Tenant A has 500k rows in `sync_external_id_mappings`; Tenant B has 0 rows and runs a cold presence probe every 30 s.
- **Severity**: High
- **Affected area**: `integrations.external-id-mapping` cold reads under multi-tenant load.
- **Mitigation**: Ship retry-safe concurrent composite index `sync_external_id_mappings_org_tenant_idx` on `(organization_id, tenant_id)` in Phase 4 alongside enricher adoption.
- **Residual risk**: Negligible once indexed; index size overhead is minimal.

#### Test-only QA endpoint exposed in production
- **Scenario**: `/api/example/qa-external-id-mappings` is accidentally reachable in a production deployment.
- **Severity**: High
- **Affected area**: `sync_external_id_mappings` table integrity in `apps/mercato` / standalone apps.
- **Mitigation**: Hard-gated in `beforeAuth` by `parseBooleanWithDefault(process.env.OM_INTEGRATION_TEST, false)` returning `404` before auth or any logic, PLUS `requireAuth: true`, `requireFeatures: ['integrations.manage']`, `resolveOrganizationScopeForRequest`, and `runRouteMutationGuards`. Isolated inside `apps/mercato/src/modules/example` (never in `@open-mercato/core`).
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
- `.ai/lessons/request-path-work-runs-per-call.md`
- `.ai/lessons/concurrent-index-migrations-must-recover-from-invalid-build-stubs.md`
- `.ai/lessons/keep-independent-integration-coverage-free-of-optional-fixtures.md`

### Compliance Matrix

| Rule Source | Rule | Status | Notes |
|---|---|---|---|
| root `AGENTS.md` | No direct ORM relationships between modules | Compliant | No ORM relations added; `example` QA fixture resolves `SyncExternalIdMapping` via DI (`tryResolve`), never cross-module ORM imports |
| root `AGENTS.md` | Filter by `organization_id` (and `tenant_id`) | Compliant | Every `SELECT EXISTS` probe binds `organization_id = ? AND tenant_id = ? AND deleted_at IS NULL`; Phase 4 adds the missing `tenant_id` filter to `sales/data/enrichers.ts` (`fetchMediaIds`) |
| root `AGENTS.md` | Follow `BACKWARD_COMPATIBILITY.md` before touching any contract surface | Compliant | `ResponseEnricher.presenceGuard` and registry exports are strictly additive-only; `_meta.enrichedBy` parity preserved; intentional non-web CRUD-read enricher parity, `wms.sales-order-inventory` empty-WMS `stockSummary: []` alignment, and `hasAnyWmsInventoryData` deprecation (`earliest-removal=0.14.0`) documented in `upgrade-notes/unreleased/` and `upgrade-notes/compatibility-records/` |
| root `AGENTS.md` | Structured logging (`createLogger`) and `reportError` on caught errors | Compliant | Uses `createLogger('shared').child({ component: 'umes.presence' })` + `reportTelemetryError` (`umes.presence_*` / `shared.response_enrichers_load_failed`) on every catch |
| root `AGENTS.md` | Self-contained integration tests shipped with the feature | Compliant | Phase 3 isolates `TC-CRM-UMES-SIDEBAR-001` in a fresh org before adoption (without depending on `example`); Phase 4 adds `example`-gated `TC-INT-PRESENCE-001`, extends `TC-SHIP-019`, and adds isolated-org E2E freshness tests for `wms_sales` and `sales` with full fixture cleanup |
| root `AGENTS.md` (UI/DS/i18n/Money/Encryption) | DS tokens, shared UI primitives, i18n, `Money` value objects, `encryption.ts` maps | N/A | Backend infrastructure + boolean presence cache only; zero UI files, zero user-facing strings, zero monetary fields, zero new PII/encrypted columns |
| `packages/shared/AGENTS.md` | Zero domain imports from `@open-mercato/core`; precise types (no `any`); low-cardinality telemetry labels (never `tenantId`) | Compliant | `enricher-presence*.ts` live in `packages/shared`, depend only on `@open-mercato/cache` and `@mikro-orm/core`, export strict `EnricherPresenceGuard`, and emit only closed `result` + `enricher.id` labels |
| `packages/core/AGENTS.md` + `.ai/lessons/request-path-work-runs-per-call.md` | `openApi`, `runRouteMutationGuards`, `findOneWithDecryption`, declarative `metadata`, single auth & container per request, explicit statement count, `agents:check-budget` | Compliant | `qa-external-id-mappings/route.ts` uses `beforeAuth` (404 when disabled), dispatcher `ctx.auth`, 1 `createRequestContainer()`, object-arg `resolveOrganizationScopeForRequest`, `findOneWithDecryption` with tenant+org scope, `runRouteMutationGuards`, `openApi`, and 1–2 SQL statements per method; `packages/core/AGENTS.md` adds only a 1-line pointer with net growth `<= 0` bytes |
| `packages/cache/AGENTS.md` | Resolve cache via DI, scope via `runWithCacheTenant`, attach tenant/org tags, post-commit invalidation outside `withAtomicFlush` | Compliant | All cache reads/writes/deletes resolve DI `cache`, run inside `runWithCacheTenant(tenantId, ...)`, attach `tenant:` / `organization:` / `umes:presence` tags, and invalidate strictly post-commit via `deferAfterTransactionCommit` |
| `packages/create-app/AGENTS.md` | Mirror template equivalents (`yarn template:sync:fix`) | Compliant | Phase 3 mirrors `apps/mercato/src/modules/example/api/qa-external-id-mappings/route.ts` into `packages/create-app/template` |
| `.ai/lessons/concurrent-index-migrations-must-recover-from-invalid-build-stubs.md` | Retry-safe concurrent index migrations | Compliant | `sync_external_id_mappings_org_tenant_idx` uses non-transactional `DROP INDEX CONCURRENTLY IF EXISTS` + `CREATE INDEX CONCURRENTLY` |
| `.ai/lessons/keep-independent-integration-coverage-free-of-optional-fixtures.md` | Keep independent integration coverage free of optional fixture modules | Compliant | `TC-CRM-UMES-SIDEBAR-001.spec.ts` keeps `dependsOnModules: ['customers', 'integrations']` via fresh-org isolation before first GET; `/api/example/qa-external-id-mappings` freshness coverage lives in separate `example`-gated `TC-INT-PRESENCE-001.spec.ts` |

### Internal Consistency Check

| Check | Status | Notes |
|---|---|---|
| Data models match API contracts | Pass | All 10 watched tables verified to have `(organization_id, tenant_id, deleted_at)`; `sales.catalog-image` gains `tenant_id` filter; `sync_external_id_mappings_org_tenant_idx` added in Phase 4 (`catalog_product_variants` already indexed) |
| API contracts match UI/UX section | Pass | No UI code changes required; the other 4 adopting modules preserve responses byte-for-byte; `wms.sales-order-inventory` empty-WMS `stockSummary: []` alignment matches existing widget empty states and is documented in `upgrade-notes/unreleased/` |
| Risks cover all write operations | Pass | Covers `CREATE`, `DELETE`, lifecycle/scope `UPDATE`, `freshEventManager: true` forks, non-web worker/scheduler/CLI processes, rollback/savepoint safety, whole-body `afterFlush` error boundary, audited non-UoW writes, in-process vs cross-process races, and `beforeAuth` QA endpoint gating |
| Commands defined for all mutations | Pass | Presence guard performs zero domain mutations; QA fixture endpoint is `OM_INTEGRATION_TEST`-gated non-undoable test driver matching `qa-events` / `test-oauth-grants` |
| Cache strategy covers all read APIs | Pass | Per-table key format, tags, 30 s TTL, single-flight coalescing, in-process invalidation generations, `when` toggle cost, probe timeout budget, primary-DB read-after-write, and fail-open paths fully specified |

### Non-Compliant Items

None.

### Verdict

- **Fully compliant**: Approved — ready for implementation

## Changelog

### 2026-12-23
- Initial specification for central `ResponseEnricher.presenceGuard`, per-table cached `SELECT EXISTS` evaluation, automatic post-commit MikroORM invalidation, `example` QA fixture endpoint, and `wms` (#13709) consolidation.
- **Audit revisions (owner decisions `1A, 2B, 3A` + verified codebase & phasing fixes):**
  - **Bootstrap & cross-process invalidation (`1A`):** Load `enrichers.generated.ts` in `loadBootstrapDataWithActiveEsbuild` (`dynamicLoader.ts`) so non-web processes populate `watchedTables` and gain intentional CLI/MCP/worker CRUD-read enricher parity (documented in Migration & BC + `upgrade-notes/unreleased/`, covered by a Phase 2 in-process CRUD read test); moved the separate-process worker/CLI → web Redis invalidation test to Phase 4 (when `integrations` / `wms_sales` first declare `presenceGuard`, retargeting `AC-4` to Phases `2, 4`).
  - **Cache race & timeout precision (`3A`):** Added monotonic `nextGeneration` + `evictionFloor` (preventing LRU-eviction aliasing), pre- and post-`cache.set` generation re-checks with `cache.delete` on mismatch (closing async `sealCacheRecord` races, with delayed-`cache.set` unit test), clarified additive `<= 500 ms` probe budget, and noted the 30 s rolling-deploy TTL bound while old writers drain.
  - **Adopters & BC (`2B`):** Declared intentional `wms.sales-order-inventory` empty-WMS `stockSummary: []` alignment (retaining the defensive `isSalesOrderInventoryEnabled` check in `enrichMany`, plus upgrade note and order-with-lines unit test); added missing `tenant_id` filter to `sales/data/enrichers.ts` (`fetchMediaIds`); corrected non-UoW write audit to all 3 sites; preserved `_meta.enrichedBy` parity on `when: false` and scoped `items.length === 0` shortcut to guarded enrichers; dropped redundant `catalog_product_variants` index; switched `sync_external_id_mappings_org_tenant_idx` to retry-safe non-transactional `DROP/CREATE INDEX CONCURRENTLY`; placed full `presenceGuard` docs in `apps/docs/docs/framework/widget-injection.md` with a net-`<= 0`-byte pointer in `packages/core/AGENTS.md`; added a per-PR `upgrade-notes/compatibility-records/` entry; noted `getConnection()`'s `markPrimarySticky()` read-replica side effect as an accepted cold-probe cost.
  - **Subscriber, QA route & E2E isolation:** Registered `enricherPresenceSubscriber` in ORM config (`mikro.ts`) with whole-body `afterFlush` error boundary; updated `/api/example/qa-external-id-mappings` to use `beforeAuth`, `ctx.auth`, 1 container, object-arg `resolveOrganizationScopeForRequest`, `findOneWithDecryption` in `PATCH`/`DELETE`, and explicit SQL counts; fixed Phase 1 targeted test command to `yarn workspace @open-mercato/shared test ...`; added `createFreshOrgActor` (`scopedActorFixtures.ts`) so existing fixture helpers work unmodified in fresh home orgs, wiring `TC-CRM-UMES-SIDEBAR-001` (`['customers.*', 'integrations.view']`, `actor.openSession(page)`, no `'example'`), separate `example`-gated `TC-INT-PRESENCE-001.spec.ts`, the two-line `sales` catalog-image freshness sequence, complete out-of-band SQL test writer inventory (including `shipping_carriers/__integration__/helpers/db.ts:78` and `TC-INPOST-005.spec.ts:39`), and `AC-1`–`AC-8` traceability.
