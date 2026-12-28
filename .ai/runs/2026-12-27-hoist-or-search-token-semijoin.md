# Execution Plan — Hoist Top-Level Semi-Join for Homogeneous `$or` Search-Token Filters

**Date:** 2026-12-27
**Branch:** `feat/hoist-or-search-token-semijoin`
**Base:** `main`
**Engine:** `om-auto-create-pr (steps: 6, --loop: no)`

## Goal

Hoist a single top-level `b.id IN (...)` multi-field search-token semi-join prefilter in `HybridQueryEngine` for homogeneous `$or` search-token filter groups so PostgreSQL narrows candidate rows via the primary key index before evaluating plaintext `NORMALIZE(NFKD)+...` narrowing predicates, eliminating parallel full-table scans and repeated per-branch `SubPlan`s.

## Scope

- `packages/shared/src/lib/search/tokenProvider.ts` — keep `SearchTokenSubqueryInput` unchanged; add optional `SearchTokenProvider.buildMultiFieldPositiveSubquery?` and `SearchTokenMultiFieldSubqueryInput` (additive, backward-compatible).
- `packages/shared/src/lib/search/tokenLookup.ts` — add `supportsMultiFieldSearchTokenSubquery()` and `buildMultiFieldSearchTokensSubquery()` returning `null` when omitted by legacy v1 providers.
- `packages/search-token-provider-postgres/src/types.ts` — mirror `SearchTokenMultiFieldSubqueryInput` and optional `buildMultiFieldPositiveSubquery?` on `SearchTokenProvider`.
- `packages/search-token-provider-postgres/src/read.ts` & `src/index.ts` — implement `buildMultiFieldPositiveSubquery` via a shared internal helper (compact_v2 single-word `distinct`, compact_v2 multi-word `GROUP BY entity_id, field HAVING ...`, partial dictionary resolution, and legacy `field IN (...) GROUP BY entity_id, field HAVING ...`).
- `packages/core/src/modules/query_index/lib/engine.ts` — gate homogeneous `$or` hoisting on `supportsMultiFieldSearchTokenSubquery()`, calling `buildMultiFieldSearchTokensSubquery` for Case A (all plaintext-narrowed) and Case B (all encrypted/un-narrowed), falling back cleanly to per-branch single-field compilation for legacy providers or ineligible `$or` groups while keeping `COUNT(*)` and deferred `LEFT JOIN entity_indexes` (`orGroupsRowsetDependent === false`) consistent.
- `.ai/specs/2026-12-07-search-token-providers.md` & `BACKWARD_COMPATIBILITY.md` — document the optional `buildMultiFieldPositiveSubquery?` contract and legacy single-field fallback.
- Unit tests in `packages/search-token-provider-postgres/src/__tests__/read.test.ts` and `packages/core/src/modules/query_index/__tests__/search-tokens-uncorrelated.test.ts`.
- Real-Postgres integration tests in `packages/core/src/modules/query_index/__tests__/hybrid-engine-or-token-semijoin.pg.test.ts`.

## Non-Goals

- Do not alter `buildCompactMultiWordHavingSql` (`bit_or` vs `count(distinct)`).
- Do not add DB migrations or new indexes (`search_tokens_covering_lookup_idx` already covers `(tenant_id, token_hash, entity_type, field, organization_id) INCLUDE (entity_id)`).
- Do not disable parallel query or modify `catalog/api/variants/route.ts`.

## Implementation Plan

### Phase 1: Multi-field search-token subquery contract and PostgreSQL provider

- **1.1** Extend `SearchTokenSubqueryInput` in `packages/shared` and `packages/search-token-provider-postgres` with optional `fields?: readonly string[]` and forward it through `tokenLookup.ts` and `read.ts` (`buildPositiveSubquery`).
- **1.2** Add unit tests in `packages/search-token-provider-postgres/src/__tests__/read.test.ts` covering compact_v2 single-word & multi-word multi-field queries, partial `fieldIds` resolution, zero resolved `fieldIds`, and legacy mode multi-field queries.

### Phase 2: Homogeneous `$or` semi-join hoisting in `HybridQueryEngine`

- **2.1** Wire optional `fields` into `buildSearchTokensPredicate`/`buildSearchTokensSub` and implement strict guard-railed hoisting in `applyOrGroupedBaseFilters` for Case A (all plaintext-narrowed) and Case B (all un-narrowed/encrypted), falling back cleanly on any mixed or ineligible `$or`.
- **2.2** Add unit tests in `packages/core/src/modules/query_index/__tests__/search-tokens-uncorrelated.test.ts` verifying Case A, Case B, mixed/ineligible fallback cases, and `COUNT(*)` parity.

### Phase 3: Real-Postgres integration tests and full validation

- **3.1** Add `packages/core/src/modules/query_index/__tests__/hybrid-engine-or-token-semijoin.pg.test.ts` covering cross-field non-match (`GROUP BY entity_id, field`), single-field multi-word match, partial dictionary resolution, and `EXPLAIN` single semi-join plan shape.
- **3.2** Run full validation gate, self-review via `om-auto-review-pr --autofix`, and finalize the PR.

## Risks

- **Cross-field token mixing on multi-word queries:** Mitigated by `GROUP BY entity_id, field` (never `GROUP BY entity_id` alone when querying multiple fields) and an explicit real-Postgres regression test.
- **Partial `search_token_fields` dictionary coverage:** Some `$or` fields (e.g. `barcode`) may not exist in `search_token_fields` yet; mitigated by filtering to resolved field IDs and returning `{ kind: 'never' }` only when zero fields resolve.
- **Mixed or policy-bypassed `$or` groups:** Mitigated by strict homogeneity guard rails (all single-base-column `like`/`ilike`, identical normalized `tokens`/`hashes`/`narrowing`, non-bypassed, non-aggregate) that fall back cleanly to existing per-branch compilation.

## Progress

PR: #14581

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Multi-field search-token subquery contract and PostgreSQL provider

- [x] 1.1 Extend SearchTokenSubqueryInput and Postgres buildPositiveSubquery for multi-field queries — a76c7741e43
- [x] 1.2 Add multi-field buildPositiveSubquery unit tests in read.test.ts — a800b786a79

### Phase 2: Homogeneous `$or` semi-join hoisting in `HybridQueryEngine`

- [x] 2.1 Implement homogeneous `$or` search-token hoisting in HybridQueryEngine — b42dcc3c260
- [x] 2.2 Add unit tests for hoisted `$or`, mixed fallbacks, and COUNT parity — c79a20793e2

### Phase 3: Real-Postgres integration tests and full validation

- [x] 3.1 Add real-Postgres integration tests for cross-field semantics and EXPLAIN plan shape — 17b5dff63d4
- [x] 3.2 Run full validation gate, review pass, and finalize PR — 8f4022c85fe
