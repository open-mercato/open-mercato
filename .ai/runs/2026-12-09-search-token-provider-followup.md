# Execution Plan — Search-token provider follow-up fixes (PR #12074 review)

**Source doc:** `.ai/specs/2026-12-07-search-token-providers.md`  
**Base branch:** `main` (`27027ca4e6`, merged PR #12074)  
**Target branch:** `fix/search-token-provider-followup`  
**Runner mode:** Local (`yarn ...`, PostgreSQL available via `mercato-postgres`)

## Goal

Close all 8 actionable follow-up items surfaced by the post-merge code review (`01e86e01`) and meta-review (`c310026f`) of PR #12074 (`@open-mercato/search-token-provider-postgres`): read-path partial-failure fan-out, empty `legacyHashes` fail-closed guards, deterministic deadlock-free advisory locking and explicit `input.trx` handling in `replaceForBatch`, accurate PR CI selection and stale-`dist/` protection for `packed.smoke.test.ts`, typed error propagation in `dynamicLoader.ts`, missing required test field in `core.test.ts`, SQL boundary regex hardening, and `kysely` peer-dependency doc alignment.

## Scope

- `packages/search-token-provider-postgres/src/{read,locks,write}.ts` and tests (`read.test.ts`, `core.test.ts`, `packed.smoke.test.ts`, plus PostgreSQL concurrency test).
- `packages/shared/src/lib/bootstrap/dynamicLoader.ts` and `dynamicLoader.searchTokenProviders.test.ts`.
- `scripts/ci/run-related-unit-tests.mts`, `scripts/__tests__/run-related-unit-tests.test.ts`, and `scripts/repo-wide-guards.mjs`.
- `packages/core/src/__tests__/search-token-sql-boundary.test.ts`.
- `.ai/specs/2026-12-07-search-token-providers.md` and `.ai/runs/2026-12-09-search-token-providers.md`.

### Non-goals

- No changes to public `SearchTokenProvider` or `SearchTokenHostCallbacks` contract signatures (`BACKWARD_COMPATIBILITY.md` preserved).
- No revert of harmless `\u2014` → `—` formatting in `packages/create-app/agentic/shared/ai/harness/cases.json` already merged in PR #12074.
- Pre-existing limitations explicitly deferred outside this follow-up: `availability.ts` `presenceCache` in transactions, unchunked `IN (ids)` >65k parameters, `findEntityIdsBySearchTokensAcrossSources` empty-token identifier validation order, and strict PnP `kysely` resolution.

## Implementation Plan

### Phase 1: Harden read-path concurrency and legacy hash guards
- **1.1** Add `failed` stop flag to `mapWithConcurrency` in `packages/search-token-provider-postgres/src/read.ts` so a partial/per-tenant key resolution error stops remaining workers from draining the rest of the tenant page, with a unit test in `read.test.ts`.
- **1.2** Add fail-closed empty `legacyHashes` guards in `buildPositiveSubquery` (`{ kind: 'never' }`) and `findEntityIds` (`[]`) for legacy storage modes, with unit tests in `read.test.ts`.

### Phase 2: Unify `replaceForBatch` transaction handling and deadlock-free advisory locking
- **2.1** Propagate explicit `inCallerTx = Boolean(input.trx) || isTransactionalExecutor(executor)` through `runReadCommittedTransaction`, `runInTransactionIfNeeded`, `replaceForBatch`, `writeCompactBatchToTable`, and `replaceLegacyBatch`, with unit tests verifying explicit `input.trx` without `.isTransaction` never opens nested transactions.
- **2.2** When `replaceForBatch` runs inside a caller transaction (`inCallerTx`) in `compact_v2` or `legacy_v1_with_shadow`, collect all shadow lock keys across `excludedRecords` and every `entityType` group once, acquire them in a single sorted `acquireShadowLockKeys` call before deletes/writes, skip redundant per-entity lock calls, and iterate `byEntity` in deterministic sorted `entityType` order; add unit and PostgreSQL concurrency tests.

### Phase 3: Fix `packed.smoke.test.ts` PR CI selection and local stale-`dist/` guard
- **3.1** Add a declarative cross-workspace trigger in `scripts/ci/run-related-unit-tests.mts` so changes in `packages/shared`, `packages/kms-driver-vault`, or `packages/search-token-provider-postgres` schedule `packages/search-token-provider-postgres/src/__tests__/packed.smoke.test.ts` without polluting `REPO_WIDE_GUARDS`, update the rationale comment in `scripts/repo-wide-guards.mjs`, and add unit tests in `scripts/__tests__/run-related-unit-tests.test.ts`.
- **3.2** Check `src/` + `package.json` vs `dist/` mtimes in `packed.smoke.test.ts` so stale local `dist/` fails fast with a clear message (with `OM_PACKED_SMOKE_AUTOBUILD=1` opt-in) instead of silently packing stale artifacts or racing parallel `yarn test` builds.

### Phase 4: Apply low-severity follow-up fixes and documentation alignment
- **4.1** Preserve typed `SearchTokenProviderError` in `readNodeSearchTokenProviderManifest` (`packages/shared/src/lib/bootstrap/dynamicLoader.ts`) matching the web loader, with a unit test in `dynamicLoader.searchTokenProviders.test.ts`.
- **4.2** Supply required `buildEligibilityPredicate` in `packages/search-token-provider-postgres/src/__tests__/core.test.ts`.
- **4.3** Harden `SQL_TABLE_REFERENCE_PATTERN` (optional schema prefix, `sql.table(...)`) and bare `'crypto'` check in `packages/core/src/__tests__/search-token-sql-boundary.test.ts`, and update `kysely` peer-dependency notes in `.ai/specs/2026-12-07-search-token-providers.md` and `.ai/runs/2026-12-09-search-token-providers.md`.

## Risks

- `replaceForBatch` touches the hot-path write/locking flow (`excludedBuckets`, `emptyBuckets`, `scopeDeleteToDocFields`, `legacy_v1_with_shadow`, `withStorageModeRetry`): mitigated by preserving non-transactional locking behavior unchanged, acquiring exact lock keys in ascending hash order for `inCallerTx`, and verifying with both unit tests and a real PostgreSQL concurrency test.
- `run-related-unit-tests.mts` changes affect PR CI test selection: mitigated by keeping the trigger strictly scoped to the 3 relevant workspaces and covering positive and negative cases in `scripts/__tests__/run-related-unit-tests.test.ts`.
- `packed.smoke.test.ts` stale-`dist/` check must not trigger false failures in CI where `build-artifacts` are unpacked: mitigated by only flagging when a source file mtime is strictly newer than the newest `dist/` mtime (and bypassing/respecting CI artifacts where `dist/` was built after checkout).

## Progress
PR: #12087

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Harden read-path concurrency and legacy hash guards

- [x] 1.1 Stop parallel `mapWithConcurrency` workers on first error in `read.ts` with partial-failure regression test — `ace9ca04fb`
- [x] 1.2 Guard empty `legacyHashes` in `buildPositiveSubquery` and `findEntityIds` with fail-closed unit tests — `ace9ca04fb`

### Phase 2: Unify `replaceForBatch` transaction handling and deadlock-free advisory locking

- [x] 2.1 Propagate explicit `inCallerTx` through `locks.ts` and `write.ts` batch helpers with unit tests — `3583c1bc6a`
- [x] 2.2 Acquire all shadow advisory locks once in sorted hash order for multi-entity caller transactions in `replaceForBatch` with unit and PostgreSQL concurrency tests — `3583c1bc6a`

### Phase 3: Fix `packed.smoke.test.ts` PR CI selection and local stale-`dist/` guard

- [x] 3.1 Wire cross-workspace trigger for `packed.smoke.test.ts` in `scripts/ci/run-related-unit-tests.mts`, update `scripts/repo-wide-guards.mjs` rationale, and add unit tests — `f7dcf6a6a8`
- [x] 3.2 Guard `packed.smoke.test.ts` against silently packing stale local `dist/` without racing parallel builds — `f7dcf6a6a8`

### Phase 4: Apply low-severity follow-up fixes and documentation alignment

- [x] 4.1 Preserve typed `SearchTokenProviderError` in `readNodeSearchTokenProviderManifest` with unit test — `335dda8945`
- [x] 4.2 Supply missing `buildEligibilityPredicate` in `packages/search-token-provider-postgres/src/__tests__/core.test.ts` — `335dda8945`
- [x] 4.3 Harden `search-token-sql-boundary.test.ts` regexes and align `kysely` peer-dependency notes in spec/run docs — `335dda8945`
