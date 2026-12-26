import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { RateLimiterService } from '@open-mercato/shared/lib/ratelimit/service'
import { setRateLimiterResolver } from '@open-mercato/shared/lib/ratelimit/helpers'

const mockGetAuthFromRequest = jest.fn<() => Promise<AuthContext | null>>()
const mockResolveTranslations = jest.fn(async () => ({
  translate: (_key: string, fallback?: string) => fallback ?? _key,
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: () => mockGetAuthFromRequest(),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: () => mockResolveTranslations(),
}))

import { openApi, POST } from '../api/tokens/estimate/route'

const originalEnv = { ...process.env }

function makeRequest(body: unknown, rawBody?: string): Request {
  return new Request('http://localhost/api/agent_orchestrator/tokens/estimate', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: rawBody ?? JSON.stringify(body),
  })
}

function makeAuth(overrides: Partial<AuthContext> = {}): AuthContext {
  return {
    sub: 'user-a',
    tenantId: 'tenant-1',
    orgId: 'org-1',
    roles: ['employee'],
    ...overrides,
  }
}

describe('POST /api/agent_orchestrator/tokens/estimate', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    process.env = { ...originalEnv }
    setRateLimiterResolver(() => null)
  })

  afterEach(() => {
    process.env = { ...originalEnv }
    setRateLimiterResolver(null)
  })

  it('returns 401 when unauthenticated', async () => {
    mockGetAuthFromRequest.mockResolvedValue(null)
    const fromFallback = await POST(makeRequest({ text: 'hello' }))
    expect(fromFallback.status).toBe(401)

    const fromContext = await POST(makeRequest({ text: 'hello' }), { auth: null })
    expect(fromContext.status).toBe(401)
    expect(mockGetAuthFromRequest).toHaveBeenCalledTimes(1)
  })

  it('uses ctx.auth directly without calling getAuthFromRequest', async () => {
    const res = await POST(makeRequest({ text: 'hello world' }), { auth: makeAuth() })
    expect(res.status).toBe(200)
    expect(mockGetAuthFromRequest).not.toHaveBeenCalled()
    expect(await res.json()).toEqual({ tokens: 2, encoding: 'o200k_base' })
  })

  it('returns 400 on invalid JSON or non-string text', async () => {
    const badJson = await POST(makeRequest(null, '{not-json'), { auth: makeAuth() })
    expect(badJson.status).toBe(400)

    const badShape = await POST(makeRequest({ text: 123 }), { auth: makeAuth() })
    expect(badShape.status).toBe(400)
  })

  it('counts special tokens like <|endoftext|> without returning 500', async () => {
    const res = await POST(
      makeRequest({ text: 'before <|endoftext|> <|im_start|> after' }),
      { auth: makeAuth() },
    )
    expect(res.status).toBe(200)
    const payload = (await res.json()) as { tokens: number; encoding: string }
    expect(payload.tokens).toBeGreaterThan(0)
    expect(payload.encoding).toBe('o200k_base')
  })

  it('accepts a 20,000-character repeated run quickly and rejects 20,001 characters with 413', async () => {
    const startedAt = performance.now()
    const atLimit = await POST(makeRequest({ text: 'a'.repeat(20_000) }), { auth: makeAuth() })
    const elapsedMs = performance.now() - startedAt
    expect(atLimit.status).toBe(200)
    expect(elapsedMs).toBeLessThan(500)
    const atLimitPayload = (await atLimit.json()) as { tokens: number; encoding: string }
    expect(atLimitPayload.tokens).toBeGreaterThan(0)
    expect(atLimitPayload.encoding).toBe('o200k_base')

    const overLimit = await POST(makeRequest({ text: 'a'.repeat(20_001) }), { auth: makeAuth() })
    expect(overLimit.status).toBe(413)
    expect(await overLimit.json()).toEqual({ error: 'Text is too long to estimate' })

    // Raw JSON body > 256 KiB is rejected before JSON.parse even if `text` itself is short.
    const paddedRawBody = `{"text":"ok"${' '.repeat(260 * 1024)}}`
    const overRawLimit = await POST(makeRequest(null, paddedRawBody), { auth: makeAuth() })
    expect(overRawLimit.status).toBe(413)
    expect(overRawLimit.headers.get('connection')).toBe('close')
    expect(await overRawLimit.json()).toEqual({ error: 'Text is too long to estimate' })
  })

  it('enforces per-user rate limiting with isolated buckets per user and pins actorTenantId', async () => {
    process.env.RATE_LIMIT_AGENT_ORCH_TOKEN_ESTIMATE_POINTS = '2'
    process.env.RATE_LIMIT_AGENT_ORCH_TOKEN_ESTIMATE_DURATION = '60'
    const limiter = new RateLimiterService({
      enabled: true,
      strategy: 'memory',
      keyPrefix: 'test-token-estimate',
      trustProxyDepth: 0,
    })
    setRateLimiterResolver(() => limiter)

    const userA = makeAuth({ sub: 'user-a', tenantId: 'tenant-1', actorTenantId: 'tenant-1' })
    const userARotatedSelectedTenant = makeAuth({ sub: 'user-a', tenantId: 'tenant-999', actorTenantId: 'tenant-1' })
    const userB = makeAuth({ sub: 'user-b', tenantId: 'tenant-1', actorTenantId: 'tenant-1' })
    const userAOtherTenant = makeAuth({ sub: 'user-a', tenantId: 'tenant-2', actorTenantId: 'tenant-2' })

    expect((await POST(makeRequest({ text: 'one' }), { auth: userA })).status).toBe(200)
    // Rotating selected tenantId while actorTenantId is unchanged still consumes the same bucket.
    expect((await POST(makeRequest({ text: 'two' }), { auth: userARotatedSelectedTenant })).status).toBe(200)

    // Rate limit runs before body validation, so even an oversized payload gets 429 once exhausted.
    const limited = await POST(makeRequest({ text: 'a'.repeat(25_000) }), { auth: userA })
    expect(limited.status).toBe(429)
    expect(limited.headers.get('X-RateLimit-Limit')).toBe('2')
    expect(limited.headers.get('X-RateLimit-Remaining')).toBe('0')
    expect(Number(limited.headers.get('Retry-After'))).toBeGreaterThan(0)

    // Another user in the same tenant keeps their own quota.
    expect((await POST(makeRequest({ text: 'hello' }), { auth: userB })).status).toBe(200)
    // Same subject in a different home tenant keeps a separate bucket.
    expect((await POST(makeRequest({ text: 'hello' }), { auth: userAOtherTenant })).status).toBe(200)

    // A tenant-less superadmin rotating om_selected_tenant (actorTenantId: null) stays pinned to one bucket.
    const globalSuperadmin = makeAuth({ sub: 'superadmin', tenantId: null })
    const superadminSwitchedTenant = makeAuth({ sub: 'superadmin', tenantId: 'tenant-999', actorTenantId: null })
    const superadminSwitchedOther = makeAuth({ sub: 'superadmin', tenantId: 'tenant-888', actorTenantId: null })
    expect((await POST(makeRequest({ text: 'sa-1' }), { auth: globalSuperadmin })).status).toBe(200)
    expect((await POST(makeRequest({ text: 'sa-2' }), { auth: superadminSwitchedTenant })).status).toBe(200)
    expect((await POST(makeRequest({ text: 'sa-3' }), { auth: superadminSwitchedOther })).status).toBe(429)
  })

  it('declares 413 and 429 in OpenAPI errors', () => {
    const errorStatuses = (openApi.methods.POST?.errors ?? []).map((entry) => entry.status)
    expect(errorStatuses).toEqual(expect.arrayContaining([400, 401, 403, 413, 429]))
  })
})
