import { GenericContainer, Wait } from 'testcontainers'
import { createMeilisearchDriver } from '../fulltext/drivers/meilisearch'
import { resolveFulltextProvider } from '../fulltext/provider'
import { FullTextSearchStrategy } from '../strategies/fulltext.strategy'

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

const runContainerTests = process.env.OM_SEARCH_MEILISEARCH_CONTAINER_TEST === '1'
const testMeilisearchContainer = runContainerTests ? test : test.skip

testMeilisearchContainer('the stock package opens existing indexes and keeps tenant and organization boundaries', async () => {
  const container = await new GenericContainer('getmeili/meilisearch:v1.11')
    .withEnvironment({ MEILI_NO_ANALYTICS: 'true' })
    .withExposedPorts(7700)
    .withWaitStrategy(Wait.forHttp('/health', 7700))
    .start()
  const originalHost = process.env.MEILISEARCH_HOST
  const originalKey = process.env.MEILISEARCH_API_KEY
  const originalPrefix = process.env.MEILISEARCH_INDEX_PREFIX
  try {
    const host = `http://${container.getHost()}:${container.getMappedPort(7700)}`
    process.env.MEILISEARCH_HOST = host
    process.env.MEILISEARCH_API_KEY = ''
    process.env.MEILISEARCH_INDEX_PREFIX = 'compat'
    const legacy = createMeilisearchDriver({ host, apiKey: '', indexPrefix: 'compat' })
    for (const [tenantId, organizationId, recordId] of [
      ['tenant-first', 'org-first', 'one'],
      ['tenant-first', 'org-second', 'two'],
      ['tenant-second', 'org-first', 'three'],
    ]) {
      await legacy.index({ tenantId, organizationId, recordId, entityId: 'demo:item', fields: { name: 'Saffron' } })
    }

    const active = await resolveFulltextProvider([], { MEILISEARCH_HOST: host })
    if (!active) throw new Error('Expected stock provider')
    expect(active.source).toBe('legacy')
    expect(await active.probe()).toMatchObject({ status: 'ready' })
    const strategy = new FullTextSearchStrategy(active.driver, {
      fieldPolicyResolver: () => ({ excluded: ['privateNote'], hashOnly: ['email'] }),
    })
    await strategy.index({
      tenantId: 'tenant-first', organizationId: 'org-first', recordId: 'four', entityId: 'demo:item',
      fields: { name: 'Saffron', email: 'redacted-sentinel', privateNote: 'redacted-sentinel' },
    })
    const scope = { tenantId: 'tenant-first', organizationId: 'org-first', entityTypes: ['demo:item'] as const }
    await eventually(async () => {
      const hits = await active.driver.search('Saffron', { ...scope, entityTypes: [...scope.entityTypes] })
      expect(hits.map((hit) => hit.recordId).sort()).toEqual(['four', 'one'])
    })
    expect(await active.driver.search('redacted-sentinel', { tenantId: 'tenant-first' })).toEqual([])

    await active.driver.purge?.('demo:item', 'tenant-first', 'org-first')
    await eventually(async () => {
      expect(await active.driver.listDocumentIds?.('demo:item', 'tenant-first')).toEqual(['two'])
      expect(await active.driver.listDocumentIds?.('demo:item', 'tenant-second')).toEqual(['three'])
    })
  } finally {
    for (const [key, value] of [
      ['MEILISEARCH_HOST', originalHost],
      ['MEILISEARCH_API_KEY', originalKey],
      ['MEILISEARCH_INDEX_PREFIX', originalPrefix],
    ]) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await container.stop()
  }
}, 90_000)
