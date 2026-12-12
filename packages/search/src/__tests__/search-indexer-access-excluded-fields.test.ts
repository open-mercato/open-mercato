import { SearchIndexer } from '../indexer/search-indexer'
import type { IndexableRecord, SearchModuleConfig } from '../types'
import type { QueryEngine, QueryResult } from '@open-mercato/shared/lib/query/types'
import { createRecordAccessFixture } from '@open-mercato/shared/lib/access/__fixtures__/recordAccessFixture'

const TENANT = 'tenant-1'
const ORG = 'org-1'
const ENTITY = 'test:entity'

const record = { id: 'rec-1', name: 'Alpha', salary: 1000, 'cf:notes': 'secret notes', 'cf:color': 'blue' }

const moduleConfigs: SearchModuleConfig[] = [
  {
    entities: [
      {
        entityId: ENTITY,
        buildSource: async (ctx) => ({
          text: Object.entries(ctx.record).map(([key, value]) => `${key}: ${String(value)}`),
          presenter: { title: String(ctx.record.name) },
          checksumSource: ctx.record,
        }),
      },
    ],
  },
]

function makeSearchService() {
  return {
    index: jest.fn().mockResolvedValue(undefined),
    bulkIndex: jest.fn().mockResolvedValue(undefined),
    delete: jest.fn().mockResolvedValue(undefined),
    purge: jest.fn().mockResolvedValue(undefined),
    getStrategy: jest.fn(() => undefined),
  }
}

function makeQueryEngine(): QueryEngine {
  return {
    query: jest.fn(async () => ({ items: [{ ...record }], total: 1 }) as QueryResult),
  }
}

function makeIndexer(searchService: ReturnType<typeof makeSearchService>, excluded: Record<string, string[]> | null) {
  const fixture = createRecordAccessFixture({ excludedIndexFields: excluded ?? {} })
  return new SearchIndexer(searchService as never, moduleConfigs, {
    queryEngine: makeQueryEngine(),
    encryptedCustomFieldKeysResolver: async () => new Set<string>(),
    ...(excluded
      ? { resolveExcludedIndexFields: (entityId: string, tenantId: string) => fixture.queryHook.excludedIndexFields!(entityId, tenantId) }
      : {}),
  })
}

function expectExcluded(indexed: IndexableRecord) {
  expect(indexed.fields).not.toHaveProperty('salary')
  expect(indexed.fields).not.toHaveProperty('cf:notes')
  expect(indexed.fields).toHaveProperty('name', 'Alpha')
  expect(indexed.fields).toHaveProperty('cf:color', 'blue')
  const text = ([] as string[]).concat(indexed.text ?? []).join('\n')
  expect(text).not.toContain('1000')
  expect(text).not.toContain('secret notes')
  expect(text).toContain('Alpha')
}

describe('SearchIndexer access-excluded index fields', () => {
  it('removes excluded fields from indexed fields and searchable text', async () => {
    const searchService = makeSearchService()
    const indexer = makeIndexer(searchService, { [ENTITY]: ['salary', 'cf:notes'] })

    await indexer.indexRecord({
      entityId: ENTITY,
      recordId: 'rec-1',
      tenantId: TENANT,
      organizationId: ORG,
      record: { ...record },
      customFields: { notes: 'secret notes', color: 'blue' },
    })

    expect(searchService.index).toHaveBeenCalledTimes(1)
    expectExcluded(searchService.index.mock.calls[0][0] as IndexableRecord)
  })

  it('removes excluded fields on the reindex path', async () => {
    const searchService = makeSearchService()
    const indexer = makeIndexer(searchService, { [ENTITY]: ['salary', 'cf:notes'] })

    await indexer.reindexEntity({ entityId: ENTITY, tenantId: TENANT, organizationId: ORG })

    const [indexed] = searchService.bulkIndex.mock.calls[0][0] as IndexableRecord[]
    expectExcluded(indexed)
  })

  it('keeps every field without a hook', async () => {
    const searchService = makeSearchService()
    const indexer = makeIndexer(searchService, null)

    await indexer.indexRecord({ entityId: ENTITY, recordId: 'rec-1', tenantId: TENANT, organizationId: ORG, record: { ...record } })

    const indexed = searchService.index.mock.calls[0][0] as IndexableRecord
    expect(indexed.fields).toEqual(record)
  })
})
