/** @jest-environment node */

import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'

const mockSharp = jest.fn()
jest.mock('sharp', () => ({
  __esModule: true,
  default: (...args: unknown[]) => mockSharp(...args),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(async () => null),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => {
  const { createTranslator } = jest.requireActual('@open-mercato/shared/lib/i18n/translate')
  const polishDictionary = jest.requireActual('../../i18n/pl.json')
  return {
    resolveTranslations: jest.fn(async () => ({ t: createTranslator(polishDictionary) })),
  }
})

jest.mock('@open-mercato/core/modules/attachments/lib/requestScope', () => ({
  resolveAttachmentRequestScope: jest.fn(async () => ({ denied: false, organizationId: null })),
}))

jest.mock('@open-mercato/core/modules/attachments/data/entities', () => ({
  Attachment: class Attachment {},
  AttachmentPartition: class AttachmentPartition {},
}))

const ATT_LOGO_ID = '11111111-1111-4111-8111-111111111111'
const GLOBAL_LOGO_ID = '22222222-2222-4222-8222-222222222222'

const scopedLogo = {
  id: ATT_LOGO_ID,
  mimeType: 'image/png',
  partitionCode: 'privateAttachments',
  storagePath: 'stored/logo.png',
  storageDriver: 'local',
  tenantId: 'tenant-1',
  organizationId: 'org-1',
}

let partitionIsPublic = false

const mockEm = {
  findOne: jest.fn(async (_entity: unknown, where: { id?: string; code?: string }) => {
    if (where.id === ATT_LOGO_ID) return scopedLogo
    if (where.id === GLOBAL_LOGO_ID) {
      return { ...scopedLogo, id: where.id, tenantId: null, organizationId: null }
    }
    if (where.code) return { code: where.code, isPublic: partitionIsPublic }
    return null
  }),
}

const mockStorageDriverFactory = {
  resolveForPartition: jest.fn(async () => ({
    read: async () => ({ buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) }),
  })),
}

const mockRateLimiter = {
  trustProxyDepth: 0,
  consume: jest.fn(),
}
let registerRateLimiter = true

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: (key: string) => {
      if (key === 'em') return mockEm
      if (key === 'storageDriverFactory') return mockStorageDriverFactory
      if (key === 'rateLimiterService') return registerRateLimiter ? mockRateLimiter : undefined
      return null
    },
  })),
}))

type ImageRoute = typeof import('../image/[id]/[[...slug]]/route')

describe('attachments image route for an anonymous visitor', () => {
  let GET: ImageRoute['GET']

  beforeAll(async () => {
    GET = (await import('../image/[id]/[[...slug]]/route')).GET
  })

  beforeEach(() => {
    jest.clearAllMocks()
    registerRateLimiter = true
    mockRateLimiter.trustProxyDepth = 0
    mockRateLimiter.consume.mockResolvedValue({ allowed: true })
  })

  it.each([
    { depth: 0, key: 'anonymous', limit: '600' },
    { depth: 1, key: 'ip:192.0.2.10', limit: '120' },
  ])('enforces the anonymous budget with trusted proxy depth $depth', async ({ depth, key, limit }) => {
    mockRateLimiter.trustProxyDepth = depth
    mockRateLimiter.consume.mockResolvedValueOnce({ allowed: false, remainingPoints: 0, msBeforeNext: 1500 })
    const request = new Request(`http://localhost/api/attachments/image/${GLOBAL_LOGO_ID}?width=320`, {
      headers: { 'x-forwarded-for': '192.0.2.10' },
    }) as Parameters<ImageRoute['GET']>[0]

    const response = await GET(request, { params: Promise.resolve({ id: GLOBAL_LOGO_ID }) })

    expect(response.status).toBe(429)
    expect(response.headers.get('Retry-After')).toBe('2')
    expect(response.headers.get('X-RateLimit-Limit')).toBe(limit)
    expect(mockRateLimiter.consume).toHaveBeenCalledWith(key, expect.objectContaining({ duration: 60 }))
    expect(mockEm.findOne).not.toHaveBeenCalled()
    expect(mockStorageDriverFactory.resolveForPartition).not.toHaveBeenCalled()
    expect(mockSharp).not.toHaveBeenCalled()
  })

  it('uses the tenant and authenticated principal even with a trusted client IP', async () => {
    jest.mocked(getAuthFromRequest).mockResolvedValueOnce({ sub: 'reader', tenantId: 'tenant-1', orgId: 'org-1' })
    mockRateLimiter.trustProxyDepth = 1
    mockRateLimiter.consume.mockResolvedValueOnce({ allowed: false, remainingPoints: 0, msBeforeNext: 1000 })
    const request = new Request(`http://localhost/api/attachments/image/${ATT_LOGO_ID}`, {
      headers: { 'x-forwarded-for': '192.0.2.10' },
    }) as Parameters<ImageRoute['GET']>[0]

    const response = await GET(request, { params: Promise.resolve({ id: ATT_LOGO_ID }) })

    expect(response.status).toBe(429)
    expect(mockRateLimiter.consume).toHaveBeenCalledWith(
      'principal:tenant-1:reader', expect.objectContaining({ points: 120 }),
    )
    expect(mockSharp).not.toHaveBeenCalled()
  })

  it('returns 503 without rendering when the rate limiter is degraded', async () => {
    mockRateLimiter.consume.mockResolvedValueOnce({ allowed: true, degraded: true })
    const request = new Request(`http://localhost/api/attachments/image/${GLOBAL_LOGO_ID}`) as Parameters<ImageRoute['GET']>[0]

    const response = await GET(request, { params: Promise.resolve({ id: GLOBAL_LOGO_ID }) })

    expect(response.status).toBe(503)
    expect(mockStorageDriverFactory.resolveForPartition).not.toHaveBeenCalled()
    expect(mockSharp).not.toHaveBeenCalled()
  })

  it('returns 503 without rendering when the rate limiter service is unregistered', async () => {
    registerRateLimiter = false
    const request = new Request(`http://localhost/api/attachments/image/${GLOBAL_LOGO_ID}`) as Parameters<ImageRoute['GET']>[0]

    const response = await GET(request, { params: Promise.resolve({ id: GLOBAL_LOGO_ID }) })

    expect(response.status).toBe(503)
    expect(mockEm.findOne).not.toHaveBeenCalled()
    expect(mockStorageDriverFactory.resolveForPartition).not.toHaveBeenCalled()
    expect(mockSharp).not.toHaveBeenCalled()
  })

  it('defers translation loading on allowed requests', async () => {
    partitionIsPublic = true
    mockSharp
      .mockReturnValueOnce({ metadata: async () => ({ width: 1, height: 1, format: 'png' }) })
      .mockReturnValueOnce({
        resize: jest.fn().mockReturnThis(),
        toBuffer: async () => Buffer.from('rendered-ok'),
      })

    const response = await GET(
      new Request(`http://localhost/api/attachments/image/${GLOBAL_LOGO_ID}`) as Parameters<ImageRoute['GET']>[0],
      { params: Promise.resolve({ id: GLOBAL_LOGO_ID }) },
    )

    expect(response.status).toBe(200)
    expect(resolveTranslations).not.toHaveBeenCalled()
  })

  it.each([
    ['a private partition', false],
    ['a public partition', true],
  ])('refuses a tenant-scoped image on %s', async (_label, isPublic) => {
    partitionIsPublic = isPublic

    const response = await GET(
      new Request(`http://localhost/api/attachments/image/${ATT_LOGO_ID}?width=640`) as Parameters<ImageRoute['GET']>[0],
      { params: Promise.resolve({ id: ATT_LOGO_ID }) },
    )

    expect(response.status).toBe(401)
    expect(mockSharp).not.toHaveBeenCalled()
  })

  it('localizes a decode failure for a public image', async () => {
    partitionIsPublic = true
    mockSharp
      .mockReturnValueOnce({ metadata: async () => ({ width: 1, height: 1, format: 'png' }) })
      .mockReturnValueOnce({
        toBuffer: jest.fn().mockRejectedValue(new Error('Input buffer has corrupt header')),
      })

    const response = await GET(
      new Request(`http://localhost/api/attachments/image/${GLOBAL_LOGO_ID}`) as Parameters<ImageRoute['GET']>[0],
      { params: Promise.resolve({ id: GLOBAL_LOGO_ID }) },
    )

    expect(response.status).toBe(422)
    await expect(response.json()).resolves.toEqual({ error: 'Nie udało się wyświetlić obrazu.' })
  })
})
