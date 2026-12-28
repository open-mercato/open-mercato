import { chmod, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { encodeRfc1034DocumentId } from '@open-mercato/enterprise-search-kit'
import type { FullTextSearchDocument } from '@open-mercato/shared/lib/search/fulltext-provider'
import { createDriver } from '../driver'
import { createGcpVertexAiSearchFulltextRegistration } from '../registration'
import { readKeyFile, settingsSchema } from '../settings'

const collection = 'projects/project/locations/eu/collections/default_collection'
const sharedBranch = `${collection}/dataStores/shared/branches/default_branch`
const fixture = {
  tenantId: 'tenant-a',
  entityId: 'module:entity',
  organizationId: 'org-a',
  recordId: 'Exact ID !',
  fields: { 'cf:custom_title': 'Search value' },
  presenter: { title: 'Result' },
} satisfies FullTextSearchDocument

type Clients = Parameters<typeof createDriver>[1]

function setup(settings: Record<string, unknown> = {}) {
  const operation = { promise: jest.fn().mockResolvedValue([{ errorSamples: [] }, { failureCount: 0 }]) }
  const clients = {
    stores: { getDataStore: jest.fn().mockResolvedValue([{}]) },
    search: { search: jest.fn().mockResolvedValue([[]]) },
    documents: {
      updateDocument: jest.fn().mockResolvedValue([{}]),
      getDocument: jest.fn(),
      deleteDocument: jest.fn().mockResolvedValue([{}]),
      importDocuments: jest.fn().mockResolvedValue([operation]),
      purgeDocuments: jest.fn().mockResolvedValue([operation]),
      listDocuments: jest.fn().mockResolvedValue([[]]),
    },
  }
  const driver = createDriver(settingsSchema.parse({
    projectId: 'project', location: 'eu', dataStoreId: 'shared', ...settings,
  }), clients as Clients)
  return { driver, clients, operation }
}

function stored(input: Partial<typeof fixture> = {}) {
  const value = { ...fixture, ...input }
  return {
    name: `${sharedBranch}/documents/${encodeRfc1034DocumentId(value.recordId, value.tenantId)}`,
    structData: {
      fields: {
        tenant_id: { stringValue: value.tenantId },
        entity_id: { stringValue: value.entityId },
        organization_id: { stringValue: value.organizationId },
        record_id: { stringValue: value.recordId },
        presenter_json: { stringValue: JSON.stringify(value.presenter) },
      },
    },
  }
}

test('indexes a fixed structured projection and namespaces RFC-1034 keys by tenant', async () => {
  const { driver, clients } = setup()
  const recordId = 'LONG ID!'.repeat(30)
  await driver.index({ ...fixture, recordId })
  await driver.index({ ...fixture, recordId, tenantId: 'tenant-b' })
  const [[first], [second]] = clients.documents.updateDocument.mock.calls
  expect(first).toMatchObject({
    allowMissing: true,
    document: {
      id: expect.stringMatching(/^[a-z][a-z0-9-]{0,127}$/),
      structData: { fields: {
        record_id: { stringValue: recordId },
        search_text: { stringValue: '["Search value"]' },
        tenant_id: { stringValue: 'tenant-a' },
      } },
    },
  })
  expect(first.document.structData.fields).not.toHaveProperty('cf:custom_title')
  expect(first.document.id).not.toBe(second.document.id)
})

test('filters tenant, entity and organization before ranking and rejects out-of-scope hits', async () => {
  const { driver, clients } = setup()
  const organizationId = 'org"\\x'
  clients.search.search.mockResolvedValueOnce([[
    { document: stored({ tenantId: 'tenant-b', organizationId }) },
    { document: stored({ organizationId }) },
    { document: stored({ organizationId: 'org-b' }) },
    { document: stored({ entityId: 'module:other', organizationId }) },
  ]])
  await expect(driver.search('result', {
    tenantId: fixture.tenantId, organizationIds: [organizationId], entityTypes: [fixture.entityId], limit: 4,
  })).resolves.toEqual([expect.objectContaining({ recordId: fixture.recordId, score: 1, presenter: fixture.presenter })])
  expect(clients.search.search).toHaveBeenCalledWith(expect.objectContaining({
    filter: `tenant_id: ANY("tenant-a") AND entity_id: ANY("module:entity") AND organization_id: ANY(${JSON.stringify(organizationId)})`,
    branch: sharedBranch,
    servingConfig: `${collection}/dataStores/shared/servingConfigs/default_search`,
  }), { timeout: 30_000, autoPaginate: false })
  await expect(driver.search('result', { tenantId: fixture.tenantId, organizationIds: [] })).resolves.toEqual([])
  await expect(driver.search('result', { tenantId: fixture.tenantId, organizationId: 'org-b', organizationIds: ['org-a'] })).resolves.toEqual([])
  await expect(driver.search('result', { tenantId: fixture.tenantId, organizationId: 'org-b', organizationIds: [] })).resolves.toEqual([])
  expect(clients.search.search).toHaveBeenCalledTimes(1)
})

test('uses a stable ranked query across paginated SDK responses', async () => {
  const { driver, clients } = setup()
  clients.search.search
    .mockResolvedValueOnce([[{ document: stored({ tenantId: 'tenant-b' }) }, { document: stored() }], { pageToken: 'next' }])
    .mockResolvedValueOnce([[{ document: stored({ recordId: 'second' }) }]])
  const hits = await driver.search('result', { tenantId: fixture.tenantId, limit: 2, offset: 3 })
  expect(hits.map(({ recordId, score }) => [recordId, score])).toEqual([[fixture.recordId, 1], ['second', 0.5]])
  const [[request], [continuation]] = clients.search.search.mock.calls
  expect(request).toMatchObject({ offset: 3, pageSize: 2 })
  expect(continuation).toEqual({ ...request, offset: undefined, pageSize: 1, pageToken: 'next' })
})

test('preserves a cursor through a page containing no scoped records', async () => {
  const { driver, clients } = setup()
  clients.documents.listDocuments
    .mockResolvedValueOnce([[stored({ tenantId: 'tenant-b' })], null, { nextPageToken: 'next' }])
    .mockResolvedValueOnce([[stored(), stored({ organizationId: 'org-b' })]])
  const scope = { organizationId: 'org-a', limit: 1000 }
  await expect(driver.listDocumentIdsPage?.(fixture.entityId, fixture.tenantId, scope))
    .resolves.toEqual({ ids: [], nextCursor: 'next' })
  await expect(driver.listDocumentIdsPage?.(fixture.entityId, fixture.tenantId, { ...scope, cursor: 'next' }))
    .resolves.toEqual({ ids: [fixture.recordId], nextCursor: null })
  expect(clients.documents.listDocuments).toHaveBeenLastCalledWith({
    parent: sharedBranch, pageToken: 'next', pageSize: 100,
  }, { timeout: 30_000, autoPaginate: false })
})

test('checks tenant, entity and exact record on direct lookup and tolerates missing deletes', async () => {
  const { driver, clients } = setup()
  clients.documents.getDocument
    .mockResolvedValueOnce([stored()])
    .mockResolvedValueOnce([stored({ tenantId: 'tenant-b' })])
    .mockResolvedValueOnce([stored({ entityId: 'module:other' })])
    .mockResolvedValueOnce([stored({ recordId: 'other' })])
    .mockRejectedValueOnce({ code: 5 })
  clients.documents.deleteDocument.mockRejectedValueOnce({ code: 5 })
  const items = [fixture, { ...fixture, recordId: '2' }, { ...fixture, recordId: '3' },
    { ...fixture, recordId: '4' }, { ...fixture, recordId: '5' }]
  const hits = await driver.getDocuments?.(items, fixture.tenantId)
  expect([...hits!.keys()]).toEqual([`${fixture.entityId}:${fixture.recordId}`])
  await expect(driver.delete(fixture.recordId, fixture.tenantId)).resolves.toBeUndefined()
  await expect(driver.deleteAndWait?.(fixture.recordId, fixture.tenantId)).resolves.toBeUndefined()
  expect(clients.documents.deleteDocument).toHaveBeenCalledTimes(2)
})

test('shared purge and clear only issue deletes for verified tenant documents', async () => {
  const { driver, clients } = setup()
  const valid = stored()
  const otherOrg = stored({ organizationId: 'org-b', recordId: 'other-org' })
  const otherTenant = stored({ tenantId: 'tenant-b' })
  const otherEntity = stored({ entityId: 'module:other', recordId: 'other-entity' })
  const mismatchedName = { ...valid, name: otherTenant.name }
  clients.documents.listDocuments
    .mockResolvedValueOnce([[otherTenant, mismatchedName], { pageToken: 'next' }])
    .mockResolvedValueOnce([[valid, otherOrg, otherEntity]])
    .mockResolvedValueOnce([[valid, otherOrg, otherEntity, otherTenant]])
  await driver.purge?.(fixture.entityId, 'tenant-a', 'org-a')
  expect(clients.documents.deleteDocument.mock.calls.map(([request]) => request.name)).toEqual([valid.name])
  clients.documents.deleteDocument.mockClear()
  await driver.clearIndex?.('tenant-a')
  expect(clients.documents.deleteDocument.mock.calls.map(([request]) => request.name))
    .toEqual([valid.name, otherOrg.name, otherEntity.name])
  expect(clients.documents.purgeDocuments).not.toHaveBeenCalled()
  expect(driver.recreateIndex).toBeUndefined()
})

test('disabled shared scans reject before any list or delete', async () => {
  const { driver, clients } = setup({ allowSharedScanPurge: false })
  await expect(driver.clearIndex?.('tenant-a')).rejects.toMatchObject({ code: 'unsupported_operation' })
  await expect(driver.purge?.(fixture.entityId, 'tenant-a')).rejects.toMatchObject({ code: 'unsupported_operation' })
  expect(clients.documents.listDocuments).not.toHaveBeenCalled()
  expect(clients.documents.deleteDocument).not.toHaveBeenCalled()
  expect(clients.documents.purgeDocuments).not.toHaveBeenCalled()
})

test('dedicated clear awaits wildcard purge only for mapped stores and rejects aliases', async () => {
  const { driver, clients, operation } = setup({
    tenancyMode: 'per-tenant-datastore',
    tenantDataStores: { 'tenant-a': 'store_a', 'tenant-b': 'store_b' },
  })
  await expect(driver.clearIndex?.('other')).rejects.toMatchObject({ code: 'invalid_settings' })
  await driver.clearIndex?.('tenant-b')
  expect(clients.documents.purgeDocuments).toHaveBeenCalledTimes(1)
  expect(clients.documents.purgeDocuments).toHaveBeenCalledWith({
    parent: `${collection}/dataStores/store_b/branches/default_branch`, filter: '*', force: true,
  }, expect.objectContaining({ longrunning: expect.objectContaining({ totalTimeoutMillis: 30_000 }) }))
  expect(operation.promise).toHaveBeenCalledTimes(1)
  expect(settingsSchema.safeParse({
    projectId: 'project', location: 'eu', tenancyMode: 'per-tenant-datastore',
    tenantDataStores: { 'tenant-a': 'same', 'tenant-b': 'same' },
  }).success).toBe(false)
})

test('imports at most 100 records per request and scrubs partial failures', async () => {
  const { driver, clients, operation } = setup()
  operation.promise.mockResolvedValueOnce([{}, { failureCount: 0 }])
    .mockResolvedValueOnce([{ errorSamples: [{ message: 'Bearer secret-sample' }] }, {}])
  const docs = Array.from({ length: 101 }, (_, index) => ({ ...fixture, recordId: String(index) }))
  const error = await driver.bulkIndex?.(docs).catch((failure: unknown) => failure)
  expect(error).toMatchObject({ code: 'partial_failure', retryable: true, message: 'Full-text provider: partial_failure' })
  expect(clients.documents.importDocuments.mock.calls.map(([request]) => request.inlineSource.documents.length)).toEqual([100, 1])
  expect(clients.documents.importDocuments).toHaveBeenCalledWith(expect.objectContaining({
    parent: sharedBranch, reconciliationMode: 'INCREMENTAL',
  }), expect.objectContaining({ timeout: 30_000 }))
})

test('partitions dedicated batch imports by data store', async () => {
  const { driver, clients } = setup({
    tenancyMode: 'per-tenant-datastore',
    tenantDataStores: { 'tenant-a': 'store_a', 'tenant-b': 'store_b' },
  })
  await driver.bulkIndex?.([fixture, { ...fixture, tenantId: 'tenant-b' }])
  const calls = clients.documents.importDocuments.mock.calls
  expect(calls.map(([request]) => request.parent)).toEqual([
    `${collection}/dataStores/store_a/branches/default_branch`,
    `${collection}/dataStores/store_b/branches/default_branch`,
  ])
  expect(calls.map(([request]) => request.inlineSource.documents.length)).toEqual([1, 1])
})

test('surfaces an LRO timeout and suppresses raw health and auth errors', async () => {
  const { driver, clients, operation } = setup({ timeoutMs: 20 })
  operation.promise.mockReturnValueOnce(new Promise(() => {}))
  await expect(driver.bulkIndex?.([fixture])).rejects.toMatchObject({ code: 'timeout', retryable: true })
  clients.stores.getDataStore.mockRejectedValue({ code: 16, message: 'Bearer secret' })
  await expect(driver.isHealthy()).rejects.toMatchObject({
    code: 'auth_failed', retryable: false, message: 'Full-text provider: auth_failed',
  })
  await expect(driver.ensureReady()).rejects.toMatchObject({
    code: 'auth_failed', retryable: false, message: 'Full-text provider: auth_failed',
  })
  clients.stores.getDataStore.mockRejectedValueOnce({ code: 14, message: 'service unavailable' })
  await expect(driver.isHealthy()).resolves.toBe(false)
})

test('validates key custody on the open file descriptor', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'om-vertex-key-test-'))
  const path = join(directory, 'fake-key.json')
  try {
    await writeFile(path, JSON.stringify({
      type: 'service_account', private_key: 'fake-key', client_email: 'fake@example.invalid', project_id: 'p',
    }), { mode: 0o600 })
    await expect(readKeyFile(path)).resolves.toMatchObject({ type: 'service_account' })
    const link = join(directory, 'symlink')
    await symlink(path, link)
    await expect(readKeyFile(link)).rejects.toMatchObject({ code: 'invalid_settings' })
    await chmod(path, 0o640)
    await expect(readKeyFile(path)).rejects.toMatchObject({ code: 'invalid_settings' })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('gates registration and direct factory before processing settings', async () => {
  const original = process.env
  try {
    process.env = { ...original, OM_ENABLE_ENTERPRISE_MODULES: 'true', OM_ENABLE_ENTERPRISE_MODULES_SEARCH_PROVIDERS: 'false' }
    const registration = createGcpVertexAiSearchFulltextRegistration({})
    expect(() => registration.settings()).toThrow('enterprise_required')
    await expect(Promise.resolve().then(() => registration.load())).rejects.toMatchObject({ code: 'enterprise_required' })
    const { createVertexFulltextDriver } = await import('../index')
    await expect(createVertexFulltextDriver({})).rejects.toMatchObject({ code: 'enterprise_required' })
    process.env.OM_ENABLE_ENTERPRISE_MODULES_SEARCH_PROVIDERS = 'true'
    const enabled = createGcpVertexAiSearchFulltextRegistration({
      OM_SEARCH_GCP_PROJECT_ID: 'project', OM_SEARCH_GCP_LOCATION: 'eu', OM_SEARCH_GCP_DATA_STORE_ID: 'shared',
      OM_SEARCH_GCP_ALLOW_SHARED_SCAN_PURGE: 'false',
    })
    await expect(enabled.load()).resolves.toMatchObject({
      capabilities: { supportsClearIndex: false, supportsPurge: false, supportsRecreateIndex: false },
    })
  } finally {
    process.env = original
  }
})
