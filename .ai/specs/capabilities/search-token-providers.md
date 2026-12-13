# Capability: search-token-providers

Enables Open Mercato monorepo and standalone apps to run PostgreSQL HMAC-keyed search tokens through the installable `@open-mercato/search-token-provider-postgres` package behind a logical, schema-opaque server contract with app-owned registration.

## Requirement: Stock PostgreSQL search-token package
Mercato SHALL ship the PostgreSQL token implementation as a separately installable server package and use it as the default in the monorepo app and generated standalone apps.

### Scenario: Existing deployment upgrades without provider configuration
- WHEN a deployment upgrades in any supported `SearchTokenStorageMode` (`compact_v2`, `legacy_v1_with_shadow`, or `legacy_v1`) with its existing `OM_SEARCH_*` settings
- THEN the stock package reads and maintains the existing tables without adding new migrations, settings, or backfill beyond `#11916`, and Global Search and encrypted list filters return the same scoped results.

### Scenario: Web, worker and CLI share the app registration
- WHEN a generated app starts web and worker processes and runs `mercato search reindex`, `mercato query_index reindex`, or any of the 6 `mercato query_index search-tokens:*` commands (`status`, `backfill`, `build-indexes`, `swap`, `drop-legacy`, `rekey`) — noting that `mercato entities rotate-encryption-key` re-encrypts mapped entity columns and instructs operators to run `mercato query_index reindex --force` and `mercato query_index search-tokens:status` afterwards
- THEN all token consumers use one resolved PostgreSQL implementation and the connections and scope already assigned by Mercato.

Source: .ai/specs/2026-12-07-search-token-providers.md

## Requirement: Provider operations retain scoped SQL, cutover, and transaction semantics
The stock provider SHALL accept caller-owned builders and executors, speak a logical domain contract hiding physical column layout and storage mode, and preserve the existing scope, filter ordering, shadow dual-write, key-rotation, writer visibility, and failure semantics across token consumers.

### Scenario: Scoped organization filters run before pagination
- WHEN the same search term is indexed in two organizations and a query uses a positive or negative encrypted-field token predicate
- THEN the query engine applies the predicate to the scoped outer rows before count, sort and pagination, including the existing behavior for empty, untokenizable, or unavailable token lookups.

### Scenario: An always-consistent projection change rolls back
- WHEN an always-consistent query-index update writes its projection, tokens (including any dictionary ID allocation on the caller's transaction), and coverage and the caller rolls back
- THEN the token changes roll back with that projection without poisoning the process-global dictionary cache, both inside a normal tenant request context and under canonical Enterprise database runtime.

### Scenario: Live shadow swap and multi-key rotation stay consistent
- WHEN a deployment runs dual-write cutover (`legacy_v1_with_shadow` → `compact_v2`) or rotates tenant/instance HMAC keys (`readKeys.length > 1`)
- THEN reads match across key versions using `word_slot` deduplication, non-transactional reads recover from a live swap with a single cache-invalidating retry, and missing key configuration fails fast (`SearchTokenKeyConfigurationError` on server bootstrap; exit `78` in `search-tokens:backfill`, `search-tokens:rekey`, and preflight checks).

Source: .ai/specs/2026-12-07-search-token-providers.md
