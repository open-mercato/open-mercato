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

- WHEN a generated app starts web and worker processes and runs `mercato search reindex`, any of the 6 `mercato query_index search-tokens:*` commands (`status`, `backfill`, `build-indexes`, `swap`, `drop-legacy`, `rekey`), or `mercato entities rotate-encryption-key`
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

- **Dependency inversion and zero back-edges:** The server contract lives in a dependency-light surface owned by the shared token host. `@open-mercato/search-token-provider-postgres` may depend on `kysely` and type-only contracts, and imports **no Mercato module at runtime** (no runtime or package-manifest back-edge to `shared`, `core`, or `search`). Declare `@open-mercato/search-token-provider-postgres` as a regular runtime dependency of `shared`. Because existing files in `packages/shared/src/lib/search/{tokenLookup,availability,dictionary,storageMode}.ts` currently import runtime helpers from `shared` (`logger`, `telemetry/runtime`, `number`, `bounded-decrypt`, `config`, `fieldPolicy`, `tokenize`, `tokenKey`) and are imported directly by `search-tokens-backfill.ts` and downstream consumers, the pure SQL/engine implementation moves into `@open-mercato/search-token-provider-postgres` with host-injected callbacks (`logger`, `reportError`, `resolveReadKeys`, `resolveWriteKey`, `onCompactV2Detected`), while `packages/shared/src/lib/search/{tokenLookup,availability,dictionary,storageMode}.ts` remain as thin host facades preserving all public imports (`BACKWARD_COMPATIBILITY.md`). Full-text and vector packages stay outside this dependency graph.
- **Host vs provider ownership:** Host packages retain `fieldPolicy.ts`, `tokenize.ts`, `tokenKey.ts`, `packages/shared/src/lib/encryption/dekInvalidation.ts`, `tokenContainment.ts`, `search-entity-policy.ts`, `query_index` migrations and `entities.ts`, CLI command orchestration (`search-tokens:*`), lifecycle events (`query_index.search_token.swapped`, `query_index.search_token.rekeyed`), RLS declarations (`query_index/database.ts`), GDPR privacy exemptions (`query_index/privacy.ts`), and Data Exit exclusions (`query_index/data-exit.ts`, `enterprise/modules/data_exit/lib/secretsDenylist.ts`). The PostgreSQL provider owns operational token SQL, `storageMode` detection/retry mechanics, dictionary table queries/allocations, advisory-locked shadow dual-write, and physical column/type binding.
- **Registration and bootstrap:** Mirror the stock registry in `apps/mercato` and `packages/create-app/template`, using the explicit manifest and early server bootstrap conventions landed by `#11893`. Give token registration its own family, ID, and API. Resolve the stock definition before provider consumers run across legacy and process-root DI, web, worker, scheduler, and CLI. Keep the compatibility default for legacy/direct callers with no app registration, including `TokenSearchStrategy(db, { encryptionService, kmsService })` (`packages/search/src/di.ts`). An invalid explicit registration or mismatch is a sanitized configuration error; select no replacement at runtime after a configured provider fails.
- **Settings and key preflight:** This release qualifies one PostgreSQL implementation and introduces no operator selector or public alternate-provider compatibility promise. Keep active tuning and policy settings (`OM_SEARCH_ENABLED`, `OM_SEARCH_USE_ILIKE_FOR_NON_ENCRYPTED_FIELDS`, `OM_SEARCH_ENUM_FIELDS`, `OM_SEARCH_LITERAL_SEARCH_FIELDS`, `OM_SEARCH_LONG_TEXT_PARTIALS`, `OM_SEARCH_LONG_TEXT_FIELDS`, `OM_SEARCH_TOKEN_INSTANCE_KEY`, `OM_SEARCH_TOKEN_OLD_INSTANCE_KEY`, `OM_SEARCH_MAX_CROSS_TENANT_SCOPES`) and preserve `@deprecated` (`earliest-removal=0.13.0`) handling for `OM_SEARCH_STORE_RAW_TOKENS` and `OM_SEARCH_HASH_ALGO` (warn and ignore on `compact_v2`). Keep fail-fast `assertSearchTokenKeyConfigured(kmsService)` in `bootstrap` and `bootstrapProcessRoot` (throws `SearchTokenKeyConfigurationError`), while `search-tokens:backfill`, `search-tokens:rekey`, and preflight scripts continue setting exit code `78`. The provider package opens no connection, pool, or remote service and runs no migrations; the host supplies caller-bound executors in every context.

### Call sites and owned behavior

| Existing area | Provider-owned operation | Host-owned behavior |
| --- | --- | --- |
| Basic and hybrid query engines, shared negative text predicates | Prepare `CompactSearchTokenReadContext` (`storageMode`, dictionary IDs, `readKeys`) and build uncorrelated positive token predicates (`buildSearchTokensSubquery` / `buildSearchTokensInPredicate`) using native `uuid` comparison when `recordIdIsUuid === true`, `bigint[]` (`token_hash = any($1::bigint[])`), `smallint`/`integer` dictionary IDs, 1-word `DISTINCT` fast path, and `word_slot` `CASE` `HAVING` for multi-key reads (with legacy `::text` fallback in `legacy_v1*`). For negation (`not-ilike.ts`), build correlated `EXISTS` (field-token presence) + **uncorrelated `NOT (... IN (SELECT ...))`** (single-org vs multi-org composite key, `IS NOT NULL` guards, and `compact_v2` `uuid`/`bigint[]`/`word_slot` support). | Resolve tenant/org and record IDs, apply declarative plaintext `ILIKE` bypasses for `enumFields`/`literalSearchFields` (with fail-closed `encryption_maps`/`custom_field_defs` checks), run `tokenContainment.ts` narrowing, combine positive/negative predicates, apply count/order/pagination, and run each engine's inline `queryCore(..., retriedSearchTokenMode)` schema-mismatch retry (tracking `observedSearchTokenModes` and resetting `searchAvailabilityInstance`). |
| Presence probe and direct lookups | Execute scoped existence probes (`availability.ts`, including `enable_seqscan=off` planner guard and `smallint` `entity_type` lookup), strict single-source lookups (`findEntityIdsBySearchTokens`), single-SQL cross-source `UNION ALL` + `INNER JOIN` lookups (`findEntityIdsBySearchTokensAcrossSources`), and keyset-paged cross-tenant superadmin lookups (`unnest(uuid[], bigint[], integer[])` + null-tenant pass in both `findCompactEntityIdsCrossTenant` and `findEntityIdsBySearchTokensAcrossSources`). | Preserve no-search/missing-index semantics, query normalization (`tokenizeQueryForField`), presence/dictionary cache lifecycles, `keyDeps` propagation (`resolveSearchTokenKeyDepsFromContainer`) across the 6 direct lookup callers (`auth/api/users`, `customer_accounts/api/admin/users`, `customers/api/utils`, `messages`, `checkout/api/transactions`, `inbox_ops/api/proposals`), `customers/api/utils.ts`'s own `createSearchTokenAvailability` instance, and `sales/api/utils.ts` (`buildFieldSearchFilter`, keeping `@deprecated` `buildAggregateSearchFilter` and `'search_text'` wildcard compatibility). |
| Ranked `tokens` strategy | Execute the 3-arm `UNION ALL` candidate query (Arm 1: tenant direct + `search_token_entity_types` join; Arm 2: declarative `tokenParentSource` join; Arm 3: global `tenant_id IS NULL` with instance HKDF key) with `count(distinct word_slot)` ranking, exposing a **logical projected alias** (`entity_type text`, `entity_id uuid\|text`, `organization_id`, `tenant_id`) instead of raw physical `search_tokens.*` columns. | Resolve allowed entity types, tenant-global declarations, `tokenParentSource` definitions, and key material (`encryptionService`, `kmsService`). Supply typed eligibility (`buildQueryIndexSearchScopePredicate`) and index-document (`buildIndexDocFilterExists`) expressions bound to the provider's logical projected columns so filtering runs before aggregation, ranking, and limits. Preserve full-match preference, bounded hidden-page offset retry (`#11833`), and presenter enrichment. |
| Query-index single, batch and strategy writers | Inspect, replace, and delete rows under the supplied executor across `compact_v2`, `legacy_v1_with_shadow`, and `legacy_v1`: compare unchanged compact rows by `(field, token_hash, key_version)` (no raw `token`), skip non-UUID IDs in compact/shadow tables, support `scopeDeleteToDocFields: true` (for `TokenSearchStrategy`), group mixed batches by `entityType`, scope empty-batch deletes by `(tenant_id, organization_id)`, purge `isTokenExcludedEntityType` rows, and dual-write `search_tokens_v2` under deterministically ordered `pg_advisory_xact_lock(hashtextextended('om:st:...', 0))`. | Load authorized source rows, decrypt or reject unreadable ciphertext, resolve `encryptedFields` and `multilineCustomFields` (fail-closed `custom_field_defs`), apply `SearchFieldPolicy`, tokenize, resolve write keys, and decide when reconcilers and writers run (`indexer.ts`, `batch.ts`, `reindexer.ts`, `upsert_one.ts`, `delete_one.ts`, `token.strategy.ts`). |
| Maintenance, purge, orphan cleanup, catalogue retirement, and cutover/rekey | Run scoped token maintenance SQL: `TokenSearchStrategy.purge` (entity-level `compact_v2` + shadow-locked `search_tokens_v2` delete), `stale.ts` (`purgeOrphans` and `retireScopedCatalogueRows` with `smallint` `entity_type`, `uuid::text` join to `entity_indexes`, and 500-row batched dual-delete under `acquireSearchTokenShadowLocks`), and provider-backed SQL helpers used by `search-tokens-backfill.ts`. Supply logical token column projections for surviving-projection anti-joins. | Keep `query_index` responsible for migrations, `query_index/lib/purge.ts` (which deletes `entity_indexes` only, not `search_tokens`), reindex orchestration, the 6 `search-tokens:*` CLI commands, lifecycle events (`swapped`, `rekeyed`), and projection/coverage transactions. Whole-tenant purge across all entity types (`purgeTenant(tenantId)`) is out of scope for this extraction (none exists on `main` today) and, if added later, extends the logical provider contract. |

Ground the extraction in the [availability probe](../../packages/shared/src/lib/search/availability.ts), [direct lookup helper](../../packages/shared/src/lib/search/tokenLookup.ts), [dictionary helper](../../packages/shared/src/lib/search/dictionary.ts), [storage-mode helper](../../packages/shared/src/lib/search/storageMode.ts), [negative predicate builder](../../packages/shared/src/lib/query/not-ilike.ts), [token writers](../../packages/core/src/modules/query_index/lib/search-tokens.ts), [backfill and rekey service](../../packages/core/src/modules/query_index/lib/search-tokens-backfill.ts), [projection subscriber](../../packages/core/src/modules/query_index/subscribers/upsert_one.ts), [maintenance SQL](../../packages/core/src/modules/query_index/lib/stale.ts), [customer lookup utils](../../packages/core/src/modules/customers/api/utils.ts), and [token search strategy](../../packages/search/src/strategies/token.strategy.ts). Note that `packages/core/src/modules/customer_accounts/api/admin/users.ts` already uses `findEntityIdsBySearchTokens` (`#11915`) and no longer runs direct `search_tokens` SQL. Inventory all remaining runtime references to the 6 physical tables on the implementation base; move operational SQL while leaving schema, RLS inventory, privacy exemptions, and Data Exit exclusions in their existing owners.

### Compatibility invariants

- **Scope and query plans:** Preserve exact 5-state tenant/organization semantics (`organizationIds: []` fails closed, explicit `null`, nullable global rows, declared public catalogues, and `=` / `IS NULL` instead of `IS NOT DISTINCT FROM`). Preserve uncorrelated positive AND negative (`not-ilike.ts` / `#11952`) token plans in both query engines so PostgreSQL never executes a correlated token SubPlan per outer row. Preserve `array-bound-list.ts` (`#11783`, `= any($n)` / `<> all($n)` > 5,000) in both query engines and `buildUserIdListPredicate` in `auth/api/users/route.ts`.
- **Presence probe and caches:** Preserve `globalThis[Symbol.for(...)]` backing for presence and dictionary caches, unified invalidation via `invalidateAllSearchTokenSchemaCaches()`, process-wide positive table-existence caching (`#11557`), `enable_seqscan=off` planner guards (`#11830`, short tx + 1 s timeout on pool, save/restore without adding a timeout inside caller transactions), and strict lookup discriminators (`skipped` vs `matched: true, ids: []`). Never widen access by falling back to plaintext against ciphertext after a failure (`#10634`, `#11797`).
- **Dictionary allocation, transactions, and savepoints:** When the caller passes `trx`, dictionary allocations (`ensureSearchTokenEntityTypeId` / `ensureSearchTokenFieldIds`) MUST execute on that caller `trx` (never acquiring a second pool connection, which risks self-deadlock under bounded pools or RLS) and MUST NOT populate the process-global dictionary cache (`cacheEntry = !isTransactionalExecutor(db)`). When no caller `trx` is supplied, `ensure*` runs on the non-transactional primary `db` before the writer's internal transaction so allocated IDs safely populate the process cache. Any optional or pre-migration best-effort SQL executed inside a caller transaction MUST be isolated in a `SAVEPOINT` (`#8684`/`#8697`) so PostgreSQL does not abort the outer transaction (`25P02`).
- **Read-replica readiness (`#11935` / `#11924`):** Read paths (lookups, predicates, presence probes, ranked search) may receive a read-replica executor and MUST NEVER execute dictionary `INSERT`s (`ensure*`) — only read-only `lookup*`. Writes, `ensure*`, and shadow locks require the primary executor.
- **Writers, security, and governance:** Preserve canonical `cf:` field names, `SearchFieldPolicy` rules, token caps (`2026-07-30-search-tokens-unbounded-growth.md`), ciphertext guards, `scopeDeleteToDocFields`, and deterministic advisory lock ordering. Never write raw `token` values on `compact_v2` (Emergency Security Exception in `#11912`/`#11916`). Provider errors and diagnostics exclude token text, hashes, and tenant identifiers. Retain Enterprise RLS classifications ([database declarations](../../packages/core/src/modules/query_index/database.ts)), GDPR privacy exemptions ([privacy declarations](../../packages/core/src/modules/query_index/privacy.ts)), and Data Exit exclusions ([query-index data-exit](../../packages/core/src/modules/query_index/data-exit.ts) · [secrets denylist](../../packages/enterprise/src/modules/data_exit/lib/secretsDenylist.ts)).

## 📝 Data Model

No *additional* entities, DDL, indexes, or backfill beyond `#11916` ([compact storage migration](../../packages/core/src/modules/query_index/migrations/Migration20261208000000_query_index_compact_search_tokens.ts)). `query_index` continues to own the migration history, `entity_indexes`, coverage tables, and all 6 search-token tables registered across RLS, GDPR privacy exemptions, and Data Exit exclusions:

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
export interface SearchTokenHostCallbacks {
  logger: { warn(msg: string, meta?: Record<string, unknown>): void; error(msg: string, meta?: Record<string, unknown>): void }
  reportError(error: unknown, meta: { module: string; code: string; attributes?: Record<string, string | number | boolean> }): void
  resolveReadKeys(scope: { tenantId: string | null }, domain: 'encrypted' | 'plaintext'): Promise<readonly SearchTokenKeyMaterial[]>
  resolveWriteKey(scope: { tenantId: string | null }, entityType: string): Promise<SearchTokenWriteKeySet>
  onCompactV2Detected?(): void
}

export interface SearchTokenLogicalProjection {
  entityType: RawBuilder<string>
  entityId: RawBuilder<string>
  organizationId: RawBuilder<string | null>
  tenantId: RawBuilder<string | null>
}

export interface SearchTokenProvider {
  readonly id: string
  readonly contractVersion: 1

  // Read-only paths (safe on read replicas; MUST only call dictionary lookup*, never ensure*)
  detectStorageMode(db: QueryExecutorProvider, opts?: { forceRefresh?: boolean }): Promise<SearchTokenStorageMode>
  prepareReadContext(db: QueryExecutorProvider, input: PrepareSearchTokenReadInput): Promise<SearchTokenReadContext>
  hasTokens(db: QueryExecutorProvider, input: SearchTokenPresenceInput): Promise<boolean>
  buildPositivePredicate(eb: ExpressionBuilder<any, any>, input: SearchTokenPredicateInput): RawBuilder<boolean> | null
  buildExclusionPredicate(eb: ExpressionBuilder<any, any>, input: SearchTokenExclusionInput): RawBuilder<boolean> | null
  findEntityIds(db: QueryExecutorProvider, input: LogicalTokenLookupInput): Promise<SearchTokenLookupResult>
  findEntityIdsAcrossSources(db: QueryExecutorProvider, input: LogicalCrossSourceLookupInput): Promise<SearchTokenLookupResult>
  searchRankedCandidates(db: QueryExecutorProvider, input: LogicalRankedSearchInput): Promise<RankedTokenCandidate[]>

  // Write & maintenance paths (primary executor; allocate dictionary IDs on caller trx when supplied, never caching uncommitted trx entries)
  replaceForRecord(db: Kysely<any>, input: LogicalRecordWriteInput): Promise<void>
  replaceForBatch(db: Kysely<any>, input: LogicalBatchWriteInput): Promise<void>
  deleteForRecord(db: Kysely<any>, input: LogicalRecordDeleteInput): Promise<void>
  purgeEntity(db: Kysely<any>, input: LogicalEntityPurgeInput): Promise<void>
  purgeOrphans(db: Kysely<any>, input: LogicalOrphanPurgeInput): Promise<number>
  retireScopedCatalogue(db: Kysely<any>, input: LogicalCatalogueRetireInput): Promise<number>
}
```

Compile `buildPositivePredicate` and `buildExclusionPredicate` synchronously as Kysely expressions from the prepared `SearchTokenReadContext` using caller-provided bindings. For `searchRankedCandidates`, `purgeOrphans`, and `retireScopedCatalogue`, host-supplied eligibility, index-document, and surviving-projection callbacks receive `SearchTokenLogicalProjection` rather than raw `search_tokens.*` column names. Do not expose a caller-configurable table, a standalone SQL endpoint, or raw provider queries to request code.

Keep `TokenSearchStrategy`, the `tokens` strategy ID, existing facade imports in `packages/shared/src/lib/search/{tokenLookup,availability,dictionary,storageMode}.ts`, established DI keys, all HTTP response shapes, the 6 `mercato query_index search-tokens:*` commands, and lifecycle events (`query_index.search_token.swapped`, `query_index.search_token.rekeyed`). Document the package ownership in the infrastructure provider guide and standalone setup.

## 📝 Migration & Backward Compatibility

The package extraction adds no schema migrations or backfill beyond `#11916` and preserves all public facade imports, CLI commands, and events. Preserve `#11916`'s Emergency Security Exception decisions (no raw `token` writes on `compact_v2`; `@deprecated earliest-removal=0.13.0` on `OM_SEARCH_STORE_RAW_TOKENS`, `OM_SEARCH_HASH_ALGO`, and `buildAggregateSearchFilter` while keeping `'search_text'` wildcard read compatibility during the deprecation window). Existing apps and standalone templates upgrade through normal workspace/package versions across `legacy_v1`, `legacy_v1_with_shadow`, and `compact_v2`; deploy web, workers, and CLI with matching package versions and qualify a mixed-version rolling upgrade against the same database. Changes to hashing, runtime provider selection, or alternate physical backends (such as a `GIN int8[]` driver) remain separate designs.

## 📝 Edge Cases & Failure Scenarios

| Condition | Handling | Residual risk |
| --- | --- | --- |
| Explicit stock registration is malformed | Fail the affected bootstrap with a stable provider reason. Operators can restore stock registration without modifying data. | Misconfiguration can prevent a process from starting. |
| Missing HMAC search-token key with `OM_SEARCH_ENABLED=true` | `bootstrap` and `bootstrapProcessRoot` throw `SearchTokenKeyConfigurationError`; `search-tokens:backfill`, `search-tokens:rekey`, and preflight scripts exit with code `78` (`EX_CONFIG`). Packed shared-only smoke fixtures must either configure a key or set `OM_SEARCH_ENABLED=false`. | Unconfigured standalone environments fail fast until a key is provisioned. |
| Live shadow swap (`legacy_v1_with_shadow` → `compact_v2`) mid-request | Outside transactions, query engines retry once via inline `queryCore` catch (tracking `observedSearchTokenModes`) and lookup/probe/writer helpers retry via `withSearchTokenStorageModeRetry`. Inside transactions, invalidate caches and rethrow. | In-flight transactional requests spanning the swap fail once and rely on normal caller retry. |
| Dictionary allocation inside caller transaction or dictionary overflow | `ensure*` runs on caller `trx` without writing to process cache (`!isTransactionalExecutor(db)`), avoiding both pool self-deadlocks and cache poisoning on rollback. Overflow throws `SearchTokenDictionaryOverflowError` and reports telemetry. | Very high-cardinality dynamic field names could approach `integer` limits if unguarded. |
| Read-replica executor (`#11935`) or replication lag | Read paths execute only read-only `lookup*` (never `ensure*` writes); dictionary cache negative TTL (5 s) bounds stale misses after new types/fields appear on primary. | Brief read lag immediately after introducing a brand-new entity type or field on primary. |
| Missing token table on an older deployment or no tokens for a scope | Retain each host path's current probe, empty-result, diagnostic, or `SAVEPOINT`-isolated pre-migration maintenance behavior. | Missing indexes still limit encrypted search until normal migration/reindex runs. |
| Duplicate token updates from projection and search paths | Preserve `scopeDeleteToDocFields: true` for `TokenSearchStrategy`, canonical `cf:` names, unchanged-row `(field, token_hash, key_version)` skip, and deterministically ordered `pg_advisory_xact_lock` during dual-write. | Existing async paths retain their convergence window. |
| Hot keys / dense single-token skew and large ID lists | Mitigated by declarative `SearchFieldPolicy` (`#11915`/`#11916`), `array-bound-list.ts` (`#11783`) in both query engines, and `buildUserIdListPredicate` in `auth/api/users/route.ts` (plus open `#11932` `OFFSET 0` single-token pagination). | Six non-`QueryEngine` direct routes (`checkout/api/transactions`, `customer_accounts/api/admin/users`, `inbox_ops/api/proposals`, `messages/api`, `customers/api/deals/aggregate`, `customers/api/deals/map`) still pass unbounded `findEntityIdsBySearchTokens` ID arrays into `IN`/`$in` (65,535-parameter Postgres ceiling); follow up separately rather than changing pagination semantics during extraction. |
| Process restarts with incompatible host/package versions | Reject incompatible registration metadata when present and preserve stock package compatibility within the qualified upgrade range. | A mismatched deployment may require package rollback. |

## 📝 Risks & Impact Review

The highest risks are encrypted list regressions, cross-organization/cross-tenant leakage, shadow dual-write lock contention or drift, pool self-deadlocks if dictionary writes ever escape a caller's transaction, and query-plan regressions (correlated SubPlans or seqscans). Require real PostgreSQL fixtures isolated in ephemeral schemas (`#12039` / `scripts/repo-wide-guards.mjs`) covering both query engines, multi-org/multi-tenant boundaries, key rotation (`word_slot`), live shadow cutover, and always-consistent transaction rollback. Compare representative `EXPLAIN (ANALYZE, BUFFERS)` captures before and after against the same sizable fixtures, preserving covering-index use (`search_tokens_covering_lookup_idx`), the lazy presence probe, pre-pagination filtering, and uncorrelated positive + negative plans. Expand the pack smoke test to prove the app starts and performs token operations without full-text or vector packages selected.

## 📝 Integration coverage

| Surface | Required coverage |
| --- | --- |
| `GET /api/search/search`, `GET /api/search/search/global` | Rank parity across 3-arm `UNION ALL` (direct, `tokenParentSource`, global `tenant_id IS NULL` with instance key), `word_slot` multi-key rotation, declared tenant-global catalogues, ordinary scoped types, entity filters, row authorization, and token fallback with external search absent. Retain/extend `TC-QIDX-5723-tenant-global-catalogue`, `TC-SEARCH-5183-row-authorization`, `token-strategy-partial-match.pg.test.ts`, and `packages/search/src/__tests__/token-strategy-compact-v2.pg.test.ts`. |
| CRUD query filters and direct list routes | Both query engines (`compact_v2`, `legacy_v1_with_shadow`, `legacy_v1`), positive and negative filters (`not-ilike.ts`), plaintext `ILIKE` bypasses, JSON-backed/multiline custom fields, empty/missing index cases, stable sort/count/pagination, multi-org boundaries, cross-tenant superadmin `unnest` paging, and non-UUID skip behavior. Retain/extend `TC-QIDX-11831-compact-search-parity.spec.ts`, `search-tokens-uncorrelated.pg.test.ts` (including its existing `compact_v2 $not: { $ilike }` uncorrelated `EXPLAIN` check), `negated-text.pg.test.ts`, `search-plaintext-bypass.pg.test.ts`, and `users-cross-tenant-search.pg.test.ts`. Exercise customer, auth user, customer account, checkout transaction, Inbox Ops proposal, and message lookups with encrypted fixtures. |
| Writes, delete, cutover, and maintenance | Real always-consistent rollback (verifying dictionary allocation on caller `trx` does not poison process cache), `scopeDeleteToDocFields` writer isolation, mixed-entity batch grouping, scoped empty-batch delete, live shadow dual-write + swap + rekey, `TokenSearchStrategy.purge`, scoped catalogue retirement, soft-deleted survivor handling, orphan cleanup, and `SAVEPOINT`-safe missing-table tolerance. Retain/extend `search-tokens-shadow-cutover.pg.test.ts`, `stale-orphan-tokens.pg.test.ts`, and exercise `mercato search reindex` + `mercato query_index search-tokens:*`. |
| Bootstrap and packaging | Packed npm install in a standalone app, both DI modes, equivalent web/worker/CLI selection, and key-preflight behavior (`SearchTokenKeyConfigurationError` / exit `78`). Run a packed shared-only fixture (with a test key or `OM_SEARCH_ENABLED=false`) with neither the app registry nor the optional search module and exercise basic predicates and token lookup. Keep direct construction of `TokenSearchStrategy(db, { encryptionService, kmsService })` and `BasicQueryEngine` usable without request DI. Cover invalid registration, rolling upgrade across storage modes, rollback, and Enterprise RLS / GDPR privacy / Data Exit checks. |

All new `.pg.test.ts` files MUST use ephemeral-schema isolation (`#12039` / `scripts/repo-wide-guards.mjs`), self-contained tenant/org fixtures, encryption enabled through the existing test lane, and full teardown. Include the integration coverage before switching the stock path.

## 📋 Phasing

1. After `#11893` is implemented, characterize stock `compact_v2` / `legacy_v1_with_shadow` / `legacy_v1` behavior and ship `@open-mercato/search-token-provider-postgres` internally through the lookup, dictionary, storage-mode, and presence-probe facades.
2. Move query-engine, negative-predicate, and 3-arm ranked-search slices, then write, dual-write, and maintenance slices behind the logical contract without altering the 6 tables.
3. Register the fully qualified default in the monorepo app and standalone template and verify parity across web, worker, CLI (`search` + `search-tokens:*`), and Enterprise RLS.

## 📋 Implementation Plan

1. **Verify prerequisites and settle in-flight base changes.** Link the merged implementation PR for `#11893` and verify the shipped manifest/bootstrap helper. Check the status on `main` of in-flight adjacent PRs (`#11932` single-token `OFFSET 0` pagination in `token.strategy.ts`, `#11935` optional read replicas, `#12055` reindexing all registered entities) and audit all runtime SQL references to the 6 search-token tables (`search_tokens`, `search_tokens_v2`, `search_tokens_legacy`, `search_token_entity_types`, `search_token_fields`, `search_token_backfill_state`).
2. **Ship a working package slice with thin host facades.** Add the logical server contract and `@open-mercato/search-token-provider-postgres` (zero runtime back-edges to `shared`/`core`/`search`, host-injected callbacks). Route the existing `packages/shared/src/lib/search/{tokenLookup,availability,dictionary,storageMode}.ts` facades through that adapter. Verify stock SQL, planner guards, dictionary transactional-cache safety, direct consumers, and a packed shared-only install using `availability-probe.pg.test.ts` and `users-cross-tenant-search.pg.test.ts`.
3. **Move read and write slices.** Migrate both query engines and `not-ilike.ts`, then `TokenSearchStrategy` (3-arm `UNION ALL` over `SearchTokenLogicalProjection`), then `search-tokens.ts` and `stale.ts` (plus shared SQL used by `search-tokens-backfill.ts`). Keep `search-tokens-uncorrelated.pg.test.ts` (both positive and `compact_v2 $not: { $ilike }` `EXPLAIN (FORMAT JSON)` checks), `negated-text.pg.test.ts`, `search-plaintext-bypass.pg.test.ts`, `token-strategy-compact-v2.pg.test.ts`, and `search-tokens-shadow-cutover.pg.test.ts` green on every slice.
4. **Register and qualify the default.** Reuse the app manifest conventions from `#11893`. Test the stock package across web, worker, `mercato search reindex`, and all 6 `mercato query_index search-tokens:*` commands. Confirm remaining physical-table references are strictly migrations/entities, RLS inventory, privacy exemptions, Data Exit exclusions, or tests. Compare `EXPLAIN (ANALYZE, BUFFERS)` query plans and run rolling-upgrade, rollback, and Enterprise RLS suites before releasing.
5. **Archive the Delta** into `.ai/specs/capabilities/search-token-providers.md` on the implementation PR.

## 📝 Final Compliance Report

The proposal preserves the compact keyed-HMAC storage schema, shadow cutover, transaction and RLS boundaries, GDPR privacy and Data Exit exclusions, list and global query compatibility, and provider-independent authorization while decoupling host modules from physical token-table layout. Implementation validation requires ephemeral-schema PostgreSQL fixtures, packed standalone-app coverage, encrypted-scope integration tests, and query-plan verification. The PR contains design documentation.

## Changelog

- 2026-12-09 — Re-baselined the specification after `#11912`, `#11915`, `#11916`, `#11952`, `#11885`, and `#12039` merged: aligned Data Model with the 6 compact/shadow/dictionary tables, replaced physical token-column references with a logical schema-opaque contract and host-injected callbacks behind thin `shared` facades, updated query/negation/writer/CLI/event inventories, documented transactional dictionary-allocation and read-replica invariants, and added the new regression suites.
- 2026-12-07 — Proposed the stock PostgreSQL search-token provider and its implementation dependency on full-text provider delivery.
