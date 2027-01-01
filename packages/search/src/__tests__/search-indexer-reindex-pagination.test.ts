import { SearchIndexer } from '../indexer/search-indexer'
import { SearchService } from '../service'
import { FullTextSearchStrategy } from '../strategies/fulltext.strategy'
import { handleFulltextIndexJob } from '../modules/search/workers/fulltext-index.worker'
import type { FullTextSearchDocument, FullTextSearchDriver } from '../fulltext/types'
import type { FulltextIndexJobPayload } from '../queue/fulltext-indexing'
import type { VectorIndexJobPayload } from '../queue/vector-indexing'
import type { IndexableRecord, SearchModuleConfig, SearchStrategy } from '../types'
import { SortDir, type QueryEngine, type QueryOptions, type QueryResult } from '@open-mercato/shared/lib/query/types'
import type { EntityId } from '@open-mercato/shared/modules/entities'
import type { Queue } from '@open-mercato/queue'

jest.mock('@open-mercato/shared/lib/indexers/status-log', () => ({
  recordIndexerLog: jest.fn().mockResolvedValue(undefined),
}))

jest.mock('@open-mercato/shared/lib/indexers/error-log', () => ({
  recordIndexerError: jest.fn().mockResolvedValue(undefined),
}))

type FixtureRow = {
  id: string
  name: string
  tenant_id: string
  organization_id: string
}

const ENTITY_ID = 'staff:staff_time_entry' as EntityId
const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const OTHER_ORG_ID = '33333333-3333-4333-8333-333333333333'

const moduleConfigs: SearchModuleConfig[] = [
  {
    entities: [
      {
        entityId: ENTITY_ID,
        enabled: true,
        fieldPolicy: { searchable: ['name'] },
        formatResult: async (context) => ({
          title: String(context.record.name ?? context.record.id),
        }),
      },
    ],
  },
]

function buildFixtures(scopedCount: number, outOfScopeCount = 5): FixtureRow[] {
  const rows: FixtureRow[] = []
  for (let index = 0; index < scopedCount; index++) {
    const padded = String(index).padStart(4, '0')
    rows.push({
      id: `entry-${padded}`,
      name: `Time entry ${padded}`,
      tenant_id: TENANT_ID,
      organization_id: ORG_ID,
    })
  }
  for (let index = 0; index < outOfScopeCount; index++) {
    const padded = String(index).padStart(4, '0')
    rows.push({
      id: `other-org-${padded}`,
      name: `Other org entry ${padded}`,
      tenant_id: TENANT_ID,
      organization_id: OTHER_ORG_ID,
    })
  }
  return rows
}

function createPlanShiftingQueryEngine(fixtures: FixtureRow[]) {
  const paginatedCalls: Array<{ entity: EntityId; options: QueryOptions }> = []

  const query: QueryEngine['query'] = jest.fn(async (entity, options) => {
    expect(options.tenantId).toBe(TENANT_ID)
    const scoped = fixtures.filter((row) => {
      if (row.tenant_id !== options.tenantId) return false
      if (options.organizationId && row.organization_id !== options.organizationId) return false
      return true
    })

    const filters = options.filters as { id?: string | { $in?: string[]; $gt?: string } } | undefined
    if (typeof filters?.id === 'string') {
      const matched = scoped.filter((row) => row.id === filters.id)
      return { items: matched, total: matched.length } as QueryResult
    }
    if (filters?.id && typeof filters.id === 'object' && Array.isArray(filters.id.$in)) {
      const wanted = new Set(filters.id.$in)
      const matched = scoped.filter((row) => wanted.has(row.id))
      return { items: matched, total: matched.length } as QueryResult
    }

    paginatedCalls.push({ entity: entity as EntityId, options })

    const page = options.page?.page ?? 1
    const pageSize = options.page?.pageSize ?? 200
    const hasDeterministicIdSort =
      Array.isArray(options.sort) &&
      options.sort.length > 0 &&
      options.sort[0]?.field === 'id' &&
      options.sort[0]?.dir === SortDir.Asc

    const afterId = filters?.id && typeof filters.id === 'object' && typeof filters.id.$gt === 'string'
      ? filters.id.$gt
      : null
    const filtered = afterId !== null ? scoped.filter((row) => row.id > afterId) : scoped

    // Mirror PostgreSQL changing execution plan order across offsets when ORDER BY is omitted.
    const ordered = hasDeterministicIdSort
      ? [...filtered].sort((left, right) => left.id.localeCompare(right.id))
      : page % 2 === 0
        ? [...filtered].reverse()
        : filtered

    const start = (page - 1) * pageSize
    return {
      items: ordered.slice(start, start + pageSize),
      total: filtered.length,
    } as QueryResult
  })

  return { queryEngine: { query } as QueryEngine, query, paginatedCalls }
}

function createRecordingQueue<TPayload>(name: string) {
  const jobs: TPayload[] = []
  const queue: Queue<TPayload> = {
    name,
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

function createFulltextDriverHarness() {
  const documents = new Map<string, FullTextSearchDocument>()
  const writtenIds: string[] = []

  const driver: FullTextSearchDriver = {
    id: 'meilisearch',
    ensureReady: async () => {},
    isHealthy: async () => true,
    search: async () => [],
    index: async (document) => {
      writtenIds.push(document.recordId)
      documents.set(document.recordId, document)
    },
    delete: async () => {},
    bulkIndex: async (batch) => {
      for (const document of batch) {
        writtenIds.push(document.recordId)
        documents.set(document.recordId, document)
      }
    },
    purge: async () => {
      documents.clear()
    },
  }

  return { driver, documents, writtenIds }
}

function createRecordingStrategy(id: 'fulltext' | 'vector'): {
  strategy: SearchStrategy
  indexedIds: string[]
  records: Map<string, IndexableRecord>
} {
  const indexedIds: string[] = []
  const records = new Map<string, IndexableRecord>()
  const strategy: SearchStrategy = {
    id,
    name: id,
    priority: 10,
    ensureReady: async () => {},
    isAvailable: async () => true,
    search: async () => [],
    index: async (record) => {
      indexedIds.push(record.recordId)
      records.set(record.recordId, record)
    },
    bulkIndex: async (batch) => {
      for (const record of batch) {
        indexedIds.push(record.recordId)
        records.set(record.recordId, record)
      }
    },
    delete: async () => {},
    purge: async () => {
      records.clear()
    },
  }
  return { strategy, indexedIds, records }
}

function assertKeysetPaginationCalls(
  paginatedCalls: Array<{ entity: EntityId; options: QueryOptions }>,
  expectedCursors: Array<string | null>,
  options?: { queueMode?: boolean },
) {
  expect(paginatedCalls).toHaveLength(expectedCursors.length)
  for (const [index, expectedCursor] of expectedCursors.entries()) {
    expect(paginatedCalls[index]).toMatchObject({
      entity: ENTITY_ID,
      options: {
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        sort: [{ field: 'id', dir: SortDir.Asc }],
        page: { page: 1, pageSize: 200 },
        skipAutoReindex: true,
        ...(expectedCursor !== null ? { filters: { id: { $gt: expectedCursor } } } : {}),
        ...(options?.queueMode ? { fields: ['id'], decryptEncryptedFields: false } : {}),
      },
    })
    if (expectedCursor === null) {
      expect(paginatedCalls[index].options.filters).toBeUndefined()
    }
  }
}

function assertDeterministicPaginationCalls(
  paginatedCalls: Array<{ entity: EntityId; options: QueryOptions }>,
  expectedPages: number[],
) {
  expect(paginatedCalls).toHaveLength(expectedPages.length)
  for (const [index, expectedPage] of expectedPages.entries()) {
    expect(paginatedCalls[index]).toMatchObject({
      entity: ENTITY_ID,
      options: {
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        sort: [{ field: 'id', dir: SortDir.Asc }],
        page: { page: expectedPage, pageSize: 200 },
        skipAutoReindex: true,
      },
    })
  }
}

describe('SearchIndexer deterministic id pagination across reindex paths (#9070)', () => {
  it('keeps the existing tenant-wide index if the first query fails', async () => {
    const { queryEngine, query } = createPlanShiftingQueryEngine(buildFixtures(1))
    jest.mocked(query).mockRejectedValueOnce(new Error('read unavailable'))
    const { driver } = createFulltextDriverHarness()
    const strategy = new FullTextSearchStrategy(driver)
    const recreate = jest.spyOn(strategy, 'recreateIndex')
    const indexer = new SearchIndexer(new SearchService({ strategies: [strategy] }), moduleConfigs, { queryEngine })
    const result = await indexer.reindexAllToFulltext({ tenantId: TENANT_ID })
    expect(result.success).toBe(false)
    expect(recreate).not.toHaveBeenCalled()
  })

  it.each(['first read', 'direct write', 'second enqueue', 'empty source'])('reports %s accurately across the aggregate rebuild', async (scenario) => {
    const { queryEngine, query } = createPlanShiftingQueryEngine(buildFixtures(scenario === 'empty source' ? 0 : 201))
    const { driver } = createFulltextDriverHarness()
    const purge = jest.spyOn(driver, 'purge')
    const { queue } = createRecordingQueue<FulltextIndexJobPayload>('fulltext-indexing')
    const failure = new Error('forced failure')
    if (scenario === 'first read') jest.mocked(query).mockRejectedValueOnce(failure)
    if (scenario === 'direct write') jest.spyOn(driver, 'bulkIndex').mockRejectedValueOnce(failure)
    if (scenario === 'second enqueue') jest.spyOn(queue, 'enqueue').mockResolvedValueOnce('first').mockRejectedValueOnce(failure)
    const indexer = new SearchIndexer(new SearchService({ strategies: [new FullTextSearchStrategy(driver)] }), moduleConfigs, {
      queryEngine, fulltextQueue: queue, encryptedCustomFieldKeysResolver: async () => new Set<string>(),
    })
    const result = await indexer.reindexAllToFulltext({
      tenantId: TENANT_ID, organizationId: ORG_ID, useQueue: scenario === 'second enqueue',
    })
    expect(result.success).toBe(scenario === 'empty source')
    expect(result.errors).toHaveLength(scenario === 'empty source' ? 0 : 1)
    if (scenario === 'first read') expect(purge).not.toHaveBeenCalled()
    if (scenario === 'second enqueue') expect(result).toMatchObject({ jobsEnqueued: 1, recordsIndexed: 200 })
  })

  it.each([
    { label: 'direct fulltext reindex', useQueue: false },
    { label: 'queued fulltext reindex through fulltext-index worker', useQueue: true },
  ])('indexes every record across 3 pages without overlap or drops ($label)', async ({ useQueue }) => {
    const scopedCount = 405
    const fixtures = buildFixtures(scopedCount)
    const expectedIds = new Set(fixtures.filter((row) => row.organization_id === ORG_ID).map((row) => row.id))
    const { queryEngine, paginatedCalls } = createPlanShiftingQueryEngine(fixtures)
    const { driver, documents, writtenIds } = createFulltextDriverHarness()
    const fulltextStrategy = new FullTextSearchStrategy(driver)
    const searchService = new SearchService({ strategies: [fulltextStrategy] })
    const { queue: fulltextQueue, jobs } = createRecordingQueue<FulltextIndexJobPayload>('fulltext-indexing')

    const indexer = new SearchIndexer(searchService, moduleConfigs, {
      queryEngine,
      fulltextQueue,
      encryptedCustomFieldKeysResolver: async () => new Set<string>(),
    })

    const result = await indexer.reindexEntityToFulltext({
      entityId: ENTITY_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      useQueue,
      recreateIndex: false,
    })

    assertKeysetPaginationCalls(paginatedCalls, [null, 'entry-0199', 'entry-0399'], { queueMode: useQueue })

    if (useQueue) {
      expect(jobs).toHaveLength(3)
      for (const [index, payload] of jobs.entries()) {
        await handleFulltextIndexJob(
          { id: String(index + 1), payload, createdAt: '2026-12-08T12:00:00Z' },
          { jobId: String(index + 1), attemptNumber: 1, queueName: fulltextQueue.name },
          {
            resolve: <TValue,>(name: string): TValue => {
              if (name === 'searchIndexer') return indexer as TValue
              if (name === 'searchService') return searchService as TValue
              if (name === 'searchStrategies') return [fulltextStrategy] as TValue
              throw new Error(`[internal] Unavailable service: ${name}`)
            },
          },
        )
      }
    }

    expect(result).toMatchObject({
      success: true,
      entitiesProcessed: 1,
      recordsIndexed: scopedCount,
      recordsDropped: 0,
      errors: [],
    })
    expect(writtenIds).toHaveLength(scopedCount)
    expect(new Set(documents.keys())).toEqual(expectedIds)
    expect(documents.get('entry-0199')).toBeDefined()
    expect(documents.get('entry-0200')).toBeDefined()
    expect(documents.get('entry-0404')).toBeDefined()
    expect(
      [...documents.values()].every(
        (document) => document.tenantId === TENANT_ID && document.organizationId === ORG_ID,
      ),
    ).toBe(true)
  })

  it('handles exact page-size multiples (400 rows = 2 full pages + terminating empty page)', async () => {
    const scopedCount = 400
    const fixtures = buildFixtures(scopedCount)
    const expectedIds = new Set(fixtures.filter((row) => row.organization_id === ORG_ID).map((row) => row.id))
    const { queryEngine, paginatedCalls } = createPlanShiftingQueryEngine(fixtures)
    const { driver, documents, writtenIds } = createFulltextDriverHarness()
    const searchService = new SearchService({ strategies: [new FullTextSearchStrategy(driver)] })

    const indexer = new SearchIndexer(searchService, moduleConfigs, {
      queryEngine,
      encryptedCustomFieldKeysResolver: async () => new Set<string>(),
    })

    const result = await indexer.reindexEntityToFulltext({
      entityId: ENTITY_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      useQueue: false,
      recreateIndex: false,
    })

    assertKeysetPaginationCalls(paginatedCalls, [null, 'entry-0199', 'entry-0399'])
    expect(result).toMatchObject({ success: true, recordsIndexed: scopedCount, errors: [] })
    expect(writtenIds).toHaveLength(scopedCount)
    expect(new Set(documents.keys())).toEqual(expectedIds)
  })

  it('passes deterministic id sort across all pages in reindexEntity', async () => {
    const scopedCount = 405
    const fixtures = buildFixtures(scopedCount)
    const expectedIds = new Set(fixtures.filter((row) => row.organization_id === ORG_ID).map((row) => row.id))
    const { queryEngine, paginatedCalls } = createPlanShiftingQueryEngine(fixtures)
    const { strategy, indexedIds, records } = createRecordingStrategy('fulltext')
    const searchService = new SearchService({ strategies: [strategy] })

    const indexer = new SearchIndexer(searchService, moduleConfigs, {
      queryEngine,
      encryptedCustomFieldKeysResolver: async () => new Set<string>(),
    })

    const result = await indexer.reindexEntity({
      entityId: ENTITY_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    })

    assertDeterministicPaginationCalls(paginatedCalls, [1, 2, 3])
    expect(result).toMatchObject({ success: true, entitiesProcessed: 1, recordsIndexed: scopedCount, errors: [] })
    expect(indexedIds).toHaveLength(scopedCount)
    expect(new Set(records.keys())).toEqual(expectedIds)
  })

  it.each([
    { label: 'queued vector reindex', useQueue: true },
    { label: 'direct vector reindex', useQueue: false },
  ])('passes deterministic id sort across all pages in reindexEntityToVector ($label)', async ({ useQueue }) => {
    const scopedCount = 405
    const fixtures = buildFixtures(scopedCount)
    const expectedIds = new Set(fixtures.filter((row) => row.organization_id === ORG_ID).map((row) => row.id))
    const { queryEngine, paginatedCalls } = createPlanShiftingQueryEngine(fixtures)
    const { strategy, indexedIds, records } = createRecordingStrategy('vector')
    const searchService = new SearchService({ strategies: [strategy] })
    const { queue: vectorQueue, jobs } = createRecordingQueue<VectorIndexJobPayload>('vector-indexing')

    const indexer = new SearchIndexer(searchService, moduleConfigs, {
      queryEngine,
      vectorQueue,
      encryptedCustomFieldKeysResolver: async () => new Set<string>(),
    })

    const result = await indexer.reindexEntityToVector({
      entityId: ENTITY_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      useQueue,
    })

    assertDeterministicPaginationCalls(paginatedCalls, [1, 2, 3])
    for (const call of paginatedCalls) {
      expect(call.options.fields).toEqual(['id'])
      expect(call.options.decryptEncryptedFields).toBe(false)
    }
    expect(result).toMatchObject({
      success: true,
      entitiesProcessed: 1,
      recordsIndexed: scopedCount,
      recordsDropped: 0,
      errors: [],
    })

    if (useQueue) {
      expect(jobs).toHaveLength(3)
      const enqueuedIds = jobs.flatMap((job) => (job.records ?? []).map((entry) => entry.recordId))
      expect(enqueuedIds).toHaveLength(scopedCount)
      expect(new Set(enqueuedIds)).toEqual(expectedIds)
    } else {
      expect(indexedIds).toHaveLength(scopedCount)
      expect(new Set(records.keys())).toEqual(expectedIds)
    }
  })

  it('tracks the published batch once when a keyset page repeats', async () => {
    const fixtures = buildFixtures(200, 0)
    const { queryEngine, query } = createPlanShiftingQueryEngine(fixtures)
    const repeatedPage = { items: fixtures, total: fixtures.length } as QueryResult
    jest.mocked(query).mockResolvedValueOnce(repeatedPage).mockResolvedValueOnce(repeatedPage)
    const { driver } = createFulltextDriverHarness()
    const { queue, jobs } = createRecordingQueue<FulltextIndexJobPayload>('fulltext-indexing')
    const indexer = new SearchIndexer(new SearchService({ strategies: [new FullTextSearchStrategy(driver)] }), moduleConfigs, {
      queryEngine, fulltextQueue: queue, encryptedCustomFieldKeysResolver: async () => new Set<string>(),
    })
    const result = await indexer.reindexAllToFulltext({
      tenantId: TENANT_ID, organizationId: ORG_ID, useQueue: true,
      run: {
        generation: 'run-1',
        isActive: async () => true,
        enqueue: async (publish) => {
          await publish(7)
          return true
        },
      },
    })
    expect(query).toHaveBeenCalledTimes(2)
    expect(jobs).toHaveLength(1)
    expect(jobs[0]).toMatchObject({ reindexGeneration: 'run-1', batchIndex: 7 })
    expect(result).toMatchObject({ success: true, recordsIndexed: 200, jobsEnqueued: 1, errors: [] })
  })
})
