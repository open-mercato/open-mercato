import { SearchService } from '@open-mercato/search/service'
import { FullTextSearchStrategy } from '@open-mercato/search/strategies/fulltext.strategy'
import type { FullTextSearchDocument } from '@open-mercato/shared/lib/search/fulltext-provider'
import { resolveFulltextProvider } from '@open-mercato/search/fulltext/provider'
import { createAzureAiSearchProvider } from '../index'
import { createAzureAiSearchFulltextRegistration } from '../registration'

const mockSearch = jest.fn()
const mockCount = jest.fn()
const mockUpload = jest.fn()
const mockDelete = jest.fn()
const mockGetIndex = jest.fn()
const mockCreateIndex = jest.fn()
const mockDeleteIndex = jest.fn()
const mockListIndexes = jest.fn()
const mockClient = jest.fn()
const mockIdentity = jest.fn()

jest.mock('@azure/search-documents', () => ({
  AzureKeyCredential: class {
    constructor(readonly key: string) {}
  },
  SearchClient: jest.fn().mockImplementation((...args: unknown[]) => {
    mockClient(...args)
    return {
      search: mockSearch, getDocumentsCount: mockCount,
      mergeOrUploadDocuments: mockUpload, deleteDocuments: mockDelete,
    }
  }),
  SearchIndexClient: jest.fn().mockImplementation(() => ({
    getIndex: mockGetIndex, createIndex: mockCreateIndex, deleteIndex: mockDeleteIndex,
    listIndexesNames: mockListIndexes,
  })),
}))

jest.mock('@azure/identity', () => ({
  DefaultAzureCredential: jest.fn().mockImplementation((...args: unknown[]) => mockIdentity(...args)),
}))

const endpoint = 'https://example.search.windows.net'
const settings = { endpoint, autoCreateIndex: false, auth: 'api-key', apiKey: 'fixture-admin', queryApiKey: 'fixture-query' }
const entityId = 'example:record'
const savedEnv = process.env

function document(recordId: string, tenantId = 'tenant-a'): FullTextSearchDocument {
  return {
    recordId, tenantId, entityId, organizationId: 'org-a',
    fields: { title: 'Searchable title', 'cf:custom': 'Custom text' },
  }
}

function key(recordId: string, tenantId = 'tenant-a') {
  return `k-${Buffer.from(`${tenantId}:${recordId}`).toString('base64url')}`
}

function response(rows: unknown[], options: { count?: number; facets?: object } = {}) {
  return {
    ...options,
    results: (async function* () {
      for (const row of rows) yield { document: row, score: 3 }
    })(),
  }
}

function hits(recordId: string, tenantId = 'tenant-a') {
  return { ...document(recordId, tenantId), id: key(recordId, tenantId), presenterJson: '{"title":"Visible"}' }
}

async function resolve(input: unknown = settings) {
  const registration = createAzureAiSearchFulltextRegistration({ settings: () => input })
  const provider = await resolveFulltextProvider([registration], {
    ...process.env, FULLTEXT_DRIVER: 'open-mercato/azure-ai-search',
  })
  if (!provider) throw new Error('[internal] Azure AI Search test provider did not resolve')
  return provider
}

beforeEach(() => {
  process.env = {
    ...savedEnv,
    OM_ENABLE_ENTERPRISE_MODULES: 'true',
    OM_ENABLE_ENTERPRISE_MODULES_SEARCH_PROVIDERS: 'true',
  }
  jest.clearAllMocks()
  mockSearch.mockReset().mockImplementation(async () => response([]))
  mockUpload.mockReset().mockImplementation(async (rows: { id: string }[]) => ({
    results: rows.map(({ id }) => ({ key: id, succeeded: true })),
  }))
  mockDelete.mockReset().mockImplementation(async (_field, keys: string[]) => ({
    results: keys.map((id) => ({ key: id, succeeded: true })),
  }))
  mockGetIndex.mockReset().mockResolvedValue({})
  mockCreateIndex.mockReset().mockResolvedValue({})
  mockDeleteIndex.mockReset().mockResolvedValue(undefined)
  mockCount.mockReset().mockResolvedValue(0)
  mockListIndexes.mockReset().mockReturnValue({ next: async () => ({ done: true }) })
})

afterEach(() => {
  process.env = savedEnv
})

it.each(['OM_ENABLE_ENTERPRISE_MODULES', 'OM_ENABLE_ENTERPRISE_MODULES_SEARCH_PROVIDERS'])(
  'checks %s before settings and client construction, including direct creation',
  async (flag) => {
    const provider = createAzureAiSearchProvider()
    const callback = jest.fn(() => settings)
    const registration = createAzureAiSearchFulltextRegistration({ settings: callback })
    process.env[flag] = 'false'

    expect(() => registration.load()).toThrow('enterprise_required')
    expect(() => registration.settings()).toThrow('enterprise_required')
    expect(() => createAzureAiSearchProvider()).toThrow('enterprise_required')
    await expect(provider.create(provider.settingsSchema.parse(settings))).rejects.toMatchObject({ code: 'enterprise_required' })
    expect(callback).not.toHaveBeenCalled()
    expect(mockClient).not.toHaveBeenCalled()
    expect(mockIdentity).not.toHaveBeenCalled()
  },
)

it('defaults to Entra ID and coalesces shared schema creation', async () => {
  mockGetIndex.mockRejectedValueOnce({ statusCode: 404 })
  const { driver, definition } = await resolve({ endpoint, managedIdentityClientId: 'fixture-identity' })
  await Promise.all([driver.ensureReady(), driver.ensureReady()])
  expect(mockIdentity).toHaveBeenCalledWith({ managedIdentityClientId: 'fixture-identity' })
  expect(mockGetIndex).toHaveBeenCalledTimes(1)
  expect(mockCreateIndex).toHaveBeenCalledTimes(1)
  expect(mockCreateIndex).toHaveBeenCalledWith({
    name: 'om-documents',
    fields: expect.arrayContaining([
      expect.objectContaining({ name: 'id', key: true, sortable: true, filterable: true }),
      expect.objectContaining({ name: 'searchText', searchable: true, hidden: true }),
    ]),
  }, { abortSignal: expect.any(AbortSignal) })
  expect(definition.capabilities.supportsRecreateIndex).toBe(false)
})

it.each([
  { endpoint: 'not a URL' },
  { endpoint: 'https://fixture:password@example.search.windows.net' },
  { endpoint: 'https://example.search.windows.net/sensitive' },
  { apiKey: undefined },
  { indexPrefix: 'invalid--index' },
  { timeoutMs: 0 },
])('rejects invalid provider settings %# via the host', async (invalid) => {
  await expect(resolve({ ...settings, ...invalid })).rejects.toMatchObject({ code: 'invalid_settings', retryable: false })
  expect(mockClient).not.toHaveBeenCalled()
})

it('projects only schema fields and uses distinct keys for the same record in two tenants', async () => {
  const { driver } = await resolve()
  await driver.bulkIndex?.([document('_π / ?', 'tenant-a'), document('_π / ?', 'tenant-b')])
  const [rows, options] = mockUpload.mock.calls[0]
  expect(rows).toEqual(['tenant-a', 'tenant-b'].map((tenantId) => ({
    id: key('_π / ?', tenantId), tenantId, entityId, recordId: '_π / ?', organizationId: 'org-a',
    searchText: '["Searchable title","Custom text"]', presenterJson: null, url: null, linksJson: null,
    indexedAt: expect.any(String),
  })))
  expect(options).toEqual({ abortSignal: expect.any(AbortSignal), throwOnAnyFailure: false })
  expect(mockClient).toHaveBeenCalledWith(endpoint, 'om-documents', { key: 'fixture-admin' }, expect.any(Object))
  expect(mockGetIndex).not.toHaveBeenCalled()
  await expect(driver.index(document('collides', 'tenant-a:injected'))).rejects.toMatchObject({ code: 'invalid_settings' })
})

it('passes tenant, entity and escaped organization filters before ranking and handles empty org scope', async () => {
  const { driver } = await resolve()
  mockSearch.mockResolvedValueOnce(response([hits('_record'), hits('_foreign', 'tenant-b')]))
  const result = await driver.search('term', {
    tenantId: 'tenant-a', entityTypes: [entityId], organizationIds: ["org, one", "org's two"], limit: 3, offset: 2,
  })
  expect(mockSearch).toHaveBeenCalledWith('term', expect.objectContaining({
    filter: "tenantId eq 'tenant-a' and search.in(entityId, 'example:record', ',') and search.in(organizationId, 'org, one|org''s two', '|')",
    top: 3, skip: 2, searchFields: ['searchText'],
  }))
  expect(mockClient).toHaveBeenCalledWith(endpoint, 'om-documents', { key: 'fixture-query' }, expect.any(Object))
  expect(result).toMatchObject([{ recordId: '_record', score: 0.75, presenter: { title: 'Visible' } }])
  await expect(driver.search('term', { tenantId: 'tenant-a', organizationIds: [] })).resolves.toEqual([])
  await expect(driver.search('term', { tenantId: 'tenant-a', organizationId: 'org-b', organizationIds: ['org-a'] })).resolves.toEqual([])
  await expect(driver.search('term', { tenantId: 'tenant-a', organizationId: 'org-b', organizationIds: [] })).resolves.toEqual([])
  expect(mockSearch).toHaveBeenCalledTimes(1)
})

it('does not create indexes on reads/stats/deletes and treats missing tenant indexes (404) as empty', async () => {
  const { driver } = await resolve({ ...settings, autoCreateIndex: true, tenancyMode: 'per-tenant-index' })
  mockSearch.mockRejectedValue({ statusCode: 404 })
  mockCount.mockRejectedValue({ statusCode: 404 })
  mockDelete.mockRejectedValue({ statusCode: 404 })
  await expect(driver.search('term', { tenantId: 'tenant-unindexed' })).resolves.toEqual([])
  await expect(driver.listDocumentIdsPage?.(entityId, 'tenant-unindexed')).resolves.toEqual({ ids: [], nextCursor: null })
  await expect(driver.getDocuments?.([{ entityId, recordId: 'missing' }], 'tenant-unindexed')).resolves.toEqual(new Map())
  await expect(driver.getIndexStats?.('tenant-unindexed')).resolves.toBeNull()
  await expect(driver.getEntityCounts?.('tenant-unindexed')).resolves.toBeNull()
  await expect(driver.delete('missing', 'tenant-unindexed')).resolves.toBeUndefined()
  expect(mockGetIndex).not.toHaveBeenCalled()
  expect(mockCreateIndex).not.toHaveBeenCalled()
})

it('matches only requested lookup entity and tenant, and keeps shared stats scoped', async () => {
  const { driver } = await resolve()
  mockSearch.mockResolvedValueOnce(response([
    hits('record'),
    { ...hits('mismatch'), entityId: 'example:different' },
    hits('foreign', 'tenant-b'),
  ]))
  mockSearch.mockResolvedValueOnce(response([], { count: 2 }))
  mockSearch.mockResolvedValueOnce(response([], { facets: { entityId: [{ value: entityId, count: 2 }] } }))
  const documents = await driver.getDocuments?.(['record', 'mismatch', 'foreign'].map((recordId) => ({ entityId, recordId })), 'tenant-a')
  expect([...documents?.keys() ?? []]).toEqual([`${entityId}:record`])
  expect(mockSearch.mock.calls[0][1].filter).toContain("tenantId eq 'tenant-a' and search.in(id,")
  await expect(driver.getIndexStats?.('tenant-a')).resolves.toMatchObject({ numberOfDocuments: 2 })
  await expect(driver.getEntityCounts?.('tenant-a')).resolves.toEqual({ [entityId]: 2 })
  expect(mockSearch.mock.calls[1][1]).toMatchObject({ filter: "tenantId eq 'tenant-a'", top: 0, includeTotalCount: true })
  expect(mockSearch.mock.calls[2][1]).toMatchObject({ filter: "tenantId eq 'tenant-a'", top: 0, facets: ['entityId,count:1000'] })
})

it('paginates with the encoded key and returns original IDs beyond the skip ceiling', async () => {
  const { driver } = await resolve()
  const rows = Array.from({ length: 100_001 }, (_, index) => {
    const recordId = `_${index}`
    return { id: key(recordId), recordId }
  }).sort((left, right) => left.id < right.id ? -1 : 1)
  for (let offset = 0; offset < rows.length; offset += 1000) {
    mockSearch.mockResolvedValueOnce(response(rows.slice(offset, offset + 1000)))
  }

  const ids = await driver.listDocumentIds?.(entityId, 'tenant-a', { offset: 100_000, limit: 1, organizationId: "org's" })
  expect(ids).toEqual([rows[100_000].recordId])
  expect(mockSearch).toHaveBeenCalledTimes(101)
  expect(mockSearch.mock.calls[100][1]).toMatchObject({
    filter: `tenantId eq 'tenant-a' and search.in(entityId, 'example:record', ',') and organizationId eq 'org''s' and id gt '${rows[99_999].id}'`,
    top: 1000, orderBy: ['id asc'], select: ['id', 'recordId'],
  })
  expect(mockSearch.mock.calls[100][1]).not.toHaveProperty('skip')
  mockSearch.mockResolvedValueOnce(response([rows[0]]))
  await expect(driver.listDocumentIdsPage?.(entityId, 'tenant-a', { limit: 1 })).resolves.toEqual({
    ids: [rows[0].recordId], nextCursor: rows[0].id,
  })
})

it('uses scoped scan/delete for purge and clear and refuses shared recreation', async () => {
  const { driver, definition } = await resolve()
  mockSearch.mockResolvedValueOnce(response([{ id: key('own'), recordId: 'own' }]))
  await driver.purge?.(entityId, 'tenant-a', 'org-a')
  expect(mockSearch.mock.calls[0][1].filter).toBe(
    "tenantId eq 'tenant-a' and search.in(entityId, 'example:record', ',') and organizationId eq 'org-a'",
  )
  expect(mockDelete).toHaveBeenCalledWith('id', [key('own')], expect.any(Object))
  expect(definition.capabilities).toMatchObject({ supportsClearIndex: true, supportsRecreateIndex: false })
  await expect(driver.recreateIndex?.('tenant-a')).rejects.toMatchObject({ code: 'unsupported_operation' })
  mockSearch.mockResolvedValueOnce(response([{ id: key('foreign', 'tenant-b'), recordId: 'foreign' }]))
  await expect(driver.clearIndex?.('tenant-a')).rejects.toMatchObject({ code: 'partial_failure' })
  expect(mockSearch.mock.calls[1][1].filter).toBe("tenantId eq 'tenant-a'")
  expect(mockDelete).toHaveBeenCalledTimes(1)
  expect(mockDeleteIndex).not.toHaveBeenCalled()
})

it('limits batches to 1,000 actions and rejects partial upload and delete responses', async () => {
  const { driver } = await resolve()
  await driver.bulkIndex?.(Array.from({ length: 1001 }, (_, index) => document(String(index))))
  expect(mockUpload.mock.calls.map(([rows]) => rows.length)).toEqual([1000, 1])

  mockUpload.mockResolvedValueOnce({ results: [{ key: key('failed'), succeeded: false, errorMessage: 'fixture-secret' }] })
  mockDelete.mockResolvedValueOnce({ results: [{ key: key('failed'), succeeded: false }] })
  const expected = { code: 'partial_failure', retryable: true, message: 'Full-text provider: partial_failure' }
  await expect(driver.index(document('failed'))).rejects.toMatchObject(expected)
  await expect(driver.deleteAndWait?.('failed', 'tenant-a')).rejects.toMatchObject(expected)
})

it('recreates only a dedicated tenant index when lifecycle permissions are enabled', async () => {
  const { driver, definition } = await resolve({ ...settings, autoCreateIndex: true, tenancyMode: 'per-tenant-index' })
  const sharedProfile = await resolve()
  expect(definition.capabilities.supportsRecreateIndex).toBe(true)
  expect(sharedProfile.definition.capabilities.supportsRecreateIndex).toBe(false)
  await driver.recreateIndex?.('tenant-a')
  const [name] = mockDeleteIndex.mock.calls[0]
  expect(name).toMatch(/^om-tenant-a-[a-f0-9]{20}$/)
  expect(mockCreateIndex).toHaveBeenCalledWith(expect.objectContaining({ name }), expect.any(Object))
  await driver.index(document('_π / ?'))
  expect(mockUpload.mock.calls[0][0][0].id).toBe(`k-${Buffer.from('_π / ?').toString('base64url')}`)
  await expect(driver.isHealthy()).resolves.toBe(true)
  expect(mockListIndexes).toHaveBeenCalledWith({ abortSignal: expect.any(AbortSignal) })
})

it('probes without mutating and sanitizes authentication and timeout errors', async () => {
  const { driver } = await resolve({ ...settings, timeoutMs: 10 })
  await expect(driver.isHealthy()).resolves.toBe(true)
  expect(mockCount).toHaveBeenCalledWith({ abortSignal: expect.any(AbortSignal) })
  expect(mockCreateIndex).not.toHaveBeenCalled()
  mockCount.mockRejectedValueOnce({ statusCode: 404 })
  await expect(driver.isHealthy()).resolves.toBe(false)
  mockCount.mockRejectedValueOnce({ statusCode: 403 })
  await expect(driver.isHealthy()).rejects.toMatchObject({ code: 'auth_failed' })

  mockSearch.mockRejectedValueOnce(Object.assign(new Error('fixture-secret'), { statusCode: 403 }))
  await expect(driver.search('term', { tenantId: 'tenant-a' })).rejects.toMatchObject({
    code: 'auth_failed', retryable: false, message: 'Full-text provider: auth_failed',
  })
  const credError = Object.assign(new Error('DefaultAzureCredential failed'), { name: 'CredentialUnavailableError' })
  mockSearch.mockRejectedValueOnce(credError)
  await expect(driver.search('term', { tenantId: 'tenant-a' })).rejects.toMatchObject({
    code: 'auth_failed', retryable: false, message: 'Full-text provider: auth_failed',
  })
  mockSearch.mockImplementationOnce(async (_query, { abortSignal }: { abortSignal: AbortSignal }) => {
    await new Promise((resolve) => setTimeout(resolve, 25))
    throw abortSignal.reason
  })
  await expect(driver.search('term', { tenantId: 'tenant-a' })).rejects.toMatchObject({
    code: 'timeout', retryable: true,
  })
})

it('creates the missing shared index before the consuming service checks availability', async () => {
  let created = false
  mockGetIndex.mockRejectedValueOnce({ statusCode: 404 })
  mockCreateIndex.mockImplementationOnce(async () => {
    created = true
    return {}
  })
  mockCount.mockImplementation(async () => {
    if (!created) throw Object.assign(new Error('[internal] Azure index is missing'), { statusCode: 404 })
    return 0
  })
  const active = await resolve({ ...settings, autoCreateIndex: true })
  const service = new SearchService({
    strategies: [new FullTextSearchStrategy(active.driver, undefined, active.definition.capabilities, active.probe)],
    resolveEntityStrategies: () => ['fulltext'],
  })

  await service.index(document('first'))

  expect(mockCreateIndex).toHaveBeenCalledTimes(1)
  expect(mockCreateIndex).toHaveBeenCalledWith(expect.objectContaining({ name: 'om-documents' }), expect.any(Object))
  expect(mockUpload).toHaveBeenCalledTimes(1)
  expect(mockUpload.mock.calls[0][0]).toEqual([expect.objectContaining({
    id: key('first'), tenantId: 'tenant-a', recordId: 'first', organizationId: 'org-a',
  })])
})

it('fails closed when automatic shared-index provisioning lacks permission', async () => {
  mockGetIndex.mockRejectedValueOnce({ statusCode: 403 })

  await expect(resolve({ ...settings, autoCreateIndex: true })).rejects.toMatchObject({
    code: 'auth_failed', retryable: false,
  })

  expect(mockCreateIndex).not.toHaveBeenCalled()
  expect(mockUpload).not.toHaveBeenCalled()
})
