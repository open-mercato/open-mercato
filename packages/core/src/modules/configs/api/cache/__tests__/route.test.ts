/** @jest-environment node */

/**
 * Regression for #13963 (raw cache keys are never exposed) and #14630
 * (tenant-wide cache routes require tenant-wide access and resolve the
 * authorized selected organization for mutation guards).
 */

const tenantId = '11111111-1111-4111-8111-111111111111'
const orgA = '22222222-2222-4222-8222-222222222222'
const orgB = '55555555-5555-4555-8555-555555555555'
const userA = '33333333-3333-4333-8333-333333333333'
const userB = '44444444-4444-4444-8444-444444444444'
const searchTerm = 'kowalska-13963'

const store = new Map<string, unknown>()

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')
  return new RegExp(`^${escaped}$`)
}

const mockCache = {
  keys: jest.fn(async (pattern?: string) => {
    const all = Array.from(store.keys())
    return pattern ? all.filter((key) => globToRegExp(pattern).test(key)) : all
  }),
  get: jest.fn(async (key: string) => store.get(key) ?? null),
  set: jest.fn(async (key: string, value: unknown) => {
    store.set(key, value)
  }),
  delete: jest.fn(async (key: string) => store.delete(key)),
  clear: jest.fn(async () => {
    const size = store.size
    store.clear()
    return size
  }),
}

const mockAuth = jest.fn()
const mockResolveFeatureOrganizationAccess = jest.fn()
const mockResolveAuthorizedOrganizationIdForRequest = jest.fn()
const mockRunRouteMutationGuards = jest.fn()
let rbacAvailable = true

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => mockAuth(...args),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    hasRegistration: () => false,
    resolve: (name: string) => {
      if (name === 'cache') return mockCache
      if (name === 'rbacService') {
        if (!rbacAvailable) throw new Error('rbacService unavailable')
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
import { GET, POST } from '../route'

function crudKey(path: string, org: string, user: string, query: string): string {
  return [
    'crud',
    'customers.person',
    'GET',
    path,
    `tenant:${tenantId}`,
    `selectedOrg:${org}`,
    `scope:${org}`,
    `user:${user}`,
    `query:${query}`,
    'deletedPolicy:hidden',
    'listFieldPolicy:v2',
  ].join('|')
}

function seedCache() {
  store.clear()
  store.set(crudKey('/api/customers/people', orgA, userA, `search=${searchTerm}`), { items: [] })
  store.set(crudKey('/api/customers/people', orgB, userB, 'page=1'), { items: [] })
  store.set(`widget-data:${orgA}:${userA}:${searchTerm}`, { value: 1 })
}

function request(method: 'GET' | 'POST', body?: unknown): Request {
  return new Request('http://localhost/api/configs/cache', {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}

function expectNoLeak(raw: string) {
  expect(raw).not.toContain(searchTerm)
  expect(raw).not.toContain(orgA)
  expect(raw).not.toContain(userA)
  expect(raw).not.toContain('query:')
}

describe('configs cache route — redaction (#13963) and tenant-wide org scope (#14630)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    seedCache()
    rbacAvailable = true
    mockAuth.mockResolvedValue({ sub: userB, tenantId, orgId: orgB })
    mockResolveFeatureOrganizationAccess.mockResolvedValue({ unrestricted: true, filterOrganizationIds: () => [] })
    mockResolveAuthorizedOrganizationIdForRequest.mockResolvedValue(orgB)
    mockRunRouteMutationGuards.mockResolvedValue({ ok: true, runAfterSuccess: jest.fn(async () => undefined) })
  })

  it('GET returns segment counts without raw keys, search terms or other organizations ids for a tenant-wide admin', async () => {
    const response = await GET(request('GET'))
    expect(response.status).toBe(200)
    const raw = await response.text()
    expectNoLeak(raw)

    const body = JSON.parse(raw) as {
      totalKeys: number
      segments: Array<{ segment: string; keyCount: number; keys: string[] }>
    }
    expect(body.totalKeys).toBe(3)
    const people = body.segments.find((segment) => segment.segment === 'people')
    expect(people?.keyCount).toBe(2)
    const widgets = body.segments.find((segment) => segment.segment === 'widget-data')
    expect(widgets?.keyCount).toBe(1)
    for (const segment of body.segments) {
      expect(segment.keys).toEqual([])
    }
    expect(mockResolveFeatureOrganizationAccess).toHaveBeenCalledWith(
      userB,
      ['configs.cache.view'],
      { tenantId },
    )
  })

  it('POST purgeSegment returns stats without raw keys for a tenant-wide admin', async () => {
    const response = await POST(request('POST', { action: 'purgeSegment', segment: 'widget-data' }))
    expect(response.status).toBe(200)
    const raw = await response.text()
    expectNoLeak(raw)
    const body = JSON.parse(raw) as {
      deleted: number
      stats: { totalKeys: number; segments: Array<{ keys: string[] }> }
    }
    expect(body.deleted).toBe(1)
    expect(body.stats.totalKeys).toBe(2)
    for (const segment of body.stats.segments) expect(segment.keys).toEqual([])
    expect(mockResolveFeatureOrganizationAccess).toHaveBeenCalledWith(
      userB,
      ['configs.cache.manage'],
      { tenantId },
    )
  })

  it('POST purgeAll returns empty stats for a tenant-wide admin', async () => {
    const response = await POST(request('POST', { action: 'purgeAll' }))
    expect(response.status).toBe(200)
    const body = (await response.json()) as { action: string; stats: { totalKeys: number } }
    expect(body.action).toBe('purgeAll')
    expect(body.stats.totalKeys).toBe(0)
  })

  it('GET still rejects unauthenticated callers', async () => {
    mockAuth.mockResolvedValue(null)
    const response = await GET(request('GET'))
    expect(response.status).toBe(401)
  })

  it('POST rejects org-restricted admins on purgeAll and purgeSegment without touching the cache', async () => {
    mockResolveFeatureOrganizationAccess.mockResolvedValue({ unrestricted: false, filterOrganizationIds: () => [orgB] })

    const purgeAllRes = await POST(request('POST', { action: 'purgeAll' }))
    expect(purgeAllRes.status).toBe(403)
    expect(mockCache.clear).not.toHaveBeenCalled()
    expect(mockRunRouteMutationGuards).not.toHaveBeenCalled()

    const purgeSegRes = await POST(request('POST', { action: 'purgeSegment', segment: 'people' }))
    expect(purgeSegRes.status).toBe(403)
    expect(mockCache.delete).not.toHaveBeenCalled()
    expect(store.size).toBe(3)
  })

  it('GET rejects org-restricted admins without reading cache keys', async () => {
    mockResolveFeatureOrganizationAccess.mockResolvedValue({ unrestricted: false, filterOrganizationIds: () => [orgB] })

    const response = await GET(request('GET'))
    expect(response.status).toBe(403)
    expect(mockCache.keys).not.toHaveBeenCalled()
  })

  it('GET and POST fail closed with 403 when rbacService is unavailable', async () => {
    rbacAvailable = false

    const getRes = await GET(request('GET'))
    expect(getRes.status).toBe(403)
    expect(mockCache.keys).not.toHaveBeenCalled()

    const postRes = await POST(request('POST', { action: 'purgeAll' }))
    expect(postRes.status).toBe(403)
    expect(mockCache.clear).not.toHaveBeenCalled()
  })

  it('GET and POST return 401 when tenantId is missing for a non-superadmin', async () => {
    mockAuth.mockResolvedValue({ sub: userB, tenantId: null, orgId: orgB, isSuperAdmin: false })

    expect((await GET(request('GET'))).status).toBe(401)
    expect((await POST(request('POST', { action: 'purgeAll' }))).status).toBe(401)
    expect(mockCache.clear).not.toHaveBeenCalled()
  })

  it('GET and POST allow a superadmin in global scope using actorTenantId', async () => {
    mockAuth.mockResolvedValue({
      sub: userA,
      tenantId: null,
      actorTenantId: tenantId,
      orgId: null,
      isSuperAdmin: true,
    })
    mockResolveAuthorizedOrganizationIdForRequest.mockResolvedValue(null)

    const getRes = await GET(request('GET'))
    expect(getRes.status).toBe(200)
    expect(mockResolveFeatureOrganizationAccess).toHaveBeenCalledWith(
      userA,
      ['configs.cache.view'],
      { tenantId },
    )

    const postRes = await POST(request('POST', { action: 'purgeAll' }))
    expect(postRes.status).toBe(200)
    expect(mockResolveFeatureOrganizationAccess).toHaveBeenCalledWith(
      userA,
      ['configs.cache.manage'],
      { tenantId },
    )
    expect(mockRunRouteMutationGuards).toHaveBeenCalledWith(
      expect.objectContaining({
        auth: {
          tenantId,
          organizationId: null,
          userId: userA,
        },
      }),
    )
  })

  it('POST passes the authorized selected organization to runRouteMutationGuards instead of home auth.orgId', async () => {
    mockAuth.mockResolvedValue({ sub: userA, tenantId, orgId: orgA })
    mockResolveAuthorizedOrganizationIdForRequest.mockResolvedValue(orgB)

    const response = await POST(request('POST', { action: 'purgeAll' }))
    expect(response.status).toBe(200)
    expect(mockRunRouteMutationGuards).toHaveBeenCalledWith(
      expect.objectContaining({
        auth: {
          tenantId,
          organizationId: orgB,
          userId: userA,
        },
      }),
    )
  })

  it('GET and POST propagate 422 when selected organization is invalid', async () => {
    mockResolveAuthorizedOrganizationIdForRequest.mockRejectedValue(
      new CrudHttpError(422, { error: 'Invalid organization', code: 'organization_selection_invalid' }),
    )

    expect((await GET(request('GET'))).status).toBe(422)
    expect((await POST(request('POST', { action: 'purgeAll' }))).status).toBe(422)
    expect(mockCache.keys).not.toHaveBeenCalled()
    expect(mockCache.clear).not.toHaveBeenCalled()
  })
})
