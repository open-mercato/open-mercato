# Capability: crud-conflict-metrics

Emits a low-cardinality `om.crud.conflict` OpenTelemetry counter distinguishing optimistic-lock, enterprise record-lock, unique-violation, and foreign-key-violation HTTP `409` conflicts across CRUD and command write paths.

## Requirement: Guard-level CRUD conflict counting
The system SHALL increment `om.crud.conflict` (`kind: 'counter'`, `unit: '{conflict}'`, `value: 1`) with `path: 'crud'`, `resource.kind` (when non-empty), and `kind` mapped from `body.code` (`optimistic_lock_conflict` -> `optimistic_lock`, `record_lock_conflict` -> `record_lock`) whenever a mutation guard blocks a write with HTTP `409`.

### Scenario: Stale optimistic-lock header on a CRUD mutation
- WHEN a CRUD `PUT` or `DELETE` sends a stale `x-om-ext-optimistic-lock-expected-updated-at` header and the mutation guard rejects it with HTTP `409` (`code: 'optimistic_lock_conflict'`)
- THEN `om.crud.conflict` is recorded exactly once with `{ kind: 'optimistic_lock', path: 'crud', 'resource.kind': <resourceKind> }`

### Scenario: Enterprise record-lock conflict on a CRUD mutation
- WHEN `createRecordLockCrudMutationGuardService` rejects a write with HTTP `409` (`code: 'record_lock_conflict'`) through `runMutationGuards` (including `mutation-facade.ts`, which preserves HTTP `422` `mutation_guard_rejected` on the wire) or legacy `validateCrudMutationGuard`
- THEN `om.crud.conflict` is recorded exactly once with `{ kind: 'record_lock', path: 'crud', 'resource.kind': <resourceKind> }`

### Scenario: Floor conflict overridden by enterprise keep-mine retry
- WHEN the OSS floor returns a `409` (`optimistic_lock_conflict`) inside `createRecordLockCrudMutationGuardService` and `canKeepMineOverrideStaleVersion` allows the write to proceed
- THEN `om.crud.conflict` is NOT recorded (`0` increments)

### Scenario: Enterprise 423 record-locked rejection is excluded
- WHEN a mutation guard rejects a write with HTTP `423` (`code: 'record_locked'`)
- THEN `om.crud.conflict` is NOT recorded (`0` increments)

Source: .ai/specs/2026-12-10-crud-conflict-counter-metric.md

## Requirement: Command-level optimistic-lock conflict counting
The system SHALL increment `om.crud.conflict` exactly once with `kind: 'optimistic_lock'` and `path: 'command'` when `assertOptimisticLock`, `enforceRecordGoneIsConflict`, or `optimisticLockConflictFromUniqueViolation` constructs a `409` conflict error, omitting `resource.kind` when none is provided.

### Scenario: Stale command write via `assertOptimisticLock` or `enforceCommandOptimisticLockWithGuards`
- WHEN a command write fails version comparison in `assertOptimisticLock` (directly or via the enterprise `commandOptimisticLockGuardService` rethrow in `enforceCommandOptimisticLockWithGuards`)
- THEN `om.crud.conflict` is recorded exactly once with `{ kind: 'optimistic_lock', path: 'command', 'resource.kind': <resourceKind> }` and NOT duplicated on rethrow or in `handleError`

### Scenario: Concurrent delete detected by `enforceRecordGoneIsConflict`
- WHEN a command cannot find its record and `enforceRecordGoneIsConflict` throws `CrudHttpError(409, ...)`
- THEN `om.crud.conflict` is recorded exactly once with `{ kind: 'optimistic_lock', path: 'command', 'resource.kind': <resourceKind> }`

### Scenario: Create-on-first-save race mapped by `optimisticLockConflictFromUniqueViolation`
- WHEN `optimisticLockConflictFromUniqueViolation` returns a `CrudHttpError(409, ...)` (for example in `feature_toggles/commands/overrides.ts` passing `resourceKind: 'feature_toggles.feature_toggle_override'`)
- THEN `om.crud.conflict` is recorded exactly once with `{ kind: 'optimistic_lock', path: 'command' }` (and `'resource.kind'` only when supplied); callers MUST throw/return the conflict rather than calling the helper speculatively

Source: .ai/specs/2026-12-10-crud-conflict-counter-metric.md

## Requirement: Database constraint 409 conflict counting in CRUD `handleError`
The system SHALL increment `om.crud.conflict` exactly once with `path: 'crud'` and `resource.kind` (when known) when `makeCrudRoute`'s `handleError` maps a PostgreSQL foreign-key violation (`23503`) to `409 FOREIGN_KEY_VIOLATION` (`kind: 'foreign_key_violation'`) or a unique-constraint violation (`23505`) to `409 UNIQUE_VIOLATION` (`kind: 'unique_violation'`).

### Scenario: Foreign-key violation in CRUD handler
- WHEN a CRUD handler throws a PostgreSQL `23503` foreign-key violation handled by `handleError`
- THEN `om.crud.conflict` is recorded exactly once with `{ kind: 'foreign_key_violation', path: 'crud', 'resource.kind': <resourceKind> }`

### Scenario: Unique-constraint violation in CRUD handler
- WHEN a CRUD handler throws a PostgreSQL `23505` unique violation handled by `handleError`
- THEN `om.crud.conflict` is recorded exactly once with `{ kind: 'unique_violation', path: 'crud', 'resource.kind': <resourceKind> }`

Source: .ai/specs/2026-12-10-crud-conflict-counter-metric.md

## Requirement: Telemetry-off and fault-isolation safety
The system SHALL preserve all existing HTTP `409` responses, error throws, and status codes when telemetry is disabled or when a telemetry provider throws while recording `om.crud.conflict`.

### Scenario: Telemetry disabled or sink throws
- WHEN `TELEMETRY_BACKEND` is unset/`noop` (no runtime registered) or `runtime.recordMetric` throws an error
- THEN conflict detection still returns the exact same HTTP `409` response or throws the exact same `CrudHttpError(409, ...)` without turning the conflict into a `500`, and sink failures are reported via guarded `reportTelemetryError` (`module: 'crud'`, `code: 'crud.conflict_metric_failed'`)

## Non-goal boundaries
- Direct `buildOptimisticLockConflictBody` / `OPTIMISTIC_LOCK_CONFLICT_CODE` callers (16 custom sites) are not counted inside the pure body builder.
- Custom `isUniqueViolation` handlers outside `makeCrudRoute`'s `handleError` are not counted automatically.
- Existing HTTP status codes and payloads remain unchanged (including `mutation-facade.ts` returning HTTP `422` `mutation_guard_rejected` for `record_lock_conflict`).

Source: .ai/specs/2026-12-10-crud-conflict-counter-metric.md
