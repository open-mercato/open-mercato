import { requireEnterpriseSearch, scrubSearchProviderError } from '@open-mercato/enterprise-search-kit'
import { defineFulltextProvider, FulltextProviderError } from '@open-mercato/shared/lib/search/fulltext-provider'
import { z } from 'zod'
import manifest from '../package.json' with { type: 'json' }
import { buildAlgoliaDriver } from './driver'

const settingsSchema = z.strictObject({
  appId: z.string().regex(/^[A-Za-z0-9]+$/),
  apiKey: z.string().trim().min(1),
  searchApiKey: z.string().trim().min(1).optional(),
  indexPrefix: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$/).default('om'),
  maxRecordBytes: z.coerce.number().int().min(1).max(95_000).default(9000),
  waitForTasks: z.union([z.boolean(), z.stringbool()]).default(false),
  timeoutMs: z.coerce.number().int().min(1).max(2_147_483_647).default(30_000),
})

export type AlgoliaSettings = z.output<typeof settingsSchema>

export const fulltextProvider = defineFulltextProvider({
  ...manifest.openMercato.fulltextDriver,
  contractVersion: 1,
  edition: 'enterprise',
  packageVersion: manifest.version,
  label: 'Algolia Search',
  settingsSchema,
  fields: [
    'OM_SEARCH_ALGOLIA_APP_ID',
    'OM_SEARCH_ALGOLIA_API_KEY',
    'OM_SEARCH_ALGOLIA_SEARCH_API_KEY',
    'OM_SEARCH_ALGOLIA_INDEX_PREFIX',
    'OM_SEARCH_ALGOLIA_MAX_RECORD_BYTES',
    'OM_SEARCH_ALGOLIA_WAIT_FOR_TASKS',
    'OM_SEARCH_ALGOLIA_TIMEOUT_MS',
  ],
  capabilities: {
    supportsPurge: true,
    supportsClearIndex: true,
    supportsRecreateIndex: true,
    supportsListDocumentIds: true,
    supportsListDocumentIdsPage: true,
    supportsGetDocuments: true,
    supportsIndexStats: true,
    supportsEntityCounts: true,
    tenancyModes: ['per-tenant-index'],
  },
  async create(settings) {
    requireEnterpriseSearch()
    const parsed = settingsSchema.safeParse(settings)
    if (!parsed.success) throw new FulltextProviderError('invalid_settings', { retryable: false })
    try {
      const { algoliasearch } = await import('algoliasearch')
      return buildAlgoliaDriver(parsed.data, algoliasearch)
    } catch (error) {
      throw scrubSearchProviderError(error)
    }
  },
})
