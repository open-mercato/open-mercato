import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import type { ApiKey } from '@open-mercato/core/modules/api_keys/data/entities'
import { findApiKeyBySecret } from '@open-mercato/core/modules/api_keys/services/apiKeyService'
import { isStaffTenantActive } from '@open-mercato/core/modules/auth/lib/tenantEligibility'
import { ApiKeyVerificationRateLimitError } from '@open-mercato/shared/lib/auth/apiKeyVerificationRateLimit'
import type { McpToolContext } from '../types'
import { DEFAULT_MCP_EXPOSURE_CONFIG } from '../mcp-exposure'

const lookupSessionApiKeyWithSecret = jest.fn()
const resolveVerifiedSessionKeyUserId = jest.fn()
const loadAcl = jest.fn()
const mockHandleRequest = jest.fn((_req: IncomingMessage, res: ServerResponse) => {
  res.writeHead(200)
  res.end()
})

jest.mock('@open-mercato/core/modules/api_keys/services/apiKeyService', () => ({
  findApiKeyBySecret: jest.fn(),
  lookupSessionApiKeyWithSecret: (...args: unknown[]) => lookupSessionApiKeyWithSecret(...args),
}))
jest.mock('@open-mercato/core/modules/api_keys/services/sessionKeyRoles', () => ({
  resolveVerifiedSessionKeyUserId: (...args: unknown[]) => resolveVerifiedSessionKeyUserId(...args),
}))
jest.mock('@open-mercato/core/modules/auth/lib/tenantEligibility', () => ({
  isStaffTenantActive: jest.fn(async () => true),
}))
jest.mock('@modelcontextprotocol/sdk/server/mcp.js', () => ({
  McpServer: class {
    connect = jest.fn()
    close = jest.fn()
  },
}))
jest.mock('@modelcontextprotocol/sdk/server/streamableHttp.js', () => ({
  StreamableHTTPServerTransport: class {
    handleRequest = mockHandleRequest
    close = jest.fn()
  },
}))
jest.mock('../tool-registry', () => ({ getToolRegistry: () => ({ getTools: () => new Map() }) }))
jest.mock('../tool-executor', () => ({ executeTool: jest.fn() }))
jest.mock('../tool-loader', () => ({ loadAllModuleTools: jest.fn(), indexToolsForSearch: jest.fn() }))

import { createMcpHttpRequestHandler, resolveApiKeyContext, resolveSessionContext } from '../http-server'

const em = { name: 'mcp-http-em' }
const baseContext = {
  tenantId: 'tenant-1',
  organizationId: 'org-1',
  userId: 'creator-1',
  container: { resolve: (name: string) => (name === 'em' ? em : name === 'rbacService' ? { loadAcl } : undefined) },
  userFeatures: [],
  isSuperAdmin: false,
  apiKeySecret: 'omk_server.secret',
  principalApiKeyId: 'server-key',
} as unknown as McpToolContext

const sessionKey = {
  id: 'session-key-1', tenantId: 'tenant-1', organizationId: 'org-1', sessionUserId: 'user-1', createdBy: 'user-1',
} as unknown as ApiKey

describe('HTTP MCP server key principal', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    loadAcl.mockResolvedValue({ isSuperAdmin: false, features: ['attachments.view'], organizations: null })
  })

  it('carries the session key id and its verified user into the tool context', async () => {
    lookupSessionApiKeyWithSecret.mockResolvedValue({ status: 'ok', key: sessionKey, secret: 'omk_session.secret' })
    resolveVerifiedSessionKeyUserId.mockResolvedValue('user-1')

    const resolved = await resolveSessionContext('sess_token', baseContext, sessionKey, false)

    expect(loadAcl).toHaveBeenCalledWith('api_key:session-key-1', { tenantId: 'tenant-1', organizationId: 'org-1' })
    expect(resolveVerifiedSessionKeyUserId).toHaveBeenCalledWith(em, sessionKey)
    expect(resolved?.sessionKeyId).toBe('session-key-1')
    expect(resolved?.context).toMatchObject({
      principalApiKeyId: 'session-key-1',
      apiKeyUserId: 'user-1',
      apiKeySecret: 'omk_session.secret',
    })
    expect(resolved?.context).not.toHaveProperty('apiKeyId')
  })

  it('leaves the session user out when verification fails, so the key is evaluated alone', async () => {
    lookupSessionApiKeyWithSecret.mockResolvedValue({ status: 'ok', key: sessionKey, secret: 'omk_session.secret' })
    resolveVerifiedSessionKeyUserId.mockResolvedValue(null)

    const resolved = await resolveSessionContext('sess_token', baseContext, sessionKey, false)

    expect(resolved?.context.principalApiKeyId).toBe('session-key-1')
    expect(resolved?.context).not.toHaveProperty('apiKeyUserId')
  })

  it('carries a regular header key id without a backing user', async () => {
    const regularKey = { id: 'regular-key-1', tenantId: 'tenant-1', organizationId: 'org-1', createdBy: 'creator-1' } as unknown as ApiKey
    resolveVerifiedSessionKeyUserId.mockResolvedValue(null)

    const context = await resolveApiKeyContext(regularKey, baseContext)

    expect(resolveVerifiedSessionKeyUserId).toHaveBeenCalledWith(em, regularKey)
    expect(context).toMatchObject({ principalApiKeyId: 'regular-key-1', userId: 'creator-1' })
    expect(context).not.toHaveProperty('apiKeyUserId')
  })
})

describe('HTTP MCP server transport authentication', () => {
  const handler = createMcpHttpRequestHandler({
    config: { name: 'test-mcp', version: '0.0.0' },
    container: baseContext.container,
    exposureConfig: DEFAULT_MCP_EXPOSURE_CONFIG,
  })

  async function sendRequest(key?: string, body?: Buffer) {
    const request = Object.assign(Readable.from(body ? [body] : []), {
      url: '/mcp',
      method: 'POST',
      headers: { host: 'localhost', ...(key ? { 'x-api-key': key } : {}) },
    })
    const response = { writeHead: jest.fn(), end: jest.fn(), on: jest.fn(), once: jest.fn(), headersSent: false }
    await handler(request as unknown as IncomingMessage, response as unknown as ServerResponse)
    return response
  }

  beforeEach(() => {
    jest.clearAllMocks()
    jest.mocked(findApiKeyBySecret).mockReset().mockResolvedValue(sessionKey)
    jest.mocked(isStaffTenantActive).mockReset().mockResolvedValue(true)
    resolveVerifiedSessionKeyUserId.mockReset().mockResolvedValue('user-1')
  })

  it.each([
    ['API-key lookup', () => jest.mocked(findApiKeyBySecret)],
    ['active-tenant check', () => jest.mocked(isStaffTenantActive)],
  ] as const)('fails closed when the %s fails and accepts a later request', async (_dependency, getMock) => {
    const dependency = getMock()
    dependency.mockRejectedValueOnce(new Error('private database failure details'))

    const failed = await sendRequest(baseContext.apiKeySecret)
    expect(failed.writeHead).toHaveBeenCalledWith(503, {
      'Content-Type': 'application/json',
      'Retry-After': '1',
    })
    expect(failed.end).toHaveBeenCalledTimes(1)
    expect(JSON.parse(failed.end.mock.calls[0][0])).toEqual({
      jsonrpc: '2.0',
      error: { code: -32603, message: 'Service temporarily unavailable' },
      id: null,
    })
    expect(mockHandleRequest).not.toHaveBeenCalled()

    const recovered = await sendRequest(baseContext.apiKeySecret)
    expect(recovered.writeHead).toHaveBeenCalledWith(200)
    expect(dependency).toHaveBeenCalledTimes(2)
    expect(mockHandleRequest).toHaveBeenCalledTimes(1)
  })

  it.each(['missing', 'invalid', 'inactive tenant', 'deactivated session owner'] as const)('rejects a %s key with 401', async (scenario) => {
    if (scenario === 'invalid') jest.mocked(findApiKeyBySecret).mockResolvedValueOnce(null)
    if (scenario === 'inactive tenant') jest.mocked(isStaffTenantActive).mockResolvedValueOnce(false)
    if (scenario === 'deactivated session owner') resolveVerifiedSessionKeyUserId.mockResolvedValueOnce(null)

    const response = await sendRequest(scenario === 'missing' ? undefined : baseContext.apiKeySecret)
    expect(response.writeHead).toHaveBeenCalledWith(401, { 'Content-Type': 'application/json' })
    expect(mockHandleRequest).not.toHaveBeenCalled()
  })

  it('returns retryable 429 with verification-throttle marker when API-key verification is rate limited', async () => {
    jest.mocked(findApiKeyBySecret).mockRejectedValueOnce(new ApiKeyVerificationRateLimitError(1200))

    const throttled = await sendRequest(baseContext.apiKeySecret)
    expect(throttled.writeHead).toHaveBeenCalledWith(429, {
      'Content-Type': 'application/json',
      'Retry-After': '2',
      'x-om-api-key-verification-throttled': '1',
    })
    expect(mockHandleRequest).not.toHaveBeenCalled()

    const recovered = await sendRequest(baseContext.apiKeySecret)
    expect(recovered.writeHead).toHaveBeenCalledWith(200)
    expect(mockHandleRequest).toHaveBeenCalledTimes(1)
  })

  it('rejects an oversized request with 413 after authenticating the key', async () => {
    const response = await sendRequest(baseContext.apiKeySecret, Buffer.alloc((1024 * 1024) + 1))

    expect(response.writeHead).toHaveBeenCalledWith(413, { 'Content-Type': 'application/json' })
    expect(mockHandleRequest).not.toHaveBeenCalled()
  })
})
