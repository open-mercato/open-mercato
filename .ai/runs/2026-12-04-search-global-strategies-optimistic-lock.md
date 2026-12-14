# Execution plan — optimistic lock for Global Search strategy settings

Issue: #11622

## Goal

Stop a stale Settings → Search page from silently overwriting another admin's Global Search strategy change: the save answers 409 when the stored setting changed since the page loaded.

## Scope

- `packages/search/src/modules/search/lib/global-search-config.ts` — resolve also returns `updatedAt`; save returns the stored record.
- `packages/search/src/modules/search/api/settings/global-search/route.ts` — GET/POST return `updatedAt`; POST enforces `enforceCommandOptimisticLockWithGuards` against the same record GET resolves (tenant row, else inherited instance row).
- `packages/search/src/modules/search/api/openapi.ts` — optional `updatedAt`, 409 response.
- `SearchSettingsPageClient.tsx` — keep `updatedAt`, send the lock header, surface conflicts with `surfaceRecordConflict` and reload.
- Tests: route unit tests; integration test with a stale write.

## Non-goals

- Fulltext and vector-store settings on the same page.
- Atomic compare-and-set inside `ModuleConfigService` (read-then-write is accepted, as in `inbox_ops` settings).
- A lock for the very first save when no row exists yet (`source: env`, `updatedAt: null`): the helper is a no-op without a current version.

## Implementation Plan

### Phase 1: Server

- 1.1 Return `updatedAt` from the config resolver and save helper.
- 1.2 Enforce the lock in POST, return `updatedAt` from GET/POST, document 409 in OpenAPI.
- 1.3 Route unit tests (stale → 409 unchanged, no header → 200, matching → 200).

### Phase 2: Page and integration test

- 2.1 Page sends the lock header, tracks `updatedAt`, surfaces conflicts.
- 2.2 Integration test: two writes from the same initial version, the second gets 409.

## Risks

- Contract change is additive (new response field, new 409 only when the client sends the header).
- GET and POST must resolve the version the same way, or the first tenant save after inheriting the instance row would falsely 409.

## Progress

PR: #11682

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Server

- [x] 1.1 Return updatedAt from the config resolver and save helper — 7d6688b21b
- [x] 1.2 Enforce the lock in POST and document 409 — aa741082a2
- [x] 1.3 Route unit tests — 7e65d23417

### Phase 2: Page and integration test

- [x] 2.1 Page sends the lock header and surfaces conflicts — d727ca6f15
- [x] 2.2 Integration test for a stale write — cbb4da1890
