/** @jest-environment node */
import type { EntityManager } from '@mikro-orm/postgresql'
import {
  LOGIN_TOKEN_DEFAULT_TTL_SECONDS,
  LOGIN_TOKEN_MAX_TTL_SECONDS,
  LOGIN_TOKEN_SESSION_MAX_SECONDS,
  buildLoginTokenExchangePath,
  consumeLoginToken,
  peekLoginToken,
  buildLoginTokenSwitchAccountPath,
  isLoginTokenFeatureEnabled,
  isWellFormedLoginToken,
  issueLoginToken,
  resolveExchangedSessionExpiresAt,
  resolveLoginTokenSessionExpiresAt,
  resolveLoginTokenTtlSeconds,
} from '@open-mercato/core/modules/auth/lib/loginTokens'
import { hashAuthToken } from '@open-mercato/core/modules/auth/lib/tokenHash'
import type { User } from '@open-mercato/core/modules/auth/data/entities'

const VALID_TOKEN = 'a'.repeat(64)

describe('login token configuration', () => {
  test('feature flag is off unless explicitly enabled', () => {
    expect(isLoginTokenFeatureEnabled({})).toBe(false)
    expect(isLoginTokenFeatureEnabled({ OM_LOGIN_TOKENS_ENABLED: 'false' })).toBe(false)
    expect(isLoginTokenFeatureEnabled({ OM_LOGIN_TOKENS_ENABLED: 'true' })).toBe(true)
  })

  test('ttl defaults to 60 seconds and honours the configured default', () => {
    expect(resolveLoginTokenTtlSeconds(undefined, {})).toBe(LOGIN_TOKEN_DEFAULT_TTL_SECONDS)
    expect(resolveLoginTokenTtlSeconds(undefined, { OM_LOGIN_TOKEN_TTL_SECONDS: '120' })).toBe(120)
  })

  test('ttl is capped by the configured and absolute maximum', () => {
    expect(resolveLoginTokenTtlSeconds(10_000, {})).toBe(LOGIN_TOKEN_MAX_TTL_SECONDS)
    expect(resolveLoginTokenTtlSeconds(200, { OM_LOGIN_TOKEN_MAX_TTL_SECONDS: '90' })).toBe(90)
    expect(resolveLoginTokenTtlSeconds(200, { OM_LOGIN_TOKEN_MAX_TTL_SECONDS: '99999' })).toBe(200)
    expect(resolveLoginTokenTtlSeconds(1, {})).toBe(5)
  })

  test('session bound is optional and clamped', () => {
    const now = new Date('2026-12-21T10:00:00.000Z')
    expect(resolveLoginTokenSessionExpiresAt(undefined, now)).toBeNull()
    expect(resolveLoginTokenSessionExpiresAt(600, now)?.toISOString()).toBe('2026-12-21T10:10:00.000Z')
    expect(resolveLoginTokenSessionExpiresAt(1, now)?.toISOString()).toBe('2026-12-21T10:01:00.000Z')
    expect(resolveLoginTokenSessionExpiresAt(10 ** 7, now)?.getTime()).toBe(now.getTime() + LOGIN_TOKEN_SESSION_MAX_SECONDS * 1000)
  })

  test('exchanged session never outlives the standard session or the bound', () => {
    const now = new Date('2026-12-21T10:00:00.000Z')
    const defaultExpiry = now.getTime() + LOGIN_TOKEN_SESSION_MAX_SECONDS * 1000
    expect(resolveExchangedSessionExpiresAt(null, now).getTime()).toBe(defaultExpiry)
    const bound = new Date(now.getTime() + 15 * 60 * 1000)
    expect(resolveExchangedSessionExpiresAt(bound, now)).toBe(bound)
    expect(resolveExchangedSessionExpiresAt(new Date(defaultExpiry + 1000), now).getTime()).toBe(defaultExpiry)
  })

  test('token format and exchange path', () => {
    expect(isWellFormedLoginToken(VALID_TOKEN)).toBe(true)
    expect(isWellFormedLoginToken('A'.repeat(64))).toBe(false)
    expect(isWellFormedLoginToken('abc')).toBe(false)
    expect(isWellFormedLoginToken(null)).toBe(false)
    expect(buildLoginTokenExchangePath(VALID_TOKEN)).toBe(`/api/auth/login-tokens/exchange?token=${VALID_TOKEN}`)
  })
})

describe('issueLoginToken', () => {
  test('persists only the hash and scopes the record to the user tenant', async () => {
    const created: Record<string, unknown>[] = []
    const em = {
      create: jest.fn((_entity: unknown, data: Record<string, unknown>) => {
        const row = { id: 'token-1', ...data }
        created.push(row)
        return row
      }),
      persist: jest.fn(() => ({ flush: jest.fn(async () => undefined) })),
      nativeDelete: jest.fn(async () => 0),
    } as unknown as EntityManager
    const user = { id: 'user-1', tenantId: 'tenant-1', organizationId: 'org-1' } as unknown as User
    const now = new Date('2026-12-21T10:00:00.000Z')

    const issued = await issueLoginToken(em, {
      user,
      ttlSeconds: 60,
      sessionExpiresAt: null,
      embedded: true,
      redirectPath: '/backend',
      issuedBy: 'api_key:1',
      now,
    })

    expect(isWellFormedLoginToken(issued.token)).toBe(true)
    expect(created[0].token).toBe(hashAuthToken(issued.token))
    expect(created[0].token).not.toBe(issued.token)
    expect(created[0].tenantId).toBe('tenant-1')
    expect(created[0].organizationId).toBe('org-1')
    expect((created[0].expiresAt as Date).toISOString()).toBe('2026-12-21T10:01:00.000Z')
    expect(em.nativeDelete).not.toHaveBeenCalled()
  })

  test('refuses users without a tenant', async () => {
    const em = {} as EntityManager
    await expect(issueLoginToken(em, {
      user: { id: 'user-1', tenantId: null } as unknown as User,
      ttlSeconds: 60,
      sessionExpiresAt: null,
      embedded: false,
      redirectPath: null,
      issuedBy: null,
    })).rejects.toThrow('[internal]')
  })
})

describe('peekLoginToken', () => {
  test('reads only unused, unexpired tokens and never writes', async () => {
    const record = { id: 'token-1' }
    const em = { findOne: jest.fn(async () => record), nativeUpdate: jest.fn() } as unknown as EntityManager
    const now = new Date('2026-12-21T10:00:00.000Z')
    await expect(peekLoginToken(em, VALID_TOKEN, now)).resolves.toBe(record)
    expect(em.findOne).toHaveBeenCalledWith(expect.anything(), { token: hashAuthToken(VALID_TOKEN), usedAt: null, expiresAt: { $gt: now } })
    expect(em.nativeUpdate).not.toHaveBeenCalled()
    await expect(peekLoginToken(em, 'nope', now)).resolves.toBeNull()
  })
})

describe('buildLoginTokenSwitchAccountPath', () => {
  test('keeps the token in the fragment, out of the query string', () => {
    const url = new URL(buildLoginTokenSwitchAccountPath(VALID_TOKEN, { redirect: '/backend/x', confirm: true }), 'http://localhost')
    expect(url.pathname).toBe('/login/switch-account')
    expect(url.search).toBe('')
    const fragment = new URLSearchParams(url.hash.slice(1))
    expect(fragment.get('token')).toBe(VALID_TOKEN)
    expect(fragment.get('redirect')).toBe('/backend/x')
    expect(fragment.get('confirm')).toBe('1')
  })
})

describe('consumeLoginToken', () => {
  test('returns null for malformed tokens without touching the database', async () => {
    const em = { nativeUpdate: jest.fn() } as unknown as EntityManager
    await expect(consumeLoginToken(em, 'nope')).resolves.toBeNull()
    expect(em.nativeUpdate).not.toHaveBeenCalled()
  })

  test('uses a conditional update so a token is consumed at most once', async () => {
    const record = { id: 'token-1' }
    const nativeUpdate = jest.fn()
      .mockResolvedValueOnce(1)
      .mockResolvedValueOnce(0)
    const em = { nativeUpdate, findOne: jest.fn(async () => record) } as unknown as EntityManager
    const now = new Date('2026-12-21T10:00:00.000Z')

    await expect(consumeLoginToken(em, VALID_TOKEN, now)).resolves.toBe(record)
    await expect(consumeLoginToken(em, VALID_TOKEN, now)).resolves.toBeNull()
    expect(nativeUpdate).toHaveBeenCalledWith(
      expect.anything(),
      { token: hashAuthToken(VALID_TOKEN), usedAt: null, expiresAt: { $gt: now } },
      { usedAt: now },
    )
  })

  test('consumes a legacy-hashed login token during an active transition window and rejects it after cutover', async () => {
    const { createHmac } = await import('node:crypto')
    const prevEnv = {
      AUTH_TOKEN_SECRET: process.env.AUTH_TOKEN_SECRET,
      AUTH_SECRET: process.env.AUTH_SECRET,
      AUTH_TOKEN_SECRET_LEGACY_CUTOVER_AT: process.env.AUTH_TOKEN_SECRET_LEGACY_CUTOVER_AT,
    }
    process.env.AUTH_TOKEN_SECRET = 'n'.repeat(64)
    process.env.AUTH_SECRET = 'l'.repeat(64)
    process.env.AUTH_TOKEN_SECRET_LEGACY_CUTOVER_AT = '2027-01-09T00:00:00.000Z'

    try {
      const legacyHash = createHmac('sha256', 'l'.repeat(64)).update(VALID_TOKEN).digest('hex')
      const record = { id: 'token-legacy-1', token: legacyHash }
      const nativeUpdate = jest.fn(async (_entity: unknown, filter: any) => (filter.token === legacyHash ? 1 : 0))
      const findOne = jest.fn(async (_entity: unknown, filter: any) => (filter.token === legacyHash ? record : null))
      const em = { nativeUpdate, findOne } as unknown as EntityManager

      const duringWindow = new Date('2027-01-05T00:00:00.000Z')
      await expect(consumeLoginToken(em, VALID_TOKEN, duringWindow)).resolves.toBe(record)

      const afterWindow = new Date('2027-01-09T00:00:00.000Z')
      await expect(consumeLoginToken(em, VALID_TOKEN, afterWindow)).resolves.toBeNull()
    } finally {
      for (const [key, value] of Object.entries(prevEnv)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  })
})
