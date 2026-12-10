# Execution Plan: CRUD Conflict Counter Metric (`om.crud.conflict`)

Source doc: .ai/specs/2026-12-10-crud-conflict-counter-metric.md
Issue: #12177
Spec PR: #12183

## Goal

Emit an additive OpenTelemetry counter `om.crud.conflict` (`unit: '{conflict}'`, labels `kind`, `path`, optional `resource.kind`) exactly once for every optimistic-lock, enterprise record-lock, unique-violation, and foreign-key-violation HTTP 409 conflict across CRUD and command paths, with unit tests, documentation, and capability archive.

## Scope

- `packages/shared/src/lib/crud/conflict-metrics.ts` (new helper on top of `recordTelemetryMetric`)
- `packages/shared/src/lib/crud/mutation-guard-registry.ts` and `packages/shared/src/lib/crud/mutation-guard.ts`
- `packages/shared/src/lib/crud/optimistic-lock-command.ts`
- `packages/shared/src/lib/crud/factory.ts`
- Unit tests in `packages/shared/src/lib/crud/__tests__/` and `packages/enterprise/src/modules/record_locks/__tests__/`
- Docs in `packages/telemetry/README.md` and `apps/docs/docs/framework/data-integrity/concurrency-locking.mdx`
- Capability archive `.ai/specs/capabilities/crud-conflict-metrics.md`

## Non-goals

- No changes to `apps/mercato/src/app/api/[...slug]/route.ts` or its `packages/create-app` template copy.
- No changes to HTTP status codes or JSON response payloads.
- No tenant, organization, record, or user IDs in metric labels.
- HTTP `423` `record_locked` responses are excluded.

## Risks

- Double-counting across CRUD guard, enterprise keep-mine floor override, command guard rethrow, and `handleError` — mitigated by counting at single non-overlapping boundaries and proving exact-once counts in unit tests.
- Telemetry sink failure turning a 409 into a 500 — mitigated by `try/catch` + guarded `reportError` inside `recordCrudConflict`.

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
- [x] 2.3 Document `om.crud.conflict` in `packages/telemetry/README.md` and `concurrency-locking.mdx` — 378f2c4b39
- [x] 2.4 Archive `crud-conflict-metrics` capability spec — 1b07749ce5
