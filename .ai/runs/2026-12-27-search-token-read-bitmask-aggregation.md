# Execution Plan — Search Token Read Bitmask Aggregation

## Goal

Eliminate PostgreSQL `Sort` + `GroupAggregate` disk spills on multi-word `compact_v2` search-token read/filter queries in `packages/search-token-provider-postgres/src/read.ts` by porting the `bit_or` + `bit_count` bitmask aggregation pattern from `ranked.ts` (PR #14080).

## Scope

- `packages/search-token-provider-postgres/src/bitmask.ts` (new internal helper): export `MAX_BITMASK_WORD_SLOTS = 62` and `buildCompactWordSlotCountExpr`.
- `packages/search-token-provider-postgres/src/ranked.ts`: reuse shared `MAX_BITMASK_WORD_SLOTS` and `buildCompactWordSlotCountExpr` without altering behavior or emitted SQL.
- `packages/search-token-provider-postgres/src/read.ts`:
  - Update `buildCompactWordSlotCaseSql` to emit `= <hash>::bigint` for single-hash slots and `= any(<hashes>::bigint[])` for multi-hash slots with `::integer` slot values.
  - Update `buildCompactMultiWordHavingSql` to emit `coalesce(bit_count((bit_or(1::bigint << (<slotCase>)))::bit(64)), 0) >= <wordCount>` when `hashesByWord.length <= 62`, keeping existing `count(distinct ...)` fallback for `> 62`.
  - Update `unnest` and cross-tenant `word_slot` `HAVING` clauses (`findCompactEntityIdsCrossTenant` and `findEntityIdsAcrossSources`) to use the same bitmask aggregation for `<= 62` word slots and fall back to `count(distinct ...)` for `> 62`.
  - Leave all `legacy` storage mode paths untouched.
- `packages/search-token-provider-postgres/src/__tests__/read.test.ts`: update existing compact_v2 multi-word SQL assertions and add comprehensive unit coverage for single-key, multi-key, 62/63 boundaries, and `unnest`/cross-tenant paths.
- `packages/search-token-provider-postgres/src/__tests__/read.pg.test.ts`: add PostgreSQL integration tests verifying exact result parity (multi-word, duplicate rows, multi-key rotation, `not_ilike` exclusion, `> 62` fallback) and `EXPLAIN` confirming `HashAggregate` on multi-word `buildPositiveSubquery`.

## Non-goals

- Changing `ranked.ts` behavior or SQL output.
- Changing `HybridQueryEngine` `$or` query shape.
- Adding DB migrations or altering the `search_tokens` schema.
- Modifying `legacy` storage mode queries.

## Implementation Plan

### Phase 1: Shared bitmask helper and compact_v2 read paths

1. Extract `MAX_BITMASK_WORD_SLOTS = 62` and `buildCompactWordSlotCountExpr` into `packages/search-token-provider-postgres/src/bitmask.ts`, and wire `ranked.ts` to import them with zero behavior/SQL change.
2. Update `buildCompactWordSlotCaseSql`, `buildCompactMultiWordHavingSql`, and `unnest`/word-slot `HAVING` clauses in `packages/search-token-provider-postgres/src/read.ts`, verifying all 5 call sites of `buildCompactMultiWordHavingSql` plus cross-tenant `word_slot` aggregations.

### Phase 2: Unit tests, PostgreSQL parity/EXPLAIN verification, and validation

1. Update existing compact_v2 multi-word assertions in `read.test.ts` and add unit tests covering single-key, multi-key, 62-word bitmask boundary, 63-word `count(distinct ...)` fallback, and `unnest`/cross-tenant paths; verify affected test suites.
2. Add `read.pg.test.ts` covering real PostgreSQL execution parity and `EXPLAIN` `HashAggregate` verification, and run it against a live PostgreSQL instance.
3. Run the configured validation gate and verify everything passes cleanly.

## Risks

- Signed `int8` shift overflow if word slot >= 62: mitigated by `MAX_BITMASK_WORD_SLOTS = 62` (slots `0..61`, matching `ranked.ts`) and explicit boundary tests at 62 and 63 words.
- Type inference on parameterized `CASE ... THEN $n` inside `1::bigint << (...)`: mitigated by explicit `::integer` casts matching `ranked.ts` and verified on real PostgreSQL.
- Existing tests asserting `count(distinct` on compact_v2 queries: audited via repo-wide search; only `read.test.ts` asserts it on compact_v2 paths.

## Progress

PR: #14580

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Shared bitmask helper and compact_v2 read paths

- [x] 1.1 Share MAX_BITMASK_WORD_SLOTS and bitmask count helper between ranked.ts and read.ts — e97cfacc414
- [x] 1.2 Port bit_or/bit_count bitmask aggregation to read.ts compact_v2 HAVING paths — 8d5dd70fb12

### Phase 2: Unit tests, PostgreSQL parity/EXPLAIN verification, and validation

- [x] 2.1 Update and expand unit tests in read.test.ts and verify affected test suites — a19d54d4c2c
- [x] 2.2 Add PostgreSQL parity and EXPLAIN HashAggregate tests in read.pg.test.ts and run against live PG — e21c724eb55
- [x] 2.3 Run full validation gate — verified (build:packages 135/135, generate, i18n checks, typecheck 137/137, affected unit + PG17 suites + build:app)
