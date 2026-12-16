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
import { proxy as standaloneProxy } from '../../../../packages/create-app/template/src/proxy'

afterEach(() => {
  unregisterRequestGate('proxy-test-gate')
})

describe.each([
  { app: 'monorepo', requestProxy: proxy },
  { app: 'standalone', requestProxy: standaloneProxy },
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
