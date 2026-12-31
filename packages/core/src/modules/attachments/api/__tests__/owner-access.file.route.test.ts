/** @jest-environment node */

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(async () => ({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1', roles: [] })),
}))
jest.mock('@open-mercato/core/modules/attachments/lib/requestScope', () => ({
  resolveAttachmentRequestScope: jest.fn(async () => ({ denied: false, organizationId: 'org-1' })),
}))
jest.mock('@open-mercato/core/modules/attachments/data/entities', () => ({
  Attachment: class Attachment {},
  AttachmentPartition: class AttachmentPartition {},
}))

const mockReadThumbnail = jest.fn(async () => Buffer.from('cached secret'))
jest.mock('@open-mercato/core/modules/attachments/lib/thumbnailCache', () => ({
  buildThumbnailCacheKey: () => 'thumb', readThumbnailCache: (...args: unknown[]) => mockReadThumbnail(...args), writeThumbnailCache: jest.fn(),
}))

const mockRead = jest.fn(async () => ({ buffer: Buffer.from('private document text') }))
const mockResolveDriver = jest.fn(async () => ({ read: mockRead }))
const mockAttachment = {
  id: '11111111-1111-4111-8111-111111111111', entityId: 'documents:document', recordId: 'document-1',
  partitionCode: 'privateAttachments', tenantId: 'tenant-1' as string | null, organizationId: 'org-1' as string | null,
  fileName: 'private.txt', mimeType: 'text/plain', fileSize: 21,
  storagePath: 'private.txt', storageMetadata: {} as Record<string, unknown>,
}
const mockPartition = {
  code: 'privateAttachments', isPublic: false,
  accessResolverRequirements: [] as { resolverId: string; targetEntity: string }[],
}
const mockEm = {
  findOne: jest.fn(async (_entity: unknown, where: Record<string, unknown>) => (
    where.id === mockAttachment.id ? mockAttachment : where.code === mockPartition.code ? mockPartition : null
  )),
}
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: (key: string) => key === 'rateLimiterService' ? { consume: async () => ({ allowed: true }) }
      : key === 'em' ? mockEm : key === 'storageDriverFactory' ? { resolveForPartition: mockResolveDriver } : key === 'rbacService' ? { loadAcl: async () => ({ isSuperAdmin: false, organizations: null }), getEffectiveFeatures: async () => ['documents.view', 'attachments.view'] } : null,
  })),
}))
jest.mock('@open-mercato/core/modules/attachments/lib/drivers', () => ({
  StorageDriverFactory: class {},
}))

import { GET } from '../file/[id]/route'
import { GET as GET_IMAGE } from '../image/[id]/[[...slug]]/route'
import { registerAttachmentAccessResolvers } from '../../lib/access-registry'

function requestFile() {
  return GET(
    new Request(`http://localhost/api/attachments/file/${mockAttachment.id}?download=1`) as Parameters<typeof GET>[0],
    { params: Promise.resolve({ id: mockAttachment.id }) },
  )
}

function requestImage() {
  return GET_IMAGE(
    new Request(`http://localhost/api/attachments/image/${mockAttachment.id}?width=200`) as Parameters<typeof GET_IMAGE>[0],
    { params: Promise.resolve({ id: mockAttachment.id }) },
  )
}

afterEach(() => { registerAttachmentAccessResolvers([]); jest.useRealTimers() })

describe('host file access with an unavailable owning-module resolver', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    registerAttachmentAccessResolvers([])
    mockPartition.accessResolverRequirements = []
    mockAttachment.mimeType = 'text/plain'
    mockAttachment.entityId = 'documents:document'
    mockAttachment.recordId = 'document-1'
    mockAttachment.storageMetadata = {}
  })

  it('denies a same-organization caller when a legacy partition has no stored Documents requirement', async () => {
    expect((await requestFile()).status).toBe(403)
    expect(mockResolveDriver).not.toHaveBeenCalled()
    expect(mockRead).not.toHaveBeenCalled()
  })

  it('denies a Messages assignment when its provider is unavailable on a legacy partition', async () => {
    mockAttachment.entityId = 'attachments:library'
    mockAttachment.storageMetadata = { assignments: [{ type: 'messages:message', id: 'message-1' }] }
    mockAttachment.mimeType = 'image/png'
    expect((await requestFile()).status).toBe(403)
    expect((await requestImage()).status).toBe(403)
    expect(mockResolveDriver).not.toHaveBeenCalled()
    expect(mockReadThumbnail).not.toHaveBeenCalled()
    expect(mockRead).not.toHaveBeenCalled()
  })

  it('preserves protection for a malformed legacy Documents assignment instead of dropping its owner', async () => {
    mockAttachment.entityId = 'sync_excel:upload'
    mockAttachment.storageMetadata = { assignments: { type: ' documents:document ', id: null } }
    expect((await requestFile()).status).toBe(403)
    expect(mockRead).not.toHaveBeenCalled()
  })

  it('keeps unrelated authorized owners accessible in the same shared private partition', async () => {
    mockPartition.accessResolverRequirements = [
      { resolverId: 'documents.document-attachments', targetEntity: 'documents:document' },
    ]
    mockAttachment.entityId = 'attachments:library'
    const response = await requestFile()
    expect(response.status).toBe(200)
    expect(await response.text()).toBe('private document text')
  })

  it('denies another module owner in the same shared private partition when caller lacks its feature', async () => {
    mockAttachment.entityId = 'sync_excel:upload'
    const response = await requestFile()
    expect(response.status).toBe(403)
    expect(mockRead).not.toHaveBeenCalled()
  })

  it('evaluates the Messages owner when its resolver is available without a stored requirement', async () => {
    mockAttachment.entityId = 'messages:message'
    mockAttachment.recordId = 'message-1'
    mockAttachment.mimeType = 'image/png'
    const resolve = jest.fn(async () => ({ ok: false as const, status: 404 as const, reason: 'message_not_found' }))
    registerAttachmentAccessResolvers([{ moduleId: 'messages', resolvers: [{
      id: 'messages.message-attachments', targetPartition: '*', targetEntity: 'messages:message', resolve,
    }] }])
    expect((await requestFile()).status).toBe(404)
    expect((await requestImage()).status).toBe(404)
    expect(resolve.mock.calls).toHaveLength(2)
    expect(mockResolveDriver).not.toHaveBeenCalled()
    expect(mockReadThumbnail).not.toHaveBeenCalled()
  })
})

it('rejects image access before checking the thumbnail cache or reading bytes', async () => {
  mockAttachment.entityId = 'documents:document'
  mockAttachment.storageMetadata = {}
  mockRead.mockClear()
  const response = await GET_IMAGE(new Request(`http://localhost/api/attachments/image/${mockAttachment.id}?width=200`) as Parameters<typeof GET_IMAGE>[0], {
    params: Promise.resolve({ id: mockAttachment.id }),
  })
  expect(response.status).toBe(403)
  expect(mockReadThumbnail).not.toHaveBeenCalled()
  expect(mockRead).not.toHaveBeenCalled()
})

it('never caches a protected successful byte response', async () => {
  registerAttachmentAccessResolvers([{ moduleId: 'documents', resolvers: [{
    id: 'documents.document-attachments', targetPartition: '*', targetEntity: 'documents:document', resolve: async () => ({ ok: true }),
  }] }])
  mockAttachment.entityId = 'documents:document'
  const response = await requestFile()
  expect(response.status).toBe(200)
  expect(response.headers.get('Cache-Control')).toBe('private, no-store')
})

it('returns a bounded 504 without storage access on a stalled owner resolver', async () => {
  jest.useFakeTimers()
  registerAttachmentAccessResolvers([{ moduleId: 'documents', resolvers: [{
    id: 'documents.document-attachments', targetPartition: '*', timeoutMs: 10, resolve: () => new Promise(() => undefined),
  }] }])
  mockAttachment.entityId = 'documents:document'
  mockRead.mockClear()
  const pending = requestFile()
  await jest.advanceTimersByTimeAsync(20)
  expect((await pending).status).toBe(504)
  expect(mockRead).not.toHaveBeenCalled()
})

describe.each(['scoped', 'global'])('protected public response caching for %s records', (scope) => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockPartition.isPublic = true
    mockAttachment.tenantId = scope === 'scoped' ? 'tenant-1' : null
    mockAttachment.organizationId = scope === 'scoped' ? 'org-1' : null
    mockAttachment.entityId = 'documents:document'
    mockAttachment.recordId = 'document-1'
    mockAttachment.storageMetadata = {}
    mockAttachment.mimeType = 'image/png'
    registerAttachmentAccessResolvers([{ moduleId: 'documents', resolvers: [{
      id: 'documents.document-attachments', targetPartition: '*', targetEntity: 'documents:document',
      resolve: async () => ({ ok: true }),
    }] }])
  })
  afterEach(() => {
    mockPartition.isPublic = false
    mockAttachment.tenantId = 'tenant-1'
    mockAttachment.organizationId = 'org-1'
    mockAttachment.mimeType = 'text/plain'
  })

  it('overrides public file caching after the owning policy allows', async () => {
    const response = await requestFile()
    expect(response.status).toBe(200)
    expect(response.headers.get('Cache-Control')).toBe('private, no-store')
    expect(await response.text()).toBe('private document text')
    expect(mockRead).toHaveBeenCalledTimes(1)
  })

  it('overrides public image caching even when the thumbnail cache is warm', async () => {
    const response = await GET_IMAGE(new Request(`http://localhost/api/attachments/image/${mockAttachment.id}?width=200`) as Parameters<typeof GET_IMAGE>[0], {
      params: Promise.resolve({ id: mockAttachment.id }),
    })
    expect(response.status).toBe(200)
    expect(response.headers.get('Cache-Control')).toBe('private, no-store')
    expect(await response.text()).toBe('cached secret')
    expect(mockReadThumbnail).toHaveBeenCalledTimes(1)
    expect(mockRead).not.toHaveBeenCalled()
  })
})
