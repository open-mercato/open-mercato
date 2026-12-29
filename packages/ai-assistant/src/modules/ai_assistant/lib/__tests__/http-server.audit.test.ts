jest.mock('@open-mercato/shared/lib/logger', () => {
  const mocked = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    child: jest.fn(),
  }
  mocked.child.mockImplementation(() => mocked)
  return { createLogger: () => mocked }
})

import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { z } from 'zod'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { Tenant } from '@open-mercato/core/modules/directory/data/entities'
import { ApiKey } from '@open-mercato/core/modules/api_keys/data/entities'
import { ApiKeyVerificationRateLimitError } from '@open-mercato/shared/lib/auth/apiKeyVerificationRateLimit'
import { createMcpHttpRequestHandler } from '../http-server'
import { DEFAULT_MCP_EXPOSURE_CONFIG, type McpExposureConfig } from '../mcp-exposure'
import {
  MCP_AUDIT_RESOURCE_KIND,
  MCP_TRANSPORT_AUTH_AUDIT_ACCESS_TYPE,
  MCP_TRANSPORT_AUTH_AUDIT_RESOURCE_KIND,
  resetTransportAuthRejectionLogStateForTests,
  type McpAuditAccessLogInput,
} from '../mcp-audit'
import { buildAgentToolOutputSchema } from '../agent-tool'
import type { McpToolExecutionObserver, McpToolExecutionObserverContext } from '../mcp-tool-execution-observer'
import type { AiToolDefinition, McpServerConfig, McpToolDefinition, ToolExecutionResult } from '../types'

const loggerMock = jest
  .requireMock('@open-mercato/shared/lib/logger')
  .createLogger('test') as Record<'debug' | 'info' | 'warn' | 'error', jest.Mock>

const mockRegisteredTools = new Map<string, McpToolDefinition>()
const mockFindApiKeyBySecret = jest.fn()
const mockLookupSessionApiKey = jest.fn()
const mockIsStaffTenantActive = jest.fn()
const mockExecuteTool = jest.fn<Promise<ToolExecutionResult>, [string, unknown, unknown, unknown?]>()

jest.mock('../tool-registry', () => ({
  getToolRegistry: () => ({
    getTools: () => new Map(mockRegisteredTools),
    listToolNames: () => Array.from(mockRegisteredTools.keys()),
  }),
}))
jest.mock('../tool-executor', () => ({
  ...jest.requireActual('../tool-executor'),
  executeTool: (...args: [string, unknown, unknown, unknown?]) => mockExecuteTool(...args),
}))
jest.mock('../agent-registry', () => ({
  loadAgentRegistry: jest.fn(async () => undefined),
  getAgent: (agentId: string) => (agentId === 'customers.summary_agent' ? { id: agentId } : undefined),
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
  isStaffTenantActive: (...args: unknown[]) => mockIsStaffTenantActive(...args),
}))

const originalDelegationKey = process.env.MCP_SERVER_API_KEY

type AclFixture = { features: string[]; isSuperAdmin: boolean }

const SERVER_KEY_ID = 'server-key'
const SESSION_KEY_ID = 'session-key'
const SERVER_SECRET = 'omk_server_secret'
const SESSION_TOKEN = 'sess_valid'
const SECRET_ARG_VALUE = 'very-secret-customer-name'

const aclBySubject = new Map<string, AclFixture>()
const accessLogEntries: McpAuditAccessLogInput[] = []
let sessionEntityManager: object = {}
let toolExecutionObserver: McpToolExecutionObserver | null = null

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
  const accessLogService = {
    log: jest.fn(async (input: McpAuditAccessLogInput) => {
      accessLogEntries.push(input)
    }),
  }
  return {
    resolve: (key: string) => {
      if (key === 'em') return sessionEntityManager
      if (key === 'rbacService') return rbacService
      if (key === 'accessLogService') return accessLogService
      if (key === 'mcpToolExecutionObserver' && toolExecutionObserver) return toolExecutionObserver
      return {}
    },
  }
}

const serverConfig: McpServerConfig = { name: 'test-mcp', version: '0.0.0' }

let activeServer: Server | null = null

async function startHandler(exposureOverrides: Partial<McpExposureConfig> = {}): Promise<string> {
  const handler = createMcpHttpRequestHandler({
    config: serverConfig,
    container: makeContainer() as unknown as Parameters<typeof createMcpHttpRequestHandler>[0]['container'],
    exposureConfig: { ...DEFAULT_MCP_EXPOSURE_CONFIG, ...exposureOverrides },
  })
  activeServer = createServer(handler)
  await new Promise<void>((resolve) => activeServer?.listen(0, '127.0.0.1', resolve))
  const address = activeServer.address() as AddressInfo
  return `http://127.0.0.1:${address.port}`
}

type CallToolBody = {
  result?: {
    content?: Array<{ type: string; text: string }>
    structuredContent?: Record<string, unknown>
    isError?: boolean
    _meta?: { correlationId?: string }
  }
}

async function callTool(
  baseUrl: string,
  name: string,
  toolArgs: Record<string, unknown>,
  extraHeaders: Record<string, string> = {},
): Promise<CallToolBody> {
  const response = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'x-api-key': SERVER_SECRET,
      ...extraHeaders,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: toolArgs } }),
  })
  return (await response.json()) as CallToolBody
}

describe('MCP HTTP server — tools/call audit', () => {
  beforeEach(() => {
    process.env.MCP_SERVER_API_KEY = SERVER_SECRET
    mockRegisteredTools.clear()
    aclBySubject.clear()
    accessLogEntries.length = 0
    mockFindApiKeyBySecret.mockReset()
    mockLookupSessionApiKey.mockReset()
    mockIsStaffTenantActive.mockReset()
    mockIsStaffTenantActive.mockResolvedValue(true)
    mockExecuteTool.mockReset()
    loggerMock.warn.mockClear()
    resetTransportAuthRejectionLogStateForTests()
    toolExecutionObserver = null
    sessionEntityManager = { find: jest.fn(async () => []) }

    registerTool({ name: 'customers.list_people', requiredFeatures: ['customers.people.view'] })
    registerTool({ name: 'customers.update_person', requiredFeatures: ['customers.people.manage'], isMutation: true })

    mockFindApiKeyBySecret.mockImplementation(async (_em: unknown, secret: string) =>
      secret === SERVER_SECRET
        ? {
            id: SERVER_KEY_ID,
            tenantId: 'tenant-1',
            organizationId: 'org-1',
            createdBy: 'user-1',
            sessionUserId: null,
            keyPrefix: 'omk_serv',
          }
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

  it('rejects Code Mode execution in implicit direct mode before dispatch', async () => {
    registerTool({
      name: 'execute',
      isMutation: true,
      mcp: { approvalMode: 'refuse', explicitDirectOnly: true },
    })
    const baseUrl = await startHandler()
    const result = await callTool(baseUrl, 'execute', {}, { 'x-om-session-token': SESSION_TOKEN })

    expect(result.result?.isError).toBe(true)
    expect(mockExecuteTool).not.toHaveBeenCalled()
    expect(accessLogEntries).toHaveLength(1)
    expect(accessLogEntries[0]).toMatchObject({
      resourceId: 'execute',
      context: { principal: 'session', outcome: 'denied', errorCode: 'NOT_FOUND' },
    })
  })

  it('writes one ok row with the header correlation id and echoes it in _meta', async () => {
    aclBySubject.set(`api_key:${SESSION_KEY_ID}`, { features: ['customers.people.view'], isSuperAdmin: false })
    mockExecuteTool.mockResolvedValue({ success: true, result: { items: [] } })
    const baseUrl = await startHandler()

    const body = await callTool(
      baseUrl,
      'customers.list_people',
      { id: SECRET_ARG_VALUE, _sessionToken: SESSION_TOKEN },
      { 'x-correlation-id': 'corr-http-1', 'x-om-session-token': SESSION_TOKEN },
    )

    expect(body.result?.isError).toBeUndefined()
    expect(body.result?.content?.[0]?.text).toBe(JSON.stringify({ items: [] }, null, 2))
    expect(body.result?._meta).toEqual({ correlationId: 'corr-http-1' })
    expect(accessLogEntries).toHaveLength(1)
    const [entry] = accessLogEntries
    expect(entry).toMatchObject({
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      actorUserId: 'user-2',
      resourceKind: MCP_AUDIT_RESOURCE_KIND,
      resourceId: 'customers.list_people',
      context: {
        channel: 'mcp',
        mcpServer: 'http',
        apiKeyId: SERVER_KEY_ID,
        sessionKeyId: SESSION_KEY_ID,
        principal: 'session',
        outcome: 'ok',
        errorCode: null,
        isMutation: false,
        correlationId: 'corr-http-1',
        argKeys: ['id'],
      },
    })
    expect(typeof entry.context.durationMs).toBe('number')
    expect(JSON.stringify(entry)).not.toContain(SECRET_ARG_VALUE)
  })

  it('aborts the tool execution signal when the HTTP client disconnects', async () => {
    aclBySubject.set(`api_key:${SESSION_KEY_ID}`, { features: ['customers.people.view'], isSuperAdmin: false })
    let toolSignal: AbortSignal | undefined
    let markStarted: () => void = () => undefined
    const started = new Promise<void>((resolve) => {
      markStarted = resolve
    })
    mockExecuteTool.mockImplementation(async (_name: string, _args: unknown, context: unknown) => {
      toolSignal = (context as { abortSignal?: AbortSignal }).abortSignal
      markStarted()
      await new Promise<void>((resolve) => {
        if (!toolSignal || toolSignal.aborted) return resolve()
        toolSignal.addEventListener('abort', () => resolve(), { once: true })
      })
      return { success: false, error: 'cancelled' }
    })
    const baseUrl = await startHandler()
    const client = new AbortController()
    const request = fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'x-api-key': SERVER_SECRET,
        'x-om-session-token': SESSION_TOKEN,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'customers.list_people', arguments: { _sessionToken: SESSION_TOKEN } },
      }),
      signal: client.signal,
    }).catch(() => null)

    await started
    expect(toolSignal).toBeInstanceOf(AbortSignal)
    expect(toolSignal?.aborted).toBe(false)
    client.abort()
    await request
    await new Promise<void>((resolve) => {
      if (toolSignal?.aborted) return resolve()
      toolSignal?.addEventListener('abort', () => resolve(), { once: true })
    })
    expect(toolSignal?.aborted).toBe(true)
  })

  it('returns a pending_approval structured result and audits the pending action id', async () => {
    const pendingResult = {
      status: 'pending_approval',
      pendingActionId: 'pa-1',
      expiresAt: '2026-10-23T00:00:00.000Z',
      approvalPath: '/backend/config/ai-assistant/pending-actions/pa-1',
      summary: { toolName: 'customers.update_person', targetEntityType: null, targetRecordId: null, recordCount: 1 },
    }
    aclBySubject.set(`api_key:${SESSION_KEY_ID}`, { features: ['customers.people.manage'], isSuperAdmin: false })
    mockExecuteTool.mockResolvedValue({
      success: true,
      pendingApproval: { pendingActionId: 'pa-1', expiresAt: '2026-10-23T00:00:00.000Z' },
      result: pendingResult,
    })
    const baseUrl = await startHandler()

    const body = await callTool(
      baseUrl,
      'customers.update_person',
      { id: 'p-1', _sessionToken: SESSION_TOKEN },
      { 'x-correlation-id': 'corr-http-pa', 'x-om-session-token': SESSION_TOKEN },
    )

    expect(body.result?.isError).toBe(false)
    expect(body.result?.structuredContent).toEqual(pendingResult)
    expect(JSON.parse(body.result?.content?.[0]?.text ?? '{}')).toEqual(pendingResult)
    expect(body.result?._meta).toEqual({ correlationId: 'corr-http-pa' })
    expect(mockExecuteTool.mock.calls[0][3]).toMatchObject({
      requester: { userId: 'user-2', apiKeyId: 'session-key' },
      correlationId: 'corr-http-pa',
    })
    expect(accessLogEntries).toHaveLength(1)
    expect(accessLogEntries[0].context).toMatchObject({
      outcome: 'pending_approval',
      errorCode: null,
      pendingActionIds: ['pa-1'],
      correlationId: 'corr-http-pa',
    })
  })

  it('records the session principal and drops the session token from argKeys', async () => {
    mockExecuteTool.mockResolvedValue({ success: false, error: 'bad input', errorCode: 'VALIDATION_ERROR' })
    registerTool({ name: 'catalog.list_products', requiredFeatures: ['catalog.products.view'] })
    const baseUrl = await startHandler()

    const body = await callTool(
      baseUrl,
      'catalog.list_products',
      { id: SECRET_ARG_VALUE, _sessionToken: SESSION_TOKEN },
      { 'x-om-session-token': SESSION_TOKEN },
    )

    expect(body.result?.isError).toBe(true)
    expect(JSON.parse(body.result?.content?.[0]?.text ?? '{}')).toEqual({ error: 'bad input', code: 'VALIDATION_ERROR' })
    const correlationId = body.result?._meta?.correlationId
    expect(correlationId).toEqual(expect.any(String))
    expect(accessLogEntries).toHaveLength(1)
    expect(accessLogEntries[0]).toMatchObject({
      actorUserId: 'user-2',
      context: {
        principal: 'session',
        sessionKeyId: SESSION_KEY_ID,
        apiKeyId: SERVER_KEY_ID,
        outcome: 'invalid_input',
        errorCode: 'VALIDATION_ERROR',
        correlationId,
        argKeys: ['id'],
      },
    })
    expect(JSON.stringify(accessLogEntries[0])).not.toContain(SESSION_TOKEN)
  })

  it('wraps tool execution in the registered observer with the session id', async () => {
    const observedContexts: McpToolExecutionObserverContext[] = []
    toolExecutionObserver = {
      wrap: async (ctx, fn) => {
        observedContexts.push(ctx)
        return fn()
      },
    }
    mockExecuteTool.mockResolvedValue({ success: true, result: { items: [] } })
    registerTool({ name: 'catalog.list_products', requiredFeatures: ['catalog.products.view'] })
    const baseUrl = await startHandler()

    const body = await callTool(
      baseUrl,
      'catalog.list_products',
      { _sessionToken: SESSION_TOKEN },
      { 'x-om-session-token': SESSION_TOKEN, 'x-correlation-id': 'corr-observer' },
    )

    expect(body.result?.isError).toBeUndefined()
    expect(mockExecuteTool).toHaveBeenCalledTimes(1)
    expect(observedContexts).toEqual([
      {
        sessionId: 'session_session-key',
        toolName: 'catalog.list_products',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        correlationId: 'corr-observer',
      },
    ])
  })

  it('still executes the tool once when the observer throws', async () => {
    aclBySubject.set(`api_key:${SESSION_KEY_ID}`, { features: ['customers.people.view'], isSuperAdmin: false })
    toolExecutionObserver = {
      wrap: async () => {
        throw new Error('observer unavailable')
      },
    }
    mockExecuteTool.mockResolvedValue({ success: true, result: { items: [] } })
    const baseUrl = await startHandler()

    const body = await callTool(
      baseUrl,
      'customers.list_people',
      { _sessionToken: SESSION_TOKEN },
      { 'x-om-session-token': SESSION_TOKEN },
    )

    expect(body.result?.isError).toBeUndefined()
    expect(mockExecuteTool).toHaveBeenCalledTimes(1)
    expect(accessLogEntries[0].context).toMatchObject({ outcome: 'ok' })
  })

  it('queues session-principal mutations for the session user without the server api key id', async () => {
    aclBySubject.set(`api_key:${SESSION_KEY_ID}`, { features: ['customers.*'], isSuperAdmin: false })
    mockExecuteTool.mockResolvedValue({
      success: true,
      pendingApproval: { pendingActionId: 'pa-session', expiresAt: '2026-10-23T00:00:00.000Z' },
      result: { status: 'pending_approval', pendingActionId: 'pa-session' },
    })
    const baseUrl = await startHandler()

    await callTool(baseUrl, 'customers.update_person', { id: 'p-1', _sessionToken: SESSION_TOKEN })

    expect(mockExecuteTool).toHaveBeenCalledTimes(1)
    expect(mockExecuteTool.mock.calls[0][3]).toMatchObject({
      requester: { userId: 'user-2', apiKeyId: 'session-key' },
    })
    expect(accessLogEntries[0].context).toMatchObject({
      principal: 'session',
      sessionKeyId: SESSION_KEY_ID,
      apiKeyId: SERVER_KEY_ID,
      pendingActionIds: ['pa-session'],
    })
  })

  it('records denied for the per-call ACL rejection without executing the tool', async () => {
    const baseUrl = await startHandler()

    const body = await callTool(baseUrl, 'customers.update_person', { id: 'p-1', _sessionToken: SESSION_TOKEN })

    expect(body.result?.isError).toBe(true)
    expect(JSON.parse(body.result?.content?.[0]?.text ?? '{}').code).toBe('UNAUTHORIZED')
    expect(mockExecuteTool).not.toHaveBeenCalled()
    expect(accessLogEntries).toHaveLength(1)
    expect(accessLogEntries[0].context).toMatchObject({
      outcome: 'denied',
      errorCode: 'UNAUTHORIZED',
      isMutation: true,
      principal: 'session',
      correlationId: body.result?._meta?.correlationId,
    })
  })

  it.each([
    ['deactivated owner', { isConfirmed: false }],
    ['deleted owner', { deletedAt: new Date() }],
    ['owner moved organization', { organizationId: 'org-2' }],
    ['owner moved tenant', { tenantId: 'tenant-2' }],
  ])('rejects a %s through the real session-secret recovery helper', async (_label, changes) => {
    const previousEncryption = process.env.TENANT_DATA_ENCRYPTION
    process.env.TENANT_DATA_ENCRYPTION = 'no'
    const owner = { id: 'user-2', tenantId: 'tenant-1', organizationId: 'org-1', isConfirmed: true, deletedAt: null }
    const sessionKey = {
      id: SESSION_KEY_ID, tenantId: 'tenant-1', organizationId: 'org-1', sessionUserId: owner.id,
      sessionSecretEncrypted: 'omk_session_secret', deletedAt: null,
    }
    sessionEntityManager = {
      findOne: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
        if (entity === ApiKey) return sessionKey
        const record: Record<string, unknown> | null = entity === User ? owner
          : entity === Tenant ? { id: 'tenant-1', isActive: true, deletedAt: null } : null
        return record && Object.entries(where).every(([field, value]) => record[field] === value) ? record : null
      }),
    }
    const actual = jest.requireActual<typeof import('@open-mercato/core/modules/api_keys/services/apiKeyService')>(
      '@open-mercato/core/modules/api_keys/services/apiKeyService',
    )
    mockLookupSessionApiKey.mockImplementation(actual.lookupSessionApiKeyWithSecret)
    aclBySubject.set(`api_key:${SESSION_KEY_ID}`, { features: ['customers.*'], isSuperAdmin: false })
    mockExecuteTool.mockResolvedValue({ success: true, result: { items: [] } })
    try {
      const baseUrl = await startHandler()
      const active = await callTool(baseUrl, 'customers.list_people', { _sessionToken: SESSION_TOKEN })
      expect(active.result?.isError).toBeUndefined()
      expect(mockExecuteTool).toHaveBeenCalledTimes(1)
      mockExecuteTool.mockClear()
      Object.assign(owner, changes)
      const denied = await callTool(baseUrl, 'customers.list_people', { _sessionToken: SESSION_TOKEN })
      expect(denied.result?.isError).toBe(true)
      expect(denied.result?.content?.[0]?.text).toContain('SESSION_EXPIRED')
      expect(mockExecuteTool).not.toHaveBeenCalled()
    } finally {
      if (previousEncryption === undefined) delete process.env.TENANT_DATA_ENCRYPTION
      else process.env.TENANT_DATA_ENCRYPTION = previousEncryption
    }
  })

  it('records denied for an expired session token', async () => {
    const baseUrl = await startHandler()

    const body = await callTool(baseUrl, 'customers.list_people', { _sessionToken: 'sess_expired' })

    expect(JSON.parse(body.result?.content?.[0]?.text ?? '{}').code).toBe('SESSION_EXPIRED')
    expect(body.result?._meta?.correlationId).toEqual(expect.any(String))
    expect(accessLogEntries).toHaveLength(1)
    expect(accessLogEntries[0].context).toMatchObject({
      outcome: 'denied',
      errorCode: 'SESSION_EXPIRED',
      principal: 'api_key',
    })
  })

  it('records an error, not a denial, when encryption is unavailable for the session', async () => {
    mockLookupSessionApiKey.mockResolvedValue({ status: 'unavailable', reason: 'key-unavailable' })
    const baseUrl = await startHandler()

    const body = await callTool(baseUrl, 'customers.list_people', { _sessionToken: SESSION_TOKEN })

    expect(JSON.parse(body.result?.content?.[0]?.text ?? '{}').code).toBe('ENCRYPTION_UNAVAILABLE')
    expect(mockExecuteTool).not.toHaveBeenCalled()
    expect(accessLogEntries).toHaveLength(1)
    expect(accessLogEntries[0].context).toMatchObject({
      outcome: 'error',
      errorCode: 'ENCRYPTION_UNAVAILABLE',
      principal: 'api_key',
    })
  })

  describe('agent tools', () => {
    beforeEach(() => {
      registerTool({
        name: 'customers.summary_agent.run',
        requiredFeatures: ['customers.people.view'],
        agentRef: { agentId: 'customers.summary_agent', engine: 'ai-assistant' },
        mcp: { outputSchema: buildAgentToolOutputSchema(z.object({ summary: z.string() })) },
      })
    })

    it('returns structuredContent with the run ids and records them in the audit row', async () => {
      aclBySubject.set(`api_key:${SESSION_KEY_ID}`, { features: ['customers.people.view'], isSuperAdmin: false })
      const payload = { result: { summary: 'ok' }, agentId: 'customers.summary_agent', runId: 'run-1', agentRunId: null }
      mockExecuteTool.mockResolvedValue({ success: true, result: payload })
      const baseUrl = await startHandler()

      const body = await callTool(
        baseUrl,
        'customers.summary_agent.run',
        { id: SECRET_ARG_VALUE, _sessionToken: SESSION_TOKEN },
        { 'x-correlation-id': 'corr-agent', 'x-om-session-token': SESSION_TOKEN },
      )

      expect(body.result?.isError).toBeUndefined()
      expect(body.result?.structuredContent).toEqual(payload)
      expect(JSON.parse(body.result?.content?.[0]?.text ?? '{}')).toEqual(payload)
      expect(body.result?._meta).toEqual({ correlationId: 'corr-agent' })
      expect(accessLogEntries).toHaveLength(1)
      expect(accessLogEntries[0].context).toMatchObject({
        outcome: 'ok',
        agentId: 'customers.summary_agent',
        aiAgentRunId: 'run-1',
        agentRunId: null,
        correlationId: 'corr-agent',
        argKeys: ['id'],
      })
      expect(JSON.stringify(accessLogEntries[0])).not.toContain(SECRET_ARG_VALUE)
    })

    it('surfaces AGENT_DISPATCHER_UNAVAILABLE as an error result with the code', async () => {
      aclBySubject.set(`api_key:${SESSION_KEY_ID}`, { features: ['customers.people.view'], isSuperAdmin: false })
      mockExecuteTool.mockResolvedValue({
        success: false,
        error: 'Tool "customers.summary_agent.run" cannot run: its agent is not available',
        errorCode: 'AGENT_DISPATCHER_UNAVAILABLE',
      })
      const baseUrl = await startHandler()

      const body = await callTool(
        baseUrl,
        'customers.summary_agent.run',
        { _sessionToken: SESSION_TOKEN },
        { 'x-om-session-token': SESSION_TOKEN },
      )

      expect(body.result?.isError).toBe(true)
      expect(body.result?.structuredContent).toBeUndefined()
      expect(JSON.parse(body.result?.content?.[0]?.text ?? '{}').code).toBe('AGENT_DISPATCHER_UNAVAILABLE')
      expect(accessLogEntries[0].context).toMatchObject({
        outcome: 'dispatcher_unavailable',
        errorCode: 'AGENT_DISPATCHER_UNAVAILABLE',
        agentId: 'customers.summary_agent',
        aiAgentRunId: null,
        agentRunId: null,
      })
    })

    it('leaves non-agent tool rows without agent ids', async () => {
      aclBySubject.set(`api_key:${SESSION_KEY_ID}`, { features: ['customers.people.view'], isSuperAdmin: false })
      mockExecuteTool.mockResolvedValue({ success: true, result: { items: [] } })
      const baseUrl = await startHandler()

      const body = await callTool(
        baseUrl,
        'customers.list_people',
        { _sessionToken: SESSION_TOKEN },
        { 'x-om-session-token': SESSION_TOKEN },
      )

      expect(body.result?.isError).toBeUndefined()
      expect(body.result?.structuredContent).toBeUndefined()
      expect(accessLogEntries[0].context).toMatchObject({ agentId: null, aiAgentRunId: null, agentRunId: null })
    })
  })

  it('records error when the tool throws and replaces an invalid correlation header', async () => {
    aclBySubject.set(`api_key:${SESSION_KEY_ID}`, { features: ['customers.people.view'], isSuperAdmin: false })
    mockExecuteTool.mockRejectedValue(new Error('boom'))
    const baseUrl = await startHandler()

    const body = await callTool(
      baseUrl,
      'customers.list_people',
      { _sessionToken: SESSION_TOKEN },
      { 'x-correlation-id': 'bad id with spaces', 'x-om-session-token': SESSION_TOKEN },
    )

    expect(JSON.parse(body.result?.content?.[0]?.text ?? '{}')).toEqual({ error: 'boom', code: 'EXCEPTION' })
    const correlationId = body.result?._meta?.correlationId
    expect(correlationId).not.toBe('bad id with spaces')
    expect(correlationId).toMatch(/^[0-9a-f-]{36}$/)
    expect(accessLogEntries).toHaveLength(1)
    expect(accessLogEntries[0].context).toMatchObject({ outcome: 'error', errorCode: 'EXCEPTION', correlationId })
  })

  describe('calls the SDK refuses before the tool handler runs', () => {
    it('records denied NOT_FOUND for an unknown tool with the request correlation id', async () => {
      const baseUrl = await startHandler()

      const body = await callTool(baseUrl, 'does.not_exist', { id: SECRET_ARG_VALUE }, { 'x-correlation-id': 'corr-unknown' })

      expect(body.result?.isError).toBe(true)
      expect(body.result?.content?.[0]?.text).toContain('Tool does.not_exist not found')
      expect(body.result?._meta).toEqual({ correlationId: 'corr-unknown' })
      expect(mockExecuteTool).not.toHaveBeenCalled()
      expect(accessLogEntries).toHaveLength(1)
      expect(accessLogEntries[0]).toMatchObject({
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        actorUserId: 'user-1',
        resourceKind: MCP_AUDIT_RESOURCE_KIND,
        resourceId: 'does.not_exist',
        context: {
          channel: 'mcp',
          mcpServer: 'http',
          apiKeyId: SERVER_KEY_ID,
          sessionKeyId: null,
          principal: 'api_key',
          outcome: 'denied',
          errorCode: 'NOT_FOUND',
          isMutation: false,
          correlationId: 'corr-unknown',
          argKeys: ['id'],
        },
      })
      expect(JSON.stringify(accessLogEntries[0])).not.toContain(SECRET_ARG_VALUE)
    })

    it('records denied NOT_FOUND for a tool hidden by the caller ACL, with the same response as an unknown tool', async () => {
      registerTool({ name: 'catalog.update_product', requiredFeatures: ['catalog.products.manage'], isMutation: true })
      const baseUrl = await startHandler()

      const hidden = await callTool(baseUrl, 'catalog.update_product', { id: 'p-1' })
      const unknown = await callTool(baseUrl, 'catalog.no_such_tool', { id: 'p-1' })

      expect(hidden.result?.content?.[0]?.text).toBe(
        unknown.result?.content?.[0]?.text?.replace('catalog.no_such_tool', 'catalog.update_product'),
      )
      expect(mockExecuteTool).not.toHaveBeenCalled()
      expect(accessLogEntries).toHaveLength(2)
      expect(accessLogEntries[0]).toMatchObject({
        resourceId: 'catalog.update_product',
        context: { outcome: 'denied', errorCode: 'NOT_FOUND', isMutation: true, principal: 'api_key' },
      })
    })

    it('records denied NOT_FOUND for a mutation tool hidden by the deny mutation mode', async () => {
      const baseUrl = await startHandler({ mutationMode: 'deny' })

      const body = await callTool(baseUrl, 'customers.update_person', { id: 'p-1' })

      expect(body.result?.isError).toBe(true)
      expect(mockExecuteTool).not.toHaveBeenCalled()
      expect(accessLogEntries).toHaveLength(1)
      expect(accessLogEntries[0].context).toMatchObject({ outcome: 'denied', errorCode: 'NOT_FOUND', isMutation: true })
    })

    it('records invalid_input for arguments rejected by the input schema', async () => {
      registerTool({
        name: 'customers.get_person',
        requiredFeatures: ['customers.people.view'],
        inputSchema: z.object({ id: z.string() }),
      })
      const baseUrl = await startHandler()

      const body = await callTool(baseUrl, 'customers.get_person', { id: 42 }, { 'x-correlation-id': 'corr-invalid' })

      expect(body.result?.isError).toBe(true)
      expect(body.result?.content?.[0]?.text).toContain('Input validation error')
      expect(body.result?._meta).toEqual({ correlationId: 'corr-invalid' })
      expect(mockExecuteTool).not.toHaveBeenCalled()
      expect(accessLogEntries).toHaveLength(1)
      expect(accessLogEntries[0]).toMatchObject({
        resourceId: 'customers.get_person',
        context: { outcome: 'invalid_input', errorCode: 'VALIDATION_ERROR', principal: 'api_key', argKeys: ['id'] },
      })
    })

    it('never resolves or records an unverified _sessionToken argument on a refused call', async () => {
      const baseUrl = await startHandler()

      await callTool(baseUrl, 'does.not_exist', { _sessionToken: SESSION_TOKEN })

      expect(mockLookupSessionApiKey).not.toHaveBeenCalled()
      expect(accessLogEntries).toHaveLength(1)
      expect(accessLogEntries[0]).toMatchObject({
        actorUserId: 'user-1',
        context: { principal: 'api_key', sessionKeyId: null, argKeys: [] },
      })
      expect(JSON.stringify(accessLogEntries[0])).not.toContain(SESSION_TOKEN)
    })

    it('attributes a refused call to the verified session header principal and its scope', async () => {
      mockLookupSessionApiKey.mockImplementation(async (_em: unknown, token: string) =>
        token === SESSION_TOKEN
          ? {
              status: 'ok',
              key: { id: SESSION_KEY_ID, tenantId: 'tenant-1', organizationId: 'org-2', sessionUserId: 'user-2' },
              secret: 'omk_session_secret',
            }
          : { status: 'rejected' },
      )
      const baseUrl = await startHandler()

      await callTool(baseUrl, 'customers.list_people', {}, { 'x-om-session-token': SESSION_TOKEN })

      expect(mockExecuteTool).not.toHaveBeenCalled()
      expect(accessLogEntries).toHaveLength(1)
      expect(accessLogEntries[0]).toMatchObject({
        tenantId: 'tenant-1',
        organizationId: 'org-2',
        actorUserId: 'user-2',
        resourceId: 'customers.list_people',
        context: { principal: 'session', sessionKeyId: SESSION_KEY_ID, apiKeyId: SERVER_KEY_ID, outcome: 'denied', errorCode: 'NOT_FOUND' },
      })
    })

    it('bounds a caller-supplied tool name in the audit row', async () => {
      const baseUrl = await startHandler()

      await callTool(baseUrl, `x${'a'.repeat(5000)}`, {})

      expect(accessLogEntries).toHaveLength(1)
      expect(accessLogEntries[0].resourceId).toHaveLength(128)
    })

    it('writes exactly one row for a call the tool handler handled', async () => {
      aclBySubject.set(`api_key:${SESSION_KEY_ID}`, { features: ['customers.people.view'], isSuperAdmin: false })
      mockExecuteTool.mockResolvedValue({ success: false, error: 'bad input', errorCode: 'VALIDATION_ERROR' })
      const baseUrl = await startHandler()

      await callTool(
        baseUrl,
        'customers.list_people',
        { id: 'p-1', _sessionToken: SESSION_TOKEN },
        { 'x-om-session-token': SESSION_TOKEN },
      )

      expect(accessLogEntries).toHaveLength(1)
      expect(accessLogEntries[0].context).toMatchObject({ outcome: 'invalid_input', errorCode: 'VALIDATION_ERROR' })
    })
  })

  describe('transport-level authentication failures', () => {
    it('logs a warn line without writing an audit row when x-api-key is missing', async () => {
      const baseUrl = await startHandler()
      const response = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'x-correlation-id': 'corr-missing-key',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      })

      expect(response.status).toBe(401)
      expect(await response.json()).toEqual({ error: 'API key required (x-api-key header)' })
      expect(accessLogEntries).toHaveLength(0)
      expect(loggerMock.warn).toHaveBeenCalledTimes(1)
      expect(loggerMock.warn).toHaveBeenCalledWith(
        'MCP transport authentication rejected',
        expect.objectContaining({
          reason: 'api_key_missing',
          mcpServer: 'http',
          keyPrefix: null,
          correlationId: 'corr-missing-key',
          suppressedCount: 0,
        }),
      )
    })

    it('logs a warn line with a safe key prefix for a well-formed invalid API key and never logs the secret body', async () => {
      const badSecret = `omk_deadbeef.${'ab'.repeat(24)}`
      const baseUrl = await startHandler()
      const response = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'x-api-key': badSecret,
          'x-correlation-id': 'corr-bad-key',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      })

      expect(response.status).toBe(401)
      expect(await response.json()).toEqual({ error: 'Invalid or expired API key' })
      expect(accessLogEntries).toHaveLength(0)
      expect(loggerMock.warn).toHaveBeenCalledTimes(1)
      expect(loggerMock.warn).toHaveBeenCalledWith(
        'MCP transport authentication rejected',
        expect.objectContaining({
          reason: 'invalid_or_expired',
          mcpServer: 'http',
          keyPrefix: 'omk_deadbeef',
          correlationId: 'corr-bad-key',
          suppressedCount: 0,
        }),
      )
      expect(JSON.stringify(loggerMock.warn.mock.calls)).not.toContain(badSecret.slice(13))
    })

    it('omits keyPrefix when an invalid API key is malformed', async () => {
      const malformedSecret = 'omk_deadbeef.malformed'
      const baseUrl = await startHandler()
      const response = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'x-api-key': malformedSecret,
          'x-correlation-id': 'corr-malformed-key',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      })

      expect(response.status).toBe(401)
      expect(accessLogEntries).toHaveLength(0)
      expect(loggerMock.warn).toHaveBeenCalledWith(
        'MCP transport authentication rejected',
        expect.objectContaining({
          reason: 'invalid_or_expired',
          keyPrefix: null,
          correlationId: 'corr-malformed-key',
        }),
      )
      expect(JSON.stringify(loggerMock.warn.mock.calls)).not.toContain(malformedSecret)
    })

    it('keeps the 429 response unchanged and emits a warn line when API key verification is throttled', async () => {
      mockFindApiKeyBySecret.mockRejectedValueOnce(new ApiKeyVerificationRateLimitError(2500))
      const baseUrl = await startHandler()
      const response = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'x-api-key': `omk_0123abcd.${'cd'.repeat(24)}`,
          'x-correlation-id': 'corr-throttled',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      })

      expect(response.status).toBe(429)
      expect(response.headers.get('retry-after')).toBe('3')
      expect(response.headers.get('x-om-api-key-verification-throttled')).toBe('1')
      expect(accessLogEntries).toHaveLength(0)
      expect(loggerMock.warn).toHaveBeenCalledTimes(1)
      expect(loggerMock.warn).toHaveBeenCalledWith(
        'MCP transport authentication rejected',
        expect.objectContaining({
          reason: 'throttled',
          mcpServer: 'http',
          keyPrefix: 'omk_0123abcd',
          correlationId: 'corr-throttled',
        }),
      )
      expect(JSON.stringify(loggerMock.warn.mock.calls)).not.toContain('cd'.repeat(24))
    })

    it('records a rate-limited tenant-scoped access-log row when the verified API key belongs to an inactive tenant', async () => {
      mockIsStaffTenantActive.mockResolvedValue(false)
      const baseUrl = await startHandler()

      const first = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'x-api-key': SERVER_SECRET,
          'x-correlation-id': 'corr-tenant-inactive-1',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      })
      const second = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'x-api-key': SERVER_SECRET,
          'x-correlation-id': 'corr-tenant-inactive-2',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
      })

      expect(first.status).toBe(401)
      expect(await first.json()).toEqual({ error: 'Invalid or expired API key' })
      expect(second.status).toBe(401)
      expect(await second.json()).toEqual({ error: 'Invalid or expired API key' })
      expect(accessLogEntries).toHaveLength(1)
      expect(accessLogEntries[0]).toEqual({
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        actorUserId: 'user-1',
        resourceKind: MCP_TRANSPORT_AUTH_AUDIT_RESOURCE_KIND,
        resourceId: SERVER_KEY_ID,
        accessType: MCP_TRANSPORT_AUTH_AUDIT_ACCESS_TYPE,
        context: {
          channel: 'mcp',
          mcpServer: 'http',
          apiKeyId: SERVER_KEY_ID,
          principal: 'api_key',
          outcome: 'denied',
          reason: 'tenant_inactive',
          correlationId: 'corr-tenant-inactive-1',
          suppressedCount: 0,
        },
      })
      expect(loggerMock.warn).not.toHaveBeenCalled()
      expect(JSON.stringify(accessLogEntries[0])).not.toContain(SERVER_SECRET)
    })

    it('records one tenant-scoped access-log row without the token when x-om-session-token is invalid', async () => {
      const invalidSessionToken = 'sess_invalid_header_token_secret'
      const baseUrl = await startHandler()
      const response = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'x-api-key': SERVER_SECRET,
          'x-om-session-token': invalidSessionToken,
          'x-correlation-id': 'corr-bad-session-header',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      })

      expect(response.status).toBe(401)
      expect(await response.json()).toEqual({ error: 'Invalid or expired session token' })
      expect(accessLogEntries).toHaveLength(1)
      expect(accessLogEntries[0]).toEqual({
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        actorUserId: 'user-1',
        resourceKind: MCP_TRANSPORT_AUTH_AUDIT_RESOURCE_KIND,
        resourceId: SERVER_KEY_ID,
        accessType: MCP_TRANSPORT_AUTH_AUDIT_ACCESS_TYPE,
        context: {
          channel: 'mcp',
          mcpServer: 'http',
          apiKeyId: SERVER_KEY_ID,
          principal: 'api_key',
          outcome: 'denied',
          reason: 'session_token_invalid',
          correlationId: 'corr-bad-session-header',
          suppressedCount: 0,
        },
      })
      expect(JSON.stringify(accessLogEntries[0])).not.toContain(invalidSessionToken)
    })
  })

  describe('per-tool DB policy enforcement & live revocation', () => {
    it('passes direct + explicitDirectMode when overridden to direct, then refuses immediately on live DB revocation to deny', async () => {
      aclBySubject.set(`api_key:${SESSION_KEY_ID}`, {
        features: ['customers.*'],
        isSuperAdmin: false,
      })
      let currentMode: 'direct' | 'deny' = 'direct'
      sessionEntityManager = {
        find: jest.fn(async () => [
          {
            tenantId: 'tenant-1',
            organizationId: 'org-1',
            toolName: 'customers.update_person',
            mutationMode: currentMode,
            deletedAt: null,
          },
        ]),
        fork: jest.fn(function (this: unknown) {
          return this
        }),
      }
      const baseUrl = await startHandler()

      mockExecuteTool.mockResolvedValueOnce({ success: true, result: { updated: true } })
      const first = await callTool(baseUrl, 'customers.update_person', {
        id: 'p-1',
        _sessionToken: SESSION_TOKEN,
      })
      expect(first.result?.isError).toBeUndefined()
      expect(mockExecuteTool).toHaveBeenCalledTimes(1)
      expect(mockExecuteTool.mock.calls[0][3]).toMatchObject({
        channel: 'mcp',
        mutationMode: 'direct',
        explicitDirectMode: true,
      })

      // Revoke in DB without restarting server
      currentMode = 'deny'
      const second = await callTool(baseUrl, 'customers.update_person', {
        id: 'p-1',
        _sessionToken: SESSION_TOKEN,
      })
      expect(second.result?.isError).toBe(true)
      expect(mockExecuteTool).toHaveBeenCalledTimes(1)
    })

    it('re-evaluates per-tool policy against the _sessionToken principal org at tools/call time', async () => {
      // Transport key is in org-1 (approval); session token principal is in org-2 (deny)
      sessionEntityManager = {
        find: jest.fn(async (_entity: unknown, where: Record<string, unknown>) => {
          const branches = Array.isArray(where.$or) ? where.$or : [where]
          const asksOrg2 = branches.some((b: Record<string, unknown>) => b.organizationId === 'org-2')
          if (!asksOrg2) return []
          return [
            {
              tenantId: 'tenant-1',
              organizationId: 'org-2',
              toolName: 'customers.update_person',
              mutationMode: 'deny',
              deletedAt: null,
            },
          ]
        }),
        fork: jest.fn(function (this: unknown) {
          return this
        }),
      }
      mockLookupSessionApiKey.mockResolvedValue({
        status: 'ok',
        key: {
          id: SESSION_KEY_ID,
          tenantId: 'tenant-1',
          organizationId: 'org-2',
          sessionUserId: 'user-2',
        },
        secret: 'omk_session_secret',
      })
      aclBySubject.set(`api_key:${SESSION_KEY_ID}`, {
        features: ['customers.*'],
        isSuperAdmin: false,
      })

      const baseUrl = await startHandler()
      const res = await callTool(baseUrl, 'customers.update_person', {
        id: 'p-1',
        _sessionToken: SESSION_TOKEN,
      })
      expect(res.result?.isError).toBe(true)
      expect(mockExecuteTool).not.toHaveBeenCalled()
    })
  })
})
