# Execution Plan: App-owned npm providers for vector storage

Source doc: .ai/specs/2026-12-07-vector-store-providers.md
Refs: #11891

## Goal

Implement app-owned npm vector-store providers (`@open-mercato/search/vector/provider`), extract the stock pgvector package (`@open-mercato/vector-store-pgvector`), qualify Qdrant (`@open-mercato/vector-store-qdrant`) against a real container, route all search/indexing/maintenance/diagnostics/CLI/UI consumers through the shared resolver, and archive the Delta capability spec.

## Scope

- **Provider contract & bootstrap**: `@open-mercato/search/vector/provider` contract/resolver/runtime/conformance, CLI `vector-providers` generator + manifest bootstrap, app & create-app template `src/providers/vector.ts`, `bootstrap-common.ts`, `instrumentation.ts`.
- **Provider packages**: `@open-mercato/vector-store-pgvector` (extracted vendor implementation with host-owned pool/migration/RLS compatibility wrapper) and `@open-mercato/vector-store-qdrant` (qualified REST adapter with deterministic UUIDv5 point IDs, explicit null-org scoping, pre-limit filtering, durable writes, live dimension read, and cached readiness).
- **Runtime & API consumers**: `packages/search` DI (singleton + cache-disabled), `VectorSearchStrategy`, `VectorIndexService`, `vector-index.worker.ts`, `/api/search/settings/vector-store`, `/api/search/settings`, `/api/search/embeddings`, `/api/search/index`, `/api/search/embeddings/reindex`, OpenAPI docs, `mercato search status` CLI.
- **UI & i18n**: `VectorSearchSection`, `SearchSettingsPageClient`, `GlobalSearchSection`, all 5 search locale files (`en`, `pl`, `es`, `de`, `ko`), zero provider SDK code in browser bundle.
- **Docs, tests & Delta archive**: `infrastructure-providers.mdx`, template sync, real-container Qdrant qualification tests, `TC-SEARCH-vector-store-provider.spec.ts`, `.ai/specs/capabilities/vector-store-providers.md`.

## Non-goals

- Cross-backend query fan-out across multiple vector stores.
- Tenant-level UI controls to switch physical vector stores or credentials.
- Qualifying ChromaDB (remains an explicit placeholder export).
- Zero-downtime dual-write store migration.

## Risks

- Preserving backward compatibility for `VectorDriverId`, `vectorDrivers` DI array, `createPgVectorDriver` pool ownership/lifecycle, and `GET /api/search/embeddings` exact response keys.
- Pre-limit tenant/organization/null-org/entityAccess filtering parity on Qdrant under adversarial outranking neighbors.
- Keeping provider SDK/server code completely out of browser bundles (`yarn check:client-boundaries`).

## Implementation Plan

### Phase 1: Stock characterization & provider port/resolver
- 1.1 Characterize stock pgvector behavior on existing unit/pg tests
- 1.2 Add `@open-mercato/search/vector/provider` contract, registry, resolver, runtime, and conformance suite
- 1.3 Add CLI `vector-providers` generator, bootstrap wiring, watch plan, and app/template provider manifests

### Phase 2: Provider packages
- 2.1 Extract `@open-mercato/vector-store-pgvector` package with host compatibility wrapper
- 2.2 Implement and qualify `@open-mercato/vector-store-qdrant` package against a real Qdrant container

### Phase 3: Core search consumer migration & diagnostics APIs
- 3.1 Wire `vectorStoreResolver` into search DI, `VectorSearchStrategy`, `VectorIndexService`, and `vector-index.worker.ts`
- 3.2 Migrate search settings/embeddings/index/reindex API routes, OpenAPI schemas, and `mercato search status` CLI

### Phase 4: Settings UI, i18n, docs & template sync
- 4.1 Update `VectorSearchSection`, `SearchSettingsPageClient`, `GlobalSearchSection`, and all 5 i18n locales
- 4.2 Update infrastructure-providers docs, `.env.example`, template sync, and client-boundary/bundle checks

### Phase 5: Integration tests, Delta archive, validation, review & deep QA
- 5.1 Add `TC-SEARCH-vector-store-provider.spec.ts` integration suite (API, UI, cutover/rollback, negative cases)
- 5.2 Archive the Delta in `.ai/specs/capabilities/vector-store-providers.md`
- 5.3 Run validation gate, `om-auto-review-pr`, and deep `om-auto-qa-pr` with screenshots posted to the PR

## Progress

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Stock characterization & provider port/resolver

- [x] 1.1 Characterize stock pgvector behavior on existing unit/pg tests — 6739a59689
- [x] 1.2 Add `@open-mercato/search/vector/provider` contract, registry, resolver, runtime, and conformance suite — 330cd6a939
- [x] 1.3 Add CLI `vector-providers` generator, bootstrap wiring, watch plan, and app/template provider manifests — bbda1cffd2

### Phase 2: Provider packages

- [x] 2.1 Extract `@open-mercato/vector-store-pgvector` package with host compatibility wrapper — 63a51d1531
- [x] 2.2 Implement and qualify `@open-mercato/vector-store-qdrant` package against a real Qdrant container — 304943eaed

### Phase 3: Core search consumer migration & diagnostics APIs

- [x] 3.1 Wire `vectorStoreResolver` into search DI, `VectorSearchStrategy`, `VectorIndexService`, and `vector-index.worker.ts` — 060024f9d3
- [x] 3.2 Migrate search settings/embeddings/index/reindex API routes, OpenAPI schemas, and `mercato search status` CLI — 805b35d118

### Phase 4: Settings UI, i18n, docs & template sync

- [x] 4.1 Update `VectorSearchSection`, `SearchSettingsPageClient`, `GlobalSearchSection`, and all 5 i18n locales — 4f7947ae26
- [x] 4.2 Update infrastructure-providers docs, `.env.example`, template sync, and client-boundary/bundle checks — 6c1f732693

### Phase 5: Integration tests, Delta archive, validation, review & deep QA

- [x] 5.1 Add `TC-SEARCH-vector-store-provider.spec.ts` integration suite (API, UI, cutover/rollback, negative cases) — 31779a8eb8
- [x] 5.2 Archive the Delta in `.ai/specs/capabilities/vector-store-providers.md` — 3e2ce498b3
- [x] 5.3 Run validation gate, `om-auto-review-pr`, and deep `om-auto-qa-pr` with screenshots posted to the PR — ab390ec6d9

PR: #12571
