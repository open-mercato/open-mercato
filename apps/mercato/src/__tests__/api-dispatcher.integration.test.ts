import { AsyncLocalStorage } from 'node:async_hooks'
import { NextRequest } from 'next/server'
import { InjectionMode, asValue, createContainer } from 'awilix'
import { hash } from 'bcryptjs'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { ApiRouteManifestEntry } from '@open-mercato/shared/modules/registry'
import { createCacheService } from '@open-mercato/cache/service'
import { RateLimiterService } from '@open-mercato/shared/lib/ratelimit/service'
import { signAudienceJwt, signJwt } from '@open-mercato/shared/lib/auth/jwt'
import type { DatabaseExecutionContext } from '@open-mercato/shared/lib/db/runtime'
import { CustomerUser, CustomerUserSession } from '@open-mercato/core/modules/customer_accounts/data/entities'
import { CUSTOMER_JWT_AUDIENCE } from '@open-mercato/core/modules/customer_accounts/services/customerSessionService'
import { Tenant } from '@open-mercato/core/modules/directory/data/entities'
import { ScimToken, SsoConfig } from '@open-mercato/enterprise/modules/sso/data/entities'
import { scimTokenLookupHash } from '@open-mercato/enterprise/modules/sso/lib/scim-admission-cache'
import { z } from 'zod'

beforeEach(() => {
  jest.resetModules()

  jest.doMock('@/bootstrap-api', () => ({
    bootstrap: jest.fn(() => {
      const { setGlobalEventBus } = jest.requireActual<typeof import('@open-mercato/shared/modules/events')>(
        '@open-mercato/shared/modules/events',
      )
      const { registerApiRouteManifests } = jest.requireActual<typeof import('@open-mercato/shared/modules/registry')>(
        '@open-mercato/shared/modules/registry',
      )
      setGlobalEventBus({ emit: async () => {} })
      registerApiRouteManifests([{
        moduleId: 'worker-probe',
        kind: 'route-file',
        path: '/worker-probe',
        methods: ['GET'],
        load: jest.fn(async () => ({})),
      }])
    }),
  }))
})

async function loadHostRoute() {
  const dispatcher = await import('@open-mercato/core/api/dispatcher')
  const { bootstrap } = await import('@/bootstrap-api')
  const route = await import('@/app/api/[...slug]/route')
  return { dispatcher, bootstrap, route }
}

it('re-exports the core helpers and the same unreadable-tenant sentinel', async () => {
  const { dispatcher, route } = await loadHostRoute()
  expect(route.checkAuthorization).toBe(dispatcher.checkAuthorization)
  expect(route.extractTenantCandidate).toBe(dispatcher.extractTenantCandidate)
  expect(route.extractTenantCandidates).toBe(dispatcher.extractTenantCandidates)
  expect(route.TENANT_CANDIDATE_UNREADABLE).toBe(dispatcher.TENANT_CANDIDATE_UNREADABLE)
})

it('registers host facades after bootstrap and authorizes lazily loaded routes in core', async () => {
  const { apiRouteFacades } = await import('@/.mercato/generated/api-route-shards.generated')
  const registry = await import('@open-mercato/shared/modules/registry')
  const load = jest.fn(async () => ({
    GET: () => new Response('protected'),
    metadata: { GET: { requireAuth: true } },
  }))
  const probe: ApiRouteManifestEntry = {
    moduleId: 'probe',
    kind: 'route-file',
    path: '/probe',
    methods: ['GET'],
    load,
  }
  const probeIndex = apiRouteFacades.length
  apiRouteFacades.push(probe)

  try {
    const { bootstrap, route } = await loadHostRoute()
    expect(registry.getApiRouteManifests()).toEqual(registry.sortRoutesBySpecificity(apiRouteFacades))
    expect(load).not.toHaveBeenCalled()

    const response = await route.GET(new NextRequest('http://localhost/api/probe'), {
      params: Promise.resolve({ slug: ['probe'] }),
    })

    expect(response.status).toBe(401)
    expect(load).toHaveBeenCalledTimes(1)
    expect(bootstrap).toHaveBeenCalledTimes(1)
  } finally {
    apiRouteFacades.splice(probeIndex, 1)
    registry.registerApiRouteManifests([])
  }
})

describe('typed authentication boundary integration (real discovery, verifiers, tenant/org scope, and staff AI runner)', () => {
  const dbContextStorage = new AsyncLocalStorage<DatabaseExecutionContext>()
  const dbRuntimeSymbol = Symbol.for('@open-mercato/shared.databaseRuntime.v1')
  const originalJwtSecret = process.env.JWT_SECRET
  const testJwtSecret = 'integration-test-jwt-secret-0123456789abcdef0123456789'

  const TENANT_A = '11111111-1111-4111-8111-111111111111'
  const TENANT_B = '22222222-2222-4222-8222-222222222222'
  const ORG_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const ORG_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
  const CUSTOMER_A_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
  const SESSION_A_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
  const SESSION_REVOKED_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'

  let rawScimTokenA: string
  let rawScimTokenInactive: string
  let rawScimTokenNullTenant: string
  let scimHashA: string
  let scimHashInactive: string
  let scimHashNullTenant: string

  beforeAll(async () => {
    rawScimTokenA = `omscim_${'a'.repeat(64)}`
    rawScimTokenInactive = `omscim_${'b'.repeat(64)}`
    rawScimTokenNullTenant = `omscim_${'c'.repeat(64)}`
    ;[scimHashA, scimHashInactive, scimHashNullTenant] = await Promise.all([
      hash(rawScimTokenA, 4),
      hash(rawScimTokenInactive, 4),
      hash(rawScimTokenNullTenant, 4),
    ])
  })

  afterEach(() => {
    if (originalJwtSecret === undefined) delete process.env.JWT_SECRET
    else process.env.JWT_SECRET = originalJwtSecret
    delete (globalThis as Record<symbol, unknown>)[dbRuntimeSymbol]
  })

  function buildFixtureStore() {
    const tenants = [
      { id: TENANT_A, isActive: true, deletedAt: null },
      { id: TENANT_B, isActive: true, deletedAt: null },
    ]
    const customerUsers = [
      {
        id: CUSTOMER_A_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        email: 'customer-a@example.test',
        displayName: 'Customer A',
        customerEntityId: 'cust-ent-a',
        personEntityId: null,
        sessionsRevokedAt: null,
        deletedAt: null,
        isActive: true,
      },
    ]
    const customerSessions = [
      {
        id: SESSION_A_ID,
        user: customerUsers[0],
        deletedAt: null,
        expiresAt: new Date(Date.now() + 60 * 60 * 1000),
        createdAt: new Date(Date.now() - 1000),
      },
      {
        id: SESSION_REVOKED_ID,
        user: customerUsers[0],
        deletedAt: new Date(Date.now() - 500),
        expiresAt: new Date(Date.now() + 60 * 60 * 1000),
        createdAt: new Date(Date.now() - 2000),
      },
    ]
    const ssoConfigs = [
      { id: 'sso-cfg-a', tenantId: TENANT_A, organizationId: ORG_A, isActive: true, jitEnabled: false, deletedAt: null },
      { id: 'sso-cfg-inactive', tenantId: TENANT_B, organizationId: ORG_B, isActive: false, jitEnabled: false, deletedAt: null },
      { id: 'sso-cfg-null-tenant', tenantId: null, organizationId: ORG_A, isActive: true, jitEnabled: false, deletedAt: null },
    ]
    const scimTokens = [
      {
        id: 'scim-tok-a',
        ssoConfigId: 'sso-cfg-a',
        tenantId: TENANT_A,
        organizationId: ORG_A,
        tokenPrefix: rawScimTokenA.slice(0, 12),
        tokenHash: scimHashA,
        tokenLookupHash: scimTokenLookupHash(rawScimTokenA),
        isActive: true,
        createdBy: 'admin-a',
      },
      {
        id: 'scim-tok-inactive',
        ssoConfigId: 'sso-cfg-inactive',
        tenantId: TENANT_B,
        organizationId: ORG_B,
        tokenPrefix: rawScimTokenInactive.slice(0, 12),
        tokenHash: scimHashInactive,
        tokenLookupHash: scimTokenLookupHash(rawScimTokenInactive),
        isActive: true,
        createdBy: 'admin-b',
      },
      {
        id: 'scim-tok-null-tenant',
        ssoConfigId: 'sso-cfg-null-tenant',
        tenantId: null,
        organizationId: ORG_A,
        tokenPrefix: rawScimTokenNullTenant.slice(0, 12),
        tokenHash: scimHashNullTenant,
        tokenLookupHash: scimTokenLookupHash(rawScimTokenNullTenant),
        isActive: true,
        createdBy: 'admin-a',
      },
    ]

    const matchesWhere = (row: Record<string, unknown>, where: Record<string, unknown>): boolean => {
      for (const [key, expected] of Object.entries(where)) {
        const actual = row[key]
        if (expected === null) {
          if (actual !== null && actual !== undefined) return false
        } else if (typeof expected === 'object' && expected !== null && !(expected instanceof Date)) {
          if (!actual || typeof actual !== 'object') return false
          if (!matchesWhere(actual as Record<string, unknown>, expected as Record<string, unknown>)) return false
        } else if (actual !== expected) {
          return false
        }
      }
      return true
    }

    const resolveCollection = (entity: unknown): Array<Record<string, unknown>> => {
      const entityName = typeof entity === 'function' ? entity.name : String(entity)
      if (entity === Tenant || entityName === 'Tenant') return tenants as Array<Record<string, unknown>>
      if (entity === CustomerUser || entityName === 'CustomerUser') return customerUsers as Array<Record<string, unknown>>
      if (entity === CustomerUserSession || entityName === 'CustomerUserSession') return customerSessions as Array<Record<string, unknown>>
      if (entity === SsoConfig || entityName === 'SsoConfig') return ssoConfigs as Array<Record<string, unknown>>
      if (entity === ScimToken || entityName === 'ScimToken') return scimTokens as Array<Record<string, unknown>>
      return []
    }

    const em = {
      find: jest.fn(async (entity: unknown, where: Record<string, unknown> = {}) =>
        resolveCollection(entity).filter((row) => matchesWhere(row, where)),
      ),
      findOne: jest.fn(async (entity: unknown, where: Record<string, unknown> = {}) =>
        resolveCollection(entity).find((row) => matchesWhere(row, where)) ?? null,
      ),
      nativeUpdate: jest.fn(async () => 1),
    } as unknown as EntityManager

    return { em }
  }

  it('enforces real customer, SCIM, custom, wrong-tenant/org isolation, and staff AI boundaries through discovered routes', async () => {
    process.env.JWT_SECRET = testJwtSecret

    const { em } = buildFixtureStore()
    const cache = createCacheService({ strategy: 'memory' })
    const limiter = new RateLimiterService({ enabled: true, strategy: 'memory', keyPrefix: 'typed-auth-int', trustProxyDepth: 0 })

    jest.doMock('@open-mercato/core/bootstrap', () => ({
      getCachedRateLimiterService: () => limiter,
    }))
    jest.doMock('@open-mercato/shared/lib/i18n/server', () => ({
      resolveTranslations: async () => ({
        t: (_key: string, fallback?: string) => fallback ?? _key,
        translate: (_key: string, fallback?: string) => fallback ?? _key,
      }),
    }))
    jest.doMock('@open-mercato/enterprise/modules/sso/lib/oidc-provider', () => ({
      OidcProvider: class {},
    }))

    const { register: registerSsoDi } = await import('@open-mercato/enterprise/modules/sso/di')
    const { CustomerSessionService: FreshCustomerSessionService } = await import(
      '@open-mercato/core/modules/customer_accounts/services/customerSessionService'
    )
    const { registerDatabaseRuntimeAdapter: registerFreshDbRuntime, currentDatabaseExecutionContext: freshDbContext } = await import(
      '@open-mercato/shared/lib/db/runtime'
    )
    registerFreshDbRuntime({
      id: 'typed-auth-integration-rls-fresh',
      version: '1',
      configurationKey: 'typed-auth-integration-rls-fresh',
      configurePool: () => ({ ready: async () => undefined, dispose: () => undefined }),
      run: (context, callback) => dbContextStorage.run(context, callback),
      currentContext: () => dbContextStorage.getStore(),
    })

    const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
    registerSsoDi(container as never)
    container.register({
      em: asValue(em),
      cache: asValue(cache),
      rbacService: asValue({}),
      customerSessionService: asValue(new FreshCustomerSessionService(em)),
      customerRbacService: asValue({
        loadAcl: async () => ({ isPortalAdmin: false }),
        getEffectiveFeatures: async () => ['portal.profile.read'],
      }),
      featureTogglesService: asValue({
        getBoolConfig: async () => ({ ok: true, value: true }),
      }),
      organizationScopeService: asValue({
        authorizeFeatureRead: async () => true,
      }),
    })

    const createRequestContainerMock = jest.fn(async () => container)
    jest.doMock('@open-mercato/shared/lib/di/container', () => ({
      createRequestContainer: createRequestContainerMock,
    }))

    const tenantRecords: Record<string, { id: string; tenantId: string; organizationId: string; title: string }> = {
      'rec-a': { id: 'rec-a', tenantId: TENANT_A, organizationId: ORG_A, title: 'Tenant A record' },
      'rec-b': { id: 'rec-b', tenantId: TENANT_B, organizationId: ORG_B, title: 'Tenant B record' },
    }

    const customerHandler = jest.fn((_req: NextRequest, ctx?: { auth: unknown; customerAuth?: { tenantId: string; orgId: string; sub: string }; params?: { id?: string } }) => {
      const dbCtx = freshDbContext()
      const record = tenantRecords[ctx?.params?.id ?? '']
      if (!ctx?.customerAuth || !record || record.tenantId !== ctx.customerAuth.tenantId || record.organizationId !== ctx.customerAuth.orgId) {
        return Response.json({ error: 'Not found' }, { status: 404 })
      }
      return Response.json({
        record,
        auth: ctx.auth,
        customerSub: ctx.customerAuth.sub,
        dbContext: dbCtx,
      })
    })

    const scimHandler = jest.fn((_req: NextRequest, ctx?: { auth: unknown; scimContext?: { tenantId: string | null; organizationId: string; ssoConfigId: string }; params?: { id?: string } }) => {
      const dbCtx = freshDbContext()
      const record = tenantRecords[ctx?.params?.id ?? '']
      if (!ctx?.scimContext || !record || record.tenantId !== ctx.scimContext.tenantId || record.organizationId !== ctx.scimContext.organizationId) {
        return Response.json({ error: 'Not found' }, { status: 404 })
      }
      return Response.json({
        record,
        auth: ctx.auth,
        ssoConfigId: ctx.scimContext.ssoConfigId,
        dbContext: dbCtx,
      })
    })

    const customHandler = jest.fn((req: NextRequest, ctx?: { auth: unknown; customerAuth?: unknown; scimContext?: unknown }) => {
      if (req.headers.get('x-custom-secret') !== 'valid-hook-sig') {
        return Response.json({ error: 'Invalid signature' }, { status: 401 })
      }
      return Response.json({
        auth: ctx?.auth ?? null,
        hasCustomerAuth: ctx?.customerAuth !== undefined,
        hasScimContext: ctx?.scimContext !== undefined,
        dbContext: freshDbContext() ?? null,
      })
    })

    const staffHandler = jest.fn(() => Response.json({ ok: true, scope: 'staff' }))

    const { apiRouteFacades } = await import('@/.mercato/generated/api-route-shards.generated')
    const registry = await import('@open-mercato/shared/modules/registry')
    const addedRoutes: ApiRouteManifestEntry[] = [
      {
        moduleId: 'typed_auth_probe',
        kind: 'route-file',
        path: '/typed-auth-probe/customer/records/[id]',
        methods: ['GET'],
        load: async () => ({
          GET: customerHandler,
          openApi: {},
          metadata: { GET: { requireAuth: 'customer' } },
        }),
      },
      {
        moduleId: 'typed_auth_probe',
        kind: 'route-file',
        path: '/typed-auth-probe/scim/records/[id]',
        methods: ['GET'],
        load: async () => ({
          GET: scimHandler,
          openApi: {},
          metadata: { GET: { requireAuth: 'scim' } },
        }),
      },
      {
        moduleId: 'typed_auth_probe',
        kind: 'route-file',
        path: '/typed-auth-probe/custom/records/[id]',
        methods: ['GET'],
        load: async () => ({
          GET: customHandler,
          openApi: {},
          metadata: { GET: { requireAuth: 'custom' } },
        }),
      },
      {
        moduleId: 'typed_auth_probe',
        kind: 'route-file',
        path: '/typed-auth-probe/staff/records/[id]',
        methods: ['GET'],
        load: async () => ({
          GET: staffHandler,
          openApi: {},
          metadata: { GET: { requireAuth: true, requireFeatures: ['probe.read'] } },
        }),
      },
    ]

    const startIndex = apiRouteFacades.length
    apiRouteFacades.push(...addedRoutes)

    try {
      const { route } = await loadHostRoute()
      const callRoute = (slug: string[], headers?: Record<string, string>) =>
        route.GET(new NextRequest(`http://localhost/api/${slug.join('/')}`, { headers }), {
          params: Promise.resolve({ slug }),
        })

      // 1. Customer route: denied credentials (missing, staff JWT, revoked session, forged wrong-tenant/org JWT)
      const staffJwt = signJwt({ sub: 'staff-1', tenantId: TENANT_A, orgId: ORG_A, email: 'staff@example.test' })
      const validCustomerJwt = signAudienceJwt(CUSTOMER_JWT_AUDIENCE, {
        sub: CUSTOMER_A_ID,
        sid: SESSION_A_ID,
        type: 'customer',
        tenantId: TENANT_A,
        orgId: ORG_A,
        email: 'customer-a@example.test',
        displayName: 'Customer A',
      })
      const revokedCustomerJwt = signAudienceJwt(CUSTOMER_JWT_AUDIENCE, {
        sub: CUSTOMER_A_ID,
        sid: SESSION_REVOKED_ID,
        type: 'customer',
        tenantId: TENANT_A,
        orgId: ORG_A,
        email: 'customer-a@example.test',
        displayName: 'Customer A',
      })
      const forgedTenantCustomerJwt = signAudienceJwt(CUSTOMER_JWT_AUDIENCE, {
        sub: CUSTOMER_A_ID,
        sid: SESSION_A_ID,
        type: 'customer',
        tenantId: TENANT_B,
        orgId: ORG_B,
        email: 'customer-a@example.test',
        displayName: 'Customer A',
      })

      expect((await callRoute(['typed-auth-probe', 'customer', 'records', 'rec-a'])).status).toBe(401)
      expect((await callRoute(['typed-auth-probe', 'customer', 'records', 'rec-a'], { authorization: `Bearer ${staffJwt}` })).status).toBe(401)
      expect((await callRoute(['typed-auth-probe', 'customer', 'records', 'rec-a'], { authorization: `Bearer ${revokedCustomerJwt}` })).status).toBe(401)
      expect((await callRoute(['typed-auth-probe', 'customer', 'records', 'rec-b'], { authorization: `Bearer ${forgedTenantCustomerJwt}` })).status).toBe(401)
      expect(customerHandler).not.toHaveBeenCalled()

      // 2. Customer route: valid caller (Bearer + cookie) and cross-tenant/org denial
      const customerOk = await callRoute(
        ['typed-auth-probe', 'customer', 'records', 'rec-a'],
        { authorization: `Bearer ${validCustomerJwt}` },
      )
      expect(customerOk.status).toBe(200)
      await expect(customerOk.json()).resolves.toMatchObject({
        record: { id: 'rec-a', tenantId: TENANT_A, organizationId: ORG_A },
        auth: null,
        customerSub: CUSTOMER_A_ID,
        dbContext: { kind: 'tenant', tenantId: TENANT_A },
      })

      const customerCookieOk = await callRoute(
        ['typed-auth-probe', 'customer', 'records', 'rec-a'],
        { cookie: `customer_auth_token=${encodeURIComponent(validCustomerJwt)}` },
      )
      expect(customerCookieOk.status).toBe(200)

      const customerCrossTenant = await callRoute(
        ['typed-auth-probe', 'customer', 'records', 'rec-b'],
        { authorization: `Bearer ${validCustomerJwt}` },
      )
      expect(customerCrossTenant.status).toBe(404)

      // 3. SCIM route: denied credentials (missing, staff JWT, inactive config, missing tenantId)
      const scimMissing = await callRoute(['typed-auth-probe', 'scim', 'records', 'rec-a'])
      expect(scimMissing.status).toBe(401)
      expect(scimMissing.headers.get('content-type')).toBe('application/scim+json')

      const scimWithStaffJwt = await callRoute(
        ['typed-auth-probe', 'scim', 'records', 'rec-a'],
        { authorization: `Bearer ${staffJwt}` },
      )
      expect(scimWithStaffJwt.status).toBe(401)
      expect(scimWithStaffJwt.headers.get('content-type')).toBe('application/scim+json')

      const scimInactive = await callRoute(
        ['typed-auth-probe', 'scim', 'records', 'rec-b'],
        { authorization: `Bearer ${rawScimTokenInactive}` },
      )
      expect(scimInactive.status).toBe(403)
      expect(scimInactive.headers.get('content-type')).toBe('application/scim+json')

      const scimNullTenant = await callRoute(
        ['typed-auth-probe', 'scim', 'records', 'rec-a'],
        { authorization: `Bearer ${rawScimTokenNullTenant}` },
      )
      expect(scimNullTenant.status).toBe(503)
      expect(scimNullTenant.headers.get('content-type')).toBe('application/scim+json')
      await expect(scimNullTenant.json()).resolves.toMatchObject({
        schemas: ['urn:ietf:params:scim:api:messages:2.0:Error'],
        status: '503',
      })
      expect(scimHandler).not.toHaveBeenCalled()

      // 4. SCIM route: valid caller, single shared request container, and cross-tenant/org isolation
      createRequestContainerMock.mockClear()
      const scimOk = await callRoute(
        ['typed-auth-probe', 'scim', 'records', 'rec-a'],
        { authorization: `Bearer ${rawScimTokenA}` },
      )
      expect(scimOk.status).toBe(200)
      expect(createRequestContainerMock).toHaveBeenCalledTimes(1)
      await expect(scimOk.json()).resolves.toMatchObject({
        record: { id: 'rec-a', tenantId: TENANT_A, organizationId: ORG_A },
        auth: null,
        ssoConfigId: 'sso-cfg-a',
        dbContext: { kind: 'tenant', tenantId: TENANT_A },
      })

      const scimCrossTenant = await callRoute(
        ['typed-auth-probe', 'scim', 'records', 'rec-b'],
        { authorization: `Bearer ${rawScimTokenA}` },
      )
      expect(scimCrossTenant.status).toBe(404)

      // 5. Custom route: handler owns authentication with no injected platform identity
      expect((await callRoute(['typed-auth-probe', 'custom', 'records', 'rec-a'])).status).toBe(401)
      const customOk = await callRoute(
        ['typed-auth-probe', 'custom', 'records', 'rec-a'],
        { 'x-custom-secret': 'valid-hook-sig' },
      )
      expect(customOk.status).toBe(200)
      await expect(customOk.json()).resolves.toEqual({
        auth: null,
        hasCustomerAuth: false,
        hasScimContext: false,
        dbContext: null,
      })

      // 6. In-process staff AI consumer against the exact discovered manifest
      const { createAiApiOperationRunner: createFreshRunner } = await import(
        '@open-mercato/shared/lib/ai/api-operation-runner'
      )
      const aiRunner = createFreshRunner({
        container: container as never,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        userId: 'staff-1',
        userFeatures: ['probe.read'],
        isSuperAdmin: true,
        tool: {
          name: 'probe_read',
          description: 'Read probe record',
          requiredFeatures: ['probe.read'],
          inputSchema: z.object({}),
          handler: async () => null,
        },
      })

      const customerCallsBeforeAi = customerHandler.mock.calls.length
      const scimCallsBeforeAi = scimHandler.mock.calls.length
      const customCallsBeforeAi = customHandler.mock.calls.length

      for (const mode of ['customer', 'scim', 'custom'] as const) {
        await expect(
          aiRunner.run({ method: 'GET', path: `/typed-auth-probe/${mode}/records/rec-a` }),
        ).resolves.toMatchObject({
          success: false,
          statusCode: 403,
          error: expect.stringContaining('[internal]'),
        })
      }
      expect(customerHandler).toHaveBeenCalledTimes(customerCallsBeforeAi)
      expect(scimHandler).toHaveBeenCalledTimes(scimCallsBeforeAi)
      expect(customHandler).toHaveBeenCalledTimes(customCallsBeforeAi)

      await expect(
        aiRunner.run({ method: 'GET', path: '/typed-auth-probe/staff/records/rec-a' }),
      ).resolves.toMatchObject({
        success: true,
        statusCode: 200,
        data: { ok: true, scope: 'staff' },
      })
      expect(staffHandler).toHaveBeenCalledTimes(1)
    } finally {
      await limiter.destroy()
      apiRouteFacades.splice(startIndex, addedRoutes.length)
      registry.registerApiRouteManifests([])
    }
  })
})
