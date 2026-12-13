import { NextRequest, NextResponse } from 'next/server'
import type { ApiRouteManifestEntry, HttpMethod } from '@open-mercato/shared/modules/registry'
import { registerRequestGate, unregisterRequestGate } from '@open-mercato/shared/lib/runtime/request-gate'
import { registerRequestObserver } from '@open-mercato/shared/lib/observability/requestObserver'

// The default-off runtime bridge is mocked so we can assert dispatcher wiring
// (5xx + recordHttpDuration on every completed request) without a real backend.
// The semconv histogram shape recordHttpDuration emits is covered by the
// telemetry package's own nextjs tests; here we only verify the dispatcher
// calls it with the right method/route/status.
const mockReportError = jest.fn()
const mockRecordHttpDuration = jest.fn()
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({
    reportError: mockReportError,
    recordHttpDuration: mockRecordHttpDuration,
  }),
}))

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
  auth: { sub: string; tenantId?: string | null; orgId?: string | null; roles?: string[] } | null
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

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveFeatureCheckContext: jest.fn(async () => ({
    scope: { tenantId: 'tenant-1', selectedId: null },
    organizationId: null,
    allowedOrganizationIds: null,
  })),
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

// Routes covering public 200/400/500, pre-handler throw sites, auth-gated 401/403/429/503, and rate-limited 429 paths.
const okHandler = async () => new Response('ok', { status: 200 })
const throwingHandler = async () => {
  throw new Error('boom')
}
const primitiveThrowingHandler = async () => {
  throw 'primitive-boom'
}
const badRequestHandler = async () => new Response('bad', { status: 400 })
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

import { GET } from '@/app/api/[...slug]/route'

function request(path: string): NextRequest {
  return new NextRequest(`http://localhost/api${path}`, { method: 'GET' })
}

beforeEach(() => {
  mockReportError.mockClear()
  mockRecordHttpDuration.mockClear()
  mockResolveAuthFromRequestDetailed.mockReset()
  mockResolveAuthFromRequestDetailed.mockResolvedValue({ auth: null, status: 'unauthenticated' })
  mockUserHasAllFeatures.mockReset()
  mockUserHasAllFeatures.mockResolvedValue(false)
  mockGetCachedRateLimiterService.mockReset()
  mockGetCachedRateLimiterService.mockReturnValue(null)
  mockCheckRateLimit.mockReset()
  mockCheckRateLimit.mockResolvedValue(null)
  mockBeforeAuth.mockReset()
  mockBeforeAuth.mockResolvedValue(null)
  mockFindApiRouteManifestMatch.mockReset()
  mockFindApiRouteManifestMatch.mockImplementation((_routes: ApiRouteManifestEntry[], method: HttpMethod, pathname: string) => {
    const route = getMockedApiRoutes().find((entry) => entry.path === pathname && entry.methods.includes(method))
    return route ? { route, params: {} } : undefined
  })
})

afterEach(() => {
  unregisterRequestGate('telemetry-test-gate')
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
})

describe('API dispatcher request observer seam (PERF_APM_STUB)', () => {
  const finished: Array<[string, string, number]> = []
  const tenants: Array<string | null | undefined> = []
  let disposeObserver: (() => void) | undefined

  beforeEach(() => {
    finished.length = 0
    tenants.length = 0
    disposeObserver = registerRequestObserver({
      startRequest: () => ({
        finish: (method, route, status, tenantId) => {
          finished.push([method, route, status])
          tenants.push(tenantId)
        },
      }),
    })
  })

  afterEach(() => {
    disposeObserver?.()
    disposeObserver = undefined
  })

  const params = (...slug: string[]) => ({ params: Promise.resolve({ slug }) })

  it('finishes the observed request once on every dispatcher exit path', async () => {
    expect((await GET(request('/tele/ok'), params('tele', 'ok'))).status).toBe(200)
    expect((await GET(request('/tele/bad'), params('tele', 'bad'))).status).toBe(400)
    expect((await GET(request('/tele/missing'), params('tele', 'missing'))).status).toBe(404)
    expect((await GET(request('/tele/protected'), params('tele', 'protected'))).status).toBe(401)
    await expect(GET(request('/tele/boom'), params('tele', 'boom'))).rejects.toThrow('boom')
    registerRequestGate({
      id: 'telemetry-test-gate',
      evaluate: () => ({ response: Response.json({ error: 'shedding' }, { status: 503 }) }),
    })
    expect((await GET(request('/tele/ok'), params('tele', 'ok'))).status).toBe(503)

    expect(finished).toEqual([
      ['GET', '/tele/ok', 200],
      ['GET', '/tele/bad', 400],
      ['GET', '<unmatched>', 404],
      ['GET', '/tele/protected', 401],
      ['GET', '/tele/boom', 500],
      ['GET', '<admission>', 503],
    ])
  })

  it('passes the actor tenant, or the effective feature scope tenant, and null without auth', async () => {
    const actor = { auth: { sub: 'user-1', tenantId: 'tenant-actor', orgId: null, roles: [] }, status: 'authenticated' }
    mockResolveAuthFromRequestDetailed.mockResolvedValueOnce(actor)
    expect((await GET(request('/tele/protected'), params('tele', 'protected'))).status).toBe(200)
    mockResolveAuthFromRequestDetailed.mockResolvedValueOnce(actor)
    mockUserHasAllFeatures.mockResolvedValueOnce(true)
    expect((await GET(request('/tele/feature'), params('tele', 'feature'))).status).toBe(200)
    mockResolveAuthFromRequestDetailed.mockResolvedValueOnce(actor)
    expect((await GET(request('/tele/feature'), params('tele', 'feature'))).status).toBe(403)
    expect((await GET(request('/tele/protected'), params('tele', 'protected'))).status).toBe(401)
    expect((await GET(request('/tele/missing'), params('tele', 'missing'))).status).toBe(404)
    registerRequestGate({
      id: 'telemetry-test-gate',
      evaluate: () => ({ response: Response.json({ error: 'shedding' }, { status: 503 }) }),
    })
    expect((await GET(request('/tele/ok'), params('tele', 'ok'))).status).toBe(503)

    expect(tenants).toEqual(['tenant-actor', 'tenant-1', 'tenant-1', null, null, null])
  })

  it('does not call the observer after it is unregistered', async () => {
    disposeObserver?.()
    disposeObserver = undefined
    expect((await GET(request('/tele/ok'), params('tele', 'ok'))).status).toBe(200)
    expect(finished).toEqual([])
  })
})
