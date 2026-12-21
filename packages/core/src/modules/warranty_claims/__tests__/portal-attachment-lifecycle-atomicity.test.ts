/** @jest-environment node */

import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { getEntityIds, registerEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import type { StorageDriver } from '../../attachments/lib/drivers'
import { ScopedAttachmentUploadService } from '../../attachments/lib/scoped-upload-service'
import type { AttachmentQuotaService } from '../../attachments/lib/quota-service'
import { clearAttachmentThumbnailCache } from '../../attachments/lib/thumbnailCache'
import { enqueuePurgedSectionSearchDelete, purgeDocumentStructure } from '../../attachments/lib/documentStructure/purge'
import { DELETE, PUT } from '../api/portal/attachments/route'

const CLAIM_ID = '123e4567-e89b-42d3-a456-426614174001'
const OLD_ATTACHMENT_ID = '123e4567-e89b-42d3-a456-426614174002'
const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const CUSTOMER_ID = '33333333-3333-4333-8333-333333333333'

const oldAttachment = {
  id: OLD_ATTACHMENT_ID,
  entityId: 'warranty_claims:warranty_claim',
  recordId: CLAIM_ID,
  tenantId: TENANT_ID,
  organizationId: ORG_ID,
  partitionCode: 'privateAttachments',
  storageDriver: 'test-driver',
  storagePath: 'private/old-evidence.bin',
  url: `/api/attachments/file/${OLD_ATTACHMENT_ID}`,
  fileName: 'old-evidence.bin',
  fileSize: 8,
  mimeType: 'application/octet-stream',
  storageMetadata: { tags: ['customer-visible'] },
  createdAt: new Date('2026-10-13T00:00:00.000Z'),
}

const mockLoadPortalOwnedClaim = jest.fn()
const mockFindPortalAttachment = jest.fn()
const mockAfterSuccess = jest.fn(async () => undefined)
const mockResolve = jest.fn()
let mockUploadService: ScopedAttachmentUploadService
let mockReferenceIds: string[] = [OLD_ATTACHMENT_ID]
let mockEm: ReturnType<typeof createFakeEm>
let mockDriver: StorageDriver & { deletePendingUpload: jest.Mock }
let mockQuotaService: {
  reserve: jest.Mock
  beginStorage: jest.Mock
  markStored: jest.Mock
  completeAttachment: jest.Mock
  release: jest.Mock
}

jest.mock('../lib/portalAuthGuard', () => ({
  resolveAuthorizedLinkedCustomerAuth: jest.fn(async () => ({
    sub: 'customer-user-1',
    email: 'customer@example.com',
    tenantId: TENANT_ID,
    orgId: ORG_ID,
    customerEntityId: CUSTOMER_ID,
  })),
}))
jest.mock('../lib/portalClaimAccess', () => ({
  loadPortalOwnedClaim: (...args: unknown[]) => mockLoadPortalOwnedClaim(...args),
}))
jest.mock('../lib/portalAttachmentUpload', () => ({
  resolvePortalAttachmentUploadService: () => mockUploadService,
}))
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({ resolve: mockResolve }),
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindPortalAttachment(...args),
  findWithDecryption: jest.fn(async () => []),
}))
jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({
  runRouteMutationGuards: jest.fn(async () => ({ ok: true, runAfterSuccess: mockAfterSuccess })),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    locale: 'en',
    t: (_key: string, fallback?: string) => fallback ?? _key,
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))
jest.mock('../../attachments/lib/thumbnailCache', () => ({
  clearAttachmentThumbnailCache: jest.fn(async () => undefined),
}))
jest.mock('../../attachments/lib/documentStructure/purge', () => ({
  purgeDocumentStructure: jest.fn(async () => ({ extractionCount: 1, sectionCount: 1, indexedSectionIds: ['sec-1'] })),
  enqueuePurgedSectionSearchDelete: jest.fn(async () => undefined),
}))
jest.mock('../../attachments/lib/partitionScope', () => ({
  attachmentPartitionVisibility: () => ({}),
  indexAttachmentPartitions: () => () => null,
  resolveAttachmentPartition: jest.fn(async () => ({
    code: 'privateAttachments',
    storageDriver: 'test-driver',
    isPublic: false,
    requiresOcr: false,
  })),
}))
jest.mock('../../attachments/lib/access-protection', () => ({
  ensureAttachmentPartitionProtection: jest.fn(async () => undefined),
}))
jest.mock('../../attachments/lib/partitions', () => ({
  ensureDefaultPartitions: jest.fn(async () => undefined),
  resolveDefaultPartitionCode: () => 'privateAttachments',
}))

function createFakeEm() {
  let inTransaction = false
  const events: string[] = []
  const referenceQuery = {
    select: jest.fn(() => referenceQuery),
    where: jest.fn(() => referenceQuery),
    orderBy: jest.fn(() => referenceQuery),
    forUpdate: jest.fn(() => {
      events.push('attachment:forUpdate')
      return referenceQuery
    }),
    execute: jest.fn(async () => mockReferenceIds.map((id) => ({ id }))),
  }
  const em = {
    events,
    referenceQuery,
    begin: jest.fn(async () => {
      inTransaction = true
      events.push('tx:begin')
    }),
    commit: jest.fn(async () => {
      inTransaction = false
      events.push('tx:commit')
    }),
    rollback: jest.fn(async () => {
      inTransaction = false
      events.push('tx:rollback')
    }),
    isInTransaction: jest.fn(() => inTransaction),
    transactional: jest.fn(async <T,>(callback: (tx: unknown) => Promise<T>) => {
      await em.begin()
      try {
        const result = await callback(em)
        await em.commit()
        return result
      } catch (error) {
        await em.rollback()
        throw error
      }
    }),
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ ...data, createdAt: new Date('2026-10-13T00:00:00.000Z') })),
    persist: jest.fn(() => ({ flush: jest.fn(async () => { events.push('attachment:insert') }) })),
    getReference: jest.fn((_entity: unknown, id: string) => ({ id })),
    remove: jest.fn((entity: { id?: string }) => { events.push(`attachment:remove:${entity?.id ?? 'unknown'}`) }),
    flush: jest.fn(async () => undefined),
    getKysely: jest.fn(() => ({ selectFrom: jest.fn(() => referenceQuery) })),
  }
  return em
}

function replacementRequest(): Request {
  const form = new FormData()
  form.set('claimId', CLAIM_ID)
  form.set('attachmentId', OLD_ATTACHMENT_ID)
  form.set('file', new File(['replacement-bytes'], 'replacement.txt', { type: 'text/plain' }))
  return new Request('http://localhost/api/warranty_claims/portal/attachments', { method: 'PUT', body: form })
}

function deleteRequest(): Request {
  return new Request(
    `http://localhost/api/warranty_claims/portal/attachments?attachmentId=${OLD_ATTACHMENT_ID}`,
    { method: 'DELETE' },
  )
}

describe('warranty portal attachment evidence lifecycle atomicity', () => {
  const previousEntityIds = getEntityIds(false)

  beforeAll(() => {
    registerEntityIds({ ...previousEntityIds, attachments: { ...previousEntityIds.attachments, attachment: 'attachments:attachment' } })
  })

  afterAll(() => {
    registerEntityIds(previousEntityIds)
  })

  beforeEach(() => {
    jest.clearAllMocks()
    mockFindPortalAttachment.mockReset().mockResolvedValue(oldAttachment)
    mockReferenceIds = [OLD_ATTACHMENT_ID]
    mockEm = createFakeEm()
    mockDriver = {
      key: 'test-driver',
      prepareStoragePath: jest.fn(() => 'private/new-evidence.bin'),
      store: jest.fn(async () => ({ storagePath: 'private/new-evidence.bin' })),
      read: jest.fn(async () => ({ buffer: Buffer.from('old') })),
      delete: jest.fn(async () => { mockEm.events.push('storage:delete:old') }),
      deletePendingUpload: jest.fn(async () => { mockEm.events.push('storage:compensate:new') }),
      toLocalPath: jest.fn(async () => ({ filePath: '/unused', cleanup: async () => undefined })),
    }
    mockQuotaService = {
      reserve: jest.fn(async () => ({ id: 'res-1', leaseToken: 'lease-1', expiresAt: new Date(Date.now() + 60_000) })),
      beginStorage: jest.fn(async () => undefined),
      markStored: jest.fn(async () => undefined),
      completeAttachment: jest.fn(async () => undefined),
      release: jest.fn(async () => undefined),
    }
    const driverFactory = {
      resolveForPartition: jest.fn(async () => mockDriver),
      resolveForAttachmentRecord: jest.fn(async () => mockDriver),
    }
    mockUploadService = new ScopedAttachmentUploadService({
      em: mockEm as unknown as EntityManager,
      storageDriverFactory: driverFactory as never,
      attachmentQuotaService: mockQuotaService as unknown as AttachmentQuotaService,
      attachmentQuotaRecoveryScheduler: jest.fn(async () => undefined),
    })
    mockResolve.mockImplementation((token: string) => {
      if (token === 'em') return mockEm
      if (token === 'storageDriverFactory') return driverFactory
      return null
    })
  })

  it('refuses DELETE atomically and preserves storage when claim transitions submitted -> in_review before lock', async () => {
    mockLoadPortalOwnedClaim
      .mockResolvedValueOnce({ id: CLAIM_ID, status: 'submitted' })
      .mockImplementationOnce(async (_em, _scope, _id, options) => {
        expect(options).toEqual({ lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true })
        expect(mockEm.isInTransaction()).toBe(true)
        mockEm.events.push('claim:lock')
        return { id: CLAIM_ID, status: 'in_review' }
      })

    const response = await DELETE(deleteRequest())

    expect(response.status).toBe(400)
    expect(mockEm.rollback).toHaveBeenCalledTimes(1)
    expect(mockEm.commit).not.toHaveBeenCalled()
    expect(mockEm.referenceQuery.forUpdate).not.toHaveBeenCalled()
    expect(mockEm.remove).not.toHaveBeenCalled()
    expect(mockDriver.delete).not.toHaveBeenCalled()
    expect(clearAttachmentThumbnailCache).not.toHaveBeenCalled()
    expect(mockAfterSuccess).not.toHaveBeenCalled()
  })

  it('locks WarrantyClaim before Attachment on DELETE and deletes storage only after commit', async () => {
    mockLoadPortalOwnedClaim
      .mockResolvedValueOnce({ id: CLAIM_ID, status: 'submitted' })
      .mockImplementationOnce(async (_em, _scope, _id, options) => {
        expect(options).toEqual({ lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true })
        expect(mockEm.isInTransaction()).toBe(true)
        mockEm.events.push('claim:lock')
        return { id: CLAIM_ID, status: 'submitted' }
      })

    const response = await DELETE(deleteRequest())

    expect(response.status).toBe(200)
    expect(mockEm.events).toEqual([
      'tx:begin',
      'claim:lock',
      'attachment:forUpdate',
      `attachment:remove:${OLD_ATTACHMENT_ID}`,
      'tx:commit',
      'storage:delete:old',
    ])
    expect(mockDriver.delete).toHaveBeenCalledWith('privateAttachments', 'private/old-evidence.bin')
    expect(clearAttachmentThumbnailCache).toHaveBeenCalledWith('privateAttachments', OLD_ATTACHMENT_ID)
    expect(mockAfterSuccess).toHaveBeenCalledTimes(1)
  })

  it('returns 404 and rolls back DELETE when the owned claim disappears before lock', async () => {
    mockLoadPortalOwnedClaim
      .mockResolvedValueOnce({ id: CLAIM_ID, status: 'submitted' })
      .mockResolvedValueOnce(null)

    const response = await DELETE(deleteRequest())

    expect(response.status).toBe(404)
    expect(mockEm.rollback).toHaveBeenCalledTimes(1)
    expect(mockEm.commit).not.toHaveBeenCalled()
    expect(mockDriver.delete).not.toHaveBeenCalled()
    expect(mockAfterSuccess).not.toHaveBeenCalled()
  })

  it('rolls back PUT replacement and compensates new storage when claim transitions submitted -> in_review before lock', async () => {
    mockLoadPortalOwnedClaim
      .mockResolvedValueOnce({ id: CLAIM_ID, status: 'submitted' })
      .mockResolvedValueOnce({ id: CLAIM_ID, status: 'submitted' })
      .mockImplementationOnce(async (_em, _scope, _id, options) => {
        expect(options).toEqual({ lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true })
        expect(mockEm.isInTransaction()).toBe(true)
        mockEm.events.push('claim:lock')
        return { id: CLAIM_ID, status: 'in_review' }
      })

    const response = await PUT(replacementRequest())

    expect(response.status).toBe(400)
    expect(mockEm.rollback).toHaveBeenCalledTimes(1)
    expect(mockEm.commit).not.toHaveBeenCalled()
    expect(mockDriver.deletePendingUpload).toHaveBeenCalledWith('privateAttachments', 'private/new-evidence.bin')
    expect(mockQuotaService.release).toHaveBeenCalledWith('res-1', 'lease-1')
    expect(mockEm.referenceQuery.forUpdate).not.toHaveBeenCalled()
    expect(mockEm.remove).not.toHaveBeenCalled()
    expect(mockDriver.delete).not.toHaveBeenCalled()
    expect(clearAttachmentThumbnailCache).not.toHaveBeenCalled()
    expect(enqueuePurgedSectionSearchDelete).not.toHaveBeenCalled()
    expect(mockAfterSuccess).not.toHaveBeenCalled()
  })

  it('locks WarrantyClaim before Attachment on PUT replacement, swaps atomically, and cleans old storage post-commit', async () => {
    mockLoadPortalOwnedClaim
      .mockResolvedValueOnce({ id: CLAIM_ID, status: 'submitted' })
      .mockResolvedValueOnce({ id: CLAIM_ID, status: 'submitted' })
      .mockImplementationOnce(async (_em, _scope, _id, options) => {
        expect(options).toEqual({ lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true })
        expect(mockEm.isInTransaction()).toBe(true)
        mockEm.events.push('claim:lock')
        return { id: CLAIM_ID, status: 'submitted' }
      })

    const response = await PUT(replacementRequest())

    expect(response.status).toBe(200)
    expect(mockEm.events).toEqual([
      'tx:begin',
      'attachment:insert',
      'claim:lock',
      'attachment:forUpdate',
      `attachment:remove:${OLD_ATTACHMENT_ID}`,
      'tx:commit',
      'storage:delete:old',
    ])
    expect(purgeDocumentStructure).toHaveBeenCalledWith(
      mockEm,
      { attachmentId: OLD_ATTACHMENT_ID, tenantId: TENANT_ID, organizationId: ORG_ID },
      { flush: false },
    )
    expect(enqueuePurgedSectionSearchDelete).toHaveBeenCalledWith(
      { tenantId: TENANT_ID, organizationId: ORG_ID },
      ['sec-1'],
      expect.objectContaining({ resolve: expect.any(Function) }),
    )
    expect(mockDriver.delete).toHaveBeenCalledWith('privateAttachments', 'private/old-evidence.bin')
    expect(clearAttachmentThumbnailCache).toHaveBeenCalledWith('privateAttachments', OLD_ATTACHMENT_ID)
    expect(mockAfterSuccess).toHaveBeenCalledTimes(1)
  })

  it('returns 404, rolls back, and compensates uploaded bytes on PUT when old attachment was concurrently deleted', async () => {
    mockReferenceIds = []
    mockLoadPortalOwnedClaim
      .mockResolvedValueOnce({ id: CLAIM_ID, status: 'submitted' })
      .mockResolvedValueOnce({ id: CLAIM_ID, status: 'submitted' })
      .mockResolvedValueOnce({ id: CLAIM_ID, status: 'submitted' })

    const response = await PUT(replacementRequest())

    expect(response.status).toBe(404)
    expect(mockEm.rollback).toHaveBeenCalledTimes(1)
    expect(mockEm.commit).not.toHaveBeenCalled()
    expect(mockDriver.deletePendingUpload).toHaveBeenCalledWith('privateAttachments', 'private/new-evidence.bin')
    expect(mockQuotaService.release).toHaveBeenCalledWith('res-1', 'lease-1')
    expect(mockDriver.delete).not.toHaveBeenCalled()
    expect(clearAttachmentThumbnailCache).not.toHaveBeenCalled()
    expect(mockAfterSuccess).not.toHaveBeenCalled()
  })

  it.each([
    ['DELETE after a transfer', DELETE, deleteRequest, null],
    ['PUT after a transfer', PUT, replacementRequest, null],
    ['DELETE after a visibility change', DELETE, deleteRequest, { ...oldAttachment, storageMetadata: { tags: [] } }],
    ['PUT after a visibility change', PUT, replacementRequest, { ...oldAttachment, storageMetadata: { tags: [] } }],
  ] as const)('leaves locked evidence untouched on %s', async (_label, handler, makeRequest, refreshedAttachment) => {
    mockLoadPortalOwnedClaim.mockResolvedValue({ id: CLAIM_ID, status: 'submitted' })
    mockFindPortalAttachment.mockResolvedValueOnce(oldAttachment).mockResolvedValueOnce(refreshedAttachment)

    const response = await handler(makeRequest())

    expect(response.status).toBe(404)
    expect(mockFindPortalAttachment).toHaveBeenLastCalledWith(mockEm, expect.any(Function), {
      id: OLD_ATTACHMENT_ID,
      entityId: 'warranty_claims:warranty_claim',
      recordId: CLAIM_ID,
      partitionCode: oldAttachment.partitionCode,
      storagePath: oldAttachment.storagePath,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    }, { refresh: true }, { tenantId: TENANT_ID, organizationId: ORG_ID })
    expect(mockEm.referenceQuery.forUpdate).toHaveBeenCalledTimes(1)
    expect(mockEm.rollback).toHaveBeenCalledTimes(1)
    expect(mockEm.commit).not.toHaveBeenCalled()
    expect(mockEm.remove).not.toHaveBeenCalled()
    expect(mockDriver.delete).not.toHaveBeenCalled()
    expect(enqueuePurgedSectionSearchDelete).not.toHaveBeenCalled()
    expect(mockAfterSuccess).not.toHaveBeenCalled()
  })
})
