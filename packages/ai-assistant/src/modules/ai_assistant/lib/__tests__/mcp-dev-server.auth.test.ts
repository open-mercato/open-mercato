import { timingSafeEqual } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { z } from 'zod'
import { ApiKeyVerificationRateLimitError } from '@open-mercato/shared/lib/auth/apiKeyVerificationRateLimit'
import { runMcpDevServer } from '../mcp-dev-server'
import { DEFAULT_MCP_EXPOSURE_CONFIG } from '../mcp-exposure'
import type { McpAuthResult, McpAuthSuccess } from '../auth'
import type { AiToolDefinition, McpToolContext, McpToolDefinition, ToolExecutionResult } from '../types'

const CONFIGURED_API_KEY = 'omk_12345678.0123456789abcdef0123456789abcdef0123456789abcdef'
const WRONG_SAME_LENGTH_API_KEY = 'omk_12345678.0123456789abcdef0123456789abcdef0123456789abcdee'

const mockRegisteredTools = new Map<string, McpToolDefinition>()
const mockAuthenticateMcpRequest = jest.fn<Promise<McpAuthResult>, [string, unknown]>()
const mockExecuteTool = jest.fn<Promise<ToolExecutionResult>, [string, unknown, McpToolContext, unknown?]>()
const mockLogTransportAuthRejection = jest.fn<boolean, [unknown]>(() => true)
const mockReportAiAssistantError = jest.fn()
let mockForkSeq = 0
const mockBaseEmFork = jest.fn((options?: { clear?: boolean }) => ({ forked: true, options, seq: ++mockForkSeq, find: jest.fn(async () => []) }))
const mockBaseEm = { fork: mockBaseEmFork }
const mockAccessLogEntries: Array<Record<string, unknown>> = []

jest.mock('node:crypto', () => {
  const actual = jest.requireActual<typeof import('node:crypto')>('node:crypto')
  return {
    ...actual,
    timingSafeEqual: jest.fn(actual.timingSafeEqual),
  }
})
jest.mock('node:http', () => {
  const actual = jest.requireActual<typeof import('node:http')>('node:http')
  return { ...actual, createServer: jest.fn(actual.createServer) }
})
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({ dispose: jest.fn().mockResolvedValue(undefined),
    resolve: (key: string) => {
      if (key === 'em') return mockBaseEm
      if (key === 'accessLogService') {
        return { log: async (entry: Record<string, unknown>) => void mockAccessLogEntries.push(entry) }
      }
      throw new Error(`[internal] ${key} not registered`)
    },
  }),
}))
jest.mock('@open-mercato/shared/lib/db/mikro', () => ({ getOrm: jest.fn() }))
jest.mock('../api-endpoint-index', () => ({ loadRichOpenApiSpec: jest.fn() }))
jest.mock('../entity-graph', () => ({
  extractEntityGraph: async () => ({ nodes: [], edges: [] }),
  cacheEntityGraph: jest.fn(),
  getCachedEntityGraph: jest.fn(),
}))
jest.mock('../entity-index', () => ({ indexEntitiesForSearch: jest.fn() }))
jest.mock('../mcp-dev-key-resolution', () => ({ getApiKeyFromMcpJson: async () => CONFIGURED_API_KEY }))
jest.mock('../auth', () => {
  const actual = jest.requireActual<typeof import('../auth')>('../auth')
  return {
    ...actual,
    authenticateMcpRequest: (key: string, container: unknown) => mockAuthenticateMcpRequest(key, container),
  }
})
jest.mock('../mcp-audit', () => {
  const actual = jest.requireActual<typeof import('../mcp-audit')>('../mcp-audit')
  return {
    ...actual,
    logTransportAuthRejection: (input: unknown) => mockLogTransportAuthRejection(input),
  }
})
jest.mock('../report-ai-assistant-error', () => ({
  reportAiAssistantError: (...args: unknown[]) => mockReportAiAssistantError(...args),
}))
jest.mock('../tool-registry', () => ({
  getToolRegistry: () => ({
    getTools: () => new Map(mockRegisteredTools),
    getTool: (name: string) => mockRegisteredTools.get(name),
    listToolNames: () => Array.from(mockRegisteredTools.keys()),
  }),
}))
jest.mock('../tool-executor', () => ({
  ...jest.requireActual('../tool-executor'),
  executeTool: (...args: [string, unknown, McpToolContext, unknown?]) => mockExecuteTool(...args),
}))
jest.mock('../tool-loader', () => ({ loadAllModuleTools: jest.fn(), indexToolsForSearch: jest.fn() }))

function registerTool(overrides: Partial<AiToolDefinition> & { name: string }): void {
  mockRegisteredTools.set(overrides.name, {
    description: `${overrides.name} description`,
    inputSchema: z.object({ id: z.string().optional() }),
    handler: async () => ({}),
    ...overrides,
  } as McpToolDefinition)
}

function makeSuperAdminAuth(): McpAuthSuccess {
  return {
    success: true,
    keyId: 'key-1',
    keyName: 'dev-superadmin',
    keySessionUserId: null,
    keyCreatedBy: 'admin-1',
    tenantId: 'tenant-1',
    organizationId: 'org-1',
    userId: 'api_key:key-1',
    features: ['*'],
    isSuperAdmin: true,
  }
}

const MCP_HEADERS = {
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream',
  connection: 'close',
}

async function mcpPost(
  port: number,
  body: Record<string, unknown>,
  headers: Record<string, string> = { 'x-api-key': CONFIGURED_API_KEY },
) {
  const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST',
    headers: { ...MCP_HEADERS, ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, ...body }),
  })
  const text = await response.text()
  let json: Record<string, unknown> | null = null
  try {
    json = JSON.parse(text) as Record<string, unknown>
  } catch {
    json = null
  }
  return { status: response.status, headers: response.headers, text, json }
}

describe('MCP development server per-request authentication (#2670)', () => {
  const signals = ['SIGINT', 'SIGTERM'] as const
  let startupListeners: Array<ReturnType<typeof process.listeners>>
  let server: Server | undefined
  let running: Promise<void> | undefined

  beforeEach(() => {
    startupListeners = signals.map((signal) => process.listeners(signal))
    mockRegisteredTools.clear()
    mockAuthenticateMcpRequest.mockReset()
    mockExecuteTool.mockReset()
    mockLogTransportAuthRejection.mockClear()
    mockReportAiAssistantError.mockClear()
    mockAccessLogEntries.length = 0
    mockForkSeq = 0
    mockBaseEmFork.mockClear()
    jest.mocked(timingSafeEqual).mockClear()
    registerTool({ name: 'customers.list_people', requiredFeatures: ['customers.people.view'] })
    registerTool({ name: 'customers.delete_person', requiredFeatures: ['customers.people.manage'], isMutation: true })
    mockExecuteTool.mockResolvedValue({ success: true, result: { ok: true } })
  })

  afterEach(async () => {
    if (running && server?.listening) {
      const priorSigint = startupListeners[0]
      const added = process.listeners('SIGINT').filter((listener) => !priorSigint.includes(listener))
      if (added.length > 0) {
        added[0]('SIGINT')
        await running
      }
    }
    if (server?.listening) server.close()
    server?.closeAllConnections()
    signals.forEach((signal, index) => {
      for (const listener of process.listeners(signal)) {
        if (!startupListeners[index].includes(listener)) process.off(signal, listener)
      }
    })
    jest.restoreAllMocks()
    server = undefined
    running = undefined
  })

  function startServer() {
    const actual = jest.requireActual<typeof import('node:http')>('node:http')
    const listening = new Promise<{ port: number }>((resolve) => {
      jest.mocked(createServer).mockImplementationOnce((options, listener) => {
        const httpServer = actual.createServer(options, listener)
        const listen = httpServer.listen.bind(httpServer)
        jest.spyOn(httpServer, 'listen').mockImplementation(() =>
          listen(0, '127.0.0.1', () => {
            const address = httpServer.address()
            if (address && typeof address !== 'string') resolve({ port: address.port })
          }),
        )
        server = httpServer
        return httpServer
      })
    })
    running = runMcpDevServer({ exposureConfig: { ...DEFAULT_MCP_EXPOSURE_CONFIG } })
    return listening
  }

  it('re-authenticates each valid request and builds a fresh toolContext', async () => {
    mockAuthenticateMcpRequest
      .mockResolvedValueOnce(makeSuperAdminAuth())
      .mockResolvedValueOnce({
        ...makeSuperAdminAuth(),
        keyId: 'key-2',
        keyCreatedBy: 'owner-2',
        tenantId: 'tenant-2',
        organizationId: 'org-2',
        apiKeyUserId: 'user-2',
        features: ['customers.people.view'],
        isSuperAdmin: false,
      })

    const { port } = await startServer()
    expect(mockAuthenticateMcpRequest).toHaveBeenCalledTimes(1)

    const response = await mcpPost(port, {
      method: 'tools/call',
      params: { name: 'customers.list_people', arguments: { id: 'p-1' } },
    })

    expect(response.status).toBe(200)
    expect(mockAuthenticateMcpRequest).toHaveBeenCalledTimes(2)
    expect(mockAuthenticateMcpRequest).toHaveBeenLastCalledWith(CONFIGURED_API_KEY, expect.anything())
    expect(mockExecuteTool).toHaveBeenCalledTimes(1)
    expect(mockExecuteTool.mock.calls[0][2]).toMatchObject({
      tenantId: 'tenant-2',
      organizationId: 'org-2',
      principalApiKeyId: 'key-2',
      apiKeyUserId: 'user-2',
      userFeatures: ['customers.people.view'],
      isSuperAdmin: false,
    })
    expect(mockAccessLogEntries).toHaveLength(1)
    expect(mockAccessLogEntries[0]).toMatchObject({
      tenantId: 'tenant-2',
      organizationId: 'org-2',
      actorUserId: 'owner-2',
      context: expect.objectContaining({ apiKeyId: 'key-2' }),
    })
  })

  it('rejects a revoked, expired, or deleted key immediately on the next request with 401', async () => {
    mockAuthenticateMcpRequest
      .mockResolvedValueOnce(makeSuperAdminAuth())
      .mockResolvedValueOnce(makeSuperAdminAuth())
      .mockResolvedValueOnce({ success: false, error: 'Invalid or expired API key' })

    const { port } = await startServer()

    const first = await mcpPost(port, { method: 'tools/list' })
    expect(first.status).toBe(200)

    const second = await mcpPost(port, {
      method: 'tools/call',
      params: { name: 'customers.delete_person', arguments: { id: 'p-1' } },
    })
    expect(second.status).toBe(401)
    expect(second.json).toEqual({ error: 'Invalid or expired API key' })
    expect(mockExecuteTool).not.toHaveBeenCalled()
    expect(mockAuthenticateMcpRequest).toHaveBeenCalledTimes(3)
    expect(mockLogTransportAuthRejection).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: 'invalid_or_expired',
        keyPrefix: 'omk_12345678',
        mcpServer: 'dev',
      }),
    )
  })

  it('applies role downgrade and isSuperAdmin true -> false immediately without restart', async () => {
    const downgradedAuth: McpAuthSuccess = {
      ...makeSuperAdminAuth(),
      features: ['customers.people.view'],
      isSuperAdmin: false,
    }
    mockAuthenticateMcpRequest
      .mockResolvedValueOnce(makeSuperAdminAuth())
      .mockResolvedValueOnce(makeSuperAdminAuth())
      .mockResolvedValueOnce(downgradedAuth)
      .mockResolvedValueOnce(downgradedAuth)
      .mockResolvedValueOnce(downgradedAuth)

    const { port } = await startServer()

    const superAdminList = await mcpPost(port, { method: 'tools/list' })
    expect(superAdminList.status).toBe(200)
    const initialTools = (superAdminList.json?.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name)
    expect(initialTools).toContain('customers.delete_person')

    const downgradedList = await mcpPost(port, { method: 'tools/list' })
    expect(downgradedList.status).toBe(200)
    const downgradedTools = (downgradedList.json?.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name)
    expect(downgradedTools).toEqual(['customers.list_people'])

    const deniedCall = await mcpPost(port, {
      method: 'tools/call',
      params: { name: 'customers.delete_person', arguments: { id: 'p-1' } },
    })
    expect(deniedCall.status).toBe(200)
    expect((deniedCall.json?.result as { isError?: boolean })?.isError).toBe(true)
    expect(mockExecuteTool).not.toHaveBeenCalled()

    const allowedCall = await mcpPost(port, {
      method: 'tools/call',
      params: { name: 'customers.list_people', arguments: { id: 'p-1' } },
    })
    expect(allowedCall.status).toBe(200)
    expect(mockExecuteTool).toHaveBeenCalledTimes(1)
    expect(mockExecuteTool.mock.calls[0][2]).toMatchObject({
      userFeatures: ['customers.people.view'],
      isSuperAdmin: false,
    })
    expect(mockAuthenticateMcpRequest).toHaveBeenCalledTimes(5)
  })

  it('fails closed with 503 when authenticateMcpRequest returns an auth backend failure', async () => {
    mockAuthenticateMcpRequest
      .mockResolvedValueOnce(makeSuperAdminAuth())
      .mockResolvedValueOnce({ success: false, error: 'Authentication failed' })

    const { port } = await startServer()

    const response = await mcpPost(port, {
      method: 'tools/call',
      params: { name: 'customers.delete_person', arguments: { id: 'p-1' } },
    })

    expect(response.status).toBe(503)
    expect(response.headers.get('retry-after')).toBe('1')
    expect(response.json).toEqual({
      jsonrpc: '2.0',
      error: { code: -32603, message: 'Service temporarily unavailable' },
      id: null,
    })
    expect(mockExecuteTool).not.toHaveBeenCalled()
  })

  it('fails closed with 503 without leaking error details when authenticateMcpRequest throws', async () => {
    mockAuthenticateMcpRequest
      .mockResolvedValueOnce(makeSuperAdminAuth())
      .mockRejectedValueOnce(new Error('db password leaked'))

    const { port } = await startServer()

    const response = await mcpPost(port, {
      method: 'tools/call',
      params: { name: 'customers.delete_person', arguments: { id: 'p-1' } },
    })

    expect(response.status).toBe(503)
    expect(response.headers.get('retry-after')).toBe('1')
    expect(response.text).not.toContain('db password leaked')
    expect(response.text).not.toContain(CONFIGURED_API_KEY)
    expect(mockReportAiAssistantError).toHaveBeenCalledWith(
      expect.any(Error),
      'ai_assistant.mcp_dev_auth_lookup_failed',
    )
    expect(mockExecuteTool).not.toHaveBeenCalled()
  })

  it('fails closed with 429 and Retry-After when verification is rate limited', async () => {
    mockAuthenticateMcpRequest
      .mockResolvedValueOnce(makeSuperAdminAuth())
      .mockRejectedValueOnce(new ApiKeyVerificationRateLimitError(1200))

    const { port } = await startServer()

    const response = await mcpPost(port, { method: 'tools/list' })

    expect(response.status).toBe(429)
    expect(response.headers.get('retry-after')).toBe('2')
    expect(response.headers.get('x-om-api-key-verification-throttled')).toBe('1')
    expect(mockLogTransportAuthRejection).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: 'throttled',
        keyPrefix: 'omk_12345678',
        mcpServer: 'dev',
      }),
    )
    expect(mockExecuteTool).not.toHaveBeenCalled()
  })

  it('enforces constant-time comparison and rejects missing or mismatched keys before re-authenticating', async () => {
    mockAuthenticateMcpRequest.mockResolvedValue(makeSuperAdminAuth())

    const { port } = await startServer()

    const missing = await mcpPost(port, { method: 'tools/list' }, {})
    expect(missing.status).toBe(401)
    expect(mockLogTransportAuthRejection).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'api_key_missing', keyPrefix: null, mcpServer: 'dev' }),
    )
    expect(mockAuthenticateMcpRequest).toHaveBeenCalledTimes(1)

    const mismatch = await mcpPost(port, { method: 'tools/list' }, { 'x-api-key': WRONG_SAME_LENGTH_API_KEY })
    expect(mismatch.status).toBe(401)
    expect(timingSafeEqual).toHaveBeenCalledTimes(1)
    expect(mockLogTransportAuthRejection).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'invalid_or_expired', keyPrefix: 'omk_12345678', mcpServer: 'dev' }),
    )
    expect(mockAuthenticateMcpRequest).toHaveBeenCalledTimes(1)

    const shortKey = await mcpPost(port, { method: 'tools/list' }, { 'x-api-key': 'omk_short' })
    expect(shortKey.status).toBe(401)
    expect(timingSafeEqual).toHaveBeenCalledTimes(1)
    expect(mockAuthenticateMcpRequest).toHaveBeenCalledTimes(1)

    const valid = await mcpPost(port, { method: 'tools/list' })
    expect(valid.status).toBe(200)
    expect(timingSafeEqual).toHaveBeenCalledTimes(2)
    expect(mockAuthenticateMcpRequest).toHaveBeenCalledTimes(2)
  })

  it('gives each per-request authentication a fresh cleared EntityManager fork', async () => {
    mockAuthenticateMcpRequest.mockImplementation(async (_key, rawContainer) => {
      const authContainer = rawContainer as { resolve: (name: string) => unknown }
      const firstEm = authContainer.resolve('em')
      const secondEm = authContainer.resolve('em')
      expect(secondEm).toBe(firstEm)
      return makeSuperAdminAuth()
    })

    const { port } = await startServer()
    // Startup uses the base container directly; each inbound request gets a fresh cleared fork.
    expect(mockBaseEmFork).toHaveBeenCalledTimes(0)

    const first = await mcpPost(port, { method: 'tools/list' })
    expect(first.status).toBe(200)
    const firstEm = (mockAuthenticateMcpRequest.mock.calls[1][1] as { resolve: (name: string) => unknown }).resolve('em')

    const second = await mcpPost(port, { method: 'tools/list' })
    expect(second.status).toBe(200)
    const secondEm = (mockAuthenticateMcpRequest.mock.calls[2][1] as { resolve: (name: string) => unknown }).resolve('em')

    expect(mockBaseEmFork).toHaveBeenCalledTimes(2)
    expect(mockBaseEmFork).toHaveBeenNthCalledWith(1, { clear: true, freshEventManager: true })
    expect(mockBaseEmFork).toHaveBeenNthCalledWith(2, { clear: true, freshEventManager: true })
    expect(secondEm).not.toBe(firstEm)
  })
})
