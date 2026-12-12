# Execution Plan: Multi-Pool Telemetry Collector in `mikro.ts`

## Goal

Prevent `instrumentPrimaryPool()` in `packages/shared/src/lib/db/mikro.ts` from disposing an existing active primary pool's telemetry instrumentation when another primary pool instance is created in the same Node.js process (such as across duplicated Next.js App Router production route chunks), and aggregate `om.db.pool.*` gauge metrics across all currently registered active primary pools.

## Scope

- `packages/shared/src/lib/db/mikro.ts`
  - Replace the single-slot `active` primary pool store on `globalThis` with a per-pool `Map<ObservablePool, PrimaryPoolInstrumentation>` plus a single shared metric collector registered in `@open-mercato/shared/lib/telemetry/runtime`.
  - Keep `instrumentPrimaryPool(pool, now?)` idempotent per pool instance (replacing prior instrumentation only for that exact pool without stacking `pool.connect` wrappers or collectors).
  - Aggregate `om.db.pool.connections` (`state: 'idle'` / `state: 'used'`), `om.db.pool.pending_requests`, and `om.db.pool.max` across all active non-ended pools, pruning ended pools cleanly.
  - Ensure each returned `dispose()` function unregisters only its own pool, restores its original `connect` method, and tears down the shared collector only when no active pools remain.
  - Add optional `ended?: boolean` to `ObservablePool` (additive, backward-compatible).
- `packages/shared/src/lib/db/__tests__/mikro.test.ts`
  - Add unit tests covering concurrent multi-pool instrumentation (including across duplicated module instances via `jest.resetModules()`), selective disposal of one pool preserving another, ended-pool pruning, idempotent re-instrumentation on the same pool, and `om.db.pool.wait_time` histogram recording across multiple pools.

### Non-goals

- Do not alter `om.db.pool.*` metric names, labels, units, or the `instrumentPrimaryPool` function signature.
- Do not change ORM initialization caching (`ormStates`) or MikroORM configuration outside pool telemetry instrumentation.
- Do not modify telemetry providers or other packages.

## Implementation Plan

### Phase 1: Multi-pool primary telemetry store and aggregation

- Refactor `PrimaryPoolInstrumentationStore`, `recordPoolState`, and `instrumentPrimaryPool` in `packages/shared/src/lib/db/mikro.ts` to support multiple coexisting primary pools and aggregate active pool metrics without cross-pool disposal.

### Phase 2: Unit test coverage

- Add unit tests in `packages/shared/src/lib/db/__tests__/mikro.test.ts` verifying multi-pool coexistence, aggregated gauges, selective disposal, ended-pool pruning, idempotency on the same pool, cross-module-copy `globalThis` sharing, and `om.db.pool.wait_time` recording.

### Phase 3: Full validation gate

- Run the full configured validation gate (`validation.commands` in `.ai/agentic.config.json`) in local mode and verify all checks pass.

## Risks

- A test that instruments a pool without calling `dispose()` could leave an entry in the `globalThis` map for subsequent tests in the same worker; `mikro.test.ts` `afterEach` cleanup should dispose tracked pools so test isolation stays strict.
- Calling `resetTelemetryMetricCollectors()` in tests clears the telemetry runtime's collector `Set`; re-registering the stable store-owned collector function on each `instrumentPrimaryPool()` call guarantees the collector is present without creating duplicates.

## Progress
PR: #11976

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Multi-pool primary telemetry store and aggregation

- [x] 1.1 Refactor `instrumentPrimaryPool` to track multiple active pools and aggregate gauges — 7843320d5c

### Phase 2: Unit test coverage

- [x] 2.1 Add unit tests for multi-pool coexistence, selective disposal, idempotency, ended-pool pruning, and wait_time — 565384ac33

### Phase 3: Full validation gate

- [x] 3.1 Run full configured validation gate (`validation.commands`) — all 9 commands passed (`Runner: local`)
