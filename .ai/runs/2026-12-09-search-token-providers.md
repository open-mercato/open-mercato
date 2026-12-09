# Execution Plan — PostgreSQL Search-Token Provider

- **Goal:** Ship `@open-mercato/search-token-provider-postgres` behind a logical, schema-opaque server contract (`@open-mercato/shared/lib/search/tokenProvider`), refactor all runtime PostgreSQL token SQL into it while keeping thin backward-compatible facades in `@open-mercato/shared`, and wire app-owned registration (`src/providers/search-token.ts`), CLI manifest generation, bootstrap, packaging, docs, and Delta archival.
- **Source doc:** .ai/specs/2026-12-07-search-token-providers.md
- **Branch:** `feat/search-token-providers`
- **Engine:** `om-auto-create-pr (steps: 14, --loop: no)`
- **Prerequisite note:** Full-text provider spec `#11893` is still open in `merge-queue` without an implementation PR yet; as documented in the spec, search-token providers have zero runtime dependency on full-text/vector engines and mirror the already-shipped `kms-driver.ts` / `storage-driver.ts` manifest, CLI generator, and `globalThis[Symbol.for(...)]` registry conventions. Adjacent PR status on `main`: `#12055` merged (`467e864548`), `#12057` (`#11996`) merged (`c1f06dad99`), `#11932` open, `#11935` open.

## Scope

- New MIT workspace package `@open-mercato/search-token-provider-postgres` with zero runtime back-edges to Mercato packages (`kysely` `>=0.29.5 <1.0.0` as optional `peerDependencies`, host-injected `SearchTokenHostCallbacks`, `clearDist: true`, `watch.mjs`, `publishConfig`, `repository`).
- Logical server contract + `globalThis[Symbol.for('@open-mercato/shared/search-token-provider')]` registry in `@open-mercato/shared/lib/search/tokenProvider` (exported in `packages/shared/package.json`, no pinned `kysely` in `dependencies`, empty `packages/shared/src/index.ts`, browser-safe `lib/search/config.ts`).
- Thin host facades in `packages/shared/src/lib/search/{storageMode,dictionary,availability,tokenLookup}.ts` preserving all existing exports, generics, and `BACKWARD_COMPATIBILITY.md` surfaces.
- Migration of `not-ilike.ts`, `BasicQueryEngine`, `HybridQueryEngine`, `TokenSearchStrategy`, `search-tokens.ts`, and `stale.ts` to the provider contract (leaving `search-tokens-backfill.ts` cutover/rekey DDL, migrations/entities, `reindexer.ts` guard, `system-entities.ts`, preflight scripts, RLS/GDPR/Data-Exit governance in their existing owners).
- App-owned registration (`src/providers/search-token.ts` in `apps/mercato` and `packages/create-app/template`), CLI generator (`search-token-providers.ts` wired into `mercato.ts`, `mercato init`, and watch mode), bootstrap wiring (`bootstrap-common.ts`, `dynamicLoader.ts`, `bootstrap.ts`), Docker/Compose/resolver/packed-test lockstep, docs, `UPGRADE_NOTES.md`, `BACKWARD_COMPATIBILITY.md`, and Delta archival to `.ai/specs/capabilities/search-token-providers.md`.

### Non-goals

- No new database migrations, tables, indexes, CLI commands, or backfill beyond `#11916`.
- No runtime provider selector env var or remote/alternate physical backend (such as `GIN int8[]`).
- No changes to hashing algorithms, key derivation (`tokenKey.ts`), tokenization (`tokenize.ts`), `fieldPolicy.ts`, or direct-route pagination semantics.
- No UI changes (server-only infrastructure extraction).

## Implementation Plan

### Phase 1: Server Contract, Package Scaffold & Monorepo Wiring

- **1.1** Define `@open-mercato/shared/lib/search/tokenProvider` contract, host callbacks, error class, `globalThis[Symbol.for('@open-mercato/shared/search-token-provider')]` registry & registration helpers, and export subpath in `packages/shared/package.json` (with `kysely` kept as optional `peerDependencies` on the provider package).
- **1.2** Scaffold `@open-mercato/search-token-provider-postgres` with zero Mercato runtime imports, `clearDist: true`, `watch.mjs`, `publishConfig`/`repository`, and implement storage-mode detection/retry, dictionary lookup/allocation, shadow-lock support (`SearchTokenPostgresSupport`), and availability probe.
- **1.3** Wire monorepo packaging, Docker/Compose, Jest resolver (`scripts/jest-typescript-resolver.cjs`), `packages/cache-provider-infinispan/src/__tests__/packed.container.test.ts`, `apps/mercato/package.json`, and `packages/create-app/template/package.json.template`.

### Phase 2: Thin Host Facades (`shared`) & Positive/Negative Query Predicates

- **2.1** Implement `buildPositiveSubquery`, `buildPositivePredicate`, `buildExclusionPredicate`, `prepareReadContext`, `findEntityIds`, and `findEntityIdsAcrossSources` in `@open-mercato/search-token-provider-postgres` with unit tests.
- **2.2** Refactor `packages/shared/src/lib/search/{storageMode,dictionary,availability,tokenLookup}.ts` into thin host facades delegating to the resolved provider (unifying `availability.ts` `tableExists` on `table_schema = current_schema()` and keeping `config.ts` strictly client-safe).
- **2.3** Migrate `packages/shared/src/lib/query/not-ilike.ts`, `BasicQueryEngine`, and `HybridQueryEngine` to the provider contract while preserving non-tx vs in-tx schema-mismatch retry semantics and uncorrelated query plans.

### Phase 3: Ranked Search, Writers & Maintenance Extraction

- **3.1** Implement `searchRankedCandidates` and `purgeEntity` in `@open-mercato/search-token-provider-postgres` and migrate `TokenSearchStrategy` to consume `SearchTokenLogicalProjection` and explicit `trx` propagation (removing `asTransactionalBatchExecutor()`).
- **3.2** Implement `replaceForRecord`, `replaceForBatch`, `deleteForRecord`, `purgeOrphans`, and `retireScopedCatalogue` in `@open-mercato/search-token-provider-postgres` and migrate `search-tokens.ts` and `stale.ts` (keeping `search-tokens-backfill.ts` cutover/rekey DDL in `query_index` backed by `SearchTokenPostgresSupport` / `shared` facades).
- **3.3** Extend `pg-schema-isolation.test.ts` `PROTECTED_TABLES` to all 6 search-token tables, run PostgreSQL integration & SQL-plan parity suites, and add a static cross-package SQL-reference guard registered in `scripts/repo-wide-guards.mjs`.

### Phase 4: App Registration, CLI Generator, Bootstrap & Standalone Packaging

- **4.1** Add `packages/cli/src/lib/generators/search-token-providers.ts` and wire into `index.ts`, `mercato.ts` (including `mercato init`), `generate-watch-{plan,runner,structure}.ts`, and update CLI generator & watch tests.
- **4.2** Add stock registration `src/providers/search-token.ts` in `apps/mercato` and `packages/create-app/template`, wire manifest loader into `bootstrap-common.ts` (both), `dynamicLoader.ts`, and `bootstrap.ts` (preserving `NEXT_PHASE !== 'phase-production-build'`), and add bootstrap/loader tests.
- **4.3** Add packed shared-only smoke test (mirroring `packages/cache/fixtures/packed-workspaces.ts`), extend standalone packed kernel boot (`scripts/test-create-app-integration.ts` / `scripts/lib/packed-kernel-boot.ts`), and verify `yarn packages:check-peer-deps`, `yarn check:dep-versions`, and `yarn template:sync`.

### Phase 5: Documentation, Backward Compatibility & Delta Archive

- **5.1** Update `apps/docs/docs/architecture/infrastructure-providers.mdx`, `packages/create-app/agentic/guides/infrastructure-providers.md`, both `source-link-inventory.json` copies, `source-link-inventory.test.ts`, `UPGRADE_NOTES.md`, and `BACKWARD_COMPATIBILITY.md`.
- **5.2** Archive the Delta into `.ai/specs/capabilities/search-token-providers.md` (`docs(spec): archive delta of search-token-providers`).

## Risks

- Subtle regressions in 5-state tenant/org scoping, `word_slot` multi-key reads, transactional dictionary cache isolation (`!isTransactionalExecutor`), or non-tx vs in-tx retry cache invalidation.
- Monorepo packaging/peer-dep/template/Docker/packed-container drift or client-bundle contamination via `lib/search/config.ts`.
- Query-plan regressions (correlated SubPlans or missing `enable_seqscan=off` planner guards).

## Progress

PR: #12074

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Server Contract, Package Scaffold & Monorepo Wiring

- [x] 1.1 Define tokenProvider server contract, registry, and shared package wiring — d07f7a1349
- [x] 1.2 Scaffold search-token-provider-postgres with storageMode, dictionary, locks, and availability — c0bd5cff46
- [x] 1.3 Wire monorepo packaging, Docker, Jest resolver, and packed container tests — d92b79439d

### Phase 2: Thin Host Facades (`shared`) & Positive/Negative Query Predicates

- [x] 2.1 Implement positive/negative predicates and direct lookups in postgres provider — 62d3ff6caa
- [x] 2.2 Refactor shared search modules into thin host facades — 55b629a31e
- [x] 2.3 Migrate not-ilike, BasicQueryEngine, and HybridQueryEngine to provider contract — cf86b2e993

### Phase 3: Ranked Search, Writers & Maintenance Extraction

- [x] 3.1 Implement ranked search and purge in provider and migrate TokenSearchStrategy — 3b946e62ba
- [x] 3.2 Implement writers and orphan/catalogue maintenance in provider and migrate query_index — 774936fe08
- [x] 3.3 Extend pg-schema-isolation, verify PG parity/EXPLAIN, and add static SQL guard — 51bb641fbc

### Phase 4: App Registration, CLI Generator, Bootstrap & Standalone Packaging

- [x] 4.1 Add CLI search-token-providers generator, watch wiring, and CLI tests — a344f96c8b
- [x] 4.2 Add app/template provider registration, bootstrap wiring, and bootstrap tests — 507d75121b
- [x] 4.3 Add packed shared-only smoke test, extend standalone kernel boot, and verify dep/template checks — 8f65e207c2

### Phase 5: Documentation, Backward Compatibility & Delta Archive

- [x] 5.1 Update infrastructure-providers docs, source-link inventory, UPGRADE_NOTES, and BACKWARD_COMPATIBILITY — 2c8d407e89
- [x] 5.2 Archive spec Delta into capabilities/search-token-providers.md — c4a78fbc56
