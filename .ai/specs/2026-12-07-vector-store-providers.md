# App-owned npm providers for vector storage

Extends: `.ai/specs/2026-07-24-search-architecture-clarification-and-evolution.md` — § B.2
Extends: `.ai/specs/2026-06-15-tenant-scoped-search-settings.md`
Extends: `.ai/specs/2026-11-04-tenant-vector-index-preservation.md`
Extends: `.ai/specs/2026-11-26-vector-index-entity-authorization.md`

## 📝 TLDR

Operators will be able to configure a vector store from an explicit app-owned npm provider. Keep pgvector as the default and preserve tenant-level embedding settings. A Qdrant package becomes an opt-in alternative once it passes the same scope, maintenance and authorization tests as the stock store.

## Resolved assumptions (autonomous defaults)

| Question | Default | Rationale |
| --- | --- | --- |
| Who selects the physical store? | The deployment selects one default physical store. Preserve existing explicit module/entity code overrides on qualified registered stores. Tenant-level embedding model settings keep their current scope. | Store topology and credentials belong to operations. Existing module configuration is public. |
| What qualifies first? | Use pgvector as the parity baseline and qualify Qdrant as the first remote package. Retain the current ChromaDB compatibility export, which remains a placeholder. | Qdrant provides pre-ranking payload filtering and supports a concrete test matrix. ChromaDB still requires an end-to-end implementation decision. |
| How does a deployment switch stores? | Use a maintenance window, a fresh destination namespace and existing scoped reindex orchestration. Retain the old store for rollback. | This avoids dual-write consistency concerns and tenant access to shared storage controls. |
| Where does vector-store API status live? | Extend the existing status endpoint with effective selection, keeping legacy fields and API shapes. | Operators can see which store serves traffic without deriving selection from environment variables. |

## 📝 Overview

The vector store is a deployment-owned destination for derived embeddings. Tenant administrators continue to configure their embedding model and related strategy settings. Search authorization and index maintenance stay with Mercato.

## 📝 Problem Statement

The active vector strategy takes the first driver from a hard-coded list whose first entry is pgvector. Embedding settings look up pgvector directly for dimensions and counts, while the Vector Store settings response hard-codes it as current. A package that only adds a driver to the list would leave search, indexing, authorization and diagnostics inconsistent. See the [strategy wiring](../../packages/search/src/di.ts), the [module DI](../../packages/search/src/modules/search/di.ts), the [vector-store settings route](../../packages/search/src/modules/search/api/settings/vector-store/route.ts), and the [embedding settings route](../../packages/search/src/modules/search/api/embeddings/route.ts).

## 📝 Prior spec drift

- The July search architecture spec describes Qdrant and ChromaDB as implemented driver options. The live [Qdrant](../../packages/search/src/vector/drivers/qdrant/index.ts) and [ChromaDB](../../packages/search/src/vector/drivers/chromadb/index.ts) exports are stubs that reject operations. Current Settings marks both as unimplemented. This design qualifies a real Qdrant provider before routing traffic. It preserves those public legacy exports during the compatibility window.
- Tenant embedding settings now reject any edit that would violate the shared dimension or require access to an unavailable store. Preserve `409` and `503` protections through the currently selected driver without recreating shared collections. Existing tenant model settings and row authorization stay authoritative.

## 📝 Proposed Solution

Follow the [infrastructure provider convention](../../apps/docs/docs/architecture/infrastructure-providers.mdx) for app-owned installation and selection. Qualify backend filtering with real adversarial data distributions. Qdrant's multitenancy model supports tenant filters and payload indexes, while pgvector documents that approximate scans can produce fewer authorized candidates under restrictive predicates. Verify filtered recall and enforce eligibility before a user's limit or pagination; a provider's approximate ranking alone cannot establish access. [Qdrant multitenancy design](https://qdrant.tech/documentation/deploy-and-scale/multitenant-search/) · [pgvector filtering and iterative scans](https://github.com/pgvector/pgvector#filtering)

## 📝 Delta

### Capability: vector-store-providers

#### ADDED Requirement: Explicit deployment-owned vector store

A search-consuming process SHALL select one registered deployment default and share its resolution across qualified read, write, maintenance and diagnostic paths.

##### Scenario: Standalone app selects a qualified provider

- WHEN web, vector indexing worker and search CLI run with the same explicit registration and valid settings
- THEN they use the same provider identity and namespace and it is reported in Settings → Search → Vector Search.

##### Scenario: Selected provider fails or loses availability

- WHEN a package is unknown, unqualified or misconfigured, or an active backend cannot be reached
- THEN the process reports a stable diagnostic, writes retry or fail explicitly, and existing hybrid reads can skip the vector strategy without substituting a different vector store.

#### ADDED Requirement: Provider-scoped vector operations and rebuilds

Every qualified provider SHALL isolate tenant and organization data for queries, index administration and maintenance, and preserve tenant-specific embedding dimension checks.

##### Scenario: Cross-scope neighbors outrank authorized results

- WHEN a search or index list would rank ineligible records above eligible ones
- THEN provider filtering occurs before the search limit or list pagination, and Mercato performs the existing authoritative scope and visibility checks before emitting a result.

##### Scenario: Operator replaces the physical store

- WHEN the new provider is selected during a coordinated cutover
- THEN the operator reseeds the derived index from authoritative records through scoped reindex, existing data remains on the previous store, and tenant embedding settings do not mutate a shared collection.

## 📝 Architecture

- Add a versioned server-only `@open-mercato/search/vector/provider` registration under `src/providers/vector.ts` for the monorepo app and standalone template. The generated web and CLI manifest uses literal lazy imports and runs before search DI. Registration binds a `scope/name` provider ID, package metadata, typed settings schema, generation-scoped creation, safe health descriptor and disposer. Use new `VectorStoreProviderId` types for package identities. Preserve current `VectorDriverId`, factory imports, DTO fields and published `vectorDrivers` DI shape through stock compatibility registrations. Add a dedicated resolver for active provider bindings and migrate core consumers to it. Keep the legacy union stable.
- `VECTOR_STORE_PROVIDER` selects the deployment default on startup. If absent, the active stock driver stays pgvector. `VECTOR_STORE_PROVIDER` names an installed registration; invalid explicit configuration fails search-dependent startup. Module/entity bindings that already identify a built-in driver keep precedence; they are validated against the shared resolver and excluded for operations unsupported by their store. In the first release, existing global search and index settings still operate on the deployment default, matching stock search behavior. A qualified module-level override uses existing explicitly routed service operations. Cross-backend query fan-out and tenant store editing are outside this scope.
- Wire the resolver into `VectorSearchStrategy`, queue upserts/deletes/purge, `VectorIndexService` explicit routing, embeddings dimension/count checks, index list and scoped delete, reindex/cancel and CLI diagnostics. These call sites must resolve the same binding for each operation. Stock pgvector keeps current configured dimensions, schema/search path and injected lifecycle-managed pool. Extract the pgvector vendor implementation as `@open-mercato/vector-store-pgvector` with a compatibility wrapper for existing factory imports. The package accepts a narrowly typed host-owned pool, and closes a self-owned pool only. Keep migration, DB runtime and RLS hooks host-side, and preserve borrowed-pool teardown ordering. Measured SDK dependency savings may require a later compatibility release.
- Qualify `@open-mercato/vector-store-qdrant` against a real test container and a deployment-disjoint namespace. Map the stable identity `(tenantId, entityId, recordId)` deterministically and preserve explicit null organization ownership. Use tenant and organizational scope, pre-limit entity/access filters, durable update/delete acknowledgment, and consistent ordering for list pagination. Support idempotent upsert, checksum, scoped delete/purge, count/list, active vector dimensions and cached readiness. Keep retirement and orphan cleanup behind verified capabilities. Once available, the qualified binding can resolve the existing `qdrant` alias. ChromaDB remains a placeholder until it passes the same gate.
- The host validates tenant scope, entity access and result visibility, enriches permitted rows from authoritative data, and keeps protected presenter/link/payload data encrypted before transfer. A new remote adapter receives no raw source text for embedding. Host credentials and embedding-provider config never enter the storage payload. Allow only indexing metadata required for scoping, counts and filtering. Treat filterable metadata and vectors as sensitive. Require operator approval of target region, transport encryption and namespace access before turning on remote routing. `SearchIndexDocFilter` remains opt-in per qualified capability. When unsupported, scoped filtered search returns no vector hits instead of exchanging validated predicates for post-filter-only behavior. Driver/backend results with missing or spoofed identity fail the host check.

## 📝 Data Model

No Mercato database schema change. Preserve stock pgvector tables and migration behavior. A new store owns its derived collection layout and physical dimension, configured by the operator. Server-side settings keep embedding provider/model per tenant within that dimension. Quantitative migration checks compare tenant and entity counts against the authoritative eligible corpus and verify representative authorized/unavailable cases. Neither schema reset nor tenant-wide purge is implied by a provider or model setting change.

## 📝 API Contracts

- `GET /api/search/settings/vector-store` retains `currentDriver`, `configured`, and `drivers` with their stock pgvector-era DTO types. Add `activeStore` with `{ id, label, status, reasonCode, capabilities }`, plus an optional `registeredStores[]` with safe descriptors and config-field presence. Status distinguishes `checking`, `ready`, and `unavailable`. The legacy fields keep their pgvector-era types and report legacy driver configuration. New settings rendering uses `activeStore`. Preserve the aggregate `vectorConfigured` signal for embedding configuration. Add a separate vector-store status contribution and compose embedding and storage readiness for the operator-facing availability indicator. `mercato search status` reads the same descriptor. Vector owns the vector resolver, availability contribution, Settings leaf, and CLI status section only. Preserve the full-text resolver and its availability, UI and CLI sections. Vector can ship by itself. Test aggregate settings and CLI with only vector enabled, and with both provider families enabled when the sibling arrives. Authorization stays `search.view` and the response exposes no setting values, limits on other tenants or vendor error text.
- `GET/POST /api/search/embeddings`, `GET/DELETE /api/search/index`, `POST /api/search/embeddings/reindex` and `POST /api/search/embeddings/reindex/cancel` retain current request and success shapes, auth, progress and cancellation. The dimension mismatch remains `409`; unreadable active dimensions or unavailable provider use `503` on mutations that require the store. A maintenance mode unsupported by the active provider returns a safe explicit conflict before any destructive task is submitted. The host chooses the active/default store for these endpoints. Caller-supplied target IDs are outside this contract.

## 📝 UI/UX

Settings → Search → Vector Search → Configuration shows the effective deployment store and status in the existing Vector Store block. Show why a store is unreachable and which existing indexing action depends on it. Keep the existing separate Embedding Provider section to configure models for the current tenant. Index Management shows the destination name, existing reindex controls and progress, with unavailable or unsupported states beside the affected action. App deployment controls package installation and switching. [Proposed interactive prototype](assets/vector-store-providers/mockup-01-vector-store.html)

**Frontend architecture contract.** The server-rendered `/backend/config/search` page delegates to the existing settings client. The server diagnostics endpoint resolves and sanitizes provider state. Existing `SearchSettingsPageClient` and `VectorSearchSection` are the only client boundaries for this flow, reusing local tab/action state, `apiCall`, status primitives, and translation keys. A deployment’s browser bundle must contain zero added provider SDK code. Measure production Search settings route size and server boot against baseline, limiting growth to the new first-party status presentation. Test hydration, keyboard tab and focus flow, loading and unavailable states, and a 390 px viewport in the same route. Budget zero new client page roots, heavy browser libraries or global contexts. Keep new UI in small first-party leaves and leave existing large client islands as tab and action coordinators. Record `yarn check:client-boundaries`, the route bundle delta and one boot/RSS comparison.

Visual evidence from the disposable Open Mercato test app and the proposal. [Current screen](assets/vector-store-providers/current-01-vector-settings.png) · [Proposed default state](assets/vector-store-providers/mockup-01-vector-store.png) · [Proposed unavailable state](assets/vector-store-providers/mockup-02-unavailable.png)

## 📝 Migration & Backward Compatibility

- Legacy deployments use pgvector with the same IDs, environment, request/response semantics, schema, DI and namespaced store layout. Upgrade leaves physical rows intact. No mandatory config file or new tenant setting. Existing stock factory signatures and public `VectorDriverId` remain stable; compatible re-exports carry any extraction.
- To switch providers, validate capacity and dimension for every affected tenant, then quiesce normal mutations and drain vector jobs. Record the previous config and collection namespaces, use a fresh destination namespace, restart all search consumers and reindex each authorized tenant through the existing pipeline. Verify provider confirmation, counts and scoped query/list probes before resuming normal traffic. Run a second reconciliation if source mutations occurred since an index was built. Roll back by quiescing writes, restoring old configuration everywhere and rebuilding/reconciling changed records before reopening reads. Keep the previous store until the operator explicitly removes it. No dual write, data copy or zero-downtime guarantee.

## 📝 Risks & Impact Review

| Failure | Impact and mitigation | Residual risk |
| --- | --- | --- |
| A ranking query or paginated admin list includes a foreign tenant or organization | High. Conformance verifies pushdown of scope and authorized sets. Host filters returned identities and row access before projection. | Approximate backends can have different recall after filtering. |
| Embedding model change requires a different physical dimension | High. Return existing conflict before settings change. Require planned operator namespace and dimension migration with preflight per affected tenant. | Multi-tenant deployments may need a coordinated model plan. |
| Requests hit old and new deployments during cutover | High. Drain work, coordinate restart, confirm generation and namespace for each process, and rebuild before reopening. | Requires an operator maintenance window. |
| Qdrant is unreachable while indexing or destructive work is pending | Medium. Distinguish readiness from index state. Retry idempotent work, keep explicit failures and never substitute a store. | Search can temporarily fall back to other strategies. |

## 📋 Phasing

1. Characterize active pgvector behavior and introduce the provider port, resolver, bootstrap and stock package without changing the default or storage layout.
2. Qualify Qdrant, add safe diagnostics and complete operator cutover/rebuild coverage.

## 📋 Implementation Plan

1. **Stock characterization.** Pin tenant setting preservation, row authorization, org-filtered pagination and shutdown behavior on pgvector in existing `TC-SEARCH-003`, `TC-SEARCH-5183-row-authorization`, `index.row-authorization.test.ts` and `route.tenant-preservation.pg.test.ts` before changing DI.
2. **Resolver and package parity.** Add a provider fixture that exposes no vendor dependency in web bundles. Prove matching selections through packed standalone web, worker and CLI, and loaded/unloaded package behavior with both DI modes. Verify pgvector pool ownership, dimension and request/runtime authorization hooks before routing all core consumers through the resolver.
3. **Remote qualification.** Test Qdrant against a real backend using two tenants, at least two organizations, null-owned rows and intentionally close ineligible neighbors. Cover vector ranking, allowed-set filtering, counts and deterministic paged list, concurrent upsert/delete, scoped purge, dimension validation, shutdown and unreachable readiness. Reject the provider on any missing capability required by a workflow under test.
4. **Settings and workflow integration.** Add `packages/search/src/modules/search/__integration__/TC-SEARCH-vector-store-provider.spec.ts` with self-contained tenant, embedding fixtures and cleanups. Cover `GET /api/search/settings`, `GET /api/search/settings/vector-store`, `GET/POST /api/search/embeddings`, `GET/DELETE /api/search/index`, `POST /api/search/embeddings/reindex`, its cancel path, `GET /api/search/search` and `/api/search/search/global`, and the Vector Search Configuration and Index Management workflows. Run parity plus a staged cutover/rebuild/rollback using isolated namespaces. Run settlement and restricted-reader failure cases for the active adapter before making it selectable in the app template.
5. **Archive the Delta** in `.ai/specs/capabilities/vector-store-providers.md` with the behavior implemented in the implementation PR.

## Final Compliance Report

The draft preserves stock API paths, tenant settings and scope protections, separates deployment credentials from tenant controls, and keeps a single application process boundary for registration. Vendor capability gates, operational cutover, frontend bundle measurement and live integration are pending the implementation PRs.

## Changelog

- 2026-12-07 — Proposed the vector-store provider contract, stock pgvector parity, Qdrant qualification and deployment-aware status.
