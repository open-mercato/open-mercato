---
kind: compatibility-record
---

## Pluggable Full-Text Search Providers (2026-12-16)

Specs `.ai/specs/2026-12-07-fulltext-search-providers.md` and `.ai/specs/enterprise/2026-12-09-enterprise-fulltext-search-providers.md`, implemented in PR #12563.

| Surface | Change | Classification |
| --- | --- | --- |
| App provider registry (`src/providers/fulltext.ts`, `.mercato/generated/fulltext-providers.generated.ts`) (§1, §14) | Additive optional full-text provider manifest and generator output (`fulltextProviders`). Existing generated files and `BootstrapData` required fields remain unchanged. | Additive |
| `FulltextProviderDefinition`, `FulltextProviderRegistration`, `FulltextProviderCapabilities`, `FulltextProviderError` (`@open-mercato/shared/lib/search/fulltext-provider`, `@open-mercato/search/fulltext/provider`) (§2, §4) | Additive STABLE v1 provider contract and `isFulltextProviderError` brand guard. `FulltextProviderErrorCode` is additive-only. `FullTextSearchDriver` preserves all existing methods and adds optional `listDocumentIdsPage?`. | Additive / Preserved |
| Stock Meilisearch extraction (`@open-mercato/fulltext-meilisearch`) (§3, §4) | Extracts stock Meilisearch (`open-mercato/meilisearch`, legacy alias `meilisearch`) into an independent MIT workspace package with `openMercato.fulltextDriver`. Preserves `@open-mercato/search`, `@open-mercato/search/fulltext`, `@open-mercato/search/fulltext/drivers`, and `@open-mercato/search/fulltext/drivers/meilisearch` exports (`createFulltextDriver`, `createMeilisearchDriver`) via compatibility re-export bridge, plus legacy `MEILISEARCH_*` env vars and `om_<tenantId>` index naming. | Preserved with bridge |
| `activeFulltextProvider` DI registration (§9) | Registers additive `activeFulltextProvider` in `packages/core/src/bootstrap.ts` and `packages/search/src/di.ts`. Existing `searchService`, `searchIndexer`, and `searchStrategies` DI keys remain unchanged. | Additive |
| Full-text Search HTTP APIs (§7) | `GET /api/search/settings/fulltext` additively includes `activeDriver`, `selection`, and `drivers` alongside preserved `driver`, `configured`, `envVars`, and `optionalEnvVars`. `POST /api/search/reindex` enforces provider capability gates, returning `409` when an unsupported maintenance action is requested. | Additive / Compatible |
| Commercial Enterprise adapters (`@open-mercato/enterprise-search-*`) (§4) | Adds private commercial workspace packages gated fail-closed on both `OM_ENABLE_ENTERPRISE_MODULES=true` and `OM_ENABLE_ENTERPRISE_MODULES_SEARCH_PROVIDERS=true`; zero OSS runtime dependency. | Additive |
| Database schema (§8) | Zero migrations. | Preserved |
