---
kind: upgrade-note
---

## Pluggable Full-Text Search Providers & Stock Meilisearch Extraction (#12563)

No database migration. Specifications: `.ai/specs/2026-12-07-fulltext-search-providers.md`, `.ai/specs/enterprise/2026-12-09-enterprise-fulltext-search-providers.md`.

- **Zero-change upgrade for existing Meilisearch deployments:** Existing `MEILISEARCH_HOST`, `MEILISEARCH_API_KEY`, `MEILISEARCH_INDEX_PREFIX`, `MEILISEARCH_REQUEST_TIMEOUT_MS`, keyless host mode, and `om_<tenantId>` index layouts continue to work without changes. Stock Meilisearch now ships as `@open-mercato/fulltext-meilisearch` (`open-mercato/meilisearch`, legacy alias `meilisearch`) behind a full compatibility re-export bridge in `@open-mercato/search`.
- **App-owned provider registration:** Applications register full-text providers in `src/providers/fulltext.ts` (compiled by `yarn generate` into `.mercato/generated/fulltext-providers.generated.ts` and validated fail-fast during `src/instrumentation.ts` startup) and select a provider via `FULLTEXT_DRIVER` (for example `open-mercato/meilisearch` or a registered custom/Enterprise provider).
- **Stricter env parsing for `MEILISEARCH_REQUEST_TIMEOUT_MS`:** Non-numeric or non-positive values (`0`, `-5`, `abc`, `10ms`) now fail startup with `FulltextProviderError('invalid_settings')` instead of being silently ignored. Blank values remain unset and use the default timeout.
- **Capability-gated reindex behavior:** `POST /api/search/reindex` now returns `409 Conflict` (`unsupported_operation`) when a selected provider's capabilities do not support `clear`, `recreate`, or `reindex`/`purge`. `GET /api/search/settings/fulltext` additively exposes `activeDriver`, `selection`, and `drivers` while keeping legacy `driver`, `configured`, `envVars`, and `optionalEnvVars` fields intact.
- **Commercial Enterprise adapters:** Opt-in packages `@open-mercato/enterprise-search-kit`, `@open-mercato/enterprise-search-algolia`, `@open-mercato/enterprise-search-aws-opensearch`, `@open-mercato/enterprise-search-azure-ai-search`, and `@open-mercato/enterprise-search-gcp-vertex-ai-search` require both `OM_ENABLE_ENTERPRISE_MODULES=true` and `OM_ENABLE_ENTERPRISE_MODULES_SEARCH_PROVIDERS=true`. Managed cloud qualification remains pending per each package's `EVIDENCE.md`.
