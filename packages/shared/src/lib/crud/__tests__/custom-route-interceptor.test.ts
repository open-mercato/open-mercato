import { registerApiInterceptors } from '@open-mercato/shared/lib/crud/interceptor-registry'
import { runCustomRouteAfterInterceptors } from '@open-mercato/shared/lib/crud/custom-route-interceptor'
import type { InterceptorContext } from '@open-mercato/shared/lib/crud/api-interceptor'

function buildArgs() {
  return {
    routePath: 'auth/login',
    method: 'POST' as const,
    request: {
      method: 'POST' as const,
      url: 'http://localhost/api/auth/login',
      headers: {},
      body: { email: 'user@example.com' },
    },
    response: {
      statusCode: 200,
      body: { ok: true, token: 'token-1', redirect: '/backend' },
      headers: { 'x-test': '1' },
    },
    context: {
      em: {} as InterceptorContext['em'],
      container: { resolve: jest.fn() } as unknown as InterceptorContext['container'],
    },
  }
}

describe('runCustomRouteAfterInterceptors', () => {
  beforeEach(() => {
    registerApiInterceptors([])
    jest.clearAllMocks()
  })

  test('returns unchanged response when no interceptor matches', async () => {
    const result = await runCustomRouteAfterInterceptors(buildArgs())

    expect(result).toEqual({
      ok: true,
      statusCode: 200,
      body: { ok: true, token: 'token-1', redirect: '/backend' },
      headers: { 'x-test': '1' },
    })
  })

  test('supports merge result from matching after interceptor', async () => {
    registerApiInterceptors([
      {
        moduleId: 'example',
        interceptors: [
          {
            id: 'example.auth.login.merge',
            targetRoute: 'auth/login',
            methods: ['POST'],
            async after() {
              return { merge: { mfa_required: true } }
            },
          },
        ],
      },
    ])

    const result = await runCustomRouteAfterInterceptors(buildArgs())
    expect(result.ok).toBe(true)
    expect(result.body).toEqual({
      ok: true,
      token: 'token-1',
      redirect: '/backend',
      mfa_required: true,
    })
  })

  test('supports replace result from matching after interceptor', async () => {
    registerApiInterceptors([
      {
        moduleId: 'example',
        interceptors: [
          {
            id: 'example.auth.login.replace',
            targetRoute: 'auth/login',
            methods: ['POST'],
            async after() {
              return { replace: { ok: true, mfa_required: true, challenge_id: 'c-1', token: 'pending' } }
            },
          },
        ],
      },
    ])

    const result = await runCustomRouteAfterInterceptors(buildArgs())
    expect(result.ok).toBe(true)
    expect(result.body).toEqual({
      ok: true,
      mfa_required: true,
      challenge_id: 'c-1',
      token: 'pending',
    })
  })

  test('propagates timeout failures from interceptor runner', async () => {
    registerApiInterceptors([
      {
        moduleId: 'example',
        interceptors: [
          {
            id: 'example.auth.login.timeout',
            targetRoute: 'auth/login',
            methods: ['POST'],
            timeoutMs: 10,
            async after() {
              await new Promise((resolve) => setTimeout(resolve, 500))
              return {}
            },
          },
        ],
      },
    ])

    const result = await runCustomRouteAfterInterceptors(buildArgs())
    expect(result.ok).toBe(false)
    expect(result.statusCode).toBe(504)
  })

  test('supports unauthenticated execution context defaults', async () => {
    const capturedContexts: Array<{ userId: string; organizationId: string; tenantId: string; userFeatures?: string[] }> = []
    registerApiInterceptors([
      {
        moduleId: 'example',
        interceptors: [
          {
            id: 'example.auth.login.capture-context',
            targetRoute: 'auth/login',
            methods: ['POST'],
            async after(_request, _response, context) {
              capturedContexts.push({
                userId: context.userId,
                organizationId: context.organizationId,
                tenantId: context.tenantId,
                userFeatures: context.userFeatures,
              })
              return {}
            },
          },
        ],
      },
    ])

    const result = await runCustomRouteAfterInterceptors(buildArgs())
    expect(result.ok).toBe(true)
    expect(capturedContexts).toEqual([
      {
        userId: '',
        organizationId: '',
        tenantId: '',
        userFeatures: [],
      },
    ])
  })

  test('applies headers returned by a matching after interceptor', async () => {
    registerApiInterceptors([
      {
        moduleId: 'example',
        interceptors: [
          {
            id: 'example.auth.login.headers',
            targetRoute: 'auth/login',
            methods: ['POST'],
            async after() {
              return { merge: { mfa_required: true }, headers: { 'set-cookie': 'om_example=1; Path=/' } }
            },
          },
        ],
      },
    ])

    const result = await runCustomRouteAfterInterceptors(buildArgs())

    expect(result.ok).toBe(true)
    expect(result.headers).toEqual({ 'x-test': '1', 'set-cookie': 'om_example=1; Path=/' })
    expect(result.body).toMatchObject({ mfa_required: true })
  })

  test('lets the last interceptor to run win a header collision, as the body merge does', async () => {
    registerApiInterceptors([
      {
        moduleId: 'example',
        interceptors: [
          {
            id: 'example.auth.login.headers.runs-last',
            targetRoute: 'auth/login',
            methods: ['POST'],
            priority: 1,
            async after() {
              return { headers: { 'x-test': 'runs-last' } }
            },
          },
          {
            id: 'example.auth.login.headers.runs-first',
            targetRoute: 'auth/login',
            methods: ['POST'],
            priority: 2,
            async after() {
              return { headers: { 'x-test': 'runs-first' } }
            },
          },
        ],
      },
    ])

    const result = await runCustomRouteAfterInterceptors(buildArgs())

    expect(result.headers['x-test']).toBe('runs-last')
  })

  test('resolves a header collision that differs only in case, as last-wins', async () => {
    registerApiInterceptors([
      {
        moduleId: 'example',
        interceptors: [
          {
            id: 'example.auth.login.header.upper',
            targetRoute: 'auth/login',
            methods: ['POST'],
            priority: 2,
            async after() {
              return { headers: { 'X-Foo': 'first' } }
            },
          },
          {
            id: 'example.auth.login.header.lower',
            targetRoute: 'auth/login',
            methods: ['POST'],
            priority: 1,
            async after() {
              return { headers: { 'x-foo': 'second' } }
            },
          },
        ],
      },
    ])

    const result = await runCustomRouteAfterInterceptors(buildArgs())
    expect(result.ok).toBe(true)
    expect(result.headers).toEqual({ 'x-test': '1', 'x-foo': 'second' })
    expect(new Headers(result.headers).get('x-foo')).toBe('second')
  })

  test('lower-cases a header name the route itself seeded', async () => {
    const args = buildArgs()
    args.response.headers = { 'X-Test': '1' }

    const result = await runCustomRouteAfterInterceptors(args)
    expect(result.headers).toEqual({ 'x-test': '1' })
  })

  test.each([
    ['an invalid header name', { 'x foo': 'v' }],
    ['a value carrying CRLF', { 'x-foo': 'a\r\nx-injected: 1' }],
    ['a control character', { 'x-foo': 'a\u0001b' }],
    ['DEL', { 'x-foo': 'a\u007fb' }],
    ['a value outside Latin-1', { 'x-foo': 'café €' }],
    ['an array instead of a header map', ['a']],
    ['a non-string header value', { 'x-foo': 42 }],
    ['a prototype-pollution header name', JSON.parse('{"__proto__":"polluted"}')],
  ])('fails with the runner\'s attributed error on %s', async (_label, headers) => {
    registerApiInterceptors([
      {
        moduleId: 'example',
        interceptors: [
          {
            id: 'example.auth.login.header.invalid',
            targetRoute: 'auth/login',
            methods: ['POST'],
            async after() {
              return { headers: headers as Record<string, string> }
            },
          },
        ],
      },
    ])

    const result = await runCustomRouteAfterInterceptors(buildArgs())
    expect(result.ok).toBe(false)
    expect(result.statusCode).toBe(500)
    expect(result.body.error).toBe('Internal interceptor error')
    expect(result.body.interceptorId).toBe('example.auth.login.header.invalid')
    expect(result.headers).toEqual({ 'x-test': '1' })
  })

  test('accepts horizontal tabs and Latin-1 in header values', async () => {
    registerApiInterceptors([
      {
        moduleId: 'example',
        interceptors: [
          {
            id: 'example.auth.login.header.latin1',
            targetRoute: 'auth/login',
            methods: ['POST'],
            async after() {
              return { headers: { 'x-foo': 'caf\u00e9\tmenu' } }
            },
          },
        ],
      },
    ])

    const result = await runCustomRouteAfterInterceptors(buildArgs())
    expect(result.ok).toBe(true)
    expect(() => new Headers(result.headers)).not.toThrow()
    expect(result.headers['x-foo']).toBe('caf\u00e9\tmenu')
  })

  test('propagates interceptor exceptions as failed responses', async () => {
    registerApiInterceptors([
      {
        moduleId: 'example',
        interceptors: [
          {
            id: 'example.auth.login.throw',
            targetRoute: 'auth/login',
            methods: ['POST'],
            async after() {
              throw new Error('boom')
            },
          },
        ],
      },
    ])

    const result = await runCustomRouteAfterInterceptors(buildArgs())
    expect(result.ok).toBe(false)
    expect(result.statusCode).toBe(500)
    expect(result.body.error).toBe('Internal interceptor error')
  })
})
