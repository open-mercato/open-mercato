import { NextRequest } from 'next/server'
import { registerRequestGate, unregisterRequestGate } from '@open-mercato/shared/lib/runtime/request-gate'

jest.mock('@/lib/customDomainResolver', () => ({
  ensureWarmUp: jest.fn(async () => {}),
  getSharedCustomDomainRouter: jest.fn(() => ({ resolve: jest.fn(async () => null) })),
  isPlatformHost: jest.fn(() => true),
}))

jest.mock('@open-mercato/gateway-stripe/contentSecurityPolicy', () => ({
  stripeContentSecurityPolicy: { connectOrigins: [], scriptOrigins: [], frameOrigins: [] },
}))

jest.mock('@open-mercato/documents/contentSecurityPolicy', () => ({
  resolveDocumentsCollaborationCspOrigins: () => [],
}))

import { proxy } from '@/proxy'
import { proxy as templateProxy } from '../../../../packages/create-app/template/src/proxy'

const originalEnv = { ...process.env }

afterEach(() => {
  unregisterRequestGate('proxy-test-gate')
  process.env = { ...originalEnv }
})

describe.each([
  { app: 'monorepo', requestProxy: proxy },
  { app: 'standalone', requestProxy: templateProxy },
])('$app proxy frame policy', ({ requestProxy }) => {
  const allowedOrigin = 'https://studio.example.com:8443'
  const bothFlags = {
    GUIDED_TOUR_ENABLED: 'true',
    GUIDED_TOUR_EMBEDDED_ENABLED: 'true',
  }

  afterEach(() => {
    jest.restoreAllMocks()
  })

  it.each([
    { scenario: 'default settings', settings: {}, expected: "'self'" },
    { scenario: 'only guided tours enabled', settings: { GUIDED_TOUR_ENABLED: 'true' }, expected: "'self'" },
    { scenario: 'only embedding enabled', settings: { GUIDED_TOUR_EMBEDDED_ENABLED: 'true' }, expected: "'self'" },
    { scenario: 'both flags with an empty allowlist', settings: { ...bothFlags, GUIDED_TOUR_ALLOWED_ORIGINS: '' }, expected: "'self'" },
    { scenario: 'both flags with an allowlist', settings: bothFlags, expected: `'self' ${allowedOrigin}` },
    {
      scenario: 'the allowlist and development loopback framing',
      settings: { ...bothFlags, OM_DEV_SERVER_LOOPBACK_FRAMING: '1' },
      expected: `'self' http://localhost:* http://127.0.0.1:* ${allowedOrigin}`,
    },
  ])('uses the same nonce policy on both sides with $scenario', async ({ settings, expected }) => {
    jest.replaceProperty(process, 'env', {
      ...process.env,
      NODE_ENV: 'production',
      GUIDED_TOUR_ENABLED: 'false',
      GUIDED_TOUR_EMBEDDED_ENABLED: 'false',
      GUIDED_TOUR_ALLOWED_ORIGINS: allowedOrigin,
      OM_DEV_SERVER_LOOPBACK_FRAMING: '0',
      ...settings,
    })

    const response = await requestProxy(new NextRequest('https://mercato.example.com/backend/customers/people'))
    const contentSecurityPolicy = response.headers.get('content-security-policy')
    const nonce = response.headers.get('x-middleware-request-x-nonce')

    expect(contentSecurityPolicy?.split('; ').find((directive) => directive.startsWith('frame-ancestors ')))
      .toBe(`frame-ancestors ${expected}`)
    expect(response.headers.get('x-middleware-request-content-security-policy')).toBe(contentSecurityPolicy)
    expect(nonce).toBeTruthy()
    expect(contentSecurityPolicy).toContain(`'nonce-${nonce}'`)
  })
})

describe('proxy request gate', () => {
  it('passes pages through when no gate is registered', async () => {
    const response = await proxy(new NextRequest('http://localhost/backend'))
    expect(response.status).toBe(200)
    expect(response.headers.get('Content-Security-Policy')).toBeTruthy()
  })

  it('serves the gate response for page requests, keeping the CSP header', async () => {
    const seen: string[] = []
    registerRequestGate({
      id: 'proxy-test-gate',
      evaluate: (ctx) => {
        seen.push(`${ctx.surface} ${ctx.method} ${ctx.pathname} ${ctx.cookies.get('session') ?? '-'}`)
        return {
          response: new Response('<html>maintenance</html>', {
            status: 503,
            headers: { 'content-type': 'text/html; charset=utf-8', 'retry-after': '300' },
          }),
        }
      },
    })
    const request = new NextRequest('http://localhost/backend/customers', { headers: { cookie: 'session=abc' } })
    const response = await proxy(request)
    expect(response.status).toBe(503)
    expect(response.headers.get('retry-after')).toBe('300')
    expect(response.headers.get('Content-Security-Policy')).toBeTruthy()
    expect(await response.text()).toContain('maintenance')
    expect(seen).toEqual(['page GET /backend/customers abc'])
  })

  it('keeps a Content-Security-Policy the gate response already sets', async () => {
    registerRequestGate({
      id: 'proxy-test-gate',
      evaluate: () => ({
        response: new Response('<html></html>', {
          status: 503,
          headers: { 'content-security-policy': "default-src 'none'" },
        }),
      }),
    })
    const response = await proxy(new NextRequest('http://localhost/'))
    expect(response.headers.get('Content-Security-Policy')).toBe("default-src 'none'")
  })
})

describe('proxy guided-tour CSP frame-ancestors', () => {
  it.each([
    ['apps/mercato proxy', proxy],
    ['create-app template proxy', templateProxy],
  ])('includes configured guided-tour frame ancestors in %s when enabled', async (_label, handler) => {
    process.env.GUIDED_TOUR_ENABLED = 'true'
    process.env.GUIDED_TOUR_EMBEDDED_ENABLED = 'true'
    process.env.GUIDED_TOUR_ALLOWED_ORIGINS = 'https://docs.example.com, https://portal.example.com'
    delete process.env.OM_DEV_SERVER_LOOPBACK_FRAMING

    const response = await handler(new NextRequest('http://localhost/backend'))
    const csp = response.headers.get('Content-Security-Policy') ?? ''

    expect(csp).toContain("frame-ancestors 'self' https://docs.example.com https://portal.example.com")
  })

  it.each([
    ['apps/mercato proxy', proxy],
    ['create-app template proxy', templateProxy],
  ])('combines loopback framing and guided-tour frame ancestors in %s', async (_label, handler) => {
    process.env.OM_DEV_SERVER_LOOPBACK_FRAMING = '1'
    process.env.GUIDED_TOUR_ENABLED = 'true'
    process.env.GUIDED_TOUR_EMBEDDED_ENABLED = 'true'
    process.env.GUIDED_TOUR_ALLOWED_ORIGINS = 'https://docs.example.com'

    const response = await handler(new NextRequest('http://localhost/backend'))
    const csp = response.headers.get('Content-Security-Policy') ?? ''

    expect(csp).toContain("frame-ancestors 'self' http://localhost:* http://127.0.0.1:* https://docs.example.com")
  })

  it.each([
    ['apps/mercato proxy', proxy],
    ['create-app template proxy', templateProxy],
  ])('keeps frame-ancestors restricted to self in %s when embedded guided tours are disabled', async (_label, handler) => {
    process.env.GUIDED_TOUR_ENABLED = 'true'
    process.env.GUIDED_TOUR_EMBEDDED_ENABLED = 'false'
    process.env.GUIDED_TOUR_ALLOWED_ORIGINS = 'https://docs.example.com'
    delete process.env.OM_DEV_SERVER_LOOPBACK_FRAMING

    const response = await handler(new NextRequest('http://localhost/backend'))
    const csp = response.headers.get('Content-Security-Policy') ?? ''

    expect(csp).toContain("frame-ancestors 'self';")
    expect(csp).not.toContain('https://docs.example.com')
  })
})

describe.each([
  ['apps/mercato proxy', proxy],
  ['create-app template proxy', templateProxy],
])('embedded mode toggle in %s', (_label, handler) => {
  it('sets the embedded cookie and forwards it to the current render for ?embed=1', async () => {
    const response = await handler(new NextRequest('http://localhost/backend?embed=1', { headers: { cookie: 'a=1' } }))
    expect(response.cookies.get('om_embedded')?.value).toBe('1')
    expect(response.headers.get('x-middleware-request-cookie') ?? '').toContain('om_embedded=1')
  })

  it('clears the embedded cookie for ?embed=0', async () => {
    const response = await handler(new NextRequest('http://localhost/backend?embed=0', { headers: { cookie: 'om_embedded=1' } }))
    expect(response.cookies.get('om_embedded')?.value).toBe('')
    expect(response.headers.get('x-middleware-request-cookie') ?? '').not.toContain('om_embedded=1')
  })

  it('leaves the cookie untouched without the query parameter', async () => {
    const response = await handler(new NextRequest('http://localhost/backend'))
    expect(response.cookies.get('om_embedded')).toBeUndefined()
  })

  it('ignores ?embed= on RSC prefetch and non-GET/HEAD requests', async () => {
    const prefetch = await handler(new NextRequest('http://localhost/backend?embed=1', {
      headers: { 'next-router-prefetch': '1' },
    }))
    expect(prefetch.cookies.get('om_embedded')).toBeUndefined()

    const purposePrefetch = await handler(new NextRequest('http://localhost/backend?embed=1', {
      headers: { purpose: 'prefetch' },
    }))
    expect(purposePrefetch.cookies.get('om_embedded')).toBeUndefined()

    const secPurposePrefetch = await handler(new NextRequest('http://localhost/backend?embed=1', {
      headers: { 'sec-purpose': 'prefetch;prerender' },
    }))
    expect(secPurposePrefetch.cookies.get('om_embedded')).toBeUndefined()

    const post = await handler(new NextRequest('http://localhost/backend?embed=1', { method: 'POST' }))
    expect(post.cookies.get('om_embedded')).toBeUndefined()
  })
})
