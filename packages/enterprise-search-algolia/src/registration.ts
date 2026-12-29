import { defineEnterpriseFulltextRegistration } from '@open-mercato/enterprise-search-kit'
import manifest from '../package.json' with { type: 'json' }

export function createAlgoliaFulltextRegistration(options?: { settings?: (env?: NodeJS.ProcessEnv) => unknown }) {
  return defineEnterpriseFulltextRegistration({
    packageMetadata: manifest,
    load: () => import('./index').then(({ fulltextProvider }) => fulltextProvider),
    settings: options?.settings ?? ((env = process.env) => ({
      appId: env.OM_SEARCH_ALGOLIA_APP_ID ?? env.ALGOLIA_APP_ID,
      apiKey: env.OM_SEARCH_ALGOLIA_API_KEY ?? env.ALGOLIA_API_KEY,
      searchApiKey: env.OM_SEARCH_ALGOLIA_SEARCH_API_KEY,
      indexPrefix: env.OM_SEARCH_ALGOLIA_INDEX_PREFIX,
      maxRecordBytes: env.OM_SEARCH_ALGOLIA_MAX_RECORD_BYTES,
      waitForTasks: env.OM_SEARCH_ALGOLIA_WAIT_FOR_TASKS,
      timeoutMs: env.OM_SEARCH_ALGOLIA_TIMEOUT_MS,
    })),
  })
}
