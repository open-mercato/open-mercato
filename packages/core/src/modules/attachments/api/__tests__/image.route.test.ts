/** @jest-environment node */

const mockSharp = jest.fn()
jest.mock('sharp', () => ({
  __esModule: true,
  default: (...args: unknown[]) => mockSharp(...args),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(async () => ({ tenantId: 'tenant-1', orgId: 'org-1', roles: ['admin'] })),
}))

// Serving routes scope by the selected-organization (#3765), not raw auth.orgId.
// Default to the auth home org so existing assertions hold; override per test.
type AuthStub = { orgId?: string | null }
const mockResolveAttachmentRequestScope = jest.fn(
  async (_container: unknown, auth: AuthStub | null | undefined) => ({
    denied: false,
    organizationId: auth?.orgId ?? null,
  }),
)
jest.mock('@open-mercato/core/modules/attachments/lib/requestScope', () => ({
  resolveAttachmentRequestScope: (...args: unknown[]) => mockResolveAttachmentRequestScope(...args),
}))

jest.mock('@open-mercato/core/modules/attachments/data/entities', () => ({
  Attachment: class Attachment {},
  AttachmentPartition: class AttachmentPartition {},
}))

jest.mock('@open-mercato/core/modules/attachments/lib/storage', () => ({
  resolvePartitionRoot: jest.fn(() => '/tmp'),
  resolveAttachmentAbsolutePath: jest.fn(() => '/tmp/attachment'),
}))

jest.mock('@open-mercato/core/modules/attachments/lib/thumbnailCache', () => ({
  buildThumbnailCacheKey: jest.fn(() => 'w_100'),
  readThumbnailCache: jest.fn(async () => null),
  writeThumbnailCache: jest.fn(async () => undefined),
}))

const ATT_ID = '11111111-1111-4111-8111-111111111111'

const mockAttachment = {
  id: ATT_ID,
  mimeType: 'image/png',
  partitionCode: 'privateAttachments',
  storagePath: 'stored/image',
  storageDriver: 'local',
  tenantId: 'tenant-1' as string | null,
  organizationId: 'org-1' as string | null,
}

const mockPartition = {
  code: 'privateAttachments',
  isPublic: false,
}

const mockStorageRead = jest.fn(async () => ({
  buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
}))
const mockResolveForPartition = jest.fn(async () => ({ read: mockStorageRead }))
const mockResolveForAttachmentRecord = jest.fn()
let enableResolveForAttachmentRecord = false

jest.mock('@open-mercato/core/modules/attachments/lib/drivers', () => ({
  StorageDriverFactory: class {
    resolveForPartition(...args: unknown[]) {
      return mockResolveForPartition(...(args as []))
    }
    get resolveForAttachmentRecord() {
      return enableResolveForAttachmentRecord
        ? (...args: unknown[]) => mockResolveForAttachmentRecord(...args)
        : undefined
    }
  },
}))

const mockEm = {
  findOne: jest.fn(async (_entity: unknown, where: { id?: string; code?: string }) => {
    if (where.id === ATT_ID) return mockAttachment
    if (where.code === 'privateAttachments') return mockPartition
    return null
  }),
}

const mockRbacService = {
  loadAcl: jest.fn(async () => ({ isSuperAdmin: true, organizations: null as string[] | null })),
  getEffectiveFeatures: jest.fn(async () => ['attachments.view']),
}

function matchesWhere(where: Record<string, unknown>, record: Record<string, unknown>): boolean {
  for (const [key, value] of Object.entries(where)) {
    if (key === '$or') {
      if (!Array.isArray(value) || !value.some((branch) => matchesWhere(branch as Record<string, unknown>, record))) {
        return false
      }
      continue
    }
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const op = value as { $ne?: unknown; $in?: unknown[] }
      if ('$ne' in op) {
        if (record[key] === op.$ne) return false
        continue
      }
      if ('$in' in op && Array.isArray(op.$in)) {
        if (!op.$in.includes(record[key])) return false
        continue
      }
    }
    if (record[key] !== value) return false
  }
  return true
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: (key: string) => key === 'rateLimiterService'
      ? { consume: async () => ({ allowed: true }) }
      : key === 'em'
        ? mockEm
        : key === 'rbacService'
          ? mockRbacService
          : null,
  })),
}))

type ImageRoute = typeof import('../image/[id]/[[...slug]]/route')

function prepareValidImageRendering() {
  const transformer = {
    metadata: jest.fn(async () => ({ width: 1, height: 1, format: 'png' })),
    resize: jest.fn(),
    toBuffer: jest.fn(async () => Buffer.from('rendered-image')),
  }
  transformer.resize.mockReturnValue(transformer)
  mockSharp.mockReturnValue(transformer)
}

describe('attachments image route', () => {
  let GET: ImageRoute['GET']

  beforeAll(async () => {
    GET = (await import('../image/[id]/[[...slug]]/route')).GET
  })

  beforeEach(() => {
    jest.clearAllMocks()
    enableResolveForAttachmentRecord = false
    mockResolveForAttachmentRecord.mockResolvedValue({ read: mockStorageRead })
    mockRbacService.loadAcl.mockReset()
    mockRbacService.loadAcl.mockResolvedValue({ isSuperAdmin: true, organizations: null })
    mockRbacService.getEffectiveFeatures.mockReset()
    mockRbacService.getEffectiveFeatures.mockResolvedValue(['attachments.view'])
    mockResolveAttachmentRequestScope.mockImplementation(
      async (_container: unknown, auth: AuthStub | null | undefined) => ({
        denied: false,
        organizationId: auth?.orgId ?? null,
      }),
    )
  })

  it.each([
    { name: 'scoped public', tenantId: 'tenant-1', organizationId: 'org-1', isPublic: true, anonymous: false, expected: 'private, max-age=60' },
    { name: 'scoped private', tenantId: 'tenant-1', organizationId: 'org-1', isPublic: false, anonymous: false, expected: 'private, no-store' },
    { name: 'global public anonymous', tenantId: null, organizationId: null, isPublic: true, anonymous: true, expected: 'public, max-age=3600' },
    { name: 'global public authenticated', tenantId: null, organizationId: null, isPublic: true, anonymous: false, expected: 'public, max-age=3600' },
    { name: 'global private', tenantId: null, organizationId: null, isPublic: false, anonymous: false, expected: 'private, no-store' },
    { name: 'tenant-only public', tenantId: 'tenant-1', organizationId: null, isPublic: true, anonymous: false, expected: 'private, max-age=60' },
    { name: 'organization-only public', tenantId: null, organizationId: 'org-1', isPublic: true, anonymous: false, expected: 'private, max-age=60' },
  ])('sets safe caching for $name bytes', async ({ tenantId, organizationId, isPublic, anonymous, expected }) => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server') as { getAuthFromRequest: jest.Mock }
    getAuthFromRequest.mockResolvedValueOnce(anonymous ? null : { isSuperAdmin: true })
    mockEm.findOne
      .mockResolvedValueOnce({ ...mockAttachment, tenantId, organizationId })
      .mockResolvedValueOnce({ ...mockPartition, isPublic })
    prepareValidImageRendering()

    const response = await GET(
      new Request(`http://localhost/api/attachments/image/${ATT_ID}`) as Parameters<ImageRoute['GET']>[0],
      { params: Promise.resolve({ id: ATT_ID }) },
    )

    expect(response.status).toBe(200)
    expect(response.headers.get('Cache-Control')).toBe(expected)
    expect(await response.text()).toBe('rendered-image')
  })

  it.each(['not-a-uuid', '\0', '12345'])('returns 400 without querying the database for invalid attachment id %j (#13973)', async (invalidId) => {
    const response = await GET(
      new Request(`http://localhost/api/attachments/image/${encodeURIComponent(invalidId)}`) as Parameters<ImageRoute['GET']>[0],
      { params: Promise.resolve({ id: invalidId }) },
    )

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: 'Invalid attachment id' })
    expect(mockEm.findOne).not.toHaveBeenCalled()
    expect(mockStorageRead).not.toHaveBeenCalled()
    expect(mockSharp).not.toHaveBeenCalled()
  })

  it('keeps same-scope public bytes private', async () => {
    mockEm.findOne
      .mockResolvedValueOnce(mockAttachment)
      .mockResolvedValueOnce({ ...mockPartition, isPublic: true })
    prepareValidImageRendering()

    const response = await GET(
      new Request(`http://localhost/api/attachments/image/${ATT_ID}`) as Parameters<ImageRoute['GET']>[0],
      { params: Promise.resolve({ id: ATT_ID }) },
    )

    expect(response.status).toBe(200)
    expect(response.headers.get('Cache-Control')).toBe('private, max-age=60')
  })

  it.each([
    { name: 'anonymous scoped public', auth: null, tenantId: 'tenant-1', organizationId: 'org-1', isPublic: true, status: 401 },
    { name: 'anonymous global private', auth: null, tenantId: null, organizationId: null, isPublic: false, status: 401 },
    { name: 'wrong organization public', auth: { tenantId: 'tenant-1', orgId: 'other-org' }, tenantId: 'tenant-1', organizationId: 'org-1', isPublic: true, status: 403 },
    { name: 'wrong tenant public', auth: { tenantId: 'other-tenant', orgId: 'org-1' }, tenantId: 'tenant-1', organizationId: 'org-1', isPublic: true, status: 403 },
    { name: 'partial scope public', auth: { tenantId: 'tenant-1', orgId: 'org-1' }, tenantId: 'tenant-1', organizationId: null, isPublic: true, status: 403 },
  ])('denies $name before reading bytes', async ({ auth, tenantId, organizationId, isPublic, status }) => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server') as { getAuthFromRequest: jest.Mock }
    getAuthFromRequest.mockResolvedValueOnce(auth)
    mockEm.findOne
      .mockResolvedValueOnce({ ...mockAttachment, tenantId, organizationId })
      .mockResolvedValueOnce({ ...mockPartition, isPublic })

    const response = await GET(
      new Request(`http://localhost/api/attachments/image/${ATT_ID}`) as Parameters<ImageRoute['GET']>[0],
      { params: Promise.resolve({ id: ATT_ID }) },
    )

    expect(response.status).toBe(status)
    expect(response.headers.get('Cache-Control') ?? '').not.toContain('public')
    expect(mockResolveForPartition).not.toHaveBeenCalled()
    expect(mockStorageRead).not.toHaveBeenCalled()
  })

  it.each([
    { name: 'scoped public', tenantId: 'tenant-1', organizationId: 'org-1', expected: 'private, max-age=60' },
    { name: 'global public', tenantId: null, organizationId: null, expected: 'public, max-age=3600' },
  ])('uses the same policy for $name thumbnail cache hits', async ({ tenantId, organizationId, expected }) => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server') as { getAuthFromRequest: jest.Mock }
    const { readThumbnailCache } = await import('@open-mercato/core/modules/attachments/lib/thumbnailCache') as { readThumbnailCache: jest.Mock }
    getAuthFromRequest.mockResolvedValueOnce({ isSuperAdmin: true })
    mockEm.findOne
      .mockResolvedValueOnce({ ...mockAttachment, tenantId, organizationId })
      .mockResolvedValueOnce({ ...mockPartition, isPublic: true })
    readThumbnailCache.mockResolvedValueOnce(Buffer.from('cached-image'))

    const response = await GET(
      new Request(`http://localhost/api/attachments/image/${ATT_ID}?width=100`) as Parameters<ImageRoute['GET']>[0],
      { params: Promise.resolve({ id: ATT_ID }) },
    )

    expect(response.status).toBe(200)
    expect(response.headers.get('Cache-Control')).toBe(expected)
    expect(await response.text()).toBe('cached-image')
    expect(mockStorageRead).not.toHaveBeenCalled()
    expect(mockSharp).not.toHaveBeenCalled()
  })

  it('rejects anonymous scoped requests before reading the thumbnail cache', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server') as { getAuthFromRequest: jest.Mock }
    const { readThumbnailCache } = await import('@open-mercato/core/modules/attachments/lib/thumbnailCache') as { readThumbnailCache: jest.Mock }
    getAuthFromRequest.mockResolvedValueOnce(null)
    mockEm.findOne
      .mockResolvedValueOnce(mockAttachment)
      .mockResolvedValueOnce({ ...mockPartition, isPublic: true })

    const response = await GET(
      new Request(`http://localhost/api/attachments/image/${ATT_ID}?width=100`) as Parameters<ImageRoute['GET']>[0],
      { params: Promise.resolve({ id: ATT_ID }) },
    )

    expect(response.status).toBe(401)
    expect(readThumbnailCache).not.toHaveBeenCalled()
  })

  it('serves a same-scope private image', async () => {
    prepareValidImageRendering()

    const response = await GET(
      new Request(`http://localhost/api/attachments/image/${ATT_ID}`) as Parameters<ImageRoute['GET']>[0],
      { params: Promise.resolve({ id: ATT_ID }) },
    )

    expect(response.status).toBe(200)
    expect(mockEm.findOne.mock.calls[0][1]).toEqual({
      id: ATT_ID,
      $or: [
        { tenantId: 'tenant-1', organizationId: 'org-1' },
        { tenantId: null, organizationId: null },
      ],
    })
    expect(mockStorageRead).toHaveBeenCalledWith('privateAttachments', 'stored/image')
  })

  it('serves a global public attachment to an authenticated non-superadmin admin', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server') as { getAuthFromRequest: jest.Mock }
    getAuthFromRequest.mockResolvedValueOnce({
      tenantId: 'tenant-1',
      orgId: 'org-1',
      roles: ['admin'],
      isSuperAdmin: false,
    })
    mockRbacService.loadAcl.mockResolvedValue({ isSuperAdmin: false, organizations: ['org-1'] })
    const globalLogo = {
      ...mockAttachment,
      partitionCode: 'formLogos',
      tenantId: null,
      organizationId: null,
    }
    mockEm.findOne
      .mockImplementationOnce(async (_entity: unknown, where: Record<string, unknown>) =>
        matchesWhere(where, globalLogo) ? globalLogo : null,
      )
      .mockResolvedValueOnce({ code: 'formLogos', isPublic: true })
    prepareValidImageRendering()

    const response = await GET(
      new Request(`http://localhost/api/attachments/image/${ATT_ID}`) as Parameters<ImageRoute['GET']>[0],
      { params: Promise.resolve({ id: ATT_ID }) },
    )

    expect(response.status).toBe(200)
    expect(response.headers.get('Cache-Control')).toBe('public, max-age=3600')
    expect(await response.text()).toBe('rendered-image')
    expect(mockEm.findOne.mock.calls[0][1]).toEqual({
      id: ATT_ID,
      $or: [
        { tenantId: 'tenant-1', organizationId: 'org-1' },
        { tenantId: null, organizationId: null },
      ],
    })
    expect(mockRbacService.loadAcl).not.toHaveBeenCalled()
    expect(mockStorageRead).toHaveBeenCalledWith('formLogos', 'stored/image')
  })

  it.each([
    { name: 'cross-tenant public', tenantId: 'other-tenant', organizationId: 'org-1' },
    { name: 'cross-organization public', tenantId: 'tenant-1', organizationId: 'other-org' },
    { name: 'tenant-only partial-null public', tenantId: 'tenant-1', organizationId: null },
    { name: 'organization-only partial-null public', tenantId: null, organizationId: 'org-1' },
  ])('blocks $name attachments at the lookup filter for non-superadmins', async ({ tenantId, organizationId }) => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server') as { getAuthFromRequest: jest.Mock }
    const { readThumbnailCache } = await import('@open-mercato/core/modules/attachments/lib/thumbnailCache') as { readThumbnailCache: jest.Mock }
    getAuthFromRequest.mockResolvedValueOnce({
      tenantId: 'tenant-1',
      orgId: 'org-1',
      roles: ['admin'],
      isSuperAdmin: false,
    })
    const candidate = { ...mockAttachment, tenantId, organizationId }
    mockEm.findOne.mockImplementationOnce(async (_entity: unknown, where: Record<string, unknown>) =>
      matchesWhere(where, candidate) ? candidate : null,
    )

    const response = await GET(
      new Request(`http://localhost/api/attachments/image/${ATT_ID}?width=100`) as Parameters<ImageRoute['GET']>[0],
      { params: Promise.resolve({ id: ATT_ID }) },
    )

    expect(response.status).toBe(404)
    expect(mockResolveForPartition).not.toHaveBeenCalled()
    expect(mockStorageRead).not.toHaveBeenCalled()
    expect(readThumbnailCache).not.toHaveBeenCalled()
  })

  it('blocks a global private attachment for an authenticated non-superadmin before reading bytes or cache', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server') as { getAuthFromRequest: jest.Mock }
    const { readThumbnailCache } = await import('@open-mercato/core/modules/attachments/lib/thumbnailCache') as { readThumbnailCache: jest.Mock }
    getAuthFromRequest.mockResolvedValueOnce({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-1',
      roles: ['admin'],
      isSuperAdmin: false,
    })
    mockRbacService.loadAcl.mockResolvedValue({ isSuperAdmin: false, organizations: ['org-1'] })
    mockRbacService.getEffectiveFeatures.mockResolvedValueOnce(['*'])
    const globalPrivate = { ...mockAttachment, tenantId: null, organizationId: null }
    mockEm.findOne
      .mockImplementationOnce(async (_entity: unknown, where: Record<string, unknown>) =>
        matchesWhere(where, globalPrivate) ? globalPrivate : null,
      )
      .mockResolvedValueOnce({ ...mockPartition, isPublic: false })

    const response = await GET(
      new Request(`http://localhost/api/attachments/image/${ATT_ID}?width=100`) as Parameters<ImageRoute['GET']>[0],
      { params: Promise.resolve({ id: ATT_ID }) },
    )

    expect(response.status).toBe(403)
    expect(response.headers.get('Cache-Control')).toBe('private, no-store')
    expect(mockResolveForPartition).not.toHaveBeenCalled()
    expect(mockStorageRead).not.toHaveBeenCalled()
    expect(readThumbnailCache).not.toHaveBeenCalled()
  })

  it('scopes the lookup to the currently selected organization, not the uploader home org (#3765)', async () => {
    // A multi-org admin viewing a thumbnail stored under the selected org:
    // auth.orgId stays 'org-1' (home) but the request scope resolves the selected org.
    mockResolveAttachmentRequestScope.mockResolvedValueOnce({ denied: false, organizationId: 'selected-org' })
    mockEm.findOne.mockImplementationOnce(async () => null)

    const response = await GET(
      new Request(`http://localhost/api/attachments/image/${ATT_ID}`) as Parameters<ImageRoute['GET']>[0],
      { params: Promise.resolve({ id: ATT_ID }) },
    )

    expect(response.status).toBe(404)
    expect(mockEm.findOne.mock.calls[0][1]).toEqual({
      id: ATT_ID,
      $or: [
        { tenantId: 'tenant-1', organizationId: 'selected-org' },
        { tenantId: null, organizationId: null },
      ],
    })
  })

  it('keeps tenant and organization predicates for a spoofed superadmin role and never reaches storage', async () => {
    const { getAuthFromRequest } = await import(
      '@open-mercato/shared/lib/auth/server'
    ) as { getAuthFromRequest: jest.Mock }
    getAuthFromRequest.mockResolvedValueOnce({
      tenantId: 'other-tenant',
      orgId: 'other-org',
      roles: ['superadmin'],
      isSuperAdmin: false,
    })

    mockEm.findOne.mockImplementationOnce(async (_entity: unknown, where: Record<string, unknown>) =>
      matchesWhere(where, mockAttachment) ? mockAttachment : null,
    )

    const response = await GET(
      new Request(`http://localhost/api/attachments/image/${ATT_ID}`) as Parameters<ImageRoute['GET']>[0],
      { params: Promise.resolve({ id: ATT_ID }) },
    )

    expect(response.status).toBe(404)
    // Verify em.findOne was called WITH the caller's tenant scope — this is the defence-in-depth assertion
    expect(mockEm.findOne.mock.calls[0][1]).toEqual({
      id: ATT_ID,
      $or: [
        { tenantId: 'other-tenant', organizationId: 'other-org' },
        { tenantId: null, organizationId: null },
      ],
    })
    expect(mockResolveForPartition).not.toHaveBeenCalled()
    expect(mockStorageRead).not.toHaveBeenCalled()
  })

  it('preserves unscoped lookup and storage access for a canonical superadmin', async () => {
    const { getAuthFromRequest } = await import(
      '@open-mercato/shared/lib/auth/server'
    ) as { getAuthFromRequest: jest.Mock }
    getAuthFromRequest.mockResolvedValueOnce({
      tenantId: 'other-tenant',
      orgId: 'other-org',
      roles: [],
      isSuperAdmin: true,
    })
    prepareValidImageRendering()

    const response = await GET(
      new Request(`http://localhost/api/attachments/image/${ATT_ID}`) as Parameters<ImageRoute['GET']>[0],
      { params: Promise.resolve({ id: ATT_ID }) },
    )

    expect(response.status).toBe(200)
    expect(mockEm.findOne.mock.calls[0][1]).toEqual({ id: ATT_ID })
    expect(mockStorageRead).toHaveBeenCalledWith('privateAttachments', 'stored/image')
  })

  it('rejects spoofed image content before invoking sharp', async () => {
    mockStorageRead.mockResolvedValueOnce({ buffer: Buffer.from('RIFF0000WEBP', 'ascii') })

    const response = await GET(
      new Request(`http://localhost/api/attachments/image/${ATT_ID}?width=100`) as Parameters<ImageRoute['GET']>[0],
      { params: Promise.resolve({ id: ATT_ID }) },
    )

    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toEqual({
      error: 'Image MIME type does not match file content',
    })
    expect(mockSharp).not.toHaveBeenCalled()
  })

  it('maps StorageDriverError("object_not_found") and Azure BlobNotFound to 404 STORAGE_FILE_MISSING', async () => {
    const { StorageDriverError } = await import('@open-mercato/shared/lib/storage/storage-driver')
    mockStorageRead.mockRejectedValueOnce(new StorageDriverError('object_not_found', 'missing'))
    const r1 = await GET(
      new Request(`http://localhost/api/attachments/image/${ATT_ID}`) as Parameters<ImageRoute['GET']>[0],
      { params: Promise.resolve({ id: ATT_ID }) },
    )
    expect(r1.status).toBe(404)
    await expect(r1.json()).resolves.toEqual({ error: 'File not available', code: 'STORAGE_FILE_MISSING' })

    mockStorageRead.mockRejectedValueOnce(Object.assign(new Error('Blob missing'), { code: 'BlobNotFound' }))
    const r2 = await GET(
      new Request(`http://localhost/api/attachments/image/${ATT_ID}`) as Parameters<ImageRoute['GET']>[0],
      { params: Promise.resolve({ id: ATT_ID }) },
    )
    expect(r2.status).toBe(404)
    await expect(r2.json()).resolves.toEqual({ error: 'File not available', code: 'STORAGE_FILE_MISSING' })
  })

  it('uses resolveForAttachmentRecord when present on the factory', async () => {
    enableResolveForAttachmentRecord = true
    prepareValidImageRendering()
    const response = await GET(
      new Request(`http://localhost/api/attachments/image/${ATT_ID}`) as Parameters<ImageRoute['GET']>[0],
      { params: Promise.resolve({ id: ATT_ID }) },
    )
    expect(response.status).toBe(200)
    expect(mockResolveForAttachmentRecord).toHaveBeenCalledWith(
      { partitionCode: 'privateAttachments', storageDriver: 'local' },
      { tenantId: 'tenant-1', organizationId: 'org-1' },
    )
    expect(mockResolveForPartition).not.toHaveBeenCalled()
  })

  describe('cross-organization reads under All organizations (#14717)', () => {
    it('serves another organization public product image when All organizations is selected by a non-superadmin tenant admin', async () => {
      const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server') as { getAuthFromRequest: jest.Mock }
      getAuthFromRequest.mockResolvedValueOnce({
        sub: 'admin-1',
        tenantId: 'tenant-1',
        orgId: 'org-home',
        roles: ['admin'],
        isSuperAdmin: false,
      })
      mockResolveAttachmentRequestScope.mockResolvedValueOnce({
        denied: false,
        organizationId: 'org-home',
        organizationIds: null,
      })
      const orgBImage = {
        ...mockAttachment,
        entityId: 'catalog:catalog_product',
        partitionCode: 'productsMedia',
        tenantId: 'tenant-1',
        organizationId: 'org-other',
      }
      mockEm.findOne
        .mockImplementationOnce(async (_entity: unknown, where: Record<string, unknown>) =>
          matchesWhere(where, orgBImage) ? orgBImage : null,
        )
        .mockResolvedValueOnce({ code: 'productsMedia', isPublic: true })
      prepareValidImageRendering()

      const response = await GET(
        new Request(`http://localhost/api/attachments/image/${ATT_ID}/photo.png?width=360&height=360`) as Parameters<ImageRoute['GET']>[0],
        { params: Promise.resolve({ id: ATT_ID, slug: ['photo.png'] }) },
      )

      expect(response.status).toBe(200)
      expect(response.headers.get('Cache-Control')).toBe('private, max-age=60')
      expect(mockEm.findOne.mock.calls[0][1]).toEqual({
        id: ATT_ID,
        $or: [
          { tenantId: 'tenant-1', organizationId: { $ne: null } },
          { tenantId: null, organizationId: null },
        ],
      })
    })

    it('evaluates live RBAC in the attachment organization for private images under All organizations', async () => {
      const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server') as { getAuthFromRequest: jest.Mock }
      getAuthFromRequest.mockResolvedValueOnce({
        sub: 'admin-1',
        tenantId: 'tenant-1',
        orgId: 'org-home',
        roles: ['admin'],
        isSuperAdmin: false,
      })
      mockResolveAttachmentRequestScope.mockResolvedValueOnce({
        denied: false,
        organizationId: 'org-home',
        organizationIds: null,
      })
      mockRbacService.loadAcl.mockResolvedValueOnce({ isSuperAdmin: false, organizations: null })
      mockRbacService.getEffectiveFeatures.mockResolvedValueOnce(['attachments.view', 'catalog.products.view'])
      const orgBPrivateImage = {
        ...mockAttachment,
        entityId: 'catalog:catalog_product',
        partitionCode: 'privateAttachments',
        tenantId: 'tenant-1',
        organizationId: 'org-other',
      }
      mockEm.findOne
        .mockImplementationOnce(async (_entity: unknown, where: Record<string, unknown>) =>
          matchesWhere(where, orgBPrivateImage) ? orgBPrivateImage : null,
        )
        .mockResolvedValueOnce({ code: 'privateAttachments', isPublic: false })
      prepareValidImageRendering()

      const response = await GET(
        new Request(`http://localhost/api/attachments/image/${ATT_ID}`) as Parameters<ImageRoute['GET']>[0],
        { params: Promise.resolve({ id: ATT_ID }) },
      )

      expect(response.status).toBe(200)
      expect(response.headers.get('Cache-Control')).toBe('private, no-store')
      expect(mockRbacService.loadAcl).toHaveBeenCalledWith('admin-1', {
        tenantId: 'tenant-1',
        organizationId: 'org-other',
      })
    })

    it.each([
      { name: 'cross-tenant', tenantId: 'tenant-2', organizationId: 'org-other' },
      { name: 'partial-null tenant-only', tenantId: 'tenant-1', organizationId: null },
    ])('still blocks $name images under All organizations', async ({ tenantId, organizationId }) => {
      const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server') as { getAuthFromRequest: jest.Mock }
      getAuthFromRequest.mockResolvedValueOnce({
        sub: 'admin-1',
        tenantId: 'tenant-1',
        orgId: 'org-home',
        roles: ['admin'],
        isSuperAdmin: false,
      })
      mockResolveAttachmentRequestScope.mockResolvedValueOnce({
        denied: false,
        organizationId: 'org-home',
        organizationIds: null,
      })
      const candidate = { ...mockAttachment, partitionCode: 'productsMedia', tenantId, organizationId }
      mockEm.findOne.mockImplementationOnce(async (_entity: unknown, where: Record<string, unknown>) =>
        matchesWhere(where, candidate) ? candidate : null,
      )

      const response = await GET(
        new Request(`http://localhost/api/attachments/image/${ATT_ID}`) as Parameters<ImageRoute['GET']>[0],
        { params: Promise.resolve({ id: ATT_ID }) },
      )

      expect(response.status).toBe(404)
      expect(mockStorageRead).not.toHaveBeenCalled()
    })

    it('blocks images from organizations outside a bounded multi-org scope', async () => {
      const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server') as { getAuthFromRequest: jest.Mock }
      getAuthFromRequest.mockResolvedValueOnce({
        sub: 'scoped-1',
        tenantId: 'tenant-1',
        orgId: 'org-a',
        roles: ['editor'],
        isSuperAdmin: false,
      })
      mockResolveAttachmentRequestScope.mockResolvedValueOnce({
        denied: false,
        organizationId: 'org-a',
        organizationIds: ['org-a', 'org-b'],
      })
      const foreignOrgImage = {
        ...mockAttachment,
        partitionCode: 'productsMedia',
        tenantId: 'tenant-1',
        organizationId: 'org-c',
      }
      mockEm.findOne.mockImplementationOnce(async (_entity: unknown, where: Record<string, unknown>) =>
        matchesWhere(where, foreignOrgImage) ? foreignOrgImage : null,
      )

      const response = await GET(
        new Request(`http://localhost/api/attachments/image/${ATT_ID}`) as Parameters<ImageRoute['GET']>[0],
        { params: Promise.resolve({ id: ATT_ID }) },
      )

      expect(response.status).toBe(404)
      expect(mockStorageRead).not.toHaveBeenCalled()
    })

    it('restricts a tenantless non-superadmin caller to global attachments only', async () => {
      const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server') as { getAuthFromRequest: jest.Mock }
      getAuthFromRequest.mockResolvedValueOnce({
        sub: 'no-tenant-user',
        tenantId: null,
        orgId: null,
        roles: ['admin'],
        isSuperAdmin: false,
      })
      mockResolveAttachmentRequestScope.mockResolvedValueOnce({
        denied: false,
        organizationId: null,
        organizationIds: null,
      })
      mockEm.findOne.mockImplementationOnce(async (_entity: unknown, where: Record<string, unknown>) =>
        matchesWhere(where, mockAttachment) ? mockAttachment : null,
      )

      const response = await GET(
        new Request(`http://localhost/api/attachments/image/${ATT_ID}`) as Parameters<ImageRoute['GET']>[0],
        { params: Promise.resolve({ id: ATT_ID }) },
      )

      expect(response.status).toBe(404)
      expect(mockEm.findOne.mock.calls[0][1]).toEqual({
        id: ATT_ID,
        tenantId: null,
        organizationId: null,
      })
      expect(mockStorageRead).not.toHaveBeenCalled()
    })
  })
})
