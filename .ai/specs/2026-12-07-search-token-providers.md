# PostgreSQL search-token provider

Follows implementation of [full-text search providers #11893](https://github.com/open-mercato/open-mercato/pull/11893).

Extends: .ai/specs/2026-07-24-search-architecture-clarification-and-evolution.md

Extends: .ai/specs/2026-08-24-search-token-double-write.md

Extends: .ai/specs/2026-07-31-search-token-probe-index.md

Extends: .ai/specs/2026-07-18-query-index-global-entity-scope.md

## 📝 TLDR

Ship the stock PostgreSQL `search_tokens` implementation as `@open-mercato/search-token-provider-postgres`. Mercato and standalone apps continue to use it by default, with the same token rows, scoped filters, and query-index transactions. Implementation starts after the full-text provider work proposed in #11893 ships. This is the delivery order for the two proposals. The token provider has no runtime dependency on the full-text engine.

## Resolved assumptions (autonomous defaults)

| Question | Default | Rationale |
| --- | --- | --- |
| Which paths does the extraction cover? | The underlying token SQL used by both query engines, direct lookups, ranked search, writes, probes, and maintenance. | Moving ranked search alone would leave the implementation split and let list and indexing behavior drift. |
| How is it selected? | An app-owned stock registration with an automatic PostgreSQL default. The initial release ships one qualified provider. | Existing installs, direct library consumers, and apps with full-text or vector search disabled must continue to find encrypted fields. |
| Do operators choose a remote backend or get a new settings surface? | The first release is PostgreSQL-only and uses existing operator commands. | Same-statement token filters and transactional projection writes depend on the caller's PostgreSQL executor. A package extraction can preserve both. |

## 📝 Overview

The `tokens` strategy is Mercato's baseline search for deployments without an external engine. Its physical index also serves list filters over encrypted fields, ranked search, and direct application lookups. The provider package groups the PostgreSQL implementation. Mercato still owns authorization, token construction and the query-index projection lifecycle.

## 📝 Problem Statement

The table is owned by `query_index`, but physical token queries are spread across the basic query engine, the hybrid query engine, negative text filters, presence probes, strategy code, raw list handlers, and maintenance. Adding only a package for `TokenSearchStrategy` would leave most consumers tied to separate SQL. Queries for encrypted fields could then diverge by entry point or by which writer last updated a record. [Search architecture](2026-07-24-search-architecture-clarification-and-evolution.md) · [Basic query engine](../../packages/shared/src/lib/query/engine.ts) · [Hybrid query engine](../../packages/core/src/modules/query_index/lib/engine.ts) · [Token strategy](../../packages/search/src/strategies/token.strategy.ts)

The existing roadmap defines external full-text and vector backends. This proposal adds a package for the independent token store. Existing constraints on token scope, expiry of presence probes, field normalization, and projection writes continue to apply. [Token double-write spec](2026-08-24-search-token-double-write.md) · [Token presence probe](2026-07-31-search-token-probe-index.md)

## 📝 Proposed Solution

Move token-store SQL into a PostgreSQL package with a small server-only contract that receives the caller's Kysely expression builder, executor, or transaction. Install the stock provider in the app and standalone template. The host resolves trusted scope, prepares hashed token inputs and canonical identifiers, and retains the old call-site facades. Let the provider construct in-statement token predicates and execute only the scoped token operations it receives.

PostgreSQL transactions let the existing projection and token writes remain atomic wherever today they share a transaction. The token query must run under the same authorization and database context as the parent operation. PostgreSQL row security applies at query execution. A remote index or unscoped lookup of candidate IDs would change read consistency, negative filtering, or pagination. PostgreSQL trigram search over plaintext is useful for fuzzy matching, but it does not supply the existing hashed prefix semantics for encrypted list filters. [PostgreSQL transactions](https://www.postgresql.org/docs/18/tutorial-transactions.html) · [PostgreSQL row security](https://www.postgresql.org/docs/18/ddl-rowsecurity.html) · [PostgreSQL trigram search](https://www.postgresql.org/docs/18/pgtrgm.html)

## 📝 Delta

### Capability: search-token-providers

#### ADDED Requirement: Stock PostgreSQL search-token package

Mercato SHALL ship the PostgreSQL token implementation as a separately installable server package and use it as the default in the monorepo app and generated standalone apps.

##### Scenario: Existing deployment upgrades without provider configuration

- WHEN a deployment upgrades with a populated `search_tokens` table and its existing token search settings
- THEN the stock package reads and maintains the existing rows, token search requires no backfill or new setting, and existing Global Search and encrypted list filters return the same scoped results.

##### Scenario: Web, worker and CLI share the app registration

- WHEN a generated app starts web and worker processes and runs the existing search reindex and status commands
- THEN all token consumers use one resolved PostgreSQL implementation and the connections and scope already assigned by Mercato.

#### ADDED Requirement: Provider operations retain scoped SQL and transaction semantics

The stock provider SHALL accept caller-owned builders and executors and preserve the existing scope, filter ordering, writer visibility and failure semantics across token consumers.

##### Scenario: Scoped organization filters run before pagination

- WHEN the same search term is indexed in two organizations and a query uses a negative or positive encrypted-field token predicate
- THEN the query engine applies the predicate to the scoped outer rows before count, sort and pagination, including the existing behavior for empty or unavailable token lookups.

##### Scenario: An always-consistent projection change rolls back

- WHEN an always-consistent query-index update writes its projection, tokens and coverage and the caller rolls back
- THEN the token changes roll back with that projection, both inside a normal tenant request context and under canonical Enterprise database runtime.

## 📝 Architecture

### Package boundary and selection

- The contract lives in a dependency-light server surface owned by the shared token host. The stock npm package may depend on Kysely. It receives structural types or type-only contracts and imports no Mercato module at runtime. Declare the stock adapter as a regular runtime dependency of `shared`. The app and template resolve that same package definition through the stock registration. The adapter has no runtime or package-manifest back edge to `shared`, `core` or `search`. Use adapter-local structural database types or types from an independent dependency-light contract. Full-text and vector packages stay outside this dependency graph.
- Mirror the stock registry in the main app and create-app template, using the explicit manifest and early server bootstrap conventions landed by #11893. Give token registration its own family, ID and API. Recheck the common registration helper against the shipped full-text implementation when work starts. Resolve the stock definition before provider consumers run, using the same process selection in legacy and process-root DI, worker, scheduler and relevant CLI paths. Keep the compatibility default for legacy/direct callers with no app registration. An invalid explicit registration or a mismatch is a sanitized configuration error. Select no replacement at runtime after a configured provider fails.
- This release qualifies one implementation and introduces no operator selector or public alternate-provider compatibility promise. Keep the existing `OM_SEARCH_ENABLED`, `OM_SEARCH_USE_ILIKE_FOR_NON_ENCRYPTED_FIELDS` and other token tuning and field policies. The provider package opens no connection, pool or remote service and runs no migrations. The host's normal DB runtime supplies the caller-bound executor in each context.

### Call sites and owned behavior

| Existing area | Provider-owned operation | Host-owned behavior |
| --- | --- | --- |
| Basic and hybrid query engines, shared negative text predicates | Build the existing uncorrelated positive token predicate (`<recordId>::text IN (SELECT entity_id …)`) for both engines and preserve the paired `EXISTS` / `NOT EXISTS` predicates for negation. | Resolve tenant/org and record IDs, choose eligible physical/JSON/custom-field branches and authorized aliases, combine positive and negative predicates, and apply count/order/pagination. A negative filter still requires indexed tokens for the row. |
| Presence probe and direct lookup | Scoped existence probes, strict matching IDs, and route-specific token candidate queries. | Preserve no-search and missing-index semantics, query normalization, the indexed presence-cache lifecycle and request-scoped authorization of returned IDs. |
| Ranked `tokens` strategy | Select scoped candidates, calculate the existing match aggregation, and apply current order/limit semantics. | Resolve allowed entity types, tenant-global declarations and index-document scope. Supply typed eligibility and index-document expressions over the adapter’s token-column references so the database applies them before aggregation, ranking and limits. Keep full-match preference after authoritative row visibility and preserve the bounded retry with an offset when all initial token candidates are hidden. Keep existing presenter enrichment. |
| Query-index single, batch and strategy writers | Inspect, replace and delete rows under the supplied executor, with the existing unchanged-row checks and batch sizes. | Load authorized source rows, decrypt or reject unreadable ciphertext, normalize custom fields, hash tokens, and decide when reconcilers and writers run. Keep both existing writers on the same contract. |
| Reindex, purge, orphan cleanup and catalogue scope retirement | Run scoped token maintenance statements and retain the existing null-safe anti-join to surviving projections where required. | Keep `query_index` responsible for migrations, partition/retention policy, reindex orchestration, event delivery and projection/coverage transactions. Supply the surviving-projection predicate over the same token references so null-safe keys and soft-deleted survivors remain covered. |

Ground the extraction in the [availability probe](../../packages/shared/src/lib/search/availability.ts), [direct lookup helper](../../packages/shared/src/lib/search/tokenLookup.ts), [negative predicate builder](../../packages/shared/src/lib/query/not-ilike.ts), [token writers](../../packages/core/src/modules/query_index/lib/search-tokens.ts), [projection subscriber](../../packages/core/src/modules/query_index/subscribers/upsert_one.ts), [maintenance SQL](../../packages/core/src/modules/query_index/lib/stale.ts), and [customer account direct query](../../packages/core/src/modules/customer_accounts/api/admin/users.ts). Inventory all runtime references to the physical table on the implementation base. Move operational SQL. Leave table/schema ownership, generated RLS inventory and export exclusions in their existing owners.

### Compatibility invariants

- Preserve exact tenant/organization semantics, including no scope, explicit null, an empty organization set, nullable global rows, and eligibility for declared public catalogues. A null scope alone grants no permission. Preserve caller-specific matching thresholds and intersection behavior. The two query engines retain trusted source/alias construction and same-statement semantics. Use parameterized bindings for values and host-controlled SQL references. Verify target-main SQL separately from the launch checkout. Preserve uncorrelated positive token plans in both engines so PostgreSQL does not execute a correlated token SubPlan for each outer row.
- Preserve the presence probe's skip-on-unfiltered behavior, positive/negative cache semantics, TTL and fallback decisions. Preserve the existing PostgreSQL planner guard, the standalone probe's short transaction and timeout, and the scoped probe's serialization and restoration of session settings without adding a timeout to the caller's transaction. Preserve strict tokenization and direct helper discriminators for a skipped lookup and a successful lookup with zero IDs. The stock provider cannot widen access by trying plaintext against ciphertext after a backend failure. Existing non-production diagnostics continue to explain a missing index.
- Writers preserve canonical `cf:` field names, hash/normalization settings, tenant-global behavior, token caps and plaintext/ciphertext guard policy. Keep existing opt-in raw-token handling and each incremental or batch writer's input order and budget before row preparation. Provider errors and new diagnostics exclude token text, hashes and tenant identifiers. The implementation uses the same executor for diff reads and writes wherever the caller supplies a transaction, and preserves each writer's transaction boundaries, batching, retries and cleanup.
- Qualify under the existing PostgreSQL runtime and Enterprise RLS. Keep the table's deployed scope classification and the existing explicit authorization predicates. The provider receives only the runtime's caller-bound executor through the contract. Retain the derived table's exclusion from data exports. [Data Exit exclusions](../../packages/enterprise/src/modules/data_exit/lib/secretsDenylist.ts)

## 📝 Data Model

No new entities, DDL, indexes or backfill. `query_index` owns the `SearchToken` entity, `search_tokens`, existing indexes and migration history. Keep `entity_indexes` and coverage tables with their existing owners. Preserve stored values and row layout byte-for-byte on the stock path. Deployment never needs a second token table or a copy of the derived index. [Current schema](../../packages/core/src/modules/query_index/data/entities.ts)

## 📝 API Contracts

The server port exposes scoped predicate construction, ranked candidates, exact scoped lookup/presence, and transaction-bound token mutation and maintenance. Compile predicate builders synchronously as Kysely expressions using caller-provided bindings. Do not expose a caller-configurable table, a standalone SQL endpoint or raw provider queries to request code.

Keep `TokenSearchStrategy`, the `tokens` strategy ID, existing shared lookup imports, established DI keys, all HTTP response shapes, and current reindex/event behavior. Existing CLI output remains stable. Document the package ownership in the infrastructure provider guide and standalone setup. Operator interaction stays in the existing commands and settings.

## 📝 Migration & Backward Compatibility

The package extraction preserves the same physical index and public imports. Existing apps and standalone templates upgrade through the usual workspace/package versions. Deploy web, workers and CLI with the corresponding dependency versions, and qualify a mixed-version rolling upgrade against the same table. A rollback to a compatible prior release reads the same rows and needs no reindex or migration. Keep schema, default setting, side effects, scope behavior and emitted events stable. Changes to hashing, layout, runtime selection or data location need separate compatibility designs.

## 📝 Edge Cases & Failure Scenarios

| Condition | Handling | Residual risk |
| --- | --- | --- |
| Explicit stock registration is malformed | Fail the affected bootstrap with a stable provider reason. Operators can restore stock registration without modifying data. | Misconfiguration can prevent a process from starting. |
| Missing token table on an older deployment or no tokens for a scope | Retain each host path's current probe, empty-result, diagnostic, or documented pre-migration maintenance behavior. | Missing indexes can still limit encrypted search until the normal migration/reindex runs. |
| Duplicate token updates from projection and search paths | Preserve canonical field IDs and read/write transaction contracts. Test unchanged-row skips and teardown after delete or reindex. | Existing async paths retain their existing convergence window. |
| Provider is invoked with a narrower scope or a stale rank hit | Enforce scope before candidate results and preserve authoritative record-visibility checks. | Ranking and availability continue to depend on indexed data freshness. |
| Process restarts with incompatible host/package versions | Reject incompatible registration metadata when present. Preserve stock package compatibility within the qualified upgrade range. | A mismatched deployment may require package rollback. |

## 📝 Risks & Impact Review

The highest risks are encrypted list regressions, cross-organization false matches, and partial index updates. Require real PostgreSQL fixtures for both query engines, cases where multiple owners have the same term, and rollback of an always-consistent write. Compare representative `EXPLAIN (ANALYZE, BUFFERS)` captures before and after against the same sizable fixtures. Preserve index use, the lazy presence probe and pre-pagination filtering. Expand the pack smoke test to prove the app can start and perform token operations without the full-text or vector packages selected. Dependency extraction by itself must leave runtime behavior equivalent.

## 📝 Integration coverage

| Surface | Required coverage |
| --- | --- |
| `GET /api/search/search`, `GET /api/search/search/global` | Rank parity, declared tenant-global catalogues, ordinary scoped types, entity filters, row authorization, and token fallback with external search absent. Extend `TC-QIDX-5723-tenant-global-catalogue`, `TC-SEARCH-5183-row-authorization` and `token-strategy-partial-match.pg.test.ts`. Check hidden full matches and the bounded retry for an entirely hidden first token page. |
| CRUD query filters and registered direct list routes | Both query engines, positive and negative filters, JSON-backed custom fields, empty and missing index cases, stable sort/count/pagination, multi-org boundaries and non-UUID record IDs where supported. Exercise customer, auth user, customer account, checkout transaction, Inbox Ops proposal and message lookups with encrypted fixtures and the existing route-specific guards. Inventory all remaining direct consumers and map them to executable coverage on the implementation PR. |
| Writes, delete and maintenance | Real always-consistent rollback, duplicate writers, batch reindex, purge, scoped catalogue retirement, soft-deleted survivor handling, orphan cleanup, and test coverage for missing-table tolerance. Exercise `mercato search reindex` and actual projection events. |
| Bootstrap and packaging | Packed npm install in a standalone app, both DI modes and equivalent web/worker/CLI selection. Run a packed shared-only fixture with neither the app registry nor the optional search module and exercise basic predicates and token lookup. Also keep synchronous direct construction of `TokenSearchStrategy` and `BasicQueryEngine` usable without request DI. Cover invalid registration, default upgrade, old/new process coexistence, and rollback against the same database. Run Enterprise RLS integration where enabled. |

Use self-contained tenant and organization fixtures, enable encryption through the existing test lane, create records through owned APIs or the real projection path, and clean up records and scope in teardown. Include the integration coverage before switching the stock path.

## 📋 Phasing

1. After #11893 is implemented, characterize stock behavior and ship the provider internally through a real lookup and probe on the existing table.
2. Move query and ranking slices, then write and maintenance slices, without changing the table.
3. Register the fully qualified default in the app and standalone template and verify parity across all process types.

## 📋 Implementation Plan

1. **Verify the prerequisite.** Link the merged implementation PR for #11893. Verify the registration and bootstrap that actually shipped. Audit all `search_tokens` SQL on the implementation base and pin current behavior with fixture-backed tests, including both query engines, the presence probe, direct routes, and projection transactions.
2. **Ship a working package slice.** Add a narrow in-process server contract and stock npm adapter. Route the existing shared direct lookup and presence probe through that adapter. Verify stock SQL, the existing probe guard, no app-manifest requirement for direct consumers and a packed shared-only install. Reuse `availability-probe.pg.test.ts` as characterization coverage.
3. **Move read and write slices.** Migrate both query engines and negative predicates, then ranked candidates, then writers and maintenance. Run each slice against the same table and existing shims. Keep `search-tokens-uncorrelated.pg.test.ts` as a regression gate for both engines. Its PostgreSQL `EXPLAIN (FORMAT JSON)` check must show no correlated token SubPlan in either engine. Prove always-consistent rollback, scope changes, reindex and cleanup on the write slice.
4. **Register and qualify the default.** Reuse the app manifest conventions from the implemented full-text provider. Test the same stock package across web, worker and CLI. Confirm remaining physical-table dependencies are schema, policy inventory, data export exclusions or tests. Compare query plans and run upgrade, rollback and Enterprise RLS tests before releasing the app/standalone package set.
5. **Archive the Delta** into `.ai/specs/capabilities/search-token-providers.md` on the implementation PR.

## 📝 Final Compliance Report

The proposal preserves the existing token index and data ownership, transaction and RLS boundaries, list and global query compatibility, and provider-independent authorization. Implementation validation requires packed app coverage, encrypted-scope integration fixtures and a query-plan comparison. The PR contains design documentation.

## Changelog

- 2026-12-07 — Proposed the stock PostgreSQL search-token provider and its implementation dependency on full-text provider delivery.
