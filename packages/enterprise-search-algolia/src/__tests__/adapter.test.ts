import assert from 'node:assert/strict'
import { afterEach, beforeEach, test } from 'node:test'
import { describeFulltextProviderContract } from '@open-mercato/enterprise-search-kit/testing'
import { algoliasearch } from 'algoliasearch'
import { resolveFulltextProvider } from '@open-mercato/search/fulltext/provider'
import { fulltextProvider } from '../index'
import { buildAlgoliaDriver } from '../driver'
import { toAlgoliaRecord } from '../record'
import { createAlgoliaFulltextRegistration } from '../registration'

const flags = ['OM_ENABLE_ENTERPRISE_MODULES', 'OM_ENABLE_ENTERPRISE_MODULES_SEARCH_PROVIDERS'] as const
const env = { ...process.env }
const settings = fulltextProvider.settingsSchema.parse({ appId: 'Sandbox', apiKey: 'mock-admin', searchApiKey: 'mock-read' })
const document = {
  tenantId: 'Tenant A',
  organizationId: 'A\" OR *',
  recordId: 'record-1',
  entityId: 'test:record' as const,
  fields: { name: 'Search name' },
}

beforeEach(() => {
  for (const flag of flags) process.env[flag] = 'true'
})
afterEach(() => {
  for (const flag of flags) {
    if (env[flag] === undefined) delete process.env[flag]
    else process.env[flag] = env[flag]
  }
})

type Call = { key: string; path: string; method: string; body: Record<string, unknown> }

function mockSdk(
  handler: (call: Call) => { status?: number; data: unknown } | Promise<{ status?: number; data: unknown }>,
  overrides: Partial<typeof settings> = {},
) {
  const calls: Call[] = []
  const driver = buildAlgoliaDriver({ ...settings, ...overrides }, (appId, key, options) => algoliasearch(appId, key, {
    ...options,
    requester: {
      async send(request) {
        const { pathname } = new URL(request.url)
        const call = {
          key,
          path: pathname,
          method: request.method,
          body: request.data ? JSON.parse(request.data) : {},
        }
        calls.push(call)
        const { status, data } = await handler(call)
        return { status: status ?? 200, content: JSON.stringify(data), isTimedOut: false }
      },
    },
  }))
  return { driver, calls }
}

test('registration and direct creation reject either missing activation flag', async () => {
  let read = 0
  const registration = createAlgoliaFulltextRegistration({ settings: () => { read++; return settings } })
  for (const flag of flags) {
    delete process.env[flag]
    assert.throws(registration.load, { code: 'enterprise_required' })
    assert.throws(registration.settings, { code: 'enterprise_required' })
    await assert.rejects(async () => fulltextProvider.create(settings), { code: 'enterprise_required' })
    process.env[flag] = 'true'
  }
  assert.equal(read, 0)
  assert.equal((await registration.load()).id, 'open-mercato/algolia')
  assert.deepEqual(registration.settings(), settings)
  assert.equal(read, 1)
  assert.equal(fulltextProvider.settingsSchema.parse({ appId: 'Sandbox', apiKey: 'mock', waitForTasks: 'false' }).waitForTasks, false)
})

test('host resolves the registered provider and searches through the shared driver contract', async () => {
  const { driver } = mockSdk(() => ({ data: { hits: [toAlgoliaRecord(document, 9000)] } }))
  const registration = createAlgoliaFulltextRegistration({ settings: () => settings })
  const load = registration.load
  const active = await resolveFulltextProvider([{
    ...registration,
    async load() {
      return { ...(await load()), create: () => driver }
    },
  }], { ...process.env, FULLTEXT_DRIVER: 'open-mercato/algolia' })
  assert.ok(active)
  assert.equal(active.source, 'explicit')
  assert.equal(active.definition.id, active.driver.id)
  assert.equal(active.definition.edition, 'enterprise')
  assert.equal(active.definition.capabilities.supportsListDocumentIdsPage, true)
  const hits = await active.driver.search('Search', { tenantId: document.tenantId })
  assert.equal(hits[0].recordId, document.recordId)
})

test('bulk indexing initializes each tenant index and preserves presentation within exact serialized byte cap', async () => {
  const { driver, calls } = mockSdk(({ path, body }) => {
    if (/\/task\//.test(path)) return { data: { status: 'published' } }
    if (path.endsWith('/settings')) return { data: { taskID: 1 } }
    assert.ok(Array.isArray(body.requests))
    return { data: { taskID: 2, objectIDs: ['record-1'] } }
  }, { maxRecordBytes: 512, waitForTasks: true })
  const presenter = { title: 'Result' }
  const fields = { 'cf:description': '😀"\\'.repeat(500) }
  await driver.bulkIndex?.([
    { ...document, fields, presenter, url: '/records/record-1' },
    { ...document, tenantId: 'Tenant_A', fields, presenter },
  ])
  const writes = calls.filter(({ path }) => path.endsWith('/batch'))
  assert.equal(writes.length, 2)
  assert.notEqual(writes[0].path, writes[1].path)
  const record = (writes[0].body.requests as { body: Record<string, unknown> }[])[0].body
  assert.ok(Buffer.byteLength(JSON.stringify(record)) <= 512)
  assert.match(String(record.search_text), /😀/)
  assert.equal(record.objectID, document.recordId)
  assert.equal(record._organizationId, document.organizationId)
  assert.deepEqual(record._presenter, presenter)
  assert.equal(record._url, '/records/record-1')
  assert.equal(record['cf:description'], undefined)
  assert.equal(calls.filter(({ path }) => path.includes('/task/')).length, 4)
})

test('search uses the separate key, prefilters exact scopes and checks responses', async () => {
  const good = toAlgoliaRecord(document, 9000)
  const wrongOrg = toAlgoliaRecord({ ...document, organizationId: 'a\" or *' }, 9000)
  const wrongTenant = toAlgoliaRecord({ ...document, tenantId: 'Tenant B' }, 9000)
  const { driver, calls } = mockSdk(() => ({ data: { hits: [good, wrongOrg, wrongTenant] } }))
  const options = { tenantId: document.tenantId, entityTypes: [document.entityId], organizationIds: [document.organizationId], offset: 4, limit: 3 }
  assert.deepEqual(await driver.search('term', options), [{
    recordId: document.recordId, entityId: document.entityId, organizationId: document.organizationId,
    score: 0.2, presenter: undefined, url: undefined, links: undefined,
  }])
  assert.equal(calls[0].key, 'mock-read')
  assert.equal(calls[0].body.offset, 4)
  assert.match(String(calls[0].body.filters), /^\(_tags:entity-[a-f0-9]{64}\) AND \(_tags:org-[a-f0-9]{64}\)$/)
  assert.deepEqual(await driver.search('term', { ...options, organizationIds: [] }), [])
  assert.deepEqual(await driver.search('term', { ...options, organizationId: 'different' }), [])
  assert.equal(calls.length, 1)
})

test('lookup only returns requested entity and record pairs for the selected tenant', async () => {
  const correct = toAlgoliaRecord(document, 9000)
  const wrong = toAlgoliaRecord({ ...document, tenantId: 'Tenant B', recordId: 'record-2' }, 9000)
  const { driver, calls } = mockSdk(() => ({ data: { results: [correct, wrong, null] } }))
  const hits = await driver.getDocuments?.([
    { entityId: document.entityId, recordId: 'record-1' },
    { entityId: document.entityId, recordId: 'record-2' },
    { entityId: document.entityId, recordId: 'missing' },
  ], document.tenantId)
  assert.deepEqual([...hits!.keys()], ['test:record:record-1'])
  assert.equal(calls[0].key, 'mock-read')
})

test('browse continues beyond ranked search caps and keeps org filtering on cursor responses', async () => {
  const records = Array.from({ length: 1101 }, (_, index) =>
    toAlgoliaRecord({ ...document, recordId: String(index) }, 9000))
  const wrongOrg = toAlgoliaRecord({ ...document, organizationId: 'Other' }, 9000)
  const { driver, calls } = mockSdk(({ path, body }) => {
    assert.ok(path.endsWith('/browse'))
    return !body.cursor
      ? { data: { hits: records.slice(0, 1000), cursor: 'next' } }
      : { data: { hits: [...records.slice(1000), wrongOrg] } }
  })
  const page = await driver.listDocumentIdsPage?.(document.entityId, document.tenantId, {
    limit: 1000, organizationId: document.organizationId,
  })
  assert.equal(page?.ids.length, 1000)
  assert.equal(page.nextCursor, 'next')
  const after = await driver.listDocumentIdsPage?.(document.entityId, document.tenantId, {
    cursor: page.nextCursor, organizationId: document.organizationId,
  })
  assert.deepEqual(after, { ids: records.slice(1000).map(({ objectID }) => objectID), nextCursor: null })
  assert.deepEqual(calls[1].body, { cursor: 'next' })
  assert.equal(calls[0].key, 'mock-admin')
  assert.deepEqual(await driver.listDocumentIds?.(document.entityId, document.tenantId, {
    limit: 3, offset: 999, organizationId: document.organizationId,
  }), ['999', '1000', '1001'])
})

test('maintenance sends scoped filters and waits for every destructive task', async () => {
  const { driver, calls } = mockSdk(({ path }) =>
    ({ data: path.includes('/task/') ? { status: 'published' } : { taskID: 5 } }))
  await driver.purge?.(document.entityId, document.tenantId, document.organizationId)
  await driver.clearOrganization?.(document.tenantId, document.organizationId)
  await assert.rejects(driver.clearOrganization!(document.tenantId, ' '), { code: 'invalid_settings' })
  await driver.clearIndex?.(document.tenantId)
  await driver.recreateIndex?.(document.tenantId)
  assert.match(String(calls[0].body.filters), /entity-.* AND .*org-/)
  assert.match(String(calls[2].body.filters), /^\(_tags:org-/)
  assert.deepEqual(calls.map(({ method, path }) => [method, path.split('/').slice(4).join('/')]), [
    ['POST', 'deleteByQuery'], ['GET', 'task/5'], ['POST', 'deleteByQuery'], ['GET', 'task/5'],
    ['POST', 'clear'], ['GET', 'task/5'], ['DELETE', ''], ['GET', 'task/5'],
    ['PUT', 'settings'], ['GET', 'task/5'],
  ])
})

test('health and stats use non-mutating index listing while counts use facets', async () => {
  const { driver, calls } = mockSdk(({ path }) => path.endsWith('/query')
    ? { data: { facets: { _entityId: { [document.entityId]: 7 } } } }
    : { data: { items: [], nbPages: 1 } })
  assert.equal(await driver.isHealthy(), true)
  assert.equal(await driver.getIndexStats?.(document.tenantId), null)
  assert.deepEqual(await driver.getEntityCounts?.(document.tenantId), { [document.entityId]: 7 })
  assert.equal(calls[0].method, 'GET')
  assert.equal(calls[2].body.hitsPerPage, 0)
})

test('provider errors are sanitized, missing indexes return empty results, and pending tasks time out', async () => {
  const denied = mockSdk(() => ({ data: { message: 'private key and endpoint' }, status: 403 }))
  await assert.rejects(denied.driver.isHealthy(), {
    code: 'auth_failed', message: 'Full-text provider: auth_failed', retryable: false,
  })
  await assert.rejects(denied.driver.search('query', document), {
    code: 'auth_failed', message: 'Full-text provider: auth_failed', retryable: false,
  })
  const absent = mockSdk(() => ({ data: { message: 'Missing index' }, status: 404 }))
  assert.deepEqual(await absent.driver.search('query', document), [])
  assert.equal((await absent.driver.getDocuments?.([{ entityId: document.entityId, recordId: document.recordId }], document.tenantId))?.size, 0)
  const pending = mockSdk(({ path }) =>
    ({ data: path.includes('/task/') ? { status: 'notPublished' } : { taskID: 7 } }), { timeoutMs: 20 })
  await assert.rejects(pending.driver.clearIndex!(document.tenantId), { code: 'timeout', retryable: true })
})

test('partial batch acknowledgements surface an error and invalid projection sends no writes', async () => {
  const { driver, calls } = mockSdk(({ path }) =>
    ({ data: path.includes('/task/') ? { status: 'published' } : { taskID: 5, objectIDs: [] } }))
  await assert.rejects(driver.index({ ...document, recordId: '😀'.repeat(129) }), { code: 'invalid_settings' })
  assert.equal(calls.length, 0)
  await assert.rejects(driver.index(document), { code: 'partial_failure', retryable: true })
})

describeFulltextProviderContract('Algolia mock transport', async () => {
  const indexes = new Map<string, Map<string, ReturnType<typeof toAlgoliaRecord>>>()
  return mockSdk(({ path, body }) => {
    const [, , , name, operation] = path.split('/')
    const index = indexes.get(name) ?? new Map<string, ReturnType<typeof toAlgoliaRecord>>()
    indexes.set(name, index)
    switch (operation) {
      case 'settings':
        return { data: { taskID: 1 } }
      case 'task':
        return { data: { status: 'published' } }
      case 'batch': {
        const requests = body.requests as { body: ReturnType<typeof toAlgoliaRecord> }[]
        for (const { body: record } of requests) index.set(record.objectID, record)
        return { data: { taskID: 2, objectIDs: requests.map(({ body: record }) => record.objectID) } }
      }
      case 'browse': {
        const cursor = typeof body.cursor === 'string' ? JSON.parse(body.cursor) as { offset: number; tags: string[] } : null
        const tags = cursor?.tags ?? String(body.filters).match(/(?:entity|org)-[a-f0-9]{64}/g) ?? []
        const offset = cursor?.offset ?? 0
        const matches = [...index.values()].filter((record) => tags.every((tag) => record._tags.includes(tag)))
        return { data: {
          hits: matches.slice(offset, offset + 1),
          cursor: offset + 1 < matches.length ? JSON.stringify({ offset: offset + 1, tags }) : undefined,
        } }
      }
      case 'deleteByQuery': {
        const tags = String(body.filters).match(/(?:entity|org)-[a-f0-9]{64}/g) ?? []
        for (const [id, record] of index) {
          if (tags.every((tag) => record._tags.includes(tag))) index.delete(id)
        }
        return { data: { taskID: 3 } }
      }
      default:
        throw new Error(`Unexpected fixture endpoint: ${path}`)
    }
  }).driver
}, async () => {})
