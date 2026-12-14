import { defineEnterpriseFulltextRegistration } from '@open-mercato/enterprise-search-kit'
import manifest from '../package.json' with { type: 'json' }

export function createAlgoliaFulltextRegistration(options?: { settings?: () => unknown }) {
  return defineEnterpriseFulltextRegistration({
    packageMetadata: manifest,
    load: () => import('./index').then(({ fulltextProvider }) => fulltextProvider),
    settings: options?.settings ?? (() => ({
      appId: process.env.OM_SEARCH_ALGOLIA_APP_ID ?? process.env.ALGOLIA_APP_ID,
      apiKey: process.env.OM_SEARCH_ALGOLIA_API_KEY ?? process.env.ALGOLIA_API_KEY,
      searchApiKey: process.env.OM_SEARCH_ALGOLIA_SEARCH_API_KEY,
      indexPrefix: process.env.OM_SEARCH_ALGOLIA_INDEX_PREFIX,
      maxRecordBytes: process.env.OM_SEARCH_ALGOLIA_MAX_RECORD_BYTES,
      waitForTasks: process.env.OM_SEARCH_ALGOLIA_WAIT_FOR_TASKS,
      timeoutMs: process.env.OM_SEARCH_ALGOLIA_TIMEOUT_MS,
    })),
  })
}
