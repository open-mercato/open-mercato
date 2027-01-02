import type { VectorModuleConfig } from '@open-mercato/shared/modules/vector'
import type { SearchFieldPolicy } from '@open-mercato/shared/modules/search'
import type { QueryEngine } from '@open-mercato/shared/lib/query/types'
import type { FullTextSearchDocument, FullTextSearchDriver } from '../fulltext/types'
import { FullTextSearchStrategy } from '../strategies/fulltext.strategy'
import { VectorSearchStrategy } from '../strategies/vector.strategy'
import type { IndexableRecord } from '../types'
import { VectorIndexService } from '../vector/services/vector-index.service'
import type { EmbeddingService } from '../vector/services/embedding'
import type { VectorDriver } from '../vector/types'

const entityId = 'demo:item'
const scope = { tenantId: 'tenant-1', organizationId: 'organization-1' }
const fields = {
  id: 'record-1',
  name: 'Visible name',
  passwordHash: 'PRIVATE-hash',
  acceptance_token: 'PRIVATE-token',
  gatewaySettings: 'PRIVATE-settings',
  'cf:api_key': 'PRIVATE-key',
}
const fieldPolicy: SearchFieldPolicy = { excluded: ['gateway_settings'] }

function createVectorDriver(): VectorDriver {
  return {
    id: 'pgvector',
    ensureReady: async () => undefined,
    upsert: async () => undefined,
    delete: async () => undefined,
    getChecksum: async () => null,
    query: async () => [],
  }
}

function createEmbeddings() {
  const texts: string[] = []
  const service = {
    available: true,
    createEmbedding: async (text: string | string[]) => {
      texts.push([text].flat().join('\n'))
      return [0.1]
    },
  }
  return { texts, service }
}

const record: IndexableRecord = { entityId, recordId: 'record-1', ...scope, fields }

describe('index documents', () => {
  it('leaves secret-looking fields out of a fulltext document', async () => {
    const documents: FullTextSearchDocument[] = []
    const driver: FullTextSearchDriver = {
      id: 'capture',
      ensureReady: async () => undefined,
      isHealthy: async () => true,
      search: async () => [],
      index: async (document) => { documents.push(document) },
      delete: async () => undefined,
    }
    await new FullTextSearchStrategy(driver).index(record)

    expect(documents).toHaveLength(1)
    expect(documents[0].fields).toEqual({ id: 'record-1', name: 'Visible name', gatewaySettings: 'PRIVATE-settings' })
  })

  it('applies the field policy to vector text built from a record', async () => {
    const { texts, service } = createEmbeddings()
    const fieldPolicyResolver = jest.fn(() => fieldPolicy)
    await new VectorSearchStrategy(service, createVectorDriver(), { fieldPolicyResolver }).index(record)

    expect(fieldPolicyResolver).toHaveBeenCalledWith(entityId)
    expect(texts.join('\n')).toContain('Visible name')
    expect(texts.join('\n')).not.toContain('PRIVATE-')
  })

  it('applies the field policy in both spellings to the default vector source', async () => {
    const { texts, service } = createEmbeddings()
    const vectorIndex = new VectorIndexService({
      drivers: [createVectorDriver()],
      embeddingService: service as unknown as EmbeddingService,
      queryEngine: { query: async () => ({ items: [fields], total: 1 }) } as unknown as QueryEngine,
      moduleConfigs: [{ entities: [{ entityId, fieldPolicy }] }] as VectorModuleConfig[],
      encryptedCustomFieldKeysResolver: async () => new Set(),
      containerResolver: () => ({ resolve: (name: string) => { throw new Error(`not registered: ${name}`) } }),
    })
    await vectorIndex.indexRecord({ entityId, recordId: 'record-1', ...scope })

    expect(texts.join('\n')).toContain('name: Visible name')
    expect(texts.join('\n')).not.toContain('PRIVATE-')
  })
})
