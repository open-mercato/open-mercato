# CRUD Conflict Counter Metric (`om.crud.conflict`)

Extends: .ai/specs/2026-04-29-telemetry-and-otel.md
Extends: .ai/specs/2026-05-28-optimistic-locking-coverage-completion.md

## 📝 TLDR

Operators and platform engineers currently have no way to distinguish optimistic-lock conflicts, enterprise record-lock conflicts, and database unique/foreign-key conflicts in telemetry because all four surface only as generic HTTP `409` status counts on `http.server.request.duration`. This proposal adds a single low-cardinality OpenTelemetry counter, `om.crud.conflict`, emitted exactly once at each server-side conflict producer with `kind`, `path`, and optional `resource.kind` labels, without modifying response bodies, HTTP status codes, or `apps/mercato/src/app/api/[...slug]/route.ts`.

## 📝 Overview

`om.crud.conflict` instruments Open Mercato's core CRUD and command conflict-handling layers through the shared telemetry bridge (`@open-mercato/shared/lib/telemetry/runtime`). Keeping the helper inside `@open-mercato/shared` lets OSS mutation guards, legacy guard routes, the CrudForm section mutation facade, command-level optimistic-lock helpers, CRUD `handleError` database-constraint mappings, and the enterprise `record_locks` decorator emit a single uniform counter without introducing any cross-module coupling or dependency on `@open-mercato/telemetry`.

## 📝 Problem Statement

Four distinct concurrency and data-state failure modes return HTTP `409`:

1. **OSS optimistic-lock conflicts** (`code: 'optimistic_lock_conflict'`) from the CRUD mutation guard (`packages/shared/src/lib/crud/optimistic-lock.ts`) and command-level helpers (`packages/shared/src/lib/crud/optimistic-lock-command.ts`).
2. **Enterprise record-lock conflicts** (`code: 'record_lock_conflict'`) from the enterprise `record_locks` CRUD mutation guard decorator (`packages/enterprise/src/modules/record_locks/lib/crudMutationGuardService.ts`).
3. **Database unique-constraint violations** (`SQLSTATE 23505`, `code: 'UNIQUE_VIOLATION'`) mapped in `handleError` (`packages/shared/src/lib/crud/factory.ts`).
4. **Database foreign-key violations** (`SQLSTATE 23503`, `code: 'FOREIGN_KEY_VIOLATION'`) mapped in `handleError` (`packages/shared/src/lib/crud/factory.ts`).

Today, none of these emit a dedicated metric. Distinguishing them would require parsing JSON response bodies in the Next.js catch-all API route, which violates separation of concerns and duplicates body-cloning overhead across every request. Without a conflict-rate counter:

- teams cannot measure user edit contention per resource kind,
- the optimistic-locking coverage rollout lacks quantitative verification,
- operators cannot tell whether enterprise `record_locks` prevents conflicts or merely relabels floor conflicts.

## 📝 Proposed Solution

Add a focused telemetry helper in `@open-mercato/shared/lib/crud/conflict-metrics.ts` built directly on `recordTelemetryMetric` from `@open-mercato/shared/lib/telemetry/runtime.ts`, and emit `om.crud.conflict` exactly once at each authoritative conflict production boundary:

| Metric | Kind | Unit | Labels |
| --- | --- | --- | --- |
| `om.crud.conflict` | `counter` | `{conflict}` | `kind` = `optimistic_lock` \| `record_lock` \| `unique_violation` \| `foreign_key_violation`, `resource.kind` (e.g. `sales.order`, omitted when unknown), `path` = `crud` \| `command` |

### Alternatives considered

1. **Parse 409 response bodies in `apps/mercato/src/app/api/[...slug]/route.ts`** — rejected. Requires cloning/parsing HTTP bodies on the hot path, forces mirroring into the `create-app` template, and loses the `crud` vs `command` path and `resource.kind` context.
2. **Count inside `createOptimisticLockGuardService.validateMutation`** — rejected. When enterprise `record_locks` is active, `createRecordLockCrudMutationGuardService` runs the OSS floor first and may override a floor `409` via a verified "Keep my changes" retry (`canKeepMineOverrideFloor`). Counting inside the floor would overcount conflicts that never produced a `409` response.
3. **Count in `handleError`'s generic `isCrudHttpError` branch** — rejected. Would double-count command-level conflicts already counted at their constructor, and would misclassify unrelated `409` business `CrudHttpError`s.

### Non-goals

- No changes to `apps/mercato/src/app/api/[...slug]/route.ts` or its `packages/create-app` template copy, and no response body parsing.
- No changes to HTTP status codes or JSON response payloads (including `mutation-facade.ts`, which continues to normalize non-optimistic guard rejections such as `record_lock_conflict` to HTTP `422` `mutation_guard_rejected`).
- No tenant, organization, record, or user IDs in metric labels (strictly low-cardinality).
- HTTP `423` `record_locked` responses are lock denials rather than conflicts and are NOT counted.
- Direct `buildOptimisticLockConflictBody` / `OPTIMISTIC_LOCK_CONFLICT_CODE` call sites (16 custom sites outside the shared helpers) are NOT instrumented inside the pure `buildOptimisticLockConflictBody` body builder; counting inside a pure body builder would risk speculative or duplicate counts.
- Custom `isUniqueViolation` error handlers outside `makeCrudRoute`'s `handleError` are out of scope (they handle module-specific domain uniqueness semantics rather than the shared CRUD factory).
- `optimisticLockConflictFromUniqueViolation` carries a non-speculative side-effect contract (documented in JSDoc): returning a non-null `CrudHttpError` emits `om.crud.conflict` immediately, so callers MUST throw or return it rather than probing speculatively.

## 📝 Delta

### Capability: crud-conflict-metrics

#### ADDED Requirement: Guard-level CRUD conflict counting
The system SHALL increment `om.crud.conflict` (`kind: 'counter'`, `unit: '{conflict}'`, `value: 1`) with `path: 'crud'`, `resource.kind` (when non-empty), and `kind` mapped from `body.code` (`optimistic_lock_conflict` -> `optimistic_lock`, `record_lock_conflict` -> `record_lock`) whenever a mutation guard blocks a write with HTTP `409`.

##### Scenario: Stale optimistic-lock header on a CRUD mutation
- WHEN a CRUD `PUT` or `DELETE` sends a stale `x-om-ext-optimistic-lock-expected-updated-at` header and the mutation guard rejects it with HTTP `409` (`code: 'optimistic_lock_conflict'`)
- THEN `om.crud.conflict` is recorded exactly once with `{ kind: 'optimistic_lock', path: 'crud', 'resource.kind': <resourceKind> }`

##### Scenario: Enterprise record-lock conflict on a CRUD mutation
- WHEN `createRecordLockCrudMutationGuardService` rejects a write with HTTP `409` (`code: 'record_lock_conflict'`) through `runMutationGuards`
- THEN `om.crud.conflict` is recorded exactly once with `{ kind: 'record_lock', path: 'crud', 'resource.kind': <resourceKind> }`

##### Scenario: Floor conflict overridden by enterprise keep-mine retry
- WHEN the OSS floor returns a `409` (`optimistic_lock_conflict`) inside `createRecordLockCrudMutationGuardService` and `canKeepMineOverrideStaleVersion` allows the write to proceed
- THEN `om.crud.conflict` is NOT recorded (`0` increments)

##### Scenario: Enterprise 423 record-locked rejection is excluded
- WHEN a mutation guard rejects a write with HTTP `423` (`code: 'record_locked'`)
- THEN `om.crud.conflict` is NOT recorded (`0` increments)

#### ADDED Requirement: Command-level optimistic-lock conflict counting
The system SHALL increment `om.crud.conflict` exactly once with `kind: 'optimistic_lock'` and `path: 'command'` when `assertOptimisticLock`, `enforceRecordGoneIsConflict`, or `optimisticLockConflictFromUniqueViolation` constructs a `409` conflict error, omitting `resource.kind` when none is provided.

##### Scenario: Stale command write via `assertOptimisticLock` or `enforceCommandOptimisticLockWithGuards`
- WHEN a command write fails version comparison in `assertOptimisticLock` (directly or via the enterprise `commandOptimisticLockGuardService` rethrow in `enforceCommandOptimisticLockWithGuards`)
- THEN `om.crud.conflict` is recorded exactly once with `{ kind: 'optimistic_lock', path: 'command', 'resource.kind': <resourceKind> }` and NOT duplicated on rethrow or in `handleError`

##### Scenario: Concurrent delete detected by `enforceRecordGoneIsConflict`
- WHEN a command cannot find its record and `enforceRecordGoneIsConflict` throws `CrudHttpError(409, ...)`
- THEN `om.crud.conflict` is recorded exactly once with `{ kind: 'optimistic_lock', path: 'command', 'resource.kind': <resourceKind> }`

##### Scenario: Create-on-first-save race mapped by `optimisticLockConflictFromUniqueViolation`
- WHEN `optimisticLockConflictFromUniqueViolation` returns a `CrudHttpError(409, ...)`
- THEN `om.crud.conflict` is recorded exactly once with `{ kind: 'optimistic_lock', path: 'command' }` (and `'resource.kind'` only when supplied)

#### ADDED Requirement: Database constraint 409 conflict counting in CRUD `handleError`
The system SHALL increment `om.crud.conflict` exactly once with `path: 'crud'` and `resource.kind` (when known) when `makeCrudRoute`'s `handleError` maps a PostgreSQL foreign-key violation (`23503`) to `409 FOREIGN_KEY_VIOLATION` (`kind: 'foreign_key_violation'`) or a unique-constraint violation (`23505`) to `409 UNIQUE_VIOLATION` (`kind: 'unique_violation'`).

##### Scenario: Foreign-key violation in CRUD handler
- WHEN a CRUD handler throws a PostgreSQL `23503` foreign-key violation handled by `handleError`
- THEN `om.crud.conflict` is recorded exactly once with `{ kind: 'foreign_key_violation', path: 'crud', 'resource.kind': <resourceKind> }`

##### Scenario: Unique-constraint violation in CRUD handler
- WHEN a CRUD handler throws a PostgreSQL `23505` unique violation handled by `handleError`
- THEN `om.crud.conflict` is recorded exactly once with `{ kind: 'unique_violation', path: 'crud', 'resource.kind': <resourceKind> }`

#### ADDED Requirement: Telemetry-off and fault-isolation safety
The system SHALL preserve all existing HTTP `409` responses, error throws, and status codes when telemetry is disabled or when a telemetry provider throws while recording `om.crud.conflict`.

##### Scenario: Telemetry disabled or sink throws
- WHEN `TELEMETRY_BACKEND` is unset/`noop` (no runtime registered) or `runtime.recordMetric` throws an error
- THEN conflict detection still returns the exact same HTTP `409` response or throws the exact same `CrudHttpError(409, ...)` without turning the conflict into a `500`

## 📝 Architecture

All new code lives in `@open-mercato/shared` so both OSS CRUD/command paths and enterprise `record_locks` tests/decorators work without introducing any `@open-mercato/telemetry` dependency into `@open-mercato/shared` or any cross-module coupling.

```mermaid
flowchart LR
  subgraph Existing["Existing Conflict Producers"]
    Guard["runMutationGuards / validateCrudMutationGuard (after keep-mine)"]
    Cmd["optimistic-lock-command.ts (3 conflict constructors)"]
    Err["factory.ts handleError (23503 FK / 23505 Unique)"]
  end

  subgraph New["New Helper (@open-mercato/shared)"]
    Helper["conflict-metrics.ts: recordCrudConflict()"]
  end

  subgraph ExistingRuntime["Existing Telemetry Bridge"]
    Bridge["telemetry/runtime.ts: recordTelemetryMetric()"]
  end

  Guard -->|"409 optimistic_lock_conflict / record_lock_conflict (path=crud)"| Helper
  Cmd -->|"409 optimistic_lock (path=command)"| Helper
  Err -->|"409 foreign_key_violation / unique_violation (path=crud)"| Helper
  Helper -->|"counter om.crud.conflict {conflict}"| Bridge
```

**Prose takeaway:** Counting at the guard-runner output (`runMutationGuards` and deprecated `validateCrudMutationGuard`), the three command-level error constructors, and the two database-constraint branches in `handleError` guarantees every `409` conflict is counted once across both OSS and enterprise without overlapping or overcounting overridden floor checks.

### Exact emission sites

1. **`packages/shared/src/lib/crud/conflict-metrics.ts` (new) & `packages/shared/src/lib/crud/optimistic-lock-headers.ts`:**
   - Wire constant deduplication: define `RECORD_LOCK_CONFLICT_CODE = 'record_lock_conflict' as const` once in client-safe `packages/shared/src/lib/crud/optimistic-lock-headers.ts`, and re-export it from both `packages/shared/src/lib/crud/conflict-metrics.ts` and `packages/ui/src/backend/utils/optimisticLock.ts` (preserving the STABLE UI export path).
   - Constants in `conflict-metrics.ts`: `CRUD_CONFLICT_METRIC_NAME = 'om.crud.conflict'`, `CRUD_CONFLICT_METRIC_UNIT = '{conflict}'`, and re-exported `RECORD_LOCK_CONFLICT_CODE`.
   - Types: `CrudConflictKind`, `CrudConflictPath`.
   - `resolveGuardConflictKind(status, body)` — returns `'optimistic_lock'` for `409` + `OPTIMISTIC_LOCK_CONFLICT_CODE`, `'record_lock'` for `409` + `RECORD_LOCK_CONFLICT_CODE`, and `null` for everything else (including `423` `record_locked` and non-conflict `422`/`409` guard blocks).
   - `recordCrudConflict(kind, resourceKind?, path = 'crud')` — calls `recordTelemetryMetric({ kind: 'counter', name: 'om.crud.conflict', value: 1, unit: '{conflict}', labels })` where `labels` includes `kind`, `path` (default `'crud'`), and `'resource.kind'` when `resourceKind` is a non-empty string after trimming (omitting `null`/`undefined`/blank/`'resource'`). Wraps the sink call in `try/catch` and reports sink failure via `reportTelemetryError(err, { module: 'crud', code: 'crud.conflict_metric_failed', attributes })` (also guarded) so both the active telemetry runtime and registered `registerTelemetryErrorReporter` listeners are notified while a misbehaving metric provider never breaks a `409` response.
2. **`packages/shared/src/lib/crud/mutation-guard-registry.ts` (`runMutationGuards`), `packages/shared/src/lib/crud/form-sections/mutation-facade.ts`, & `packages/shared/src/lib/crud/mutation-guard.ts` (`validateCrudMutationGuard`):**
   - In `runMutationGuards`, when `!result.ok`, resolve `conflictKind = resolveGuardConflictKind(errorStatus, body)`; if non-null, call `recordCrudConflict(conflictKind, input.resourceKind, 'crud')`.
   - Because `createRecordLockCrudMutationGuardService` wraps `createOptimisticLockGuardService` inside `crudMutationGuardService` and resolves keep-mine before returning to `bridgeLegacyGuard`, an overridden floor `409` returns `ok: true` and emits zero counters; a non-overridden floor `409` emits `kind='optimistic_lock'`; an enterprise conflict emits `kind='record_lock'`; a `423` `record_locked` emits zero counters.
   - `makeCrudRoute` (all 6 `runMutationGuards` sites), `runRouteMutationGuards`, `mutation-facade.ts`, and direct custom-route callers all flow through `runMutationGuards` with `path: 'crud'` without double-counting. In `mutation-facade.ts`, `bridgeLegacyGuard(container)` is passed directly to `runMutationGuards` (no separate counting wrapper): after `!guardResult.ok`, an `optimistic_lock_conflict` with valid ISO timestamps throws `CrudHttpError(409, ...)` (counted once as `kind='optimistic_lock'`), while `record_lock_conflict` is counted once as `kind='record_lock'` by `runMutationGuards` and still normalized to HTTP `422` (`mutation_guard_rejected`) to preserve existing HTTP status codes.
   - In deprecated `validateCrudMutationGuard` (still used at five call sites across four legacy route files; NOT called by `bridgeLegacyGuard`), also check `result && !result.ok` with `resolveGuardConflictKind(result.status, result.body)` and call `recordCrudConflict(conflictKind, input.resourceKind, 'crud')`.
3. **`packages/shared/src/lib/crud/optimistic-lock-command.ts` & `packages/core/src/modules/feature_toggles/commands/overrides.ts`:**
   - `assertOptimisticLock`: call `recordCrudConflict('optimistic_lock', input.resourceKind, 'command')` immediately before `throw new CrudHttpError(409, ...)`.
   - `enforceRecordGoneIsConflict`: call `recordCrudConflict('optimistic_lock', input.resourceKind, 'command')` immediately before `throw new CrudHttpError(409, ...)`.
   - `optimisticLockConflictFromUniqueViolation`: add optional `resourceKind?: string` to `OptimisticLockConflictFromUniqueViolationInput`; call `recordCrudConflict('optimistic_lock', input.resourceKind, 'command')` immediately before returning `new CrudHttpError(409, ...)` (documented in JSDoc as a non-speculative side-effect contract — callers must throw/return a non-null conflict error). Pass the existing `OVERRIDE_RESOURCE_KIND` (`'feature_toggles.feature_toggle_override'`) from `packages/core/src/modules/feature_toggles/commands/overrides.ts` so its create-on-first-save conflicts are attributable to that resource; other callers may omit the field.
   - Do NOT count in `enforceCommandOptimisticLockWithGuards` rethrow (`catch`) or in `factory.ts` `handleError`'s `isCrudHttpError` branch.
4. **`packages/shared/src/lib/crud/factory.ts` (`handleError`):**
   - Extend signature to `handleError(err: unknown, request?: Request, resourceKind?: string): Promise<Response>`.
   - Pass `resourceKind` (omitting the generic `'resource'` fallback when a virtual route has no entity/module name) from all 4 `makeCrudRoute` catch blocks (`GET`, `POST`, `PUT`, `DELETE`).
   - In `isForeignKeyViolation(err)`: call `recordCrudConflict('foreign_key_violation', resourceKind, 'crud')`.
   - In `isUniqueViolation(err)`: call `recordCrudConflict('unique_violation', resourceKind, 'crud')`.

## 📝 Data Models

N/A — this change adds no database tables, ORM entities, columns, or migrations.

## 📝 API Contracts & Metric Schema

- **Backward compatibility (`BACKWARD_COMPATIBILITY.md`):** strictly additive. New subpath `@open-mercato/shared/lib/crud/conflict-metrics` with an explicit `"./lib/crud/conflict-metrics"` entry in `packages/shared/package.json` (`types: "./src/lib/crud/conflict-metrics.ts"`, `default: "./dist/lib/crud/conflict-metrics.js"`) so cross-workspace imports resolve reliably across all runners/bundlers; `RECORD_LOCK_CONFLICT_CODE` centralized in `packages/shared/src/lib/crud/optimistic-lock-headers.ts` and re-exported from both `conflict-metrics.ts` and `packages/ui/src/backend/utils/optimisticLock.ts`; optional parameter added to internal `handleError` and optional `resourceKind?: string` property added to `OptimisticLockConflictFromUniqueViolationInput`. Zero changes to existing HTTP responses, headers, status codes, or signatures.
- **Documentation updates:**
  - `packages/telemetry/README.md` — add `om.crud.conflict` row and brief semantics note to the built-in metric table.
  - `apps/docs/docs/framework/data-integrity/concurrency-locking.mdx` — document `om.crud.conflict` under an Observability / Metrics subsection.

## 📝 Edge Cases & Failure Scenarios

| Scenario | Expected Behavior |
| --- | --- |
| Telemetry disabled (`TELEMETRY_BACKEND` unset/`noop`) | `recordTelemetryMetric` returns `false`; no allocation beyond labels; zero behavioral change. |
| Telemetry provider `recordMetric` throws | Caught inside `recordCrudConflict`, reported via guarded `reportTelemetryError` (`module: 'crud'`, `code: 'crud.conflict_metric_failed'`) so both runtime and registered reporters are notified, returns `false`; original `409` response or `CrudHttpError(409)` still succeeds. |
| Enterprise keep-mine overrides floor `409` | Floor does not emit; wrapper returns `ok: true`; `runMutationGuards` emits `0` counters. |
| Enterprise `423` `record_locked` response | `resolveGuardConflictKind(423, ...)` returns `null`; `0` counters emitted. |
| Enterprise `409` `record_lock_conflict` through `mutation-facade.ts` | `runMutationGuards` emits `1` counter (`kind: 'record_lock'`, `path: 'crud'`); facade preserves its existing HTTP `422` (`mutation_guard_rejected`) response with the conflict details. |
| Enterprise `commandOptimisticLockGuardService` triggers conflict | Calls `assertOptimisticLock` (emits 1 count); `enforceCommandOptimisticLockWithGuards` rethrows without counting; `handleError` `isCrudHttpError` branch does not count -> `1` total. |
| `optimisticLockConflictFromUniqueViolation` called without `resourceKind` | Emits `{ kind: 'optimistic_lock', path: 'command' }` with `'resource.kind'` omitted (never `undefined` or empty string). |
| Non-conflict `409` or `422` from custom mutation guard | `resolveGuardConflictKind` returns `null` when `body.code` is neither `optimistic_lock_conflict` nor `record_lock_conflict` -> `0` counters. |

## 📝 Risks & Impact Review

| Risk | Severity | Affected Area | Mitigation | Residual Risk |
| --- | --- | --- | --- | --- |
| Double-counting across CRUD guard, command guard, and `handleError` | Medium | `@open-mercato/shared/lib/crud` | Count at single non-overlapping boundaries (`runMutationGuards` output, command error constructors, `handleError` PG constraint branches); prove exact-once counts in unit and route tests for every path including enterprise rethrow, `mutation-facade.ts`, and keep-mine. | Low |
| `resource.kind` label cardinality | Low | OTLP metric storage | Bounded by registered entity resource kinds (hundreds); never includes tenant/org/record/user IDs. Easily droppable later if needed. | Low |
| Telemetry sink exception breaking HTTP `409` flow | Medium | CRUD/command error paths | `try/catch` around `recordTelemetryMetric` in `recordCrudConflict` with guarded `reportTelemetryError` (`module: 'crud'`, `code: 'crud.conflict_metric_failed'`). | Very low |

**Rollback:** Revert the implementation commit(s); no DB migrations, no config changes, and no client contract changes exist.

## 📋 Phasing

- **Phase 1: Conflict metric helper and emission sites** — add `conflict-metrics.ts` (with explicit `packages/shared/package.json` export and shared `RECORD_LOCK_CONFLICT_CODE` wire constant) and wire the non-overlapping counting boundaries (`mutation-guard-registry.ts`, `mutation-facade.ts`, `mutation-guard.ts`, `optimistic-lock-command.ts`, `feature_toggles/commands/overrides.ts`, `factory.ts`).
- **Phase 2: Unit, route, and OTLP exporter coverage, documentation, and capability archive** — add unit tests across `packages/shared`, `packages/core`, and `packages/enterprise`; add in-process Jest route/legacy-guard tests and an `OtlpProvider` + `InMemoryMetricExporter` test in `packages/telemetry` (relying on existing Playwright `TC-LOCK-*` suites for UI/HTTP parity); document `om.crud.conflict` in `packages/telemetry/README.md` and `concurrency-locking.mdx`; and archive the Delta capability spec.

## 📋 Implementation Plan

### Phase 1: Conflict metric helper and emission sites

- **Step 1.1:** Define `RECORD_LOCK_CONFLICT_CODE` once in `packages/shared/src/lib/crud/optimistic-lock-headers.ts` (re-exported by `packages/ui/src/backend/utils/optimisticLock.ts`), add `packages/shared/src/lib/crud/conflict-metrics.ts` exporting `CRUD_CONFLICT_METRIC_NAME`, `CRUD_CONFLICT_METRIC_UNIT`, `RECORD_LOCK_CONFLICT_CODE`, `CrudConflictKind`, `CrudConflictPath`, `resolveGuardConflictKind`, and `recordCrudConflict` on top of `recordTelemetryMetric` + guarded `reportTelemetryError`, and add the explicit `"./lib/crud/conflict-metrics"` export entry to `packages/shared/package.json`.
- **Step 1.2:** Wire guard-level `409` conflict counting (`path: 'crud'`) into `runMutationGuards` (`packages/shared/src/lib/crud/mutation-guard-registry.ts`) and deprecated `validateCrudMutationGuard` (`packages/shared/src/lib/crud/mutation-guard.ts`), and simplify `packages/shared/src/lib/crud/form-sections/mutation-facade.ts` so `runMutationGuards` is the single counting point for both `optimistic_lock_conflict` (throws 409 after `!guardResult.ok`) and `record_lock_conflict` (counted as `kind='record_lock'`, preserving HTTP 422 `mutation_guard_rejected`).
- **Step 1.3:** Wire command-level `409` conflict counting (`path: 'command'`) into `assertOptimisticLock`, `enforceRecordGoneIsConflict`, and `optimisticLockConflictFromUniqueViolation` (with non-speculative side-effect JSDoc) in `packages/shared/src/lib/crud/optimistic-lock-command.ts` (without counting on rethrow in `enforceCommandOptimisticLockWithGuards`), and pass `resourceKind: OVERRIDE_RESOURCE_KIND` in `packages/core/src/modules/feature_toggles/commands/overrides.ts`.
- **Step 1.4:** Extend `handleError(err, request?, resourceKind?)` in `packages/shared/src/lib/crud/factory.ts` to emit `foreign_key_violation` and `unique_violation` conflicts (`path: 'crud'`) and pass `resourceKind` from all four `makeCrudRoute` catch blocks.

### Phase 2: Tests, documentation, and Delta archive

- **Step 2.1:** Add unit tests in `packages/shared/src/lib/crud/__tests__/optimistic-lock.test.ts`, `crud-factory.test.ts`, `optimistic-lock-command.test.ts`, `optimistic-lock-command-with-guards.test.ts`, `optimistic-lock-not-yet-saved.test.ts`, `form-sections/__tests__/mutation-facade.test.ts`, and a dedicated `conflict-metrics.test.ts` (covering `recordCrudConflict`, sink-failure isolation via `reportTelemetryError` including registered error reporters, `runMutationGuards`, `mutation-facade` `optimistic_lock_conflict` + `record_lock_conflict`, and deprecated `validateCrudMutationGuard`) proving exact-once counting, omitted `resource.kind` when absent, and telemetry-off parity.
- **Step 2.2:** Add unit tests in `packages/enterprise/src/modules/record_locks/__tests__/recordLockConflictMetrics.test.ts` proving keep-mine floor override emits zero counters, `record_lock_conflict` emits one `kind=record_lock` counter, non-overridden floor conflict emits one `kind=optimistic_lock` counter, and `423 record_locked` emits zero counters.
- **Step 2.3:** Add automated end-to-end verification across three layers (using self-contained fixtures and restoring telemetry state after each case):
  1. **In-process Jest route, command, and legacy-guard tests:** exercise `makeCrudRoute` (guard + FK/unique `handleError`), real legacy `validateCrudMutationGuard` routes (`packages/core/src/modules/workflows/api/definitions/[id]/route.ts` `code:` branch and `packages/core/src/modules/dictionaries/api/[dictionaryId]/route.ts`), and the `feature_toggles/api/overrides` create-on-first-save unique-violation race (`packages/core/src/modules/feature_toggles/commands/overrides.ts` with `OVERRIDE_RESOURCE_KIND`), asserting exact-once `om.crud.conflict` emission and labels alongside HTTP status/code.
  2. **In-process OTLP exporter test:** add a test in `packages/telemetry/src/__tests__/otlp-integration.test.ts` using `OtlpProvider` + `InMemoryMetricExporter` proving `om.crud.conflict` exports as a monotonic counter with unit `{conflict}` and expected `kind`, `path`, and optional `resource.kind` attributes.
  3. **Existing Playwright `TC-LOCK-*` HTTP-parity note:** this change adds no user-facing UI path and alters no HTTP status codes or response bodies; existing Playwright `TC-LOCK-*` suites cover browser/HTTP parity.
- **Step 2.4:** Document `om.crud.conflict` in `packages/telemetry/README.md` (built-in metric table) and `apps/docs/docs/framework/data-integrity/concurrency-locking.mdx`.
- **Step 2.5:** Archive the `crud-conflict-metrics` Delta into `.ai/specs/capabilities/crud-conflict-metrics.md`.

## 📋 Final Compliance Report

- **Telemetry built-in metric approval (`packages/telemetry/AGENTS.md` Ask First):** Approved via issue #12177 and Spec PR #12183 (`om.crud.conflict`, counter, unit `{conflict}`, low-cardinality labels `kind`, `path`, optional `resource.kind`). No new production dependencies, auto-instrumentations, or global hooks added; OpenTelemetry packages remain optional and default-unloaded when telemetry is off.
- **Backward compatibility (`BACKWARD_COMPATIBILITY.md`):** Strictly additive. Explicit `./lib/crud/conflict-metrics` export added to `packages/shared/package.json`; `RECORD_LOCK_CONFLICT_CODE` deduplicated in `optimistic-lock-headers.ts` with STABLE re-export preserved in `packages/ui/src/backend/utils/optimisticLock.ts`; zero HTTP status-code or response-body changes (including `mutation-facade.ts` preserving HTTP `422` for `record_lock_conflict`).
- **Security, privacy, and fault isolation:** Metric labels never carry tenant, organization, record, or user IDs. Metric sink failures are caught and reported via `reportTelemetryError` (`module: 'crud'`, `code: 'crud.conflict_metric_failed'`) without breaking HTTP `409` flows.
- **Verification:** Covered by `yarn build:packages`, Jest suites across `@open-mercato/shared`, `@open-mercato/core`, `@open-mercato/enterprise`, and `@open-mercato/telemetry` (including `otlp-integration.test.ts`), `yarn typecheck`, and `yarn lint`.

## 📋 Changelog

- **2026-12-10:** Initial specification drafted from issue #12177.
- **2026-12-10:** Resolved Pre-Implementation Spec Audit findings (#12183#issuecomment-7592273762): documented explicit `packages/shared/package.json` `./lib/crud/conflict-metrics` export, `RECORD_LOCK_CONFLICT_CODE` deduplication in `optimistic-lock-headers.ts`, `reportTelemetryError` sink-failure reporting, `mutation-facade.ts` single-point counting (`optimistic_lock_conflict` -> 409, `record_lock_conflict` -> 422), `OVERRIDE_RESOURCE_KIND` attribution in `feature_toggles/commands/overrides.ts`, separated Step 2.3 verification layers, explicit non-goal boundaries, and required template sections (`Overview`, `Data Models`, `Final Compliance Report`).
