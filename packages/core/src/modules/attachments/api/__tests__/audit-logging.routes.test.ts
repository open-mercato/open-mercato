/** @jest-environment node */

import type { NextRequest } from 'next/server'
import { CommandBus } from '@open-mercato/shared/lib/commands'
import { flushPendingCrudAccessLogs } from '@open-mercato/shared/lib/crud/factory'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const ATT_ID = '44444444-4444-4444-8444-444444444444'
const COMPANY_ID = '55555555-5555-4555-8555-555555555555'

const defaultAuth = () => ({
  sub: USER_ID,
  tenantId: TENANT_ID,
  orgId: ORG_ID,
  roles: ['admin'],
  isSuperAdmin: false,
})
const mockGetAuthFromRequest = jest.fn<any, any[]>(defaultAuth)

jest.mock('#generated/entities.ids.generated', () => ({
  E: { attachments: { attachment: 'attachments:attachment' } },
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => mockGetAuthFromRequest(...args),
}))

jest.mock('@open-mercato/core/modules/attachments/lib/requestScope', () => ({
  resolveAttachmentRequestScope: jest.fn(async (_container: unknown, auth: { orgId?: string | null } | null) => ({
    denied: false,
    organizationId: auth?.orgId ?? null,
  })),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveAuthorizedOrganizationIdForRequest: jest.fn(async ({ auth }: { auth: { orgId?: string | null } }) => auth.orgId ?? null),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    t: (_key: string, fallback?: string) => fallback ?? _key,
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

jest.mock('@open-mercato/core/modules/attachments/data/entities', () => ({
  Attachment: class Attachment {},
  AttachmentPartition: class AttachmentPartition {},
}))

jest.mock('@open-mercato/core/modules/attachments/lib/partitions', () => ({
  ...jest.requireActual('@open-mercato/core/modules/attachments/lib/partitions'),
  ensureDefaultPartitions: jest.fn(async () => undefined),
}))

jest.mock('@open-mercato/core/modules/attachments/lib/assignmentDetails', () => ({
  resolveAssignmentEnrichments: jest.fn(async () => new Map()),
  applyAssignmentEnrichments: jest.fn((assignments: unknown) => assignments),
}))

jest.mock('@open-mercato/shared/lib/crud/custom-fields', () => ({
  splitCustomFieldPayload: jest.requireActual('@open-mercato/shared/lib/crud/custom-fields').splitCustomFieldPayload,
  loadCustomFieldValues: jest.fn(async () => ({})),
}))

jest.mock('@open-mercato/core/modules/attachments/lib/documentStructure/purge', () => ({
  purgeDocumentStructure: jest.fn(async () => ({ extractionCount: 0, sectionCount: 0, indexedSectionIds: [] })),
  enqueuePurgedSectionSearchDelete: jest.fn(async () => undefined),
}))

jest.mock('@open-mercato/core/modules/attachments/lib/thumbnailCache', () => ({
  clearAttachmentThumbnailCache: jest.fn(async () => undefined),
  buildThumbnailCacheKey: jest.fn(() => null),
  readThumbnailCache: jest.fn(async () => null),
  writeThumbnailCache: jest.fn(async () => undefined),
}))

jest.mock('@open-mercato/core/modules/attachments/lib/imageRendition', () => ({
  renderImageRendition: jest.fn(async () => ({ ok: true, buffer: Buffer.from('img-bytes') })),
}))

jest.mock('@open-mercato/core/modules/attachments/lib/textExtraction', () => ({
  extractAttachmentContent: jest.fn(async () => null),
}))

jest.mock('@open-mercato/core/modules/attachments/lib/ocrQueue', () => ({
  requestOcrProcessing: jest.fn(async () => undefined),
}))

jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({
  runRouteMutationGuards: jest.fn(async () => ({ ok: true, runAfterSuccess: async () => undefined })),
}))

const mockAccessLogMany = jest.fn(async () => 1)
const mockAccessLogSingle = jest.fn(async () => null)
const mockActionLogCreate = jest.fn(async (entry: Record<string, unknown>) => ({ id: 'log-1', ...entry }))
const mockMarkOrmEntityChange = jest.fn()
const mockFlushOrmEntityChanges = jest.fn(async () => undefined)
const mockSetCustomFields = jest.fn(async () => undefined)

const mockStorageRead = jest.fn(async () => ({ buffer: Buffer.from('file-content') }))
const mockStorageStore = jest.fn(async () => ({ storagePath: 'stored/file.txt' }))
const mockStorageDelete = jest.fn(async () => undefined)
const mockStorageDriver = {
  key: 'local',
  read: mockStorageRead,
  store: mockStorageStore,
  delete: mockStorageDelete,
  toLocalPath: jest.fn(async () => ({ filePath: '/tmp/file.txt', cleanup: async () => undefined })),
}

const privatePartition = {
  id: 'p-private',
  code: 'privateAttachments',
  title: 'Private',
  isPublic: false,
  storageDriver: 'local',
  requiresOcr: false,
}

const publicPartition = {
  id: 'p-public',
  code: 'productsMedia',
  title: 'Public',
  isPublic: true,
  storageDriver: 'local',
  requiresOcr: false,
}

let currentAttachment: Record<string, any>
let currentPartition: Record<string, any>

function buildKysely() {
  const chain: any = {
    select: jest.fn(() => chain),
    where: jest.fn(() => chain),
    orderBy: jest.fn(() => chain),
    forUpdate: jest.fn(() => chain),
    executeTakeFirst: jest.fn(async () => ({ total_size: 0 })),
    execute: jest.fn(async () => [{ id: currentAttachment.id }]),
  }
  return { selectFrom: jest.fn(() => chain) }
}

const mockLibraryQb: any = {
  where: jest.fn(() => mockLibraryQb),
  andWhere: jest.fn(() => mockLibraryQb),
  orderBy: jest.fn(() => mockLibraryQb),
  limit: jest.fn(() => mockLibraryQb),
  offset: jest.fn(() => mockLibraryQb),
  clone: jest.fn(() => mockLibraryQb),
  getResultList: jest.fn(async () => [currentAttachment]),
}

const mockEm: any = {
  findOne: jest.fn(async (entity: { name?: string }) => {
    if (entity?.name === 'AttachmentPartition') return currentPartition
    if (entity?.name === 'Attachment') return currentAttachment
    return null
  }),
  find: jest.fn(async (entity: { name?: string }) => {
    if (entity?.name === 'AttachmentPartition') return [currentPartition]
    return [currentAttachment]
  }),
  count: jest.fn(async () => 1),
  create: jest.fn((_cls: unknown, data: Record<string, unknown>) => ({ ...data })),
  persist: jest.fn(() => mockEm),
  remove: jest.fn(() => mockEm),
  flush: jest.fn(async () => undefined),
  createQueryBuilder: jest.fn(() => mockLibraryQb),
  getKysely: jest.fn(() => buildKysely()),
  transactional: jest.fn(async (work: (tx: any) => Promise<unknown>) => work(mockEm)),
}

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(async (_em: unknown, entity: { name?: string }) => {
    if (entity?.name === 'AttachmentPartition') return currentPartition
    return currentAttachment
  }),
  findWithDecryption: jest.fn(async () => [currentAttachment]),
}))

const mockRbacService = {
  loadAcl: jest.fn(async () => ({
    isSuperAdmin: false,
    organizations: [ORG_ID],
    features: ['attachments.view', 'attachments.manage', 'example.todos.view', 'example.todos.manage'],
  })),
  getEffectiveFeatures: jest.fn(async () => [
    'attachments.view',
    'attachments.manage',
    'example.todos.view',
    'example.todos.manage',
  ]),
  userHasAllFeatures: jest.fn(async () => true),
}

const commandBus = new CommandBus()

const mockContainer = {
  hasRegistration: (key: string) =>
    ['em', 'dataEngine', 'rbacService', 'storageDriverFactory', 'accessLogService', 'actionLogService', 'commandBus'].includes(key),
  resolve: (key: string) => {
    switch (key) {
      case 'em': return mockEm
      case 'dataEngine': return {
        markOrmEntityChange: mockMarkOrmEntityChange,
        flushOrmEntityChanges: mockFlushOrmEntityChanges,
        setCustomFields: mockSetCustomFields,
      }
      case 'rbacService': return mockRbacService
      case 'rateLimiterService': return {
        trustProxyDepth: 0,
        consume: jest.fn(async () => ({ allowed: true, remainingPoints: 100, msBeforeNext: 0, consumedPoints: 1 })),
      }
      case 'storageDriverFactory': return {
        resolveForPartition: jest.fn(async () => mockStorageDriver),
        resolveForAttachmentRecord: jest.fn(async () => mockStorageDriver),
      }
      case 'accessLogService': return {
        log: mockAccessLogSingle,
        logMany: mockAccessLogMany,
      }
      case 'actionLogService': return {
        log: mockActionLogCreate,
      }
      case 'commandBus': return commandBus
      default: return null
    }
  },
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => mockContainer),
}))

import { GET as listRecordAttachments, POST as uploadAttachment, DELETE as deleteRecordAttachment } from '../route'
import { GET as listLibraryAttachments } from '../library/route'
import { GET as getLibraryAttachment, PATCH as updateLibraryAttachment, DELETE as deleteLibraryAttachment } from '../library/[id]/route'
import { GET as downloadFile } from '../file/[id]/route'
import { GET as readImage } from '../image/[id]/[[...slug]]/route'
import { POST as transferAttachments } from '../transfer/route'

describe('attachments audit and access logging', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockGetAuthFromRequest.mockImplementation(defaultAuth)
    mockRbacService.loadAcl.mockResolvedValue({
      isSuperAdmin: false,
      organizations: [ORG_ID],
      features: ['attachments.view', 'attachments.manage', 'example.todos.view', 'example.todos.manage'],
    })
    currentPartition = { ...privatePartition }
    currentAttachment = {
      id: ATT_ID,
      entityId: 'example:todo',
      recordId: COMPANY_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      partitionCode: 'privateAttachments',
      fileName: 'report.txt',
      mimeType: 'text/plain',
      fileSize: 12,
      storageDriver: 'local',
      storagePath: 'stored/report.txt',
      url: `/api/attachments/file/${ATT_ID}`,
      content: null,
      storageMetadata: { tags: ['initial'], assignments: [{ type: 'example:todo', id: COMPANY_ID }] },
      createdAt: new Date('2026-12-01T00:00:00Z'),
    }
  })

  describe('read access logs', () => {
    it('logs access for authenticated file downloads and skips anonymous public downloads', async () => {
      const response = await downloadFile(
        new Request(`http://localhost/api/attachments/file/${ATT_ID}?download=1`) as NextRequest,
        { params: Promise.resolve({ id: ATT_ID }) },
      )
      await flushPendingCrudAccessLogs()

      expect(response.status).toBe(200)
      expect(mockAccessLogMany).toHaveBeenCalledTimes(1)
      expect(mockAccessLogMany).toHaveBeenCalledWith([
        expect.objectContaining({
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          actorUserId: USER_ID,
          resourceKind: 'attachments.attachment',
          resourceId: ATT_ID,
          accessType: 'read:item',
        }),
      ])

      mockAccessLogMany.mockClear()
      mockGetAuthFromRequest.mockResolvedValueOnce(null)
      currentPartition = { ...publicPartition }
      currentAttachment = {
        ...currentAttachment,
        partitionCode: 'productsMedia',
        tenantId: null,
        organizationId: null,
      }
      const publicResponse = await downloadFile(
        new Request(`http://localhost/api/attachments/file/${ATT_ID}`) as NextRequest,
        { params: Promise.resolve({ id: ATT_ID }) },
      )
      await flushPendingCrudAccessLogs()

      expect(publicResponse.status).toBe(200)
      expect(mockAccessLogMany).not.toHaveBeenCalled()
    })

    it('logs access for detail, library list, and record attachment list handlers', async () => {
      const detailRes = await getLibraryAttachment(
        new Request(`http://localhost/api/attachments/library/${ATT_ID}`) as NextRequest,
        { params: Promise.resolve({ id: ATT_ID }) },
      )
      await flushPendingCrudAccessLogs()
      expect(detailRes.status).toBe(200)
      expect(mockAccessLogMany).toHaveBeenLastCalledWith([
        expect.objectContaining({
          resourceKind: 'attachments.attachment',
          resourceId: ATT_ID,
          accessType: 'read:item',
          actorUserId: USER_ID,
        }),
      ])

      const libRes = await listLibraryAttachments(new Request('http://localhost/api/attachments/library'))
      await flushPendingCrudAccessLogs()
      expect(libRes.status).toBe(200)
      expect(mockAccessLogMany).toHaveBeenLastCalledWith([
        expect.objectContaining({
          resourceKind: 'attachments.attachment',
          resourceId: ATT_ID,
          accessType: 'read:list',
          actorUserId: USER_ID,
        }),
      ])

      const recRes = await listRecordAttachments(
        new Request(`http://localhost/api/attachments?entityId=example:todo&recordId=${COMPANY_ID}`),
      )
      await flushPendingCrudAccessLogs()
      expect(recRes.status).toBe(200)
      expect(mockAccessLogMany).toHaveBeenLastCalledWith([
        expect.objectContaining({
          resourceKind: 'attachments.attachment',
          resourceId: ATT_ID,
          accessType: 'read:list',
          actorUserId: USER_ID,
        }),
      ])
    })

    it('skips access logs for resized image thumbnails while logging unresized private image reads', async () => {
      currentAttachment.mimeType = 'image/png'
      currentAttachment.fileName = 'scan.png'

      const thumbRes = await readImage(
        new Request(`http://localhost/api/attachments/image/${ATT_ID}?width=200&height=200`) as NextRequest,
        { params: Promise.resolve({ id: ATT_ID }) },
      )
      await flushPendingCrudAccessLogs()
      expect(thumbRes.status).toBe(200)
      expect(mockAccessLogMany).not.toHaveBeenCalled()

      const fullRes = await readImage(
        new Request(`http://localhost/api/attachments/image/${ATT_ID}`) as NextRequest,
        { params: Promise.resolve({ id: ATT_ID }) },
      )
      await flushPendingCrudAccessLogs()
      expect(fullRes.status).toBe(200)
      expect(mockAccessLogMany).toHaveBeenCalledTimes(1)
      expect(mockAccessLogMany).toHaveBeenCalledWith([
        expect.objectContaining({
          resourceKind: 'attachments.attachment',
          resourceId: ATT_ID,
          accessType: 'read:item',
          actorUserId: USER_ID,
        }),
      ])
    })
  })

  describe('write action logs via CommandBus', () => {
    it('logs create action and emits CRUD side effect exactly once on upload', async () => {
      const form = new FormData()
      form.set('entityId', 'example:todo')
      form.set('recordId', COMPANY_ID)
      form.set('tags', JSON.stringify(['audit']))
      form.set('file', new File(['hello'], 'notes.txt', { type: 'text/plain' }))

      const res = await uploadAttachment(new Request('http://localhost/api/attachments', { method: 'POST', body: form }))
      expect(res.status).toBe(200)
      const body = await res.json() as { ok: boolean; item: { id: string } }
      expect(body.ok).toBe(true)

      expect(mockActionLogCreate).toHaveBeenCalledTimes(1)
      expect(mockActionLogCreate).toHaveBeenCalledWith(expect.objectContaining({
        commandId: 'attachments.attachment.create',
        resourceKind: 'attachments.attachment',
        resourceId: body.item.id,
        parentResourceKind: 'example:todo',
        parentResourceId: COMPANY_ID,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        actorUserId: USER_ID,
      }))
      expect(mockActionLogCreate.mock.calls[0][0].undoToken).toBeUndefined()
      expect(mockActionLogCreate.mock.calls[0][0].commandPayload).toBeUndefined()
      expect(mockMarkOrmEntityChange).toHaveBeenCalledTimes(1)
      expect(mockFlushOrmEntityChanges).toHaveBeenCalledTimes(1)
    })

    it('logs update action with tag diff and emits CRUD side effect exactly once on PATCH', async () => {
      const res = await updateLibraryAttachment(
        new Request(`http://localhost/api/attachments/library/${ATT_ID}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ tags: ['updated-tag'] }),
        }) as NextRequest,
        { params: Promise.resolve({ id: ATT_ID }) },
      )
      expect(res.status).toBe(200)

      expect(mockActionLogCreate).toHaveBeenCalledTimes(1)
      expect(mockActionLogCreate).toHaveBeenCalledWith(expect.objectContaining({
        commandId: 'attachments.attachment.update',
        resourceKind: 'attachments.attachment',
        resourceId: ATT_ID,
        parentResourceKind: 'example:todo',
        parentResourceId: COMPANY_ID,
        changes: { tags: { from: ['initial'], to: ['updated-tag'] } },
      }))
      expect(mockMarkOrmEntityChange).toHaveBeenCalledTimes(1)
      expect(mockFlushOrmEntityChanges).toHaveBeenCalledTimes(1)
    })

    it('logs delete action and emits CRUD side effect once for both DELETE endpoints', async () => {
      const recordDeleteRes = await deleteRecordAttachment(
        new Request(`http://localhost/api/attachments?id=${ATT_ID}`, { method: 'DELETE' }),
      )
      expect(recordDeleteRes.status).toBe(200)
      expect(mockActionLogCreate).toHaveBeenCalledTimes(1)
      expect(mockActionLogCreate).toHaveBeenLastCalledWith(expect.objectContaining({
        commandId: 'attachments.attachment.delete',
        resourceKind: 'attachments.attachment',
        resourceId: ATT_ID,
        parentResourceKind: 'example:todo',
        parentResourceId: COMPANY_ID,
      }))
      expect(mockMarkOrmEntityChange).toHaveBeenCalledTimes(1)
      expect(mockFlushOrmEntityChanges).toHaveBeenCalledTimes(1)

      mockActionLogCreate.mockClear()
      mockMarkOrmEntityChange.mockClear()
      mockFlushOrmEntityChanges.mockClear()

      const libDeleteRes = await deleteLibraryAttachment(
        new Request(`http://localhost/api/attachments/library/${ATT_ID}`, { method: 'DELETE' }) as NextRequest,
        { params: Promise.resolve({ id: ATT_ID }) },
      )
      expect(libDeleteRes.status).toBe(200)
      expect(mockActionLogCreate).toHaveBeenCalledTimes(1)
      expect(mockActionLogCreate).toHaveBeenLastCalledWith(expect.objectContaining({
        commandId: 'attachments.attachment.delete',
        resourceKind: 'attachments.attachment',
        resourceId: ATT_ID,
        parentResourceKind: 'example:todo',
        parentResourceId: COMPANY_ID,
      }))
      expect(mockMarkOrmEntityChange).toHaveBeenCalledTimes(1)
      expect(mockFlushOrmEntityChanges).toHaveBeenCalledTimes(1)
    })

    it('records the selected organization (not the home organization) on action and access logs when selected org differs from home org', async () => {
      const homeOrgId = '99999999-9999-4999-8999-999999999999'
      const selectedOrgId = '88888888-8888-4888-8888-888888888888'
      mockRbacService.loadAcl.mockResolvedValue({
        isSuperAdmin: false,
        organizations: [homeOrgId, selectedOrgId],
        features: ['attachments.view', 'attachments.manage', 'example.todos.view', 'example.todos.manage'],
      })
      mockGetAuthFromRequest.mockImplementation(() => ({
        sub: USER_ID,
        tenantId: TENANT_ID,
        orgId: homeOrgId,
        roles: ['admin'],
        isSuperAdmin: false,
      }))
      const { resolveAttachmentRequestScope } = await import('@open-mercato/core/modules/attachments/lib/requestScope') as {
        resolveAttachmentRequestScope: jest.Mock
      }
      resolveAttachmentRequestScope.mockResolvedValueOnce({ denied: false, organizationId: selectedOrgId })
      resolveAttachmentRequestScope.mockResolvedValueOnce({ denied: false, organizationId: selectedOrgId })
      currentAttachment = { ...currentAttachment, organizationId: selectedOrgId }

      const form = new FormData()
      form.set('entityId', 'example:todo')
      form.set('recordId', COMPANY_ID)
      form.set('file', new File(['hello'], 'multi-org.txt', { type: 'text/plain' }))
      const uploadRes = await uploadAttachment(new Request('http://localhost/api/attachments', { method: 'POST', body: form }))
      expect(uploadRes.status).toBe(200)
      expect(mockActionLogCreate).toHaveBeenCalledWith(expect.objectContaining({
        commandId: 'attachments.attachment.create',
        organizationId: selectedOrgId,
      }))

      const downloadRes = await downloadFile(
        new Request(`http://localhost/api/attachments/file/${ATT_ID}?download=1`) as NextRequest,
        { params: Promise.resolve({ id: ATT_ID }) },
      )
      await flushPendingCrudAccessLogs()
      expect(downloadRes.status).toBe(200)
      expect(mockAccessLogMany).toHaveBeenCalledWith([
        expect.objectContaining({
          resourceKind: 'attachments.attachment',
          resourceId: ATT_ID,
          organizationId: selectedOrgId,
        }),
      ])
    })

    it('logs transfer action via CommandBus without emitting CRUD side effects', async () => {
      const destinationId = '66666666-6666-4666-8666-666666666666'
      const res = await transferAttachments(
        new Request('http://localhost/api/attachments/transfer', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            entityId: 'example:todo',
            attachmentIds: [ATT_ID],
            fromRecordId: COMPANY_ID,
            toRecordId: destinationId,
          }),
        }),
      )
      expect(res.status).toBe(200)
      expect(mockActionLogCreate).toHaveBeenCalledTimes(1)
      expect(mockActionLogCreate).toHaveBeenCalledWith(expect.objectContaining({
        commandId: 'attachments.attachment.transfer',
        resourceKind: 'attachments.attachment',
        resourceId: ATT_ID,
        parentResourceKind: 'example:todo',
        parentResourceId: destinationId,
      }))
      expect(mockMarkOrmEntityChange).not.toHaveBeenCalled()
    })
  })
})
