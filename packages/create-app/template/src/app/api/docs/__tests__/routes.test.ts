import * as openApi from '@open-mercato/shared/lib/openapi'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { setRateLimiterResolver } from '@open-mercato/shared/lib/ratelimit/helpers'
import { RateLimiterService } from '@open-mercato/shared/lib/ratelimit/service'
import type { Module, ModuleApiRouteFile } from '@open-mercato/shared/modules/registry'
import { clearApiDocsCache } from '@open-mercato/core/modules/api_docs/lib/document'

const routePath = '/example/records'

const exampleApi: ModuleApiRouteFile = {
  path: routePath,
  metadata: { GET: { requireAuth: true, requireFeatures: ['example.records.view'] } },
  handlers: { GET: async () => new Response(null) },
  docs: { tag: 'Example', methods: { GET: { responses: [{ status: 200, description: 'Records' }] } } },
}

const exampleModules: Module[] = [{ id: 'example', apis: [exampleApi] }]

jest.mock('@/.mercato/generated/modules.runtime.generated', () => ({ modules: exampleModules }), { virtual: true })
jest.mock('@/.mercato/generated/api-routes.generated', () => ({ apiRoutes: [] }), { virtual: true })
jest.mock('@open-mercato/shared/lib/auth/server', () => ({ getAuthFromRequest: jest.fn() }))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    locale: 'en',
    t: (_key: string, fallback: string) => fallback,
    translate: (_key: string, fallback: string) => fallback,
  })),
}))

const getAuthFromRequestMock = getAuthFromRequest as jest.MockedFunction<typeof getAuthFromRequest>

function request(headers?: HeadersInit): Request {
  return new Request('http://localhost:3000/api/docs/openapi', headers ? { headers } : undefined)
}

describe('public API docs export routes', () => {
  const originalPoints = process.env.RATE_LIMIT_API_DOCS_POINTS

  beforeEach(() => {
    clearApiDocsCache()
    delete process.env.RATE_LIMIT_API_DOCS_POINTS
    getAuthFromRequestMock.mockReset()
    const limiter = new RateLimiterService({
      enabled: true,
      strategy: 'memory',
      keyPrefix: 'rl-routes-test',
      trustProxyDepth: 1,
    })
    setRateLimiterResolver(() => limiter)
  })

  afterEach(() => {
    jest.restoreAllMocks()
    setRateLimiterResolver(null)
    if (originalPoints === undefined) delete process.env.RATE_LIMIT_API_DOCS_POINTS
    else process.env.RATE_LIMIT_API_DOCS_POINTS = originalPoints
  })

  it('serves the OpenAPI document to anonymous callers without ACL identifiers', async () => {
    getAuthFromRequestMock.mockResolvedValue(null)
    const { GET } = await import('../openapi/route')

    const response = await GET(request())
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.paths[routePath].get).toBeDefined()
    expect(JSON.stringify(body)).not.toContain('example.records.view')
  })

  it('keeps the caller-scoped exports out of shared caches', async () => {
    getAuthFromRequestMock.mockResolvedValue(null)
    const { GET: openapiGet } = await import('../openapi/route')
    const { GET: markdownGet } = await import('../markdown/route')

    for (const response of [await openapiGet(request()), await markdownGet(request())]) {
      expect(response.headers.get('cache-control')).toBe('no-store')
      expect(response.headers.get('vary')).toBe('Cookie, Authorization')
    }
  })

  it('serves the ACL identifiers in the OpenAPI document to authenticated callers', async () => {
    getAuthFromRequestMock.mockResolvedValue({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' })
    const { GET } = await import('../openapi/route')

    const body = await (await GET(request())).json()

    expect(body.paths[routePath].get['x-require-features']).toEqual(['example.records.view'])
  })

  it('keeps the ACL identifiers out of the anonymous markdown export', async () => {
    getAuthFromRequestMock.mockResolvedValue(null)
    const { GET } = await import('../markdown/route')

    const response = await GET(request())
    const markdown = await response.text()

    expect(response.headers.get('content-type')).toContain('text/markdown')
    expect(markdown).toContain(routePath)
    expect(markdown).not.toContain('example.records.view')
  })

  it('serves the ACL identifiers in the markdown export to authenticated callers', async () => {
    getAuthFromRequestMock.mockResolvedValue({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' })
    const { GET } = await import('../markdown/route')

    const markdown = await (await GET(request())).text()

    expect(markdown).toContain('example.records.view')
  })

  it('reuses cached OpenAPI and Markdown payloads across repeated requests without rebuilding', async () => {
    getAuthFromRequestMock.mockResolvedValue(null)
    const buildSpy = jest.spyOn(openApi, 'buildOpenApiDocument')
    const markdownSpy = jest.spyOn(openApi, 'generateMarkdownFromOpenApi')
    const { GET: openapiGet } = await import('../openapi/route')
    const { GET: markdownGet } = await import('../markdown/route')

    const firstOpenApi = await openapiGet(request({ 'x-forwarded-for': '203.0.113.10' }))
    const secondOpenApi = await openapiGet(request({ 'x-forwarded-for': '203.0.113.10' }))
    const firstMarkdown = await markdownGet(request({ 'x-forwarded-for': '203.0.113.10' }))
    const secondMarkdown = await markdownGet(request({ 'x-forwarded-for': '203.0.113.10' }))

    expect(firstOpenApi.status).toBe(200)
    expect(secondOpenApi.status).toBe(200)
    expect(firstMarkdown.status).toBe(200)
    expect(secondMarkdown.status).toBe(200)
    expect(await secondOpenApi.text()).toBe(await firstOpenApi.text())
    expect(await secondMarkdown.text()).toBe(await firstMarkdown.text())
    expect(buildSpy).toHaveBeenCalledTimes(1)
    expect(markdownSpy).toHaveBeenCalledTimes(1)
  })

  it('returns 429 when per-IP quota is exhausted while allowing other IPs', async () => {
    process.env.RATE_LIMIT_API_DOCS_POINTS = '2'
    getAuthFromRequestMock.mockResolvedValue(null)
    const { GET: openapiGet } = await import('../openapi/route')
    const { GET: markdownGet } = await import('../markdown/route')

    expect((await openapiGet(request({ 'x-forwarded-for': '203.0.113.21' }))).status).toBe(200)
    expect((await markdownGet(request({ 'x-forwarded-for': '203.0.113.21' }))).status).toBe(200)

    const limitedOpenApi = await openapiGet(request({ 'x-forwarded-for': '203.0.113.21' }))
    expect(limitedOpenApi.status).toBe(429)
    expect(limitedOpenApi.headers.get('Retry-After')).toMatch(/^[1-9]\d*$/)
    expect(limitedOpenApi.headers.get('X-RateLimit-Limit')).toBe('2')
    expect(limitedOpenApi.headers.get('X-RateLimit-Remaining')).toBe('0')

    const limitedMarkdown = await markdownGet(request({ 'x-forwarded-for': '203.0.113.21' }))
    expect(limitedMarkdown.status).toBe(429)

    const otherIp = await openapiGet(request({ 'x-forwarded-for': '203.0.113.22' }))
    expect(otherIp.status).toBe(200)
  })

  it('enforces the shared fallback rate limit when no trusted client IP is present', async () => {
    process.env.RATE_LIMIT_API_DOCS_POINTS = '1'
    getAuthFromRequestMock.mockResolvedValue(null)
    const { GET: openapiGet } = await import('../openapi/route')

    expect((await openapiGet(request())).status).toBe(200)

    const limited = await openapiGet(request())
    expect(limited.status).toBe(429)
    expect(limited.headers.get('X-RateLimit-Limit')).toBe('1')
    expect(limited.headers.get('X-RateLimit-Remaining')).toBe('0')
  })
})
