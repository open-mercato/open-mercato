import { timingSafeEqual } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { z } from 'zod'
import { runMcpDevServer } from '../mcp-dev-server'
import type { McpAuthResult, McpAuthSuccess } from '../auth'
import type { McpToolContext } from '../types'

const CONFIGURED_API_KEY = 'omk_12345678.0123456789abcdef0123456789abcdef0123456789abcdef'
const WRONG_SAME_LENGTH_API_KEY = 'omk_12345678.0123456789abcdef0123456789abcdef0123456789abcdee'

const mockRegisteredTools = new Map<string, Record<string, unknown>>()
const mockAuthenticateMcpRequest = jest.fn<Promise<McpAuthResult>, [string, unknown]>()
const mockExecuteTool = jest.fn<Promise<unknown>, [string, unknown, McpToolContext]>()
let mockForkSeq = 0
const mockBaseEmFork = jest.fn((options?: { clear?: boolean }) => ({ forked: true, options, seq: ++mockForkSeq }))
const mockBaseEm = { fork: mockBaseEmFork }

jest.mock('node:crypto', () => {
  const actual = jest.requireActual<typeof import('node:crypto')>('node:crypto')
  return { ...actual, timingSafeEqual: jest.fn(actual.timingSafeEqual) }
})
jest.mock('node:http', () => {
  const actual = jest.requireActual<typeof import('node:http')>('node:http')
  return { ...actual, createServer: jest.fn(actual.createServer) }
})
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({
    resolve: (key: string) => {
      if (key === 'em') return mockBaseEm
      if (key === 'rbacService') return undefined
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
jest.mock('../tool-registry', () => ({
  getToolRegistry: () => ({
    getTools: () => new Map(mockRegisteredTools),
    getTool: (name: string) => mockRegisteredTools.get(name),
    listToolNames: () => Array.from(mockRegisteredTools.keys()),
  }),
}))
jest.mock('../tool-executor', () => ({
  executeTool: (...args: [string, unknown, McpToolContext]) => mockExecuteTool(...args),
}))
jest.mock('../tool-loader', () => ({ loadAllModuleTools: jest.fn(), indexToolsForSearch: jest.fn() }))

function makeSuperAdminAuth(): McpAuthSuccess {
  return {
    success: true,
    keyId: 'key-1',
    keyName: 'dev-superadmin',
    tenantId: 'tenant-1',
    organizationId: 'org-1',
    userId: 'api_key:key-1',
    features: ['*'],
    isSuperAdmin: true,
  }
}

async function mcpPost(
  port: number,
  body: Record<string, unknown>,
  headers: Record<string, string> = { 'x-api-key': CONFIGURED_API_KEY },
) {
  const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, ...body }),
  })
  const text = await response.text()
  return { status: response.status, json: text ? JSON.parse(text) : null }
}

describe('MCP development server hardening on v0.9.x (#2670)', () => {
  const signals = ['SIGINT', 'SIGTERM'] as const
  let startupListeners: Array<ReturnType<typeof process.listeners>>
  let server: Server | undefined
  let running: Promise<void> | undefined
  let listenCalls: Array<unknown[]>
  const originalHost = process.env.MCP_DEV_HOST

  beforeEach(() => {
    delete process.env.MCP_DEV_HOST
    startupListeners = signals.map((signal) => process.listeners(signal))
    listenCalls = []
    mockRegisteredTools.clear()
    mockAuthenticateMcpRequest.mockReset()
    mockExecuteTool.mockReset()
    mockForkSeq = 0
    mockBaseEmFork.mockClear()
    jest.mocked(timingSafeEqual).mockClear()
    mockRegisteredTools.set('customers.list_people', {
      name: 'customers.list_people',
      description: 'list people',
      inputSchema: z.object({ id: z.string().optional() }),
      requiredFeatures: ['customers.people.view'],
      handler: async () => ({}),
    })
    mockRegisteredTools.set('customers.delete_person', {
      name: 'customers.delete_person',
      description: 'delete person',
      inputSchema: z.object({ id: z.string().optional() }),
      requiredFeatures: ['customers.people.manage'],
      handler: async () => ({}),
    })
    mockExecuteTool.mockResolvedValue({ success: true, result: { ok: true } })
  })

  afterEach(async () => {
    if (originalHost === undefined) delete process.env.MCP_DEV_HOST
    else process.env.MCP_DEV_HOST = originalHost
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
        jest.spyOn(httpServer, 'listen').mockImplementation((...args: unknown[]) => {
          listenCalls.push(args)
          return listen(0, '127.0.0.1', () => {
            const address = httpServer.address()
            if (address && typeof address !== 'string') resolve({ port: address.port })
          })
        })
        server = httpServer
        return httpServer
      })
    })
    running = runMcpDevServer()
    return listening
  }

  it('binds to 127.0.0.1 by default', async () => {
    mockAuthenticateMcpRequest.mockResolvedValue(makeSuperAdminAuth())
    await startServer()
    expect(listenCalls[0]?.[1]).toBe('127.0.0.1')
  })

  it('honors MCP_DEV_HOST opt-in', async () => {
    process.env.MCP_DEV_HOST = '0.0.0.0'
    mockAuthenticateMcpRequest.mockResolvedValue(makeSuperAdminAuth())
    await startServer()
    expect(listenCalls[0]?.[1]).toBe('0.0.0.0')
  })

  it('enforces constant-time comparison before re-authenticating', async () => {
    mockAuthenticateMcpRequest.mockResolvedValue(makeSuperAdminAuth())
    const { port } = await startServer()

    expect((await mcpPost(port, { method: 'tools/list' }, {})).status).toBe(401)
    expect((await mcpPost(port, { method: 'tools/list' }, { 'x-api-key': WRONG_SAME_LENGTH_API_KEY })).status).toBe(401)
    expect(timingSafeEqual).toHaveBeenCalledTimes(1)
    expect((await mcpPost(port, { method: 'tools/list' }, { 'x-api-key': 'omk_short' })).status).toBe(401)
    expect(timingSafeEqual).toHaveBeenCalledTimes(1)
    expect(mockAuthenticateMcpRequest).toHaveBeenCalledTimes(1)
  })

  it('re-authenticates each request with a fresh cleared EM fork and applies downgrades immediately', async () => {
    mockAuthenticateMcpRequest
      .mockResolvedValueOnce(makeSuperAdminAuth())
      .mockImplementationOnce(async (_key, authContainer) => {
        ;(authContainer as { resolve: (name: string) => unknown }).resolve('em')
        return {
          ...makeSuperAdminAuth(),
          keyId: 'key-2',
          tenantId: 'tenant-2',
          organizationId: 'org-2',
          userId: 'api_key:key-2',
          features: ['customers.people.view'],
          isSuperAdmin: false,
        }
      })

    const { port } = await startServer()
    const res = await mcpPost(port, {
      method: 'tools/call',
      params: { name: 'customers.list_people', arguments: { id: 'p-1' } },
    })
    expect(res.status).toBe(200)
    expect(mockBaseEmFork).toHaveBeenCalledWith({ clear: true })
    expect(mockExecuteTool.mock.calls[0][2]).toMatchObject({
      tenantId: 'tenant-2',
      organizationId: 'org-2',
      userId: 'api_key:key-2',
      userFeatures: ['customers.people.view'],
      isSuperAdmin: false,
    })
  })

  it('rejects revoked keys with 401 and fails closed with 503 on auth errors', async () => {
    mockAuthenticateMcpRequest
      .mockResolvedValueOnce(makeSuperAdminAuth())
      .mockResolvedValueOnce({ success: false, error: 'Invalid or expired API key' })
      .mockResolvedValueOnce({ success: false, error: 'Authentication failed' })
      .mockRejectedValueOnce(new Error('db down'))

    const { port } = await startServer()
    expect((await mcpPost(port, { method: 'tools/list' })).status).toBe(401)
    expect((await mcpPost(port, { method: 'tools/list' })).status).toBe(503)
    expect((await mcpPost(port, { method: 'tools/list' })).status).toBe(503)
    expect(mockExecuteTool).not.toHaveBeenCalled()
  })
})
