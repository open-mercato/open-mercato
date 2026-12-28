import * as openApi from '@open-mercato/shared/lib/openapi'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { RateLimiterService } from '@open-mercato/shared/lib/ratelimit/service'
import type { Module, ModuleApiRouteFile } from '@open-mercato/shared/modules/registry'
import {
  API_DOCS_CACHE_MAX_ENTRIES,
  API_DOCS_INTERNAL_FETCH_HEADER,
  buildApiDocsMarkdown,
  buildApiDocsOpenApiDocument,
  buildApiDocsOpenApiJson,
  clearApiDocsCache,
  enforceApiDocsRateLimit,
  getCachedApiDocsOpenApiDocument,
  isLocalApiDocsBaseUrl,
  issueInternalApiDocsFetchToken,
  resolveApiDocsCacheKeyInput,
  resolveForwardableCookieHeader,
  shouldExposeAccessControlMetadata,
} from '../document'

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    locale: 'en',
    t: (_key: string, fallback: string) => fallback,
    translate: (_key: string, fallback: string) => fallback,
  })),
}))

const getAuthFromRequestMock = getAuthFromRequest as jest.MockedFunction<typeof getAuthFromRequest>
const resolveTranslationsMock = resolveTranslations as jest.MockedFunction<typeof resolveTranslations>

const routePath = '/example/records'

function makeModules(path = routePath): Module[] {
  const api: ModuleApiRouteFile = {
    path,
    metadata: { GET: { requireAuth: true, requireFeatures: ['example.records.view'] } },
    handlers: { GET: async () => new Response(null) },
    docs: { tag: 'Example', methods: { GET: { responses: [{ status: 200, description: 'Records' }] } } },
  }
  return [{ id: 'example', apis: [api] }]
}

async function buildDocument(includeAccessControlMetadata: boolean, modules: Module[] = makeModules()) {
  const doc = await buildApiDocsOpenApiDocument({
    modules,
    apiRoutes: [],
    includeAccessControlMetadata,
  })
  return doc.paths[routePath]?.get as Record<string, unknown>
}

describe('shouldExposeAccessControlMetadata', () => {
  beforeEach(() => {
    getAuthFromRequestMock.mockReset()
  })

  it('denies anonymous callers', async () => {
    getAuthFromRequestMock.mockResolvedValue(null)

    await expect(shouldExposeAccessControlMetadata(new Request('http://localhost/api/docs/openapi'))).resolves.toBe(
      false,
    )
  })

  it('allows authenticated callers', async () => {
    getAuthFromRequestMock.mockResolvedValue({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' })

    await expect(shouldExposeAccessControlMetadata(new Request('http://localhost/api/docs/openapi'))).resolves.toBe(
      true,
    )
  })

  it('denies the caller when auth resolution throws', async () => {
    getAuthFromRequestMock.mockRejectedValue(new Error('database unavailable'))

    await expect(shouldExposeAccessControlMetadata(new Request('http://localhost/api/docs/openapi'))).resolves.toBe(
      false,
    )
  })
})

describe('resolveForwardableCookieHeader', () => {
  function requestHeaders(entries: Record<string, string>): Pick<Headers, 'get'> {
    return { get: (name: string) => entries[name.toLowerCase()] ?? null }
  }

  it('forwards the session cookie to an export route on the serving origin', () => {
    const forwarded = resolveForwardableCookieHeader(
      'https://shop.example.com/api',
      requestHeaders({ cookie: 'auth_token=abc', host: 'shop.example.com', 'x-forwarded-proto': 'https' }),
    )

    expect(forwarded).toBe('auth_token=abc')
  })

  it('withholds the session cookie when the docs base URL points at another origin', () => {
    const forwarded = resolveForwardableCookieHeader(
      'https://external.example.net/api',
      requestHeaders({ cookie: 'auth_token=abc', host: 'shop.example.com', 'x-forwarded-proto': 'https' }),
    )

    expect(forwarded).toBeNull()
  })

  it('withholds the session cookie when the docs base URL downgrades the serving protocol', () => {
    const forwarded = resolveForwardableCookieHeader(
      'http://shop.example.com/api',
      requestHeaders({ cookie: 'auth_token=abc', host: 'shop.example.com', 'x-forwarded-proto': 'https' }),
    )

    expect(forwarded).toBeNull()
  })

  it('returns null when the visitor sends no cookies', () => {
    expect(
      resolveForwardableCookieHeader('https://shop.example.com/api', requestHeaders({ host: 'shop.example.com' })),
    ).toBeNull()
  })
})

describe('isLocalApiDocsBaseUrl', () => {
  const originalOverride = process.env.NEXT_PUBLIC_API_BASE_URL

  afterEach(() => {
    if (originalOverride === undefined) delete process.env.NEXT_PUBLIC_API_BASE_URL
    else process.env.NEXT_PUBLIC_API_BASE_URL = originalOverride
  })

  function requestHeaders(entries: Record<string, string>): Pick<Headers, 'get'> {
    return { get: (name: string) => entries[name.toLowerCase()] ?? null }
  }

  it('treats default app-derived base URLs as local', () => {
    delete process.env.NEXT_PUBLIC_API_BASE_URL
    expect(isLocalApiDocsBaseUrl('http://localhost:3000/api', requestHeaders({}))).toBe(true)
  })

  it('matches explicit NEXT_PUBLIC_API_BASE_URL against the serving host', () => {
    process.env.NEXT_PUBLIC_API_BASE_URL = 'https://shop.example.com/api'
    expect(isLocalApiDocsBaseUrl('https://shop.example.com/api', requestHeaders({ host: 'shop.example.com' }))).toBe(true)
    expect(isLocalApiDocsBaseUrl('https://external.example.net/api', requestHeaders({ host: 'shop.example.com' }))).toBe(false)
  })
})

describe('buildApiDocsOpenApiDocument and caching', () => {
  const originalApiBaseUrl = process.env.NEXT_PUBLIC_API_BASE_URL

  beforeEach(() => {
    clearApiDocsCache()
    delete process.env.NEXT_PUBLIC_API_BASE_URL
    resolveTranslationsMock.mockReset()
    resolveTranslationsMock.mockResolvedValue({
      locale: 'en',
      dict: {},
      t: (_key: string, fallback?: string) => fallback ?? _key,
      translate: (_key: string, fallback?: string) => fallback ?? _key,
    })
  })

  afterEach(() => {
    jest.restoreAllMocks()
    if (originalApiBaseUrl === undefined) delete process.env.NEXT_PUBLIC_API_BASE_URL
    else process.env.NEXT_PUBLIC_API_BASE_URL = originalApiBaseUrl
  })

  it('keeps the ACL identifiers out of the anonymous document', async () => {
    const operation = await buildDocument(false)

    expect(JSON.stringify(operation)).not.toContain('example.records.view')
    expect(operation['x-require-features']).toBeUndefined()
  })

  it('serves the ACL identifiers to authenticated callers', async () => {
    const operation = await buildDocument(true)

    expect(operation.description).toContain('Requires features: example.records.view')
    expect(operation['x-require-features']).toEqual(['example.records.view'])
  })

  it('serves subsequent OpenAPI JSON and Markdown requests from cache without rebuilding', async () => {
    const buildSpy = jest.spyOn(openApi, 'buildOpenApiDocument')
    const markdownSpy = jest.spyOn(openApi, 'generateMarkdownFromOpenApi')
    const modules = makeModules()

    const firstDoc = await buildApiDocsOpenApiDocument({
      modules,
      apiRoutes: [],
      includeAccessControlMetadata: false,
    })
    const secondDoc = await buildApiDocsOpenApiDocument({
      modules,
      apiRoutes: [],
      includeAccessControlMetadata: false,
    })
    const firstJson = await buildApiDocsOpenApiJson({
      modules,
      apiRoutes: [],
      includeAccessControlMetadata: false,
    })
    const secondJson = await buildApiDocsOpenApiJson({
      modules,
      apiRoutes: [],
      includeAccessControlMetadata: false,
    })
    const firstMarkdown = await buildApiDocsMarkdown({
      modules,
      apiRoutes: [],
      includeAccessControlMetadata: false,
    })
    const secondMarkdown = await buildApiDocsMarkdown({
      modules,
      apiRoutes: [],
      includeAccessControlMetadata: false,
    })

    expect(secondDoc).toBe(firstDoc)
    expect(secondJson).toBe(firstJson)
    expect(JSON.parse(firstJson).paths[routePath]).toBeDefined()
    expect(secondMarkdown).toBe(firstMarkdown)
    expect(firstMarkdown).toContain(routePath)
    expect(buildSpy).toHaveBeenCalledTimes(1)
    expect(markdownSpy).toHaveBeenCalledTimes(1)

    const keyInput = await resolveApiDocsCacheKeyInput(false)
    expect(getCachedApiDocsOpenApiDocument(keyInput)).toBe(firstDoc)
  })

  it('coalesces concurrent cold builds for the same cache key', async () => {
    const buildSpy = jest.spyOn(openApi, 'buildOpenApiDocument')
    const modules = makeModules()

    const [docA, docB, docC] = await Promise.all([
      buildApiDocsOpenApiDocument({ modules, apiRoutes: [], includeAccessControlMetadata: false }),
      buildApiDocsOpenApiDocument({ modules, apiRoutes: [], includeAccessControlMetadata: false }),
      buildApiDocsOpenApiDocument({ modules, apiRoutes: [], includeAccessControlMetadata: false }),
    ])

    expect(docA).toBe(docB)
    expect(docB).toBe(docC)
    expect(buildSpy).toHaveBeenCalledTimes(1)
  })

  it('isolates cache entries by access-control flag, locale, and base URL', async () => {
    const buildSpy = jest.spyOn(openApi, 'buildOpenApiDocument')
    const modules = makeModules()

    const anonEn = await buildApiDocsOpenApiDocument({
      modules,
      apiRoutes: [],
      includeAccessControlMetadata: false,
    })
    const authEn = await buildApiDocsOpenApiDocument({
      modules,
      apiRoutes: [],
      includeAccessControlMetadata: true,
    })
    expect(anonEn).not.toBe(authEn)
    expect(JSON.stringify(anonEn)).not.toContain('example.records.view')
    expect(JSON.stringify(authEn)).toContain('example.records.view')

    resolveTranslationsMock.mockResolvedValue({
      locale: 'pl',
      dict: {},
      t: (key: string, fallback?: string) => (key === 'api.docs.title' ? 'Open Mercato API (PL)' : fallback ?? key),
      translate: (key: string, fallback?: string) => (key === 'api.docs.title' ? 'Open Mercato API (PL)' : fallback ?? key),
    })
    const anonPl = await buildApiDocsOpenApiDocument({
      modules,
      apiRoutes: [],
      includeAccessControlMetadata: false,
    })
    expect(anonPl).not.toBe(anonEn)
    expect(anonPl.info.title).toBe('Open Mercato API (PL)')

    process.env.NEXT_PUBLIC_API_BASE_URL = 'https://docs-alt.example.com/api'
    const anonPlAltBase = await buildApiDocsOpenApiDocument({
      modules,
      apiRoutes: [],
      includeAccessControlMetadata: false,
    })
    expect(anonPlAltBase).not.toBe(anonPl)
    expect(anonPlAltBase.servers?.[0]?.url).toBe('https://docs-alt.example.com/api')

    expect(buildSpy).toHaveBeenCalledTimes(4)
  })

  it('evicts the least-recently-used entry when cache size exceeds the bound', async () => {
    const buildSpy = jest.spyOn(openApi, 'buildOpenApiDocument')
    const modules = makeModules()

    for (let i = 0; i < API_DOCS_CACHE_MAX_ENTRIES + 2; i += 1) {
      process.env.NEXT_PUBLIC_API_BASE_URL = `https://host-${i}.example.com/api`
      await buildApiDocsOpenApiDocument({
        modules,
        apiRoutes: [],
        includeAccessControlMetadata: false,
      })
    }
    expect(buildSpy).toHaveBeenCalledTimes(API_DOCS_CACHE_MAX_ENTRIES + 2)

    // The newest entry is still cached.
    await buildApiDocsOpenApiDocument({
      modules,
      apiRoutes: [],
      includeAccessControlMetadata: false,
    })
    expect(buildSpy).toHaveBeenCalledTimes(API_DOCS_CACHE_MAX_ENTRIES + 2)

    // The oldest entry (host-0) was evicted and must rebuild.
    process.env.NEXT_PUBLIC_API_BASE_URL = 'https://host-0.example.com/api'
    await buildApiDocsOpenApiDocument({
      modules,
      apiRoutes: [],
      includeAccessControlMetadata: false,
    })
    expect(buildSpy).toHaveBeenCalledTimes(API_DOCS_CACHE_MAX_ENTRIES + 3)
  })
})

describe('enforceApiDocsRateLimit', () => {
  const originalPoints = process.env.RATE_LIMIT_API_DOCS_POINTS
  const originalDuration = process.env.RATE_LIMIT_API_DOCS_DURATION

  beforeEach(() => {
    process.env.RATE_LIMIT_API_DOCS_POINTS = '2'
    process.env.RATE_LIMIT_API_DOCS_DURATION = '60'
  })

  afterEach(() => {
    if (originalPoints === undefined) delete process.env.RATE_LIMIT_API_DOCS_POINTS
    else process.env.RATE_LIMIT_API_DOCS_POINTS = originalPoints
    if (originalDuration === undefined) delete process.env.RATE_LIMIT_API_DOCS_DURATION
    else process.env.RATE_LIMIT_API_DOCS_DURATION = originalDuration
  })

  it('enforces per-client-IP limits and keeps distinct IPs isolated', async () => {
    const limiter = new RateLimiterService({
      enabled: true,
      strategy: 'memory',
      keyPrefix: 'rl-test-ip',
      trustProxyDepth: 1,
    })

    const reqA = () => new Request('http://localhost/api/docs/openapi', { headers: { 'x-forwarded-for': '203.0.113.1' } })
    const reqB = () => new Request('http://localhost/api/docs/openapi', { headers: { 'x-forwarded-for': '203.0.113.2' } })

    expect(await enforceApiDocsRateLimit(reqA(), { rateLimiterService: limiter })).toBeNull()
    expect(await enforceApiDocsRateLimit(reqA(), { rateLimiterService: limiter })).toBeNull()

    const blocked = await enforceApiDocsRateLimit(reqA(), { rateLimiterService: limiter })
    expect(blocked?.status).toBe(429)
    expect(blocked?.headers.get('Retry-After')).toMatch(/^[1-9]\d*$/)
    expect(blocked?.headers.get('X-RateLimit-Limit')).toBe('2')
    expect(blocked?.headers.get('X-RateLimit-Remaining')).toBe('0')

    // Distinct client IP still has its own fresh quota.
    expect(await enforceApiDocsRateLimit(reqB(), { rateLimiterService: limiter })).toBeNull()
  })

  it('falls back to a shared global bucket when the client IP is unknown', async () => {
    const limiter = new RateLimiterService({
      enabled: true,
      strategy: 'memory',
      keyPrefix: 'rl-test-fallback',
      trustProxyDepth: 0,
    })

    // With trustProxyDepth=0, even spoofed X-Forwarded-For headers are ignored and share the fallback bucket.
    const req1 = new Request('http://localhost/api/docs/openapi', { headers: { 'x-forwarded-for': '198.51.100.1' } })
    const req2 = new Request('http://localhost/api/docs/openapi', { headers: { 'x-forwarded-for': '198.51.100.2' } })
    const req3 = new Request('http://localhost/api/docs/openapi')

    expect(await enforceApiDocsRateLimit(req1, { rateLimiterService: limiter })).toBeNull()
    expect(await enforceApiDocsRateLimit(req2, { rateLimiterService: limiter })).toBeNull()

    const blocked = await enforceApiDocsRateLimit(req3, { rateLimiterService: limiter })
    expect(blocked?.status).toBe(429)
    expect(blocked?.headers.get('X-RateLimit-Limit')).toBe('2')
    expect(blocked?.headers.get('X-RateLimit-Remaining')).toBe('0')
  })

  it('honors a single-use internal fetch token once and rejects replays or forged tokens', async () => {
    process.env.RATE_LIMIT_API_DOCS_POINTS = '1'
    const limiter = new RateLimiterService({
      enabled: true,
      strategy: 'memory',
      keyPrefix: 'rl-test-internal',
      trustProxyDepth: 0,
    })

    // Exhaust the shared fallback bucket first.
    expect(await enforceApiDocsRateLimit(new Request('http://localhost/api/docs/openapi'), { rateLimiterService: limiter })).toBeNull()
    expect((await enforceApiDocsRateLimit(new Request('http://localhost/api/docs/openapi'), { rateLimiterService: limiter }))?.status).toBe(429)

    // Forged header value is rejected.
    const forged = await enforceApiDocsRateLimit(
      new Request('http://localhost/api/docs/openapi', {
        headers: { [API_DOCS_INTERNAL_FETCH_HEADER]: 'forged-token' },
      }),
      { rateLimiterService: limiter },
    )
    expect(forged?.status).toBe(429)

    // Valid single-use internal token passes once and cannot be replayed.
    const token = issueInternalApiDocsFetchToken()
    const internalReq = () =>
      new Request('http://localhost/api/docs/openapi', {
        headers: { [API_DOCS_INTERNAL_FETCH_HEADER]: token },
      })
    expect(await enforceApiDocsRateLimit(internalReq(), { rateLimiterService: limiter })).toBeNull()
    expect((await enforceApiDocsRateLimit(internalReq(), { rateLimiterService: limiter }))?.status).toBe(429)
  })
})
