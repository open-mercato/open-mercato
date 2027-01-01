import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { NextRequest } from 'next/server'
import {
  createCacheService,
  getCurrentCacheTenant,
  type CacheSealingIssue,
} from '@open-mercato/cache'
import { generateDek } from '@open-mercato/shared/lib/encryption/aes'
import { createTenantCacheRecordSealer } from '@open-mercato/shared/lib/cache/tenant-record-sealer'
import { resolveAuthFromRequestDetailed, type AuthContext } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveFeatureCheckContext } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { AccessFieldQueryDeniedError, ACCESS_FIELD_QUERY_DENIED_CODE } from '@open-mercato/shared/lib/access/errors'
import { createApiDispatcher } from '../dispatcher'

jest.mock('@open-mercato/shared/lib/auth/server', () => {
  const actual = jest.requireActual<typeof import('@open-mercato/shared/lib/auth/server')>(
    '@open-mercato/shared/lib/auth/server',
  )
  return {
    ...actual,
    resolveAuthFromRequestDetailed: jest.fn(),
  }
})

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveFeatureCheckContext: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    t: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

jest.mock('@open-mercato/core/bootstrap', () => ({
  getCachedRateLimiterService: () => null,
}))

jest.mock('@open-mercato/shared/modules/events', () => ({
  getGlobalEventBus: () => ({ emit: async () => undefined }),
}))

jest.mock('@open-mercato/shared/lib/runtime/request-gate', () => ({
  admitRequest: async () => ({ admitted: true }),
}))

jest.mock('@open-mercato/shared/lib/modules/resource-usage', () => ({
  withModuleResourceUsage: (_options: unknown, run: () => Promise<Response>) => run(),
}))

const TENANT_A = '11111111-1111-4111-8111-111111111111'
const TENANT_B = '22222222-2222-4222-8222-222222222222'
const ORG_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const ORG_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

const resolveAuthMock = resolveAuthFromRequestDetailed as jest.MockedFunction<
  typeof resolveAuthFromRequestDetailed
>
const createRequestContainerMock = createRequestContainer as jest.MockedFunction<
  typeof createRequestContainer
>
const resolveFeatureCheckContextMock = resolveFeatureCheckContext as jest.MockedFunction<
  typeof resolveFeatureCheckContext
>

function createPerTenantSealer() {
  const deks = new Map<string, { tenantId: string; key: string; fetchedAt: number }>([
    [TENANT_A, { tenantId: TENANT_A, key: generateDek(), fetchedAt: 0 }],
    [TENANT_B, { tenantId: TENANT_B, key: generateDek(), fetchedAt: 0 }],
  ])
  const keys = {
    requireWriteDek: jest.fn(async (tenantId: string) => deks.get(tenantId) ?? null),
    getCurrentReadDek: jest.fn(async (tenantId: string) => deks.get(tenantId) ?? null),
    getReadDeks: jest.fn(async (tenantId: string) => {
      const entry = deks.get(tenantId)
      return entry ? [entry] : []
    }),
  }
  return {
    keys,
    sealer: createTenantCacheRecordSealer(async () => keys),
  }
}

describe('API dispatcher cache tenant binding around checkAuthorization', () => {
  const priorSealingMode = process.env.CACHE_PERSISTENCE_ENCRYPTION_MODE
  let tempDir: string

  beforeEach(async () => {
    jest.clearAllMocks()
    tempDir = await mkdtemp(join(tmpdir(), 'om-dispatcher-cache-tenant-'))
    process.env.CACHE_PERSISTENCE_ENCRYPTION_MODE = 'write'
  })

  afterEach(async () => {
    if (priorSealingMode === undefined) {
      delete process.env.CACHE_PERSISTENCE_ENCRYPTION_MODE
    } else {
      process.env.CACHE_PERSISTENCE_ENCRYPTION_MODE = priorSealingMode
    }
    await rm(tempDir, { recursive: true, force: true })
  })

  function buildAuth(tenantId: string | null, orgId: string | null, sub = 'user-1'): NonNullable<AuthContext> {
    return {
      sub,
      tenantId,
      orgId,
      roles: ['admin'],
    }
  }

  it('binds the authenticated tenant cache context during checkAuthorization so sealed cache writes persist without unscoped drops', async () => {
    const jsonFilePath = join(tempDir, 'cache.json')
    const sealingIssues: CacheSealingIssue[] = []
    const { sealer } = createPerTenantSealer()
    const cache = createCacheService({
      strategy: 'jsonfile',
      jsonFilePath,
      recordSealer: sealer,
      onSealingIssue: (issue) => sealingIssues.push(issue),
    })

    const observedTenants: Array<{ stage: string; tenantId: string | null }> = []
    let rbacSnapshotLoads = 0

    resolveAuthMock.mockResolvedValue({
      auth: buildAuth(TENANT_A, ORG_A),
      status: 'authenticated',
    })

    resolveFeatureCheckContextMock.mockImplementation(async () => {
      observedTenants.push({ stage: 'resolveFeatureCheckContext', tenantId: getCurrentCacheTenant() })
      return {
        organizationId: ORG_A,
        allowedOrganizationIds: [ORG_A],
        scope: { selectedId: ORG_A, filterIds: [ORG_A], allowedIds: [ORG_A], tenantId: TENANT_A },
      }
    })

    const rbacService = {
      userHasAllFeatures: jest.fn(async () => {
        observedTenants.push({ stage: 'userHasAllFeatures', tenantId: getCurrentCacheTenant() })
        const key = 'access_scopes:features:v1:user-1'
        const cached = await cache.get<{ allowed: boolean }>(key)
        if (cached) return cached.allowed
        rbacSnapshotLoads += 1
        await cache.set(key, { allowed: true }, { ttl: 60_000 })
        return true
      }),
    }

    createRequestContainerMock.mockResolvedValue({
      resolve: (name: string) => {
        if (name === 'rbacService') return rbacService
        throw new Error(`Unexpected dependency ${name}`)
      },
    } as Awaited<ReturnType<typeof createRequestContainer>>)

    const handler = jest.fn(async () => {
      observedTenants.push({ stage: 'handler', tenantId: getCurrentCacheTenant() })
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    })

    const dispatcher = createApiDispatcher({
      bootstrap: jest.fn(),
      apiRouteFacades: [
        {
          moduleId: 'catalog',
          kind: 'route-file',
          path: '/catalog/products',
          methods: ['GET'],
          load: async () => ({
            metadata: { GET: { requireAuth: true, requireFeatures: ['catalog.products.view'] } },
            GET: handler,
          }),
        },
      ],
    })

    try {
      const first = await dispatcher.GET(new NextRequest('http://localhost/api/catalog/products'), {
        params: Promise.resolve({ slug: ['catalog', 'products'] }),
      })
      expect(first.status).toBe(200)

      const second = await dispatcher.GET(new NextRequest('http://localhost/api/catalog/products'), {
        params: Promise.resolve({ slug: ['catalog', 'products'] }),
      })
      expect(second.status).toBe(200)

      expect(observedTenants).toEqual([
        { stage: 'resolveFeatureCheckContext', tenantId: TENANT_A },
        { stage: 'userHasAllFeatures', tenantId: TENANT_A },
        { stage: 'handler', tenantId: TENANT_A },
        { stage: 'resolveFeatureCheckContext', tenantId: TENANT_A },
        { stage: 'userHasAllFeatures', tenantId: TENANT_A },
        { stage: 'handler', tenantId: TENANT_A },
      ])
      expect(rbacSnapshotLoads).toBe(1)
      expect(sealingIssues).toEqual([])
      const stored = await readFile(jsonFilePath, 'utf8')
      expect(stored).toContain(`tenant:${TENANT_A}:key:sealed:v1:`)
    } finally {
      await cache.close?.()
    }
  })

  it('keeps tenant cache context bound when checkAuthorization denies with 403 and isolates tenants', async () => {
    const jsonFilePath = join(tempDir, 'cache-deny.json')
    const sealingIssues: CacheSealingIssue[] = []
    const { sealer } = createPerTenantSealer()
    const cache = createCacheService({
      strategy: 'jsonfile',
      jsonFilePath,
      recordSealer: sealer,
      onSealingIssue: (issue) => sealingIssues.push(issue),
    })

    const cacheKey = 'access_scopes:grants:v1:shared-user'
    const cacheHitsByTenant: Record<string, number> = {}
    const observedTenants: Array<string | null> = []

    resolveFeatureCheckContextMock.mockImplementation(async ({ auth }) => {
      const orgId = auth.orgId ?? ORG_A
      const tenantId = auth.tenantId ?? TENANT_A
      return {
        organizationId: orgId,
        allowedOrganizationIds: [orgId],
        scope: { selectedId: orgId, filterIds: [orgId], allowedIds: [orgId], tenantId },
      }
    })

    const rbacService = {
      userHasAllFeatures: jest.fn(async () => {
        const activeTenant = getCurrentCacheTenant()
        observedTenants.push(activeTenant)
        const cached = await cache.get<{ tenantId: string; allowed: boolean }>(cacheKey)
        if (cached) {
          cacheHitsByTenant[activeTenant ?? 'null'] = (cacheHitsByTenant[activeTenant ?? 'null'] ?? 0) + 1
          return cached.allowed
        }
        const allowed = activeTenant === TENANT_B
        await cache.set(cacheKey, { tenantId: activeTenant ?? 'null', allowed }, { ttl: 60_000 })
        return allowed
      }),
    }

    createRequestContainerMock.mockResolvedValue({
      resolve: (name: string) => {
        if (name === 'rbacService') return rbacService
        throw new Error(`Unexpected dependency ${name}`)
      },
    } as Awaited<ReturnType<typeof createRequestContainer>>)

    const handler = jest.fn(async () => new Response(null, { status: 204 }))
    const dispatcher = createApiDispatcher({
      bootstrap: jest.fn(),
      apiRouteFacades: [
        {
          moduleId: 'catalog',
          kind: 'route-file',
          path: '/catalog/category-suggestions',
          methods: ['GET'],
          load: async () => ({
            metadata: { GET: { requireAuth: true, requireFeatures: ['catalog.categories.view'] } },
            GET: handler,
          }),
        },
      ],
    })

    try {
      resolveAuthMock.mockResolvedValue({
        auth: buildAuth(TENANT_A, ORG_A, 'shared-user'),
        status: 'authenticated',
      })
      const deniedFirst = await dispatcher.GET(new NextRequest('http://localhost/api/catalog/category-suggestions'), {
        params: Promise.resolve({ slug: ['catalog', 'category-suggestions'] }),
      })
      const deniedSecond = await dispatcher.GET(new NextRequest('http://localhost/api/catalog/category-suggestions'), {
        params: Promise.resolve({ slug: ['catalog', 'category-suggestions'] }),
      })
      expect(deniedFirst.status).toBe(403)
      expect(deniedSecond.status).toBe(403)
      expect(handler).not.toHaveBeenCalled()
      expect(cacheHitsByTenant[TENANT_A]).toBe(1)

      resolveAuthMock.mockResolvedValue({
        auth: buildAuth(TENANT_B, ORG_B, 'shared-user'),
        status: 'authenticated',
      })
      const allowedTenantB = await dispatcher.GET(new NextRequest('http://localhost/api/catalog/category-suggestions'), {
        params: Promise.resolve({ slug: ['catalog', 'category-suggestions'] }),
      })
      expect(allowedTenantB.status).toBe(204)
      expect(handler).toHaveBeenCalledTimes(1)
      expect(cacheHitsByTenant[TENANT_B]).toBeUndefined()
      expect(observedTenants).toEqual([TENANT_A, TENANT_A, TENANT_B])
      expect(sealingIssues).toEqual([])
    } finally {
      await cache.close?.()
    }
  })

  it('preserves null cache tenant and fail-closed behavior for unauthenticated requests', async () => {
    const jsonFilePath = join(tempDir, 'cache-unauth.json')
    const sealingIssues: CacheSealingIssue[] = []
    const { sealer } = createPerTenantSealer()
    const cache = createCacheService({
      strategy: 'jsonfile',
      jsonFilePath,
      recordSealer: sealer,
      onSealingIssue: (issue) => sealingIssues.push(issue),
    })

    resolveAuthMock.mockResolvedValue({
      auth: null,
      status: 'missing',
    })

    const protectedHandler = jest.fn(async () => new Response(null, { status: 204 }))
    let publicHandlerTenant: string | null | undefined
    const publicHandler = jest.fn(async () => {
      publicHandlerTenant = getCurrentCacheTenant()
      await cache.set('public:unscoped', { ok: true }, { ttl: 60_000 })
      return new Response(null, { status: 204 })
    })

    const dispatcher = createApiDispatcher({
      bootstrap: jest.fn(),
      apiRouteFacades: [
        {
          moduleId: 'catalog',
          kind: 'route-file',
          path: '/catalog/protected',
          methods: ['GET'],
          load: async () => ({
            metadata: { GET: { requireAuth: true, requireFeatures: ['catalog.products.view'] } },
            GET: protectedHandler,
          }),
        },
        {
          moduleId: 'catalog',
          kind: 'route-file',
          path: '/catalog/public',
          methods: ['GET'],
          load: async () => ({
            metadata: { GET: { requireAuth: false } },
            GET: publicHandler,
          }),
        },
      ],
    })

    try {
      const unauthorized = await dispatcher.GET(new NextRequest('http://localhost/api/catalog/protected'), {
        params: Promise.resolve({ slug: ['catalog', 'protected'] }),
      })
      expect(unauthorized.status).toBe(401)
      expect(protectedHandler).not.toHaveBeenCalled()
      expect(createRequestContainerMock).not.toHaveBeenCalled()
      expect(getCurrentCacheTenant()).toBeNull()

      const publicRes = await dispatcher.GET(new NextRequest('http://localhost/api/catalog/public'), {
        params: Promise.resolve({ slug: ['catalog', 'public'] }),
      })
      expect(publicRes.status).toBe(204)
      expect(publicHandlerTenant).toBeNull()
      expect(sealingIssues).toEqual([
        expect.objectContaining({ operation: 'seal', reason: 'unscoped' }),
      ])
    } finally {
      await cache.close?.()
    }
  })
})

describe('API dispatcher field query denial', () => {
  it('answers 403 when a route handler throws a field query denial', async () => {
    resolveAuthMock.mockResolvedValue({ auth: null, status: 'missing' })
    const dispatcher = createApiDispatcher({
      bootstrap: jest.fn(),
      apiRouteFacades: [
        {
          moduleId: 'customers',
          kind: 'route-file',
          path: '/customers/deals/timeline',
          methods: ['GET'],
          load: async () => ({
            metadata: { GET: { requireAuth: false } },
            GET: async () => { throw new AccessFieldQueryDeniedError('customers:customer_deal', ['expected_close_at']) },
          }),
        },
      ],
    })

    const response = await dispatcher.GET(new NextRequest('http://localhost/api/customers/deals/timeline'), {
      params: Promise.resolve({ slug: ['customers', 'deals', 'timeline'] }),
    })

    expect(response.status).toBe(403)
    expect(await response.json()).toEqual({
      error: 'You are not allowed to filter, sort or search by this field',
      code: ACCESS_FIELD_QUERY_DENIED_CODE,
    })
  })
})
