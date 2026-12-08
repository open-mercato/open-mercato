# Execution plan — deterministic id sort in SearchIndexer reindex pagination (#9070)

Issue: #9070
Branch: fix/search-reindex-deterministic-sort

## Goal

Ensure every paginated reindex loop in `SearchIndexer` passes `sort: [{ field: 'id', dir: SortDir.Asc }]` to `queryEngine.query()` so multi-page reindexes (>200 rows) iterate deterministically without overlapping pages or skipping records.

## Scope

- `packages/search/src/indexer/search-indexer.ts` — add `sort: [{ field: 'id', dir: SortDir.Asc }]` to all three paginated reindex loops (`reindexEntity`, `reindexEntityToFulltext`, `reindexEntityToVector`).
- `packages/search/src/__tests__/search-indexer-reindex-pagination.test.ts` — add multi-page regression tests covering `reindexEntity`, `reindexEntityToFulltext` (synchronous and queued via real `handleFulltextIndexJob`), and `reindexEntityToVector` (synchronous and queued).

## Non-goals

- Changes to `HybridQueryEngine` or `BasicQueryEngine` (both already resolve `sort: [{ field: 'id', dir: SortDir.Asc }]` to `ORDER BY "b"."id" asc` / `"<table>"."id" asc` for SQL tables and `${alias}.entity_id` for custom entities).
- Changes to `packages/search/src/vector/services/vector-index.service.ts` (outside this task's file scope; flagged for follow-up).
- Unrelated OpenAPI schema changes from #9851 / #10721.
- Transactional snapshot isolation against concurrent inserts/deletes during reindex.

## Risks

- Adding `ORDER BY id ASC` to offset pagination fixes query-plan ordering drift across pages (confirmed in live PostgreSQL replays on #9070); concurrent writes mid-reindex can still shift offsets (known property of offset pagination, unchanged in scope).
- Tables without an `id` column degrade gracefully in both `HybridQueryEngine` and `BasicQueryEngine` (`resolveBaseColumn` skips missing columns), and `SearchIndexer` itself requires `item.id` on every indexed record.

## Implementation Plan

### Phase 1: Deterministic pagination sort in SearchIndexer

- 1.1 Add `sort: [{ field: 'id', dir: SortDir.Asc }]` to `reindexEntity`, `reindexEntityToFulltext`, and `reindexEntityToVector` in `packages/search/src/indexer/search-indexer.ts`.

### Phase 2: Regression unit tests

- 2.1 Add multi-page pagination regression tests in `packages/search/src/__tests__/search-indexer-reindex-pagination.test.ts` verifying deterministic `id` sort and zero dropped/duplicated records across all three reindex loops (direct and queued modes).

### Phase 3: Validation and PR finalization

- 3.1 Run the full configured validation gate (`validation.commands`) and fix any issues.
- 3.2 Normalize PR body and labels, run `om-auto-review-pr --autofix`, post final summary comment, and mark PR ready.

## Progress

PR: #11977

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Deterministic pagination sort in SearchIndexer

- [x] 1.1 Add deterministic id sort to all paginated reindex loops in search-indexer.ts — 1a72999cf5

### Phase 2: Regression unit tests

- [x] 2.1 Add multi-page reindex pagination regression tests — 86f7d9d93a

### Phase 3: Validation and PR finalization

- [x] 3.1 Run full configured validation gate — 4631b26a37
- [x] 3.2 Run review, finalize labels, and promote PR to ready — 4631b26a37
