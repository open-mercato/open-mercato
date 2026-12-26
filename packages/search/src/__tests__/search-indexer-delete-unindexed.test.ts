import { SearchIndexer } from '../indexer/search-indexer'
import { SearchService } from '../service'
import { FullTextSearchStrategy } from '../strategies/fulltext.strategy'
import type { SearchModuleConfig } from '../types'
import type {
  FullTextSearchDocument,
  FullTextSearchDriver,
  FullTextSearchHit,
} from '../fulltext/types'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '33333333-3333-4333-8333-333333333333'
const SHARED_ID = '22222222-2222-4222-8222-222222222222'
const PERSON = 'customers:customer_person_profile'
const INTERACTION = 'customers:customer_interaction'
const UNCONFIGURED = 'sales:sales_order_follow_up'

/**
 * In-memory stand-in for a backend that, like the stock Meilisearch driver, keys every document
 * of a tenant by the bare record id regardless of its entity type.
 */
function createBareIdDriver(): FullTextSearchDriver & { docs: Map<string, FullTextSearchDocument> } {
  const docs = new Map<string, FullTextSearchDocument>()
  const remove = async (recordId: string, tenantId: string) => {
    docs.delete(`${tenantId}:${recordId}`)
  }
  return {
    id: 'bare-id-stub',
    docs,
    ensureReady: async () => {},
    isHealthy: async () => true,
    index: async (doc) => {
      docs.set(`${doc.tenantId}:${doc.recordId}`, doc)
    },
    search: async (query, options) => {
      const hits: FullTextSearchHit[] = []
      for (const doc of docs.values()) {
        if (doc.tenantId !== options.tenantId) continue
        if (!JSON.stringify(doc.fields).includes(query)) continue
        hits.push({ recordId: doc.recordId, entityId: doc.entityId, score: 1, organizationId: doc.organizationId })
      }
      return hits
    },
    delete: remove,
    deleteAndWait: remove,
  }
}

const moduleConfigs: SearchModuleConfig[] = [
  {
    entities: [
      { entityId: PERSON, formatResult: async () => ({ title: 'Person' }) },
      { entityId: INTERACTION, enabled: false },
    ],
  },
]

async function setup() {
  const driver = createBareIdDriver()
  const fulltext = new FullTextSearchStrategy(driver)
  const searchService = new SearchService({ strategies: [fulltext] })
  const indexer = new SearchIndexer(searchService, moduleConfigs, {
    encryptedCustomFieldKeysResolver: async () => [],
  })
  await fulltext.index({
    entityId: PERSON,
    recordId: SHARED_ID,
    tenantId: TENANT,
    organizationId: ORG,
    fields: { display_name: 'Victim Person 13958' },
  })
  const findVictim = async () =>
    (await fulltext.search('Victim Person 13958', { tenantId: TENANT, organizationId: ORG })).map((hit) => hit.recordId)
  return { driver, indexer, searchService, findVictim }
}

describe('SearchIndexer.deleteRecord skips types it never indexes (#13958)', () => {
  it('keeps another record findable when an interaction reusing its id is deleted', async () => {
    const { indexer, findVictim } = await setup()
    expect(await findVictim()).toEqual([SHARED_ID])

    await indexer.deleteRecord({ entityId: INTERACTION, recordId: SHARED_ID, tenantId: TENANT })

    expect(await findVictim()).toEqual([SHARED_ID])
  })

  it('also skips entity types with no search configuration at all', async () => {
    const { indexer, findVictim } = await setup()

    await indexer.deleteRecord({ entityId: UNCONFIGURED, recordId: SHARED_ID, tenantId: TENANT })

    expect(await findVictim()).toEqual([SHARED_ID])
  })

  it('still removes the document when the indexed type itself is deleted', async () => {
    const { indexer, findVictim } = await setup()

    await indexer.deleteRecord({ entityId: PERSON, recordId: SHARED_ID, tenantId: TENANT })

    expect(await findVictim()).toEqual([])
  })

  it('keeps acknowledged (erasure) deletes unconditional so privacy purges still clear aliased documents', async () => {
    const { indexer, findVictim } = await setup()

    await indexer.deleteRecord({
      entityId: INTERACTION,
      recordId: SHARED_ID,
      tenantId: TENANT,
      requireAcknowledgement: true,
    })

    expect(await findVictim()).toEqual([])
  })

  it('does not reach the search service for a non-indexed delete', async () => {
    const searchService = { delete: jest.fn().mockResolvedValue(undefined) }
    const indexer = new SearchIndexer(searchService as unknown as SearchService, moduleConfigs, {
      encryptedCustomFieldKeysResolver: async () => [],
    })

    await indexer.deleteRecord({ entityId: INTERACTION, recordId: SHARED_ID, tenantId: TENANT })
    await indexer.deleteRecord({ entityId: UNCONFIGURED, recordId: SHARED_ID, tenantId: TENANT })
    expect(searchService.delete).not.toHaveBeenCalled()

    await indexer.deleteRecord({ entityId: PERSON, recordId: SHARED_ID, tenantId: TENANT })
    expect(searchService.delete).toHaveBeenCalledWith(PERSON, SHARED_ID, TENANT)
  })
})
