# Execution Plan: Avoid per-row key/kind resolution and full sort in `custom_entities_storage` encrypted scans

- **Issue:** #13739
- **Branch:** `fix/custom-entities-storage-scan-cache-topk`
- **Base branch:** `main`
- **Owner:** kmrosiek

## Goal

Eliminate per-row field-descriptor reconstruction, per-row tenant DEK lookups, and full in-memory sorting in `HybridQueryEngine`'s `custom_entities_storage` `scanPlaintext` path while preserving sort order, tie-breaking, multi-org kind isolation, mid-scan key rotation safety, and fail-closed encryption semantics.

## Scope

- `packages/core/src/modules/query_index/lib/engine.ts` (`queryCustomEntity` / `decryptRow` and `scanPlaintext` pagination, lines `3335–3404`, plus unused import cleanup)
- `packages/core/src/modules/query_index/__tests__/hybrid-engine.test.ts` (unit tests inside `describe('HybridQueryEngine custom-document encryption (#7810)', ...)`)

### Non-goals

- Do not split `custom_entities_storage` into a two-phase query or narrow `applySelection`.
- Do not change the signature or behavior of `decryptCustomEntityDocument` in `packages/shared/src/lib/encryption/customEntityDoc.ts`.
- Do not modify standard `BasicQueryEngine` / `HybridQueryEngine` phase-1 paths.
- Do not implement Phase 2 options from #11486 (`worker_threads`, process-local plaintext sort-key cache, stored derived sort keys, UI row-count guard) or mixed encrypted + `cf:` sorts.

## Implementation Plan

### Phase 1: Optimize `custom_entities_storage` encrypted scan in `HybridQueryEngine`

- **1.1** Cache field descriptors (`CustomEntityDocumentField[]`) per `(tenantId, organizationId)` scope in `queryCustomEntity`, share a scan-local DEK cache across `decryptRow` calls with in-flight coalescing so concurrent rows in the first chunk share one lookup, never pin `null` entries, and evict + retry once with a fresh cache when a cached DEK throws or leaves protected ciphertext sealed.
- **1.2** Replace `sortRowsInMemory(...).slice(...)` with `selectSortedPage(candidates, resolvedSorts, page, pageSize)` after `assertCustomDocumentPlaintext` and `const total = candidates.length`, and remove the unused `sortRowsInMemory` import.

### Phase 2: Unit tests and validation

- **2.1** Add unit tests in `packages/core/src/modules/query_index/__tests__/hybrid-engine.test.ts` covering shared DEK caching across rows, multi-org field-kind isolation, mid-scan key rotation recovery, non-pinning of `null` cache lookups, top-k vs full-sort page parity across the `limit * 4 <= total` boundary, and fail-closed regression on sealed sort values / unavailable keys.
- **2.2** Run scoped validation (`hybrid-engine.test.ts`, scoped `@open-mercato/core` typecheck, ESLint on changed files) and the configured verification checks.

## Risks

- Concurrent rows in the first `mapWithConcurrencyYielding` chunk (`DECRYPT_CONCURRENCY = 8`) could race on an empty `dekCache` and issue redundant DEK lookups unless cold lookups are coalesced per tenant.
- A mid-scan key rotation can cause `decryptWithOtherReadKeys` to return `null` when `current.key !== triedKey`; evicting only the matching stale key and retrying once with a fresh cache prevents false failures without doubling cold-path lookups or pinning `null`.
- A KMS outage starting mid-scan may not fail rows that decrypt with an already-held scan-local key, while any row needing a fresh lookup or retry still fails closed (same approved trade-off as PR #13368).

## Progress

PR: #13740

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Optimize `custom_entities_storage` encrypted scan in `HybridQueryEngine`

- [x] 1.1 Cache per-scope field descriptors and scan-local DEK with rotation retry in `decryptRow` — 09b2fed46a0, 7b1267e6f54
- [x] 1.2 Replace `sortRowsInMemory` slice with `selectSortedPage` in `scanPlaintext` — 0545ea4ea2a

### Phase 2: Unit tests and validation

- [x] 2.1 Add unit tests for DEK caching, scope isolation, rotation, null recovery, page parity, and fail-closed behavior — 6241757965f
- [x] 2.2 Run scoped validation and verification gate — verified (query_index Jest 86/86 suites / 967 tests, ESLint 0 errors, build:packages + generate + @open-mercato/core typecheck + build)
- [x] Post-review fix: replace one-letter loop variables in new unit tests — 80f483551e4
