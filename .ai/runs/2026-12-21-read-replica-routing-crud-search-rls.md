# Execution plan — Repair read-replica routing for CRUD, search, and Enterprise RLS recovery

Refs: #11935
Source doc: `.ai/specs/2026-12-08-database-read-replicas.md`

## Goal

Fix three defects uncovered during live PostgreSQL 17 streaming-replica and Enterprise RLS QA of PR #11935 so that `makeCrudRoute GET`, `/api/search/*`, and Enterprise RLS late-recovery `recycle()` actually route reads to replicas and recover cleanly.

## Scope

- `packages/shared/src/lib/crud/factory.ts` — resolve request context (`withCtx`) before entering `withReadReplica`, and run `logCrudAccess` inside `runOutsideReadRouting` so DI bootstrap and access-log writes never pin list/export/enricher reads to the primary.
- `packages/search/src/di.ts`, `packages/search/src/strategies/token.strategy.ts`, `packages/search/src/lib/presenter-enricher.ts`, `packages/core/src/modules/query_index/lib/search-scope.ts` — stop eagerly invoking `em.getKysely()` during DI setup; resolve read-replica Kysely handles lazily with `runReadWithFallback` for search reads and presenter hydration; run cached `verifySearchScope` catalog inspection via `runOutsideReadRouting`.
- `packages/shared/src/lib/db/replica-driver.ts` — explicitly call `pool.end()` inside `ReplicaPostgreSqlConnection.close()` when `super.close()` leaves `pool.ended !== true` (Kysely `PostgresDriver.#pool` uninitialized after a failed boot readiness probe), fixing both Enterprise RLS `recycle()` recovery and fail-closed init cleanup.
- Regression unit tests in `packages/shared` and `packages/search`.

## Non-goals

- Changing read-replica env vars, configuration parsing, or per-module routing semantics.
- Migrating custom module enrichers (`customers`, `warranty_claims`, etc.) that explicitly call `em.getKysely()`/`em.execute()` to read handles (follow-up if needed).
- Database schema or migration changes.

## Risks

- Re-ordering `withCtx(request)` outside `withReadReplica` must keep auth/org-scope lookups on the primary (`isReadReplicaEligible() === false`) and preserve error handling inside `handleGet`'s `try/catch`.
- Lazy `Kysely` resolvers in `TokenSearchStrategy` and `createPresenterEnricher` must remain backward-compatible with callers passing a direct `Kysely` instance (`BACKWARD_COMPATIBILITY.md`).
- Full CI validation includes tests sensitive to host binaries (e.g. `unzip` in `create-app`) and long-running suites.

## Implementation Plan

### Phase 1: CRUD GET routing and sticky isolation

1. Move `withCtx(request)` before `withReadReplica` and isolate `logCrudAccess` via `runOutsideReadRouting` in `packages/shared/src/lib/crud/factory.ts`.

### Phase 2: Search read-replica routing and scope verification

1. Make `packages/search/src/di.ts` lazy for `em.getKysely()`, add read-handle + `runReadWithFallback` support to `TokenSearchStrategy` and `createPresenterEnricher`, and isolate `verifySearchScope` via `runOutsideReadRouting` in `packages/core/src/modules/query_index/lib/search-scope.ts`.

### Phase 3: Enterprise RLS replica pool close and regression tests

1. Explicitly end un-ended replica pools in `ReplicaPostgreSqlConnection.close()` (`packages/shared/src/lib/db/replica-driver.ts`).
2. Add regression unit tests in `packages/shared` and `packages/search` and validate against live PostgreSQL 17 streaming replicas (OSS + Enterprise RLS).

## Progress

PR: #13663

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: CRUD GET routing and sticky isolation

- [x] 1.1 Resolve CRUD context before withReadReplica and isolate access-log writes — 24f5a02c591

### Phase 2: Search read-replica routing and scope verification

- [x] 2.1 Lazy search DI Kysely handles, replica fallback on search/presenter reads, and isolated search-scope verification — 24f5a02c591

### Phase 3: Enterprise RLS replica pool close and regression tests

- [x] 3.1 Drain un-ended replica pools on close for RLS recycle and init cleanup — 24f5a02c591
- [x] 3.2 Add regression unit tests and verify live PG 17 OSS + Enterprise RLS QA — 24f5a02c591
