import { asValue, createContainer } from 'awilix'
import { registerSearchModule, type SearchContainer } from '../di'
import type { SearchIndexer } from '../indexer/search-indexer'
import type { EmbeddingService } from '../strategies/vector.strategy'
import type { VectorDriver } from '../vector/types'

it('applies the field policy of an entity to the vector text it builds without a buildSource', async () => {
  const texts: string[] = []
  const embeddingService: EmbeddingService = {
    available: true,
    createEmbedding: async (text) => {
      texts.push(text)
      return [0.1]
    },
  }
  const driver: VectorDriver = {
    id: 'pgvector',
    ensureReady: async () => undefined,
    upsert: async () => undefined,
    delete: async () => undefined,
    getChecksum: async () => null,
    query: async () => [],
  }
  const container = createContainer()
  container.register({ vectorEmbeddingService: asValue(embeddingService), vectorDrivers: asValue([driver]) })
  registerSearchModule(container as unknown as SearchContainer, {
    skipTokens: true,
    skipFulltext: true,
    moduleConfigs: [{ entities: [{ entityId: 'example:todo', fieldPolicy: { excluded: ['internal_note'] } }] }],
  })

  await container.resolve<SearchIndexer>('searchIndexer').indexRecord({
    entityId: 'example:todo',
    recordId: 'record-1',
    tenantId: 'tenant-1',
    record: { title: 'Public title', internal_note: 'Private note' },
  })

  expect(texts).toHaveLength(1)
  expect(texts[0]).toContain('Public title')
  expect(texts[0]).not.toContain('Private note')
})
