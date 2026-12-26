# Execution Plan — Defer `LEFT JOIN entity_indexes` Past `ORDER BY ... LIMIT` in `HybridQueryEngine`

Source doc: .ai/specs/2026-12-26-query-engine-defer-entity-indexes-join.md
Issue: #14404

## Goal

Eliminate unconditional pre-`LIMIT` `LEFT JOIN entity_indexes AS ei` in `HybridQueryEngine.queryCore` (`!requiresPlaintextSort` branch) via Path A (projection pruning when no `cf:*` fields are selected) and Path B1 (single-query deferred join with `LIMIT`/`OFFSET` + `row_number() OVER ()` for organization-scoped `cf:*` projections), preserving identical semantics and eliminating top-N temp-file disk spills.

## Scope

- `packages/core/src/modules/query_index/lib/engine.ts`: Path A (`pruned`), Path B1 (`deferred`), and legacy (`legacy`) routing in `HybridQueryEngine.queryCore` + additive `dataShape` debug/profiler telemetry.
- `packages/core/src/modules/query_index/__tests__/hybrid-engine.test.ts`: subquery unwrapping in `createFakeKysely` + unit tests for Path A, Path B1, narrow `opts.fields`, and all legacy fallback predicates.
- `packages/core/src/modules/query_index/__tests__/hybrid-engine-accent-search.test.ts`: update three non-CF data-query selectors to assert Path A (`pruned`, no `entity_indexes` join).
- `packages/core/src/modules/query_index/__tests__/large-in-filter.pg.test.ts`: update stale unconditional-join comment at line 50.
- `packages/core/src/modules/query_index/__tests__/deferred-entity-indexes-join.pg.test.ts`: new `OM_PG_INTEGRATION=1` testcontainers PostgreSQL parity matrix + live `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)` assertions.
- `apps/docs/docs/framework/database/hybrid-query-engine.mdx`: document Path A/B1/legacy routing and `dataShape` observability metadata.
- `.ai/specs/2026-12-26-query-engine-defer-entity-indexes-join.md`: include the approved spec file in the PR per user request.

## Non-goals

- Fixing the separate `entity_indexes` reindexer bug on org-less tables (`reindexer.ts:557–563`, `batch.ts:397–402`).
- Deferring `LEFT`-typed `preparedCfSources` (`customFieldSources`).
- Deep `OFFSET` / cursor-keyset pagination rewrite.
- Any schema, migration, HTTP API, or UI change.

## Risks

- Wide blast radius across list queries in `catalog`, `customers`, `sales`, `wms`, etc. — mitigated by strict fail-closed eligibility gate (`cfSortKeys.length === 0 && !needsIndexRowset && preparedCfSources.length === 0`, plus `hasOrganizationColumn && columns.has('id') && !columns.has(DEFERRED_PAGE_ORDER_ALIAS)` for Path B1), verbatim reuse of `applyCountShape`/`applyEntityIndexesJoin`/`applySelection`/`applySort`, unit tests, and live PostgreSQL parity + `EXPLAIN (ANALYZE, BUFFERS)` suite.
- Narrow `opts.fields` omitting join keys (`id`, `organization_id`, `tenant_id`) — mitigated by always projecting join keys in `innerFieldSet` and restricting outer `SELECT` to `selectFields`.

## Implementation Plan

### Phase 1: Core `HybridQueryEngine` Path A & Path B1 Routing, Unit Tests & Docs

- Step 1.1: Add `DEFERRED_PAGE_ALIAS` / `DEFERRED_PAGE_ORDER_ALIAS`, Path A (`pruned`) & Path B1 (`deferred`) routing, and `dataShape` telemetry in `packages/core/src/modules/query_index/lib/engine.ts`.
- Step 1.2: Update `createFakeKysely` and existing assertions in `hybrid-engine.test.ts` & `hybrid-engine-accent-search.test.ts`, and add targeted unit tests for Path A, Path B1, narrow fields, and all fallback triggers.
- Step 1.3: Update `apps/docs/docs/framework/database/hybrid-query-engine.mdx` and stale comment in `large-in-filter.pg.test.ts`.

### Phase 2: PostgreSQL Parity & `EXPLAIN (ANALYZE, BUFFERS)` Integration Suite

- Step 2.1: Create `packages/core/src/modules/query_index/__tests__/deferred-entity-indexes-join.pg.test.ts` with full parity matrix (including org-less multi-org reindex) and live `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)` assertions.
- Step 2.2: Run `OM_PG_INTEGRATION=1` suite against PostgreSQL via testcontainers and verify all parity and zero-spill assertions pass.

### Phase 3: Validation, Review & Finalize

- Step 3.1: Run scoped build, typecheck, and query_index test suite, then run `om-auto-review-pr --autofix` and finalize the PR.

## Progress

PR: #14463

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Core HybridQueryEngine Path A & Path B1 Routing, Unit Tests & Docs

- [x] 1.1 Add Path A (pruned) and Path B1 (deferred) routing + dataShape telemetry in engine.ts — 43d7b245231
- [x] 1.2 Update Kysely test double, existing test assertions, and add unit tests in query_index/__tests__/ — f231776deed
- [x] 1.3 Update hybrid-query-engine.mdx docs and stale comment in large-in-filter.pg.test.ts — cf0e6ae16ac

### Phase 2: PostgreSQL Parity & EXPLAIN (ANALYZE, BUFFERS) Integration Suite

- [x] 2.1 Create deferred-entity-indexes-join.pg.test.ts parity matrix and live EXPLAIN (ANALYZE, BUFFERS) assertions — b8e586405f2
- [x] 2.2 Run OM_PG_INTEGRATION=1 PostgreSQL parity & EXPLAIN test suite — b8e586405f2

### Phase 3: Validation, Review & Finalize

- [x] 3.1 Run scoped build, typecheck, and query_index test verification — 8c1503b0e15
