import { NextRequest } from 'next/server'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { findApiRouteManifestMatch } from '@open-mercato/shared/modules/registry'
import { registerModules } from '@open-mercato/shared/lib/modules/registry'
import { registerApiInterceptors } from '@open-mercato/shared/lib/crud/interceptor-registry'
import type { ApiInterceptor, InterceptorContext } from '@open-mercato/shared/lib/crud/api-interceptor'
import * as dispatcher from '../[...slug]/route'

let mockAuth: AuthContext
const mockHandler = jest.fn()
const mockResolve = jest.fn()

jest.mock('@/bootstrap-api', () => ({ bootstrap: jest.fn() }))
jest.mock('@/.mercato/generated/api-route-shards.generated', () => ({ apiRouteFacades: [] }), { virtual: true })
jest.mock('@open-mercato/shared/modules/registry', () => ({
  findApiRouteManifestMatch: jest.fn(), getApiRouteManifests: () => [], registerApiRouteManifests: jest.fn(),
}))
jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  attachTrustedAuthContext: jest.requireActual('@open-mercato/shared/lib/auth/server').attachTrustedAuthContext,
  resolveAuthFromRequestDetailed: async () => ({ auth: mockAuth, status: 'authenticated' }),
  shareDispatcherAuthResolution: jest.fn(),
}))
jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: jest.fn() }))
jest.mock('@open-mercato/core/bootstrap', () => ({ getCachedRateLimiterService: () => null }))
jest.mock('@open-mercato/core/modules/auth/services/rbacService', () => ({ RbacService: class {} }))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveFeatureCheckContext: async () => ({ organizationId: 'org-effective', scope: { tenantId: 'tenant-1' } }),
}))
jest.mock('@open-mercato/core/modules/auth/lib/tenantAccess', () => ({
  normalizeTenantId: (value: unknown) => value,
  enforceTenantSelection: jest.fn(), resolveIsSuperAdmin: async () => false,
}))
jest.mock('@open-mercato/cache', () => ({ runWithCacheTenant: (_tenant: unknown, run: () => unknown) => run() }))
jest.mock('@open-mercato/shared/lib/modules/resource-usage', () => ({
  withModuleResourceUsage: (_options: unknown, run: () => unknown) => run(),
}))
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({ getTelemetryRuntime: () => null, recordTelemetryHttpDuration: jest.fn() }))
jest.mock('@open-mercato/shared/modules/events', () => ({ getGlobalEventBus: () => ({ emit: async () => {} }) }))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ t: (key: string, fallback?: string) => fallback ?? key }),
}))

const path = 'example/items'

async function dispatch() {
  const { findApiRouteManifestMatch: matchRoute } = jest.requireActual<typeof import('@open-mercato/shared/modules/registry')>(
    '@open-mercato/shared/modules/registry',
  )
  jest.mocked(findApiRouteManifestMatch).mockImplementation((_routes, matchedMethod, pathname, request) => matchRoute([{
    moduleId: 'example', kind: 'route-file', path: `/${path}`, methods: ['GET'],
    load: async () => ({ GET: mockHandler, metadata: { GET: { requireAuth: true, requireFeatures: ['example.view'] } } }),
  }], matchedMethod, pathname, request))
  const request = new NextRequest(`http://localhost/api/${path}`, { method: 'GET', headers: { cookie: 'auth_token=session' } })
  return dispatcher.GET(request, { params: Promise.resolve({ slug: path.split('/') }) })
}

function responseHook(overrides: Partial<ApiInterceptor> = {}): ApiInterceptor {
  return { id: 'test.response', targetRoute: 'example/*', scope: 'request', methods: ['GET'], ...overrides }
}

function register(interceptors: ApiInterceptor[]) {
  registerApiInterceptors([{ moduleId: 'example', interceptors }])
}

function jsonResponse(body: unknown, init: ResponseInit = {}) {
  const response = Response.json(body, init)
  response.headers.append('set-cookie', 'first=1; Path=/')
  response.headers.append('set-cookie', 'second=2; Path=/')
  response.headers.set('x-om-organization-adjusted', '1')
  return response
}

describe('request-scope after interceptors in the API dispatcher', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    registerModules([{ id: 'example' }])
    mockAuth = { sub: 'staff-1', tenantId: 'tenant-1', orgId: 'org-1' }
    mockHandler.mockImplementation(async () => jsonResponse({ items: [{ id: 'a' }, { id: 'b' }] }))
    mockResolve.mockImplementation((name: string) => {
      if (name === 'em') return {}
      if (name === 'rbacService') return {
        userHasAllFeatures: async () => true,
        loadAcl: async () => ({ features: ['example.*'], isSuperAdmin: false }),
      }
      throw new Error(`[internal] Unexpected dependency ${name}`)
    })
    jest.mocked(createRequestContainer).mockResolvedValue({ resolve: mockResolve } as unknown as Awaited<ReturnType<typeof createRequestContainer>>)
    registerApiInterceptors([])
  })
  afterEach(() => {
    registerApiInterceptors([])
    registerModules([])
  })

  test('rewrites a JSON body and preserves headers and cookies', async () => {
    const after = jest.fn<ReturnType<NonNullable<ApiInterceptor['after']>>, Parameters<NonNullable<ApiInterceptor['after']>>>(
      async (_request, response) => ({ replace: { items: (response.body.items as Array<{ id: string }>).filter((item) => item.id === 'a') } }),
    )
    register([responseHook({ after })])
    const response = await dispatch()
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ items: [{ id: 'a' }] })
    expect(response.headers.get('x-om-organization-adjusted')).toBe('1')
    expect(response.headers.getSetCookie()).toEqual(['first=1; Path=/', 'second=2; Path=/'])
    const context: InterceptorContext = after.mock.calls[0][2]
    expect(context).toMatchObject({
      responseKind: 'json',
      effectiveOrganizationId: 'org-effective',
      requireFeatures: ['example.view'],
      routePattern: `/${path}`,
    })
  })

  test('passes the route requireFeatures to request-scope before hooks', async () => {
    const before = jest.fn<ReturnType<NonNullable<ApiInterceptor['before']>>, Parameters<NonNullable<ApiInterceptor['before']>>>(
      async () => ({ ok: true }),
    )
    register([responseHook({ before })])
    expect((await dispatch()).status).toBe(200)
    expect(before.mock.calls[0][1].requireFeatures).toEqual(['example.view'])
  })

  test('replaces a successful response with a 404', async () => {
    register([responseHook({ after: async () => ({ statusCode: 404, replace: { error: 'Not found' } }) })])
    const response = await dispatch()
    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ error: 'Not found' })
  })

  test('runs hooks in priority order and stops the chain after a non-2xx replacement', async () => {
    const calls: string[] = []
    register([
      responseHook({ id: 'test.low', priority: 1, after: async () => { calls.push('low'); return { merge: { low: true } } } }),
      responseHook({ id: 'test.high', priority: 10, after: async () => { calls.push('high'); return { merge: { high: true } } } }),
    ])
    expect(await (await dispatch()).json()).toMatchObject({ high: true, low: true })
    expect(calls).toEqual(['high', 'low'])

    calls.length = 0
    register([
      responseHook({ id: 'test.low', priority: 1, after: async () => { calls.push('low'); return {} } }),
      responseHook({ id: 'test.high', priority: 10, after: async () => { calls.push('high'); return { statusCode: 404, replace: {} } } }),
    ])
    expect((await dispatch()).status).toBe(404)
    expect(calls).toEqual(['high'])
  })

  test.each([
    ['stream', () => new Response('data: 1\n\n', { headers: { 'content-type': 'text/event-stream' } })],
    ['other', () => new Response('plain', { headers: { 'content-type': 'text/plain' } })],
  ] as const)('passes a %s response through untouched and tells the hook', async (kind, build) => {
    const original = build()
    mockHandler.mockImplementation(async () => original)
    const after = jest.fn(async () => ({ statusCode: 404, replace: { error: 'Not found' } }))
    register([responseHook({ after })])
    const text = jest.spyOn(original, 'text')
    const response = await dispatch()
    expect(text).not.toHaveBeenCalled()
    expect(response.headers.get('content-type')).toBe(original.headers.get('content-type'))
    expect(await response.text()).toBe(kind === 'stream' ? 'data: 1\n\n' : 'plain')
    expect(after).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ body: {} }), expect.objectContaining({ responseKind: kind }))
  })

  test('leaves non-2xx responses untouched without calling the hook', async () => {
    const original = Response.json({ error: 'conflict' }, { status: 409 })
    mockHandler.mockImplementation(async () => original)
    const after = jest.fn(async () => ({ replace: { leaked: true } }))
    register([responseHook({ after })])
    const text = jest.spyOn(original, 'text')
    const response = await dispatch()
    expect(text).not.toHaveBeenCalled()
    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({ error: 'conflict' })
    expect(after).not.toHaveBeenCalled()
  })

  test('fails closed when an after hook throws', async () => {
    register([responseHook({ after: async () => { throw new Error('test hook failure') } })])
    expect((await dispatch()).status).toBe(500)
  })

  test('never reads the body when a request-scope after hook does not match the route dynamically', async () => {
    const original = jsonResponse({ items: [] })
    const text = jest.spyOn(original, 'text')
    const clone = jest.spyOn(original, 'clone')
    mockHandler.mockImplementation(async () => original)
    const after = jest.fn(async () => ({ replace: { leaked: true } }))
    const matches = jest.fn(() => false)
    register([responseHook({ targetRoute: '*', matches, after })])
    const response = await dispatch()
    expect(matches).toHaveBeenCalledWith({ path, method: 'GET', scope: 'request' })
    expect(after).not.toHaveBeenCalled()
    expect(text).not.toHaveBeenCalled()
    expect(clone).not.toHaveBeenCalled()
    expect(await response.json()).toEqual({ items: [] })
  })

  test('never reads the body or creates a container without request-scope after hooks', async () => {
    const original = jsonResponse({ items: [] })
    const text = jest.spyOn(original, 'text')
    const json = jest.spyOn(original, 'json')
    const clone = jest.spyOn(original, 'clone')
    mockHandler.mockImplementation(async () => original)
    register([{ id: 'test.route', targetRoute: 'example/*', methods: ['GET'], after: async () => ({ replace: { leaked: true } }) }])
    const response = await dispatch()
    expect(text).not.toHaveBeenCalled()
    expect(json).not.toHaveBeenCalled()
    expect(clone).not.toHaveBeenCalled()
    expect(mockResolve).not.toHaveBeenCalledWith('em')
    expect(await response.json()).toEqual({ items: [] })
  })
})
