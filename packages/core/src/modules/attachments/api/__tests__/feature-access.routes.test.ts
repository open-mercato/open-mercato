/** @jest-environment node */

import sharp from 'sharp'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { GET as getFile } from '../file/[id]/route'
import { GET as getImage } from '../image/[id]/[[...slug]]/route'
import { registerAttachmentAccessResolvers } from '../../lib/access-registry'

jest.mock('@open-mercato/shared/lib/auth/server', () => ({ getAuthFromRequest: jest.fn() }))
jest.mock('@open-mercato/core/modules/attachments/lib/requestScope', () => ({
  resolveAttachmentRequestScope: jest.fn(async (_container: unknown, auth: { orgId?: string } | null) => ({
    denied: false, organizationId: auth?.orgId ?? null,
  })),
}))
jest.mock('@open-mercato/core/modules/attachments/data/entities', () => ({
  Attachment: class Attachment {}, AttachmentPartition: class AttachmentPartition {},
}))
jest.mock('@open-mercato/core/modules/attachments/lib/drivers', () => ({ StorageDriverFactory: class {} }))

const mockRead = jest.fn(async () => ({ buffer: Buffer.from('original image bytes') }))
const mockResolveDriver = jest.fn(async () => ({ read: mockRead }))
const mockReadThumbnail = jest.fn(async (): Promise<Buffer | null> => Buffer.from('cached image bytes'))
jest.mock('@open-mercato/core/modules/attachments/lib/thumbnailCache', () => ({
  buildThumbnailCacheKey: () => 'thumbnail',
  readThumbnailCache: (...args: unknown[]) => mockReadThumbnail(...args),
  writeThumbnailCache: jest.fn(async () => undefined),
}))

const mockAuth = { sub: 'reader', tenantId: 'tenant', orgId: 'org', roles: [] }
const mockAttachment = {
  id: '11111111-1111-4111-8111-111111111111', entityId: 'attachments:library', recordId: 'synthetic-owner',
  partitionCode: 'private', storagePath: 'synthetic.png', fileName: 'synthetic.png',
  mimeType: 'image/png', fileSize: 20, tenantId: 'tenant' as string | null, organizationId: 'org' as string | null,
}
const mockPartition = { code: 'private', isPublic: false }
const mockRbac = {
  loadAcl: jest.fn(async () => ({ isSuperAdmin: false, organizations: ['org'] })),
  getEffectiveFeatures: jest.fn(async () => ['attachments.view']),
}
function matchesAttachmentWhere(where: Record<string, unknown>, record: Record<string, unknown>): boolean {
  for (const [key, value] of Object.entries(where)) {
    if (key === '$or') {
      if (!Array.isArray(value) || !value.some((branch) => matchesAttachmentWhere(branch as Record<string, unknown>, record))) {
        return false
      }
      continue
    }
    if (record[key] !== value) return false
  }
  return true
}

const mockEm = {
  findOne: jest.fn(async (_entity: unknown, where: Record<string, unknown>) => {
    if (where.code === mockPartition.code) return mockPartition
    return matchesAttachmentWhere(where, mockAttachment) ? mockAttachment : null
  }),
}
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: (key: string) => key === 'rateLimiterService' ? { consume: async () => ({ allowed: true }) }
      : key === 'em' ? mockEm : key === 'storageDriverFactory'
      ? { resolveForPartition: mockResolveDriver } : key === 'rbacService' ? mockRbac : null,
  })),
}))

const paths = ['file', 'download', 'image'] as const
function readBytes(path: typeof paths[number]) {
  const url = path === 'image' ? `image/${mockAttachment.id}?width=20` : `file/${mockAttachment.id}${path === 'download' ? '?download=1' : ''}`
  const handler = path === 'image' ? getImage : getFile
  return handler(new Request(`http://localhost/api/attachments/${url}`) as Parameters<typeof handler>[0], {
    params: Promise.resolve({ id: mockAttachment.id }),
  })
}

beforeEach(() => {
  jest.clearAllMocks()
  jest.mocked(getAuthFromRequest).mockResolvedValue(mockAuth)
  mockAttachment.tenantId = 'tenant'
  mockAttachment.organizationId = 'org'
  mockPartition.isPublic = false
  mockRbac.loadAcl.mockResolvedValue({ isSuperAdmin: false, organizations: ['org'] })
  mockRbac.getEffectiveFeatures.mockResolvedValue(['attachments.view'])
  registerAttachmentAccessResolvers([])
})
afterEach(() => registerAttachmentAccessResolvers([]))

describe.each(paths)('private attachment %s bytes (#8760)', (path) => {
  it.each([{ features: [] }, { features: ['attachments.manage'] }])('denies insufficient live grants $features before bytes or cache lookup', async ({ features }) => {
    mockRbac.getEffectiveFeatures.mockResolvedValue(features)
    jest.mocked(getAuthFromRequest).mockResolvedValue({ ...mockAuth, features: ['*'] })
    const response = await readBytes(path)
    expect(response.status).toBe(403)
    expect(mockResolveDriver).not.toHaveBeenCalled()
    expect(mockRead).not.toHaveBeenCalled()
    expect(mockReadThumbnail).not.toHaveBeenCalled()
  })

  it.each(['attachments.view', 'attachments.*', '*'])('allows a live %s grant', async (grant) => {
    mockRbac.getEffectiveFeatures.mockResolvedValue([grant])
    const response = await readBytes(path)
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    expect(await response.text()).toBe(path === 'image' ? 'cached image bytes' : 'original image bytes')
  })

  it('retains cross-tenant lookup denial even with a wildcard grant', async () => {
    jest.mocked(getAuthFromRequest).mockResolvedValue({ ...mockAuth, tenantId: 'foreign' })
    mockRbac.getEffectiveFeatures.mockResolvedValue(['*'])
    expect((await readBytes(path)).status).toBe(404)
    expect(mockReadThumbnail).not.toHaveBeenCalled()
    expect(mockRead).not.toHaveBeenCalled()
  })

  it('retains owner denial even with a global feature grant', async () => {
    mockRbac.getEffectiveFeatures.mockResolvedValue(['*'])
    registerAttachmentAccessResolvers([{ moduleId: 'attachments', resolvers: [{
      id: 'attachments.synthetic-owner', targetPartition: '*', targetEntity: 'attachments:library',
      resolve: async () => ({ ok: false, status: 404, reason: 'owner_denied' }),
    }] }])
    expect((await readBytes(path)).status).toBe(404)
    expect(mockResolveDriver).not.toHaveBeenCalled()
    expect(mockReadThumbnail).not.toHaveBeenCalled()
  })

  it('preserves global public anonymous bytes without consulting RBAC', async () => {
    jest.mocked(getAuthFromRequest).mockResolvedValue(null)
    mockPartition.isPublic = true
    mockAttachment.tenantId = null
    mockAttachment.organizationId = null
    const response = await readBytes(path)
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toMatch(/^public,/)
    expect(mockRbac.loadAcl).not.toHaveBeenCalled()
  })

  it('allows authenticated non-superadmin reads of global public bytes without attachments.view', async () => {
    mockPartition.isPublic = true
    mockAttachment.tenantId = null
    mockAttachment.organizationId = null
    mockRbac.getEffectiveFeatures.mockResolvedValue([])
    const response = await readBytes(path)
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toMatch(/^public,/)
    expect(await response.text()).toBe(path === 'image' ? 'cached image bytes' : 'original image bytes')
    expect(mockRbac.loadAcl).not.toHaveBeenCalled()
    expect(mockRbac.getEffectiveFeatures).not.toHaveBeenCalled()
  })

  it('denies global private bytes to non-superadmin (global_private_attachment) before bytes or cache lookup', async () => {
    mockPartition.isPublic = false
    mockAttachment.tenantId = null
    mockAttachment.organizationId = null
    mockRbac.loadAcl.mockResolvedValue({ isSuperAdmin: false, organizations: ['org'] })
    mockRbac.getEffectiveFeatures.mockResolvedValue(['*'])
    const response = await readBytes(path)
    expect(response.status).toBe(403)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    expect(mockResolveDriver).not.toHaveBeenCalled()
    expect(mockRead).not.toHaveBeenCalled()
    expect(mockReadThumbnail).not.toHaveBeenCalled()
  })
})

it('prevents browser reuse of a newly generated private image', async () => {
  const source = await sharp({
    create: { width: 2, height: 2, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 1 } },
  }).png().toBuffer()
  mockReadThumbnail.mockResolvedValueOnce(null)
  mockRead.mockResolvedValueOnce({ buffer: source })
  const response = await readBytes('image')
  expect(response.status).toBe(200)
  expect(response.headers.get('cache-control')).toBe('private, no-store')
  expect((await response.arrayBuffer()).byteLength).toBeGreaterThan(0)
  expect(mockRead).toHaveBeenCalledTimes(1)
})
