import { Meilisearch } from 'meilisearch'
import { z } from 'zod'
import metadata from '../package.json' with { type: 'json' }
import { defineFulltextProvider } from '@open-mercato/shared/lib/search/fulltext-provider'
import { createMeilisearchDriver, type MeilisearchDriverOptions } from './driver'

export { createMeilisearchDriver, type MeilisearchDriverOptions } from './driver'

export async function testMeilisearchConnection(options: Pick<MeilisearchDriverOptions, 'host' | 'apiKey'>) {
  const client = new Meilisearch({ host: options.host ?? '', apiKey: options.apiKey, timeout: 30_000 })
  const health = await client.health()
  const indexes = await client.getIndexes()
  return {
    health: health.status,
    indexes: await Promise.all(indexes.results.map(async ({ uid }) => ({
      uid,
      numberOfDocuments: (await client.index(uid).getStats()).numberOfDocuments,
    }))),
  }
}

export const fulltextProvider = defineFulltextProvider({
  contractVersion: 1,
  packageVersion: metadata.version,
  id: 'open-mercato/meilisearch',
  edition: 'oss',
  label: 'Meilisearch',
  settingsSchema: z.strictObject({
    host: z.url({ protocol: /^https?$/ }),
    apiKey: z.string().optional(),
    indexPrefix: z.string().optional(),
    timeoutMs: z.coerce.number().int().positive().optional(),
    taskTimeoutMs: z.coerce.number().int().positive().optional(),
  }),
  fields: [
    'MEILISEARCH_HOST',
    'MEILISEARCH_API_KEY',
    'MEILISEARCH_INDEX_PREFIX',
    'MEILISEARCH_REQUEST_TIMEOUT_MS',
    'MEILISEARCH_TASK_TIMEOUT_MS',
  ],
  capabilities: {
    supportsPurge: true,
    supportsClearIndex: true,
    supportsRecreateIndex: true,
    supportsListDocumentIds: true,
    supportsListDocumentIdsPage: false,
    supportsGetDocuments: true,
    supportsIndexStats: true,
    supportsEntityCounts: true,
    tenancyModes: ['per-tenant-index'],
  },
  create: createMeilisearchDriver,
})
