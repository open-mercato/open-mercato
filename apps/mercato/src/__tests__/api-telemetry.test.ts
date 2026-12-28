import { NextRequest, NextResponse } from 'next/server'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { InvalidDatabaseExecutionContextError } from '@open-mercato/shared/lib/db/runtime'
import { createLogger } from '@open-mercato/shared/lib/logger'
import type { ApiRouteManifestEntry, HttpMethod } from '@open-mercato/shared/modules/registry'
import { registerRequestGate, unregisterRequestGate } from '@open-mercato/shared/lib/runtime/request-gate'

// The default-off runtime bridge uses the real `recordTelemetryHttpDuration`
// fan-out and observer registries backed by a stub OTel runtime so we assert
// both OTLP forwarding and HTTP observer wiring without a real backend.
const mockReportError = jest.fn()
const mockReportTelemetryError = jest.fn()
const mockRecordHttpDuration = jest.fn()
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/telemetry/runtime')
  return {
    ...actual,
    reportTelemetryError: (...args: unknown[]) => mockReportTelemetryError(...args),
  }
})

import {
  registerTelemetryHttpObserver,
  registerTelemetryRateLimitObserver,
  registerTelemetryRuntime,
  resetTelemetryObserversForTests,
  resetTelemetryRuntime,
  type TelemetryHttpEvent,
  type TelemetryRateLimitEvent,
} from '@open-mercato/shared/lib/telemetry/runtime'
import { RateLimiterService } from '@open-mercato/shared/lib/ratelimit/service'

// The dispatcher bootstraps through the API-only entry point; mocking `@/bootstrap`
// alone would let the real module graph (and `@open-mercato/ui`'s ESM deps) load here.
jest.mock('@/bootstrap-api', () => ({
  bootstrap: jest.fn(),
  isBootstrapped: jest.fn(() => true),
}))

jest.mock('@/bootstrap', () => ({
  bootstrap: jest.fn(),
  isBootstrapped: jest.fn(() => true),
}))

const mockResolveAuthFromRequestDetailed = jest.fn(async () => ({ auth: null, status: 'unauthenticated' as string }) as {
  auth: {
    sub: string
    tenantId?: string | null
    orgId?: string | null
    roles?: string[]
    isApiKey?: boolean
    keyId?: string
    userId?: string
  } | null
  status: string
  retryAfterMs?: number
})
jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  attachTrustedAuthContext: jest.requireActual('@open-mercato/shared/lib/auth/server').attachTrustedAuthContext,
  resolveAuthFromRequestDetailed: (...args: unknown[]) => mockResolveAuthFromRequestDetailed(...(args as [])),
  shareDispatcherAuthResolution: jest.fn(),
}))

const mockUserHasAllFeatures = jest.fn(async () => false)
const mockLoadAcl = jest.fn(async () => ({ features: [], isSuperAdmin: false, organizations: [] }))
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({
    resolve: (name: string) => {
      if (name === 'rbacService') {
        return { userHasAllFeatures: mockUserHasAllFeatures, loadAcl: mockLoadAcl }
      }
      return null
    },
  }),
}))

const mockResolveFeatureCheckContext = jest.fn(async () => ({
  scope: { tenantId: 'tenant-1', selectedId: null as string | null },
  organizationId: null as string | null,
  allowedOrganizationIds: null as string[] | null,
}))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveFeatureCheckContext: (...args: unknown[]) => mockResolveFeatureCheckContext(...(args as [])),
}))

const mockGetCachedRateLimiterService = jest.fn(() => null as { trustProxyDepth: number } | null)
jest.mock('@open-mercato/core/bootstrap', () => ({
  getCachedRateLimiterService: () => mockGetCachedRateLimiterService(),
}))

const mockCheckRateLimit = jest.fn(async () => null as NextResponse | null)
jest.mock('@open-mercato/shared/lib/ratelimit/helpers', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/ratelimit/helpers')
  return {
    ...actual,
    checkRateLimit: (...args: unknown[]) => mockCheckRateLimit(...(args as [])),
  }
})

const actualRateLimitConfig = jest.requireActual('@open-mercato/shared/lib/ratelimit/config')
const mockReadRateLimitEnabled = jest.fn(() => false)
const mockReadRateLimitTrustProxyDepth = jest.fn(() => actualRateLimitConfig.readRateLimitTrustProxyDepth())
jest.mock('@open-mercato/shared/lib/ratelimit/config', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/ratelimit/config')
  return {
    ...actual,
    readRateLimitEnabled: () => mockReadRateLimitEnabled(),
    readRateLimitTrustProxyDepth: () => mockReadRateLimitTrustProxyDepth(),
  }
})

const mockReadSelectedRateLimitAdmissionProviderId = jest.fn(() => null as string | null)
const mockPrepareRateLimitAdmissionProvider = jest.fn(async () => undefined)
const mockEvaluateRateLimitAdmissionGuard = jest.fn(
  async () => ({ action: 'allow' }) as { action: 'allow' } | { action: 'reject'; response: Response },
)
jest.mock('@open-mercato/shared/lib/ratelimit/admission', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/ratelimit/admission')
  return {
    ...actual,
    readSelectedRateLimitAdmissionProviderId: () => mockReadSelectedRateLimitAdmissionProviderId(),
    prepareRateLimitAdmissionProvider: () => mockPrepareRateLimitAdmissionProvider(),
    evaluateRateLimitAdmissionGuard: (...args: unknown[]) => mockEvaluateRateLimitAdmissionGuard(...(args as [])),
  }
})

const mockGetApiInterceptorsForRoute = jest.fn(
  () => [] as Array<{ interceptor: { before?: (...args: unknown[]) => unknown; after?: (...args: unknown[]) => unknown; features?: string[] } }>,
)
jest.mock('@open-mercato/shared/lib/crud/interceptor-registry', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/crud/interceptor-registry')
  return {
    ...actual,
    getApiInterceptorsForRoute: (...args: unknown[]) => mockGetApiInterceptorsForRoute(...(args as [])),
  }
})

const mockRunApiInterceptorsBefore = jest.fn(
  async () => ({ ok: true }) as { ok: true } | { ok: false; statusCode: number; body: Record<string, unknown> },
)
jest.mock('@open-mercato/shared/lib/crud/interceptor-runner', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/crud/interceptor-runner')
  return {
    ...actual,
    runApiInterceptorsBefore: (...args: unknown[]) => mockRunApiInterceptorsBefore(...(args as [])),
  }
})

const actualDbRuntime = jest.requireActual('@open-mercato/shared/lib/db/runtime')
const mockRunWithDatabaseExecutionContext = jest.fn(
  <T,>(context: unknown, callback: () => T) => actualDbRuntime.runWithDatabaseExecutionContext(context, callback),
)
jest.mock('@open-mercato/shared/lib/db/runtime', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/db/runtime')
  return {
    ...actual,
    runWithDatabaseExecutionContext: (context: unknown, callback: () => unknown) =>
      mockRunWithDatabaseExecutionContext(context, callback),
  }
})

// Routes covering public 200/400/500, pre-handler throw sites, auth-gated 401/403/429/503, and rate-limited 429 paths.
const okHandler = async () => new Response('ok', { status: 200 })
const throwingHandler = async () => {
  throw new Error('boom')
}
const primitiveThrowingHandler = async () => {
  throw 'primitive-boom'
}
const badRequestHandler = async () => new Response('bad', { status: 400 })
const customRateLimitedHandler = async () => NextResponse.json({ error: 'custom limit' }, { status: 429 })
const degradedThen429Handler = async () => {
  const realHelpers = jest.requireActual('@open-mercato/shared/lib/ratelimit/helpers') as typeof import('@open-mercato/shared/lib/ratelimit/helpers')
  const degradedService = {
    strategyLabel: 'redis',
    trustProxyDepth: 0,
    sharedEnabled: false,
    consume: async () => ({
      allowed: true,
      remainingPoints: 5,
      msBeforeNext: 0,
      consumedPoints: 0,
      degraded: true,
    }),
  } as unknown as RateLimiterService
  const unavailable = await realHelpers.checkRateLimit(
    degradedService,
    { points: 5, duration: 60, keyPrefix: 'degraded-before-429' },
    '198.51.100.88',
    'Too many',
    { failClosed: true },
  )
  expect(unavailable?.status).toBe(503)
  return NextResponse.json({ error: 'distinct custom 429' }, { status: 429 })
}
const crudErrorHandler = async () => {
  throw new CrudHttpError(409, { error: 'conflict' })
}
const mockBeforeAuth = jest.fn(async () => null as Response | null)
const mockFindApiRouteManifestMatch = jest.fn((_routes: ApiRouteManifestEntry[], method: HttpMethod, pathname: string) => {
  const route = getMockedApiRoutes().find((entry) => entry.path === pathname && entry.methods.includes(method))
  return route ? { route, params: {} } : undefined
})

function getMockedApiRoutes(): ApiRouteManifestEntry[] {
  const publicMeta = { metadata: { GET: { requireAuth: false } } }
  return [
    { moduleId: 'tele', kind: 'route-file', path: '/tele/ok', methods: ['GET'], load: async () => ({ GET: okHandler, ...publicMeta }) },
    { moduleId: 'tele', kind: 'route-file', path: '/tele/boom', methods: ['GET'], load: async () => ({ GET: throwingHandler, ...publicMeta }) },
    { moduleId: 'tele', kind: 'route-file', path: '/tele/primitive-boom', methods: ['GET'], load: async () => ({ GET: primitiveThrowingHandler, ...publicMeta }) },
    {
      moduleId: 'tele',
      kind: 'route-file',
      path: '/tele/load-boom',
      methods: ['GET'],
      load: async () => {
        throw new Error('route load failed')
      },
    },
    {
      moduleId: 'tele',
      kind: 'route-file',
      path: '/tele/before-auth',
      methods: ['GET'],
      load: async () => ({ GET: okHandler, beforeAuth: mockBeforeAuth, ...publicMeta }),
    },
    { moduleId: 'tele', kind: 'route-file', path: '/tele/bad', methods: ['GET'], load: async () => ({ GET: badRequestHandler, ...publicMeta }) },
    {
      moduleId: 'tele',
      kind: 'route-file',
      path: '/tele/custom-429',
      methods: ['GET'],
      load: async () => ({ GET: customRateLimitedHandler, metadata: { GET: { requireAuth: true } } }),
    },
    {
      moduleId: 'tele',
      kind: 'route-file',
      path: '/tele/degraded-then-429',
      methods: ['GET'],
      load: async () => ({ GET: degradedThen429Handler, metadata: { GET: { requireAuth: false } } }),
    },
    {
      moduleId: 'tele',
      kind: 'route-file',
      path: '/tele/feature-limited',
      methods: ['GET'],
      load: async () => ({
        GET: okHandler,
        metadata: {
          GET: {
            requireAuth: true,
            requireFeatures: ['tele.read'],
            rateLimit: { points: 1, duration: 60, keyPrefix: 'tele-feature-limited' },
          },
        },
      }),
    },
    {
      moduleId: 'tele',
      kind: 'route-file',
      path: '/tele/protected',
      methods: ['GET'],
      load: async () => ({ GET: okHandler, metadata: { GET: { requireAuth: true } } }),
    },
    {
      moduleId: 'tele',
      kind: 'route-file',
      path: '/tele/feature',
      methods: ['GET'],
      load: async () => ({ GET: okHandler, metadata: { GET: { requireAuth: true, requireFeatures: ['tele.read'] } } }),
    },
    {
      moduleId: 'tele',
      kind: 'route-file',
      path: '/tele/limited',
      methods: ['GET'],
      load: async () => ({
        GET: okHandler,
        metadata: { GET: { requireAuth: false, rateLimit: { points: 1, duration: 60, keyPrefix: 'tele-limited' } } },
      }),
    },
    {
      moduleId: 'tele',
      kind: 'route-file',
      path: '/tele/no-handler',
      methods: ['GET'],
      load: async () => ({ ...publicMeta }),
    },
    {
      moduleId: 'tele',
      kind: 'route-file',
      path: '/tele/crud-error',
      methods: ['GET'],
      load: async () => ({ GET: crudErrorHandler, ...publicMeta }),
    },
    {
      moduleId: 'apm',
      kind: 'route-file',
      path: '/apm/health',
      methods: ['GET'],
      load: async () => ({
        GET: okHandler,
        beforeAuth: mockBeforeAuth,
        metadata: { GET: { requireAuth: false, skipApmTracking: true } },
      }),
    },
  ]
}

// Runtime registration goes through the request-prefix shard facades; the legacy
// manifests stay mocked because they remain the public compatibility surface.
jest.mock('@/.mercato/generated/api-route-shards.generated', () => ({ apiRouteFacades: getMockedApiRoutes() }))
jest.mock('@/.mercato/generated/api-routes.generated', () => ({ apiRoutes: getMockedApiRoutes() }))
jest.mock('@/.mercato/generated/backend-routes.generated', () => ({ backendRoutes: [] }))

jest.mock('@open-mercato/shared/modules/registry', () => {
  const actual = jest.requireActual('@open-mercato/shared/modules/registry')
  return {
    ...actual,
    registerBackendRouteManifests: jest.fn(),
    findApiRouteManifestMatch: (routes: ApiRouteManifestEntry[], method: HttpMethod, pathname: string) =>
      mockFindApiRouteManifestMatch(routes, method, pathname),
  }
})

// resolveTranslations() runs early in the dispatcher and needs registered modules.
import { registerModules } from '@open-mercato/shared/lib/i18n/server'
registerModules([{ id: 'tele' }] as never)

import { GET, POST } from '@/app/api/[...slug]/route'
import { POST as LOGIN_ROUTE_POST } from '@/app/api/auth/login/route'

function request(path: string, init?: RequestInit): NextRequest {
  return new NextRequest(`http://localhost/api${path}`, { method: 'GET', ...init })
}

const originalTrustProxyDepthEnv = process.env.RATE_LIMIT_TRUST_PROXY_DEPTH

beforeEach(() => {
  if (originalTrustProxyDepthEnv === undefined) {
    delete process.env.RATE_LIMIT_TRUST_PROXY_DEPTH
  } else {
    process.env.RATE_LIMIT_TRUST_PROXY_DEPTH = originalTrustProxyDepthEnv
  }
  mockReportError.mockReset()
  mockReportTelemetryError.mockReset()
  mockRecordHttpDuration.mockReset()
  resetTelemetryObserversForTests()
  registerTelemetryRuntime({
    canUseGlobalTracePropagation: () => false,
    captureTraceContext: () => ({}),
    continueTrace: (_carrier, _name, fn) => fn(),
    recordHttpDuration: mockRecordHttpDuration,
    reportError: mockReportError,
    shutdown: async () => {},
  })
  mockResolveAuthFromRequestDetailed.mockReset()
  mockResolveAuthFromRequestDetailed.mockResolvedValue({ auth: null, status: 'unauthenticated' })
  mockResolveFeatureCheckContext.mockReset()
  mockResolveFeatureCheckContext.mockResolvedValue({
    scope: { tenantId: 'tenant-1', selectedId: null },
    organizationId: null,
    allowedOrganizationIds: null,
  })
  mockUserHasAllFeatures.mockReset()
  mockUserHasAllFeatures.mockResolvedValue(false)
  mockGetCachedRateLimiterService.mockReset()
  mockGetCachedRateLimiterService.mockReturnValue(null)
  mockCheckRateLimit.mockReset()
  mockCheckRateLimit.mockResolvedValue(null)
  mockReadRateLimitEnabled.mockReset()
  mockReadRateLimitEnabled.mockReturnValue(false)
  mockReadRateLimitTrustProxyDepth.mockReset()
  mockReadRateLimitTrustProxyDepth.mockImplementation(() => actualRateLimitConfig.readRateLimitTrustProxyDepth())
  mockReadSelectedRateLimitAdmissionProviderId.mockReset()
  mockReadSelectedRateLimitAdmissionProviderId.mockReturnValue(null)
  mockPrepareRateLimitAdmissionProvider.mockReset()
  mockPrepareRateLimitAdmissionProvider.mockResolvedValue(undefined)
  mockEvaluateRateLimitAdmissionGuard.mockReset()
  mockEvaluateRateLimitAdmissionGuard.mockResolvedValue({ action: 'allow' })
  mockGetApiInterceptorsForRoute.mockReset()
  mockGetApiInterceptorsForRoute.mockReturnValue([])
  mockRunApiInterceptorsBefore.mockReset()
  mockRunApiInterceptorsBefore.mockResolvedValue({ ok: true })
  mockRunWithDatabaseExecutionContext.mockReset()
  mockRunWithDatabaseExecutionContext.mockImplementation((context: unknown, callback: () => unknown) =>
    actualDbRuntime.runWithDatabaseExecutionContext(context, callback),
  )
  mockBeforeAuth.mockReset()
  mockBeforeAuth.mockResolvedValue(null)
  mockFindApiRouteManifestMatch.mockReset()
  mockFindApiRouteManifestMatch.mockImplementation((_routes: ApiRouteManifestEntry[], method: HttpMethod, pathname: string) => {
    const route = getMockedApiRoutes().find((entry) => entry.path === pathname && entry.methods.includes(method))
    return route ? { route, params: {} } : undefined
  })
})

afterEach(() => {
  if (originalTrustProxyDepthEnv === undefined) {
    delete process.env.RATE_LIMIT_TRUST_PROXY_DEPTH
  } else {
    process.env.RATE_LIMIT_TRUST_PROXY_DEPTH = originalTrustProxyDepthEnv
  }
  unregisterRequestGate('telemetry-test-gate')
  resetTelemetryObserversForTests()
  resetTelemetryRuntime()
})

describe('API dispatcher telemetry wiring', () => {
  it('reports a 5xx exception and emits a 500 duration metric, then re-throws', async () => {
    await expect(GET(request('/tele/boom'), { params: Promise.resolve({ slug: ['tele', 'boom'] }) })).rejects.toThrow('boom')

    expect(mockReportError).toHaveBeenCalledTimes(1)
    const [error, ctx] = mockReportError.mock.calls[0]
    expect((error as Error).message).toBe('boom')
    expect(ctx?.attributes).toMatchObject({
      'http.request.method': 'GET',
      'http.route': '/tele/boom',
      'http.response.status_code': 500,
    })

    expect(mockRecordHttpDuration).toHaveBeenCalledTimes(1)
    const [method, route, status, startedAt] = mockRecordHttpDuration.mock.calls[0]
    expect(method).toBe('GET')
    expect(route).toBe('/tele/boom')
    expect(status).toBe(500)
    expect(typeof startedAt).toBe('number')
  })

  it('does NOT report on a successful response, and emits the response status', async () => {
    const res = await GET(request('/tele/ok'), { params: Promise.resolve({ slug: ['tele', 'ok'] }) })
    expect(res.status).toBe(200)
    expect(mockReportError).not.toHaveBeenCalled()

    expect(mockRecordHttpDuration).toHaveBeenCalledTimes(1)
    expect(mockRecordHttpDuration).toHaveBeenCalledWith('GET', '/tele/ok', 200, expect.any(Number))
  })

  it('does NOT report a returned 4xx (only unhandled throws are 5xx)', async () => {
    const res = await GET(request('/tele/bad'), { params: Promise.resolve({ slug: ['tele', 'bad'] }) })
    expect(res.status).toBe(400)
    expect(mockReportError).not.toHaveBeenCalled()

    expect(mockRecordHttpDuration).toHaveBeenCalledTimes(1)
    expect(mockRecordHttpDuration).toHaveBeenCalledWith('GET', '/tele/bad', 400, expect.any(Number))
  })

  it('records HTTP duration with a bounded <admission> label on admitRequest rejections (429 and 503)', async () => {
    registerRequestGate({
      id: 'telemetry-test-gate',
      evaluate: () => ({ response: Response.json({ error: 'shedding' }, { status: 503 }) }),
    })
    const res503 = await GET(request('/tele/ok'), { params: Promise.resolve({ slug: ['tele', 'ok'] }) })
    expect(res503.status).toBe(503)
    expect(mockRecordHttpDuration).toHaveBeenCalledWith('GET', '<admission>', 503, expect.any(Number))

    mockRecordHttpDuration.mockClear()
    unregisterRequestGate('telemetry-test-gate')
    registerRequestGate({
      id: 'telemetry-test-gate',
      evaluate: () => ({ response: Response.json({ error: 'too many requests' }, { status: 429 }) }),
    })
    const res429 = await GET(request('/tele/ok'), { params: Promise.resolve({ slug: ['tele', 'ok'] }) })
    expect(res429.status).toBe(429)
    expect(mockRecordHttpDuration).toHaveBeenCalledWith('GET', '<admission>', 429, expect.any(Number))
  })

  it('records HTTP duration on authError 401 responses', async () => {
    const res = await GET(request('/tele/protected'), { params: Promise.resolve({ slug: ['tele', 'protected'] }) })
    expect(res.status).toBe(401)
    expect(mockRecordHttpDuration).toHaveBeenCalledTimes(1)
    expect(mockRecordHttpDuration).toHaveBeenCalledWith('GET', '/tele/protected', 401, expect.any(Number))
  })

  it('records HTTP duration on authError 403 responses', async () => {
    mockResolveAuthFromRequestDetailed.mockResolvedValueOnce({
      auth: { sub: 'user-1', tenantId: 'tenant-1', orgId: null, roles: [] },
      status: 'authenticated',
    })
    const res = await GET(request('/tele/feature'), { params: Promise.resolve({ slug: ['tele', 'feature'] }) })
    expect(res.status).toBe(403)
    expect(mockRecordHttpDuration).toHaveBeenCalledTimes(1)
    expect(mockRecordHttpDuration).toHaveBeenCalledWith('GET', '/tele/feature', 403, expect.any(Number))
  })

  it('records HTTP duration on authResolution error 503 and throttled 429 responses', async () => {
    mockResolveAuthFromRequestDetailed.mockResolvedValueOnce({
      auth: null,
      status: 'error',
    })
    const res503 = await GET(request('/tele/protected'), { params: Promise.resolve({ slug: ['tele', 'protected'] }) })
    expect(res503.status).toBe(503)
    expect(mockRecordHttpDuration).toHaveBeenCalledWith('GET', '/tele/protected', 503, expect.any(Number))

    mockRecordHttpDuration.mockClear()
    mockResolveAuthFromRequestDetailed.mockResolvedValueOnce({
      auth: null,
      status: 'error',
      retryAfterMs: 5000,
    })
    const res429 = await GET(request('/tele/protected'), { params: Promise.resolve({ slug: ['tele', 'protected'] }) })
    expect(res429.status).toBe(429)
    expect(mockRecordHttpDuration).toHaveBeenCalledWith('GET', '/tele/protected', 429, expect.any(Number))
  })

  it('records HTTP duration on rateLimitError 429 responses', async () => {
    mockGetCachedRateLimiterService.mockReturnValueOnce({ trustProxyDepth: 0 })
    mockCheckRateLimit.mockResolvedValueOnce(NextResponse.json({ error: 'Too many requests' }, { status: 429 }))

    const res = await GET(request('/tele/limited'), { params: Promise.resolve({ slug: ['tele', 'limited'] }) })
    expect(res.status).toBe(429)
    expect(mockRecordHttpDuration).toHaveBeenCalledTimes(1)
    expect(mockRecordHttpDuration).toHaveBeenCalledWith('GET', '/tele/limited', 429, expect.any(Number))
  })

  it('does NOT record HTTP duration for unmatched 404 scanner paths', async () => {
    const res = await GET(request('/nonexistent/wp-login.php'), { params: Promise.resolve({ slug: ['nonexistent', 'wp-login.php'] }) })
    expect(res.status).toBe(404)
    expect(mockRecordHttpDuration).not.toHaveBeenCalled()
  })

  it('reports and records a 500 when match.route.load() throws, then re-throws', async () => {
    const release = jest.fn()
    registerRequestGate({
      id: 'telemetry-test-gate',
      evaluate: () => null,
      onAdmitted: () => release,
    })

    await expect(GET(request('/tele/load-boom'), { params: Promise.resolve({ slug: ['tele', 'load-boom'] }) })).rejects.toThrow('route load failed')

    expect(release).toHaveBeenCalledTimes(1)
    expect(mockReportError).toHaveBeenCalledTimes(1)
    const [error, ctx] = mockReportError.mock.calls[0]
    expect((error as Error).message).toBe('route load failed')
    expect(ctx?.attributes).toMatchObject({
      'http.request.method': 'GET',
      'http.route': '/tele/load-boom',
      'http.response.status_code': 500,
    })
    expect(mockRecordHttpDuration).toHaveBeenCalledTimes(1)
    expect(mockRecordHttpDuration).toHaveBeenCalledWith('GET', '/tele/load-boom', 500, expect.any(Number))
  })

  it('reports and records a 500 when beforeAuth throws, then re-throws', async () => {
    const failure = new Error('beforeAuth failed')
    mockBeforeAuth.mockRejectedValueOnce(failure)

    await expect(GET(request('/tele/before-auth'), { params: Promise.resolve({ slug: ['tele', 'before-auth'] }) })).rejects.toBe(failure)

    expect(mockReportError).toHaveBeenCalledTimes(1)
    expect(mockReportError).toHaveBeenCalledWith(failure, {
      attributes: {
        'http.request.method': 'GET',
        'http.route': '/tele/before-auth',
        'http.response.status_code': 500,
      },
    })
    expect(mockRecordHttpDuration).toHaveBeenCalledTimes(1)
    expect(mockRecordHttpDuration).toHaveBeenCalledWith('GET', '/tele/before-auth', 500, expect.any(Number))
  })

  it('reports and records a 500 when resolveAuthFromRequestDetailed throws, then re-throws', async () => {
    const failure = new Error('auth resolution failed')
    mockResolveAuthFromRequestDetailed.mockRejectedValueOnce(failure)

    await expect(GET(request('/tele/protected'), { params: Promise.resolve({ slug: ['tele', 'protected'] }) })).rejects.toBe(failure)

    expect(mockReportError).toHaveBeenCalledTimes(1)
    expect(mockReportError).toHaveBeenCalledWith(failure, {
      attributes: {
        'http.request.method': 'GET',
        'http.route': '/tele/protected',
        'http.response.status_code': 500,
      },
    })
    expect(mockRecordHttpDuration).toHaveBeenCalledTimes(1)
    expect(mockRecordHttpDuration).toHaveBeenCalledWith('GET', '/tele/protected', 500, expect.any(Number))
  })

  it('reports and records a 500 when checkAuthorization throws, then re-throws', async () => {
    const failure = new Error('rbac lookup failed')
    mockResolveAuthFromRequestDetailed.mockResolvedValueOnce({
      auth: { sub: 'user-1', tenantId: 'tenant-1', orgId: null, roles: [] },
      status: 'authenticated',
    })
    mockUserHasAllFeatures.mockRejectedValueOnce(failure)

    await expect(GET(request('/tele/feature'), { params: Promise.resolve({ slug: ['tele', 'feature'] }) })).rejects.toBe(failure)

    expect(mockReportError).toHaveBeenCalledTimes(1)
    expect(mockReportError).toHaveBeenCalledWith(failure, {
      attributes: {
        'http.request.method': 'GET',
        'http.route': '/tele/feature',
        'http.response.status_code': 500,
      },
    })
    expect(mockRecordHttpDuration).toHaveBeenCalledTimes(1)
    expect(mockRecordHttpDuration).toHaveBeenCalledWith('GET', '/tele/feature', 500, expect.any(Number))
  })

  it('falls back to <unmatched> route label when a throw happens before route match', async () => {
    const failure = new Error('manifest match failed')
    mockFindApiRouteManifestMatch.mockImplementationOnce(() => {
      throw failure
    })

    await expect(GET(request('/tele/ok'), { params: Promise.resolve({ slug: ['tele', 'ok'] }) })).rejects.toBe(failure)

    expect(mockReportError).toHaveBeenCalledTimes(1)
    expect(mockReportError).toHaveBeenCalledWith(failure, {
      attributes: {
        'http.request.method': 'GET',
        'http.route': '<unmatched>',
        'http.response.status_code': 500,
      },
    })
    expect(mockRecordHttpDuration).toHaveBeenCalledTimes(1)
    expect(mockRecordHttpDuration).toHaveBeenCalledWith('GET', '<unmatched>', 500, expect.any(Number))
  })

  it('does NOT double-report when a handler throws a non-object primitive', async () => {
    await expect(GET(request('/tele/primitive-boom'), { params: Promise.resolve({ slug: ['tele', 'primitive-boom'] }) })).rejects.toBe('primitive-boom')

    expect(mockReportError).toHaveBeenCalledTimes(1)
    expect(mockReportError).toHaveBeenCalledWith('primitive-boom', {
      attributes: {
        'http.request.method': 'GET',
        'http.route': '/tele/primitive-boom',
        'http.response.status_code': 500,
      },
    })
    expect(mockRecordHttpDuration).toHaveBeenCalledTimes(1)
    expect(mockRecordHttpDuration).toHaveBeenCalledWith('GET', '/tele/primitive-boom', 500, expect.any(Number))
  })

  it('does NOT record HTTP duration for a matched route with no handler for the method (404)', async () => {
    const release = jest.fn()
    registerRequestGate({
      id: 'telemetry-test-gate',
      evaluate: () => null,
      onAdmitted: () => release,
    })

    const res = await GET(request('/tele/no-handler'), { params: Promise.resolve({ slug: ['tele', 'no-handler'] }) })
    expect(res.status).toBe(404)
    expect(mockRecordHttpDuration).not.toHaveBeenCalled()
    expect(release).toHaveBeenCalledTimes(1)
  })

  it.each<{
    name: string
    run: () => Promise<Response>
    expectedStatus?: number
    expectedThrow?: string
    expectedCall: [HttpMethod, string, number] | null
  }>([
    {
      name: 'cross-origin session mutation 403 (handleRequest)',
      run: () =>
        POST(
          request('/tele/ok', {
            method: 'POST',
            headers: {
              cookie: 'auth_token=session-secret',
              'sec-fetch-site': 'same-site',
            },
          }),
          { params: Promise.resolve({ slug: ['tele', 'ok'] }) },
        ),
      expectedStatus: 403,
      expectedCall: null,
    },
    {
      name: 'admission rejected',
      run: () => {
        registerRequestGate({
          id: 'telemetry-test-gate',
          evaluate: () => ({ response: Response.json({ error: 'shedding' }, { status: 503 }) }),
        })
        return GET(request('/tele/ok'), { params: Promise.resolve({ slug: ['tele', 'ok'] }) })
      },
      expectedStatus: 503,
      expectedCall: ['GET', '<admission>', 503],
    },
    {
      name: 'no route match -> 404',
      run: () => GET(request('/nonexistent/probe'), { params: Promise.resolve({ slug: ['nonexistent', 'probe'] }) }),
      expectedStatus: 404,
      expectedCall: null,
    },
    {
      name: 'route matched, no handler for method -> 404',
      run: () => GET(request('/tele/no-handler'), { params: Promise.resolve({ slug: ['tele', 'no-handler'] }) }),
      expectedStatus: 404,
      expectedCall: null,
    },
    {
      name: 'beforeAuth returned a response',
      run: () => {
        mockBeforeAuth.mockResolvedValueOnce(NextResponse.json({ error: 'throttled' }, { status: 429 }))
        return GET(request('/tele/before-auth'), { params: Promise.resolve({ slug: ['tele', 'before-auth'] }) })
      },
      expectedStatus: 429,
      expectedCall: ['GET', '/tele/before-auth', 429],
    },
    {
      name: 'auth infrastructure error',
      run: () => {
        mockResolveAuthFromRequestDetailed.mockResolvedValueOnce({ auth: null, status: 'error' })
        return GET(request('/tele/protected'), { params: Promise.resolve({ slug: ['tele', 'protected'] }) })
      },
      expectedStatus: 503,
      expectedCall: ['GET', '/tele/protected', 503],
    },
    {
      name: 'checkAuthorization denied',
      run: () => GET(request('/tele/protected'), { params: Promise.resolve({ slug: ['tele', 'protected'] }) }),
      expectedStatus: 401,
      expectedCall: ['GET', '/tele/protected', 401],
    },
    {
      name: 'rate-limit admission provider failed to start',
      run: () => {
        mockReadRateLimitEnabled.mockReturnValueOnce(true)
        mockReadSelectedRateLimitAdmissionProviderId.mockReturnValue('test/provider')
        mockPrepareRateLimitAdmissionProvider.mockRejectedValueOnce(new Error('provider init failed'))
        return GET(request('/tele/ok'), { params: Promise.resolve({ slug: ['tele', 'ok'] }) })
      },
      expectedStatus: 503,
      expectedCall: ['GET', '/tele/ok', 503],
    },
    {
      name: 'rate-limit admission rejected',
      run: () => {
        mockReadRateLimitEnabled.mockReturnValueOnce(true)
        mockReadSelectedRateLimitAdmissionProviderId.mockReturnValue('test/provider')
        mockEvaluateRateLimitAdmissionGuard.mockResolvedValueOnce({
          action: 'reject',
          response: NextResponse.json({ error: 'too many requests' }, { status: 429 }),
        })
        return GET(request('/tele/ok'), { params: Promise.resolve({ slug: ['tele', 'ok'] }) })
      },
      expectedStatus: 429,
      expectedCall: ['GET', '/tele/ok', 429],
    },
    {
      name: 'checkRateLimit rejected',
      run: () => {
        mockGetCachedRateLimiterService.mockReturnValueOnce({ trustProxyDepth: 0 })
        mockCheckRateLimit.mockResolvedValueOnce(NextResponse.json({ error: 'Too many requests' }, { status: 429 }))
        return GET(request('/tele/limited'), { params: Promise.resolve({ slug: ['tele', 'limited'] }) })
      },
      expectedStatus: 429,
      expectedCall: ['GET', '/tele/limited', 429],
    },
    {
      name: 'interceptor before denied',
      run: () => {
        mockResolveAuthFromRequestDetailed.mockResolvedValueOnce({
          auth: { sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1', roles: [] },
          status: 'authenticated',
        })
        mockGetApiInterceptorsForRoute.mockReturnValueOnce([{ interceptor: { before: jest.fn() } }])
        mockRunApiInterceptorsBefore.mockResolvedValueOnce({
          ok: false,
          statusCode: 403,
          body: { error: 'denied by interceptor' },
        })
        return GET(request('/tele/protected'), { params: Promise.resolve({ slug: ['tele', 'protected'] }) })
      },
      expectedStatus: 403,
      expectedCall: ['GET', '/tele/protected', 403],
    },
    {
      name: 'success',
      run: () => GET(request('/tele/ok'), { params: Promise.resolve({ slug: ['tele', 'ok'] }) }),
      expectedStatus: 200,
      expectedCall: ['GET', '/tele/ok', 200],
    },
    {
      name: 'HEAD success recorded as GET',
      run: () => GET(request('/tele/ok', { method: 'HEAD' }), { params: Promise.resolve({ slug: ['tele', 'ok'] }) }),
      expectedStatus: 200,
      expectedCall: ['GET', '/tele/ok', 200],
    },
    {
      name: 'handler threw CrudHttpError',
      run: () => GET(request('/tele/crud-error'), { params: Promise.resolve({ slug: ['tele', 'crud-error'] }) }),
      expectedStatus: 409,
      expectedCall: ['GET', '/tele/crud-error', 409],
    },
    {
      name: 'invalid database execution context',
      run: () => {
        mockResolveAuthFromRequestDetailed.mockResolvedValueOnce({
          auth: { sub: 'user-1', tenantId: 'tenant-1', orgId: null, roles: [] },
          status: 'authenticated',
        })
        mockRunWithDatabaseExecutionContext.mockImplementationOnce(() => {
          throw new InvalidDatabaseExecutionContextError('invalid context')
        })
        return GET(request('/tele/protected'), { params: Promise.resolve({ slug: ['tele', 'protected'] }) })
      },
      expectedStatus: 403,
      expectedCall: ['GET', '/tele/protected', 403],
    },
    {
      name: 'unhandled throw after route matched',
      run: () => GET(request('/tele/boom'), { params: Promise.resolve({ slug: ['tele', 'boom'] }) }),
      expectedThrow: 'boom',
      expectedCall: ['GET', '/tele/boom', 500],
    },
    {
      name: 'unhandled throw before route matched',
      run: () => {
        mockFindApiRouteManifestMatch.mockImplementationOnce(() => {
          throw new Error('pre-match failure')
        })
        return GET(request('/tele/ok'), { params: Promise.resolve({ slug: ['tele', 'ok'] }) })
      },
      expectedThrow: 'pre-match failure',
      expectedCall: ['GET', '<unmatched>', 500],
    },
  ])('records duration per path table: $name', async ({ run, expectedStatus, expectedThrow, expectedCall }) => {
    if (expectedThrow) {
      await expect(run()).rejects.toThrow(expectedThrow)
    } else {
      const res = await run()
      expect(res.status).toBe(expectedStatus)
    }

    if (expectedCall === null) {
      expect(mockRecordHttpDuration).not.toHaveBeenCalled()
    } else {
      expect(mockRecordHttpDuration).toHaveBeenCalledTimes(1)
      expect(mockRecordHttpDuration).toHaveBeenCalledWith(expectedCall[0], expectedCall[1], expectedCall[2], expect.any(Number))
    }
  })

  it('records HTTP duration before admission.release() is called', async () => {
    const order: string[] = []
    registerRequestGate({
      id: 'telemetry-test-gate',
      evaluate: () => null,
      onAdmitted: () => () => {
        order.push('release')
      },
    })
    mockRecordHttpDuration.mockImplementationOnce(() => {
      order.push('recordHttpDuration')
    })

    const res = await GET(request('/tele/ok'), { params: Promise.resolve({ slug: ['tele', 'ok'] }) })
    expect(res.status).toBe(200)
    expect(order).toEqual(['recordHttpDuration', 'release'])
  })

  it('returns the original response and logs a warning without calling reportError when recordHttpDuration throws on success', async () => {
    const sinkFailure = new Error('metrics sink exploded')
    const release = jest.fn()
    registerRequestGate({
      id: 'telemetry-test-gate',
      evaluate: () => null,
      onAdmitted: () => release,
    })
    mockRecordHttpDuration.mockImplementationOnce(() => {
      throw sinkFailure
    })
    const warnSpy = jest.spyOn(createLogger('api'), 'warn').mockImplementation(() => {})

    try {
      const res = await GET(request('/tele/ok'), { params: Promise.resolve({ slug: ['tele', 'ok'] }) })
      expect(res.status).toBe(200)
      expect(await res.text()).toBe('ok')
      expect(mockRecordHttpDuration).toHaveBeenCalledTimes(1)
      expect(mockReportError).not.toHaveBeenCalled()
      expect(release).toHaveBeenCalledTimes(1)
      expect(warnSpy).toHaveBeenCalledTimes(1)
      expect(warnSpy).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          method: 'GET',
          route: '/tele/ok',
          status: 200,
          err: sinkFailure,
        }),
      )
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('rethrows the handler error, logs a warning, and calls reportError once when recordHttpDuration throws on 5xx', async () => {
    const sinkFailure = new Error('metrics sink exploded')
    const release = jest.fn()
    registerRequestGate({
      id: 'telemetry-test-gate',
      evaluate: () => null,
      onAdmitted: () => release,
    })
    mockRecordHttpDuration.mockImplementationOnce(() => {
      throw sinkFailure
    })
    const warnSpy = jest.spyOn(createLogger('api'), 'warn').mockImplementation(() => {})

    try {
      await expect(GET(request('/tele/boom'), { params: Promise.resolve({ slug: ['tele', 'boom'] }) })).rejects.toThrow('boom')
      expect(mockRecordHttpDuration).toHaveBeenCalledTimes(1)
      expect(mockReportError).toHaveBeenCalledTimes(1)
      expect((mockReportError.mock.calls[0][0] as Error).message).toBe('boom')
      expect(release).toHaveBeenCalledTimes(1)
      expect(warnSpy).toHaveBeenCalledTimes(1)
      expect(warnSpy).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          method: 'GET',
          route: '/tele/boom',
          status: 500,
          err: sinkFailure,
        }),
      )
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('delivers TelemetryHttpEvent with moduleId and tenantId to httpObserver without leaking tenantId into OTel', async () => {
    const events: TelemetryHttpEvent[] = []
    registerTelemetryHttpObserver((event) => events.push(event))
    mockResolveAuthFromRequestDetailed.mockResolvedValueOnce({
      auth: { sub: 'user-1', tenantId: '11111111-1111-4111-8111-111111111111', orgId: null, roles: [] },
      status: 'authenticated',
    })

    const res = await GET(request('/tele/protected'), { params: Promise.resolve({ slug: ['tele', 'protected'] }) })
    expect(res.status).toBe(200)
    expect(mockRecordHttpDuration).toHaveBeenCalledTimes(1)
    expect(mockRecordHttpDuration).toHaveBeenCalledWith('GET', '/tele/protected', 200, expect.any(Number))
    expect(events).toEqual([
      expect.objectContaining({
        method: 'GET',
        route: '/tele/protected',
        moduleId: 'tele',
        status: 200,
        tenantId: '11111111-1111-4111-8111-111111111111',
        durationMs: expect.any(Number),
        wallStartEpochMs: expect.any(Number),
      }),
    ])
  })

  it('delivers HTTP events to httpObserver in APM-only mode when no OTel runtime is registered', async () => {
    resetTelemetryRuntime()
    const events: TelemetryHttpEvent[] = []
    registerTelemetryHttpObserver((event) => events.push(event))

    const res = await GET(request('/tele/ok'), { params: Promise.resolve({ slug: ['tele', 'ok'] }) })
    expect(res.status).toBe(200)
    expect(events).toEqual([
      expect.objectContaining({
        method: 'GET',
        route: '/tele/ok',
        moduleId: 'tele',
        status: 200,
        tenantId: null,
      }),
    ])
  })

  it('suppresses only the HTTP observer on skipApmTracking routes (including beforeAuth early returns) while OTel still records', async () => {
    const events: TelemetryHttpEvent[] = []
    registerTelemetryHttpObserver((event) => events.push(event))

    const resOk = await GET(request('/apm/health'), { params: Promise.resolve({ slug: ['apm', 'health'] }) })
    expect(resOk.status).toBe(200)
    expect(mockRecordHttpDuration).toHaveBeenCalledTimes(1)
    expect(mockRecordHttpDuration).toHaveBeenCalledWith('GET', '/apm/health', 200, expect.any(Number))
    expect(events).toHaveLength(0)

    mockRecordHttpDuration.mockClear()
    mockBeforeAuth.mockResolvedValueOnce(NextResponse.json({ error: 'throttled' }, { status: 429 }))
    const resBeforeAuth = await GET(request('/apm/health'), { params: Promise.resolve({ slug: ['apm', 'health'] }) })
    expect(resBeforeAuth.status).toBe(429)
    expect(mockRecordHttpDuration).toHaveBeenCalledTimes(1)
    expect(mockRecordHttpDuration).toHaveBeenCalledWith('GET', '/apm/health', 429, expect.any(Number))
    expect(events).toHaveLength(0)
  })

  it('isolates a throwing httpObserver without breaking the response or calling reportError', async () => {
    registerTelemetryHttpObserver(() => {
      throw new Error('http observer exploded')
    })

    const res = await GET(request('/tele/ok'), { params: Promise.resolve({ slug: ['tele', 'ok'] }) })
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('ok')
    expect(mockRecordHttpDuration).toHaveBeenCalledTimes(1)
    expect(mockReportError).not.toHaveBeenCalled()
    expect(mockReportTelemetryError).not.toHaveBeenCalled()
  })

  it('isolates a rejecting async httpObserver without unhandled rejection or calling reportError', async () => {
    const unhandledRejections: unknown[] = []
    const onUnhandledRejection = (reason: unknown) => {
      unhandledRejections.push(reason)
    }
    process.on('unhandledRejection', onUnhandledRejection)
    registerTelemetryHttpObserver(async () => {
      throw new Error('async http observer exploded')
    })

    try {
      const res = await GET(request('/tele/ok'), { params: Promise.resolve({ slug: ['tele', 'ok'] }) })
      expect(res.status).toBe(200)
      expect(await res.text()).toBe('ok')
      await new Promise((resolve) => setImmediate(resolve))
      expect(unhandledRejections).toEqual([])
      expect(mockRecordHttpDuration).toHaveBeenCalledTimes(1)
      expect(mockReportError).not.toHaveBeenCalled()
      expect(mockReportTelemetryError).not.toHaveBeenCalled()
    } finally {
      process.off('unhandledRejection', onUnhandledRejection)
    }
  })

  it('skips monotonic timing and event construction when neither telemetry runtime nor HTTP observer is registered', async () => {
    resetTelemetryRuntime()
    const perfSpy = jest.spyOn(performance, 'now')

    try {
      const res = await GET(request('/tele/ok'), { params: Promise.resolve({ slug: ['tele', 'ok'] }) })
      expect(res.status).toBe(200)
      expect(perfSpy).not.toHaveBeenCalled()
      expect(mockRecordHttpDuration).not.toHaveBeenCalled()
    } finally {
      perfSpy.mockRestore()
    }
  })

  it('skips observer-specific monotonic timing in OTel-only mode while preserving OTel HTTP duration reporting', async () => {
    const perfSpy = jest.spyOn(performance, 'now')

    try {
      const res = await GET(request('/tele/ok'), { params: Promise.resolve({ slug: ['tele', 'ok'] }) })
      expect(res.status).toBe(200)
      expect(perfSpy).not.toHaveBeenCalled()
      expect(mockRecordHttpDuration).toHaveBeenCalledTimes(1)
      expect(mockRecordHttpDuration).toHaveBeenCalledWith('GET', '/tele/ok', 200, expect.any(Number))
    } finally {
      perfSpy.mockRestore()
    }
  })

  describe('dispatcher 429/503 telemetry characterization', () => {
    it('records only OTel HTTP duration on 429 and 503 responses when no observer is registered', async () => {
      const perfSpy = jest.spyOn(performance, 'now')
      try {
        mockGetCachedRateLimiterService.mockReturnValueOnce({ trustProxyDepth: 0 })
        mockCheckRateLimit.mockResolvedValueOnce(NextResponse.json({ error: 'Too many requests' }, { status: 429 }))
        const res429 = await GET(request('/tele/limited'), { params: Promise.resolve({ slug: ['tele', 'limited'] }) })
        expect(res429.status).toBe(429)
        expect(mockRecordHttpDuration).toHaveBeenCalledTimes(1)
        expect(mockRecordHttpDuration).toHaveBeenCalledWith('GET', '/tele/limited', 429, expect.any(Number))
        expect(mockReportError).not.toHaveBeenCalled()
        expect(perfSpy).not.toHaveBeenCalled()

        mockRecordHttpDuration.mockClear()
        mockReadRateLimitEnabled.mockReturnValueOnce(true)
        mockReadSelectedRateLimitAdmissionProviderId.mockReturnValue('test/provider')
        mockPrepareRateLimitAdmissionProvider.mockRejectedValueOnce(new Error('provider init failed'))
        const res503 = await GET(request('/tele/ok'), { params: Promise.resolve({ slug: ['tele', 'ok'] }) })
        expect(res503.status).toBe(503)
        expect(mockRecordHttpDuration).toHaveBeenCalledTimes(1)
        expect(mockRecordHttpDuration).toHaveBeenCalledWith('GET', '/tele/ok', 503, expect.any(Number))
        expect(mockReportError).not.toHaveBeenCalled()
        expect(perfSpy).not.toHaveBeenCalled()
      } finally {
        perfSpy.mockRestore()
      }
    })

    it('performs zero telemetry calls on 429 and 503 responses when neither runtime nor observer is registered', async () => {
      resetTelemetryRuntime()
      const perfSpy = jest.spyOn(performance, 'now')
      try {
        mockResolveAuthFromRequestDetailed.mockResolvedValueOnce({
          auth: null,
          status: 'error',
          retryAfterMs: 3000,
        })
        const res429 = await GET(request('/tele/protected'), { params: Promise.resolve({ slug: ['tele', 'protected'] }) })
        expect(res429.status).toBe(429)

        mockResolveAuthFromRequestDetailed.mockResolvedValueOnce({
          auth: null,
          status: 'error',
        })
        const res503 = await GET(request('/tele/protected'), { params: Promise.resolve({ slug: ['tele', 'protected'] }) })
        expect(res503.status).toBe(503)

        expect(mockRecordHttpDuration).not.toHaveBeenCalled()
        expect(mockReportError).not.toHaveBeenCalled()
        expect(perfSpy).not.toHaveBeenCalled()
      } finally {
        perfSpy.mockRestore()
      }
    })
  })

  describe('dispatcher and direct /api/auth/login rate-limit observer seam', () => {
    it('emits exactly one store event from real checkRateLimit with canonical route and tenant/org without duplicate http_fallback', async () => {
      const events: TelemetryRateLimitEvent[] = []
      registerTelemetryRateLimitObserver((event) => events.push(event))

      const realHelpers = jest.requireActual('@open-mercato/shared/lib/ratelimit/helpers') as typeof import('@open-mercato/shared/lib/ratelimit/helpers')
      const service = new RateLimiterService({
        enabled: true,
        strategy: 'memory',
        keyPrefix: 'rl',
        trustProxyDepth: 1,
      })
      mockGetCachedRateLimiterService.mockReturnValue(service)
      mockCheckRateLimit.mockImplementation((...args: unknown[]) =>
        (realHelpers.checkRateLimit as (...inner: unknown[]) => Promise<NextResponse | null>)(...args),
      )
      mockResolveAuthFromRequestDetailed.mockResolvedValue({
        auth: {
          sub: 'user-1',
          tenantId: '11111111-1111-4111-8111-111111111111',
          orgId: '22222222-2222-4222-8222-222222222222',
          roles: [],
        },
        status: 'authenticated',
      })

      const first = await GET(
        request('/tele/limited', { headers: { 'x-forwarded-for': '203.0.113.5' } }),
        { params: Promise.resolve({ slug: ['tele', 'limited'] }) },
      )
      expect(first.status).toBe(200)
      expect(events).toHaveLength(0)

      const second = await GET(
        request('/tele/limited', { headers: { 'x-forwarded-for': '203.0.113.5' } }),
        { params: Promise.resolve({ slug: ['tele', 'limited'] }) },
      )
      expect(second.status).toBe(429)
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({
        outcome: 'limited_429',
        source: 'store',
        policyKey: 'tele-limited',
        providerId: 'memory',
        route: '/tele/limited',
        method: 'GET',
        moduleId: 'tele',
        tenantId: '11111111-1111-4111-8111-111111111111',
        organizationId: '22222222-2222-4222-8222-222222222222',
        clientKey: '203.0.113.5',
      })
    })

    it('emits exactly one http_fallback event for a custom route returning 429 directly', async () => {
      const events: TelemetryRateLimitEvent[] = []
      registerTelemetryRateLimitObserver((event) => events.push(event))

      process.env.RATE_LIMIT_TRUST_PROXY_DEPTH = '1'
      mockResolveAuthFromRequestDetailed.mockResolvedValueOnce({
        auth: {
          sub: 'user-2',
          tenantId: '11111111-1111-4111-8111-111111111111',
          orgId: '22222222-2222-4222-8222-222222222222',
          roles: [],
        },
        status: 'authenticated',
      })

      const res = await GET(
        request('/tele/custom-429', { headers: { 'x-forwarded-for': '198.51.100.42' } }),
        { params: Promise.resolve({ slug: ['tele', 'custom-429'] }) },
      )
      expect(res.status).toBe(429)
      expect(mockGetCachedRateLimiterService).not.toHaveBeenCalled()
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({
        outcome: 'limited_429',
        source: 'http_fallback',
        policyKey: 'custom_429',
        route: '/tele/custom-429',
        method: 'GET',
        moduleId: 'tele',
        tenantId: '11111111-1111-4111-8111-111111111111',
        organizationId: '22222222-2222-4222-8222-222222222222',
        clientKey: '198.51.100.42',
        clientKindHint: 'ip',
      })
    })

    it('emits exactly one api_key_verify event with safe omk_ prefix (never secret body) and no duplicate http_fallback', async () => {
      const events: TelemetryRateLimitEvent[] = []
      registerTelemetryRateLimitObserver((event) => events.push(event))

      mockResolveAuthFromRequestDetailed.mockResolvedValueOnce({
        auth: null,
        status: 'error',
        retryAfterMs: 4200,
      })
      const resPrefix = await GET(
        request('/tele/protected', {
          headers: { 'x-api-key': 'omk_AbCd1234.super-secret-body-never-emitted' },
        }),
        { params: Promise.resolve({ slug: ['tele', 'protected'] }) },
      )
      expect(resPrefix.status).toBe(429)
      expect(mockGetCachedRateLimiterService).not.toHaveBeenCalled()
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({
        outcome: 'limited_429',
        source: 'api_key_verify',
        policyKey: 'api_key_verification',
        route: '/tele/protected',
        method: 'GET',
        moduleId: 'tele',
        clientKey: 'omk_abcd1234',
        clientKindHint: 'api_key',
        retryAfterSec: 5,
      })
      expect(events[0].clientKey).not.toContain('super-secret-body')

      // With trusted client IP configured, prefers clientIp without initializing the limiter
      events.length = 0
      process.env.RATE_LIMIT_TRUST_PROXY_DEPTH = '1'
      mockResolveAuthFromRequestDetailed.mockResolvedValueOnce({
        auth: null,
        status: 'error',
        retryAfterMs: 2000,
      })
      const resIp = await GET(
        request('/tele/protected', {
          headers: {
            'x-forwarded-for': '203.0.113.77',
            'x-api-key': 'omk_abcd1234.secret',
          },
        }),
        { params: Promise.resolve({ slug: ['tele', 'protected'] }) },
      )
      expect(resIp.status).toBe(429)
      expect(mockGetCachedRateLimiterService).not.toHaveBeenCalled()
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({
        outcome: 'limited_429',
        source: 'api_key_verify',
        clientKey: '203.0.113.77',
        clientKindHint: 'ip',
        retryAfterSec: 2,
      })
    })

    it('emits fail_closed_503 on admission provider init failure and suppresses rate-limit events on skipApmTracking routes', async () => {
      const events: TelemetryRateLimitEvent[] = []
      registerTelemetryRateLimitObserver((event) => events.push(event))

      mockReadRateLimitEnabled.mockReturnValueOnce(true)
      mockReadSelectedRateLimitAdmissionProviderId.mockReturnValue('open-mercato/vercel-firewall')
      mockPrepareRateLimitAdmissionProvider.mockRejectedValueOnce(new Error('init failed'))
      const res503 = await GET(request('/tele/ok'), { params: Promise.resolve({ slug: ['tele', 'ok'] }) })
      expect(res503.status).toBe(503)
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({
        outcome: 'fail_closed_503',
        source: 'admission',
        policyKey: 'admission_init',
        providerId: 'open-mercato/vercel-firewall',
        route: '/tele/ok',
        method: 'GET',
        reason: 'init_failed',
      })

      events.length = 0
      mockBeforeAuth.mockResolvedValueOnce(NextResponse.json({ error: 'throttled' }, { status: 429 }))
      const resSkipApm = await GET(request('/apm/health'), { params: Promise.resolve({ slug: ['apm', 'health'] }) })
      expect(resSkipApm.status).toBe(429)
      expect(events).toHaveLength(0)
    })

    it('preserves original request-gate 429 response and headers with a cold/failing limiter and attribution errors', async () => {
      const events: TelemetryRateLimitEvent[] = []
      registerTelemetryRateLimitObserver((event) => events.push(event))

      process.env.RATE_LIMIT_TRUST_PROXY_DEPTH = '1'
      mockGetCachedRateLimiterService.mockImplementation(() => {
        throw new Error('cold limiter provider init failed')
      })

      registerRequestGate({
        id: 'telemetry-test-gate',
        evaluate: () => ({
          response: Response.json(
            { error: 'Gate rejected' },
            { status: 429, headers: { 'retry-after': '42', 'x-gate-marker': 'keep-me' } },
          ),
        }),
      })

      // 1. Dispatcher request-gate rejection never initializes the limiter and preserves response + headers.
      const dispatcherRes = await GET(
        request('/tele/ok', { headers: { 'x-forwarded-for': '203.0.113.50' } }),
        { params: Promise.resolve({ slug: ['tele', 'ok'] }) },
      )
      expect(dispatcherRes.status).toBe(429)
      expect(dispatcherRes.headers.get('retry-after')).toBe('42')
      expect(dispatcherRes.headers.get('x-gate-marker')).toBe('keep-me')
      expect(await dispatcherRes.json()).toEqual({ error: 'Gate rejected' })
      expect(mockGetCachedRateLimiterService).not.toHaveBeenCalled()
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({
        outcome: 'limited_429',
        source: 'http_fallback',
        route: '<admission>',
        clientKey: '203.0.113.50',
        clientKindHint: 'ip',
      })

      // 2. Direct POST /api/auth/login request-gate rejection also avoids lazy limiter init and preserves headers.
      events.length = 0
      const loginGateRes = await LOGIN_ROUTE_POST(
        new NextRequest('http://localhost/api/auth/login', {
          method: 'POST',
          headers: { 'x-forwarded-for': '203.0.113.51' },
        }),
      )
      expect(loginGateRes.status).toBe(429)
      expect(loginGateRes.headers.get('retry-after')).toBe('42')
      expect(loginGateRes.headers.get('x-gate-marker')).toBe('keep-me')
      expect(await loginGateRes.json()).toEqual({ error: 'Gate rejected' })
      expect(mockGetCachedRateLimiterService).not.toHaveBeenCalled()
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({
        outcome: 'limited_429',
        source: 'http_fallback',
        policyKey: 'login_request_gate',
        route: '/auth/login',
        clientKey: '203.0.113.51',
        clientKindHint: 'ip',
      })

      // 3. Even if telemetry attribution throws unexpectedly, the original 429 response and headers survive.
      mockReadRateLimitTrustProxyDepth.mockImplementation(() => {
        throw new Error('unexpected attribution failure')
      })
      const dispatcherThrowingRes = await GET(
        request('/tele/ok', { headers: { 'x-forwarded-for': '203.0.113.52' } }),
        { params: Promise.resolve({ slug: ['tele', 'ok'] }) },
      )
      expect(dispatcherThrowingRes.status).toBe(429)
      expect(dispatcherThrowingRes.headers.get('retry-after')).toBe('42')
      expect(dispatcherThrowingRes.headers.get('x-gate-marker')).toBe('keep-me')

      const loginThrowingRes = await LOGIN_ROUTE_POST(
        new NextRequest('http://localhost/api/auth/login', {
          method: 'POST',
          headers: { 'x-forwarded-for': '203.0.113.52' },
        }),
      )
      expect(loginThrowingRes.status).toBe(429)
      expect(loginThrowingRes.headers.get('retry-after')).toBe('42')
      expect(loginThrowingRes.headers.get('x-gate-marker')).toBe('keep-me')
    })

    it('attributes feature-route rate limits and admission init failures to the verified effective organization', async () => {
      const events: TelemetryRateLimitEvent[] = []
      registerTelemetryRateLimitObserver((event) => events.push(event))

      const tenantId = '11111111-1111-4111-8111-111111111111'
      const homeOrgId = '22222222-2222-4222-8222-222222222222'
      const selectedOrgId = '33333333-3333-4333-8333-333333333333'

      mockResolveAuthFromRequestDetailed.mockResolvedValue({
        auth: {
          sub: 'user-multi-org',
          tenantId,
          orgId: homeOrgId,
          roles: ['admin'],
        },
        status: 'authenticated',
      })
      mockUserHasAllFeatures.mockResolvedValue(true)
      mockResolveFeatureCheckContext.mockResolvedValue({
        scope: { tenantId, selectedId: selectedOrgId },
        organizationId: selectedOrgId,
        allowedOrganizationIds: [homeOrgId, selectedOrgId],
      })

      // 1. Rate-limited feature route attributes store 429 to selectedOrgId (not homeOrgId).
      const realHelpers = jest.requireActual('@open-mercato/shared/lib/ratelimit/helpers') as typeof import('@open-mercato/shared/lib/ratelimit/helpers')
      const service = new RateLimiterService({
        enabled: true,
        strategy: 'memory',
        keyPrefix: 'rl-org-scope',
        trustProxyDepth: 1,
      })
      mockGetCachedRateLimiterService.mockReturnValue(service)
      mockCheckRateLimit.mockImplementation((...args: unknown[]) =>
        (realHelpers.checkRateLimit as (...inner: unknown[]) => Promise<NextResponse | null>)(...args),
      )

      const first = await GET(
        request('/tele/feature-limited', { headers: { 'x-forwarded-for': '203.0.113.90' } }),
        { params: Promise.resolve({ slug: ['tele', 'feature-limited'] }) },
      )
      expect(first.status).toBe(200)

      const second = await GET(
        request('/tele/feature-limited', { headers: { 'x-forwarded-for': '203.0.113.90' } }),
        { params: Promise.resolve({ slug: ['tele', 'feature-limited'] }) },
      )
      expect(second.status).toBe(429)
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({
        outcome: 'limited_429',
        source: 'store',
        route: '/tele/feature-limited',
        tenantId,
        organizationId: selectedOrgId,
      })

      // 2. Admission provider initialization failure on the same feature route also uses selectedOrgId.
      events.length = 0
      mockReadRateLimitEnabled.mockReturnValueOnce(true)
      mockReadSelectedRateLimitAdmissionProviderId.mockReturnValue('open-mercato/vercel-firewall')
      mockPrepareRateLimitAdmissionProvider.mockRejectedValueOnce(new Error('provider init failed'))

      const initFailRes = await GET(
        request('/tele/feature-limited'),
        { params: Promise.resolve({ slug: ['tele', 'feature-limited'] }) },
      )
      expect(initFailRes.status).toBe(503)
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({
        outcome: 'fail_closed_503',
        source: 'admission',
        route: '/tele/feature-limited',
        tenantId,
        organizationId: selectedOrgId,
        clientKey: `actor:${tenantId}:user-multi-org`,
        clientKindHint: 'user',
        reason: 'init_failed',
      })
    })

    it('records api_key subject representation on admission provider init failure for API-key principals', async () => {
      const events: TelemetryRateLimitEvent[] = []
      registerTelemetryRateLimitObserver((event) => events.push(event))

      const tenantId = '11111111-1111-4111-8111-111111111111'
      const orgId = '22222222-2222-4222-8222-222222222222'
      mockResolveAuthFromRequestDetailed.mockResolvedValueOnce({
        auth: {
          sub: 'api_key:key-verified-42',
          isApiKey: true,
          keyId: 'key-verified-42',
          tenantId,
          orgId,
          roles: [],
        },
        status: 'authenticated',
      })
      mockReadRateLimitEnabled.mockReturnValueOnce(true)
      mockReadSelectedRateLimitAdmissionProviderId.mockReturnValue('open-mercato/vercel-firewall')
      mockPrepareRateLimitAdmissionProvider.mockRejectedValueOnce(new Error('provider init failed'))

      const res = await GET(
        request('/tele/protected'),
        { params: Promise.resolve({ slug: ['tele', 'protected'] }) },
      )
      expect(res.status).toBe(503)
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({
        outcome: 'fail_closed_503',
        source: 'admission',
        route: '/tele/protected',
        tenantId,
        organizationId: orgId,
        clientKey: 'api_key:key-verified-42',
        clientKindHint: 'api_key',
        reason: 'init_failed',
      })
    })

    it('still emits http_fallback limited_429 when a handler returns a distinct 429 after an earlier fail_closed_503 decision', async () => {
      const events: TelemetryRateLimitEvent[] = []
      registerTelemetryRateLimitObserver((event) => events.push(event))

      process.env.RATE_LIMIT_TRUST_PROXY_DEPTH = '1'
      const res = await GET(
        request('/tele/degraded-then-429', { headers: { 'x-forwarded-for': '198.51.100.88' } }),
        { params: Promise.resolve({ slug: ['tele', 'degraded-then-429'] }) },
      )
      expect(res.status).toBe(429)
      expect(events).toHaveLength(2)
      expect(events[0]).toMatchObject({
        outcome: 'fail_closed_503',
        source: 'store',
        policyKey: 'degraded-before-429',
        route: '/tele/degraded-then-429',
      })
      expect(events[1]).toMatchObject({
        outcome: 'limited_429',
        source: 'http_fallback',
        policyKey: 'custom_429',
        route: '/tele/degraded-then-429',
        clientKey: '198.51.100.88',
        clientKindHint: 'ip',
      })
    })

    it('attributes direct POST /api/auth/login request-gate 429 and login rate-limit 429 to POST /auth/login (module auth)', async () => {
      const events: TelemetryRateLimitEvent[] = []
      registerTelemetryRateLimitObserver((event) => events.push(event))

      process.env.RATE_LIMIT_TRUST_PROXY_DEPTH = '1'
      registerRequestGate({
        id: 'telemetry-test-gate',
        evaluate: () => ({ response: Response.json({ error: 'Too many requests' }, { status: 429 }) }),
      })

      const gateRes = await LOGIN_ROUTE_POST(
        new NextRequest('http://localhost/api/auth/login', {
          method: 'POST',
          headers: { 'x-forwarded-for': '203.0.113.200' },
        }),
      )
      expect(gateRes.status).toBe(429)
      expect(mockGetCachedRateLimiterService).not.toHaveBeenCalled()
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({
        outcome: 'limited_429',
        source: 'http_fallback',
        policyKey: 'login_request_gate',
        route: '/auth/login',
        method: 'POST',
        moduleId: 'auth',
        clientKey: '203.0.113.200',
        clientKindHint: 'ip',
      })

      // Unregister request gate and hit real login rate limiter inside POST /api/auth/login
      unregisterRequestGate('telemetry-test-gate')
      events.length = 0
      const realHelpers = jest.requireActual('@open-mercato/shared/lib/ratelimit/helpers') as typeof import('@open-mercato/shared/lib/ratelimit/helpers')
      const service = new RateLimiterService({
        enabled: true,
        strategy: 'memory',
        keyPrefix: 'rl-login-test',
        trustProxyDepth: 1,
      })
      mockGetCachedRateLimiterService.mockReturnValue(service)
      mockCheckRateLimit.mockImplementation((...args: unknown[]) =>
        (realHelpers.checkRateLimit as (...inner: unknown[]) => Promise<NextResponse | null>)(...args),
      )

      const makeLoginReq = () =>
        new NextRequest('http://localhost/api/auth/login', {
          method: 'POST',
          headers: {
            'content-type': 'application/x-www-form-urlencoded',
            'x-forwarded-for': '203.0.113.201',
          },
          body: 'email=attacker@example.com&password=bad',
        })

      // Default login compound limit is 5 points; 6th attempt returns 429 attributed to POST /auth/login
      let lastRes: Response | null = null
      for (let i = 0; i < 6; i += 1) {
        lastRes = await LOGIN_ROUTE_POST(makeLoginReq())
      }
      expect(lastRes?.status).toBe(429)
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({
        outcome: 'limited_429',
        source: 'store',
        route: '/auth/login',
        method: 'POST',
        moduleId: 'auth',
      })
    })
  })
})
