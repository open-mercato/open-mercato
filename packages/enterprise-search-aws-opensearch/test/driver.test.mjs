import assert from 'node:assert/strict'
import { before, test } from 'node:test'
import { sanitizeIndexSegment } from '@open-mercato/enterprise-search-kit'
import { createDriver } from '../dist/driver.js'
import { createAwsOpenSearchFulltextRegistration } from '../dist/index.js'
import { readSettings, settingsSchema } from '../dist/settings.js'

const base = { endpoint: 'https://localhost:9200', region: 'us-east-1', mode: 'managed' }
const record = {
  recordId: 'original:/identifier',
  entityId: 'customers:person',
  tenantId: 'Tenant A',
  organizationId: 'org" OR *',
  fields: { 'cf:free text': 'Search value' },
}
const index = `om_${sanitizeIndexSegment(record.tenantId)}`
const source = { record_id: record.recordId, _entityId: record.entityId, _organizationId: record.organizationId }

before(() => {
  process.env.OM_ENABLE_ENTERPRISE_MODULES = 'true'
  process.env.OM_ENABLE_ENTERPRISE_MODULES_SEARCH_PROVIDERS = 'true'
})

function mock(settings, respond) {
  const calls = []
  const driver = createDriver(settingsSchema.parse({ ...base, ...settings }), async (request, timeout) => {
    calls.push(request)
    assert.ok(timeout > 0)
    return respond(request)
  })
  return { driver, calls }
}

test('registration gates reading settings and creating clients with both flags', async () => {
  let reads = 0
  const registration = createAwsOpenSearchFulltextRegistration({
    settings: () => { reads++; return { ...base, mode: 'serverless', allowServerlessScanPurge: false } },
  })
  for (const flag of ['OM_ENABLE_ENTERPRISE_MODULES', 'OM_ENABLE_ENTERPRISE_MODULES_SEARCH_PROVIDERS']) {
    delete process.env[flag]
    try {
      assert.throws(() => registration.settings(), { code: 'enterprise_required' })
      await assert.rejects(async () => registration.load(), { code: 'enterprise_required' })
    } finally {
      process.env[flag] = 'true'
    }
  }
  assert.equal(reads, 0)
  const definition = await registration.load()
  assert.equal(definition.capabilities.supportsPurge, false)
  assert.equal(definition.id, registration.packageMetadata.openMercato.fulltextDriver.id)
  delete process.env.OM_ENABLE_ENTERPRISE_MODULES_SEARCH_PROVIDERS
  try {
    await assert.rejects(definition.create(base), { code: 'enterprise_required' })
  } finally {
    process.env.OM_ENABLE_ENTERPRISE_MODULES_SEARCH_PROVIDERS = 'true'
  }
})

test('settings enforce TLS origins and distinguish managed-only options', () => {
  for (const endpoint of ['http://example.test', 'https://user:pass@example.test', 'https://example.test/prefix', 'https://example.test/?q=1']) {
    assert.equal(settingsSchema.safeParse({ ...base, endpoint }).success, false)
  }
  for (const options of [{ auth: 'basic', username: 'name', password: 'pass' }, { refresh: 'false' }, { shards: 2 }, { replicas: 0 }]) {
    assert.equal(settingsSchema.safeParse({ ...base, ...options }).success, true)
    assert.equal(settingsSchema.safeParse({ ...base, ...options, mode: 'serverless' }).success, false)
  }
  assert.equal(readSettings({ OM_SEARCH_AWS_OPENSEARCH_ALLOW_SERVERLESS_SCAN_PURGE: 'off' }).allowServerlessScanPurge, false)
})

for (const mode of ['managed', 'serverless']) {
  test(`${mode} creates fixed-schema tenant indexes and indexes exact record IDs`, async () => {
    const { driver, calls } = mock({ mode }, (request) => {
      if (request.method === 'HEAD') return false
      if (request.path.endsWith('/_bulk')) return { items: [{ index: { status: 201 } }] }
      return { acknowledged: true }
    })
    await driver.bulkIndex([record, { ...record, tenantId: 'tenant-a' }])
    const [head, create, bulk, otherHead] = calls
    assert.equal(head.path, `/${index}`)
    assert.notEqual(head.path, otherHead.path)
    assert.equal(create.body.mappings.dynamic, 'strict')
    assert.equal(create.body.mappings.properties.fields?.type, mode === 'managed' ? 'flat_object' : undefined)
    assert.equal(create.body.mappings.properties._presenter.enabled, false)
    const [action, doc] = bulk.body.trimEnd().split('\n').map(JSON.parse)
    assert.equal(action.index._id, record.recordId)
    assert.equal(doc.record_id, record.recordId)
    assert.match(doc.search_text, /Search value/)
    assert.equal(Object.keys(doc).includes('cf:free text'), false)
    assert.equal(bulk.querystring?.refresh, mode === 'managed' ? 'false' : undefined)
  })

  test(`${mode} scopes ranked search and lookup and probes without mutation`, async () => {
    const { driver, calls } = mock({ mode }, () => {
      const hit = { _id: record.recordId, _source: source, _score: 4 }
      return { hits: { hits: [hit] }, docs: [hit] }
    })
    assert.equal(await driver.isHealthy(), true)
    assert.equal(calls[0].method, mode === 'managed' ? 'HEAD' : 'GET')
    const options = { tenantId: record.tenantId, organizationIds: [record.organizationId], entityTypes: [record.entityId] }
    const [hit] = await driver.search('query', options)
    assert.equal(hit.score, 0.8)
    const query = calls[1].body.query.bool
    assert.equal(calls[1].path, `/${index}/_search`)
    assert.deepEqual(query.filter, [
      { terms: { _entityId: [record.entityId] } },
      { terms: { _organizationId: [record.organizationId] } },
    ])
    assert.deepEqual(await driver.search('query', { ...options, organizationIds: [] }), [])
    assert.deepEqual(await driver.search('query', { ...options, organizationId: 'org-unauthorized' }), [])
    assert.deepEqual(await driver.search('query', { ...options, organizationId: 'org-unauthorized', organizationIds: [] }), [])
    assert.equal(calls.length, 2)
    const ids = await driver.getDocuments([record], record.tenantId)
    assert.equal(ids.get(`${record.entityId}:${record.recordId}`).recordId, record.recordId)
    assert.ok(calls[2].path.endsWith(mode === 'managed' ? '/_mget' : '/_search'))
    assert.equal((await driver.getDocuments([{ ...record, entityId: 'sales:order' }], record.tenantId)).size, 0)
  })
}

test('PIT pagination walks beyond 10,000 hits and rejects altered or cross-scope cursors', async () => {
  const { driver, calls } = mock({}, ({ method, path, body }) => {
    if (path === `/${index}/_search/point_in_time`) return { pit_id: 'pit' }
    if (method === 'DELETE') return {}
    const start = Number(body.search_after?.[0] ?? 0)
    const hits = Array.from({ length: Math.min(body.size, 10_001 - start) }, (_, offset) => {
      const id = String(start + offset + 1)
      return { _index: index, _id: id, sort: [id] }
    })
    return { hits: { hits } }
  })
  let page = await driver.listDocumentIdsPage(record.entityId, record.tenantId)
  const cursor = page.nextCursor
  assert.ok(cursor)
  await assert.rejects(driver.listDocumentIdsPage(record.entityId, 'tenant-b', { cursor }), { code: 'invalid_settings' })
  await assert.rejects(driver.listDocumentIdsPage(record.entityId, record.tenantId, { cursor, organizationId: 'elsewhere' }), { code: 'invalid_settings' })
  await assert.rejects(driver.listDocumentIdsPage(record.entityId, record.tenantId, { cursor: `X${cursor}` }), { code: 'invalid_settings' })
  const ids = [...page.ids]
  while (page.nextCursor) {
    page = await driver.listDocumentIdsPage(record.entityId, record.tenantId, { cursor: page.nextCursor })
    ids.push(...page.ids)
  }
  assert.equal(new Set(ids).size, 10_001)
  assert.equal(calls.filter(({ method }) => method === 'DELETE').length, 1)
})

test('managed purge is scoped and refreshes the tenant index', async () => {
  const { driver, calls } = mock({}, () => ({ timed_out: false, failures: [], version_conflicts: 0 }))
  await driver.purge(record.entityId, record.tenantId, record.organizationId)
  assert.equal(calls[0].path, `/${index}/_delete_by_query`)
  assert.deepEqual(calls[0].body.query.bool.filter, [
    { terms: { _entityId: [record.entityId] } }, { term: { _organizationId: record.organizationId } },
  ])
  assert.equal(calls[1].path, `/${index}/_refresh`)
  await assert.rejects(driver.clearOrganization(record.tenantId, '  '), { code: 'invalid_settings' })
  assert.equal(calls.length, 2)
})

test('Serverless purge uses scoped PIT and conditional bulk deletes, and supports disabling scans', async () => {
  const { driver, calls } = mock({ mode: 'serverless' }, ({ method, path }) => {
    if (method === 'DELETE') return {}
    if (path.endsWith('/point_in_time')) return { pit_id: 'pit' }
    if (path.endsWith('/_bulk')) return { items: [{ delete: { status: 409 } }] }
    return { hits: { hits: [{ _index: index, _id: record.recordId, _seq_no: 13, _primary_term: 2 }] } }
  })
  await assert.rejects(driver.purge(record.entityId, record.tenantId, record.organizationId), { code: 'partial_failure', retryable: true })
  assert.ok(calls.every(({ path }) => !path.includes('_delete_by_query')))
  assert.equal(calls[1].body.seq_no_primary_term, true)
  assert.deepEqual(calls[1].body.query.bool.filter.at(-1), { term: { _organizationId: record.organizationId } })
  assert.deepEqual(JSON.parse(calls.at(-1).body), { delete: { _id: record.recordId, if_seq_no: 13, if_primary_term: 2 } })
  const disabled = mock({ mode: 'serverless', allowServerlessScanPurge: false }, () => assert.fail('transport was called'))
  await assert.rejects(disabled.driver.purge(record.entityId, record.tenantId), { code: 'unsupported_operation' })
})

test('bulk item failures and transport errors expose only scrubbed diagnostics', async () => {
  const partial = mock({}, ({ method }) => method === 'HEAD' ? true : {
    items: [{ index: { status: 201 } }, { index: { status: 429, error: 'sensitive detail' } }],
  })
  await assert.rejects(partial.driver.bulkIndex([record, { ...record, recordId: 'second' }]), {
    code: 'partial_failure', retryable: true, message: 'Full-text provider: partial_failure',
  })
  const unauthorized = mock({}, () => {
    throw Object.assign(new Error('secret header and endpoint'), { statusCode: 403 })
  })
  await assert.rejects(unauthorized.driver.getIndexStats(record.tenantId), {
    code: 'auth_failed', retryable: false, message: 'Full-text provider: auth_failed',
  })
  await assert.rejects(unauthorized.driver.isHealthy(), {
    code: 'auth_failed', retryable: false, message: 'Full-text provider: auth_failed',
  })
  const missingRoot = mock({ mode: 'managed' }, ({ method }) => method === 'HEAD' ? false : {})
  assert.equal(await missingRoot.driver.isHealthy(), false)
})

test('missing index is empty on reads and deletion without performing index creation', async () => {
  const { driver, calls } = mock({}, () => { throw Object.assign(new Error(), { statusCode: 404 }) })
  assert.deepEqual(await driver.search('query', { tenantId: record.tenantId }), [])
  assert.deepEqual(await driver.listDocumentIdsPage(record.entityId, record.tenantId), { ids: [], nextCursor: null })
  assert.equal(await driver.getIndexStats(record.tenantId), null)
  await driver.delete(record.recordId, record.tenantId)
  assert.ok(calls.every(({ method, path }) => method !== 'PUT' || path !== `/${index}`))
})

test('a missing PIT endpoint on an existing index fails without attempting deletion', async () => {
  const { driver, calls } = mock({ mode: 'serverless' }, ({ method }) => {
    if (method === 'HEAD') return true
    throw Object.assign(new Error(), { statusCode: 404 })
  })
  await assert.rejects(driver.purge(record.entityId, record.tenantId, record.organizationId), { code: 'unavailable' })
  assert.deepEqual(calls.map(({ method }) => method), ['POST', 'HEAD'])
})
