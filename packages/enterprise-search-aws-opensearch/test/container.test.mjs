import assert from 'node:assert/strict'
import { test } from 'node:test'
import { randomUUID } from 'node:crypto'
import { Client } from '@opensearch-project/opensearch'
import { sanitizeIndexSegment } from '@open-mercato/enterprise-search-kit'
import { createDriver } from '../dist/driver.js'
import { settingsSchema } from '../dist/settings.js'

const endpoint = process.env.OM_OPENSEARCH_LOCAL_PREFLIGHT_URL

test('local OpenSearch accepts managed mapping, scoped queries, PIT, purge, and recreation',
  { skip: !endpoint, timeout: 45_000 }, async () => {
    assert.match(endpoint, /^http:\/\/127\.0\.0\.1:\d+$/)
    process.env.OM_ENABLE_ENTERPRISE_MODULES = 'true'
    process.env.OM_ENABLE_ENTERPRISE_MODULES_SEARCH_PROVIDERS = 'true'
    const client = new Client({ node: endpoint, maxRetries: 0, requestTimeout: 10_000 })
    const settings = settingsSchema.parse({
      endpoint: 'https://localhost', mode: 'managed', region: 'us-east-1', refresh: 'wait_for',
      indexPrefix: 'om_preflight', shards: 1, replicas: 0, timeoutMs: 10_000,
    })
    const driver = createDriver(settings, async (request, requestTimeout) => {
      return (await client.transport.request(request, { requestTimeout })).body
    })
    const tenantId = randomUUID()
    const otherTenant = randomUUID()
    const entityId = 'customers:person'
    const record = {
      tenantId, entityId, recordId: 'one:/id', organizationId: 'org-a',
      fields: Object.fromEntries(Array.from({ length: 1_100 }, (_, offset) => [`cf:${offset}`, 'searchable'])),
    }
    const recordTwo = { ...record, recordId: 'two', organizationId: 'org-b', fields: { name: 'searchable' } }
    try {
      await driver.bulkIndex([record, recordTwo, { ...record, tenantId: otherTenant }])
      const hits = await driver.search('searchable', { tenantId, organizationIds: ['org-a'], entityTypes: [entityId] })
      assert.deepEqual(hits.map(({ recordId }) => recordId), [record.recordId])
      assert.equal((await driver.getDocuments([record], tenantId)).size, 1)
      const first = await driver.listDocumentIdsPage(entityId, tenantId, { limit: 1 })
      assert.deepEqual(first.ids, [record.recordId])
      assert.ok(first.nextCursor)
      const second = await driver.listDocumentIdsPage(entityId, tenantId, { cursor: first.nextCursor })
      assert.deepEqual(second, { ids: ['two'], nextCursor: null })
      assert.deepEqual(await driver.getEntityCounts(tenantId), { [entityId]: 2 })
      await driver.purge(entityId, tenantId, 'org-a')
      assert.equal((await driver.getIndexStats(tenantId)).numberOfDocuments, 1)
      assert.equal((await driver.getIndexStats(otherTenant)).numberOfDocuments, 1)
      await driver.clearIndex(tenantId)
      assert.equal((await driver.getIndexStats(tenantId)).numberOfDocuments, 0)
      assert.equal((await driver.getIndexStats(otherTenant)).numberOfDocuments, 1)
      await driver.recreateIndex(tenantId)
      assert.equal((await driver.getIndexStats(tenantId)).numberOfDocuments, 0)
    } finally {
      try {
        await Promise.all([tenantId, otherTenant].map((id) => client.indices.delete({
          index: `${settings.indexPrefix}_${sanitizeIndexSegment(id)}`,
        }, { ignore: [404] })))
      } finally {
        await client.close()
      }
    }
  })
