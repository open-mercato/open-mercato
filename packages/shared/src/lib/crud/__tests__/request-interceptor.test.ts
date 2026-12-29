import type { ApiInterceptor, InterceptorContext, InterceptorRequest } from '../api-interceptor'
import { getApiInterceptorsForRoute, registerApiInterceptors } from '../interceptor-registry'
import { runApiInterceptorsBefore, runApiInterceptorsAfter } from '../interceptor-runner'
import { runInOwnedRequestScope, trackRequestScopeDisposal } from '../../di/request-scope'

const request: InterceptorRequest = { method: 'GET', url: 'http://localhost/api/sales/orders', headers: {} }
const context: InterceptorContext = {
  userId: 'staff-1', tenantId: 'tenant-1', organizationId: 'org-1',
  em: {} as InterceptorContext['em'],
  container: {} as InterceptorContext['container'],
  userFeatures: ['sales.*'],
  auth: { sub: 'staff-1', tenantId: 'tenant-1', orgId: 'org-1' },
}
const args = { routePath: 'sales/orders', method: 'GET' as const, request, context }

function register(interceptors: ApiInterceptor[]) {
  registerApiInterceptors([{ moduleId: 'example', interceptors }])
}

function admission(overrides: Partial<ApiInterceptor> = {}): ApiInterceptor {
  return {
    id: 'example.admission', targetRoute: '*', scope: 'request', methods: ['GET'],
    before: async () => ({ ok: false, statusCode: 403, message: 'test enrollment required' }),
    ...overrides,
  }
}

describe('request-scoped API admission', () => {
  beforeEach(() => {
    jest.useFakeTimers()
    registerApiInterceptors([])
  })
  afterEach(() => {
    registerApiInterceptors([])
    jest.clearAllTimers()
    jest.useRealTimers()
  })

  test('keeps default route hooks isolated from request admission in both directions', async () => {
    const routeBefore = jest.fn(async () => ({ ok: true, query: { narrowed: true } }))
    const routeAfter = jest.fn(async () => ({ merge: { enriched: true } }))
    const requestBefore = jest.fn(admission().before)
    register([
      { id: 'example.route', targetRoute: 'sales/*', methods: ['GET'], before: routeBefore, after: routeAfter },
      admission({ before: requestBefore, after: async () => ({ replace: { unwanted: true } }) }),
    ])
    expect(getApiInterceptorsForRoute('sales/orders', 'GET').map((entry) => entry.interceptor.id)).toEqual(['example.route'])
    expect(getApiInterceptorsForRoute('sales/orders', 'GET', 'request').map((entry) => entry.interceptor.id)).toEqual(['example.admission'])
    expect(await runApiInterceptorsBefore(args)).toMatchObject({ ok: true, request: { query: { narrowed: true } } })
    expect(routeBefore).toHaveBeenCalledTimes(1)
    expect(requestBefore).not.toHaveBeenCalled()
    expect(await runApiInterceptorsBefore({ ...args, scope: 'request' })).toMatchObject({ ok: false, statusCode: 403 })
    expect(routeBefore).toHaveBeenCalledTimes(1)
    expect(requestBefore).toHaveBeenCalledTimes(1)
    expect(jest.getTimerCount()).toBe(0)
    expect(await runApiInterceptorsAfter({ ...args, response: { statusCode: 200, body: { ok: true }, headers: {} } }))
      .toMatchObject({ body: { ok: true, enriched: true } })
    expect(routeAfter).toHaveBeenCalledTimes(1)
  })

  test.each(['body', 'query', 'headers'] as const)('fails closed on a request-scoped %s rewrite', async (field) => {
    register([admission({ before: async () => ({ ok: true, [field]: { injected: true } }) })])
    expect(await runApiInterceptorsBefore({ ...args, scope: 'request' })).toMatchObject({ ok: false, statusCode: 500 })
  })

  test('returns a rejecting interceptor code in the error body for both scopes', async () => {
    register([
      admission({ before: async () => ({ ok: false, statusCode: 403, message: 'Write denied', code: 'ACCESS_SCOPE_WRITE_DENIED' }) }),
      { id: 'example.route', targetRoute: 'sales/*', methods: ['GET'], before: async () => ({ ok: false, statusCode: 409, code: 'ROUTE_CONFLICT' }) },
    ])
    expect(await runApiInterceptorsBefore({ ...args, scope: 'request' })).toMatchObject({
      ok: false,
      statusCode: 403,
      body: { error: 'Write denied', code: 'ACCESS_SCOPE_WRITE_DENIED' },
    })
    expect(await runApiInterceptorsBefore(args)).toMatchObject({
      ok: false,
      statusCode: 409,
      body: { error: 'Request blocked by API interceptor', code: 'ROUTE_CONFLICT' },
    })
  })

  test('omits code from the error body when the interceptor gives none', async () => {
    register([admission()])
    const result = await runApiInterceptorsBefore({ ...args, scope: 'request' })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.body).not.toHaveProperty('code')
  })

  test('collects route-scope accessTerms in order and rejects them in request scope', async () => {
    const mine = { op: 'eq' as const, column: 'owner_id', value: 'staff-1' }
    const team = { op: 'in' as const, column: 'team_id', values: ['team-a'] }
    register([
      { id: 'example.mine', targetRoute: 'sales/*', methods: ['GET'], before: async () => ({ ok: true, accessTerms: [mine] }) },
      { id: 'example.none', targetRoute: 'sales/*', methods: ['GET'], before: async () => ({ ok: true, accessTerms: [] }) },
      { id: 'example.team', targetRoute: 'sales/*', methods: ['GET'], before: async () => ({ ok: true, accessTerms: [team] }) },
    ])
    expect(await runApiInterceptorsBefore(args)).toMatchObject({ ok: true, accessTerms: [mine, team] })
    register([admission({ before: async () => ({ ok: true, accessTerms: [mine] }) })])
    expect(await runApiInterceptorsBefore({ ...args, scope: 'request' })).toMatchObject({ ok: false, statusCode: 500 })
    register([admission({ before: async () => ({ ok: true, accessTerms: [] }) })])
    expect(await runApiInterceptorsBefore({ ...args, scope: 'request' })).toMatchObject({ ok: true, accessTerms: [] })
  })

  test('preserves wildcard feature policy for scoped admission', async () => {
    const before = jest.fn(async () => ({ ok: false, statusCode: 403 }))
    register([admission({ features: ['sales.orders.manage'], before })])
    expect(await runApiInterceptorsBefore({ ...args, scope: 'request' })).toMatchObject({ ok: false, statusCode: 403 })
    expect(before).toHaveBeenCalledTimes(1)
  })

  test('fails closed on thrown admission errors', async () => {
    register([admission({ before: async () => { throw new Error('test admission unavailable') } })])
    expect(await runApiInterceptorsBefore({ ...args, scope: 'request' })).toMatchObject({ ok: false, statusCode: 500 })
  })

  test('fails closed when admission times out', async () => {
    register([admission({ timeoutMs: 20, before: () => new Promise(() => {}) })])
    const result = runApiInterceptorsBefore({ ...args, scope: 'request' })
    await jest.advanceTimersByTimeAsync(21)
    expect(await result).toMatchObject({ ok: false, statusCode: 504 })
  })

  test('keeps request resources owned while a timed-out admission hook settles', async () => {
    const dispose = jest.fn(async () => {})
    let finishHook: () => void = () => {}
    const hook = new Promise<{ ok: true }>((resolve) => {
      finishHook = () => resolve({ ok: true })
    })
    register([admission({ timeoutMs: 20, before: () => hook })])

    const pendingResponse = runInOwnedRequestScope(async () => {
      trackRequestScopeDisposal({ dispose })
      const result = await runApiInterceptorsBefore({ ...args, scope: 'request' })
      return Response.json(result, { status: result.ok ? 200 : result.statusCode })
    })
    await jest.advanceTimersByTimeAsync(21)
    const response = await pendingResponse
    expect(response.status).toBe(504)

    const body = response.json()
    await jest.advanceTimersByTimeAsync(0)
    expect(dispose).not.toHaveBeenCalled()
    finishHook()
    await body
    expect(dispose).toHaveBeenCalledTimes(1)
  })
  test('runs request-scoped after hooks only in request scope and honors a status replacement', async () => {
    const routeAfter = jest.fn(async () => ({ merge: { route: true } }))
    const requestAfter = jest.fn(async () => ({ statusCode: 404, replace: { error: 'Not found' } }))
    register([
      { id: 'example.route', targetRoute: 'sales/*', methods: ['GET'], after: routeAfter },
      admission({ before: undefined, after: requestAfter }),
    ])
    const response = { statusCode: 200, body: { ok: true }, headers: {} }
    expect(await runApiInterceptorsAfter({ ...args, response })).toEqual({ ok: true, statusCode: 200, body: { ok: true, route: true }, headers: {} })
    expect(requestAfter).not.toHaveBeenCalled()
    expect(await runApiInterceptorsAfter({ ...args, response, scope: 'request' }))
      .toEqual({ ok: true, statusCode: 404, body: { error: 'Not found' }, headers: {} })
    expect(routeAfter).toHaveBeenCalledTimes(1)
  })

  test('applies an optional dynamic matcher after targetRoute in both scopes', async () => {
    const matches = jest.fn(({ path }: { path: string }) => path === 'sales/orders')
    const after = jest.fn(async () => ({ merge: { governed: true } }))
    register([
      admission({ id: 'example.dynamic', before: undefined, after, matches }),
      { id: 'example.route-dynamic', targetRoute: 'sales/*', methods: ['GET'], matches: () => false, after },
    ])
    expect(getApiInterceptorsForRoute('sales/orders', 'GET', 'request').map((entry) => entry.interceptor.id)).toEqual(['example.dynamic'])
    expect(matches).toHaveBeenCalledWith({ path: 'sales/orders', method: 'GET', scope: 'request' })
    expect(getApiInterceptorsForRoute('sales/quotes', 'GET', 'request')).toEqual([])
    expect(getApiInterceptorsForRoute('sales/orders', 'GET')).toEqual([])
    const response = { statusCode: 200, body: { ok: true }, headers: {} }
    expect(await runApiInterceptorsAfter({ ...args, routePath: 'sales/quotes', response, scope: 'request' })).toMatchObject({ body: { ok: true } })
    expect(after).not.toHaveBeenCalled()
    expect(await runApiInterceptorsAfter({ ...args, response, scope: 'request' })).toMatchObject({ body: { ok: true, governed: true } })
    expect(after).toHaveBeenCalledTimes(1)
  })

  test('does not evaluate the matcher when targetRoute or methods do not match', () => {
    const matches = jest.fn(() => true)
    register([admission({ targetRoute: 'catalog/*', matches })])
    expect(getApiInterceptorsForRoute('sales/orders', 'GET', 'request')).toEqual([])
    expect(getApiInterceptorsForRoute('catalog/products', 'POST', 'request')).toEqual([])
    expect(matches).not.toHaveBeenCalled()
  })

  test('ignores statusCode from route-scoped after hooks', async () => {
    register([{ id: 'example.route', targetRoute: 'sales/*', methods: ['GET'], after: async () => ({ statusCode: 404 }) }])
    const result = await runApiInterceptorsAfter({ ...args, response: { statusCode: 200, body: {}, headers: {} } })
    expect(result.statusCode).toBe(200)
  })

  test.each([99, 150, 600, 200.5])('fails closed on an invalid request-scoped status %p', async (statusCode) => {
    register([admission({ before: undefined, after: async () => ({ statusCode }) })])
    const result = await runApiInterceptorsAfter({ ...args, response: { statusCode: 200, body: {}, headers: {} }, scope: 'request' })
    expect(result).toMatchObject({ ok: false, statusCode: 500 })
  })

  test('applies headers returned by request-scoped after hooks while preserving existing response headers', async () => {
    register([admission({ before: undefined, after: async () => ({ headers: { 'x-request-hook': 'applied' } }) })])
    const originalHeaders = new Headers({ 'content-type': 'application/json', 'x-existing': 'kept' })
    originalHeaders.append('set-cookie', 'auth_token=a; Path=/')
    originalHeaders.append('set-cookie', 'session_token=b; Path=/')
    const original = new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: originalHeaders,
    })
    const { runRequestScopeAfterInterceptors } = await import('../request-after-interceptors')
    const rewritten = await runRequestScopeAfterInterceptors({
      response: original,
      routePath: args.routePath,
      method: args.method,
      request: args.request,
      context: args.context,
    })
    expect(rewritten.status).toBe(200)
    expect(rewritten.headers.get('x-existing')).toBe('kept')
    expect(rewritten.headers.get('x-request-hook')).toBe('applied')
    expect(rewritten.headers.getSetCookie()).toEqual(['auth_token=a; Path=/', 'session_token=b; Path=/'])
  })

  test('appends an interceptor set-cookie header without erasing route-issued cookies', async () => {
    register([admission({ before: undefined, after: async () => ({ headers: { 'set-cookie': 'om_flag=1; Path=/' } }) })])
    const originalHeaders = new Headers({ 'content-type': 'application/json' })
    originalHeaders.append('set-cookie', 'auth_token=a; Path=/')
    originalHeaders.append('set-cookie', 'session_token=b; Path=/')
    const original = new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: originalHeaders,
    })
    const { runRequestScopeAfterInterceptors } = await import('../request-after-interceptors')
    const rewritten = await runRequestScopeAfterInterceptors({
      response: original,
      routePath: args.routePath,
      method: args.method,
      request: args.request,
      context: args.context,
    })
    expect(rewritten.status).toBe(200)
    expect(rewritten.headers.getSetCookie()).toEqual([
      'auth_token=a; Path=/',
      'session_token=b; Path=/',
      'om_flag=1; Path=/',
    ])
  })
})
