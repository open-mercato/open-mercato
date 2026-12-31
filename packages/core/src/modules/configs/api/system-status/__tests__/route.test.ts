/** @jest-environment node */

const tenantId = '11111111-1111-4111-8111-111111111111'
const orgA = '22222222-2222-4222-8222-222222222222'
const orgB = '55555555-5555-4555-8555-555555555555'
const userA = '33333333-3333-4333-8333-333333333333'

const mockCache = {
  clear: jest.fn(async () => 5),
}
const mockAuth = jest.fn()
const mockResolveFeatureOrganizationAccess = jest.fn()
const mockResolveAuthorizedOrganizationIdForRequest = jest.fn()
const mockRunRouteMutationGuards = jest.fn()

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => mockAuth(...args),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    hasRegistration: () => false,
    resolve: (name: string) => {
      if (name === 'cache') return mockCache
      if (name === 'rbacService') {
        return {
          resolveFeatureOrganizationAccess: (...args: unknown[]) =>
            mockResolveFeatureOrganizationAccess(...args),
        }
      }
      throw new Error(`unexpected resolve: ${name}`)
    },
  })),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  })),
}))

jest.mock('@open-mercato/cache', () => ({
  runWithCacheTenant: async <T,>(_tenant: string | null, fn: () => Promise<T> | T) => fn(),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveAuthorizedOrganizationIdForRequest: (...args: unknown[]) =>
    mockResolveAuthorizedOrganizationIdForRequest(...args),
}))

jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({
  runRouteMutationGuards: (...args: unknown[]) => mockRunRouteMutationGuards(...args),
}))

import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { POST } from '../route'

describe('POST /api/configs/system-status — tenant-wide cache purge access (#14630)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockAuth.mockResolvedValue({ sub: userA, tenantId, orgId: orgA })
    mockResolveFeatureOrganizationAccess.mockResolvedValue({ unrestricted: true, filterOrganizationIds: () => [] })
    mockResolveAuthorizedOrganizationIdForRequest.mockResolvedValue(orgB)
    mockRunRouteMutationGuards.mockResolvedValue({ ok: true, runAfterSuccess: jest.fn(async () => undefined) })
  })

  it('rejects unauthenticated callers with 401', async () => {
    mockAuth.mockResolvedValue(null)
    const res = await POST(new Request('http://localhost/api/configs/system-status', { method: 'POST' }))
    expect(res.status).toBe(401)
    expect(mockCache.clear).not.toHaveBeenCalled()
  })

  it('rejects org-restricted admins with 403 and does not clear cache', async () => {
    mockResolveFeatureOrganizationAccess.mockResolvedValue({ unrestricted: false, filterOrganizationIds: () => [orgB] })

    const res = await POST(new Request('http://localhost/api/configs/system-status', { method: 'POST' }))
    expect(res.status).toBe(403)
    expect(mockResolveFeatureOrganizationAccess).toHaveBeenCalledWith(userA, ['configs.manage'], { tenantId })
    expect(mockCache.clear).not.toHaveBeenCalled()
    expect(mockRunRouteMutationGuards).not.toHaveBeenCalled()
  })

  it('allows tenant-wide admins and passes the authorized selected organization to mutation guards', async () => {
    const res = await POST(new Request('http://localhost/api/configs/system-status', { method: 'POST' }))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ cleared: 5 })
    expect(mockRunRouteMutationGuards).toHaveBeenCalledWith(
      expect.objectContaining({
        auth: {
          tenantId,
          organizationId: orgB,
          userId: userA,
        },
      }),
    )
    expect(mockCache.clear).toHaveBeenCalledTimes(1)
  })

  it('propagates 422 when organization selection is invalid', async () => {
    mockResolveAuthorizedOrganizationIdForRequest.mockRejectedValueOnce(
      new CrudHttpError(422, { error: 'Invalid organization', code: 'organization_selection_invalid' }),
    )

    const res = await POST(new Request('http://localhost/api/configs/system-status', { method: 'POST' }))
    expect(res.status).toBe(422)
    expect(mockCache.clear).not.toHaveBeenCalled()
  })

  it('returns 401 when tenantId is missing for a non-superadmin', async () => {
    mockAuth.mockResolvedValue({ sub: userA, tenantId: null, orgId: orgA, isSuperAdmin: false })

    const res = await POST(new Request('http://localhost/api/configs/system-status', { method: 'POST' }))
    expect(res.status).toBe(401)
    expect(mockCache.clear).not.toHaveBeenCalled()
  })

  it('allows a superadmin in global scope using actorTenantId and forwards it to mutation guards', async () => {
    mockAuth.mockResolvedValue({
      sub: userA,
      tenantId: null,
      actorTenantId: tenantId,
      orgId: null,
      isSuperAdmin: true,
    })
    mockResolveAuthorizedOrganizationIdForRequest.mockResolvedValueOnce(null)

    const res = await POST(new Request('http://localhost/api/configs/system-status', { method: 'POST' }))
    expect(res.status).toBe(200)
    expect(mockResolveFeatureOrganizationAccess).toHaveBeenCalledWith(userA, ['configs.manage'], { tenantId })
    expect(mockRunRouteMutationGuards).toHaveBeenCalledWith(
      expect.objectContaining({
        auth: {
          tenantId,
          organizationId: null,
          userId: userA,
        },
      }),
    )
    expect(mockCache.clear).toHaveBeenCalledTimes(1)
  })

  it('returns the mutation guard rejection response without clearing the cache', async () => {
    mockRunRouteMutationGuards.mockResolvedValueOnce({
      ok: false,
      response: new Response(JSON.stringify({ error: 'Locked' }), {
        status: 423,
        headers: { 'content-type': 'application/json' },
      }),
    })

    const res = await POST(new Request('http://localhost/api/configs/system-status', { method: 'POST' }))
    expect(res.status).toBe(423)
    expect(await res.json()).toEqual({ error: 'Locked' })
    expect(mockCache.clear).not.toHaveBeenCalled()
  })
})
