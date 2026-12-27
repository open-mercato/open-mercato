import React from 'react'
import { headers } from 'next/headers'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { setRateLimiterResolver } from '@open-mercato/shared/lib/ratelimit/helpers'
import { RateLimiterService } from '@open-mercato/shared/lib/ratelimit/service'
import type { Module, ModuleApiRouteFile } from '@open-mercato/shared/modules/registry'
import {
  buildApiDocsOpenApiDocument,
  clearApiDocsCache,
} from '@open-mercato/core/modules/api_docs/lib/document'
import ApiDocsViewerPage from '../page'

jest.mock('next/headers', () => ({
  headers: jest.fn(),
}))

jest.mock('../Explorer', () => ({
  __esModule: true,
  default: function MockApiDocsExplorer(props: Record<string, unknown>) {
    return React.createElement('div', { 'data-testid': 'mock-explorer', ...props })
  },
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(),
}))

const headersMock = headers as jest.MockedFunction<typeof headers>
const getAuthFromRequestMock = getAuthFromRequest as jest.MockedFunction<typeof getAuthFromRequest>
const resolveTranslationsMock = resolveTranslations as jest.MockedFunction<typeof resolveTranslations>

const routePath = '/example/items'

function makeModules(): Module[] {
  const api: ModuleApiRouteFile = {
    path: routePath,
    metadata: { GET: { requireAuth: true, requireFeatures: ['example.items.view'] } },
    handlers: { GET: async () => new Response(null) },
    docs: { tag: 'Example', methods: { GET: { summary: 'List items', responses: [{ status: 200, description: 'OK' }] } } },
  }
  return [{ id: 'example', apis: [api] }]
}

function makeHeaders(entries: Record<string, string>): Headers {
  return new Headers(entries)
}

describe('ApiDocsViewerPage (/docs/api)', () => {
  const originalFetch = global.fetch
  const originalPoints = process.env.RATE_LIMIT_API_DOCS_POINTS
  const originalApiBaseUrl = process.env.NEXT_PUBLIC_API_BASE_URL
  let fetchMock: jest.Mock

  beforeEach(() => {
    clearApiDocsCache()
    delete process.env.NEXT_PUBLIC_API_BASE_URL
    delete process.env.RATE_LIMIT_API_DOCS_POINTS
    fetchMock = jest.fn()
    global.fetch = fetchMock as unknown as typeof fetch

    headersMock.mockReset()
    headersMock.mockResolvedValue(makeHeaders({ host: 'localhost:3000' }))
    getAuthFromRequestMock.mockReset()
    getAuthFromRequestMock.mockResolvedValue(null)
    resolveTranslationsMock.mockReset()
    resolveTranslationsMock.mockResolvedValue({
      locale: 'en',
      dict: {},
      t: (_key: string, fallback?: string) => fallback ?? _key,
      translate: (_key: string, fallback?: string) => fallback ?? _key,
    })

    const limiter = new RateLimiterService({
      enabled: true,
      strategy: 'memory',
      keyPrefix: 'rl-page-test',
      trustProxyDepth: 1,
    })
    setRateLimiterResolver(() => limiter)
  })

  afterEach(() => {
    global.fetch = originalFetch
    setRateLimiterResolver(null)
    if (originalPoints === undefined) delete process.env.RATE_LIMIT_API_DOCS_POINTS
    else process.env.RATE_LIMIT_API_DOCS_POINTS = originalPoints
    if (originalApiBaseUrl === undefined) delete process.env.NEXT_PUBLIC_API_BASE_URL
    else process.env.NEXT_PUBLIC_API_BASE_URL = originalApiBaseUrl
  })

  it('reuses the shared cached OpenAPI document without calling fetch', async () => {
    await buildApiDocsOpenApiDocument({
      modules: makeModules(),
      apiRoutes: [],
      includeAccessControlMetadata: false,
    })

    const element = await ApiDocsViewerPage()

    expect(fetchMock).not.toHaveBeenCalled()
    expect(element.props.operations).toHaveLength(1)
    expect(element.props.operations[0].path).toBe(routePath)
    expect(element.props.operations[0].operation['x-require-features']).toBeUndefined()
  })

  it('isolates cached anonymous and authenticated documents on same-origin requests', async () => {
    const modules = makeModules()
    await buildApiDocsOpenApiDocument({ modules, apiRoutes: [], includeAccessControlMetadata: false })
    await buildApiDocsOpenApiDocument({ modules, apiRoutes: [], includeAccessControlMetadata: true })

    headersMock.mockResolvedValue(
      makeHeaders({
        cookie: 'auth_token=staff-token',
        host: 'localhost:3000',
        'x-forwarded-proto': 'http',
      }),
    )
    getAuthFromRequestMock.mockResolvedValue({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' })

    const authElement = await ApiDocsViewerPage()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(authElement.props.operations[0].operation['x-require-features']).toEqual(['example.items.view'])

    // Protocol downgrade withholds the cookie and serves the anonymous cached variant.
    headersMock.mockResolvedValue(
      makeHeaders({
        cookie: 'auth_token=staff-token',
        host: 'localhost:3000',
        'x-forwarded-proto': 'https',
      }),
    )
    const downgradedElement = await ApiDocsViewerPage()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(downgradedElement.props.operations[0].operation['x-require-features']).toBeUndefined()
  })

  it('fetches once on cold cache miss and serves the second render from cache', async () => {
    const remoteDoc = {
      openapi: '3.1.0',
      info: { title: 'Open Mercato API', version: '1.0.0', description: 'Docs' },
      servers: [{ url: 'http://localhost:3000/api', description: 'Default environment' }],
      paths: {
        '/example/cold': {
          get: { tags: ['Example'], summary: 'Cold endpoint', responses: { '200': { description: 'OK' } } },
        },
      },
    }
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify(remoteDoc), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    )

    const first = await ApiDocsViewerPage()
    const second = await ApiDocsViewerPage()

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(first.props.operations[0].path).toBe('/example/cold')
    expect(second.props.operations[0].path).toBe('/example/cold')
  })

  it('renders a lightweight rate-limited state without fetching when the quota is exceeded', async () => {
    process.env.RATE_LIMIT_API_DOCS_POINTS = '1'
    await buildApiDocsOpenApiDocument({
      modules: makeModules(),
      apiRoutes: [],
      includeAccessControlMetadata: false,
    })

    headersMock.mockResolvedValue(
      makeHeaders({ host: 'localhost:3000', 'x-forwarded-for': '203.0.113.55' }),
    )

    const allowed = await ApiDocsViewerPage()
    expect(allowed.props.operations).toHaveLength(1)

    const limited = await ApiDocsViewerPage()
    expect(limited.type).toBe('main')
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
