# PostgreSQL search-token provider

Follows implementation of [full-text search providers #11893](https://github.com/open-mercato/open-mercato/pull/11893). Built on the shipped compact keyed-HMAC storage model from [#11912](https://github.com/open-mercato/open-mercato/pull/11912), [#11915](https://github.com/open-mercato/open-mercato/pull/11915), [#11916](https://github.com/open-mercato/open-mercato/pull/11916), and [#11952](https://github.com/open-mercato/open-mercato/pull/11952).

Extends: .ai/specs/2026-12-07-search-tokens-compact-storage.md

Extends: .ai/specs/2026-07-24-search-architecture-clarification-and-evolution.md

Extends: .ai/specs/2026-07-30-search-tokens-unbounded-growth.md

Extends: .ai/specs/2026-07-31-search-token-probe-index.md

Extends: .ai/specs/2026-08-24-search-token-double-write.md

Extends: .ai/specs/2026-07-18-query-index-global-entity-scope.md

Extends: .ai/specs/2026-08-28-tenant-global-entity-types-in-the-search-index.md

Extends: .ai/specs/2026-10-01-encrypted-list-search-diagnostics.md

Extends: .ai/specs/2026-11-21-row-aware-search-authorization.md

## 📝 TLDR

Ship the stock PostgreSQL `search_tokens` implementation — covering the compact keyed-HMAC schema (`compact_v2`), online shadow dual-write cutover (`legacy_v1_with_shadow`), and pre-cutover legacy reads/writes (`legacy_v1`) landed in `#11915`/`#11916` — as `@open-mercato/search-token-provider-postgres`. Mercato and standalone apps continue to use it by default with a logical, schema-opaque provider contract, preserving all existing scoped filters, query-index transactions, and operator commands without adding new migrations, CLI commands, or backfill beyond `#11916`. Implementation starts after the full-text provider work proposed in `#11893` ships. The token provider has no runtime dependency on the full-text or vector engines.

## Resolved assumptions (autonomous defaults)

| Question | Default | Rationale |
| --- | --- | --- |
| Which paths does the extraction cover? | The underlying PostgreSQL token SQL used by both query engines, negative predicates, direct lookups, ranked search, writes, probes, and maintenance across `compact_v2`, `legacy_v1_with_shadow`, and `legacy_v1`. | Moving ranked search alone would leave physical SQL split across packages and let list, strategy, and shadow-cutover behavior drift. |
| How is it selected? | An app-owned stock registration with an automatic PostgreSQL default. The initial release ships one qualified provider. | Existing installs, direct library consumers, and apps with full-text or vector search disabled must continue to find encrypted fields. |
| Do operators choose a remote backend or get a new settings surface? | The first release is PostgreSQL-only and adds no new operator commands, migrations, or backfill beyond `#11916`, while preserving all 6 existing `mercato query_index search-tokens:*` commands and online shadow cutover. | Same-statement token filters, advisory-locked dual-write, and transactional projection writes depend on the caller's PostgreSQL executor. |

## 📝 Overview

The `tokens` strategy is Mercato's baseline search for deployments without an external engine. Its PostgreSQL index also serves list filters over encrypted fields, negated text filters, ranked global search, and direct application lookups. After `#11915`, `#11916`, and `#11952`, the store uses compact keyed-HMAC rows (`bigint` hashes, `uuid` entity IDs, dictionary-encoded `smallint`/`integer` type and field IDs, and an online `search_tokens_v2` shadow cutover). The provider package groups this PostgreSQL engine behind a logical, schema-opaque server contract while Mercato retains authorization, declarative field policies, tokenization, key derivation, and the query-index projection lifecycle.

## 📝 Problem Statement

The physical tables are owned by `query_index`, but operational token SQL is spread across the basic query engine, the hybrid query engine, negative text filters, presence probes, direct lookup helpers, dictionary/storage-mode modules, `TokenSearchStrategy`, writers, and maintenance. Adding only a package for `TokenSearchStrategy` would leave most consumers tied to separate SQL and couple host modules to physical column types (`smallint` `entity_type`, `integer` `field`, `bigint` `token_hash`, `uuid` `entity_id`) and storage-mode branches (`compact_v2` vs `legacy_v1_with_shadow` vs `legacy_v1`). A logical provider boundary eliminates that drift and preserves `#11912`'s option for a future `GIN int8[]` PostgreSQL driver without changing host consumers. [Compact storage spec](2026-12-07-search-tokens-compact-storage.md) · [Search architecture](2026-07-24-search-architecture-clarification-and-evolution.md) · [Basic query engine](../../packages/shared/src/lib/query/engine.ts) · [Hybrid query engine](../../packages/core/src/modules/query_index/lib/engine.ts) · [Token strategy](../../packages/search/src/strategies/token.strategy.ts)

The existing roadmap defines external full-text and vector backends. This proposal packages the independent PostgreSQL token store while preserving all constraints on tenant/organization scope, keyed HMAC hashing, presence probes, field policies, token caps, and projection transactions. [Unbounded growth spec](2026-07-30-search-tokens-unbounded-growth.md) · [Token double-write spec](2026-08-24-search-token-double-write.md) · [Token presence probe](2026-07-31-search-token-probe-index.md)

## 📝 Proposed Solution

Move the pure PostgreSQL token-store SQL engine into `@open-mercato/search-token-provider-postgres` behind a narrow, logical, server-only contract that receives the caller's Kysely expression builder, executor, or transaction plus host-injected callbacks (logging, telemetry, key resolution). Keep `packages/shared/src/lib/search/{tokenLookup,availability,dictionary,storageMode}.ts` as thin host facades preserving all public imports and `BACKWARD_COMPATIBILITY.md` surfaces. Install the stock provider in the monorepo app and standalone template. The host resolves trusted scope, declarative `SearchFieldPolicy` rules, tokenization, and per-tenant/instance HMAC key material; the provider encapsulates `storageMode` detection and retry, dictionary ID resolution/allocation, `int8`/`uuid` binding, `word_slot` multi-key matching, shadow dual-write with advisory locks, and in-statement SQL construction.

PostgreSQL transactions let the existing projection and token writes remain atomic wherever today they share a transaction. Token queries run under the same authorization and database context as the parent operation, and PostgreSQL row security applies at query execution. A remote index or unscoped lookup of candidate IDs would change read consistency, negative filtering, or pagination. PostgreSQL trigram search over plaintext is useful for fuzzy matching, but it does not supply the keyed hashed token semantics required for encrypted list filters. [PostgreSQL transactions](https://www.postgresql.org/docs/18/tutorial-transactions.html) · [PostgreSQL row security](https://www.postgresql.org/docs/18/ddl-rowsecurity.html) · [PostgreSQL trigram search](https://www.postgresql.org/docs/18/pgtrgm.html)

## 📝 Delta

### Capability: search-token-providers

#### ADDED Requirement: Stock PostgreSQL search-token package

Mercato SHALL ship the PostgreSQL token implementation as a separately installable server package and use it as the default in the monorepo app and generated standalone apps.

##### Scenario: Existing deployment upgrades without provider configuration

- WHEN a deployment upgrades in any supported `SearchTokenStorageMode` (`compact_v2`, `legacy_v1_with_shadow`, or `legacy_v1`) with its existing `OM_SEARCH_*` settings
- THEN the stock package reads and maintains the existing tables without adding new migrations, settings, or backfill beyond `#11916`, and Global Search and encrypted list filters return the same scoped results.

##### Scenario: Web, worker and CLI share the app registration

- WHEN a generated app starts web and worker processes and runs `mercato search reindex`, `mercato query_index reindex`, or any of the 6 `mercato query_index search-tokens:*` commands (`status`, `backfill`, `build-indexes`, `swap`, `drop-legacy`, `rekey`) — noting that `mercato entities rotate-encryption-key` re-encrypts mapped entity columns and instructs operators to run `mercato query_index reindex --force` and `mercato query_index search-tokens:status` afterwards
- THEN all token consumers use one resolved PostgreSQL implementation and the connections and scope already assigned by Mercato.

#### ADDED Requirement: Provider operations retain scoped SQL, cutover, and transaction semantics

The stock provider SHALL accept caller-owned builders and executors, speak a logical domain contract hiding physical column layout and storage mode, and preserve the existing scope, filter ordering, shadow dual-write, key-rotation, writer visibility, and failure semantics across token consumers.

##### Scenario: Scoped organization filters run before pagination

- WHEN the same search term is indexed in two organizations and a query uses a positive or negative encrypted-field token predicate
- THEN the query engine applies the predicate to the scoped outer rows before count, sort and pagination, including the existing behavior for empty, untokenizable, or unavailable token lookups.

##### Scenario: An always-consistent projection change rolls back

- WHEN an always-consistent query-index update writes its projection, tokens (including any dictionary ID allocation on the caller's transaction), and coverage and the caller rolls back
- THEN the token changes roll back with that projection without poisoning the process-global dictionary cache, both inside a normal tenant request context and under canonical Enterprise database runtime.

##### Scenario: Live shadow swap and multi-key rotation stay consistent

- WHEN a deployment runs dual-write cutover (`legacy_v1_with_shadow` → `compact_v2`) or rotates tenant/instance HMAC keys (`readKeys.length > 1`)
- THEN reads match across key versions using `word_slot` deduplication, non-transactional reads recover from a live swap with a single cache-invalidating retry, and missing key configuration fails fast (`SearchTokenKeyConfigurationError` on server bootstrap; exit `78` in `search-tokens:backfill`, `search-tokens:rekey`, and preflight checks).

## 📝 Architecture

### Package boundary and selection

- **Dependency inversion and zero back-edges:** The server contract lives in a dependency-light surface owned by the shared token host (e.g., `@open-mercato/shared/lib/search/tokenProvider`). `@open-mercato/search-token-provider-postgres` may depend on `kysely` and type-only contracts, and imports **no Mercato module at runtime** (no runtime or package-manifest back-edge to `shared`, `core`, or `search`). Declare `@open-mercato/search-token-provider-postgres` as a regular runtime dependency of `shared`. Because existing files in `packages/shared/src/lib/search/{tokenLookup,availability,dictionary,storageMode}.ts` currently import runtime helpers from `shared` (`logger`, `telemetry/runtime`, `number`, `bounded-decrypt`, `config`, `fieldPolicy`, `tokenize`, `tokenKey`) and are imported directly by `search-tokens-backfill.ts` and downstream consumers, the pure SQL/engine implementation moves into `@open-mercato/search-token-provider-postgres` with host-injected `SearchTokenHostCallbacks` (`logger` including `debug`/`warn`/`error`, `reportError` bridging `reportTelemetryError` from `packages/shared/src/lib/telemetry/runtime.ts`, `resolveReadKeys`, `resolveWriteKeySet` wrapping `resolveSearchTokenWriteKeySet` with `resolveWriteKeySetOrThrow`'s `EncryptionUnavailableError` sanitization/telemetry in `search-tokens.ts`, `hashSearchToken`, `hashSearchTokenCandidates`, `hashLegacyToken`, `resolvePresenceCacheTtlMs`, `isDebugEnabled`, `onCompactV2Detected` replacing `storageMode.ts`'s direct call to `warnDeprecatedSearchConfigForCompactV2()`), while `packages/shared/src/lib/search/{tokenLookup,availability,dictionary,storageMode}.ts` remain as thin host facades preserving all public imports and exports (including `<DB = SearchTokenDictionaryDatabase>` generics in `dictionary.ts` and `isSearchFilterOp`/`hasSearchFilter` in `availability.ts`, per `BACKWARD_COMPATIBILITY.md`). `tokenKey.ts` and `tokenize.ts` remain the single crypto authority — the provider package never duplicates `node:crypto` HMAC-SHA256 truncation or reads `process.env` directly. Full-text and vector packages stay outside this dependency graph.
- **Host vs provider ownership:** Host packages retain `fieldPolicy.ts`, `tokenize.ts`, `tokenKey.ts`, `packages/shared/src/lib/encryption/dekInvalidation.ts`, `tokenContainment.ts`, `search-entity-policy.ts`, `query_index` migrations and `entities.ts`, CLI command orchestration (`search-tokens:*`), `query_index`-owned PostgreSQL cutover/rekey DDL & operational orchestration in `packages/core/src/modules/query_index/lib/search-tokens-backfill.ts` (`getSearchTokensStatus`, `backfillSearchTokens`, `buildSearchTokenIndexes`, `swapSearchTokensTables` with `LOCK TABLE`/`ALTER TABLE RENAME`/`pg_policy`/`pg_trigger`/DML `GRANT`s, `dropLegacySearchTokensTable`, `rekeySearchTokens`, reusing dictionary/lock/storage-mode helpers via the thin `shared` facades and `SearchTokenPostgresSupport` rather than forcing DDL into the runtime `SearchTokenProvider` port), lifecycle events (`query_index.search_token.swapped`, `query_index.search_token.rekeyed`), RLS declarations (`query_index/database.ts`), GDPR privacy exemptions (`query_index/privacy.ts`), Data Exit exclusions (`query_index/data-exit.ts`, `packages/enterprise/src/modules/data_exit/lib/secretsDenylist.ts`), the 3 synced encryption preflight scripts (`packages/starter/src/encryption-preflight.mjs`, `scripts/dev-encryption-preflight.mjs`, `packages/create-app/template/scripts/dev-encryption-preflight.mjs` — `SEARCH_TOKEN_TABLES` skip + `search_token_backfill_state` `scope_key <> '__migration__'` presence check), `packages/core/src/modules/query_index/lib/reindexer.ts` (`table === 'search_tokens'` self-reindex guard), and `packages/shared/src/lib/entities/system-entities.ts` (`RESERVED_SYSTEM_ENTITY_TYPES`). The PostgreSQL provider owns runtime operational token SQL, `storageMode` detection/retry mechanics, dictionary table queries/allocations, advisory-locked writes/dual-writes, and physical column/type binding.
- **Registration and bootstrap:** Mirror the stock registry in `apps/mercato` and `packages/create-app/template` (`src/providers/<token-family>.ts`, covered by `SYNC_FOLDERS` in `scripts/template-sync.ts`), using the explicit manifest and early server bootstrap conventions landed by `#11893`. Give token registration its own family, ID, and API, storing registry and selection state on `globalThis[Symbol.for('@open-mercato/shared/search-token-provider')]` (matching `kms-driver.ts`, `storage-driver.ts`, and `driver-runtime.ts`) so standalone Next.js / `tsx` module duplication never drops registrations. Note that `scripts/template-sync.ts` syncs `src/providers/` via `SYNC_FOLDERS` but does **not** sync `bootstrap-common.ts` (`SYNC_ROOT_FILES`) or `@open-mercato/*` provider dependencies in `package.json.template` (`SYNC_INTERNAL_PACKAGE_KEYS` / `packages/create-app/src/lib/template-dependency-drift.test.ts`), so both require manual lockstep updates. Wire manifest loader registration into `apps/mercato/src/bootstrap-common.ts` and `packages/create-app/template/src/bootstrap-common.ts`, dynamic app-root loading in `packages/shared/src/lib/bootstrap/dynamicLoader.ts` (`bootstrapFromAppRoot`), core bootstrap in `packages/core/src/bootstrap.ts` (`bootstrap` and `bootstrapProcessRoot`), and a new CLI manifest generator under `packages/cli/src/lib/generators/` wired into `packages/cli/src/mercato.ts` (including `mercato init` generator invocation), `packages/cli/src/lib/generate-watch-{plan,runner,structure}.ts`, and exact generator/group assertions in `packages/cli/src/lib/__tests__/generate-watch-{plan,runner,structure}.test.ts`, `packages/cli/src/__tests__/mercato.test.ts`, and `apps/mercato/src/__tests__/bootstrap.test.ts`. Resolve the stock definition before provider consumers run across legacy and process-root DI, web, worker, scheduler, and CLI. Keep the compatibility default for legacy/direct callers with no app registration, including `TokenSearchStrategy(db, { encryptionService, kmsService })` (`packages/search/src/di.ts`). An invalid explicit registration or mismatch is a sanitized configuration error; select no replacement at runtime after a configured provider fails. Keep `apps/docs/docs/architecture/infrastructure-providers.mdx` and `packages/create-app/agentic/guides/infrastructure-providers.md` updated in lockstep; when adding a `](../../src/providers/<token-family>.ts)` link to `infrastructure-providers.md`, update `packages/create-app/agentic/shared/ai/harness/source-link-inventory.json`, `packages/create-app/scripts/source-links/source-link-inventory.json`, and `packages/create-app/src/lib/source-link-inventory.test.ts` in lockstep (plus `packages/create-app/src/lib/context-guidance-contracts.test.ts` if `AGENTS.md.template` / `template/AGENTS.md` provider routing text changes).
- **Settings and key preflight:** This release qualifies one PostgreSQL implementation and introduces no operator selector or public alternate-provider compatibility promise. Keep all **19 active** tuning and policy settings matching `.env.example` (`OM_SEARCH_ENABLED`, `OM_SEARCH_MIN_LEN`, `OM_SEARCH_ENABLE_PARTIAL`, `OM_SEARCH_USE_ILIKE_FOR_NON_ENCRYPTED_FIELDS`, `OM_SEARCH_LONG_TEXT_PARTIALS`, `OM_SEARCH_LONG_TEXT_FIELDS`, `OM_SEARCH_MAX_FIELD_CHARS`, `OM_SEARCH_MAX_TOKENS_PER_FIELD`, `OM_SEARCH_MAX_TOKENS_PER_RECORD`, `OM_SEARCH_MAX_QUERY_TERMS`, `OM_SEARCH_FIELD_BLOCKLIST`, `OM_SEARCH_ENUM_FIELDS`, `OM_SEARCH_LITERAL_SEARCH_FIELDS`, `OM_SEARCH_MAX_CROSS_TENANT_SCOPES`, `OM_SEARCH_TOKEN_INSTANCE_KEY`, `OM_SEARCH_TOKEN_OLD_INSTANCE_KEY`, `OM_SEARCH_CUSTOMERS_INDEX_BASE_ENTITY`, `OM_SEARCH_TOKEN_PRESENCE_CACHE_MS`, `OM_SEARCH_DEBUG`) and preserve the **2 `@deprecated`** (`earliest-removal=0.13.0`) variables (`OM_SEARCH_STORE_RAW_TOKENS`, `OM_SEARCH_HASH_ALGO`; warn and ignore on `compact_v2`). Host facades resolve `OM_SEARCH_TOKEN_PRESENCE_CACHE_MS` and `OM_SEARCH_DEBUG` and pass them into the provider via `SearchTokenHostCallbacks` / options rather than the provider reading `process.env`. Keep fail-fast `assertSearchTokenKeyConfigured(kmsService)` guarded by `process.env.NEXT_PHASE !== 'phase-production-build'` in `bootstrap` and `bootstrapProcessRoot` (throws `SearchTokenKeyConfigurationError`), preserve `mercato init`'s separate env-only `hasSearchTokenKeySource` preflight (`packages/cli/src/lib/init-encryption-preflight.ts`, exit `78`), and keep exit code `78` in `search-tokens:backfill`, `search-tokens:rekey`, and preflight scripts. The provider package opens no connection, pool, or remote service and runs no migrations; the host supplies caller-bound executors in every context.

### Packaging, monorepo wiring, and client-bundle boundary

- **`kysely` alignment:** `kysely` enters transitively via `@mikro-orm/postgresql` / `@mikro-orm/sql` (currently `0.29.5`). Declare `"kysely": ">=0.29.5 <1.0.0"` as an **optional `peerDependency`** (`peerDependenciesMeta.kysely.optional = true`) on `@open-mercato/search-token-provider-postgres` with zero direct `kysely` dependency in `dependencies` on either `@open-mercato/search-token-provider-postgres` or `@open-mercato/shared` — preventing duplicate `kysely` installs that conflict with MikroORM while keeping `yarn packages:check-peer-deps`, `scripts/check-dep-versions.ts`, and release age-gate checks green.
- **Build, publish metadata, Jest resolution & repo-wide guards:** Build `@open-mercato/search-token-provider-postgres` with `scripts/build-package.mjs`, explicitly passing `clearDist: true` in `packages/search-token-provider-postgres/build.mjs` (since `buildPackage` defaults `clearDist` to `false`), committing a real `watch.mjs` if a `"watch"` script is declared, and declaring `"publishConfig": { "access": "public" }` plus `"repository": { "type": "git", "url": "https://github.com/open-mercato/open-mercato", "directory": "packages/search-token-provider-postgres" }` (checked by `scripts/publish-packages.sh`). Pass explicit comparators to any `.sort(...)` calls in `packages/search-token-provider-postgres/src` (`explicit-sort-comparators.test.ts`), register any new packed-workspace test or static cross-package SQL-reference guard under `packages/*/src` in `REPO_WIDE_GUARDS` (`scripts/repo-wide-guards.mjs`), and add `search-token-provider-postgres` to `SOURCE_PROVIDER_PACKAGE` in `scripts/jest-typescript-resolver.cjs` so Jest resolves source exports before `yarn build:packages`.
- **Docker, Compose, template, and packed-workspace lockstep (precedent: `@open-mercato/kms-driver-vault`):** Wire `@open-mercato/search-token-provider-postgres` into `Dockerfile`, `docker-compose.fullapp.dev.yml`, `starters/docker/compose.fullapp.dev.yml`, `docker/scripts/dev-entrypoint.sh`, `apps/mercato/package.json`, and (manually, since `@open-mercato/*` provider packages are excluded from `template-sync.ts`'s `SYNC_INTERNAL_PACKAGE_KEYS` / `template-dependency-drift.test.ts`) `packages/create-app/template/package.json.template`. Update `packages/cache-provider-infinispan/src/__tests__/packed.container.test.ts` (whose `packCacheWorkspaces` list and `node_modules/@open-mercato` directory assertion otherwise fail once `shared` depends on the token provider). Extend/mirror `scripts/test-create-app-integration.ts` + `scripts/lib/packed-kernel-boot.ts` (standalone kernel boot) and `packages/cache/fixtures/packed-workspaces.ts` (packed shared-only tarball smoke fixture).
- **Client-bundle isolation & explicit exports:** Keep `packages/shared/src/index.ts` empty, keep `packages/shared/src/lib/search/config.ts` strictly browser-safe (imported by `GlobalSearchDialog.tsx`, `TopbarSearchInline.tsx`, `HybridSearchTable.tsx`, `principalPickerModel.ts`, `useMentionPicker.ts`) with zero imports of server search facades or `@open-mercato/search-token-provider-postgres`, and register an explicit `exports` entry in `packages/shared/package.json` for any new deep contract subpath (e.g., `./lib/search/tokenProvider`).

### Call sites and owned behavior

| Existing area | Provider-owned operation | Host-owned behavior |
| --- | --- | --- |
| Basic and hybrid query engines, shared negative text predicates | Prepare `CompactSearchTokenReadContext` (`storageMode`, dictionary IDs, `readKeys`) and build uncorrelated positive token subqueries/predicates (`buildPositiveSubquery` backing `buildSearchTokensSubquery` and `HybridQueryEngine.buildSearchTokensSub`, returning `BuildSearchTokensSubqueryResult`; and `buildPositivePredicate` backing `buildSearchTokensInPredicate`, returning non-null `RawBuilder<boolean>` failing closed to `sql<boolean>\`false\`` on `kind: 'never'`) using native `uuid` comparison when `recordIdIsUuid === true`, `bigint[]` (`token_hash = any($1::bigint[])`), `smallint`/`integer` dictionary IDs, 1-word `DISTINCT` fast path, and `word_slot` `CASE` `HAVING` for multi-key reads (with legacy `::text` fallback in `legacy_v1*`). For negation (`not-ilike.ts`), build correlated `EXISTS` (field-token presence) + **uncorrelated `NOT (... IN (SELECT ...))`** (single-org vs multi-org composite key, `IS NOT NULL` guards, and `compact_v2` `uuid`/`bigint[]`/`word_slot` support), returning non-null `RawBuilder<boolean>` (failing closed to `sql<boolean>\`false\``) without requiring an `ExpressionBuilder`. | Resolve tenant/org and record IDs, supply per-call `keyDeps`, apply declarative plaintext `ILIKE` bypasses for `enumFields`/`literalSearchFields` (with fail-closed `encryption_maps`/`custom_field_defs` checks), run `tokenContainment.ts` narrowing, combine positive/negative predicates, apply count/order/pagination, and run each engine's inline `queryCore(..., retriedSearchTokenMode)` schema-mismatch catch: on the **non-transactional retry branch**, call `detectStorageMode(db, { forceRefresh: true })`, then (if mode changed or multiple modes were observed) reset `searchAvailabilityInstance` and call `invalidateDictionaryCache()` + `invalidatePresenceCache()` (NOT `invalidateAllSchemaCaches()`, which would evict the freshly probed mode); on the **in-transaction rethrow branch**, reset `searchAvailabilityInstance`, call `invalidateAllSchemaCaches()`, and rethrow. |
| Presence probe and direct lookups | Execute `tableExists` (filtering `information_schema.tables` by `table_schema = current_schema()` to match `stale.ts` and isolate ephemeral `.pg.test.ts` schemas), scoped existence probes (`availability.ts`, per-instance `createAvailability` with `staticEnabled`/`hasTokens`/`anySourceHasTokens`, `enable_seqscan=off` planner guard, and `smallint` `entity_type` lookup), strict single-source lookups (`findEntityIdsBySearchTokens`), single-SQL cross-source `UNION ALL` + `INNER JOIN` lookups (`findEntityIdsBySearchTokensAcrossSources`), and keyset-paged cross-tenant superadmin lookups (`unnest(uuid[], bigint[], integer[])` + null-tenant pass in both `findCompactEntityIdsCrossTenant` and `findEntityIdsBySearchTokensAcrossSources`). | Preserve no-search/missing-index semantics, query normalization (`tokenizeQueryForField`), presence/dictionary cache lifecycles, `keyDeps` propagation (`resolveSearchTokenKeyDepsFromContainer`) across the 6 direct lookup callers (`auth/api/users`, `customer_accounts/api/admin/users`, `customers/api/utils`, `messages`, `checkout/api/transactions`, `inbox_ops/api/proposals`), `customers/api/utils.ts`'s own `createSearchTokenAvailability` instance, and `sales/api/utils.ts` (`buildFieldSearchFilter`, keeping `@deprecated` `buildAggregateSearchFilter` and `'search_text'` wildcard compatibility). |
| Ranked `tokens` strategy | Execute the 3-arm `UNION ALL` candidate query (Arm 1: tenant direct + `search_token_entity_types` join; Arm 2: declarative `tokenParentSource` join; Arm 3: global `tenant_id IS NULL` with instance HKDF key) with `count(distinct word_slot)` ranking, exposing a **logical `SearchTokenLogicalProjection`** of qualified column-reference `string`s (`entityTypeRef`, `recordIdRef`, `organizationIdRef`, `tenantIdRef`, `recordIdIsUuid`) instead of raw physical `search_tokens.*` column names. | Resolve allowed entity types, tenant-global declarations, `tokenParentSource` definitions, and key material (`encryptionService`, `kmsService`). Supply typed eligibility (`buildQueryIndexSearchScopePredicate`) and index-document (`buildIndexDocFilterExists`) expressions consuming `SearchTokenLogicalProjection` via `sql.ref(...)` so filtering runs before aggregation, ranking, and limits. Preserve full-match preference, bounded hidden-page offset retry (`#11833`), and presenter enrichment. |
| Query-index single, batch and strategy writers | Inspect, replace, and delete rows under the supplied `SearchTokenDbExecutor` (`Kysely<any> \| Transaction<any>`) and explicit caller `trx` (eliminating `TokenSearchStrategy.bulkIndex`'s `asTransactionalBatchExecutor()` Proxy) across `compact_v2`, `legacy_v1_with_shadow`, and `legacy_v1`: compare unchanged compact rows by `(field, token_hash, key_version)` (no raw `token`), skip non-UUID IDs in compact/shadow tables, support `scopeDeleteToDocFields: true` (for `TokenSearchStrategy`), group mixed batches by `entityType`, scope empty-batch deletes by `(tenant_id, organization_id)`, purge `isTokenExcludedEntityType` rows, and acquire deterministically ordered `pg_advisory_xact_lock(hashtextextended('om:st:...', 0))` for **both** `compact_v2` writes/deletes on `search_tokens` (against concurrent `search-tokens:rekey`) AND `legacy_v1_with_shadow` dual-writes on `search_tokens_v2` (against concurrent `search-tokens:backfill`). | Load authorized source rows, decrypt or reject unreadable ciphertext, resolve `encryptedFields` and `multilineCustomFields` (fail-closed `custom_field_defs` with host `SAVEPOINT` isolation), apply `SearchFieldPolicy`, tokenize, resolve write keys, and decide when reconcilers and writers run (`indexer.ts`, `batch.ts`, `reindexer.ts`, `upsert_one.ts`, `delete_one.ts`, `token.strategy.ts`). |
| Maintenance, purge, orphan cleanup, catalogue retirement, and cutover/rekey | Run scoped token maintenance SQL: `TokenSearchStrategy.purge` (500-row batched shadow-locked `purgeCompactTableLocked` deletes on **both** `compact_v2` `search_tokens` and `legacy_v1_with_shadow` `search_tokens_v2`, plus legacy `search_tokens` deletes in `legacy_v1*`), `stale.ts` (`purgeOrphans` and `retireScopedCatalogueRows` returning `Promise<void>`, with `smallint` `entity_type`, `uuid::text` join to `entity_indexes`, and 500-row batched dual-delete under `acquireSearchTokenShadowLocks` on both `compact_v2` `search_tokens` and `legacy_v1_with_shadow` `search_tokens_v2`), and `SearchTokenPostgresSupport` dictionary/shadow-lock helpers reused by `search-tokens-backfill.ts`. Supply logical `SearchTokenLogicalProjection` descriptors for surviving-projection anti-joins. | Keep `query_index` responsible for migrations, `query_index/lib/purge.ts` (which deletes `entity_indexes` only, not `search_tokens`), reindex orchestration, `search-tokens-backfill.ts` cutover/rekey DDL & ops (`getSearchTokensStatus`, `backfillSearchTokens`, `buildSearchTokenIndexes`, `swapSearchTokensTables`, `dropLegacySearchTokensTable`, `rekeySearchTokens`), the 6 `search-tokens:*` CLI commands, lifecycle events (`swapped`, `rekeyed`), and projection/coverage transactions. Whole-tenant purge across all entity types (`purgeTenant(tenantId)`) is out of scope for this extraction (none exists on `main` today) and, if added later, extends the logical provider contract. |

Ground the extraction in the [availability probe](../../packages/shared/src/lib/search/availability.ts), [direct lookup helper](../../packages/shared/src/lib/search/tokenLookup.ts), [dictionary helper](../../packages/shared/src/lib/search/dictionary.ts), [storage-mode helper](../../packages/shared/src/lib/search/storageMode.ts), [negative predicate builder](../../packages/shared/src/lib/query/not-ilike.ts), [token writers](../../packages/core/src/modules/query_index/lib/search-tokens.ts), [backfill and rekey service](../../packages/core/src/modules/query_index/lib/search-tokens-backfill.ts), [projection subscriber](../../packages/core/src/modules/query_index/subscribers/upsert_one.ts), [maintenance SQL](../../packages/core/src/modules/query_index/lib/stale.ts), [customer lookup utils](../../packages/core/src/modules/customers/api/utils.ts), and [token search strategy](../../packages/search/src/strategies/token.strategy.ts). Note that `packages/core/src/modules/customer_accounts/api/admin/users.ts` already uses `findEntityIdsBySearchTokens` (`#11915`) and no longer runs direct `search_tokens` SQL. Allowed non-provider physical-table **SQL** references on the implementation base are strictly `query_index` migrations/entities, `search-tokens-backfill.ts` cutover/rekey DDL, `reindexer.ts` (`table === 'search_tokens'` self-reindex guard), `system-entities.ts` (`RESERVED_SYSTEM_ENTITY_TYPES`), the 3 synced `encryption-preflight` scripts, RLS declarations/inventory, GDPR privacy exemptions, Data Exit exclusions, and tests (including integration-test fixture helpers such as `packages/onboarding/src/modules/onboarding/__integration__/helpers/workspaceFixture.ts`), while non-SQL CLI/log/diagnostic strings (`query_index/cli.ts`, `indexer.ts`, `upsert_one.ts`, `packages/shared/src/lib/query/ciphertext-search-warning.ts`, `config.ts`, `packages/search/src/modules/search/cli.ts`) remain informational; move all runtime operational SQL while leaving schema and governance declarations in their existing owners.

### Compatibility invariants

- **Scope and query plans:** Preserve exact 5-state tenant/organization semantics (`organizationIds: []` fails closed, explicit `null`, nullable global rows, declared public catalogues, and `=` / `IS NULL` instead of `IS NOT DISTINCT FROM`). Preserve uncorrelated positive AND negative (`not-ilike.ts` / `#11952`) token plans in both query engines so PostgreSQL never executes a correlated token SubPlan per outer row. Preserve `array-bound-list.ts` (`#11783`, `= any($n)` / `<> all($n)` > 5,000) in both query engines and `buildUserIdListPredicate` in `auth/api/users/route.ts`.
- **Presence probe and caches:** Preserve `globalThis[Symbol.for(...)]` backing for presence, dictionary, storage-mode, and provider-registry caches, unified invalidation via `invalidateAllSearchTokenSchemaCaches()`, process-wide positive table-existence caching (`#11557`, unifying `availability.ts` on `table_schema = current_schema()` for ephemeral-schema `.pg.test.ts` isolation), `enable_seqscan=off` planner guards (`#11830`, short tx + 1 s timeout on pool, save/restore without adding a timeout inside caller transactions), and strict `SearchTokenLookupResult` discriminators (`{ matched: false; reason: 'empty-query' | 'search-disabled' | 'no-tokens' }` vs `{ matched: true; ids: string[] }`). Never widen access by falling back to plaintext against ciphertext after a failure (`#10634`, `#11797`).
- **Dictionary allocation, transactions, and savepoints:** When the caller passes `trx`, dictionary allocations (`ensureSearchTokenEntityTypeId` / `ensureSearchTokenFieldIds`) MUST execute on that caller `trx` (never acquiring a second pool connection, which risks self-deadlock under bounded pools or RLS) and MUST NOT populate the process-global dictionary cache (`cacheEntry = !isTransactionalExecutor(db)`). When no caller `trx` is supplied, `ensure*` runs on the non-transactional primary `db` before the writer's internal transaction so allocated IDs safely populate the process cache. `SAVEPOINT` isolation lives in host code (`indexer.ts`, `search-entity-policy.ts`, `token.strategy.ts` for optional `custom_field_defs`, translations, and gate queries inside caller transactions; `search-tokens.ts` and `stale.ts` do not open nested savepoints themselves); any optional or pre-migration best-effort SQL executed inside a caller transaction MUST remain isolated in a `SAVEPOINT` (`#8684`/`#8697`) so PostgreSQL does not abort the outer transaction (`25P02`).
- **Read-replica readiness (`#11935` / `#11924`):** Read paths (lookups, predicates, presence probes, ranked search) may receive a read-replica executor and MUST NEVER execute dictionary `INSERT`s (`ensure*`) — only read-only `lookup*`. Writes, `ensure*`, and shadow locks require the primary executor.
- **Writers, security, and governance:** Preserve canonical `cf:` field names, `SearchFieldPolicy` rules, token caps (`2026-07-30-search-tokens-unbounded-growth.md`), ciphertext guards, `scopeDeleteToDocFields`, and deterministic advisory lock ordering on both `compact_v2` (`search_tokens` vs `rekey`) and `legacy_v1_with_shadow` (`search_tokens_v2` vs `backfill`). Never write raw `token` values on `compact_v2` (Emergency Security Exception in `#11912`/`#11916`). Provider errors and diagnostics exclude token text, hashes, and tenant identifiers. Retain Enterprise RLS classifications ([database declarations](../../packages/core/src/modules/query_index/database.ts)), GDPR privacy exemptions ([privacy declarations](../../packages/core/src/modules/query_index/privacy.ts)), and Data Exit exclusions ([query-index data-exit](../../packages/core/src/modules/query_index/data-exit.ts) · [secrets denylist](../../packages/enterprise/src/modules/data_exit/lib/secretsDenylist.ts)).

## 📝 Data Model

No *additional* entities, DDL, indexes, or backfill beyond `#11916` ([compact storage migration](../../packages/core/src/modules/query_index/migrations/Migration20261208000000_query_index_compact_search_tokens.ts)). `query_index` continues to own the migration history, `entity_indexes`, coverage tables, and all 6 search-token tables, with per-surface governance preserved exactly as shipped: Enterprise RLS (`query_index/database.ts` + `packages/shared/src/lib/db/tableInventory.generated.ts`) covers all **6** physical tables (`storageTables` for the 3 raw-DDL tables + 3 `@Entity` classes); GDPR privacy exemptions (`query_index/privacy.ts`) cover the **3 ORM-tracked** `@Entity` tables (`search_token_backfill_state`, `search_token_entity_types`, `search_token_fields`); Data Exit exclusions cover **4 entity IDs** in `query_index/data-exit.ts` (`query_index:search_token`, `query_index:search_token_entity_type`, `query_index:search_token_field`, `query_index:search_token_backfill_state`) plus all **6 physical table names** in `packages/enterprise/src/modules/data_exit/lib/secretsDenylist.ts`:

1. **`search_tokens`** — compact alignment-ordered table without a surrogate `id` PK or raw `token` column (`token_hash bigint`, `created_at timestamptz(6)`, `tenant_id uuid`, `organization_id uuid`, `entity_id uuid`, `field integer`, `entity_type smallint`, `key_version smallint`), with 3 indexes (`search_tokens_covering_lookup_idx` with `INCLUDE (entity_id)`, `search_tokens_entity_idx`, `search_tokens_presence_idx`). `SearchToken` in [entities.ts](../../packages/core/src/modules/query_index/data/entities.ts) remains a plain TypeScript class (not an `@Entity`) for type compatibility while preserving the `INCLUDE` index.
2. **`search_tokens_v2`** — online shadow table with `search_tokens_v2_entity_idx`, populated during `legacy_v1_with_shadow` dual-write cutover.
3. **`search_tokens_legacy`** — pre-swap legacy table retained until `mercato query_index search-tokens:drop-legacy` completes.
4. **`search_token_entity_types`** (`@Entity SearchTokenEntityType`) — shared cross-tenant entity-type dictionary (`smallint`, max `32,767`).
5. **`search_token_fields`** (`@Entity SearchTokenField`) — shared cross-tenant field-name dictionary (`integer`, max `2,147,483,647`).
6. **`search_token_backfill_state`** (`@Entity SearchTokenBackfillState`) — resumable cursor and phase state for backfill, swap, and rekey.

Keeping the provider contract logical preserves `#11912`'s ability to introduce a future `GIN int8[]` PostgreSQL driver without changing host consumers.

## 📝 API Contracts

The server port is defined in logical domain terms (entity types, logical field names, normalized tokens / per-word hash groups, scope, and host callbacks) so physical column types, dictionary IDs, `storageMode`, `word_slot` deduplication, and shadow dual-write stay encapsulated inside `@open-mercato/search-token-provider-postgres`:

```ts
export type SearchTokenDbExecutor = Kysely<any> | Transaction<any>
export type SearchTokenProbeExecutor = Partial<QueryExecutorProvider> & { isTransaction?: boolean }

export interface SearchTokenHostCallbacks {
  logger: {
    debug(msg: string, meta?: Record<string, unknown>): void
    warn(msg: string, meta?: Record<string, unknown>): void
    error(msg: string, meta?: Record<string, unknown>): void
  }
  reportError(
    error: unknown,
    meta?: {
      module?: string
      code?: string
      attributes?: Record<string, string | number | boolean | undefined>
    },
  ): void
  resolveReadKeys(
    scope: { tenantId: string | null },
    deps?: SearchTokenKeyDeps,
    options?: { domains?: readonly SearchTokenKeyDomain[]; updateScopeWarmCache?: boolean },
  ): Promise<readonly SearchTokenKeyMaterial[]>
  resolveWriteKeySet(
    scope: { tenantId: string | null },
    deps?: SearchTokenKeyDeps,
    context?: { entityType?: string },
  ): Promise<SearchTokenKeySet>
  hashSearchToken(normalizedToken: string, keyMaterial: SearchTokenKeyMaterial): KeyedSearchTokenHash
  hashSearchTokenCandidates(
    normalizedTokens: readonly string[],
    readKeys: readonly SearchTokenKeyMaterial[],
  ): { allHashes: string[]; hashesByWord: string[][] }
  hashLegacyToken(normalizedToken: string, config?: SearchConfig): string
  resolvePresenceCacheTtlMs?(): number
  isDebugEnabled?(): boolean
  onCompactV2Detected?(): void
}

export interface SearchTokenLogicalProjection {
  entityTypeRef: string
  recordIdRef: string
  organizationIdRef: string
  tenantIdRef: string
  recordIdIsUuid: boolean
}

export interface SearchTokenProvider {
  readonly id: string
  readonly contractVersion: 1

  // Storage-mode detection, retry, cache invalidation, and test hooks
  detectStorageMode(db: SearchTokenProbeExecutor, opts?: { forceRefresh?: boolean }): Promise<SearchTokenStorageMode>
  isSchemaMismatchError(error: unknown, cachedMode?: SearchTokenStorageMode): boolean
  withStorageModeRetry<T>(
    db: SearchTokenProbeExecutor,
    operation: (mode: SearchTokenStorageMode) => Promise<T>,
  ): Promise<T>
  invalidateStorageModeCache(): void
  invalidatePresenceCache(): void
  invalidateDictionaryCache(): void
  invalidateAllSchemaCaches(): void
  setStorageModeForTests(mode: SearchTokenStorageMode | null): void

  // Read-only paths (safe on read replicas; MUST only call dictionary lookup*, never ensure*)
  tableExists(db: SearchTokenDbExecutor): Promise<boolean>
  createAvailability(deps: SearchTokenAvailabilityDeps): SearchTokenAvailability
  prepareReadContext(db: SearchTokenDbExecutor, input: PrepareSearchTokenReadInput): Promise<SearchTokenReadContext>
  hasTokens(db: SearchTokenDbExecutor, input: SearchTokenPresenceInput): Promise<boolean>
  buildPositiveSubquery(eb: ExpressionBuilder<any, any>, input: SearchTokenSubqueryInput): BuildSearchTokensSubqueryResult
  buildMultiFieldPositiveSubquery?(
    eb: SearchTokenDynamicExpressionBuilder,
    input: SearchTokenMultiFieldSubqueryInput,
  ): BuildSearchTokensSubqueryResult
  buildPositivePredicate(eb: ExpressionBuilder<any, any>, input: SearchTokenPredicateInput): RawBuilder<boolean>
  buildExclusionPredicate(input: SearchTokenExclusionInput): RawBuilder<boolean>
  findEntityIds(db: SearchTokenDbExecutor, input: LogicalTokenLookupInput): Promise<SearchTokenLookupResult>
  findEntityIdsAcrossSources(
    db: SearchTokenDbExecutor,
    input: LogicalCrossSourceLookupInput,
  ): Promise<SearchTokenLookupResult>
  searchRankedCandidates(
    db: SearchTokenDbExecutor,
    input: LogicalRankedSearchInput,
  ): Promise<RankedTokenCandidate[]>

  // Write & maintenance paths (primary executor; accept optional `trx` or Transaction executor directly,
  // allocating dictionary IDs on caller trx when supplied and never caching uncommitted trx entries)
  replaceForRecord(db: SearchTokenDbExecutor, input: LogicalRecordWriteInput): Promise<void>
  replaceForBatch(db: SearchTokenDbExecutor, input: LogicalBatchWriteInput): Promise<void>
  deleteForRecord(db: SearchTokenDbExecutor, input: LogicalRecordDeleteInput): Promise<void>
  purgeEntity(db: SearchTokenDbExecutor, input: LogicalEntityPurgeInput): Promise<void>
  purgeOrphans(db: SearchTokenDbExecutor, input: LogicalOrphanPurgeInput): Promise<void>
  retireScopedCatalogue(db: SearchTokenDbExecutor, input: LogicalCatalogueRetireInput): Promise<void>
}

// PostgreSQL-specific companion support exported by @open-mercato/search-token-provider-postgres
// for thin shared/dictionary.ts facades and query_index cutover/rekey DDL (search-tokens-backfill.ts).
export interface SearchTokenPostgresSupport {
  lookupEntityTypeId(
    db: SearchTokenDbExecutor,
    entityType: string,
    options?: { bypassNegativeCache?: boolean },
  ): Promise<number | null>
  lookupEntityTypeIds(db: SearchTokenDbExecutor, entityTypes: Iterable<string>): Promise<Map<string, number>>
  lookupEntityTypeNamesById(db: SearchTokenDbExecutor, ids: Iterable<number>): Promise<Map<number, string>>
  lookupFieldId(db: SearchTokenDbExecutor, field: string): Promise<number | null>
  lookupFieldIds(db: SearchTokenDbExecutor, fields: Iterable<string>): Promise<Map<string, number>>
  ensureEntityTypeId(db: SearchTokenDbExecutor, entityType: string): Promise<number>
  ensureEntityTypeIds(db: SearchTokenDbExecutor, entityTypes: Iterable<string>): Promise<Map<string, number>>
  ensureFieldIds(db: SearchTokenDbExecutor, fields: Iterable<string>): Promise<Map<string, number>>
  acquireShadowLock(trx: SearchTokenDbExecutor, entityType: string, entityId: string): Promise<void>
  acquireShadowLocks(trx: SearchTokenDbExecutor, entityType: string, entityIds: Iterable<string>): Promise<void>
}
```

Compile `buildPositiveSubquery` (backing `tokenLookup.ts`'s exported `buildSearchTokensSubquery` facade and `HybridQueryEngine.buildSearchTokensSub`, keeping `tokenLookup.ts` zero-SQL and preserving existing spies in `hybrid-engine.test.ts` and `search-alias-concurrency.test.ts`), `buildPositivePredicate` (backing `buildSearchTokensInPredicate`), and `buildExclusionPredicate` (building raw `sql` expressions without an `ExpressionBuilder`, matching `not-ilike.ts` call sites in `BasicQueryEngine`) synchronously from the prepared `SearchTokenReadContext` using caller-provided bindings. Both `buildPositivePredicate` and `buildExclusionPredicate` return non-null `RawBuilder<boolean>` (failing closed to `sql<boolean>\`false\`` when no match is possible). Pass per-call `keyDeps?: SearchTokenKeyDeps` on read/write inputs so request-scoped `encryptionService` and `kmsService` flow through a process-singleton provider, and preserve dual-domain `['plaintext', 'encrypted']` default reads (`#11995`) with `{ updateScopeWarmCache: false }` for cross-tenant paging in `resolveReadKeys`. In `SearchTokenHostCallbacks`, `reportError` bridges `reportTelemetryError` (`packages/shared/src/lib/telemetry/runtime.ts`, whose 2nd param `context?` structurally matches `meta?`), `resolveWriteKeySet` wraps `resolveSearchTokenWriteKeySet` with `resolveWriteKeySetOrThrow`'s `EncryptionUnavailableError` sanitization/telemetry (`search-tokens.ts`), and `onCompactV2Detected` replaces `storageMode.ts`'s direct call to `warnDeprecatedSearchConfigForCompactV2()`. For `searchRankedCandidates`, host-supplied eligibility (`buildQueryIndexSearchScopePredicate`) and index-document (`buildIndexDocFilterExists`) builders consume `SearchTokenLogicalProjection` qualified `string` refs (`entityTypeRef`, `recordIdRef`, `organizationIdRef`, `tenantIdRef`) directly via `sql.ref(...)` — both builders already cast `(${sql.ref(target.recordIdRef)})::text`, while `stale.ts` surviving-projection anti-joins handle `uuid`/`text` normalization using `recordIdIsUuid`. `SearchTokenProvider.purgeOrphans` and `SearchTokenProvider.retireScopedCatalogue` return `Promise<void>` matching `stale.ts`'s `purgeOrphans` and `retireScopedCatalogueRows`. Do not expose a caller-configurable table, a standalone SQL endpoint, or raw provider queries to request code.

Keep `TokenSearchStrategy`, the `tokens` strategy ID, existing facade imports and exports in `packages/shared/src/lib/search/{tokenLookup,availability,dictionary,storageMode}.ts` (preserving `<DB = SearchTokenDictionaryDatabase>` generics in `dictionary.ts` and `isSearchFilterOp`/`hasSearchFilter` exports in `availability.ts`), established DI keys, all HTTP response shapes, the 6 `mercato query_index search-tokens:*` commands, and lifecycle events (`query_index.search_token.swapped`, `query_index.search_token.rekeyed`). Document the package ownership and registration API in `apps/docs/docs/architecture/infrastructure-providers.mdx` and `packages/create-app/agentic/guides/infrastructure-providers.md` (with lockstep updates to `source-link-inventory.json` and `source-link-inventory.test.ts` when linking the new `src/providers/` file).

## 📝 Migration & Backward Compatibility

Hoisted multi-field `$or` search-token prefiltering extends `SearchTokenProvider` (contract version `1`) with an additive optional method `buildMultiFieldPositiveSubquery?(eb, input: SearchTokenMultiFieldSubqueryInput)` alongside the `supportsMultiFieldSearchTokenSubquery()` and `buildMultiFieldSearchTokensSubquery()` helpers in `@open-mercato/shared/lib/search/tokenLookup`. The existing single-field `SearchTokenSubqueryInput` (`field: string`), `buildPositiveSubquery`, `buildSearchTokensSubquery`, and `buildSearchTokensInPredicate` contracts remain unchanged. `@open-mercato/search-token-provider-postgres` implements `buildMultiFieldPositiveSubquery` (using `field = any($ids::int[])` / `field in (...)` and `GROUP BY entity_id, field` for multi-word queries so cross-field token mixing cannot occur). Existing contract-version-1 providers that omit `buildMultiFieldPositiveSubquery` require no changes: `supportsMultiFieldSearchTokenSubquery()` returns `false`, `buildMultiFieldSearchTokensSubquery()` returns `null`, and `HybridQueryEngine` falls back automatically to per-branch single-field `$or` compilation, preserving matches on every `$or` branch.

The deal board can supply an internal ID reader for a scoped single-source lookup. The built-in provider hands the existing parameterized select to that reader for use in a bounded batch on the same executor and visibility scope. Each reader falls back to its original execution if a batch fails, preserving its own retry behavior. The deal board reuses search definitions within the request and keeps stage filters and candidate limits separate. Regression coverage verifies a single statement for three scoped candidate reads and preserves tenant and organization bindings in the token select.

The package extraction adds no schema migrations or backfill beyond `#11916` and preserves all public facade imports, CLI commands, and events. Preserve `#11916`'s Emergency Security Exception decisions (no raw `token` writes on `compact_v2`; `@deprecated earliest-removal=0.13.0` on `OM_SEARCH_STORE_RAW_TOKENS`, `OM_SEARCH_HASH_ALGO`, and `buildAggregateSearchFilter` while keeping `'search_text'` wildcard read compatibility during the deprecation window). Existing apps and standalone templates upgrade through normal workspace/package versions across `legacy_v1`, `legacy_v1_with_shadow`, and `compact_v2`; deploy web, workers, and CLI with matching package versions and qualify a mixed-version rolling upgrade against the same database. Changes to hashing, runtime provider selection, or alternate physical backends (such as a `GIN int8[]` driver) remain separate designs.

When the implementation PR ships, document the additive public contract surfaces (`@open-mercato/search-token-provider-postgres`, the new `src/providers/<token-family>.ts` app registration family and generated manifest, the new `@open-mercato/shared/lib/search/tokenProvider` export subpath, and the additive `SearchTokenProvider` / `SearchTokenPostgresSupport` interfaces) in `UPGRADE_NOTES.md` and record their stability classification in `BACKWARD_COMPATIBILITY.md` (Change Records index plus §2, §4, and §14 entries).

## 📝 Edge Cases & Failure Scenarios

| Condition | Handling | Residual risk |
| --- | --- | --- |
| Explicit stock registration is malformed | Fail the affected bootstrap with a stable provider reason. Operators can restore stock registration without modifying data. | Misconfiguration can prevent a process from starting. |
| Missing HMAC search-token key with `OM_SEARCH_ENABLED=true` | `bootstrap` and `bootstrapProcessRoot` (outside `NEXT_PHASE=phase-production-build`) throw `SearchTokenKeyConfigurationError`; `mercato init`, `search-tokens:backfill`, `search-tokens:rekey`, and preflight scripts exit with code `78` (`EX_CONFIG`). Packed shared-only smoke fixtures must either configure a key or set `OM_SEARCH_ENABLED=false`. | Unconfigured standalone environments fail fast until a key is provisioned. |
| Live shadow swap (`legacy_v1_with_shadow` → `compact_v2`) mid-request | Outside transactions, query engines retry once via inline `queryCore` catch (calling `detectStorageMode(..., { forceRefresh: true })`, then if the mode changed or multiple modes were observed, resetting `searchAvailabilityInstance` and invalidating dictionary + presence caches while preserving the freshly probed mode; tracking `observedSearchTokenModes`) and lookup/probe/writer helpers retry via `withSearchTokenStorageModeRetry`. Inside transactions, invalidate all schema caches (`invalidateAllSchemaCaches()`) and rethrow. | In-flight transactional requests spanning the swap fail once and rely on normal caller retry. |
| Dictionary allocation inside caller transaction or dictionary overflow | `ensure*` runs on caller `trx` without writing to process cache (`!isTransactionalExecutor(db)`), avoiding both pool self-deadlocks and cache poisoning on rollback. Overflow throws `SearchTokenDictionaryOverflowError` and reports telemetry. | Very high-cardinality dynamic field names could approach `integer` limits if unguarded. |
| Read-replica executor (`#11935`) or replication lag | Read paths execute only read-only `lookup*` (never `ensure*` writes); dictionary cache negative TTL (5 s) bounds stale misses after new types/fields appear on primary. | Brief read lag immediately after introducing a brand-new entity type or field on primary. |
| Missing token table on an older deployment or no tokens for a scope | Retain each host path's current probe, empty-result, diagnostic, or host `SAVEPOINT`-isolated pre-migration maintenance behavior. | Missing indexes still limit encrypted search until normal migration/reindex runs. |
| Duplicate token updates from projection and search paths | Preserve `scopeDeleteToDocFields: true` for `TokenSearchStrategy`, canonical `cf:` names, unchanged-row `(field, token_hash, key_version)` skip, and deterministically ordered `pg_advisory_xact_lock` serializing both `compact_v2` mutations (against `rekey`) and `legacy_v1_with_shadow` dual-writes (against `backfill`). | Existing async paths retain their convergence window. |
| Hot keys / dense single-token skew and large ID lists | Mitigated by declarative `SearchFieldPolicy` (`#11915`/`#11916`), `array-bound-list.ts` (`#11783`) in both query engines, and `buildUserIdListPredicate` in `auth/api/users/route.ts` (plus open `#11932` `OFFSET 0` single-token pagination). | Four direct routes (`checkout/api/transactions`, `customer_accounts/api/admin/users`, `inbox_ops/api/proposals`, `messages/api`) pass unbounded `findEntityIdsBySearchTokens` ID arrays into `IN`/`$in`; `customers/api/deals/aggregate` passes `findEntityIdsBySearchTokensAcrossSources` IDs via `restrictToIds()` into raw SQL `id IN (?, ...)`; and `customers/api/deals/map` passes `findEntityIdsBySearchTokensAcrossSources` IDs into raw SQL `IN (?, ...)` via `fetchLocatedContactIds`/`fetchLocatedDealIds` (`packages/core/src/modules/customers/lib/dealsMapLocatedDeals.ts`) before its secondary MikroORM `$in` `CustomerEntity` read (while querying deals via `QueryEngine`), all sharing Postgres's 65,535 bind-parameter ceiling; follow up separately rather than changing pagination semantics during extraction. |
| Process restarts with incompatible host/package versions | Reject incompatible registration metadata when present and preserve stock package compatibility within the qualified upgrade range. | A mismatched deployment may require package rollback. |

## 📝 Risks & Impact Review

Validate changes against real PostgreSQL fixtures in ephemeral schemas (`#12039` / `scripts/repo-wide-guards.mjs`), comparing representative `EXPLAIN (ANALYZE, BUFFERS)` captures before and after extraction on sizable multi-org/multi-tenant datasets and proving packed standalone operation without full-text or vector packages selected.

### Risk Register

#### Encrypted list search regression or cross-tenant/cross-organization leakage
- **Scenario:** Extracting token SQL or changing `SearchTokenHostCallbacks` alters 5-state scope filtering, `word_slot` multi-key reads, `encryption_maps`/`custom_field_defs` fail-closed guards, or plaintext `ILIKE` bypasses, returning wrong or cross-tenant/cross-org records.
- **Severity:** Critical
- **Affected area:** `BasicQueryEngine`, `HybridQueryEngine`, `not-ilike.ts`, direct lookup routes (`auth/api/users`, `customer_accounts/api/admin/users`, `customers/api/*`, `messages`, `checkout/api/transactions`, `inbox_ops/api/proposals`), and `TokenSearchStrategy`
- **Mitigation:** Preserve exact 5-state scope predicates (`=`/`IS NULL`, `organizationIds: []` fail-closed), keep `tokenKey.ts`/`tokenize.ts`/`fieldPolicy.ts` host-owned, require per-call `keyDeps`, retain fail-closed ciphertext guards, and enforce parity across `TC-QIDX-11831-compact-search-parity.spec.ts`, `TC-SEARCH-5183-row-authorization`, and encrypted direct-route `.pg.test.ts` suites.
- **Residual risk:** Caller routes outside `QueryEngine` that construct `$in` or raw SQL `IN (?, ...)` predicates remain subject to Postgres's 65,535 bind-parameter limit until separately migrated to `array-bound-list.ts` or `QueryEngine`.

#### Transactional dictionary allocation cache poisoning or pool self-deadlock
- **Scenario:** Dictionary allocation (`ensure*`) runs on a separate pool connection while the caller holds a transaction (deadlocking under bounded pools or missing uncommitted RLS context), or caches an ID allocated inside a rolled-back transaction.
- **Severity:** High
- **Affected area:** `dictionary.ts`, `search-tokens.ts`, `TokenSearchStrategy.bulkIndex`, always-consistent `query_index` projection writes, and Enterprise database runtime
- **Mitigation:** Require explicit `SearchTokenDbExecutor` / `trx` propagation across all write methods (removing `TokenSearchStrategy`'s `asTransactionalBatchExecutor()` Proxy), enforce `cacheEntry = !isTransactionalExecutor(db)`, keep read paths strictly `lookup*`-only (`#11935`), and isolate optional host pre-migration SQL in `SAVEPOINT`s (`#8684`/`#8697`).
- **Residual risk:** Extremely high-cardinality dynamic field names can still exhaust `integer` dictionary IDs (`SearchTokenDictionaryOverflowError`).

#### Live shadow dual-write lock contention, swap drift, or schema-mismatch errors
- **Scenario:** Concurrent writes, `TokenSearchStrategy.purge`, `stale.ts` cleanup, `search-tokens:backfill`, or `search-tokens:rekey` deadlock on `search_tokens` / `search_tokens_v2`, or a live `search-tokens:swap` triggers PostgreSQL errors (`42883`/`42703`/`42804`/`22P02`/`42P01`) in flight.
- **Severity:** High
- **Affected area:** `search-tokens.ts`, `stale.ts`, `search-tokens-backfill.ts`, `storageMode.ts`, `BasicQueryEngine`, `HybridQueryEngine`
- **Mitigation:** Acquire deterministically sorted `pg_advisory_xact_lock(hashtextextended('om:st:...', 0))` in 500-row batches on both `compact_v2` (`search_tokens`) and `legacy_v1_with_shadow` (`search_tokens_v2`), preserve `isSchemaMismatchError` + `withStorageModeRetry` + inline `queryCore` non-tx single retry (`detectStorageMode(..., { forceRefresh: true })` + `invalidateDictionaryCache()` + `invalidatePresenceCache()`, without evicting the freshly probed mode), and call `invalidateAllSchemaCaches()` before rethrowing inside transactions.
- **Residual risk:** In-flight transactional requests spanning a live swap still fail once and rely on normal caller retry.

#### Query-plan regression (correlated SubPlans, sequential scans, or large direct-route IN lists)
- **Scenario:** Refactored SQL causes PostgreSQL to emit a correlated `SubPlan` per outer row, drop `search_tokens_covering_lookup_idx` / `search_tokens_presence_idx`, or exceed planner bounds on `availability.ts` probes.
- **Severity:** High
- **Affected area:** `BasicQueryEngine`, `HybridQueryEngine`, `not-ilike.ts`, `availability.ts`, `tokenLookup.ts`, `TokenSearchStrategy`
- **Mitigation:** Preserve uncorrelated positive + negative SQL structures, `enable_seqscan=off` planner guards (`1000ms` pool timeout, save/restore inside caller tx), `array-bound-list.ts` (`> 5,000`), and before/after `EXPLAIN (ANALYZE, BUFFERS)` + `search-tokens-uncorrelated.pg.test.ts` JSON plan assertions.
- **Residual risk:** Dense single-token skew on unmigrated direct routes and `OFFSET 0` single-token pagination (`#11932`) remain separate tracked work.

#### Monorepo packaging, `kysely` version drift, Docker/template drift, or client-bundle contamination
- **Scenario:** Putting `kysely` as a non-optional `peerDependency` on `shared` or misaligning versions breaks `yarn packages:check-peer-deps` / `check-dep-versions.ts` / standalone installs; omitting `clearDist: true`, `publishConfig`/`repository`, `jest-typescript-resolver.cjs`, `REPO_WIDE_GUARDS`, `Dockerfile`, `compose.fullapp.dev.yml`, `packed.container.test.ts`, manual `bootstrap-common.ts`/`package.json.template` sync, `source-link-inventory.json`, or CLI/bootstrap test updates breaks CI/Docker/tests; or `lib/search/config.ts` pulls server provider code into Next.js client bundles.
- **Severity:** Medium
- **Affected area:** `@open-mercato/shared`, `@open-mercato/search-token-provider-postgres`, `packages/cache-provider-infinispan`, `apps/mercato`, `packages/create-app/template`, `packages/cli`, Docker/CI scripts, and search UI components
- **Mitigation:** Declare `"kysely": ">=0.29.5 <1.0.0"` as an optional `peerDependency` on `@open-mercato/search-token-provider-postgres` (no pinned `kysely` in `dependencies` on either package), pass `clearDist: true` in `build.mjs` + `publishConfig`/`repository` metadata, wire all packaging/Docker/resolver/guard/test-list/template-only/source-link files in lockstep, keep `packages/shared/src/index.ts` empty and `lib/search/config.ts` strictly client-safe with explicit `packages/shared/package.json` `exports`, and gate on `yarn packages:check-peer-deps`, `yarn check:dep-versions`, `yarn template:sync`, `packed.smoke.test.ts`, and `test-create-app-integration.ts`.
- **Residual risk:** Future provider packages added alongside PostgreSQL must follow the same optional `kysely` `peerDependencies` alignment, `build.mjs` `clearDist: true`, `REPO_WIDE_GUARDS` / `CROSS_WORKSPACE_PACKED_TESTS`, and `SOURCE_PROVIDER_PACKAGE` allowlist rules.

#### Malformed stock registration or mixed-version rolling upgrade mismatch
- **Scenario:** App-owned `src/providers/` registration or generated manifest is invalid or dropped across Next.js/tsx module boundaries, or mixed web/worker/CLI versions run concurrently against the same database during a rolling deploy.
- **Severity:** Medium
- **Affected area:** `bootstrap-common.ts`, `bootstrapFromAppRoot`, `bootstrap.ts`, CLI manifest generator, `apps/mercato`, and standalone apps
- **Mitigation:** Store registry/selection state on `globalThis[Symbol.for('@open-mercato/shared/search-token-provider')]`, fail fast with sanitized errors on invalid explicit registration (never substituting a fallback), keep `NEXT_PHASE !== 'phase-production-build'` guards, and qualify mixed-version rolling upgrade across storage modes before release.
- **Residual risk:** Misconfigured explicit registrations prevent process startup until fixed; mismatched package versions during partial rollouts require deploying matching workspace versions or rolling back.

## 📝 Integration coverage

| Surface | Required coverage |
| --- | --- |
| `GET /api/search/search`, `GET /api/search/search/global` | Rank parity across 3-arm `UNION ALL` (direct, `tokenParentSource`, global `tenant_id IS NULL` with instance key), `word_slot` multi-key rotation, declared tenant-global catalogues, ordinary scoped types, entity filters, row authorization, and token fallback with external search absent. Retain/extend `TC-QIDX-5723-tenant-global-catalogue`, `TC-SEARCH-5183-row-authorization`, `token-strategy-partial-match.pg.test.ts`, and `packages/search/src/__tests__/token-strategy-compact-v2.pg.test.ts`. |
| CRUD query filters and direct list routes | Both query engines (`compact_v2`, `legacy_v1_with_shadow`, `legacy_v1`), positive and negative filters (`not-ilike.ts`), plaintext `ILIKE` bypasses, JSON-backed/multiline custom fields, empty/missing index cases, stable sort/count/pagination, multi-org boundaries, cross-tenant superadmin `unnest` paging, and non-UUID skip behavior. Retain/extend `TC-QIDX-11831-compact-search-parity.spec.ts`, `search-tokens-uncorrelated.pg.test.ts` (positive `EXPLAIN (FORMAT JSON)` asserting zero `SubPlan` nodes + `compact_v2 $not: { $ilike }` `EXPLAIN (ANALYZE, FORMAT JSON)` asserting `\(hashed SubPlan \d+\)` with `"Actual Loops":1`), `negated-text.pg.test.ts`, `search-plaintext-bypass.pg.test.ts`, and `users-cross-tenant-search.pg.test.ts`. Exercise customer, auth user, customer account, checkout transaction, Inbox Ops proposal, and message lookups with encrypted fixtures. |
| Writes, delete, cutover, and maintenance | Real always-consistent rollback (verifying dictionary allocation on caller `trx` does not poison process cache), `scopeDeleteToDocFields` writer isolation, mixed-entity batch grouping, scoped empty-batch delete, live shadow dual-write + swap + rekey, `TokenSearchStrategy.purge`, scoped catalogue retirement, soft-deleted survivor handling, orphan cleanup, and host `SAVEPOINT`-safe missing-table tolerance. Retain/extend `search-tokens-shadow-cutover.pg.test.ts`, `stale-orphan-tokens.pg.test.ts`, and exercise `mercato search reindex`, `mercato query_index reindex`, and `mercato query_index search-tokens:*`. |
| Bootstrap and packaging | Packed npm install in a standalone app extending/mirroring `scripts/test-create-app-integration.ts` and `scripts/lib/packed-kernel-boot.ts`, both DI modes, equivalent web/worker/CLI selection, `yarn packages:check-peer-deps`, `yarn check:dep-versions`, `yarn template:sync`, `template-dependency-drift.test.ts`, `source-link-inventory.test.ts`, `context-guidance-contracts.test.ts`, `explicit-sort-comparators.test.ts`, `REPO_WIDE_GUARDS` registration (`scripts/repo-wide-guards.mjs`), `generate-watch-{plan,runner,structure}.test.ts`, `mercato.test.ts`, `apps/mercato/src/__tests__/bootstrap.test.ts`, lockstep `packages/cache-provider-infinispan/src/__tests__/packed.container.test.ts`, and key-preflight behavior (`SearchTokenKeyConfigurationError` / exit `78`). Mirror `packages/cache/fixtures/packed-workspaces.ts` for a packed shared-only fixture (with a test key or `OM_SEARCH_ENABLED=false`) without the app registry or optional search module and exercise basic predicates and token lookup. Verify client-bundle safety of `lib/search/config.ts`. Keep direct construction of `TokenSearchStrategy(db, { encryptionService, kmsService })` and `BasicQueryEngine` usable without request DI. Cover invalid registration, rolling upgrade across storage modes, rollback, and Enterprise RLS / GDPR privacy / Data Exit checks. |

All new `.pg.test.ts` files MUST use ephemeral-schema isolation (`#12039` / `scripts/repo-wide-guards.mjs`), self-contained tenant/org fixtures, encryption enabled through the existing test lane, and full teardown; extend `PROTECTED_TABLES` in `packages/core/src/modules/query_index/__tests__/pg-schema-isolation.test.ts` from `search_tokens` alone to all 6 search-token tables (`search_tokens`, `search_tokens_v2`, `search_tokens_legacy`, `search_token_entity_types`, `search_token_fields`, `search_token_backfill_state`). Include the integration coverage before switching the stock path.

## 📋 Phasing

1. After `#11893` is implemented, characterize stock `compact_v2` / `legacy_v1_with_shadow` / `legacy_v1` behavior and ship `@open-mercato/search-token-provider-postgres` internally through the lookup, dictionary, storage-mode, and presence-probe facades.
2. Move query-engine, negative-predicate, and 3-arm ranked-search slices, then write, dual-write, and maintenance slices behind the logical contract without altering the 6 tables.
3. Register the fully qualified default in the monorepo app and standalone template and verify parity across web, worker, CLI (`search` + `search-tokens:*`), and Enterprise RLS.

## 📋 Implementation Plan

1. **Verify prerequisites and settle in-flight base changes.** Link the merged implementation PR for `#11893` and verify the shipped manifest/bootstrap helper. Check the status on `main` of in-flight adjacent PRs (`#11932` single-token `OFFSET 0` pagination in `token.strategy.ts`, `#11935` optional read replicas, `#12055` reindexing all registered entities) and audit all runtime SQL references to the 6 search-token tables (`search_tokens`, `search_tokens_v2`, `search_tokens_legacy`, `search_token_entity_types`, `search_token_fields`, `search_token_backfill_state`).
2. **Ship a working package slice with thin host facades and monorepo wiring.** Add the logical server contract (`packages/shared/package.json` explicit export subpath, keeping `packages/shared/src/index.ts` empty and `lib/search/config.ts` strictly client-safe) and `@open-mercato/search-token-provider-postgres` (zero runtime back-edges to `shared`/`core`/`search`, host-injected `SearchTokenHostCallbacks`, `"kysely": ">=0.29.5 <1.0.0"` declared as an optional `peerDependency` on `@open-mercato/search-token-provider-postgres` with zero direct `kysely` pin in `dependencies` on either package so MikroORM's single `kysely` instance is shared and `yarn packages:check-peer-deps`, `yarn check:dep-versions`, and age-gate checks pass, built via `scripts/build-package.mjs` with explicit `clearDist: true` in `build.mjs`, real `watch.mjs` if `"watch"` is declared, `"publishConfig": { "access": "public" }`, `"repository"` metadata, and explicit `.sort()` comparators). Register any cross-package SQL-reference/packed-workspace tests under `packages/*/src` in `REPO_WIDE_GUARDS` (`scripts/repo-wide-guards.mjs`) or `CROSS_WORKSPACE_PACKED_TESTS` (`scripts/ci/run-related-unit-tests.mts`), and wire `scripts/jest-typescript-resolver.cjs` (`SOURCE_PROVIDER_PACKAGE`), `packages/cache-provider-infinispan/src/__tests__/packed.container.test.ts`, `Dockerfile`, `docker-compose.fullapp.dev.yml`, `starters/docker/compose.fullapp.dev.yml`, `docker/scripts/dev-entrypoint.sh`, `apps/mercato/package.json`, and `packages/create-app/template/package.json.template`. Route `packages/shared/src/lib/search/{tokenLookup,availability,dictionary,storageMode}.ts` through the adapter (preserving all public exports including `buildSearchTokensSubquery`, `dictionary.ts` generics, and `availability.ts` filter helpers), unifying `availability.ts` `tableExists` on `table_schema = current_schema()`. Verify stock SQL, planner guards, dictionary transactional-cache safety, direct consumers, and a packed shared-only install (mirroring `packages/cache/fixtures/packed-workspaces.ts`) using `availability-probe.pg.test.ts` and `users-cross-tenant-search.pg.test.ts`.
3. **Move read and write slices.** Migrate both query engines and `not-ilike.ts` (`buildPositiveSubquery`, non-null `buildPositivePredicate`, and non-null `buildExclusionPredicate` without `eb`), then `TokenSearchStrategy` (3-arm `UNION ALL` passing `SearchTokenLogicalProjection` qualified `string` refs directly to `buildQueryIndexSearchScopePredicate`/`buildIndexDocFilterExists`, and replacing `asTransactionalBatchExecutor()` with explicit `trx` support), then `search-tokens.ts` and `stale.ts` (preserving `retireScopedCatalogueRows`, keeping `search-tokens-backfill.ts` cutover/rekey DDL in `query_index` backed by `SearchTokenPostgresSupport` / `shared` facades). Extend `pg-schema-isolation.test.ts` `PROTECTED_TABLES` to all 6 search-token tables, and keep `search-tokens-uncorrelated.pg.test.ts` (positive `EXPLAIN (FORMAT JSON)` zero-`SubPlan` check + `compact_v2 $not: { $ilike }` `EXPLAIN (ANALYZE, FORMAT JSON)` `\(hashed SubPlan \d+\)` / `"Actual Loops":1` check), `negated-text.pg.test.ts`, `search-plaintext-bypass.pg.test.ts`, `token-strategy-compact-v2.pg.test.ts`, and `search-tokens-shadow-cutover.pg.test.ts` green on every slice.
4. **Register and qualify the default.** Reuse `#11893` conventions with `globalThis[Symbol.for('@open-mercato/shared/search-token-provider')]` registry backing, `src/providers/` template sync, manual lockstep updates to `bootstrap-common.ts` (monorepo + template) and `package.json.template`, `bootstrapFromAppRoot`, `bootstrap.ts` (preserving `NEXT_PHASE !== 'phase-production-build'`), CLI manifest generator + `mercato init` (`packages/cli/src/mercato.ts`) + `generate-watch-{plan,runner,structure}.ts`, `init-encryption-preflight.ts`, and exact assertions in `generate-watch-{plan,runner,structure}.test.ts`, `mercato.test.ts`, and `apps/mercato/src/__tests__/bootstrap.test.ts`. Update `apps/docs/docs/architecture/infrastructure-providers.mdx`, `packages/create-app/agentic/guides/infrastructure-providers.md`, `packages/create-app/agentic/shared/ai/harness/source-link-inventory.json`, `packages/create-app/scripts/source-links/source-link-inventory.json`, `packages/create-app/src/lib/source-link-inventory.test.ts` (and `context-guidance-contracts.test.ts` if `AGENTS.md` routing wording changes), `UPGRADE_NOTES.md`, and `BACKWARD_COMPATIBILITY.md`. Extend `scripts/test-create-app-integration.ts` / `scripts/lib/packed-kernel-boot.ts` and test across web, worker, `mercato search reindex`, `mercato query_index reindex`, and all 6 `mercato query_index search-tokens:*` commands. Confirm remaining physical-table **SQL** references are strictly migrations/entities, `search-tokens-backfill.ts` cutover/rekey DDL, `reindexer.ts` self-reindex guard, `system-entities.ts` reserved IDs, the 3 synced `encryption-preflight` scripts, RLS declarations/inventory, GDPR privacy exemptions, Data Exit exclusions, and tests (including integration-test fixture helpers such as `packages/onboarding/src/modules/onboarding/__integration__/helpers/workspaceFixture.ts`), with non-SQL CLI/log/diagnostic strings explicitly exempt. Compare `EXPLAIN (ANALYZE, BUFFERS)` query plans and run rolling-upgrade, rollback, and Enterprise RLS suites before releasing.
5. **Archive the Delta** into `.ai/specs/capabilities/search-token-providers.md` on the implementation PR.

## 📝 Final Compliance Report — 2026-12-09

### AGENTS.md Files Reviewed
- `AGENTS.md` (root)
- `packages/shared/AGENTS.md`
- `packages/core/AGENTS.md`
- `packages/search/AGENTS.md`
- `packages/cli/AGENTS.md`
- `packages/create-app/AGENTS.md`
- `.ai/specs/AGENTS.md`
- `.ai/qa/AGENTS.md`
- `BACKWARD_COMPATIBILITY.md`

### Compliance Matrix

| Rule Source | Rule | Status | Notes |
| --- | --- | --- | --- |
| Root `AGENTS.md` | Tenant/organization scoping (`organization_id`, 5-state scope, RLS) | Compliant | Exact 5-state scope (`organizationIds: []` fail-closed, `=`/`IS NULL`) and all 6 RLS table entries preserved. |
| Root `AGENTS.md` | No direct ORM relationships between modules | Compliant | Provider imports zero Mercato modules at runtime; cross-module links use logical entity IDs only. |
| Root `AGENTS.md` & `shared` `AGENTS.md` | Decryption, key handling & zero crypto duplication | Compliant | `tokenKey.ts`/`tokenize.ts` remain single crypto authority via host callbacks; fail-closed bootstrap (`SearchTokenKeyConfigurationError`) and exit `78` preflights preserved. |
| Root `AGENTS.md` | Structured logging (`createLogger` including `debug`) + `reportError` | Compliant | `SearchTokenHostCallbacks.logger` includes `debug`/`warn`/`error` and `reportError` bridges `reportTelemetryError` (`TelemetryRuntime.reportError` shape). |
| `BACKWARD_COMPATIBILITY.md` | Public contract preservation (§1–§14), `#11831` Emergency Security Exception, `UPGRADE_NOTES.md` | Compliant | Thin `shared` facades (including `buildSearchTokensSubquery`, `dictionary.ts` generics, `availability.ts` helpers), DI keys, CLI commands, events (`swapped`/`rekeyed`), `@deprecated earliest-removal=0.13.0` bridges, and `UPGRADE_NOTES.md`/`BACKWARD_COMPATIBILITY.md` plan documented. |
| `create-app` `AGENTS.md` & `.ai/lessons.md` | Template sync, `globalThis[Symbol.for(...)]` registry, client-bundle isolation | Compliant | `src/providers/`, manual `bootstrap-common.ts` & `package.json.template` sync, `infrastructure-providers.md` + `source-link-inventory` lockstep, `Symbol.for(...)` registry, empty `shared/src/index.ts`, and browser-safe `lib/search/config.ts` specified. |
| Root `AGENTS.md` & `cli` `AGENTS.md` | Packaging, dependencies, Docker/Compose, Jest resolver, CLI generators & guards | Compliant | `"kysely": ">=0.29.5 <1.0.0"` optional `peerDependency` on `@open-mercato/search-token-provider-postgres` (`yarn packages:check-peer-deps`, `yarn check:dep-versions`), `build.mjs` `clearDist: true` + `publishConfig`/`repository`, `REPO_WIDE_GUARDS` / `CROSS_WORKSPACE_PACKED_TESTS`, `jest-typescript-resolver.cjs`, `Dockerfile`/Compose/`dev-entrypoint.sh`, `packed.container.test.ts`, and `mercato init`/watch-mode CLI generator + tests specified. |
| `.ai/qa/AGENTS.md` | Ephemeral-schema `.pg.test.ts` isolation & self-contained fixtures | Compliant | Requires ephemeral schemas (`#12039` / `pg-schema-isolation.test.ts` extended to all 6 tables), self-contained fixtures, and packed standalone tests. |
| `.ai/specs/AGENTS.md` | Required spec sections & Risk Register format | Compliant | Includes TLDR, Overview, Problem Statement, Proposed Solution, Architecture, Data Model, API Contracts, structured Risk Register, Final Compliance Report, and Changelog. |
| Root `AGENTS.md` & `ui` `AGENTS.md` | UI/DS compliance & Money value objects | N/A | Server-only infrastructure extraction; no UI components or monetary fields introduced. |

### Internal Consistency Check

| Check | Status | Notes |
| --- | --- | --- |
| Architecture ownership matches API Contracts & Data Model | Pass | `SearchTokenProvider` (including `buildPositiveSubquery`, non-null predicates, and `retireScopedCatalogue` matching `stale.ts`'s `retireScopedCatalogueRows`), `SearchTokenHostCallbacks`, `SearchTokenLogicalProjection`, and `SearchTokenPostgresSupport` align with `search-tokens-backfill.ts` cutover DDL ownership and 6-table governance. |
| Compatibility invariants match Integration coverage & Implementation Plan | Pass | Non-tx vs in-tx retry cache invalidation, `TokenSearchStrategy.purge` shadow locking, `EXPLAIN` plan assertions, `table_schema = current_schema()`, host `SAVEPOINT`s, advisory lock scope, and `trx` dictionary cache rules align across all sections. |
| Env vars & packaging checklist match Migration & Risks | Pass | All 19 active + 2 deprecated `OM_SEARCH_*` vars, optional `kysely` `peerDependency` alignment, `clearDist: true`, `REPO_WIDE_GUARDS` / `CROSS_WORKSPACE_PACKED_TESTS`, Docker/template/source-link sync, and `UPGRADE_NOTES.md` plan match across sections. |

### Non-Compliant Items

None.

### Verdict

- **Fully compliant**: Approved — ready for implementation once `#11893` lands.

## Changelog

- 2026-12-28 — Added optional `SearchTokenProvider.buildMultiFieldPositiveSubquery?` (`SearchTokenMultiFieldSubqueryInput`) and `tokenLookup` helpers (`supportsMultiFieldSearchTokenSubquery`, `buildMultiFieldSearchTokensSubquery`) for hoisted homogeneous `$or` semi-join prefiltering, preserving `SearchTokenSubqueryInput` unchanged and falling back to per-branch single-field compilation for legacy v1 providers.

- 2026-12-19 — Batch scoped deal board candidate ID reads and single-source token lookups through the existing query engines and PostgreSQL token provider.

- 2026-12-09 — Post-merge alignment with shipped `#12074` (`9bdf06b12f`): updated `kysely` packaging guidance from pinned `dependencies` to optional `peerDependencies` (`>=0.29.5 <1.0.0`) on `@open-mercato/search-token-provider-postgres` (no direct `kysely` pin on `shared`) and noted `CROSS_WORKSPACE_PACKED_TESTS` selection for `packed.smoke.test.ts`.

- 2026-12-09 — Addressed Round 2 pre-implementation audit findings (`R2-F1`–`R2-F4`): added `buildPositiveSubquery` to `SearchTokenProvider` (backing `tokenLookup.ts`'s `buildSearchTokensSubquery` facade and `HybridQueryEngine.buildSearchTokensSub`) and tightened `buildPositivePredicate` / `buildExclusionPredicate` to non-null `RawBuilder<boolean>`; specified `"kysely": "0.29.5"` in production `dependencies` (not `peerDependencies`), `build.mjs` `clearDist: true`, `watch.mjs`, `publishConfig`/`repository`, `explicit-sort-comparators`, `REPO_WIDE_GUARDS`, manual `bootstrap-common.ts` & `package.json.template` sync, `mercato init` + CLI/bootstrap test lockstep, `source-link-inventory` lockstep, and replaced the inaccurate `standalone.mdx` link; fixed non-tx vs in-tx query-engine retry cache invalidation, `stale.ts`'s `retireScopedCatalogueRows` export name, and `SearchTokenHostCallbacks` / facade wrapper notes; and refined `TokenSearchStrategy.purge` shadow locking, direct-route raw SQL `IN (?, ...)` (`deals/aggregate`, `deals/map`), and Step 4 physical-table SQL audit scope.
- 2026-12-09 — Addressed Round 1 pre-implementation audit findings (`R1-F1`–`R1-F11`): aligned `SearchTokenHostCallbacks`, `SearchTokenProvider`, `SearchTokenLogicalProjection`, and `SearchTokenPostgresSupport` with shipped `tokenKey.ts`, `storageMode.ts`, `dictionary.ts`, `availability.ts`, `not-ilike.ts`, `search-scope.ts`, `index-doc-filter.ts`, and `stale.ts` signatures; reconciled `search-tokens-backfill.ts` cutover DDL and allowed runtime references (`encryption-preflight`, `reindexer.ts`, `system-entities.ts`); added monorepo packaging, `kysely@0.29.5` peer alignment, Jest/Docker/packed-test wiring, client-bundle isolation, and `globalThis[Symbol.for(...)]` / CLI generator bootstrap invariants; completed the 19-active + 2-deprecated `OM_SEARCH_*` inventory; refined governance counts, advisory-lock/`SAVEPOINT`/direct-route/CLI nuances; and added the structured Risk Register, `UPGRADE_NOTES.md` plan, and `spec-template.md` Final Compliance Report.
- 2026-12-09 — Re-baselined the specification after `#11912`, `#11915`, `#11916`, `#11952`, `#11885`, and `#12039` merged: aligned Data Model with the 6 compact/shadow/dictionary tables, replaced physical token-column references with a logical schema-opaque contract and host-injected callbacks behind thin `shared` facades, updated query/negation/writer/CLI/event inventories, documented transactional dictionary-allocation and read-replica invariants, and added the new regression suites.
- 2026-12-07 — Proposed the stock PostgreSQL search-token provider and its implementation dependency on full-text provider delivery.
