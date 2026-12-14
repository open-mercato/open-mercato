import packageMetadata from '@open-mercato/fulltext-meilisearch/package.json' with { type: 'json' }
import { defineFulltextProviderRegistration } from '@open-mercato/search/fulltext/provider'

export const fulltextProviders = [
  defineFulltextProviderRegistration({
    packageMetadata,
    load: () => import('@open-mercato/fulltext-meilisearch').then(({ fulltextProvider }) => fulltextProvider),
    settings: () => ({
      host: process.env.MEILISEARCH_HOST,
      apiKey: process.env.MEILISEARCH_API_KEY,
      indexPrefix: process.env.MEILISEARCH_INDEX_PREFIX,
      timeoutMs: Number.parseInt(process.env.MEILISEARCH_REQUEST_TIMEOUT_MS ?? '', 10) || undefined,
    }),
  }),
]
