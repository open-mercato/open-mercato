import { NextRequest } from 'next/server'
import type { ApiRouteManifestEntry, HttpMethod } from '@open-mercato/shared/modules/registry'

// The default-off runtime bridge is mocked so we can assert dispatcher wiring
// 5xx + recordHttpDuration on every completed request) without a real backend.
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

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  attachTrustedAuthContext: jest.requireActual('@open-mercato/shared/lib/auth/server').attachTrustedAuthContext,
  resolveAuthFromRequestDetailed: jest.fn(async () => ({ auth: null, status: 'unauthenticated' })),
  shareDispatcherAuthResolution: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({ resolve: () => null }),
}))

// Three public routes: a 200, a 5xx (throws), and a returned 4xx.
const okHandler = async () => new Response('ok', { status: 200 })
const throwingHandler = async () => {
  throw new Error('boom')
}
const badRequestHandler = async () => new Response('bad', { status: 400 })

function getMockedApiRoutes(): ApiRouteManifestEntry[] {
  const publicMeta = { metadata: { GET: { requireAuth: false } } }
  return [
    { moduleId: 'tele', kind: 'route-file', path: '/tele/ok', methods: ['GET'], load: async () => ({ GET: okHandler, ...publicMeta }) },
    { moduleId: 'tele', kind: 'route-file', path: '/tele/boom', methods: ['GET'], load: async () => ({ GET: throwingHandler, ...publicMeta }) },
    { moduleId: 'tele', kind: 'route-file', path: '/tele/bad', methods: ['GET'], load: async () => ({ GET: badRequestHandler, ...publicMeta }) },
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
    findApiRouteManifestMatch: jest.fn((_routes: ApiRouteManifestEntry[], method: HttpMethod, pathname: string) => {
      const route = getMockedApiRoutes().find((entry) => entry.path === pathname && entry.methods.includes(method))
      return route ? { route, params: {} } : undefined
    }),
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
})
