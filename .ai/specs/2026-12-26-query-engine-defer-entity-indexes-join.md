# Defer `LEFT JOIN entity_indexes` Past `ORDER BY ... LIMIT` in `HybridQueryEngine`

> **Issue:** [#14404](https://github.com/open-mercato/open-mercato/issues/14404) (unlocks companion composite indexes in [#14358](https://github.com/open-mercato/open-mercato/issues/14358) / PR #14360)
> **Status:** Approved — ready for implementation (human approved 2026-12-26 after Round 1 pre-implementation audit fixes)

## TLDR

**Key Points:**
- Eliminate unconditional pre-`LIMIT` `LEFT JOIN entity_indexes AS ei` in `HybridQueryEngine.queryCore` (`packages/core/src/modules/query_index/lib/engine.ts`) whenever a standard (`!requiresPlaintextSort`) list query neither filters nor sorts on index-doc/custom-field state and has no `preparedCfSources`.
- Route eligible queries through two zero-API-change SQL shapes built on the existing `applyCountShape` builder:
  1. **Path A (Projection Pruning):** when `selectFields` contains no `cf:*` fields, omit `LEFT JOIN entity_indexes` entirely.
  2. **Path B1 (Deferred Join / Late Materialization — single SQL query):** when `selectFields` includes `cf:*` fields, compute the ordered, bounded page (`ORDER BY ... LIMIT pageSize OFFSET offset`) on the narrow base table first, attach `row_number() OVER () AS __om_page_ord` to that 20–50 row page, then `LEFT JOIN entity_indexes AS ei` and evaluate `inlineListCount` (`__om_list_count`) in the outer `SELECT`, ordered by `b.__om_page_ord ASC`.
- Eliminates the 440× temp-file disk-spill cliff on Catalog Tier L (`250k` products / `8.23M` `entity_indexes` rows: `474.87 ms` & `93.6 MB` disk spill → `78.61 ms` & `0 B` disk spill) and unlocks ordered composite index scans from #14358.

**Scope:**
- `packages/core/src/modules/query_index/lib/engine.ts`: Path A (pruned) and Path B1 (deferred single-query) routing in `HybridQueryEngine.queryCore` (`!requiresPlaintextSort` branch), gated by `cfSortKeys.length === 0 && !needsIndexRowset && preparedCfSources.length === 0` (plus `hasOrganizationColumn && columns.has('id') && !columns.has(DEFERRED_PAGE_ORDER_ALIAS)` guard for Path B1), with additive `dataShape: 'pruned' | 'deferred' | 'legacy'` debug/profiler telemetry.
- `packages/core/src/modules/query_index/__tests__/hybrid-engine.test.ts`, `packages/core/src/modules/query_index/__tests__/hybrid-engine-accent-search.test.ts`, and `packages/core/src/modules/query_index/__tests__/large-in-filter.pg.test.ts`: unwrap nested subquery chains in `createFakeKysely`, update existing non-CF/accent-search query-shape assertions that assumed `left join "entity_indexes"`, add unit coverage for Path A, Path B1, and every fallback predicate, and update the stale unconditional-join comment at `large-in-filter.pg.test.ts:50`.
- New PostgreSQL parity & `EXPLAIN (ANALYZE, BUFFERS)` test suite (`packages/core/src/modules/query_index/__tests__/deferred-entity-indexes-join.pg.test.ts`): verify identical result sets vs legacy `applyQueryShape` across all organization-scoped edge cases, verify org-less (`hasOrganizationColumn === false`) multi-org reindex behavior, and assert no `entity_indexes` join beneath `Limit` and `temp_blks_written = 0`.
- `apps/docs/docs/framework/database/hybrid-query-engine.mdx`: update the routing description (line 49) to document the three data shapes (Path A pruned, Path B1 deferred, and legacy) and document `dataShape` under Observability (line 120).
- **Out of Scope (deferred):**
  - Fixing the separate `entity_indexes` reindexer bug where org-scoped reindexing of org-less tables (`hasOrganizationColumn === false`) writes per-organization duplicate index rows (`reindexer.ts:557–563`, `batch.ts:397–402`) — to be filed as a separate follow-up issue and linked when opening the implementation PR.
  - Deferring `LEFT`-typed `preparedCfSources` (`customFieldSources`, e.g. `customers` profile joins) — explicitly kept on legacy `applyQueryShape` in v1 (potential v2 follow-up if profiling identifies a hot list using `LEFT` `customFieldSources`).
  - Deep `OFFSET` / cursor-keyset pagination rewrite.
  - Read-model / search-engine offloading for list endpoints.
  - Any schema, migration, HTTP API, or UI change.

**Concerns:**
- `packages/core/src/modules/query_index/lib/engine.ts` (~4,470 LOC) backs list queries across every Open Mercato module (`catalog`, `customers`, `sales`, `wms`, etc.). Any subtle divergence in join keys, scope filtering, row ordering, `inlineListCount`, or decryption hydration has wide blast radius — mitigated by keeping a strict fail-closed eligibility gate (`cfSortKeys.length === 0 && !needsIndexRowset && preparedCfSources.length === 0`), reusing `applyCountShape`, `applyEntityIndexesJoin`, `applySelection`, and `applySort` verbatim, and gating merge on PostgreSQL parity + `EXPLAIN (ANALYZE, BUFFERS)` tests plus human code review.

---

## Overview

`HybridQueryEngine` (`packages/core/src/modules/query_index/lib/engine.ts`) powers list, search, and export queries across Open Mercato. To serve custom fields (`cf:*`) alongside base entity columns, it joins each base table `b` against the shared `entity_indexes` JSONB table (`ei`).

Previously, `#4552` (Phase 2) already decoupled the `COUNT` query (`applyCountShape`, lines `1754–1811`) and `requiresPlaintextSort` Phase 1 (`lines 2022–2025`) from unconditional `entity_indexes` joins, keeping index-dependent predicates confined inside a correlated `EXISTS`. However, the standard `!requiresPlaintextSort` data query (`lines 2100–2127`) still calls `applyQueryShape(dataRoot)` unconditionally — joining `entity_indexes AS ei` onto **every candidate row** before `ORDER BY ... LIMIT`.

This specification closes that remaining gap with a single, self-contained SQL-plan optimization inside `HybridQueryEngine.queryCore`: pruning `entity_indexes` when no `cf:*` columns are requested (Path A) and deferring `LEFT JOIN entity_indexes` past PostgreSQL's `LIMIT`/`OFFSET` optimization fence when `cf:*` columns are projected (Path B1).

> **Market Reference**: Studied **PostgreSQL Late Materialization / Deferred Join** (also canonical in **MySQL/InnoDB** deferred-join pagination, **PostgREST**, and **Hasura** relation-hydration plans).
> - *Adopted*: Projection pruning when no right-hand columns are referenced (Path A — also eliminating spurious duplicate rows on org-less tables with pre-existing multi-org `entity_indexes` rows), and single-query late materialization (Path B1) for organization-scoped tables (`hasOrganizationColumn === true`) under the proven `1:0..1` unique constraint (`entity_indexes_type_entity_org_coalesced_unique`) using PostgreSQL's `LIMIT`/`OFFSET` optimization barrier + `row_number() OVER ()` page-order preservation so wide JSONB documents (`ei.doc`) never enter the sort buffer.
> - *Rejected*: Two-query hydration (`SELECT id ... LIMIT N` followed by `WHERE id IN (...)` as in TypeORM `take` or Django `prefetch_related`) as the default path — adds an extra DB round-trip and connection-pool checkout on every list request when PostgreSQL executes the single-query fence cleanly in one round-trip (kept only as a documented contingency if Kysely typing ever required unsafe workarounds; verified unnecessary). Also rejected `LEFT JOIN LATERAL` per row (harder to compose with existing `applyEntityIndexesJoin` and unnecessary when the outer input is already bounded to 20–50 rows).

---

## Problem Statement

On Catalog Tier L (`250,000` `catalog_products`, `8.23M` / `15.56 GB` `entity_indexes`, `work_mem=32MB`, `main e01b986597`), unconditional pre-`LIMIT` `LEFT JOIN entity_indexes AS ei` widens sort tuples with `ei.doc` across all candidate rows, prevents PostgreSQL from choosing a top-N heapsort or ordered composite-index scan, and forces sorts to spill to temporary files on disk:

1. **440× temp-file explosion (Tier M → Tier L):**
   - `baseline-r1` (`1 VU`): `80.9 MB` (3 temp files on Tier M) → `35.64 GB` (898 temp files on Tier L).
   - `step`: `102.36 GB` (2,184 temp files) — `63.02 GB` (`61.9%`) from `products_list` `ORDER BY` + `7.22 GB` (`7.1%`) from `catalog_product_variant_prices`.
   - `interference`: `93.35 GB` (1,958 temp files).
2. **Live `EXPLAIN (ANALYZE, BUFFERS)` proof (`catalog_products ORDER BY title, id LIMIT 20`):**
   - **Current (`LEFT JOIN entity_indexes` before `LIMIT`):** `474.87 ms`, `external merge Disk ~93.6 MB` (`148.6 MiB` with `SELECT b.*`, `11,708` temp blocks written).
   - **Deferred / without join before `LIMIT`:** `78.61 ms` (`6.0×` faster), `top-N heapsort Memory: 41–43 kB`, `0 B` spilled to disk.
3. **Blocks companion composite indexes (#14358 / PR #14360):** Additive composite sort/filter indexes on `catalog_products` and `catalog_product_variant_prices` cannot deliver fast ordered `LIMIT 20` index scans while `LEFT JOIN entity_indexes` sits beneath `LIMIT`.
4. **Unnecessary join on non-CF callers & pre-`LIMIT` join on CF-projecting indexers:** Callers that project zero `cf:*` columns — including `readIds` (`engine.ts:2115–2120`), non-CF list projections, `search-indexer.ts` `reindexEntityToFulltext` (`line 1028`, no `includeCustomFields`), and `reindexEntityToVector` (`line 1286`, `fields: ['id']`) (#14399) — still pay for `LEFT JOIN entity_indexes` on every query. Meanwhile, `search-indexer.ts` record reads that pass `includeCustomFields: true` (`indexRecordById` at `line 604`, `indexRecordsBatch` at `line 685`, `reindexEntity` at `line 807`, which add every resolved CF key at `engine.ts:1819–1825`) take Path B1 on organization-scoped tables, legacy on org-less tables, and Path A only when no resolved custom-field keys exist.
5. **Scaling cliff at 500k+:** At `500k` products (`2×` Tier L), per-query disk spills reach `~200–300 MB`, saturating disk I/O under modest concurrency.

---

## Proposed Solution

Inside `HybridQueryEngine.queryCore` (`packages/core/src/modules/query_index/lib/engine.ts`, `!requiresPlaintextSort` branch at lines `2100–2127`), classify every standard data query into one of three mutually exclusive SQL shapes:

```ts
const hasCfSelect = selectFields.some((field) => field.startsWith('cf:'))
const canDeferEntityIndexes =
  cfSortKeys.length === 0
  && !needsIndexRowset
  && preparedCfSources.length === 0
```

1. **Path A — Projection Pruning (`canDeferEntityIndexes && !hasCfSelect`):**
   - Build `dataBuilder` from `applyCountShape(dataRoot)` instead of `applyQueryShape(dataRoot)`.
   - Apply `applySelection(dataBuilder)`, optional `inlineCount.countQuery.as(LIST_COUNT_ALIAS)`, `applySort(dataBuilder)`, and `.limit(pageSize).offset((page - 1) * pageSize)`.
   - Zero `entity_indexes` join anywhere in the query. Works transparently with `readIds`, `rowsOnly`, `inlineListCount`, `preferredIdOrder`, `validatedPreferredSearchOrder`, `joinFilters`, `groupedJoinFilters`, `accent_search`, and `rowAccess`. On org-less tables (`hasOrganizationColumn === false`), omitting the unpinned join also intentionally eliminates pre-existing duplicate rows when multiple org-scoped `entity_indexes` rows exist for the same record (see Mandatory Invariants).

2. **Path B1 — Deferred Join / Late Materialization (`canDeferEntityIndexes && hasCfSelect && hasOrganizationColumn && columns.has('id') && !columns.has(DEFERRED_PAGE_ORDER_ALIAS)`):**
   - **Inner page subquery (`__om_page`):** Build from `applyCountShape(dataRoot)` (which attaches only `WHERE` clauses, no `SELECT` columns), project only the required base columns (`selectFields` excluding `cf:*`) plus mandatory join keys (`id`, `organization_id`, and `tenant_id` when `hasTenantColumn`) via the existing `applySelection(q, fieldsOverride?)` helper (`engine.ts:1833–1848`), then apply `applySort` and `.limit(pageSize).offset((page - 1) * pageSize)`.
   - **Order-preserving numbering layer (`b`):** Wrap `__om_page` with `SELECT __om_page.*, row_number() OVER () AS __om_page_ord FROM (<innerPage>) AS __om_page` and alias the wrapped subquery as `b`. Because PostgreSQL treats both `LIMIT`/`OFFSET` (inner) and `WindowAgg` (middle) as subquery pull-up barriers, `__om_page_ord` assigns `1..N` in the exact `ORDER BY` order of the bounded page without duplicating arbitrary sort expressions (`COALESCE` fallbacks, `preferredIdOrder`, `preferredSearchOrder`).
   - **Outer hydration query:** `db.selectFrom(numberedPage.as('b') as any)` → reuse `applyEntityIndexesJoin(outerBuilder)` verbatim → reuse `applySelection(outerBuilder)` verbatim (projecting only `selectFields`, so neither `__om_page_ord` nor non-requested join keys leak into output rows) → attach `inlineCount.countQuery.as(LIST_COUNT_ALIAS)` in the outer `SELECT` → `.orderBy(qualify(DEFERRED_PAGE_ORDER_ALIAS), SortDir.Asc)`.

3. **Legacy Fallback (`!canDeferEntityIndexes || (hasCfSelect && (!hasOrganizationColumn || !columns.has('id') || columns.has(DEFERRED_PAGE_ORDER_ALIAS)))`):**
   - Preserve the existing `applyQueryShape(dataRoot)` pipeline untouched for all queries with `cfSortKeys.length > 0`, `needsIndexRowset === true` (`cf:*` filters, non-base doc filters, `$or` groups containing doc/cf members, non-base search-token sources, `inner`-typed `customFieldSources`), `preparedCfSources.length > 0`, org-less tables (`!hasOrganizationColumn`) when `cf:*` is projected, tables lacking an `id` column, or base tables colliding with `__om_page_ord`.

### Design Decisions

| Decision | Rationale |
|----------|-----------|
| **Option B1 (single SQL query with `LIMIT` + `row_number() OVER ()`)** over Option B2 (two-query hydration) | Preserves 1 DB round-trip and 1 connection-pool checkout per list request, avoids `WHERE id IN (...)` parameter binding and JS re-ordering overhead, and reuses `applyCountShape`, `applyEntityIndexesJoin`, `applySelection`, and `applySort` verbatim. Verified clean in Kysely: `engine.ts` already defines `type AnyBuilder = any` (`line 427`), uses `db.selectFrom(subquery.as('om_count_probe') as any)` (`line 1920`), and selects all inner columns via `.selectAll(DEFERRED_PAGE_ALIAS as any)`. Contingency: Option B2 is only reconsidered if a future Kysely upgrade breaks subquery `selectFrom(...)` compilation. |
| **3-layer nesting (`inner LIMIT` → `row_number() OVER ()` → `outer LEFT JOIN ei`)** instead of placing `row_number()` inside the `LIMIT` subquery | In SQL/PostgreSQL, window functions in `SELECT` execute **before** `ORDER BY` and `LIMIT`. Putting `row_number() OVER ()` inside the `LIMIT` subquery would number rows in table-scan order (wrong order!) and defeat top-N heapsort / ordered index scan. Placing `row_number() OVER ()` directly over the `LIMIT`-fenced subquery runs `WindowAgg` on at most `pageSize` (20–50) rows in exact sorted order, and simultaneously acts as a second optimization barrier preventing PostgreSQL from pulling the subquery into the outer `LEFT JOIN`. |
| **Gate v1 on `preparedCfSources.length === 0`** (keep `preparedCfSources.length > 0` on legacy `applyQueryShape`) | Eliminates any risk of row-multiplicity or multi-alias join regressions on `customFieldSources` (`customers` person/company profile joins — the only monorepo callers passing `customFieldSources`). Unlocks 100% of `catalog`, `sales`, `wms`, `readIds`, and `search-indexer` gains immediately. |
| **Place `inlineListCount` (`__om_list_count`) in the OUTER `SELECT`** | `inlineCount.countQuery` is an uncorrelated scalar subquery (`InitPlan`). Placing it in the outer `SELECT` keeps it completely out of the pre-`LIMIT` sort tuple width while preserving the exact empty-page fallback (`takeListCount(itemsRaw) ?? await inlineCount.run()` at `engine.ts:2125`). |
| **Project only `selectFields` in outer `SELECT`; never project `__om_page_ord`** | PostgreSQL supports `ORDER BY b.__om_page_ord ASC` without including `__om_page_ord` in the outer `SELECT` list (no `DISTINCT` is present), so internal ordering and join-key columns (`id`, `organization_id`, `tenant_id` when omitted from narrow `opts.fields`) never appear in returned rows and require no post-query JS stripping beyond the existing `injectsTenantIdForDecrypt` hook (`line 2129`). |
| **Additive `dataShape` telemetry field (`'pruned' \| 'deferred' \| 'legacy'`)** | Mirrors `{ optimized: canOptimizeCount }` on `query:sql:count` (`line 1931`), giving operators and perf benchmarks direct visibility into which SQL shape ran without altering any public API. |

### Alternatives Considered

| Alternative | Why Rejected |
|-------------|--------------|
| **Option B2 (two-query hydration by `pageIds`)** | Adds a second SQL round-trip and extra connection-pool checkout on every CF-projecting list query (`catalog/L` `products_list` runs on every page load). Kysely `selectFrom(subquery.as('b') as any)` is already proven at `engine.ts:1920`, so the fallback trigger does not apply. |
| **Re-evaluating `applySort` in the outer query instead of `row_number() OVER ()`** | Breaks or complicates `preferredIdOrder` (which joins `unnest(...) WITH ORDINALITY`), `validatedPreferredSearchOrder` (which can reference unselected columns), and sorts on base columns omitted from narrow `opts.fields` — all of which would otherwise have to be projected through the inner query or re-joined in the outer query. |
| **Deferring `LEFT`-typed `preparedCfSources` in v1** | Requires proving `1:0..1` cardinality for every caller-supplied `customFieldSources` join (third-party modules can supply arbitrary `customFieldSources`) and duplicating multi-alias `applyCustomFieldSourceJoins` column projection requirements. Deferred to v2 only if profiling shows a `customFieldSources` list spilling to disk. |
| **Placing `inlineListCount` inside the inner `LIMIT` subquery** | Evaluates/carries the extra scalar column through the inner query projection and `WindowAgg` needlessly; offers zero advantage over the outer `SELECT` because the scalar subquery is uncorrelated (`InitPlan`) either way. |
| **`LEFT JOIN LATERAL` per row** | More complex SQL generation in Kysely, cannot reuse `applyEntityIndexesJoin` verbatim, and yields no better PostgreSQL plan than `Nested Loop Left Join` over a 20–50 row materialized/fenced input. |

---

## User Stories / Use Cases

- **Storefront / Backoffice Operator (Catalog Tier L, 250k–500k+ products)** wants product and price list endpoints (`GET /api/catalog/products`, `GET /api/catalog/prices`) sorted by `title`, `created_at`, or `id` to execute in tens of milliseconds with zero temp-file disk spills so concurrent users do not saturate PostgreSQL I/O.
- **Platform Maintainer** wants companion composite sort/filter indexes (#14358 / PR #14360) to be chosen by PostgreSQL for ordered `LIMIT 20/50` list scans without altering any module's CRUD route or `QueryEngine` call site.
- **Search Indexer / Export Continuation (`readIds`, `search-indexer.ts`, #14399)** wants zero-`cf:*` reads (`readIds`, `reindexEntityToFulltext` at `line 1028`, `reindexEntityToVector` id-only enqueue at `line 1286`, and `includeCustomFields: true` reads when an entity has no resolved CF keys) to take Path A and omit `LEFT JOIN entity_indexes` completely, while `includeCustomFields: true` reads with resolved custom fields (`indexRecordById` `604`, `indexRecordsBatch` `685`, `reindexEntity` `807`) take Path B1 on organization-scoped tables (staying on legacy for org-less tables).
- **Module Developer (all modules)** wants `HybridQueryEngine.query()` to preserve identical ordering, filtering, custom-field projection, decryption, row/field access, `inlineListCount`, and soft-delete semantics across `catalog`, `customers`, `sales`, `wms`, and third-party modules (while eliminating spurious duplicate rows on org-less tables under Path A).

---

## Architecture

### Decision Flow

```mermaid
flowchart TD
    Start["HybridQueryEngine.queryCore (!requiresPlaintextSort)"] --> Gate{"cfSortKeys.length === 0<br/>AND !needsIndexRowset<br/>AND preparedCfSources.length === 0?"}
    Gate -- No --> Legacy["Legacy Path (dataShape: 'legacy')<br/>applyQueryShape -> applySelection -> inlineCount -> applySort -> LIMIT/OFFSET"]
    Gate -- Yes --> CfCheck{"selectFields has any 'cf:*'?"}
    CfCheck -- No --> PathA["Path A: Projection Pruning (dataShape: 'pruned')<br/>applyCountShape -> applySelection -> inlineCount -> applySort -> LIMIT/OFFSET<br/>(zero entity_indexes join)"]
    CfCheck -- Yes --> IdCheck{"hasOrganizationColumn<br/>AND columns.has('id')<br/>AND !columns.has('__om_page_ord')?"}
    IdCheck -- No --> Legacy
    IdCheck -- Yes --> PathB1["Path B1: Deferred Join (dataShape: 'deferred')<br/>1. Inner (__om_page): applyCountShape -> base+join-key cols -> applySort -> LIMIT/OFFSET<br/>2. Middle (b): SELECT __om_page.*, row_number() OVER () AS __om_page_ord<br/>3. Outer: LEFT JOIN entity_indexes AS ei -> applySelection(selectFields)<br/>   -> outer inlineCount -> ORDER BY b.__om_page_ord ASC"]
    Legacy --> Exec["Execute (with readIds hook if eligible)<br/>-> takeListCount / empty-page fallback<br/>-> decryptRow -> strip injected tenant_id"]
    PathA --> Exec
    PathB1 --> Exec
```

### Exact SQL Shapes & Kysely Construction

Constants (internal to `packages/core/src/modules/query_index/lib/engine.ts`, matching `LIST_COUNT_ALIAS = '__om_list_count'` in `packages/shared/src/lib/query/count-cap.ts`):

```ts
const DEFERRED_PAGE_ALIAS = '__om_page'
const DEFERRED_PAGE_ORDER_ALIAS = '__om_page_ord'
```

#### Path A — Projection Pruning (`dataShape = 'pruned'`)

Kysely construction:
```ts
let dataBuilder = await applyCountShape(dataRoot)
dataBuilder = applySelection(dataBuilder)
if (inlineCount) dataBuilder = dataBuilder.select(inlineCount.countQuery.as(LIST_COUNT_ALIAS))
dataBuilder = applySort(dataBuilder)
dataBuilder = dataBuilder.limit(pageSize).offset((page - 1) * pageSize)
```

Compiled PostgreSQL SQL (example: `catalog_products`, no `cf:*` in `selectFields`):
```sql
SELECT
  "b"."id" AS "id",
  "b"."title" AS "title",
  (SELECT count(*) FROM (SELECT 1 AS "one" FROM "catalog_products" AS "b" WHERE ... LIMIT $4) AS "om_count_probe") AS "__om_list_count"
FROM "catalog_products" AS "b"
WHERE "b"."organization_id" = $1
  AND "b"."tenant_id" = $2
  AND "b"."deleted_at" IS NULL
ORDER BY "b"."title" ASC, "b"."id" ASC
LIMIT $5 OFFSET $6
```

#### Path B1 — Deferred Join (`dataShape = 'deferred'`)

Kysely construction:
```ts
const innerFieldSet = new Set<string>(
  selectFields.filter((field) => !field.startsWith('cf:') && columns.has(field)),
)
innerFieldSet.add('id')
if (hasOrganizationColumn) innerFieldSet.add('organization_id')
if (hasTenantColumn) innerFieldSet.add('tenant_id')

let innerPage = await applyCountShape(dataRoot)
innerPage = applySelection(innerPage, Array.from(innerFieldSet))
innerPage = applySort(innerPage)
innerPage = innerPage.limit(pageSize).offset((page - 1) * pageSize)

const numberedPage = db
  .selectFrom(innerPage.as(DEFERRED_PAGE_ALIAS) as any)
  .selectAll(DEFERRED_PAGE_ALIAS as any)
  .select(sql<number>`row_number() over ()`.as(DEFERRED_PAGE_ORDER_ALIAS))

let dataBuilder: AnyBuilder = db.selectFrom(numberedPage.as('b') as any)
dataBuilder = applyEntityIndexesJoin(dataBuilder)
dataBuilder = applySelection(dataBuilder)
if (inlineCount) dataBuilder = dataBuilder.select(inlineCount.countQuery.as(LIST_COUNT_ALIAS))
dataBuilder = dataBuilder.orderBy(qualify(DEFERRED_PAGE_ORDER_ALIAS), SortDir.Asc)
```

> **Selection-parity invariant:** `applyCountShape(q)` (`engine.ts:1754–1811`) adds only `WHERE` predicates and never calls `.select(...)`. The existing `applySelection(q, fieldsOverride?)` helper (`engine.ts:1833–1848`) already accepts an optional `fieldsOverride` parameter and projects **exclusively** `cf:*` expressions (`buildCfJsonExprSql`) and base columns where `columns.has(fieldName)` is true (silently ignoring any other string). Therefore every non-`cf:` field selected by the outer `applySelection(dataBuilder)` is guaranteed to exist in `innerFieldSet` on `b`.

Compiled PostgreSQL SQL (example: `catalog_products`, `selectFields = ['id', 'title', 'cf:color']`, `inlineListCount: true`; `applySelection` aliases each `cf:<key>` via `sanitize()` at `engine.ts:1839, 4183` so result keys are `cf_<key>`, and `jsonbSqlAlias` at `engine.ts:2416–2422` emits `coalesce` unless `readsPrefixedOnly` applies):
```sql
SELECT
  "b"."id" AS "id",
  "b"."title" AS "title",
  coalesce("ei"."doc" -> 'cf:color', "ei"."doc" -> 'color') AS "cf_color",
  (SELECT count(*) FROM (SELECT 1 AS "one" FROM "catalog_products" AS "b" WHERE ... LIMIT $7) AS "om_count_probe") AS "__om_list_count"
FROM (
  SELECT "__om_page".*, row_number() OVER () AS "__om_page_ord"
  FROM (
    SELECT
      "b"."id" AS "id",
      "b"."title" AS "title",
      "b"."organization_id" AS "organization_id",
      "b"."tenant_id" AS "tenant_id"
    FROM "catalog_products" AS "b"
    WHERE "b"."organization_id" = $1
      AND "b"."tenant_id" = $2
      AND "b"."deleted_at" IS NULL
    ORDER BY "b"."title" ASC, "b"."id" ASC
    LIMIT $3 OFFSET $4
  ) AS "__om_page"
) AS "b"
LEFT JOIN "entity_indexes" AS "ei"
  ON "ei"."entity_type" = $5
 AND "ei"."entity_id" = ("b"."id"::text)
 AND "ei"."organization_id" = "b"."organization_id"
 AND "ei"."organization_id" IS NOT NULL
 AND "ei"."tenant_id" = "b"."tenant_id"
 AND "ei"."tenant_id" IS NOT NULL
 AND "ei"."deleted_at" IS NULL
ORDER BY "b"."__om_page_ord" ASC
```

### Mandatory Invariants & Edge-Case Verification

| Invariant / Case | Behavior Under Path A & Path B1 |
|------------------|----------------------------------|
| **`entity_indexes` `1:0..1` cardinality & org-less tables** | When `hasOrganizationColumn === true`, the non-partial unique constraint `entity_indexes_type_entity_org_coalesced_unique (entity_type, entity_id, organization_id_coalesced)` (`packages/core/src/modules/query_index/data/entities.ts:41–44`) guarantees `1:0..1` join cardinality because `applyEntityIndexesJoin` pins all 3 unique columns (`entity_type`, `entity_id`, `organization_id` with `IS NOT NULL`). When `hasOrganizationColumn === false` (e.g., `auth:role`, `directory:organization`), `applyEntityIndexesJoin` does not constrain `ei.organization_id`, and org-scoped reindexing (`reindexer.ts:557–563`, `batch.ts:397–402`, `api/reindex.ts`, `scheduleAutoReindex`) can write multiple `entity_indexes` rows per record across distinct `organization_id` values (`directory:organization` also writes `organization_id = id`), making the join `1:N`. Therefore **Path B1 requires `hasOrganizationColumn === true`** so `cf:*`-projecting queries on org-less tables fall back to legacy `applyQueryShape` and never return `> pageSize` rows. **Path A** remains enabled for org-less tables when `!hasCfSelect`, intentionally removing duplicate rows caused by those extra index entries (fixing the reindexer itself is tracked as a separate follow-up issue). |
| **Narrow `opts.fields` (e.g. `['title', 'cf:color']` or `['cf:color']`)** | `innerFieldSet` always adds `id`, `organization_id` (if `hasOrganizationColumn`), and `tenant_id` (if `hasTenantColumn`) so inner `SELECT` is never empty and outer `applyEntityIndexesJoin` always has its join keys. Outer `applySelection(dataBuilder)` projects only `selectFields`, so extra join keys and `__om_page_ord` never leak into returned items. |
| **Decryption (`decryptRow` & `injectsTenantIdForDecrypt`)** | `injectsTenantIdForDecrypt` (`engine.ts:1390–1396`) adds `tenant_id` to `selectFieldSet` (`line 1818`), so outer `applySelection` projects `tenant_id` for `decryptRow`, and `lines 2129–2131` strip it before returning — identical to legacy `applyQueryShape`. |
| **`withDeleted` / soft deletes** | `applyBaseScope` inside `applyCountShape` filters `b.deleted_at IS NULL` when `!opts.withDeleted`. Outer `applyEntityIndexesJoin` filters `ei.deleted_at IS NULL` when `!opts.withDeleted`. When `withDeleted: true`, both omit the `deleted_at` filter; uniqueness still holds because `entity_indexes_type_entity_org_coalesced_unique` is non-partial. |
| **Multi-org scoping (`organizationIds`, `orgScope`, `b.organization_id IS NULL`)** | `applyBaseScope` filters `b.organization_id` inside `applyCountShape`. Outer `applyEntityIndexesJoin` requires `ei.organization_id = b.organization_id AND ei.organization_id IS NOT NULL`, so rows with `b.organization_id IS NULL` produce `NULL` for `cf:*` identically to legacy `applyQueryShape`. |
| **`preferredIdOrder` & `validatedPreferredSearchOrder`** | Both execute inside `innerPage` via `applySort` against real `${baseTable} AS b` before `LIMIT`/`OFFSET`, and `__om_page_ord` preserves their exact order across the outer `LEFT JOIN entity_indexes`. |
| **`joinFilters`, `groupedJoinFilters` & `accent_search`** | `applyCountShape` already applies `applyJoinFilters`, `groupedJoinPredicates` (via correlated `EXISTS` semi-joins, `engine.ts:1768, 1797–1809`), and `accent_search` predicates (`engine.ts:1757–1761`) directly against base table `b` with zero row multiplication — identical on both Path A and Path B1. |
| **`inlineListCount` & empty pages** | Outer `SELECT` attaches `inlineCount.countQuery.as(LIST_COUNT_ALIAS)`. When `itemsRaw.length > 0`, `takeListCount(itemsRaw)` extracts and deletes `__om_list_count`. When `itemsRaw.length === 0` (empty table or `offset >= total`), `takeListCount([])` returns `undefined` and `await inlineCount.run()` executes as fallback (`engine.ts:2125`). |
| **`readIds` & `rowsOnly`** | `readIds` only activates when `requestedFields?.length === 1 && requestedFields[0] === 'id'` (`engine.ts:2115`), which guarantees `!hasCfSelect` → takes Path A (flat `SelectQueryBuilder`, zero `entity_indexes` join), remaining a valid `OperationNodeSource` for `scoped-id-read-batch.ts:114`. |
| **`requiresPlaintextSort`** | Untouched (`engine.ts:2015–2099`); Phase 1 already switches on `cfSortKeys.length > 0 ? applyQueryShape : applyCountShape`. |
| **Tenant/row/field access (`rootAccessPredicate`, `authorizedCustomFields`)** | `rootAccessPredicate` runs in `applyBaseScope` inside `applyCountShape`; `authorizedCustomFields` is enforced inside `applySelection` → `buildCfJsonExprSql` on the outer query — identical to legacy `applyQueryShape`. |
| **Commands & Events** | N/A — read-only SQL query-plan optimization; introduces no commands, mutations, or events. |

### Observability

- Emit `dataShape: 'pruned' | 'deferred' | 'legacy'` in `this.debug('query:sql:data', { ..., dataShape })` (`engine.ts:2110`) and `this.captureSqlTiming('query:sql:data', entity, ..., { page, pageSize, dataShape }, profiler)` (`engine.ts:2123`).

---

## Data Models

No new entities, columns, tables, or database migrations are introduced.

**Existing schema invariants relied upon:**
- `entity_indexes` (`packages/core/src/modules/query_index/data/entities.ts:41–44`):
  - Unique constraint `entity_indexes_type_entity_org_coalesced_unique` on `(entity_type, entity_id, organization_id_coalesced)` guarantees `1:0..1` join cardinality for organization-scoped entities (`hasOrganizationColumn === true`), where `applyEntityIndexesJoin` pins `organization_id` (`IS NOT NULL`).
  - Existing lookup indexes (`entity_indexes_type_entity_org_coalesced_unique`, `entity_indexes_entity_idx`, `entity_indexes_type_tenant_org_active_idx`, plus partial customer doc indexes) serve the outer `20–50` row `Nested Loop Left Join` via index probes.
- Companion base-table composite indexes (tracked in #14358 / PR #14360 on `catalog_products` and `catalog_product_variant_prices`): unlocked for ordered `LIMIT` index scans once `LEFT JOIN entity_indexes` is removed from beneath `LIMIT`.

---

## API Contracts

No HTTP routes, OpenAPI schemas, request parameters, or response payloads change.

- `QueryEngine.query<T>(entity, opts)` and `QueryOptions` / `QueryResult<T>` (`@open-mercato/shared/lib/query/types`) remain **100% unchanged**.
- Response shapes, row ordering for sorted queries (unsorted queries emit no `ORDER BY` in `applySort` and remain set-equivalent), `total`, `meta.listCountCapWarning`, `meta.partialIndexWarning`, `meta.ciphertextSearchWarnings`, and decrypted field values remain byte-for-byte equivalent to legacy `applyQueryShape` for all organization-scoped entities (`hasOrganizationColumn === true`) and all legacy-fallback queries.
- **Explicit behavior improvement on org-less tables (`hasOrganizationColumn === false`) under Path A (`!hasCfSelect`):** omitting `LEFT JOIN entity_indexes` removes pre-existing duplicate rows previously emitted when an org-less table had multiple org-scoped `entity_indexes` rows for the same record, returning each base record once (consistent with `COUNT` and `pageSize`). Queries projecting `cf:*` on org-less tables stay on legacy `applyQueryShape`.

---

## Internationalization (i18n)

N/A — Internal SQL query planner optimization in `HybridQueryEngine`; adds no user-facing strings or error messages.

---

## UI/UX

N/A — No frontend, portal, or backoffice UI components, pages, or routes are touched. (Frontend Architecture Contract and Design System rules are therefore N/A.)

---

## Configuration

No new environment variables or runtime configuration flags are introduced.

Existing knobs continue to work unchanged:
- `OM_LIST_COUNT_CAP` (`packages/shared/src/lib/query/count-cap.ts`): governs `inlineCount` cap on all three shapes.
- `OM_QUERY_INDEX_DEBUG` (`engine.ts:416`, or `LOG_VERBOSITY`/`LOG_LEVEL` set to `debug`/`trace`/`silly`) **and** `QUERY_ENGINE_DEBUG_SQL=true` (`engine.ts:4397`): both are required to log `query:sql:data` compiled SQL and the additive `dataShape` tag (`pruned` / `deferred` / `legacy`).
- `OM_PROFILE` (`packages/shared/src/lib/profiler/index.ts:345`): enables `[qe:profile]` spans carrying the additive `dataShape` metadata on `query:sql:data`.

---

## Migration & Backward Compatibility

Reviewed against `BACKWARD_COMPATIBILITY.md` (all 14 contract-surface categories):

- **Database schema / migrations:** None. Zero downtime, instant rollback via revert.
- **Public types, import paths, DI keys, API routes, events, ACL, CLI, generated files:** Zero changes.
- **Behavioral compatibility:** Strictly preserves ordering, filtering, tenant/org scoping, row/field access, decryption, soft-delete visibility, `inlineListCount`, `rowsOnly`, `readIds`, and `requiresPlaintextSort` across all organization-scoped entities and legacy-fallback paths. On org-less tables (`hasOrganizationColumn === false`) when `!hasCfSelect` (Path A), intentionally fixes the legacy duplicate-row bug caused by multiple org-scoped `entity_indexes` rows (see API Contracts and Mandatory Invariants).
- **Upgrade notes:** Not required (no deprecated, changed, or removed public contract surface).

---

## Implementation Plan

### Phase 1: Core `HybridQueryEngine` Path A & Path B1 Routing, Unit Tests & Docs

- **Depends on:** None.
- **Exit gate:** `yarn workspace @open-mercato/core test -- packages/core/src/modules/query_index` passes with zero regressions, and docs/stale test comments are updated.

1. **Add internal aliases & routing helper in `packages/core/src/modules/query_index/lib/engine.ts`:**
   - Declare module-private constants `DEFERRED_PAGE_ALIAS = '__om_page'` and `DEFERRED_PAGE_ORDER_ALIAS = '__om_page_ord'`.
   - In `queryCore` (`!requiresPlaintextSort` branch, `lines 2100–2127`), compute `hasCfSelect`, `canDeferEntityIndexes`, and `dataShape` (`'pruned' | 'deferred' | 'legacy'`), gating Path B1 additionally on `hasOrganizationColumn && columns.has('id') && !columns.has(DEFERRED_PAGE_ORDER_ALIAS)`.
   - Implement Path A (`applyCountShape` + `applySelection` + optional `inlineCount` + `applySort` + `limit/offset`), Path B1 (`innerPage` via `applyCountShape` + existing `applySelection(innerPage, Array.from(innerFieldSet))` → `numberedPage` with `.selectAll(DEFERRED_PAGE_ALIAS as any)` and `row_number() OVER ()` → outer `db.selectFrom(numberedPage.as('b') as any)` + `applyEntityIndexesJoin` + `applySelection` + optional outer `inlineCount` + `orderBy(qualify(DEFERRED_PAGE_ORDER_ALIAS), SortDir.Asc)`), and Legacy fallback (`applyQueryShape`).
   - Include `dataShape` in `query:sql:data` debug logs and `captureSqlTiming` metadata.
2. **Update Kysely test double, unit tests & stale comment in `packages/core/src/modules/query_index/__tests__/`:**
   - Teach `createFakeKysely` in `hybrid-engine.test.ts` to unwrap subquery chains passed to `selectFrom(subquery.as('b'))` (recording parent/child chain links, resolving `config.rows[baseTable]`, and using numeric comparison if simulating `__om_page_ord` ordering).
   - Update existing unit-test assertions that assumed flat `applyQueryShape` / `left join "entity_indexes"` on eligible non-CF or CF-projection-only queries — specifically the affected `hybrid-engine.test.ts` cases and the three non-CF data-query selectors in `hybrid-engine-accent-search.test.ts` (`lines 61, 96, 152`, which should match the Path A data statement and assert `not.toContain('entity_indexes')`).
   - Update the stale comment at `large-in-filter.pg.test.ts:50` ("left-joins `entity_indexes` unconditionally") to reflect Path A/B1/legacy routing.
   - Add targeted unit tests asserting:
     - Path A omits `LEFT JOIN entity_indexes` completely (including `readIds` single-`id` path and org-less tables with `!hasCfSelect`).
     - Path B1 produces inner `applyCountShape` + `LIMIT`/`OFFSET` (no `entity_indexes` join), middle `row_number() OVER ()`, and outer `LEFT JOIN entity_indexes AS ei` + outer `inlineCount` + `ORDER BY b.__om_page_ord ASC`.
     - Narrow `opts.fields` (`['cf:priority']`, `['title', 'cf:priority']`) injects `id` / `organization_id` / `tenant_id` into inner `SELECT` only, never outer `SELECT`.
     - Fallback to `legacy` (`applyQueryShape`) whenever `cfSortKeys.length > 0`, `cf:*` filter, non-base doc filter, `$or` with doc/cf member, `preparedCfSources.length > 0`, non-base search-token source, or `hasCfSelect && !hasOrganizationColumn`.
3. **Update public docs in `apps/docs/docs/framework/database/hybrid-query-engine.mdx`:**
   - Update line 49 to describe the three standard data-query shapes (Path A pruned without `entity_indexes`, Path B1 deferred join for org-scoped `cf:*` projections, and legacy fallback).
   - Update Observability (line 120) to document the `dataShape` (`pruned` / `deferred` / `legacy`) metadata field on `query:sql:data`.

### Phase 2: PostgreSQL Parity & `EXPLAIN (ANALYZE, BUFFERS)` Integration Suite

- **Depends on:** Phase 1.
- **Exit gate:** `OM_PG_INTEGRATION=1 yarn workspace @open-mercato/core test -- packages/core/src/modules/query_index/__tests__/deferred-entity-indexes-join.pg.test.ts` passes all parity and `EXPLAIN` assertions.

1. **Create `packages/core/src/modules/query_index/__tests__/deferred-entity-indexes-join.pg.test.ts`** (gated on `OM_PG_INTEGRATION === '1'` via `testcontainers`, following `encrypted-sort-candidates.pg.test.ts`):
   - **Parity matrix** (asserting identical `items` and `total` against an explicit reference query shaped like legacy `applyQueryShape` — comparing exact row order for sorted queries and comparing unsorted cases as sets):
     - Base single-column & multi-column sorts (`ASC`/`DESC`, tie-break on `id`, `fallbackFields` `COALESCE`), plus an unsorted case compared as a set.
     - Path A (zero `cf:*` projection) and `readIds` batching.
     - Path B1 (`cf:*` projection only, mixed base + `cf:*`, missing `entity_indexes` rows returning `null` for `cf:*`).
     - Fallback cases: `cf:*` filter, `cf:*` sort (text & numeric), non-base doc filter, `$or` with doc/cf member, `preparedCfSources.length > 0` (`LEFT` and `INNER` profile joins).
     - `preferredIdOrder` (including IDs absent from `preferredIdOrder` sorting `NULLS LAST`, tie-break by `id`) and `validatedPreferredSearchOrder`.
     - `inlineListCount` on non-empty page, last partial page, and empty out-of-range page (verifying fallback `inlineCount.run()`).
     - Encrypted base fields + encrypted `cf:*` fields with narrow `opts.fields` (verifying `injectsTenantIdForDecrypt` hydration and stripping).
     - Soft-deleted rows (`withDeleted: false` and `withDeleted: true`, plus soft-deleted `ei` row on live base row).
     - Multi-org scoping (`organizationIds`, rows with `organization_id IS NULL`) and cross-tenant isolation.
     - Org-less table (`hasOrganizationColumn === false`, e.g. `auth:role`-shaped table with `tenant_id` and no `organization_id`) reindexed under two distinct organizations plus `NULL` org (creating multiple `entity_indexes` rows per record): assert Path A (`!hasCfSelect`) returns deduplicated base rows (`<= pageSize`, one row per base record, `dataShape: 'pruned'`), and `cf:*`-projected queries stay on `legacy` (`dataShape: 'legacy'`, returning `<= pageSize` rows and never exceeding `pageSize`).
   - **Live `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)` assertion:**
     - Seed a realistic `catalog_products`-shaped table + `entity_indexes` table (with composite sort index matching #14358 and low `work_mem`, e.g. `1MB` for deterministic spill testing) and assert on both Path A and Path B1 (`ORDER BY title, id LIMIT 20`):
       1. No `entity_indexes` scan/join node appears anywhere beneath the inner `Limit` node in the JSON plan tree.
       2. `Temp Written Blocks` (`temp_blks_written`) equals `0` across all plan nodes (and no `Sort` node uses `external merge`).
       3. Any `Sort` node **beneath `Limit`** (when not elided by an ordered `Index Scan`) uses `top-N heapsort`; on Path B1, the outer `Sort` on `b.__om_page_ord` (above `Limit` / `LEFT JOIN`) runs in-memory (`quicksort`, `Actual Rows <= pageSize`, `Temp Written Blocks === 0`).

### Phase 3: Cross-Suite Verification & Benchmark Check

- **Depends on:** Phase 1 and Phase 2.
- **Exit gate:** `yarn workspace @open-mercato/core build` and scoped typecheck pass (PR merge gate); perf-lab benchmark check is logged on #14404 (non-blocking for PR merge).

1. **Pre-merge package verification (blocking for PR merge, after Phase 1 & Phase 2 exit gates pass):**
   - `yarn workspace @open-mercato/core build` and scoped typecheck.
2. **External perf-lab benchmark check (non-blocking for PR merge; run by perf/benchmark maintainer in the perf-lab harness paired with #14358 / PR #14360 and logged on #14404):**
   - `catalog/L` (`baseline` + `step`): pass criteria = `0 B` temp-file spill (`temp_blks_written = 0`) on `products_list` & `catalog_product_variant_prices`, and ≥50% `products_list` p95 latency reduction vs the perf-lab baseline-run p95 (for reference, single-query `EXPLAIN` time dropped from `474.87 ms` to `78.61 ms` in Problem Statement §2).
   - Non-regression check on `crm/M`, `sales/M`, and `wms/M`: pass criteria = no p95 latency regression beyond `<= +5%` noise band.

### File Manifest

| File | Action | Purpose |
|------|--------|---------|
| `packages/core/src/modules/query_index/lib/engine.ts` | Modify | Add Path A (pruned) and Path B1 (deferred single-query) routing in `HybridQueryEngine.queryCore` + `dataShape` debug/profiler tag |
| `packages/core/src/modules/query_index/__tests__/hybrid-engine.test.ts` | Modify | Support subquery `selectFrom` in `createFakeKysely`; add unit assertions for Path A, Path B1, narrow fields, and fallback triggers |
| `packages/core/src/modules/query_index/__tests__/hybrid-engine-accent-search.test.ts` | Modify | Update three non-CF data-query selectors that previously matched `left join "entity_indexes"` to match Path A (`pruned`) |
| `packages/core/src/modules/query_index/__tests__/large-in-filter.pg.test.ts` | Modify | Update stale unconditional-join comment at line 50 |
| `packages/core/src/modules/query_index/__tests__/deferred-entity-indexes-join.pg.test.ts` | Create | Live PostgreSQL parity matrix (including org-less multi-org reindex case) + `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)` plan & zero-spill assertions |
| `apps/docs/docs/framework/database/hybrid-query-engine.mdx` | Modify | Update data-query routing description (line 49) for Path A/B1/legacy and document `dataShape` under Observability (line 120) |

---

## Risks & Impact Review

### Data Integrity Failures
- **Read-only scope:** No writes, transactions, or mutations are modified. Primary data-integrity risks are **incorrect result rows** (duplicate rows if outer `LEFT JOIN` were ever `1:N`, dropped rows, wrong sort order, or missing decrypted fields).
- **Mitigation:** `entity_indexes_type_entity_org_coalesced_unique` enforces `1:0..1` for organization-scoped tables (`hasOrganizationColumn === true`); Path B1 is gated on `hasOrganizationColumn` so org-less tables with multiple org-scoped index rows never multiply rows past `LIMIT`; `row_number() OVER ()` on the `LIMIT`-fenced page preserves exact sort order; `innerFieldSet` guarantees all join/decrypt keys; PG parity tests verify equivalence across every query mode.

### Cascading Failures & Side Effects
- **Blast radius:** `HybridQueryEngine` is shared by every module's list endpoints (`catalog`, `customers`, `sales`, `wms`, `search`, etc.). A SQL compilation error or missing column alias would cause HTTP 500 across affected list endpoints.
- **No events/subscribers changed:** Zero event loops or side-effect risks.

### Tenant & Data Isolation Risks
- **Isolation boundary:** Tenant (`tenant_id`), organization (`organization_id`), soft-delete (`deleted_at IS NULL`), and row-access (`rootAccessPredicate`) filters all remain in `applyBaseScope` inside `applyCountShape` (inner query), AND `applyEntityIndexesJoin` still pins `ei.tenant_id = b.tenant_id`, `ei.organization_id = b.organization_id`, and `ei.deleted_at IS NULL` on the outer join.
- **No shared caches or cross-tenant state** introduced.

### Migration & Deployment Risks
- Zero schema/migration changes; zero downtime; clean atomic revert if any production regression is observed.

### Operational Risks
- **Detection:** `dataShape` tag in `query:sql:data` profiler/debug logs + PostgreSQL `pg_stat_statements` / `temp_blks_written` metrics + standard API error telemetry (`reportError` on query failure).
- **Blast radius:** High (all list endpoints on eligible entities), bounded by fail-closed eligibility gate and PG parity + `EXPLAIN` CI coverage.

### Risk Register

#### 1. Outer `LEFT JOIN entity_indexes` Column Missing Under Narrow `opts.fields`
- **Scenario**: Caller specifies narrow `opts.fields` (e.g. `['title', 'cf:color']` or `['cf:color']`) omitting `id`, `organization_id`, or `tenant_id`. Outer `applyEntityIndexesJoin` references `b.id`, `b.organization_id`, or `b.tenant_id` and PostgreSQL throws `ERROR: column b.organization_id does not exist` (HTTP 500), OR extra injected join keys leak into the API response.
- **Severity**: High
- **Affected area**: Any module calling `queryEngine.query()` with narrow `opts.fields` + `includeCustomFields` (e.g. trimmed CRUD list projections, search indexers, enrichers).
- **Mitigation**: Always build `innerFieldSet` with `id` + (`organization_id` if `hasOrganizationColumn`) + (`tenant_id` if `hasTenantColumn`), while outer `applySelection(dataBuilder)` projects strictly `selectFields` (never `innerFieldSet` and never `__om_page_ord`). Cover narrow-field combinations in both unit and PG parity tests.
- **Residual risk**: Low — column set is computed from the exact same `hasOrganizationColumn`/`hasTenantColumn`/`columns` flags used by `applyEntityIndexesJoin`.

#### 2. PostgreSQL Planner Pull-Up or Row Reordering Breaking Sort Order
- **Scenario**: PostgreSQL pulls up the inner subquery or reorders rows during a Hash/Merge `LEFT JOIN entity_indexes AS ei`, either re-introducing pre-`LIMIT` join spills or returning the page in scrambled order (especially with `preferredIdOrder` or non-unique sort keys).
- **Severity**: High
- **Affected area**: All Path B1 list endpoints across `catalog`, `sales`, `wms`, etc.
- **Mitigation**: Inner subquery contains `LIMIT`/`OFFSET` (hard pull-up barrier in PostgreSQL's `is_simple_subquery`); middle layer applies `row_number() OVER () AS __om_page_ord` (`hasWindowFuncs` = second hard pull-up barrier) AFTER `ORDER BY ... LIMIT`; outer query explicitly sorts `ORDER BY b.__om_page_ord ASC`. Enforced by live PostgreSQL `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)` assertions and tie-break/`preferredIdOrder` parity tests.
- **Residual risk**: Very low — both barriers are fundamental PostgreSQL planner invariants across all supported PG versions (14–17+).

#### 3. Row Multiplicity Mismatch on Non-Unique Join Sources & Org-Less Tables
- **Scenario**: A caller passes `LEFT`-typed `customFieldSources` whose join is `1:N`, OR an org-less table (`hasOrganizationColumn === false`, e.g., `auth:role`, `directory:organization`) accumulates multiple `entity_indexes` rows across distinct `organization_id` values via ordinary org-scoped reindexes (`reindexer.ts:557–563`, `batch.ts:397–402`), causing an outer `LEFT JOIN entity_indexes` without an `ei.organization_id` predicate to multiply rows beyond `pageSize`.
- **Severity**: High
- **Affected area**: Entities using `customFieldSources` (`customers` person/company lists, third-party modules) and org-less entities (`hasOrganizationColumn === false`).
- **Mitigation**: Gate v1 strictly on `preparedCfSources.length === 0` so all `customFieldSources` queries stay on legacy `applyQueryShape`, AND gate Path B1 on `hasOrganizationColumn` so `cf:*`-projecting queries on org-less tables also stay on legacy `applyQueryShape` and never exceed `pageSize`. Keep Path A enabled on org-less tables (`!hasCfSelect`) so non-CF queries return deduplicated base rows (`<= pageSize`). Cover org-less multi-org reindex in PG tests, and track the underlying reindexer bug as a separate follow-up issue.
- **Residual risk**: Very low — on Path B1 (`hasOrganizationColumn === true`), `applyEntityIndexesJoin` pins all 3 columns of `entity_indexes_type_entity_org_coalesced_unique` (`entity_type`, `entity_id`, `organization_id IS NOT NULL`), mathematically guaranteeing `1:0..1` cardinality.

#### 4. `inlineListCount` Regression on Empty or Out-of-Range Pages
- **Scenario**: Placing `inlineCount.countQuery` in the outer `SELECT` returns `0` rows on an empty page (e.g. `page = 999`), leaving `total` undefined or wrong if the fallback path is bypassed.
- **Severity**: Medium
- **Affected area**: Paginated list endpoints using `inlineListCount: true` (standard CRUD list views).
- **Mitigation**: Keep `if (inlineCount) counted = inlineCount.result(takeListCount(itemsRaw) ?? await inlineCount.run())` (`engine.ts:2125`) unchanged; when `itemsRaw` is `[]`, `takeListCount([])` returns `undefined` and executes `inlineCount.run()`. Verified explicitly in PG parity tests for non-empty, partial, and empty pages.
- **Residual risk**: Negligible.

#### 5. Column Name Collision with Internal Aliases (`__om_page_ord`)
- **Scenario**: A base table defines a user column literally named `__om_page_ord`, colliding with `row_number() OVER () AS __om_page_ord` inside `SELECT __om_page.*, row_number() OVER () AS __om_page_ord`.
- **Severity**: Low
- **Affected area**: Hypothetical custom table with `__om_page_ord` column.
- **Mitigation**: Uses the double-underscore internal `__om_` prefix convention already established by `LIST_COUNT_ALIAS = '__om_list_count'` (`packages/shared/src/lib/query/count-cap.ts:21`), and guards Path B1 explicitly with `!columns.has(DEFERRED_PAGE_ORDER_ALIAS)` so any colliding table falls back cleanly to legacy `applyQueryShape` without disabling Path A.
- **Residual risk**: None — guarded explicitly in the Path B1 routing condition.

---

## Final Compliance Report — 2026-12-26

### AGENTS.md Files Reviewed
- `AGENTS.md` (root)
- `packages/core/AGENTS.md`
- `packages/shared/AGENTS.md`
- `.ai/specs/AGENTS.md`
- `.ai/qa/AGENTS.md`
- `BACKWARD_COMPATIBILITY.md`

### Compliance Matrix

| Rule Source | Rule | Status | Notes |
|-------------|------|--------|-------|
| root `AGENTS.md` | Check `.ai/specs/` before modifying a module; create a spec for non-trivial changes | Compliant | Checked existing `query_index` specs; created `.ai/specs/2026-12-26-query-engine-defer-entity-indexes-join.md` before implementation |
| root `AGENTS.md` | Preserve behavior unless explicitly asked; keep changes minimal and focused | Compliant | Zero API/ordering/filtering/decryption behavior changes for org-scoped entities and fallbacks; intentional Path A deduplication on org-less tables explicitly documented in API Contracts & Invariants; scoped to `HybridQueryEngine.queryCore` + tests |
| root `AGENTS.md` | Never expose cross-tenant data or skip tenant/organization scoping | Compliant | `applyBaseScope` (inner) and `applyEntityIndexesJoin` (outer) enforce identical `tenant_id`, `organization_id`, `deleted_at`, and `rootAccessPredicate` boundaries |
| root `AGENTS.md` | Follow `BACKWARD_COMPATIBILITY.md` before touching any contract surface | Compliant | Verified zero contract surfaces modified; documented in Migration & Backward Compatibility |
| root `AGENTS.md` | Never bypass encryption helpers, mutation guards, or RBAC | Compliant | `decryptRow`, `injectsTenantIdForDecrypt`, `rootAccessPredicate`, and `authorizedCustomFields` remain intact |
| root `AGENTS.md` | Money value objects / Design System / UI primitives / privacy.ts & data-exit.ts | N/A | No new module, entity, monetary field, or UI surface |
| `packages/core/AGENTS.md` | No direct ORM relationships between modules; never bypass `TenantDataEncryptionService` | Compliant | Read-only Kysely query-plan change in `query_index`; `TenantDataEncryptionService` path unchanged |
| `packages/shared/AGENTS.md` | Query Engine Extensibility (UMES) (`*.querying`, query enrichers, `*.queried`) preserved | Compliant | `applyAfterExtensions` (`engine.ts:2150`) and pre-query hooks run outside `queryCore`'s SQL builder and remain untouched |
| `.ai/specs/AGENTS.md` | File naming `{YYYY-MM-DD}-{kebab-case}.md` in `.ai/specs/`; required sections present | Compliant | `.ai/specs/2026-12-26-query-engine-defer-entity-indexes-join.md`; all 10 required sections included |
| `.ai/qa/AGENTS.md` | Self-contained integration/PG tests with own fixtures and cleanup | Compliant | Phase 2 defines self-contained `testcontainers` PG parity + `EXPLAIN (ANALYZE, BUFFERS)` test suite with full teardown |

### Internal Consistency Check

| Check | Status | Notes |
|-------|--------|-------|
| Data models match API contracts | Pass | Zero schema changes and zero API contract changes; relies strictly on existing `entity_indexes_type_entity_org_coalesced_unique` constraint |
| API contracts match UI/UX section | Pass | Both N/A / unchanged |
| Risks cover all affected paths | Pass | Narrow `opts.fields`, PG planner barriers, join cardinality, `inlineListCount` empty page, and alias collision all explicitly mitigated |
| Commands defined for all mutations | Pass | N/A — read-only optimization, zero mutations |
| Cache strategy covers all read APIs | Pass | N/A — `HybridQueryEngine` operates below API response caching; no cache keys or invalidation paths altered |

### Non-Compliant Items

None.

### Verdict

- **Fully compliant**: Approved — ready for implementation (human approval recorded 2026-12-26 per #14404).

---

## Changelog

### 2026-12-26
- Initial specification for #14404 incorporating maintainer design decisions: Option B1 single-query deferred join (`LIMIT` + `row_number() OVER ()`), v1 gate `preparedCfSources.length === 0` keeping `customFieldSources` on legacy `applyQueryShape`, and `inlineListCount` (`__om_list_count`) in the outer `SELECT`.
- Recorded human approval (2026-12-26) and addressed pre-implementation audit findings (Rounds 1–2): gated Path B1 on `hasOrganizationColumn` and documented Path A's intentional duplicate-row fix on org-less tables (with org-less multi-org PG test coverage and reindexer follow-up issue to be filed with the implementation PR); fixed Path B1 Kysely snippet (`.selectAll(DEFERRED_PAGE_ALIAS as any)`) and compiled SQL (`coalesce("ei"."doc" -> 'cf:color', "ei"."doc" -> 'color') AS "cf_color"`); aligned debug/profiler env vars (`OM_QUERY_INDEX_DEBUG` + `QUERY_ENGINE_DEBUG_SQL`, `OM_PROFILE`) and `search-indexer.ts` caller paths (`reindexEntityToFulltext`/`reindexEntityToVector` vs `includeCustomFields: true` reads); added `Depends on` and `Exit gate` lines to Phases 1–3; added `hybrid-engine-accent-search.test.ts`, `large-in-filter.pg.test.ts:50`, and `apps/docs/docs/framework/database/hybrid-query-engine.mdx` to Scope/Phase 1/File Manifest; scoped ordering parity to sorted queries (set-equivalence for unsorted) and separated perf-lab baseline p95 from the `474.87 ms` single `EXPLAIN` time; corrected `BACKWARD_COMPATIBILITY.md` category count (`13` → `14`).

### Review — 2026-12-26
- **Reviewer**: Agent (with fresh-context subagent for §1 scope-cohesion check) + Human approval recorded 2026-12-26 after Round 1 pre-implementation audit
- **Scope Cohesion (§1)**: Passed — Path A and Path B1 are two mutually exclusive branches of one `HybridQueryEngine.queryCore` join-deferral change sharing the same eligibility gate, `applyCountShape` builder, telemetry, and PG parity suite.
- **Security**: Passed — tenant, organization, soft-delete, row-access, field-access (`authorizedCustomFields`), and decryption boundaries preserved identically.
- **Performance**: Passed — revised Phase 2 `EXPLAIN` assertion to distinguish inner `Sort` beneath `Limit` (`Index Scan` / `top-N heapsort`) from Path B1's outer `Sort(__om_page_ord)` (in-memory `quicksort`, `<= pageSize` rows, `Temp Written Blocks === 0`).
- **Cache**: N/A — operates below response caching; no cache keys or invalidation paths changed.
- **Commands**: N/A — read-only SQL query-plan optimization; zero mutations or events.
- **Risks**: Passed — aligned `hasOrganizationColumn && columns.has('id') && !columns.has(DEFERRED_PAGE_ORDER_ALIAS)` guard onto Path B1 everywhere, documented `applySelection(q, fieldsOverride?)` & `applyCountShape` selection-parity invariant, added `accent_search` to Mandatory Invariants, and updated Risk #3 for multi-org org-less `entity_indexes` rows.
- **Verdict**: Approved — ready for implementation
