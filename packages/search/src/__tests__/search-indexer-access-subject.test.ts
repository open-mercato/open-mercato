import { SearchIndexer } from '../indexer/search-indexer'
import type { SearchModuleConfig } from '../types'
import type { QueryEngine, QueryOptions, QueryResult } from '@open-mercato/shared/lib/query/types'

const TENANT = 'tenant-1'
const ORG = 'org-1'

const records = [{ id: 'rec-1', name: 'Alpha' }]

const moduleConfigs: SearchModuleConfig[] = [
  {
    entities: [
      {
        entityId: 'test:entity',
        formatResult: async (ctx) => ({ title: String(ctx.record.name) }),
        buildSource: async (ctx) => {
          await ctx.queryEngine?.query('test:related', { tenantId: TENANT, organizationId: ORG })
          return { text: String(ctx.record.name) }
        },
      },
    ],
  },
]

function makeQueryEngine(calls: QueryOptions[]): QueryEngine {
  return {
    query: jest.fn(async (_entity, opts) => {
      calls.push(opts ?? {})
      const wantedId = (opts?.filters as { id?: string } | undefined)?.id
      const page = opts?.page?.page ?? 1
      const matched = page > 1 ? [] : wantedId ? records.filter((item) => item.id === wantedId) : records
      return { items: matched, total: matched.length, page, pageSize: 50 } as QueryResult
    }),
  }
}

function makeSearchService() {
  return {
    index: jest.fn().mockResolvedValue(undefined),
    bulkIndex: jest.fn().mockResolvedValue(undefined),
    delete: jest.fn().mockResolvedValue(undefined),
    purge: jest.fn().mockResolvedValue(undefined),
    getStrategy: jest.fn(() => undefined),
  }
}

describe('SearchIndexer access subject', () => {
  const expected = { kind: 'system', tenantId: TENANT, reason: 'search-reindex' }

  test('indexRecordById and source hydration read as the search-reindex system subject', async () => {
    const calls: QueryOptions[] = []
    const indexer = new SearchIndexer(makeSearchService() as never, moduleConfigs, { queryEngine: makeQueryEngine(calls) })
    await indexer.indexRecordById({ entityId: 'test:entity', recordId: 'rec-1', tenantId: TENANT, organizationId: ORG })
    expect(calls.length).toBeGreaterThan(0)
    for (const call of calls) expect(call.accessSubject).toEqual(expected)
  })

  test('reindexEntity reads every page as the search-reindex system subject', async () => {
    const calls: QueryOptions[] = []
    const indexer = new SearchIndexer(makeSearchService() as never, moduleConfigs, { queryEngine: makeQueryEngine(calls) })
    await indexer.reindexEntity({ entityId: 'test:entity', tenantId: TENANT, organizationId: ORG })
    expect(calls.length).toBeGreaterThan(0)
    for (const call of calls) expect(call.accessSubject).toEqual(expected)
  })
})
