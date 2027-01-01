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
const createApiKeyMock = jest.fn()
const findWithDecryptionMock = jest.fn()

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => authMock(...args),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => createRequestContainerMock(...args),
}))

jest.mock('@open-mercato/core/modules/api_keys/services/apiKeyService', () => ({
  createApiKey: (...args: unknown[]) => createApiKeyMock(...args),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => findWithDecryptionMock(...args),
}))

jest.mock('@open-mercato/core/modules/auth/data/entities', () => ({
  UserRole: class UserRole {},
}))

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
      resolve: (name: string) => (name === 'em' ? {} : null),
    })
    findWithDecryptionMock.mockResolvedValue([
      { role: { id: 'role-a' } },
      { role: { id: 'role-b' } },
    ])
    createApiKeyMock.mockResolvedValue({
      record: {
        id: 'key-1',
        name: 'My MCP Key',
        keyPrefix: 'omk_abc1234',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      },
      secret: 'omk_abc1234.deadbeef',
    })
  })

  afterEach(() => {
    consoleErrorSpy.mockRestore()
  })

  it('returns 401 when unauthenticated', async () => {
    authMock.mockResolvedValueOnce(null)

    const response = await POST(buildRequest({ name: 'My MCP Key' }) as any)

    expect(response.status).toBe(401)
    expect(createApiKeyMock).not.toHaveBeenCalled()
  })

  it('creates a key carrying exactly the caller\'s own roles (no escalation)', async () => {
    const response = await POST(buildRequest({ name: 'My MCP Key' }) as any)

    expect(response.status).toBe(200)
    const json = (await response.json()) as Record<string, unknown>
    expect(json.secret).toBe('omk_abc1234.deadbeef')
    expect(json.roles).toEqual(['role-a', 'role-b'])

    expect(createApiKeyMock).toHaveBeenCalledTimes(1)
    const [, input] = createApiKeyMock.mock.calls[0]
    expect(input.roles).toEqual(['role-a', 'role-b'])
    expect(input.tenantId).toBe('tenant-1')
    expect(input.organizationId).toBe('org-1')
    expect(input.createdBy).toBe('user-1')
    expect(input.sessionUserId).toBe('user-1')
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
    expect(createApiKeyMock).not.toHaveBeenCalled()
  })

  it('ignores malformed role links when resolving ids', async () => {
    findWithDecryptionMock.mockResolvedValueOnce([
      { role: { id: 'role-a' } },
      { role: null },
      { role: { id: '' } },
      {},
    ])

    await POST(buildRequest({}) as any)

    const [, input] = createApiKeyMock.mock.calls[0]
    expect(input.roles).toEqual(['role-a'])
  })

  it('returns 500 with a generic message when key creation fails', async () => {
    createApiKeyMock.mockRejectedValueOnce(new Error('db down'))

    const response = await POST(buildRequest({}) as any)

    expect(response.status).toBe(500)
    const json = (await response.json()) as Record<string, unknown>
    expect(json.error).toBe('Failed to create MCP API key')
  })

  it('requires password verification when the user has a passwordHash and rejects missing or wrong passwords', async () => {
    const bcrypt = await import('bcryptjs')
    const passwordHash = await bcrypt.hash('CorrectHorseBatteryStaple!', 4)
    createRequestContainerMock.mockResolvedValue({
      resolve: (name: string) =>
        name === 'em'
          ? { findOne: jest.fn(async () => ({ id: 'user-1', tenantId: 'tenant-1', passwordHash })) }
          : null,
    })

    const missingPw = await POST(buildRequest({ name: 'Key' }) as any)
    expect(missingPw.status).toBe(403)
    expect(createApiKeyMock).not.toHaveBeenCalled()

    const wrongPw = await POST(buildRequest({ name: 'Key', password: 'wrong' }) as any)
    expect(wrongPw.status).toBe(403)
    expect(createApiKeyMock).not.toHaveBeenCalled()

    const goodPw = await POST(buildRequest({ name: 'Key', password: 'CorrectHorseBatteryStaple!', ttlDays: 30 }) as any)
    expect(goodPw.status).toBe(200)
    const json = (await goodPw.json()) as Record<string, unknown>
    expect(typeof json.expiresAt).toBe('string')
    const [, input] = createApiKeyMock.mock.calls[0]
    expect(input.expiresAt).toBeInstanceOf(Date)
  })

  it('verifies Argon2id password hashes via the shared password hasher and returns 503 when the hasher is busy', async () => {
    const passwordHasherMod = await import('@open-mercato/shared/lib/auth/passwordHasher')
    const verifySpy = jest.spyOn(passwordHasherMod, 'getPasswordHasher')
    const argon2Hash = '$argon2id$v=19$m=19456,t=2,p=1$c2FsdHNhbHQ$aGFzaGhhc2g'
    createRequestContainerMock.mockResolvedValue({
      resolve: (name: string) =>
        name === 'em'
          ? { findOne: jest.fn(async () => ({ id: 'user-1', tenantId: 'tenant-1', passwordHash: argon2Hash })) }
          : null,
    })

    verifySpy.mockReturnValue({
      verify: jest.fn(async (pw: string, hash: string) => pw === 'Argon2Secret!' && hash === argon2Hash),
    } as any)

    const wrong = await POST(buildRequest({ name: 'Key', password: 'wrong' }) as any)
    expect(wrong.status).toBe(403)

    const ok = await POST(buildRequest({ name: 'Key', password: 'Argon2Secret!' }) as any)
    expect(ok.status).toBe(200)

    verifySpy.mockReturnValue({
      verify: jest.fn(async () => {
        throw new passwordHasherMod.PasswordHasherBusyError()
      }),
    } as any)
    const busy = await POST(buildRequest({ name: 'Key', password: 'Argon2Secret!' }) as any)
    expect(busy.status).toBe(503)

    verifySpy.mockRestore()
  })

  it('rate limits repeated failed password confirmations and resets counter on valid recovery', async () => {
    const bcrypt = await import('bcryptjs')
    const passwordHash = await bcrypt.hash('RecoverableSecret!', 4)
    let failures = 0
    const rateLimiterService = {
      get: jest.fn(async () => ({
        allowed: failures < 5,
        remainingPoints: Math.max(0, 5 - failures),
        msBeforeNext: 60_000,
        consumedPoints: failures,
      })),
      consume: jest.fn(async () => {
        failures += 1
        return {
          allowed: failures < 5,
          remainingPoints: Math.max(0, 5 - failures),
          msBeforeNext: 60_000,
          consumedPoints: failures,
        }
      }),
      delete: jest.fn(async () => {
        failures = 0
      }),
    }
    createRequestContainerMock.mockResolvedValue({
      hasRegistration: (name: string) => name === 'em' || name === 'rateLimiterService',
      resolve: (name: string) => {
        if (name === 'em') return { findOne: jest.fn(async () => ({ id: 'user-1', tenantId: 'tenant-1', passwordHash })) }
        if (name === 'rateLimiterService') return rateLimiterService
        return null
      },
    })

    for (let i = 0; i < 4; i += 1) {
      const res = await POST(buildRequest({ name: 'Key', password: 'wrong' }) as any)
      expect(res.status).toBe(403)
    }
    const fifth = await POST(buildRequest({ name: 'Key', password: 'wrong' }) as any)
    expect(fifth.status).toBe(429)
    const blocked = await POST(buildRequest({ name: 'Key', password: 'RecoverableSecret!' }) as any)
    expect(blocked.status).toBe(429)

    // After window reset, a valid password succeeds and clears the failure counter.
    failures = 1
    const recovered = await POST(buildRequest({ name: 'Key', password: 'RecoverableSecret!' }) as any)
    expect(recovered.status).toBe(200)
    expect(rateLimiterService.delete).toHaveBeenCalledTimes(1)
  })

  it('returns structured sudo_required error for passwordless accounts when sudoChallengeService is active', async () => {
    const validateToken = jest.fn(async (token: string) => token === 'valid-sudo')
    createRequestContainerMock.mockResolvedValue({
      hasRegistration: (name: string) => name === 'em' || name === 'sudoChallengeService',
      resolve: (name: string) => {
        if (name === 'em') return { findOne: jest.fn(async () => ({ id: 'user-1', tenantId: 'tenant-1', passwordHash: null })) }
        if (name === 'sudoChallengeService') return { validateToken }
        return null
      },
    })

    const missingSudo = await POST(buildRequest({ name: 'Key' }) as any)
    expect(missingSudo.status).toBe(403)
    expect(await missingSudo.json()).toMatchObject({
      error: 'sudo_required',
      targetIdentifier: 'api_keys.create',
      challengeUrl: '/api/security/sudo',
    })

    const reqWithSudo = {
      json: async () => ({ name: 'Key' }),
      headers: new Headers({ 'x-sudo-token': 'valid-sudo' }),
    }
    const ok = await POST(reqWithSudo as any)
    expect(ok.status).toBe(200)
    expect(validateToken).toHaveBeenCalledWith('valid-sudo', 'api_keys.create', {
      expectedUserId: 'user-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    })
    const invalidSudo = await POST({
      json: async () => ({ name: 'Key' }),
      headers: new Headers({ 'x-sudo-token': 'wrong-target-or-scope' }),
    } as never)
    expect(invalidSudo.status).toBe(403)
    expect(createApiKeyMock).toHaveBeenCalledTimes(1)
  })
})
