import packageMetadata from '@open-mercato/fulltext-meilisearch/package.json' with { type: 'json' }
import { defineFulltextProviderRegistration } from '@open-mercato/search/fulltext/provider'

// Full-text search providers registered by the application.
// Registration is static and side-effect free: each provider package is listed
// explicitly so bundlers and standalone server traces include it while provider
// code loads lazily only when selected via `FULLTEXT_DRIVER` (or legacy
// `MEILISEARCH_HOST`).
//
// Default MIT OSS provider: `@open-mercato/fulltext-meilisearch` (`open-mercato/meilisearch`,
// legacy alias `meilisearch`).
// Commercial Enterprise cloud adapters (`@open-mercato/enterprise-search-{algolia,aws-opensearch,azure-ai-search,gcp-vertex-ai-search}`)
// require `OM_ENABLE_ENTERPRISE_MODULES=true` and `OM_ENABLE_ENTERPRISE_MODULES_SEARCH_PROVIDERS=true`.
// Keep this file server-only and run `yarn generate` after adding, moving, or removing it.
export const fulltextProviders = [
  defineFulltextProviderRegistration({
    packageMetadata,
    load: () => import('@open-mercato/fulltext-meilisearch').then(({ fulltextProvider }) => fulltextProvider),
    settings: (env = process.env) => ({
      host: env.MEILISEARCH_HOST?.trim(),
      apiKey: env.MEILISEARCH_API_KEY?.trim() || undefined,
      indexPrefix: env.MEILISEARCH_INDEX_PREFIX?.trim() || undefined,
      timeoutMs: env.MEILISEARCH_REQUEST_TIMEOUT_MS?.trim()
        ? Number(env.MEILISEARCH_REQUEST_TIMEOUT_MS.trim())
        : undefined,
      taskTimeoutMs: env.MEILISEARCH_TASK_TIMEOUT_MS?.trim()
        ? Number(env.MEILISEARCH_TASK_TIMEOUT_MS.trim())
        : undefined,
    }),
  }),
]
