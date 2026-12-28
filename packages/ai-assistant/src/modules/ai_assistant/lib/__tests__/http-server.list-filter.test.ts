import { createServer, type Server } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { z } from 'zod'

jest.mock('@open-mercato/shared/lib/logger', () => {
  const mocked = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    child: jest.fn(),
  }
  mocked.child.mockReturnValue(mocked)
  return { createLogger: jest.fn(() => mocked) }
})

const testLogger = (jest.requireMock('@open-mercato/shared/lib/logger') as {
  createLogger: () => Record<'debug' | 'info' | 'warn' | 'error', jest.Mock>
}).createLogger()

const mockReportTelemetryError = jest.fn()
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  reportTelemetryError: (...args: unknown[]) => mockReportTelemetryError(...args),
}))

import { createMcpHttpRequestHandler, runMcpHttpServer, warnIfOverlyBroadMcpServerApiKey } from '../http-server'
import { DEFAULT_MCP_EXPOSURE_CONFIG, resolveMcpExposureConfig, type McpExposureConfig } from '../mcp-exposure'
import { buildAgentToolOutputSchema } from '../agent-tool'
import type { AiToolDefinition, McpServerConfig, McpToolDefinition } from '../types'

const mockRegisteredTools = new Map<string, McpToolDefinition>()
const mockFindApiKeyBySecret = jest.fn()
const mockLookupSessionApiKey = jest.fn()
const mockKnownAgents = new Set<string>()
let mockDispatcher: { owns: (agentId: string) => boolean; isAvailable: () => Promise<boolean>; runObject: () => void } | null =
  null

jest.mock('../tool-registry', () => ({
  getToolRegistry: () => ({
    getTools: () => new Map(mockRegisteredTools),
    listToolNames: () => Array.from(mockRegisteredTools.keys()),
  }),
}))
jest.mock('../tool-executor', () => ({ executeTool: jest.fn() }))
jest.mock('../agent-registry', () => ({
  loadAgentRegistry: jest.fn(async () => undefined),
  getAgent: (agentId: string) => (mockKnownAgents.has(agentId) ? { id: agentId } : undefined),
}))
jest.mock('../tool-loader', () => ({
  loadAllModuleTools: jest.fn(),
  indexToolsForSearch: jest.fn(),
}))
jest.mock('@open-mercato/core/modules/api_keys/services/sessionKeyRoles', () => ({
  resolveVerifiedSessionKeyUserId: async (_em: unknown, key: { sessionUserId?: string | null }) =>
    key.sessionUserId ?? null,
}))
jest.mock('@open-mercato/core/modules/api_keys/services/apiKeyService', () => ({
  findApiKeyBySecret: (...args: unknown[]) => mockFindApiKeyBySecret(...args),
  lookupSessionApiKeyWithSecret: (...args: unknown[]) => mockLookupSessionApiKey(...args),
}))

jest.mock('@open-mercato/core/modules/auth/lib/tenantEligibility', () => ({
  isStaffTenantActive: jest.fn(async () => true),
}))

const originalDelegationKey = process.env.MCP_SERVER_API_KEY

type AclFixture = { features: string[]; isSuperAdmin: boolean }

const SERVER_KEY_ID = 'server-key'
const SESSION_KEY_ID = 'session-key'
const SERVER_SECRET = 'omk_server_secret'
const SESSION_TOKEN = 'sess_valid'

const aclBySubject = new Map<string, AclFixture>()

function registerTool(overrides: Partial<AiToolDefinition> & { name: string }): void {
  mockRegisteredTools.set(overrides.name, {
    description: `${overrides.name} description`,
    inputSchema: z.object({ id: z.string().optional() }),
    handler: async () => ({}),
    ...overrides,
  } as McpToolDefinition)
}

function makeContainer() {
  const rbacService = {
    loadAcl: jest.fn(async (subject: string) => aclBySubject.get(subject) ?? { features: [], isSuperAdmin: false }),
  }
  return {
    resolve: (key: string) => {
      if (key === 'rbacService') return rbacService
      if (key === 'em') return { find: jest.fn(async () => []) }
      if (key === 'aiAgentRunDispatcher' && mockDispatcher) return mockDispatcher
      return {}
    },
  }
}

const serverConfig: McpServerConfig = { name: 'test-mcp', version: '0.0.0' }

let activeServer: Server | null = null

async function startHandler(exposureConfig: McpExposureConfig): Promise<string> {
  const handler = createMcpHttpRequestHandler({
    config: serverConfig,
    container: makeContainer() as unknown as Parameters<typeof createMcpHttpRequestHandler>[0]['container'],
    exposureConfig,
  })
  activeServer = createServer(handler)
  await new Promise<void>((resolve) => activeServer?.listen(0, '127.0.0.1', resolve))
  const address = activeServer.address() as AddressInfo
  return `http://127.0.0.1:${address.port}`
}

type ListedTool = { name: string; outputSchema?: Record<string, unknown> }

async function listTools(
  baseUrl: string,
  extraHeaders: Record<string, string> = {},
): Promise<{ status: number; names: string[]; body: unknown; tools: ListedTool[] }> {
  const response = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'x-api-key': SERVER_SECRET,
      ...extraHeaders,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  })
  const body = (await response.json()) as { result?: { tools?: ListedTool[] } }
  const tools = body.result?.tools ?? []
  const names = tools.map((tool) => tool.name).sort()
  return { status: response.status, names, body, tools }
}

describe('MCP HTTP server — tools/list filtered per principal', () => {
  beforeEach(() => {
    process.env.MCP_SERVER_API_KEY = SERVER_SECRET
    mockRegisteredTools.clear()
    aclBySubject.clear()
    mockFindApiKeyBySecret.mockReset()
    mockLookupSessionApiKey.mockReset()
    mockKnownAgents.clear()
    mockKnownAgents.add('catalog.catalog_assistant')
    mockDispatcher = null

    registerTool({ name: 'context_whoami' })
    registerTool({ name: 'customers.list_people', requiredFeatures: ['customers.people.view'] })
    registerTool({ name: 'customers.update_person', requiredFeatures: ['customers.people.manage'], isMutation: true })
    registerTool({ name: 'catalog.list_products', requiredFeatures: ['catalog.products.view'] })
    registerTool({ name: 'catalog.hidden_tool', requiredFeatures: ['catalog.products.view'], mcp: { expose: false } })
    registerTool({
      name: 'catalog.agent_tool',
      requiredFeatures: ['catalog.products.view'],
      agentRef: { agentId: 'catalog.catalog_assistant', engine: 'ai-assistant' },
      mcp: { outputSchema: buildAgentToolOutputSchema(z.object({ summary: z.string() })) },
    })

    mockFindApiKeyBySecret.mockImplementation(async (_em: unknown, secret: string) =>
      secret === SERVER_SECRET
        ? { id: SERVER_KEY_ID, tenantId: 'tenant-1', organizationId: 'org-1', createdBy: 'user-1', keyPrefix: 'omk_serv' }
        : null,
    )
    mockLookupSessionApiKey.mockImplementation(async (_em: unknown, token: string) =>
      token === SESSION_TOKEN
        ? {
            status: 'ok',
            key: { id: SESSION_KEY_ID, tenantId: 'tenant-1', organizationId: 'org-1', sessionUserId: 'user-2' },
            secret: 'omk_session_secret',
          }
        : { status: 'rejected' },
    )
    aclBySubject.set(`api_key:${SERVER_KEY_ID}`, { features: ['customers.*'], isSuperAdmin: false })
    aclBySubject.set(`api_key:${SESSION_KEY_ID}`, { features: ['catalog.products.view'], isSuperAdmin: false })
  })

  afterEach(async () => {
    if (originalDelegationKey === undefined) delete process.env.MCP_SERVER_API_KEY
    else process.env.MCP_SERVER_API_KEY = originalDelegationKey
    if (activeServer) {
      await new Promise<void>((resolve) => activeServer?.close(() => resolve()))
      activeServer = null
    }
  })

  it('lists only tools covered by the API key ACL plus feature-free tools', async () => {
    const baseUrl = await startHandler({ ...DEFAULT_MCP_EXPOSURE_CONFIG })
    const result = await listTools(baseUrl)
    expect(result.status).toBe(200)
    expect(result.names).toEqual(['context_whoami', 'customers.list_people', 'customers.update_person'])
  })

  it('limits roleless transport discovery to the configured key and the exposure policy', async () => {
    mockFindApiKeyBySecret.mockResolvedValue({
      id: SERVER_KEY_ID, name: '__mcp_server__', tenantId: 'tenant-1', organizationId: 'org-1',
      createdBy: 'user-1', sessionUserId: 'user-1', keyPrefix: 'omk_serv', rolesJson: [],
    })
    aclBySubject.set(`api_key:${SERVER_KEY_ID}`, { features: [], isSuperAdmin: false })
    const baseUrl = await startHandler({
      ...DEFAULT_MCP_EXPOSURE_CONFIG, mutationMode: 'deny', deny: ['catalog.agent_tool'],
    })
    expect((await listTools(baseUrl)).names).toEqual(['catalog.list_products', 'context_whoami', 'customers.list_people'])
    expect((await listTools(baseUrl, { 'x-om-session-token': SESSION_TOKEN })).names)
      .toEqual(['catalog.list_products', 'context_whoami'])

    process.env.MCP_SERVER_API_KEY = 'other-transport-fixture'
    expect((await listTools(baseUrl)).names).toEqual(['context_whoami'])
  })

  it('refuses a session header presented with an unrelated transport key', async () => {
    process.env.MCP_SERVER_API_KEY = 'different-configured-key'
    const baseUrl = await startHandler({ ...DEFAULT_MCP_EXPOSURE_CONFIG })
    const result = await listTools(baseUrl, { 'x-om-session-token': SESSION_TOKEN })

    expect(result.status).toBe(401)
    expect(result.names).toEqual([])
  })

  it('narrows the list to the session user ACL when the session token header is sent', async () => {
    const baseUrl = await startHandler({ ...DEFAULT_MCP_EXPOSURE_CONFIG })
    const result = await listTools(baseUrl, { 'x-om-session-token': SESSION_TOKEN })
    expect(result.status).toBe(200)
    expect(result.names).toEqual(['catalog.agent_tool', 'catalog.list_products', 'context_whoami'])
  })

  it('advertises the agent tool outputSchema and leaves other tools without one', async () => {
    const baseUrl = await startHandler({ ...DEFAULT_MCP_EXPOSURE_CONFIG })
    const result = await listTools(baseUrl, { 'x-om-session-token': SESSION_TOKEN })
    const agentTool = result.tools.find((tool) => tool.name === 'catalog.agent_tool')
    expect(agentTool?.outputSchema).toMatchObject({
      type: 'object',
      properties: { result: expect.any(Object), agentId: expect.any(Object), runId: expect.any(Object) },
    })
    expect(result.tools.find((tool) => tool.name === 'catalog.list_products')?.outputSchema).toBeUndefined()
  })

  it('hides an agent tool whose agent is unknown and not owned by a dispatcher', async () => {
    mockKnownAgents.clear()
    const baseUrl = await startHandler({ ...DEFAULT_MCP_EXPOSURE_CONFIG })
    const result = await listTools(baseUrl, { 'x-om-session-token': SESSION_TOKEN })
    expect(result.names).toEqual(['catalog.list_products', 'context_whoami'])
  })

  it('hides an agent tool whose owning dispatcher reports it unavailable', async () => {
    mockDispatcher = { owns: () => true, isAvailable: async () => false, runObject: () => undefined }
    const baseUrl = await startHandler({ ...DEFAULT_MCP_EXPOSURE_CONFIG })
    const result = await listTools(baseUrl, { 'x-om-session-token': SESSION_TOKEN })
    expect(result.names).toEqual(['catalog.list_products', 'context_whoami'])
  })

  it('rejects an invalid session token header with 401', async () => {
    const baseUrl = await startHandler({ ...DEFAULT_MCP_EXPOSURE_CONFIG })
    const result = await listTools(baseUrl, { 'x-om-session-token': 'sess_expired' })
    expect(result.status).toBe(401)
    expect(result.body).toEqual({ error: 'Invalid or expired session token' })
  })

  it('exposes a single tool when the allowlist env names one', async () => {
    const exposureConfig = resolveMcpExposureConfig({ OM_MCP_TOOL_ALLOWLIST: 'customers.list_people' })
    const baseUrl = await startHandler(exposureConfig)
    const result = await listTools(baseUrl)
    expect(result.names).toEqual(['customers.list_people'])
  })

  it.each([false, true])('lists Code Mode execution only with explicit direct mode (%s)', async (explicitMode) => {
    registerTool({ name: 'search' })
    registerTool({
      name: 'execute',
      isMutation: true,
      mcp: { approvalMode: 'refuse', explicitDirectOnly: true },
    })
    const baseUrl = await startHandler(resolveMcpExposureConfig(explicitMode ? { OM_MCP_MUTATION_MODE: 'direct' } : {}))
    const result = await listTools(baseUrl)

    expect(result.names).toContain('search')
    expect(result.names).toContain('customers.list_people')
    expect(result.names.includes('execute')).toBe(explicitMode)
  })

  it('hides mutation tools when the mutation mode is deny', async () => {
    const baseUrl = await startHandler({ ...DEFAULT_MCP_EXPOSURE_CONFIG, mutationMode: 'deny' })
    const result = await listTools(baseUrl)
    expect(result.names).toEqual(['context_whoami', 'customers.list_people'])
  })

  it('reports the exposure block on /health', async () => {
    const baseUrl = await startHandler({ ...DEFAULT_MCP_EXPOSURE_CONFIG, deny: ['catalog.list_*'] })
    const response = await fetch(`${baseUrl}/health`)
    const body = (await response.json()) as { tools: number; exposure: unknown }
    expect(response.status).toBe(200)
    expect(body.tools).toBe(6)
    expect(body.exposure).toEqual({
      allowlist: false,
      denylistCount: 1,
      mutationMode: 'approval',
      maxMutationMode: null,
      perToolPoliciesEnabled: true,
      toolCount: 4,
      agentToolCount: 1,
    })
  })
})

describe('MCP HTTP server — startup warning for overly broad MCP_SERVER_API_KEY', () => {
  beforeEach(() => {
    aclBySubject.clear()
    mockFindApiKeyBySecret.mockReset()
    mockReportTelemetryError.mockReset()
    testLogger.warn.mockClear()
    testLogger.debug.mockClear()
    mockFindApiKeyBySecret.mockImplementation(async (_em: unknown, secret: string) =>
      secret === SERVER_SECRET
        ? { id: SERVER_KEY_ID, tenantId: 'tenant-1', organizationId: 'org-1', createdBy: 'user-1', keyPrefix: 'omk_serv' }
        : null,
    )
  })

  it('warns with minimal metadata (no secret, keyId, or keyPrefix) when MCP_SERVER_API_KEY has isSuperAdmin', async () => {
    aclBySubject.set(`api_key:${SERVER_KEY_ID}`, { features: [], isSuperAdmin: true })

    const warned = await warnIfOverlyBroadMcpServerApiKey(
      makeContainer() as unknown as Parameters<typeof warnIfOverlyBroadMcpServerApiKey>[0],
      { MCP_SERVER_API_KEY: SERVER_SECRET },
    )

    expect(warned).toBe(true)
    expect(testLogger.warn).toHaveBeenCalledTimes(1)
    expect(testLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining('MCP_SERVER_API_KEY'),
      { source: 'env', isSuperAdmin: true, hasWildcard: false },
    )
    const serialized = JSON.stringify(testLogger.warn.mock.calls)
    expect(serialized).not.toContain(SERVER_SECRET)
    expect(serialized).not.toContain(SERVER_KEY_ID)
    expect(serialized).not.toContain('omk_serv')
  })

  it('warns when MCP_SERVER_API_KEY grants global wildcard "*"', async () => {
    aclBySubject.set(`api_key:${SERVER_KEY_ID}`, { features: ['*'], isSuperAdmin: false })

    const warned = await warnIfOverlyBroadMcpServerApiKey(
      makeContainer() as unknown as Parameters<typeof warnIfOverlyBroadMcpServerApiKey>[0],
      { MCP_SERVER_API_KEY: SERVER_SECRET },
    )

    expect(warned).toBe(true)
    expect(testLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining('MCP_SERVER_API_KEY'),
      { source: 'env', isSuperAdmin: false, hasWildcard: true },
    )
  })

  it('checks MCP_SERVER_API_KEY_FILE when env key is unset', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcp-key-warn-'))
    const keyFile = join(dir, 'mcp-api-key')
    writeFileSync(keyFile, `${SERVER_SECRET}\n`, 'utf8')
    aclBySubject.set(`api_key:${SERVER_KEY_ID}`, { features: ['*'], isSuperAdmin: true })
    try {
      const warned = await warnIfOverlyBroadMcpServerApiKey(
        makeContainer() as unknown as Parameters<typeof warnIfOverlyBroadMcpServerApiKey>[0],
        { MCP_SERVER_API_KEY_FILE: keyFile },
      )
      expect(warned).toBe(true)
      expect(testLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('MCP_SERVER_API_KEY'),
        { source: 'file', isSuperAdmin: true, hasWildcard: true },
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('does not warn for a least-privilege scoped key, missing key, or lookup error', async () => {
    aclBySubject.set(`api_key:${SERVER_KEY_ID}`, { features: ['customers.*'], isSuperAdmin: false })
    const container = makeContainer() as unknown as Parameters<typeof warnIfOverlyBroadMcpServerApiKey>[0]

    expect(await warnIfOverlyBroadMcpServerApiKey(container, { MCP_SERVER_API_KEY: SERVER_SECRET })).toBe(false)
    expect(await warnIfOverlyBroadMcpServerApiKey(container, {})).toBe(false)

    mockFindApiKeyBySecret.mockRejectedValueOnce(new Error('db unavailable'))
    expect(await warnIfOverlyBroadMcpServerApiKey(container, { MCP_SERVER_API_KEY: SERVER_SECRET })).toBe(false)
    expect(testLogger.warn).not.toHaveBeenCalled()
    expect(mockReportTelemetryError).toHaveBeenCalledWith(
      expect.any(Error),
      { module: 'ai_assistant', code: 'ai_assistant.mcp_server_key_scope_check_failed' },
    )
  })

  it('starts listening and serves /health without waiting for a stalled broad-key lookup', async () => {
    const prevKey = process.env.MCP_SERVER_API_KEY
    process.env.MCP_SERVER_API_KEY = SERVER_SECRET
    aclBySubject.set(`api_key:${SERVER_KEY_ID}`, { features: ['*'], isSuperAdmin: false })

    const lookup: { release?: (value: unknown) => void } = {}
    mockFindApiKeyBySecret.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          lookup.release = resolve
        }),
    )

    const probe = createServer()
    const port = await new Promise<number>((resolve) => {
      probe.listen(0, '127.0.0.1', () => {
        const addr = probe.address() as AddressInfo
        probe.close(() => resolve(addr.port))
      })
    })

    const controller = new AbortController()
    testLogger.info.mockClear()
    const serverPromise = runMcpHttpServer({
      config: serverConfig,
      container: makeContainer() as unknown as Parameters<typeof runMcpHttpServer>[0]['container'],
      port,
      host: '127.0.0.1',
      exposureConfig: DEFAULT_MCP_EXPOSURE_CONFIG,
      signal: controller.signal,
    })

    try {
      let healthResponse: Response | null = null
      for (let attempt = 0; attempt < 50; attempt += 1) {
        try {
          healthResponse = await fetch(`http://127.0.0.1:${port}/health`)
          break
        } catch {
          await new Promise((r) => setTimeout(r, 20))
        }
      }
      expect(healthResponse?.status).toBe(200)
      // Diagnostic is still pending — server bound and served /health before lookup resolved
      expect(testLogger.warn).not.toHaveBeenCalledWith(expect.stringContaining('MCP_SERVER_API_KEY'), expect.anything())
      expect(lookup.release).toEqual(expect.any(Function))

      lookup.release!({
        id: SERVER_KEY_ID,
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        createdBy: 'user-1',
        keyPrefix: 'omk_serv',
      })

      for (let attempt = 0; attempt < 50; attempt += 1) {
        if (testLogger.warn.mock.calls.some((call) => String(call[0]).includes('MCP_SERVER_API_KEY'))) break
        await new Promise((r) => setTimeout(r, 10))
      }
      expect(testLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('MCP_SERVER_API_KEY'),
        { source: 'env', isSuperAdmin: false, hasWildcard: true },
      )
    } finally {
      lookup.release?.(null)
      controller.abort()
      await serverPromise
      if (prevKey === undefined) delete process.env.MCP_SERVER_API_KEY
      else process.env.MCP_SERVER_API_KEY = prevKey
    }
  })
})
