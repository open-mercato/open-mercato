import { SearchIndexer } from '../search-indexer'
import { SearchService } from '../../service'
import { FullTextSearchStrategy } from '../../strategies/fulltext.strategy'
import type { FullTextSearchDocument, FullTextSearchDriver } from '../../fulltext/types'
import type { FulltextIndexJobPayload } from '../../queue/fulltext-indexing'
import type { SearchModuleConfig } from '../../types'
import { SortDir, type QueryEngine, type QueryOptions, type QueryResult } from '@open-mercato/shared/lib/query/types'
import { registerExportContinuation } from '@open-mercato/shared/lib/query/export-continuation'
import type { EntityId } from '@open-mercato/shared/modules/entities'
import type { Queue } from '@open-mercato/queue'

const ENTITY_ID = 'catalog:catalog_product' as EntityId
const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'

function makeFixtures(count: number) {
  return Array.from({ length: count }, (_, idx) => ({
    id: `prod-${String(idx).padStart(5, '0')}`,
    title: `Product ${idx}`,
    tenant_id: TENANT_ID,
    organization_id: ORG_ID,
  }))
}

function makeFulltextDriver() {
  const docs: FullTextSearchDocument[] = []
  const driver: FullTextSearchDriver = {
    id: 'meilisearch',
    ensureReady: async () => {},
    isHealthy: async () => true,
    search: async () => [],
    index: async (doc) => {
      docs.push(doc)
    },
    bulkIndex: async (batch) => {
      docs.push(...batch)
    },
    delete: async () => {},
    purge: async () => {
      docs.length = 0
    },
  }
  return { driver, docs }
}

function makeQueue() {
  const jobs: FulltextIndexJobPayload[] = []
  const queue: Queue<FulltextIndexJobPayload> = {
    name: 'fulltext-indexing',
    strategy: 'local',
    enqueue: async (payload) => {
      jobs.push(payload)
      return String(jobs.length)
    },
    process: async () => ({ processed: 0, failed: 0 }),
    clear: async () => ({ removed: 0 }),
    close: async () => {},
    getJobCounts: async () => ({ waiting: jobs.length, active: 0, completed: 0, failed: 0 }),
  }
  return { queue, jobs }
}

describe('SearchIndexer fulltext reindex keyset pagination & batched indexRecordsById (#14399)', () => {
  it('uses keyset pagination via queryExportContinuation without COUNT(*) and skips buildIndexableRecords when useQueue is true', async () => {
    const fixtures = makeFixtures(405)
    const formatResult = jest.fn(async (ctx) => ({ title: String(ctx.record.title) }))
    const buildSource = jest.fn(async (ctx) => ({ text: String(ctx.record.title) }))
    const moduleConfigs: SearchModuleConfig[] = [
      {
        entities: [{ entityId: ENTITY_ID, enabled: true, formatResult, buildSource }],
      },
    ]

    const countedQuery = jest.fn(async (): Promise<QueryResult> => {
      throw new Error('COUNT(*) query path should not be called when export continuation is registered')
    })
    const continuationCalls: QueryOptions[] = []
    const queryEngine: QueryEngine = { query: countedQuery }
    registerExportContinuation(queryEngine, queryEngine.query, async (_entity, opts) => {
      continuationCalls.push(opts)
      const afterId = (opts.filters as { id?: { $gt?: string } } | undefined)?.id?.$gt ?? null
      const pageSize = opts.page?.pageSize ?? 200
      const remaining = afterId !== null ? fixtures.filter((r) => r.id > afterId) : fixtures
      const slice = remaining.slice(0, pageSize).map((r) => (
        opts.fields?.length === 1 && opts.fields[0] === 'id' ? { id: r.id } : r
      ))
      return { items: slice as never[] }
    })

    const { driver } = makeFulltextDriver()
    const { queue, jobs } = makeQueue()
    const searchService = new SearchService({ strategies: [new FullTextSearchStrategy(driver)] })
    const indexer = new SearchIndexer(searchService, moduleConfigs, {
      queryEngine,
      fulltextQueue: queue,
      encryptedCustomFieldKeysResolver: async () => new Set<string>(),
    })
    const buildSpy = jest.spyOn(
      indexer as unknown as { buildIndexableRecords: (...args: unknown[]) => Promise<unknown> },
      'buildIndexableRecords',
    )

    const result = await indexer.reindexEntityToFulltext({
      entityId: ENTITY_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      useQueue: true,
      recreateIndex: false,
    })

    expect(result).toMatchObject({
      success: true,
      entitiesProcessed: 1,
      recordsIndexed: 405,
      recordsDropped: 0,
      jobsEnqueued: 3,
      errors: [],
    })
    expect(countedQuery).not.toHaveBeenCalled()
    expect(buildSpy).not.toHaveBeenCalled()
    expect(formatResult).not.toHaveBeenCalled()
    expect(buildSource).not.toHaveBeenCalled()

    expect(continuationCalls).toHaveLength(3)
    expect(continuationCalls[0]).toMatchObject({
      fields: ['id'],
      decryptEncryptedFields: false,
      sort: [{ field: 'id', dir: SortDir.Asc }],
      page: { page: 1, pageSize: 200 },
    })
    expect(continuationCalls[0].filters).toBeUndefined()
    expect(continuationCalls[1].filters).toEqual({ id: { $gt: 'prod-00199' } })
    expect(continuationCalls[1].page).toEqual({ page: 1, pageSize: 200 })
    expect(continuationCalls[2].filters).toEqual({ id: { $gt: 'prod-00399' } })
    expect(continuationCalls[2].page).toEqual({ page: 1, pageSize: 200 })

    const enqueuedIds = jobs.flatMap((job) => (job.records ?? []).map((r) => r.recordId))
    expect(enqueuedIds).toHaveLength(405)
    expect(new Set(enqueuedIds).size).toBe(405)
    expect(enqueuedIds[0]).toBe('prod-00000')
    expect(enqueuedIds[404]).toBe('prod-00404')
  })

  it('terminates cleanly when the keyset cursor fails to advance', async () => {
    const stuckPage = makeFixtures(200)
    const moduleConfigs: SearchModuleConfig[] = [
      { entities: [{ entityId: ENTITY_ID, enabled: true }] },
    ]
    const query = jest.fn(async () => ({
      items: stuckPage,
      total: stuckPage.length,
    }) as QueryResult)

    const { driver } = makeFulltextDriver()
    const { queue, jobs } = makeQueue()
    const searchService = new SearchService({ strategies: [new FullTextSearchStrategy(driver)] })
    const indexer = new SearchIndexer(searchService, moduleConfigs, {
      queryEngine: { query },
      fulltextQueue: queue,
      encryptedCustomFieldKeysResolver: async () => new Set<string>(),
    })

    const result = await indexer.reindexEntityToFulltext({
      entityId: ENTITY_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      useQueue: true,
      recreateIndex: false,
    })

    // Page 1 processes the 200 rows; page 2 returns the same lastId and breaks before duplicating.
    expect(query).toHaveBeenCalledTimes(2)
    expect(jobs).toHaveLength(1)
    expect(result).toMatchObject({
      success: true,
      recordsIndexed: 200,
      jobsEnqueued: 1,
      errors: [],
    })
  })

  it('loads all records for an entity in 1 batched $in query via queryExportContinuation and preserves ordering and missing-id skips', async () => {
    const rows = [
      { id: 'rec-3', title: 'Three', 'cf:sku': 'SKU-3' },
      { id: 'rec-1', title: 'One', 'cf:sku': 'SKU-1' },
      { id: 'rec-2', title: 'Two', 'cf:sku': 'SKU-2' },
    ]
    const moduleConfigs: SearchModuleConfig[] = [
      {
        entities: [
          {
            entityId: ENTITY_ID,
            enabled: true,
            formatResult: async (ctx) => ({ title: `${ctx.record.title} (${ctx.customFields.sku})` }),
          },
        ],
      },
    ]

    const countedQuery = jest.fn(async (): Promise<QueryResult> => {
      throw new Error('COUNT(*) query path should not be called when export continuation is registered')
    })
    const continuationCalls: QueryOptions[] = []
    const queryEngine: QueryEngine = { query: countedQuery }
    registerExportContinuation(queryEngine, queryEngine.query, async (_entity, opts) => {
      continuationCalls.push(opts)
      const ids = (opts.filters as { id?: { $in?: string[] } } | undefined)?.id?.$in ?? []
      // Deliberately return rows out of request order to verify ordering preservation.
      const matched = rows.filter((r) => ids.includes(r.id))
      return { items: matched as never[] }
    })

    const searchService = { bulkIndex: jest.fn().mockResolvedValue(undefined) }
    const indexer = new SearchIndexer(searchService as never, moduleConfigs, {
      queryEngine,
      encryptedCustomFieldKeysResolver: async () => new Set<string>(),
    })

    const result = await indexer.indexRecordsById({
      items: [
        { entityId: ENTITY_ID, recordId: 'rec-1' },
        { entityId: ENTITY_ID, recordId: 'missing-id' },
        { entityId: ENTITY_ID, recordId: 'rec-2' },
        { entityId: ENTITY_ID, recordId: 'rec-1' }, // duplicate
        { entityId: ENTITY_ID, recordId: 'rec-3' },
      ],
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      strategyId: 'fulltext',
    })

    expect(countedQuery).not.toHaveBeenCalled()
    expect(continuationCalls).toHaveLength(1)
    expect(continuationCalls[0]).toMatchObject({
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      filters: { id: { $in: ['rec-1', 'missing-id', 'rec-2', 'rec-3'] } },
      includeCustomFields: true,
      page: { page: 1, pageSize: 4 },
      skipAutoReindex: true,
    })

    expect(searchService.bulkIndex).toHaveBeenCalledTimes(1)
    const [writtenBatch, targetStrategy] = searchService.bulkIndex.mock.calls[0]
    expect(targetStrategy).toBe('fulltext')
    expect(writtenBatch.map((r: { recordId: string }) => r.recordId)).toEqual(['rec-1', 'rec-2', 'rec-3'])
    expect(writtenBatch.map((r: { presenter?: { title: string } }) => r.presenter?.title)).toEqual([
      'One (SKU-1)',
      'Two (SKU-2)',
      'Three (SKU-3)',
    ])
    // 5 requested items: 3 indexed + 2 skipped (1 missing + 1 duplicate)
    expect(result).toEqual({ indexed: 3, skipped: 2 })
  })
})
