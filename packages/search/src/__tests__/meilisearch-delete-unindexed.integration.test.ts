/** @jest-environment node */
/**
 * Live Meilisearch regression for #13958: deleting a record of a type that is never indexed
 * (customer interactions) must not remove another type's document that shares the bare record
 * id inside the tenant index.
 *
 * Gated on `OM_SEARCH_MEILISEARCH_CONTAINER_TEST=1` (starts a disposable Meilisearch container
 * through testcontainers) so offline unit runs skip cleanly.
 */
import { randomUUID } from 'node:crypto'
import { GenericContainer, Wait } from 'testcontainers'
import { createMeilisearchDriver } from '../fulltext/drivers/meilisearch'
import { SearchIndexer } from '../indexer/search-indexer'
import { SearchService } from '../service'
import { FullTextSearchStrategy } from '../strategies/fulltext.strategy'
import type { SearchModuleConfig } from '../types'

const runContainerTests = process.env.OM_SEARCH_MEILISEARCH_CONTAINER_TEST === '1'
const testMeilisearchContainer = runContainerTests ? test : test.skip

const COMPANY = 'customers:customer_company_profile'
const INTERACTION = 'customers:customer_interaction'

async function eventually(assertion: () => Promise<void>): Promise<void> {
  const deadline = Date.now() + 10_000
  for (;;) {
    try {
      await assertion()
      return
    } catch (error) {
      if (Date.now() >= deadline) throw error
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
  }
}

testMeilisearchContainer('deleting an interaction that reuses a company id keeps the company searchable', async () => {
  const container = await new GenericContainer('getmeili/meilisearch:v1.11')
    .withEnvironment({ MEILI_NO_ANALYTICS: 'true' })
    .withExposedPorts(7700)
    .withWaitStrategy(Wait.forHttp('/health', 7700))
    .start()
  try {
    const host = `http://${container.getHost()}:${container.getMappedPort(7700)}`
    const fulltext = new FullTextSearchStrategy(createMeilisearchDriver({ host, apiKey: '', indexPrefix: 'tc13958' }))
    const searchService = new SearchService({ strategies: [fulltext] })
    const moduleConfigs: SearchModuleConfig[] = [
      {
        entities: [
          { entityId: COMPANY, formatResult: async () => ({ title: 'Company' }) },
          { entityId: INTERACTION, enabled: false },
        ],
      },
    ]
    const indexer = new SearchIndexer(searchService, moduleConfigs, { encryptedCustomFieldKeysResolver: async () => [] })

    const tenantId = randomUUID()
    const organizationId = randomUUID()
    const sharedId = randomUUID()
    const marker = `Victim${randomUUID().slice(0, 8)}`
    await fulltext.index({ entityId: COMPANY, recordId: sharedId, tenantId, organizationId, fields: { display_name: marker } })
    const findCompany = async () =>
      (await fulltext.search(marker, { tenantId, organizationId })).map((hit) => `${hit.entityId}:${hit.recordId}`)
    await eventually(async () => {
      expect(await findCompany()).toEqual([`${COMPANY}:${sharedId}`])
    })

    // The interaction delete (same bare id, never-indexed type) is dropped before the driver.
    await indexer.deleteRecord({ entityId: INTERACTION, recordId: sharedId, tenantId })
    // An acknowledged delete of the indexed type is a barrier: once it settles every earlier
    // Meilisearch task for the index has been processed, so the check below is not racy.
    const controlId = randomUUID()
    await fulltext.index({ entityId: COMPANY, recordId: controlId, tenantId, organizationId, fields: { display_name: 'control' } })
    await indexer.deleteRecord({ entityId: COMPANY, recordId: controlId, tenantId, requireAcknowledgement: true })
    expect(await findCompany()).toEqual([`${COMPANY}:${sharedId}`])

    // Deleting the company itself still removes it.
    await indexer.deleteRecord({ entityId: COMPANY, recordId: sharedId, tenantId, requireAcknowledgement: true })
    expect(await findCompany()).toEqual([])
  } finally {
    await container.stop()
  }
}, 120_000)
