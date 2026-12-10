# Execution Plan: CRUD Conflict Counter Metric (`om.crud.conflict`)

Source doc: .ai/specs/2026-12-10-crud-conflict-counter-metric.md
Issue: #12177
Spec PR: #12183

## Goal

Emit an additive OpenTelemetry counter `om.crud.conflict` (`unit: '{conflict}'`, labels `kind`, `path`, optional `resource.kind`) exactly once for every optimistic-lock, enterprise record-lock, unique-violation, and foreign-key-violation HTTP 409 conflict across CRUD and command paths, with unit tests, documentation, and capability archive.

## Scope

- `packages/shared/src/lib/crud/optimistic-lock-headers.ts` (shared `RECORD_LOCK_CONFLICT_CODE` constant) & `packages/ui/src/backend/utils/optimisticLock.ts` (STABLE re-export)
- `packages/shared/src/lib/crud/conflict-metrics.ts` (new helper on top of `recordTelemetryMetric` + `reportTelemetryError`) and explicit `./lib/crud/conflict-metrics` export in `packages/shared/package.json`
- `packages/shared/src/lib/crud/mutation-guard-registry.ts`, `packages/shared/src/lib/crud/form-sections/mutation-facade.ts`, and `packages/shared/src/lib/crud/mutation-guard.ts`
- `packages/shared/src/lib/crud/optimistic-lock-command.ts` and `packages/core/src/modules/feature_toggles/commands/overrides.ts` (`OVERRIDE_RESOURCE_KIND`)
- `packages/shared/src/lib/crud/factory.ts`
- Tests in `packages/shared/src/lib/crud/__tests__/`, `packages/shared/src/lib/crud/form-sections/__tests__/`, `packages/core/src/modules/{feature_toggles,workflows,dictionaries}/`, `packages/enterprise/src/modules/record_locks/__tests__/`, and `packages/telemetry/src/__tests__/otlp-integration.test.ts`
- Docs in `packages/telemetry/README.md` and `apps/docs/docs/framework/data-integrity/concurrency-locking.mdx`
- Capability archive `.ai/specs/capabilities/crud-conflict-metrics.md`

## Non-goals

- No changes to `apps/mercato/src/app/api/[...slug]/route.ts` or its `packages/create-app` template copy.
- No changes to HTTP status codes or JSON response payloads (including `mutation-facade.ts` preserving HTTP `422` `mutation_guard_rejected` for `record_lock_conflict`).
- No tenant, organization, record, or user IDs in metric labels.
- HTTP `423` `record_locked` responses are excluded.
- Direct `buildOptimisticLockConflictBody` / `OPTIMISTIC_LOCK_CONFLICT_CODE` call sites (16 custom sites) and custom `isUniqueViolation` handlers outside `makeCrudRoute` are excluded; `optimisticLockConflictFromUniqueViolation` carries a non-speculative side-effect contract.

## Risks

- Double-counting across CRUD guard, `mutation-facade.ts`, enterprise keep-mine floor override, command guard rethrow, and `handleError` — mitigated by counting at single non-overlapping boundaries and proving exact-once counts in unit and route tests.
- Telemetry sink failure turning a 409 into a 500 — mitigated by `try/catch` + guarded `reportTelemetryError` (`module: 'crud'`, `code: 'crud.conflict_metric_failed'`) inside `recordCrudConflict`.

## Progress

PR: #12185

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Conflict metric helper and emission sites

- [x] 1.1 Add `conflict-metrics.ts` helper on top of `recordTelemetryMetric` — c76c1a5feb
- [x] 1.2 Wire guard-level 409 conflict counting in `runMutationGuards` and `validateCrudMutationGuard` — 657e6d10ad
- [x] 1.3 Wire command-level 409 conflict counting in `optimistic-lock-command.ts` — c53f6351c0
- [x] 1.4 Wire FK and unique 409 conflict counting in `factory.ts` `handleError` — 5417e4888f

### Phase 2: Unit tests, documentation, and Delta archive

- [x] 2.1 Add shared CRUD and command conflict counter unit tests — ad1082eeed
- [x] 2.2 Add enterprise `record_locks` conflict counter unit tests (keep-mine = 0, record_lock = 1, 423 = 0) — 52943766a5
- [x] 2.3 Add Step 2.3 route/legacy-guard/feature-toggles and OTLP exporter tests, and resolve Pre-Implementation Spec Audit P1–P3 findings (explicit `./lib/crud/conflict-metrics` export, `OVERRIDE_RESOURCE_KIND` in `overrides.ts`, `mutation-facade.ts` single-point counting, `reportTelemetryError`, `RECORD_LOCK_CONFLICT_CODE` deduplication, spec & docs sync)
- [x] 2.4 Document `om.crud.conflict` in `packages/telemetry/README.md` and `concurrency-locking.mdx` — 378f2c4b39
- [x] 2.5 Archive `crud-conflict-metrics` capability spec — 1b07749ce5
