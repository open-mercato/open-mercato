import type { EntityManager } from '@mikro-orm/postgresql'
import { getEntityIds, registerEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import { LocalStorageDriver, StorageDriverFactory, registerExternalStorageDriver, registerStorageDriverValidator } from '../../attachments/lib/drivers'
import type { StorageDriver } from '../../attachments/lib/drivers'
import { AttachmentStorageConfigurationError } from '../../attachments/lib/drivers/storageValidation'
import { clearAttachmentThumbnailCache } from '../../attachments/lib/thumbnailCache'
import { GET, DELETE, POST, PUT, openApi } from '../api/portal/attachments/route'

jest.mock('../lib/portalAuthGuard', () => ({ resolveAuthorizedLinkedCustomerAuth: async () => mockAuth }))
jest.mock('../lib/portalClaimAccess', () => ({ loadPortalOwnedClaim: async () => mockOwned ? { id: claimId, status: 'submitted' } : null }))
jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: async () => ({ resolve: mockResolve }) }))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: async (_em: unknown, _entity: unknown, where: Record<string, unknown>) =>
    where.tenantId === attachment.tenantId && where.organizationId === attachment.organizationId ? attachment : null,
  findWithDecryption: async () => [],
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({ resolveTranslations: async () => ({
  t: (key: string, fallback?: string) => key === 'attachments.errors.storageConfigurationInvalid' ? 'Localized storage unavailable' : fallback ?? key,
  translate: (_key: string, fallback?: string) => fallback,
}) }))
jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({
  runRouteMutationGuards: async () => ({ ok: true, runAfterSuccess: mockAfterSuccess }),
}))
jest.mock('../../attachments/lib/thumbnailCache', () => ({ clearAttachmentThumbnailCache: jest.fn(async () => undefined) }))
jest.mock('../lib/portalAttachmentUpload', () => ({ resolvePortalAttachmentUploadService: () => ({ upload: mockUpload }) }))
jest.mock('@open-mercato/shared/lib/commands/helpers', () => ({ emitCrudSideEffects: jest.fn() }))

const claimId = '123e4567-e89b-42d3-a456-426614174001'
const attachmentId = '123e4567-e89b-42d3-a456-426614174002'
const attachment = {
  id: attachmentId, entityId: 'warranty_claims:warranty_claim', recordId: claimId,
  tenantId: 'tenant-1', organizationId: 'org-1', partitionCode: 'privateAttachments',
  storageDriver: undefined as string | undefined,
  storagePath: 'private/file', storageMetadata: { tags: ['customer-visible'] }, fileName: 'file.txt', fileSize: 4,
}
let mockAuth: Record<string, unknown> | null
let mockOwned: boolean
let mockPartition: Record<string, unknown> | null
let mockReferenceIds: string[]
let mockRetained: boolean
const mockAfterSuccess = jest.fn(async () => undefined)
const mockUpload = jest.fn(async () => ({ ...attachment, id: 'new-attachment' }))
const driver: StorageDriver = {
  key: 'portal-storage-test',
  store: jest.fn(async () => ({ storagePath: 'new/file' })),
  read: jest.fn(async () => ({ buffer: Buffer.from('file') })),
  delete: jest.fn(async () => undefined),
  toLocalPath: jest.fn(async () => ({ filePath: '/unused', cleanup: async () => undefined })),
}
const construct = jest.fn(() => driver)
const chain = {
  select: () => chain, where: () => chain, orderBy: () => chain, forUpdate: () => chain,
  execute: async () => mockReferenceIds.map((id) => ({ id })),
}
const sectionQuery = {
  innerJoin: jest.fn(() => sectionQuery),
  select: () => sectionQuery,
  where: jest.fn(() => sectionQuery),
  orderBy: () => sectionQuery,
  execute: async () => [],
}
const mockEm = {
  findOne: jest.fn(async () => mockPartition),
  getKysely: () => ({ selectFrom: (table: string) => table === 'attachment_document_sections as section' ? sectionQuery : chain }),
  nativeDelete: jest.fn(async () => 0),
  remove: jest.fn(() => { mockRetained = false }),
  flush: jest.fn(async () => undefined), begin: jest.fn(async () => undefined),
  commit: jest.fn(async () => undefined), rollback: jest.fn(async () => undefined),
}
function mockResolve(key: string): unknown {
  if (key === 'em') return mockEm
  if (key === 'storageDriverFactory') return new StorageDriverFactory(mockEm as unknown as EntityManager)
  return null
}
const previousPolicy = process.env.OM_ATTACHMENT_STORAGE_POLICY
const previousEntityIds = getEntityIds(false)
let unregister: () => void
beforeAll(() => {
  registerEntityIds({ ...previousEntityIds, attachments: { ...previousEntityIds.attachments, attachment: 'attachments:attachment' } })
  registerExternalStorageDriver(driver.key, construct)
  unregister = registerStorageDriverValidator(driver.key, ({ config }) => config.bucket === 'valid')
})
afterAll(() => {
  unregister()
  registerEntityIds(previousEntityIds)
})
beforeEach(() => {
  jest.clearAllMocks()
  mockAuth = { sub: 'customer-1', email: 'user@example.com', tenantId: 'tenant-1', orgId: 'org-1', customerEntityId: 'customer-1' }
  mockOwned = true
  mockRetained = true
  mockReferenceIds = [attachmentId]
  attachment.storageDriver = undefined
  mockPartition = { code: 'privateAttachments', storageDriver: driver.key, configJson: { bucket: 'valid' }, isPublic: false }
  process.env.OM_ATTACHMENT_STORAGE_POLICY = 'strict'
})
afterEach(() => {
  if (previousPolicy === undefined) delete process.env.OM_ATTACHMENT_STORAGE_POLICY
  else process.env.OM_ATTACHMENT_STORAGE_POLICY = previousPolicy
})
function documentedErrorSchema(method: 'GET' | 'POST' | 'PUT' | 'DELETE', status: number) {
  return openApi.methods[method]?.errors?.find((entry) => entry.status === status)?.schema
}
function request(method: 'GET' | 'DELETE' | 'PUT' | 'POST'): Request {
  if (method === 'PUT' || method === 'POST') {
    const form = new FormData()
    form.set('claimId', claimId)
    if (method === 'PUT') form.set('attachmentId', attachmentId)
    form.set('file', new File(['replacement'], 'replacement.txt', { type: 'text/plain' }))
    return new Request('http://localhost/api/warranty_claims/portal/attachments', { method, body: form })
  }
  return new Request(`http://localhost/api/warranty_claims/portal/attachments?attachmentId=${attachmentId}`, { method })
}
describe.each([
  ['download', GET, 'GET'], ['delete', DELETE, 'DELETE'], ['replacement', PUT, 'PUT'],
] as const)('portal %s strict storage rejection', (_name, handler, method) => {
  it.each([
    ['missing partition', null, 'partition_missing'],
    ['unknown driver', { storageDriver: 'unknown', configJson: {} }, 'unknown_driver'],
    ['invalid config', { storageDriver: driver.key, configJson: 'secret-sentinel' }, 'invalid_config'],
    ['rejected config', { storageDriver: driver.key, configJson: { bucket: 'secret-sentinel' } }, 'validator_rejected'],
  ] as const)('%s returns a localized redacted 503 without side effects', async (_case, invalid, reason) => {
    mockPartition = invalid === null ? null : { code: 'privateAttachments', isPublic: false, ...invalid }
    const response = await handler(request(method))
    expect(response.status).toBe(503)
    const body = await response.json()
    expect(body).toEqual({ error: 'Localized storage unavailable', code: 'ATTACHMENT_STORAGE_CONFIGURATION_INVALID', reason })
    expect(documentedErrorSchema(method, 503)?.safeParse(body).success).toBe(true)
    expect(mockRetained).toBe(true)
    expect(mockEm.begin).not.toHaveBeenCalled()
    expect(mockEm.remove).not.toHaveBeenCalled()
    expect(clearAttachmentThumbnailCache).not.toHaveBeenCalled()
    expect(construct).not.toHaveBeenCalled()
    expect(driver.read).not.toHaveBeenCalled()
    expect(driver.delete).not.toHaveBeenCalled()
    expect(mockUpload).not.toHaveBeenCalled()
    expect(mockAfterSuccess).not.toHaveBeenCalled()
  })
})
it('documents the typed storage 503 for upload while retaining the rate limit contract', async () => {
  mockUpload.mockRejectedValueOnce(new AttachmentStorageConfigurationError('validator_rejected'))
  const response = await POST(request('POST'))
  expect(response.status).toBe(503)
  const body = await response.json()
  expect(body).toEqual({
    error: 'Localized storage unavailable', code: 'ATTACHMENT_STORAGE_CONFIGURATION_INVALID', reason: 'validator_rejected',
  })
  expect(documentedErrorSchema('POST', 503)?.safeParse(body).success).toBe(true)
  expect(mockAfterSuccess).not.toHaveBeenCalled()
})
it.each(['GET', 'POST', 'PUT', 'DELETE'] as const)('%s OpenAPI 503 rejects storage bodies without code or reason', (method) => {
  const schema = documentedErrorSchema(method, 503)
  expect(schema).toBeDefined()
  expect(schema?.safeParse({ error: 'Localized storage unavailable', code: 'ATTACHMENT_STORAGE_CONFIGURATION_INVALID' }).success).toBe(false)
  expect(schema?.safeParse({ error: 'Localized storage unavailable', reason: 'invalid_config' }).success).toBe(false)
})
it.each(['POST', 'PUT'] as const)('%s keeps the documented 429 rate limit response', (method) => {
  expect(documentedErrorSchema(method, 429)).toBeDefined()
})
it.each([['strict'], ['legacy']])('%s preserves shared bytes and commits before final-reference deletion', async (policy) => {
  process.env.OM_ATTACHMENT_STORAGE_POLICY = policy
  mockReferenceIds = [attachmentId, 'copy-id']
  expect((await DELETE(request('DELETE'))).status).toBe(200)
  expect(mockRetained).toBe(false)
  expect(driver.delete).not.toHaveBeenCalled()
  mockReferenceIds = [attachmentId]
  expect((await DELETE(request('DELETE'))).status).toBe(200)
  expect(driver.delete).toHaveBeenCalledWith('privateAttachments', 'private/file')
  expect(sectionQuery.innerJoin).toHaveBeenCalledWith('attachment_document_extractions as extraction', 'extraction.id', 'section.extraction_id')
  for (const prefix of ['section', 'extraction']) {
    expect(sectionQuery.where).toHaveBeenCalledWith(`${prefix}.attachment_id`, '=', attachmentId)
    expect(sectionQuery.where).toHaveBeenCalledWith(`${prefix}.tenant_id`, '=', attachment.tenantId)
    expect(sectionQuery.where).toHaveBeenCalledWith(`${prefix}.organization_id`, '=', attachment.organizationId)
  }
  expect(mockEm.commit.mock.invocationCallOrder[1]).toBeLessThan(jest.mocked(driver.delete).mock.invocationCallOrder[0])
})
it('does not delete storage or thumbnails after a concurrent row removal', async () => {
  mockReferenceIds = []
  expect((await DELETE(request('DELETE'))).status).toBe(200)
  expect(mockEm.remove).not.toHaveBeenCalled()
  expect(driver.delete).not.toHaveBeenCalled()
  expect(clearAttachmentThumbnailCache).not.toHaveBeenCalled()
})
it('maps typed provider read rejection without treating it as a missing file', async () => {
  jest.mocked(driver.read).mockRejectedValueOnce(new AttachmentStorageConfigurationError('invalid_config'))
  const response = await GET(request('GET'))
  expect(response.status).toBe(503)
  expect(await response.json()).toEqual({
    error: 'Localized storage unavailable', code: 'ATTACHMENT_STORAGE_CONFIGURATION_INVALID', reason: 'invalid_config',
  })
})
it('preserves the missing-file response for operational read failures', async () => {
  jest.mocked(driver.read).mockRejectedValueOnce(new Error('[internal] file unavailable'))
  expect((await GET(request('GET'))).status).toBe(404)
})
it('retains legacy metadata deletion when the provider cannot be resolved', async () => {
  process.env.OM_ATTACHMENT_STORAGE_POLICY = 'legacy'
  construct.mockImplementationOnce(() => { throw new Error('[internal] provider unavailable') })
  expect((await DELETE(request('DELETE'))).status).toBe(200)
  expect(mockRetained).toBe(false)
  expect(mockAfterSuccess).toHaveBeenCalledTimes(1)
  expect(driver.delete).not.toHaveBeenCalled()
})
it.each(['GET', 'DELETE'] as const)('keeps missing legacy partitions on the existing %s path', async (method) => {
  process.env.OM_ATTACHMENT_STORAGE_POLICY = 'legacy'
  mockPartition = null
  const cleanup = jest.spyOn(LocalStorageDriver.prototype, 'delete').mockResolvedValue(undefined)
  try {
    if (method === 'GET') expect((await GET(request(method))).status).toBe(500)
    else expect((await DELETE(request(method))).status).toBe(200)
  } finally {
    cleanup.mockRestore()
  }
})
it('denies an unowned claim before resolving storage', async () => {
  mockOwned = false
  mockPartition = null
  expect((await DELETE(request('DELETE'))).status).toBe(404)
  expect(mockEm.findOne).not.toHaveBeenCalled()
  expect(mockEm.remove).not.toHaveBeenCalled()
})
it('denies a foreign tenant before resolving storage', async () => {
  mockAuth = { ...mockAuth, tenantId: 'foreign-tenant' }
  expect((await GET(request('GET'))).status).toBe(404)
  expect(mockEm.findOne).not.toHaveBeenCalled()
})

it('resolves historical local attachments via resolveForAttachmentRecord after partition switches to remote driver', async () => {
  attachment.storageDriver = 'local'
  const localReadSpy = jest.spyOn(LocalStorageDriver.prototype, 'read').mockResolvedValueOnce({ buffer: Buffer.from('legacy-local-bytes') })
  const localDeleteSpy = jest.spyOn(LocalStorageDriver.prototype, 'delete').mockResolvedValueOnce(undefined)
  try {
    const getRes = await GET(request('GET'))
    expect(getRes.status).toBe(200)
    expect(await getRes.text()).toBe('legacy-local-bytes')
    expect(localReadSpy).toHaveBeenCalledWith('privateAttachments', 'private/file')
    expect(driver.read).not.toHaveBeenCalled()

    const delRes = await DELETE(request('DELETE'))
    expect(delRes.status).toBe(200)
    expect(localDeleteSpy).toHaveBeenCalledWith('privateAttachments', 'private/file')
    expect(driver.delete).not.toHaveBeenCalled()
  } finally {
    localReadSpy.mockRestore()
    localDeleteSpy.mockRestore()
  }
})

it('fails closed with 503 BEFORE DB removal under legacy policy when Enterprise storage is unavailable (#7941)', async () => {
  process.env.OM_ATTACHMENT_STORAGE_POLICY = 'legacy'
  const prevEnterprise = process.env.OM_ENABLE_ENTERPRISE_MODULES
  process.env.OM_ENABLE_ENTERPRISE_MODULES = 'false'
  const {
    defineStorageProviderRegistration,
    registerStorageProviderManifest,
    resetStorageProviderManifestForTests,
  } = await import('@open-mercato/shared/lib/storage/storage-driver')
  const { resetStorageHostForTests } = await import('@open-mercato/shared/lib/storage/storage-host')
  const loadSpy = jest.fn()
  registerStorageProviderManifest([
    defineStorageProviderRegistration({
      packageMetadata: {
        name: '@open-mercato/enterprise-storage-cloudflare-r2',
        openMercato: {
          storageDriver: {
            contractVersion: 1,
            id: 'open-mercato/cloudflare-r2',
            driverKey: 'cloudflare-r2',
            mode: 'remote',
            edition: 'enterprise',
          },
        },
      },
      load: loadSpy,
    }),
  ])
  attachment.storageDriver = 'cloudflare-r2'
  mockPartition = { code: 'privateAttachments', storageDriver: 'cloudflare-r2', configJson: { bucket: 'r2' }, isPublic: false }
  try {
    const response = await DELETE(request('DELETE'))
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({
      error: 'Localized storage unavailable',
      code: 'ATTACHMENT_STORAGE_CONFIGURATION_INVALID',
      reason: 'edition_unavailable',
    })
    expect(mockRetained).toBe(true)
    expect(mockEm.remove).not.toHaveBeenCalled()
    expect(mockAfterSuccess).not.toHaveBeenCalled()
    expect(loadSpy).not.toHaveBeenCalled()
  } finally {
    resetStorageProviderManifestForTests()
    resetStorageHostForTests()
    if (prevEnterprise === undefined) delete process.env.OM_ENABLE_ENTERPRISE_MODULES
    else process.env.OM_ENABLE_ENTERPRISE_MODULES = prevEnterprise
  }
})
