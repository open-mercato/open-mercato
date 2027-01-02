/**
 * Tests for POST /api/ai_assistant/mcp-key.
 *
 * The route creates a persistent MCP API key that inherits the calling user's
 * roles. These tests pin the security-critical behavior: the key carries
 * exactly the caller's own roles (no escalation), is scoped to the caller's
 * tenant/organization, and degrades gracefully when the caller has no tenant.
 */

const authMock = jest.fn()
const createRequestContainerMock = jest.fn()
const executeCommandMock = jest.fn()
const findWithDecryptionMock = jest.fn()

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => authMock(...args),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => createRequestContainerMock(...args),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => findWithDecryptionMock(...args),
}))

jest.mock('@open-mercato/core/modules/auth/data/entities', () => ({
  UserRole: class UserRole {},
}))

import { CommandInterceptorError } from '@open-mercato/shared/lib/commands/errors'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { POST } from '../route'

function buildRequest(body: unknown): Request {
  return new Request('http://localhost/api/ai_assistant/mcp-key', {
    method: 'POST',
    body: typeof body === 'string' ? body : JSON.stringify(body),
    headers: { 'content-type': 'application/json' },
  })
}

describe('POST /api/ai_assistant/mcp-key', () => {
  let consoleErrorSpy: jest.SpyInstance

  beforeEach(() => {
    jest.clearAllMocks()
    consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {})
    authMock.mockResolvedValue({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' })
    createRequestContainerMock.mockResolvedValue({
      resolve: (name: string) => {
        if (name === 'em') return {}
        if (name === 'commandBus') return { execute: executeCommandMock }
        return null
      },
    })
    findWithDecryptionMock.mockResolvedValue([
      { role: { id: 'role-a' } },
      { role: { id: 'role-b' } },
    ])
    executeCommandMock.mockResolvedValue({
      result: {
        id: 'key-1',
        name: 'My MCP Key',
        keyPrefix: 'omk_abc1234',
        secret: 'omk_abc1234.deadbeef',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        roles: [{ id: 'role-a', name: 'A' }, { id: 'role-b', name: 'B' }],
      },
    })
  })

  afterEach(() => {
    consoleErrorSpy.mockRestore()
  })

  it('returns 401 when unauthenticated', async () => {
    authMock.mockResolvedValueOnce(null)

    const response = await POST(buildRequest({ name: 'My MCP Key' }) as any)

    expect(response.status).toBe(401)
    expect(executeCommandMock).not.toHaveBeenCalled()
  })

  it('creates a key carrying exactly the caller\'s own roles (no escalation)', async () => {
    const response = await POST(buildRequest({ name: 'My MCP Key' }) as any)

    expect(response.status).toBe(200)
    const json = (await response.json()) as Record<string, unknown>
    expect(json).toEqual({
      id: 'key-1',
      name: 'My MCP Key',
      keyPrefix: 'omk_abc1234',
      secret: 'omk_abc1234.deadbeef',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      roles: ['role-a', 'role-b'],
    })
    expect(response.headers.get('cache-control')).toBe('no-store')

    expect(executeCommandMock).toHaveBeenCalledTimes(1)
    const [commandId, { input, ctx }] = executeCommandMock.mock.calls[0]
    expect(commandId).toBe('api_keys.personal_keys.create')
    expect(input.roleIds).toEqual(['role-a', 'role-b'])
    expect(input.organizationId).toBe('org-1')
    expect(ctx.auth).toMatchObject({ sub: 'user-1', tenantId: 'tenant-1' })
  })

  it('returns the refusal of the command to the caller', async () => {
    executeCommandMock.mockRejectedValueOnce(new CrudHttpError(400, { error: 'This name is reserved.' }))

    const response = await POST(buildRequest({ name: '__mcp_server__' }) as any)

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: 'This name is reserved.' })
  })

  it('returns the refusal of a command interceptor with its status', async () => {
    executeCommandMock.mockRejectedValueOnce(
      new CommandInterceptorError('Key creation is paused.', { status: 423, body: { error: 'Key creation is paused.', code: 'paused' } }),
    )

    const response = await POST(buildRequest({}) as any)

    expect(response.status).toBe(423)
    expect(await response.json()).toEqual({ error: 'Key creation is paused.', code: 'paused' })
  })

  it('answers 500 when a command interceptor gives no status', async () => {
    executeCommandMock.mockRejectedValueOnce(new CommandInterceptorError('Key creation is paused.'))

    const response = await POST(buildRequest({}) as any)

    expect(response.status).toBe(500)
  })

  it('scopes the role lookup to the caller\'s tenant', async () => {
    await POST(buildRequest({}) as any)

    expect(findWithDecryptionMock).toHaveBeenCalledTimes(1)
    const [, , where, , scope] = findWithDecryptionMock.mock.calls[0]
    expect(where.user).toBe('user-1')
    expect(where.role).toEqual({ tenantId: 'tenant-1', deletedAt: null })
    expect(where.deletedAt).toBeNull()
    expect(scope).toEqual({ tenantId: 'tenant-1', organizationId: null })
  })

  it('refuses to create a key when the caller has no tenant', async () => {
    authMock.mockResolvedValueOnce({ sub: 'user-1', tenantId: null, orgId: null })

    const response = await POST(buildRequest({}) as any)

    expect(response.status).toBe(403)
    expect(findWithDecryptionMock).not.toHaveBeenCalled()
    expect(executeCommandMock).not.toHaveBeenCalled()
  })

  it('ignores malformed role links when resolving ids', async () => {
    findWithDecryptionMock.mockResolvedValueOnce([
      { role: { id: 'role-a' } },
      { role: null },
      { role: { id: '' } },
      {},
    ])

    await POST(buildRequest({}) as any)

    const [, { input }] = executeCommandMock.mock.calls[0]
    expect(input.roleIds).toEqual(['role-a'])
  })

  it('returns 500 with a generic message when key creation fails', async () => {
    executeCommandMock.mockRejectedValueOnce(new Error('db down'))

    const response = await POST(buildRequest({}) as any)

    expect(response.status).toBe(500)
    const json = (await response.json()) as Record<string, unknown>
    expect(json.error).toBe('Failed to create MCP API key')
  })
})
