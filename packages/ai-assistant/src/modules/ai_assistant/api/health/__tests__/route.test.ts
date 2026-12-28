import { NextRequest } from 'next/server'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { checkMcpHealth } from '../../../lib/mcp-health'
import { GET } from '../route'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => {
    const { createFallbackTranslator } = jest.requireActual('@open-mercato/shared/lib/i18n/translate')
    return { translate: createFallbackTranslator(jest.requireActual('../../../i18n/en.json')) }
  },
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(async () => ({ sub: 'staff' })),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(),
}))

jest.mock('../../../lib/mcp-health', () => ({
  checkMcpHealth: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/telemetry/runtime'),
  getTelemetryRuntime: jest.fn(),
}))

describe('GET /api/ai_assistant/health', () => {
  const originalEnv = { ...process.env }

  beforeEach(() => {
    jest.clearAllMocks()
    jest.mocked(getTelemetryRuntime).mockReset()
    process.env = { ...originalEnv }
    delete process.env.MCP_URL
    delete process.env.MCP_DEV_PORT
    delete process.env.MEILISEARCH_HOST
  })

  afterAll(() => {
    process.env = originalEnv
  })

  it('returns 401 when unauthenticated', async () => {
    jest.mocked(getAuthFromRequest).mockResolvedValueOnce(null)
    const request = new NextRequest('https://app.example.test/api/ai_assistant/health')

    const response = await GET(request)

    expect(response.status).toBe(401)
    expect(await response.json()).toEqual({ error: 'Unauthorized' })
    expect(checkMcpHealth).not.toHaveBeenCalled()
  })

  it('reuses ctx.auth, probes non-default MCP_URL and awaited fulltext search, and disposes container', async () => {
    process.env.MCP_URL = 'https://mcp.internal.example:4443'
    process.env.MEILISEARCH_HOST = 'http://meili.internal:7700'
    const dispose = jest.fn(async () => undefined)
    const isStrategyAvailable = jest.fn(async () => true)
    jest.mocked(createRequestContainer).mockResolvedValueOnce({
      resolve: jest.fn(() => ({ isStrategyAvailable })),
      dispose,
    } as never)
    jest.mocked(checkMcpHealth).mockResolvedValueOnce({ healthy: true, status: 'ok', tools: 42 })

    const request = new NextRequest('https://app.example.test/api/ai_assistant/health')
    const response = await GET(request, { auth: { sub: 'staff-ctx' } as never })

    expect(response.status).toBe(200)
    expect(getAuthFromRequest).not.toHaveBeenCalled()
    expect(checkMcpHealth).toHaveBeenCalledWith('https://mcp.internal.example:4443')
    expect(isStrategyAvailable).toHaveBeenCalledWith('fulltext')
    expect(dispose).toHaveBeenCalledTimes(1)
    const body = await response.json()
    expect(body).toEqual({
      status: 'ok',
      healthy: true,
      mcpHealth: { healthy: true, tools: 42 },
      search: {
        available: true,
        driver: 'meilisearch',
      },
    })
    expect(Object.keys(body).sort()).toEqual(['healthy', 'mcpHealth', 'search', 'status'])
    expect(JSON.stringify(body)).not.toContain('mcp.internal.example')
    expect(JSON.stringify(body)).not.toContain('meili.internal')
  })

  it('returns 200 with healthy: true when MCP is unreachable and awaits false fulltext availability', async () => {
    process.env.MEILISEARCH_HOST = 'http://localhost:7700'
    const dispose = jest.fn(async () => undefined)
    const isStrategyAvailable = jest.fn(async () => false)
    jest.mocked(createRequestContainer).mockResolvedValueOnce({
      resolve: jest.fn(() => ({ isStrategyAvailable })),
      dispose,
    } as never)
    jest.mocked(checkMcpHealth).mockResolvedValueOnce({ healthy: false })

    const request = new NextRequest('https://app.example.test/api/ai_assistant/health')
    const response = await GET(request)

    expect(response.status).toBe(200)
    expect(dispose).toHaveBeenCalledTimes(1)
    expect(await response.json()).toEqual({
      status: 'ok',
      healthy: true,
      mcpHealth: { healthy: false },
      search: {
        available: false,
        driver: null,
      },
    })
  })

  it('treats blank MCP_URL, MCP_DEV_PORT, and MEILISEARCH_HOST env values as unset', async () => {
    process.env.MCP_URL = '   '
    process.env.MCP_DEV_PORT = ''
    process.env.MEILISEARCH_HOST = '  '
    const dispose = jest.fn(async () => undefined)
    const isStrategyAvailable = jest.fn(async () => false)
    jest.mocked(createRequestContainer).mockResolvedValueOnce({
      resolve: jest.fn(() => ({ isStrategyAvailable })),
      dispose,
    } as never)
    jest.mocked(checkMcpHealth).mockResolvedValueOnce({ healthy: false })

    const request = new NextRequest('https://app.example.test/api/ai_assistant/health')
    const response = await GET(request)

    expect(response.status).toBe(200)
    expect(checkMcpHealth).toHaveBeenCalledWith('http://localhost:3001')
    expect(await response.json()).toEqual({
      status: 'ok',
      healthy: true,
      mcpHealth: { healthy: false },
      search: {
        available: false,
        driver: null,
      },
    })
  })

  it('degrades search health without reporting when searchService is unregistered', async () => {
    const reportError = jest.fn()
    const dispose = jest.fn(async () => undefined)
    const missingServiceError = Object.assign(new Error("Could not resolve 'searchService'."), {
      name: 'AwilixResolutionError',
    })
    jest.mocked(createRequestContainer).mockResolvedValueOnce({
      resolve: jest.fn(() => {
        throw missingServiceError
      }),
      dispose,
    } as never)
    jest.mocked(checkMcpHealth).mockResolvedValueOnce({ healthy: true, status: 'ok', tools: 1 })
    jest.mocked(getTelemetryRuntime).mockReturnValue({ reportError } as ReturnType<typeof getTelemetryRuntime>)

    const request = new NextRequest('https://app.example.test/api/ai_assistant/health')
    const response = await GET(request)

    expect(response.status).toBe(200)
    expect(dispose).toHaveBeenCalledTimes(1)
    expect(reportError).not.toHaveBeenCalled()
    expect((await response.json()).search).toEqual({
      available: false,
      driver: null,
    })
  })

  it('reports unexpected search health and container dispose errors while keeping 200', async () => {
    const reportError = jest.fn()
    const searchError = new Error('meilisearch timeout')
    const disposeError = new Error('container dispose failed')
    jest.mocked(createRequestContainer).mockResolvedValueOnce({
      resolve: jest.fn(() => ({
        isStrategyAvailable: jest.fn(async () => {
          throw searchError
        }),
      })),
      dispose: jest.fn(async () => {
        throw disposeError
      }),
    } as never)
    jest.mocked(checkMcpHealth).mockResolvedValueOnce({ healthy: true, status: 'ok', tools: 1 })
    jest.mocked(getTelemetryRuntime).mockReturnValue({ reportError } as ReturnType<typeof getTelemetryRuntime>)

    const request = new NextRequest('https://app.example.test/api/ai_assistant/health')
    const response = await GET(request)

    expect(response.status).toBe(200)
    expect(reportError).toHaveBeenCalledWith(searchError, {
      module: 'ai_assistant',
      code: 'ai_assistant.health_search_failed',
    })
    expect(reportError).toHaveBeenCalledWith(disposeError, {
      module: 'ai_assistant',
      code: 'ai_assistant.health_container_dispose_failed',
    })
    expect((await response.json()).search).toEqual({
      available: false,
      driver: null,
    })
  })

  it('keeps the health error envelope and reports a synthetic failure', async () => {
    const error = new Error('Synthetic health check diagnostic')
    const reportError = jest.fn()
    jest.mocked(checkMcpHealth).mockRejectedValueOnce(error)
    jest.mocked(createRequestContainer).mockResolvedValueOnce({
      resolve: jest.fn(() => undefined),
      dispose: jest.fn(async () => undefined),
    } as never)
    jest.mocked(getTelemetryRuntime).mockReturnValueOnce({ reportError } as ReturnType<typeof getTelemetryRuntime>)
    const request = new NextRequest('https://app.example.test/api/ai_assistant/health', {
      headers: { 'x-request-id': 'health-check' },
    })

    const response = await GET(request)

    expect(response.status).toBe(500)
    expect(response.headers.get('x-request-id')).toBe('health-check')
    expect(await response.json()).toEqual({
      error: 'Failed to check health',
      message: 'Internal server error',
      requestId: 'health-check',
    })
    expect(reportError).toHaveBeenCalledTimes(1)
    expect(reportError).toHaveBeenCalledWith(error, {
      module: 'ai_assistant',
      code: 'ai_assistant.health_failed',
      attributes: { requestId: 'health-check' },
    })
  })
})
