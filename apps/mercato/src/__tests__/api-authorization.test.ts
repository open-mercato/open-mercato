import { NextRequest, NextResponse } from 'next/server'
import { resolveAuthFromRequestDetailed, shareDispatcherAuthResolution, TRUSTED_AUTH_CONTEXT_SYMBOL } from '@open-mercato/shared/lib/auth/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { registerTelemetryErrorReporter } from '@open-mercato/shared/lib/telemetry/runtime'
import { findApiRouteManifestMatch, type ApiRouteManifestEntry, type HttpMethod } from '@open-mercato/shared/modules/registry'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import * as oauthTokenRoute from '@open-mercato/enterprise/modules/agent_orchestrator/api/identity/token/route'
import { issueAgentToken } from '@open-mercato/enterprise/modules/agent_orchestrator/lib/identity/agentTokenService'
import { enforcePublicEndpointRateLimit } from '@open-mercato/enterprise/modules/agent_orchestrator/lib/guardrails/publicEndpointRateLimit'

jest.mock('@open-mercato/enterprise/modules/agent_orchestrator/lib/identity/agentTokenService', () => ({
  issueAgentToken: jest.fn(),
}))
jest.mock('@open-mercato/enterprise/modules/agent_orchestrator/lib/guardrails/publicEndpointRateLimit', () => ({
  enforcePublicEndpointRateLimit: jest.fn(),
}))
import { registerDatabaseRuntimeAdapter } from '@open-mercato/shared/lib/db/runtime'
import { getDatabaseRequest } from '@open-mercato/shared/lib/db/request'
import { currentTenantBoundaryScope, runWithTenantBoundary, type TenantBoundaryScope } from '@open-mercato/enterprise/lib/rls/runtime/scope'

// Mock bootstrap to prevent it from running during tests
jest.mock('@/bootstrap-api', () => ({
  bootstrap: jest.fn(),
  isBootstrapped: jest.fn(() => true),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => {
  const actual = jest.requireActual('@open-mercato/core/modules/directory/utils/organizationScope')
  return {
    ...actual,
    resolveFeatureCheckContext: jest.fn((...args: unknown[]) => actual.resolveFeatureCheckContext(...args)),
  }
})

// Import route handlers after bootstrap mock is set up
import { GET, POST, PUT, PATCH, DELETE } from '@/app/api/[...slug]/route'
import { resolveFeatureCheckContext } from '@open-mercato/core/modules/directory/utils/organizationScope'

// Mock the auth module
jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  attachTrustedAuthContext: jest.requireActual('@open-mercato/shared/lib/auth/server').attachTrustedAuthContext,
  TRUSTED_AUTH_CONTEXT_SYMBOL: jest.requireActual('@open-mercato/shared/lib/auth/server').TRUSTED_AUTH_CONTEXT_SYMBOL,
  resolveAuthFromRequestDetailed: jest.fn(),
  shareDispatcherAuthResolution: jest.fn(),
}))

// Mock DI container to provide rbacService
const mockRbac = {
  userHasAllFeatures: jest.fn<
    ReturnType<RbacService['userHasAllFeatures']>,
    Parameters<RbacService['userHasAllFeatures']>
  >(),
  loadAcl: jest.fn<
    ReturnType<RbacService['loadAcl']>,
    Parameters<RbacService['loadAcl']>
  >(),
  resolveFeatureOrganizationAccess: jest.fn<
    ReturnType<RbacService['resolveFeatureOrganizationAccess']>,
    Parameters<RbacService['resolveFeatureOrganizationAccess']>
  >(),
}
const mockOrganizationLookup: { em: { find: jest.Mock } | null } = { em: null }
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({
    resolve: <T>(key: string): T | null => {
      if (key === 'rbacService') return mockRbac as unknown as T
      if (key === 'em') return mockOrganizationLookup.em as unknown as T
      return null
    },
  }),
}))

type RouteMetadata = {
  requireAuth?: boolean
  requireRoles?: string[]
  requireFeatures?: string[]
}

function createResponseHandler(label: string) {
  return async () => new Response(`${label} success`)
}

const mockedRouteModule = {
  GET: createResponseHandler('GET'),
  POST: createResponseHandler('POST'),
  PUT: createResponseHandler('PUT'),
  PATCH: createResponseHandler('PATCH'),
  DELETE: createResponseHandler('DELETE'),
  metadata: {
    GET: {
      requireAuth: true,
      requireRoles: ['admin'],
      requireFeatures: ['example.todos.view'],
    },
    POST: {
      requireAuth: true,
      requireRoles: ['admin', 'superuser'],
      requireFeatures: ['example.todos.manage'],
    },
    PUT: {
      requireAuth: false,
    },
    PATCH: {
      requireAuth: true,
      requireRoles: ['user'],
    },
    DELETE: {
      requireAuth: true,
      requireRoles: ['superuser'],
    },
  },
}

const publicRouteModule = {
  GET: createResponseHandler('PUBLIC GET'),
  metadata: {
    GET: {
      requireAuth: false,
    },
  },
}

const missingMetadataRouteModule = {
  GET: createResponseHandler('MISSING METADATA GET'),
}

const emptyMetadataRouteModule = {
  GET: createResponseHandler('EMPTY METADATA GET'),
  metadata: {},
}

const topLevelPublicRouteModule = {
  POST: createResponseHandler('TOP LEVEL PUBLIC POST'),
  metadata: { requireAuth: false },
}

function getMockedApiRoutes(): ApiRouteManifestEntry[] {
  return [
    {
      moduleId: 'example',
      kind: 'route-file',
      path: '/example/test',
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
      load: async () => mockedRouteModule,
    },
    {
      moduleId: 'example',
      kind: 'route-file',
      path: '/example/public',
      methods: ['GET'],
      load: async () => publicRouteModule,
    },
    {
      moduleId: 'example',
      kind: 'route-file',
      path: '/example/missing-metadata',
      methods: ['GET'],
      load: async () => missingMetadataRouteModule,
    },
    {
      moduleId: 'example',
      kind: 'route-file',
      path: '/example/empty-metadata',
      methods: ['GET'],
      load: async () => emptyMetadataRouteModule,
    },
    {
      moduleId: 'example',
      kind: 'route-file',
      path: '/example/top-level-public',
      methods: ['POST'],
      load: async () => topLevelPublicRouteModule,
    },
    {
      moduleId: 'agent_orchestrator',
      kind: 'route-file',
      path: '/agent_orchestrator/identity/token',
      methods: ['POST'],
      load: async () => oauthTokenRoute,
    },
  ]
}

// Mock manifest-based API routing
jest.mock('@/.mercato/generated/api-route-shards.generated', () => ({
  apiRouteFacades: getMockedApiRoutes(),
}))

jest.mock('@/.mercato/generated/backend-routes.generated', () => ({
  backendRoutes: [],
}))

jest.mock('@open-mercato/shared/modules/registry', () => {
  const actual = jest.requireActual('@open-mercato/shared/modules/registry')
  return {
    ...actual,
    registerBackendRouteManifests: jest.fn(),
    findApiRouteManifestMatch: jest.fn((_routes: ApiRouteManifestEntry[], method: HttpMethod, pathname: string) => {
      const route = getMockedApiRoutes().find((entry) => entry.path === pathname && entry.methods.includes(method))
      return route ? { route, params: {} } : undefined
    }),
  }
})

function getMockedModules() {
  return [{
    id: 'example',
    apis: [{
      path: '/example/test',
      handlers: {
        GET: mockedRouteModule.GET,
        POST: mockedRouteModule.POST,
        PUT: mockedRouteModule.PUT,
        PATCH: mockedRouteModule.PATCH,
        DELETE: mockedRouteModule.DELETE,
      },
      metadata: mockedRouteModule.metadata,
    }],
    metadata: {
      GET: mockedRouteModule.metadata.GET,
      POST: mockedRouteModule.metadata.POST,
      PUT: mockedRouteModule.metadata.PUT,
      PATCH: mockedRouteModule.metadata.PATCH,
      DELETE: mockedRouteModule.metadata.DELETE,
    },
  }]
}

// Register modules for the registration-based pattern
import { registerModules } from '@open-mercato/shared/lib/i18n/server'
registerModules(getMockedModules() as any)

const mockResolveAuthFromRequestDetailed = resolveAuthFromRequestDetailed as jest.MockedFunction<typeof resolveAuthFromRequestDetailed>
const mockShareDispatcherAuthResolution = shareDispatcherAuthResolution as jest.MockedFunction<typeof shareDispatcherAuthResolution>

function authenticatedAuth(roles: string[] | undefined, email = 'user@test.com') {
  return {
    auth: {
      sub: 'user1',
      tenantId: 'tenant1',
      orgId: 'org1',
      email,
      roles,
    },
    status: 'authenticated' as const,
  }
}

describe('dispatcher database invocation ownership', () => {
  const tenantA = '22222222-2222-4222-8222-222222222222'
  const tenantB = '44444444-4444-4444-8444-444444444444'
  const runtimeKey = Symbol.for('@open-mercato/shared.databaseRuntime.v1')
  const globals = globalThis as Record<symbol, unknown>

  beforeEach(() => {
    jest.clearAllMocks()
    delete globals[runtimeKey]
    registerDatabaseRuntimeAdapter({
      id: 'dispatcher-test', version: '1', configurationKey: 'dispatcher-test',
      configurePool: () => { throw new Error('[internal] No database pool in this test') },
      run: runWithTenantBoundary,
    })
    mockRbac.userHasAllFeatures.mockResolvedValue(true)
    mockRbac.resolveFeatureOrganizationAccess.mockResolvedValue({ unrestricted: true, filterOrganizationIds: () => [] })
  })

  afterEach(() => {
    jest.restoreAllMocks()
    delete globals[runtimeKey]
  })

  it('isolates concurrent selected-tenant authorization and handlers and revokes their separate tokens', async () => {
    const captured: TenantBoundaryScope[] = []
    mockResolveAuthFromRequestDetailed.mockImplementation(async (request) => ({
      status: 'authenticated',
      auth: { sub: '11111111-1111-4111-8111-111111111111', tenantId: new URL(request.url).searchParams.get('selected'), actorTenantId: tenantA, orgId: null, isSuperAdmin: true },
    }))
    mockRbac.userHasAllFeatures.mockImplementation(async (_subject, _features, options) => {
      expect(currentTenantBoundaryScope()?.context.tenantId).toBe(options?.tenantId)
      return true
    })
    jest.spyOn(mockedRouteModule, 'GET').mockImplementation(async (...arguments_: unknown[]) => {
      const scope = currentTenantBoundaryScope()
      expect(scope?.context.kind).toBe('tenant')
      captured.push(scope!)
      const request = arguments_[0] as Request
      expect(getDatabaseRequest()).toBe(request)
      expect((request as unknown as Record<symbol, unknown>)[TRUSTED_AUTH_CONTEXT_SYMBOL]).toMatchObject({ status: 'authenticated' })
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(currentTenantBoundaryScope()?.invocation.token).toBe(scope?.invocation.token)
      return new Response(scope?.context.tenantId)
    })
    const results = await Promise.all([tenantA, tenantB].map(async (tenantId) => {
      const request = new NextRequest(`http://localhost/api/example/test?selected=${tenantId}`, { headers: { 'x-tenant-id': 'untrusted' } })
      const response = await GET(request, { params: Promise.resolve({ slug: ['example', 'test'] }) })
      return response.text()
    }))
    expect(results).toEqual([tenantA, tenantB])
    expect(new Set(captured.map((scope) => scope.invocation.token)).size).toBe(2)
    expect(captured.every((scope) => !scope.invocation.isActive())).toBe(true)
    expect(currentTenantBoundaryScope()).toBeUndefined()
  })

  it('does not derive a public-route tenant from request headers or query values', async () => {
    mockResolveAuthFromRequestDetailed.mockResolvedValue({ auth: null, status: 'missing' })
    jest.spyOn(publicRouteModule, 'GET').mockImplementation(async () => {
      expect(currentTenantBoundaryScope()).toBeUndefined()
      return new Response('public identity')
    })
    const request = new NextRequest(`http://localhost/api/example/public?tenantId=${tenantB}`, { headers: { 'x-tenant-id': tenantB } })
    const response = await GET(request, { params: Promise.resolve({ slug: ['example', 'public'] }) })
    expect(await response.text()).toBe('public identity')
  })

  it.each([true, false])('runs the OAuth quota without resolving staff or API-key credentials (limited=%s)', async (limited) => {
    const calls: string[] = []
    jest.mocked(enforcePublicEndpointRateLimit).mockImplementationOnce(async () => {
      expect(getDatabaseRequest()).toBe(request)
      expect(currentTenantBoundaryScope()).toBeUndefined()
      calls.push('quota')
      return limited ? NextResponse.json({ error: 'quota used' }, { status: 429 }) : null
    })
    jest.mocked(issueAgentToken).mockImplementation(async () => {
      calls.push('oauth')
      return null
    })
    const slug = ['agent_orchestrator', 'identity', 'token']
    const request = new NextRequest(`http://localhost:3001/api/${slug.join('/')}`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer fixture-staff-token',
        'x-api-key': 'fixture-api-key',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        grant_type: 'client_credentials',
        client_id: '11111111-1111-4111-8111-111111111111',
        client_secret: 'fixture-oauth-secret',
      }),
    })

    const response = await POST(request, { params: Promise.resolve({ slug }) })

    expect(response.status).toBe(limited ? 429 : 401)
    if (!limited) expect(await response.json()).toEqual({ error: 'invalid_client' })
    expect(calls).toEqual(limited ? ['quota'] : ['quota', 'oauth'])
    expect(mockResolveAuthFromRequestDetailed).not.toHaveBeenCalled()
  })

  it('rejects a malformed selected identity before authorization or handler work', async () => {
    mockResolveAuthFromRequestDetailed.mockResolvedValue({
      status: 'authenticated', auth: { sub: 'user', tenantId: 'invalid-selection', orgId: null, isSuperAdmin: true },
    })
    const handler = jest.spyOn(mockedRouteModule, 'GET')
    const response = await GET(new NextRequest('http://localhost/api/example/test'), { params: Promise.resolve({ slug: ['example', 'test'] }) })
    expect(response.status).toBe(403)
    expect(mockRbac.userHasAllFeatures).not.toHaveBeenCalled()
    expect(handler).not.toHaveBeenCalled()
  })
})

describe('API Route Authorization', () => {
  let consoleWarnSpy: jest.SpyInstance

  beforeAll(() => {
    consoleWarnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterAll(() => {
    consoleWarnSpy.mockRestore()
  })

  beforeEach(() => {
    jest.clearAllMocks()
    mockResolveAuthFromRequestDetailed.mockResolvedValue({ auth: null, status: 'missing' })
    mockOrganizationLookup.em = null
    mockRbac.userHasAllFeatures.mockResolvedValue(true)
    mockRbac.loadAcl.mockResolvedValue({
      isSuperAdmin: false,
      features: [],
      organizations: null,
    })
  })

  it.each([
    { requireAuth: true },
    { requireAuth: false, requireFeatures: ['example.todos.view'] },
  ])('keeps platform authentication when a guarded route opts out (%j)', async (guards) => {
    jest.mocked(findApiRouteManifestMatch).mockReturnValueOnce({
      params: {},
      route: {
        moduleId: 'example',
        kind: 'route-file',
        path: '/example/guarded',
        methods: ['GET'],
        load: async () => ({ GET: createResponseHandler('guarded'), metadata: { GET: { ...guards, skipPlatformAuth: true } } }),
      },
    })
    const request = new NextRequest('http://localhost:3001/api/example/guarded')

    const response = await GET(request, { params: Promise.resolve({ slug: ['example', 'guarded'] }) })

    expect(response.status).toBe(401)
    expect(mockResolveAuthFromRequestDetailed).toHaveBeenCalledWith(request)
  })

  describe('GET /example/test', () => {
    it('should allow access with admin role', async () => {
      mockResolveAuthFromRequestDetailed.mockResolvedValue(authenticatedAuth(['admin'], 'admin@test.com'))

      const request = new NextRequest('http://localhost:3001/api/example/test')
      const response = await GET(request, { params: Promise.resolve({ slug: ['example', 'test'] }) })

      expect(response.status).toBe(200)
      expect(await response.text()).toBe('GET success')
    })

    it('should deny access without authentication', async () => {
      mockResolveAuthFromRequestDetailed.mockResolvedValue({ auth: null, status: 'missing' })

      const request = new NextRequest('http://localhost:3001/api/example/test')
      const response = await GET(request, { params: Promise.resolve({ slug: ['example', 'test'] }) })

      expect(response.status).toBe(401)
      expect(await response.json()).toEqual({ error: 'Unauthorized' })
    })

    it('should allow access regardless of role when required features pass (requireRoles is advisory only)', async () => {
      mockResolveAuthFromRequestDetailed.mockResolvedValue(authenticatedAuth(['user']))

      const request = new NextRequest('http://localhost:3001/api/example/test')
      const response = await GET(request, { params: Promise.resolve({ slug: ['example', 'test'] }) })

      expect(response.status).toBe(200)
      expect(await response.text()).toBe('GET success')
    })

    it('loads the ACL once and logs only request context for missing features', async () => {
      jest.mocked(findApiRouteManifestMatch).mockReturnValueOnce({
        params: {},
        route: {
          moduleId: 'example',
          kind: 'route-file',
          path: '/example/guarded',
          methods: ['GET'],
          load: async () => ({
            GET: createResponseHandler('guarded'),
            metadata: { GET: { requireAuth: true, requireFeatures: ['example.todos.view'] } },
          }),
        },
      })
      mockResolveAuthFromRequestDetailed.mockResolvedValue(authenticatedAuth(['admin'], 'admin@test.com'))
      jest.mocked(resolveFeatureCheckContext).mockResolvedValueOnce({
        organizationId: 'scoped-org',
        scope: { selectedId: 'scoped-org', filterIds: ['scoped-org'], allowedIds: ['scoped-org'], tenantId: 'tenant1' },
        allowedOrganizationIds: ['scoped-org'],
      })
      mockRbac.userHasAllFeatures.mockImplementationOnce(async (userId, _features, scope) => {
        await mockRbac.loadAcl(userId, scope)
        return false
      })
      const debugSpy = jest.spyOn(createLogger('api'), 'debug').mockImplementation(() => {})
      const warnSpy = jest.spyOn(createLogger('api'), 'warn').mockImplementation(() => {})
      consoleWarnSpy.mockClear()

      const request = new NextRequest('http://localhost:3001/api/example/guarded')

      try {
        const response = await GET(request, { params: Promise.resolve({ slug: ['example', 'guarded'] }) })

        expect(response.status).toBe(403)
        await expect(response.json()).resolves.toEqual({ error: 'Forbidden', requiredFeatures: ['example.todos.view'] })
        expect(mockRbac.loadAcl).toHaveBeenCalledTimes(1)
        expect(debugSpy).toHaveBeenCalledTimes(1)
        expect(debugSpy).toHaveBeenCalledWith('Forbidden - missing required features', {
          path: '/api/example/guarded',
          method: 'GET',
          userId: 'user1',
          tenantId: 'tenant1',
          organizationId: 'scoped-org',
          requiredFeatures: ['example.todos.view'],
        })
        expect(warnSpy).not.toHaveBeenCalled()
        expect(consoleWarnSpy).not.toHaveBeenCalled()
      } finally {
        debugSpy.mockRestore()
        warnSpy.mockRestore()
      }
    })

    it('still returns 403 when denial diagnostic logging throws', async () => {
      mockResolveAuthFromRequestDetailed.mockResolvedValue(authenticatedAuth(['admin'], 'admin@test.com'))
      mockRbac.userHasAllFeatures.mockResolvedValueOnce(false)
      const debugSpy = jest.spyOn(createLogger('api'), 'debug').mockImplementation(() => {
        throw new Error('[internal] logger sink failed')
      })

      try {
        const request = new NextRequest('http://localhost:3001/api/example/test')
        const response = await GET(request, { params: Promise.resolve({ slug: ['example', 'test'] }) })

        expect(response.status).toBe(403)
        await expect(response.json()).resolves.toEqual({ error: 'Forbidden', requiredFeatures: ['example.todos.view'] })
        expect(mockRbac.loadAcl).not.toHaveBeenCalled()
      } finally {
        debugSpy.mockRestore()
      }
    })

    it('returns a retryable 503 without invoking the protected route when organization scope cannot be resolved', async () => {
      mockResolveAuthFromRequestDetailed.mockResolvedValue(authenticatedAuth(['admin']))
      const error = new Error('[internal] organization scope unavailable')
      jest.mocked(resolveFeatureCheckContext).mockRejectedValueOnce(error)
      const reportError = jest.fn()
      const unregister = registerTelemetryErrorReporter(reportError)
      const request = new NextRequest('http://localhost:3001/api/example/test')

      try {
        const response = await GET(request, { params: Promise.resolve({ slug: ['example', 'test'] }) })

        expect(response.status).toBe(503)
        expect(response.headers.get('retry-after')).toBe('2')
        expect(response.headers.has('set-cookie')).toBe(false)
        await expect(response.json()).resolves.toMatchObject({ code: 'organization_scope_unavailable' })
        expect(mockRbac.userHasAllFeatures).not.toHaveBeenCalled()
        expect(reportError).toHaveBeenCalledWith(error, {
          module: 'api',
          code: 'api.organization_scope_resolution_failed',
        })
      } finally {
        unregister()
      }
    })

    it('denies a caller with no organization when feature narrowing approves no organization', async () => {
      mockResolveAuthFromRequestDetailed.mockResolvedValue(authenticatedAuth(['admin'], 'admin@test.com'))
      ;(resolveFeatureCheckContext as jest.Mock).mockResolvedValueOnce({
        organizationId: null,
        scope: { selectedId: null, filterIds: [], allowedIds: [], tenantId: 'tenant1' },
        allowedOrganizationIds: [],
      })

      const request = new NextRequest('http://localhost:3001/api/example/test')
      const response = await GET(request, { params: Promise.resolve({ slug: ['example', 'test'] }) })

      expect(response.status).toBe(403)
      expect(mockRbac.userHasAllFeatures).not.toHaveBeenCalled()
    })

    it('still checks features for a caller with no organization whose scope is unrestricted', async () => {
      mockResolveAuthFromRequestDetailed.mockResolvedValue(authenticatedAuth(['admin'], 'admin@test.com'))
      ;(resolveFeatureCheckContext as jest.Mock).mockResolvedValueOnce({
        organizationId: null,
        scope: { selectedId: null, filterIds: null, allowedIds: null, tenantId: 'tenant1' },
        allowedOrganizationIds: null,
      })

      const request = new NextRequest('http://localhost:3001/api/example/test')
      const response = await GET(request, { params: Promise.resolve({ slug: ['example', 'test'] }) })

      expect(response.status).toBe(200)
      expect(mockRbac.userHasAllFeatures).toHaveBeenCalledWith('user1', ['example.todos.view'], { tenantId: 'tenant1', organizationId: null })
    })

    it('should enforce top-level metadata for route files when method metadata is absent', async () => {
      const originalMetadata = mockedRouteModule.metadata
      mockedRouteModule.metadata = {
        requireAuth: true,
        requireFeatures: ['example.todos.view'],
      } as RouteMetadata & typeof mockedRouteModule.metadata

      try {
        mockResolveAuthFromRequestDetailed.mockResolvedValue(authenticatedAuth(['admin'], 'admin@test.com'))
        mockRbac.userHasAllFeatures.mockResolvedValueOnce(false)

        const request = new NextRequest('http://localhost:3001/api/example/test')
        const response = await GET(request, { params: Promise.resolve({ slug: ['example', 'test'] }) })

        expect(response.status).toBe(403)
        await expect(response.json()).resolves.toMatchObject({ error: 'Forbidden' })
        expect(mockRbac.userHasAllFeatures).toHaveBeenCalledWith(
          'user1',
          ['example.todos.view'],
          expect.objectContaining({ tenantId: 'tenant1' }),
        )
      } finally {
        mockedRouteModule.metadata = originalMetadata
      }
    })
  })

  describe('POST /example/test', () => {
    it('should allow access with admin role', async () => {
      mockResolveAuthFromRequestDetailed.mockResolvedValue(authenticatedAuth(['admin'], 'admin@test.com'))

      const request = new NextRequest('http://localhost:3001/api/example/test', { method: 'POST' })
      const response = await POST(request, { params: Promise.resolve({ slug: ['example', 'test'] }) })

      expect(response.status).toBe(200)
      expect(await response.text()).toBe('POST success')
    })

    it('should allow access with superuser role', async () => {
      mockResolveAuthFromRequestDetailed.mockResolvedValue(authenticatedAuth(['superuser'], 'superuser@test.com'))

      const request = new NextRequest('http://localhost:3001/api/example/test', { method: 'POST' })
      const response = await POST(request, { params: Promise.resolve({ slug: ['example', 'test'] }) })

      // Clone the response before any assertions to avoid "Body has already been read" error
      const responseClone = response.clone()
      
      expect(response.status).toBe(200)
      const text = await responseClone.text()
      expect(text).toBe('POST success')
    })

    it('should allow access regardless of role when required features pass (requireRoles is advisory only)', async () => {
      mockResolveAuthFromRequestDetailed.mockResolvedValue(authenticatedAuth(['user']))

      const request = new NextRequest('http://localhost:3001/api/example/test', { method: 'POST' })
      const response = await POST(request, { params: Promise.resolve({ slug: ['example', 'test'] }) })

      expect(response.status).toBe(200)
      expect(await response.text()).toBe('POST success')
    })

    it('should deny access when required features are missing on POST', async () => {
      mockResolveAuthFromRequestDetailed.mockResolvedValue(authenticatedAuth(['admin'], 'admin@test.com'))
      mockRbac.userHasAllFeatures.mockResolvedValueOnce(false)

      const request = new NextRequest('http://localhost:3001/api/example/test', { method: 'POST' })
      const response = await POST(request, { params: Promise.resolve({ slug: ['example', 'test'] }) })

      expect(response.status).toBe(403)
      await expect(response.json()).resolves.toMatchObject({ error: 'Forbidden' })
    })
  })

  describe('PUT /example/test', () => {
    it('should allow access without authentication when requireAuth is false', async () => {
      mockResolveAuthFromRequestDetailed.mockResolvedValue({ auth: null, status: 'missing' })

      const request = new NextRequest('http://localhost:3001/api/example/test', { method: 'PUT' })
      const response = await PUT(request, { params: Promise.resolve({ slug: ['example', 'test'] }) })

      expect(response.status).toBe(200)
      expect(await response.text()).toBe('PUT success')
    })
  })

  describe('GET /example/public', () => {
    it('should allow anonymous access only when requireAuth is explicitly false', async () => {
      mockResolveAuthFromRequestDetailed.mockResolvedValue({ auth: null, status: 'missing' })

      const request = new NextRequest('http://localhost:3001/api/example/public')
      const response = await GET(request, { params: Promise.resolve({ slug: ['example', 'public'] }) })

      expect(response.status).toBe(200)
      expect(await response.text()).toBe('PUBLIC GET success')
    })
  })

  describe('GET /example/missing-metadata', () => {
    it('should deny anonymous access when route metadata is missing (secure by default)', async () => {
      mockResolveAuthFromRequestDetailed.mockResolvedValue({ auth: null, status: 'missing' })

      const request = new NextRequest('http://localhost:3001/api/example/missing-metadata')
      const response = await GET(request, { params: Promise.resolve({ slug: ['example', 'missing-metadata'] }) })

      expect(response.status).toBe(401)
      expect(await response.json()).toEqual({ error: 'Unauthorized' })
    })

    it('should allow authenticated access when route metadata is missing', async () => {
      mockResolveAuthFromRequestDetailed.mockResolvedValue(authenticatedAuth(['user']))

      const request = new NextRequest('http://localhost:3001/api/example/missing-metadata')
      const response = await GET(request, { params: Promise.resolve({ slug: ['example', 'missing-metadata'] }) })

      expect(response.status).toBe(200)
      expect(await response.text()).toBe('MISSING METADATA GET success')
    })
  })

  describe('GET /example/empty-metadata', () => {
    it('should deny anonymous access when metadata is an empty object (secure by default)', async () => {
      mockResolveAuthFromRequestDetailed.mockResolvedValue({ auth: null, status: 'missing' })

      const request = new NextRequest('http://localhost:3001/api/example/empty-metadata')
      const response = await GET(request, { params: Promise.resolve({ slug: ['example', 'empty-metadata'] }) })

      expect(response.status).toBe(401)
      expect(await response.json()).toEqual({ error: 'Unauthorized' })
    })

    it('should allow authenticated access when metadata is an empty object', async () => {
      mockResolveAuthFromRequestDetailed.mockResolvedValue(authenticatedAuth(['user']))

      const request = new NextRequest('http://localhost:3001/api/example/empty-metadata')
      const response = await GET(request, { params: Promise.resolve({ slug: ['example', 'empty-metadata'] }) })

      expect(response.status).toBe(200)
      expect(await response.text()).toBe('EMPTY METADATA GET success')
    })
  })

  describe('POST /example/top-level-public', () => {
    it('should allow anonymous access when top-level requireAuth is false (login/signup pattern)', async () => {
      mockResolveAuthFromRequestDetailed.mockResolvedValue({ auth: null, status: 'missing' })

      const request = new NextRequest('http://localhost:3001/api/example/top-level-public', { method: 'POST' })
      const response = await POST(request, { params: Promise.resolve({ slug: ['example', 'top-level-public'] }) })

      expect(response.status).toBe(200)
      expect(await response.text()).toBe('TOP LEVEL PUBLIC POST success')
    })
  })

  describe('PATCH /example/test', () => {
    it('should allow access with user role', async () => {
      mockResolveAuthFromRequestDetailed.mockResolvedValue(authenticatedAuth(['user']))

      const request = new NextRequest('http://localhost:3001/api/example/test', { method: 'PATCH' })
      const response = await PATCH(request, { params: Promise.resolve({ slug: ['example', 'test'] }) })

      expect(response.status).toBe(200)
      expect(await response.text()).toBe('PATCH success')
    })
  })

  describe('DELETE /example/test', () => {
    it('should allow access with superuser role', async () => {
      mockResolveAuthFromRequestDetailed.mockResolvedValue(authenticatedAuth(['superuser'], 'superuser@test.com'))

      const request = new NextRequest('http://localhost:3001/api/example/test', { method: 'DELETE' })
      const response = await DELETE(request, { params: Promise.resolve({ slug: ['example', 'test'] }) })

      expect(response.status).toBe(200)
      expect(await response.text()).toBe('DELETE success')
    })

    it('should allow any authenticated user when only deprecated requireRoles is set (no feature gate)', async () => {
      // DELETE declares only `requireRoles: ['superuser']`. Because role-name guards are
      // deprecated and advisory-only, a non-superuser authenticated caller is now allowed
      // through — privileged endpoints MUST add a `requireFeatures` gate instead.
      mockResolveAuthFromRequestDetailed.mockResolvedValue(authenticatedAuth(['admin'], 'admin@test.com'))

      const request = new NextRequest('http://localhost:3001/api/example/test', { method: 'DELETE' })
      const response = await DELETE(request, { params: Promise.resolve({ slug: ['example', 'test'] }) })

      expect(response.status).toBe(200)
      expect(await response.text()).toBe('DELETE success')
    })
  })

  describe('Dispatcher auth reuse (#2958)', () => {
    it('shares its auth resolution on the request object the handler receives, before the handler runs', async () => {
      const resolution = authenticatedAuth(['admin'], 'admin@test.com')
      mockResolveAuthFromRequestDetailed.mockResolvedValue(resolution)
      const originalGet = mockedRouteModule.GET
      const handlerRequests: Request[] = []
      mockedRouteModule.GET = async (...args: unknown[]) => {
        handlerRequests.push(args[0] as Request)
        expect(mockShareDispatcherAuthResolution).toHaveBeenCalledTimes(1)
        return new Response('GET success')
      }

      try {
        const request = new NextRequest('http://localhost:3001/api/example/test')
        const response = await GET(request, { params: Promise.resolve({ slug: ['example', 'test'] }) })

        expect(response.status).toBe(200)
        expect(handlerRequests).toHaveLength(1)
        expect(mockShareDispatcherAuthResolution).toHaveBeenCalledWith(handlerRequests[0], resolution)
        expect(handlerRequests[0]).toBe(request)
      } finally {
        mockedRouteModule.GET = originalGet
      }
    })
  })

  describe('Non-existent routes', () => {
    it('should return 404 for non-existent routes', async () => {
      const request = new NextRequest('http://localhost:3001/api/nonexistent')
      const response = await GET(request, { params: Promise.resolve({ slug: ['nonexistent'] }) })

      expect(response.status).toBe(404)
      expect(await response.json()).toEqual({ error: 'Not Found' })
    })
  })

  describe('Edge cases', () => {
    it('should not deny on an empty roles array when required features pass', async () => {
      mockResolveAuthFromRequestDetailed.mockResolvedValue(authenticatedAuth([]))

      const request = new NextRequest('http://localhost:3001/api/example/test')
      const response = await GET(request, { params: Promise.resolve({ slug: ['example', 'test'] }) })

      expect(response.status).toBe(200)
      expect(await response.text()).toBe('GET success')
    })

    it('should not deny on undefined roles when required features pass', async () => {
      mockResolveAuthFromRequestDetailed.mockResolvedValue(authenticatedAuth(undefined))

      const request = new NextRequest('http://localhost:3001/api/example/test')
      const response = await GET(request, { params: Promise.resolve({ slug: ['example', 'test'] }) })

      expect(response.status).toBe(200)
      expect(await response.text()).toBe('GET success')
    })

    it('should handle empty requireRoles array', async () => {
      // This would require a different mock setup, but tests the logic
      mockResolveAuthFromRequestDetailed.mockResolvedValue(authenticatedAuth(['admin']))

      const request = new NextRequest('http://localhost:3001/api/example/test')
      const response = await GET(request, { params: Promise.resolve({ slug: ['example', 'test'] }) })

      // Should still work because user has admin role
      expect(response.status).toBe(200)
    })

    it('should clear stale auth cookies when auth context is invalid', async () => {
      mockResolveAuthFromRequestDetailed.mockResolvedValue({ auth: null, status: 'invalid' })

      const request = new NextRequest('http://localhost:3001/api/example/test')
      const response = await GET(request, { params: Promise.resolve({ slug: ['example', 'test'] }) })

      expect(response.status).toBe(401)
      const setCookie = response.headers.get('set-cookie') || ''
      expect(setCookie).toContain('auth_token=;')
      expect(setCookie).toContain('session_token=;')
    })

    it('should clear __Host- prefixed auth cookies with Secure when OM_SESSION_COOKIE_PREFIX=__Host-', async () => {
      const prev = process.env.OM_SESSION_COOKIE_PREFIX
      process.env.OM_SESSION_COOKIE_PREFIX = '__Host-'
      mockResolveAuthFromRequestDetailed.mockResolvedValue({ auth: null, status: 'invalid' })
      try {
        const request = new NextRequest('https://app.example.test/api/example/test')
        const response = await GET(request, { params: Promise.resolve({ slug: ['example', 'test'] }) })

        expect(response.status).toBe(401)
        const setCookies = response.headers.getSetCookie()
        const authClear = setCookies.find((entry) => entry.startsWith('__Host-auth_token=;'))
        const sessionClear = setCookies.find((entry) => entry.startsWith('__Host-session_token=;'))
        expect(authClear).toContain('Secure')
        expect(authClear).toContain('Path=/')
        expect(sessionClear).toContain('Secure')
        expect(sessionClear).toContain('Path=/')
      } finally {
        if (prev === undefined) delete process.env.OM_SESSION_COOKIE_PREFIX
        else process.env.OM_SESSION_COOKIE_PREFIX = prev
      }
    })

    it('returns 429 with retry guidance without clearing cookies when API-key verification is throttled', async () => {
      mockResolveAuthFromRequestDetailed.mockResolvedValue({ auth: null, status: 'error', retryAfterMs: 1200 })
      const request = new NextRequest('http://localhost:3001/api/example/test')
      const response = await GET(request, { params: Promise.resolve({ slug: ['example', 'test'] }) })
      expect(response.status).toBe(429)
      expect(response.headers.get('retry-after')).toBe('2')
      expect(response.headers.get('x-om-api-key-verification-throttled')).toBe('1')
      expect(response.headers.get('set-cookie')).toBeNull()
    })

    it('should return a retryable 503 and preserve cookies on a transient auth-resolution failure (issue #4176 — no mass logout)', async () => {
      mockResolveAuthFromRequestDetailed.mockResolvedValue({ auth: null, status: 'error' })

      const request = new NextRequest('http://localhost:3001/api/example/test')
      const response = await GET(request, { params: Promise.resolve({ slug: ['example', 'test'] }) })

      expect(response.status).toBe(503)
      expect(response.headers.get('retry-after')).toBe('2')
      expect(response.headers.get('x-om-api-key-verification-throttled')).toBeNull()
      const setCookie = response.headers.get('set-cookie') || ''
      expect(setCookie).not.toContain('auth_token=;')
      expect(setCookie).not.toContain('session_token=;')
    })
  })

  describe('Organization scope that resolves to no organization', () => {
    const staleOrganizationId = '11111111-1111-4111-8111-111111111111'
    const liveOrganizationId = '22222222-2222-4222-8222-222222222222'

    function restrictActorTo(organizationIds: string[], existingOrganizationIds: string[]) {
      mockResolveAuthFromRequestDetailed.mockResolvedValue({
        auth: { sub: 'user1', tenantId: 'tenant1', orgId: null, email: 'user@test.com', roles: ['admin'] },
        status: 'authenticated' as const,
      })
      mockRbac.loadAcl.mockResolvedValue({
        isSuperAdmin: false,
        features: ['example.*'],
        organizations: organizationIds,
      })
      mockRbac.resolveFeatureOrganizationAccess.mockResolvedValue({
        unrestricted: true,
        filterOrganizationIds: (organizations) => organizations.map((organization) => organization.id),
      })
      mockOrganizationLookup.em = {
        find: jest.fn(async () => existingOrganizationIds.map((id) => ({ id, descendantIds: [], ancestorIds: [] }))),
      }
    }

    it('denies a feature-gated route when every organization in the ACL list no longer resolves, even though the feature check itself passes', async () => {
      restrictActorTo([staleOrganizationId], [])

      const request = new NextRequest('http://localhost:3001/api/example/test')
      const response = await GET(request, { params: Promise.resolve({ slug: ['example', 'test'] }) })

      expect(response.status).toBe(403)
      await expect(response.json()).resolves.toMatchObject({ error: 'Forbidden' })
      expect(mockRbac.userHasAllFeatures).not.toHaveBeenCalled()
    })

    it('denies writes for the same stale scope', async () => {
      restrictActorTo([staleOrganizationId], [])

      const request = new NextRequest('http://localhost:3001/api/example/test', { method: 'POST' })
      const response = await POST(request, { params: Promise.resolve({ slug: ['example', 'test'] }) })

      expect(response.status).toBe(403)
    })

    it('still allows the route when at least one organization in the ACL list resolves', async () => {
      restrictActorTo([staleOrganizationId, liveOrganizationId], [liveOrganizationId])

      const request = new NextRequest('http://localhost:3001/api/example/test')
      const response = await GET(request, { params: Promise.resolve({ slug: ['example', 'test'] }) })

      expect(response.status).toBe(200)
    })
  })

  describe('Deprecated requireRoles is advisory only (security: role names are spoofable)', () => {
    it('does not grant access via a spoofed role when the required feature is missing', async () => {
      // GET declares `requireRoles: ['admin']` + `requireFeatures: ['example.todos.view']`.
      // A tenant admin who renames/creates a role literally named "admin" must NOT pass:
      // role-name matching is ignored, and the missing feature grant still denies.
      mockResolveAuthFromRequestDetailed.mockResolvedValue(authenticatedAuth(['admin'], 'spoofer@test.com'))
      mockRbac.userHasAllFeatures.mockResolvedValueOnce(false)

      const request = new NextRequest('http://localhost:3001/api/example/test')
      const response = await GET(request, { params: Promise.resolve({ slug: ['example', 'test'] }) })

      expect(response.status).toBe(403)
      await expect(response.json()).resolves.toMatchObject({ error: 'Forbidden' })
    })

    it('does not include requiredRoles in the 403 body (role guard no longer participates)', async () => {
      mockResolveAuthFromRequestDetailed.mockResolvedValue(authenticatedAuth(['admin'], 'admin@test.com'))
      mockRbac.userHasAllFeatures.mockResolvedValueOnce(false)

      const request = new NextRequest('http://localhost:3001/api/example/test')
      const response = await GET(request, { params: Promise.resolve({ slug: ['example', 'test'] }) })

      const body = await response.json()
      expect(body).not.toHaveProperty('requiredRoles')
      expect(body).toMatchObject({ error: 'Forbidden', requiredFeatures: ['example.todos.view'] })
    })

    it('allows an authenticated caller whose roles do not match the deprecated requireRoles list', async () => {
      // DELETE declares only `requireRoles: ['superuser']`. A caller without that role name
      // is now allowed through because the role guard is advisory only — there is no feature
      // gate, so any authenticated user passes. (Privileged routes MUST add `requireFeatures`.)
      mockResolveAuthFromRequestDetailed.mockResolvedValue(authenticatedAuth(['viewer'], 'viewer@test.com'))

      const request = new NextRequest('http://localhost:3001/api/example/test', { method: 'DELETE' })
      const response = await DELETE(request, { params: Promise.resolve({ slug: ['example', 'test'] }) })

      expect(response.status).toBe(200)
      expect(await response.text()).toBe('DELETE success')
    })
  })
})
