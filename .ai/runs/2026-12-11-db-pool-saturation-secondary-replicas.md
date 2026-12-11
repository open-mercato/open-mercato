# Execution Plan: Report `om.db.pool.*` saturation for secondary pools and read replicas

- **Issue:** #12333
- **Owner:** kmrosiek
- **Branch:** `feat/db-pool-saturation-secondary-replicas`
- **Engine:** `om-auto-create-pr (steps: 7, --loop: no)`

## Goal

Extend the `om.db.pool.*` saturation metrics (`connections{idle,used}`, `pending_requests`, `max`, `wait_time`) from `pool="primary"` to long-lived secondary pools (`search.pgvector`, `events.publisher`, owned `enterprise.kms`) and read replicas (`replica:<i>`, `replica:<module>:<i>`), keeping `pool="primary"` byte-identical and installing no `connect` wrapper when telemetry is off.

## Scope

- **Shared (`packages/shared/src/lib/db/`):**
  - Extract and generalize `instrumentDatabasePool(pool, name, now?)` and `disposeDatabasePoolInstrumentation(pool)` in `pool-instrumentation.ts` (sharing the existing `globalThis` symbol store so duplicated bundles aggregate per pool name and existing test cleanups stay compatible).
  - Re-export `instrumentDatabasePool`, `disposeDatabasePoolInstrumentation`, `instrumentPrimaryPool` (thin wrapper passing `'primary'`), and `ObservablePool` from `mikro.ts`.
  - Gate `pool.connect` wrapping so when telemetry is off (`!getTelemetryRuntime() && !isTelemetryBackendEnabled()`) no `connect` wrapper is installed and there is zero per-acquire cost, while preserving late-init gauge collection (`mikro.test.ts`).
  - Wire read replica pools in `replica-driver.ts` through `instrumentDatabasePool(pool, this.health.id)` before `onPoolCreated` / `configureDatabasePool`, remove duplicate `om.db.pool.connections` emission from `recordReplicaPoolState`, and dispose instrumentation on `close()` / `recycle()`.
- **Secondary pools:**
  - `search.pgvector`: instrument in `packages/search/src/vector/drivers/pgvector/pool.ts` before `configureDatabasePool`, with disposal in `packages/search/src/vector/drivers/pgvector/index.ts` on `close()` / setup error.
  - `events.publisher`: instrument in `packages/events/src/bridge.ts` before `configureDatabaseTransport`, with disposal on setup error.
  - `enterprise.kms`: instrument in `packages/enterprise/src/modules/encryption_keys/lib/pool.ts` only when `ownsPool === true`, with disposal in `close()`.
- **Tests & Docs:**
  - Per-pool unit tests covering `connections{idle,used}`, `pending_requests`, `max`, `wait_time`, ended-pool removal, and telemetry-off zero-wrapper behavior.
  - Update metric tables in `.ai/specs/2026-04-29-telemetry-and-otel.md`, `.ai/specs/2026-08-30-runtime-saturation-observability.md`, `apps/docs/docs/deployment/read-replicas.mdx`, and `packages/telemetry/README.md`.

### Non-goals

- The events bridge `LISTEN` client, CLI pools, and migration pools.
- Query observation (`attachPoolQueryObserver`) on secondary pools or replicas.
- Changing `pool="primary"` metric names, labels, units, or semantics.

## Implementation Plan

### Phase 1: Shared pool instrumentation helper & read replicas

1. Extract `instrumentDatabasePool(pool, name, now?)` and `disposeDatabasePoolInstrumentation(pool)` into `packages/shared/src/lib/db/pool-instrumentation.ts`, keeping `instrumentPrimaryPool` in `mikro.ts` as a thin wrapper and skipping `pool.connect` wrapping when telemetry is off.
2. Instrument read replica pools in `packages/shared/src/lib/db/replica-driver.ts` before `onPoolCreated` / `configureDatabasePool`, drop duplicate `om.db.pool.connections` recording from `recordReplicaPoolState`, and dispose on `close()` / `recycle()`.
3. Add unit tests in `packages/shared/src/lib/db/__tests__/` for `instrumentDatabasePool`, multi-pool separation, ended-pool pruning, telemetry-off zero-wrapper behavior, `pool=primary` invariance, and replica saturation metrics.

### Phase 2: Secondary pools

1. Instrument `search.pgvector` in `packages/search/src/vector/drivers/pgvector/pool.ts` (with disposal in `index.ts`) and add unit tests in `packages/search/src/__tests__/pgvector-pool.test.ts`.
2. Instrument `events.publisher` in `packages/events/src/bridge.ts` before `configureDatabaseTransport` and add unit tests in `packages/events/src/__tests__/bridge-pool-singleton.test.ts`.
3. Instrument owned `enterprise.kms` pool in `packages/enterprise/src/modules/encryption_keys/lib/pool.ts` (disposed on `close()`) and add unit tests in `packages/enterprise/src/modules/encryption_keys/__tests__/pool.test.ts`.

### Phase 3: Documentation & metric catalogs

1. Update the `om.db.pool.*` metric tables in `.ai/specs/2026-04-29-telemetry-and-otel.md`, `.ai/specs/2026-08-30-runtime-saturation-observability.md`, `apps/docs/docs/deployment/read-replicas.mdx`, and `packages/telemetry/README.md`.

## Risks

- **Wrapper ordering with RLS (`configureDatabasePool` / `configureDatabaseTransport`):** `instrumentDatabasePool` must wrap `pool.connect` before RLS wraps it so `wait_time` measures pg acquisition wait rather than RLS `set_config`, and disposal runs in LIFO order.
- **Mocked pools in existing tests:** some tests pass minimal mock pools without `connect`, `totalCount`, `idleCount`, or `waitingCount`; guard optional fields safely.
- **Late telemetry init vs telemetry-off zero-wrapper:** keeping `pool.connect` unwrapped when `!getTelemetryRuntime() && !isTelemetryBackendEnabled()` satisfies both zero-cost off-mode and late-init gauge collection in `mikro.test.ts`.

## Progress

PR: #12338

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Shared pool instrumentation helper & read replicas

- [x] 1.1 Generalize `instrumentDatabasePool` in `packages/shared/src/lib/db/pool-instrumentation.ts` and wire `mikro.ts` — f3e6ceec72
- [x] 1.2 Wire read replica pool saturation instrumentation in `packages/shared/src/lib/db/replica-driver.ts` — f3e6ceec72
- [x] 1.3 Add unit tests for shared pool instrumentation and read replicas — f3e6ceec72

### Phase 2: Secondary pools

- [x] 2.1 Instrument `search.pgvector` pool and add unit tests — 7b583d1709
- [x] 2.2 Instrument `events.publisher` pool and add unit tests — 2ea9f62973
- [x] 2.3 Instrument owned `enterprise.kms` pool and add unit tests — 38b42449a8

### Phase 3: Documentation & metric catalogs

- [x] 3.1 Update `om.db.pool.*` metric tables in specs and docs — 7e1cdcb67e
