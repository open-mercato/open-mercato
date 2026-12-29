import { ElevenLabsAgentBinding, ElevenLabsConversation, ElevenLabsWebhookReceipt, ElevenLabsWebhookRouteKey } from '../data/entities'
import { registerTelemetryErrorReporter } from '@open-mercato/shared/lib/telemetry/runtime'
import { ELEVENLABS_INTEGRATION_ID, ELEVENLABS_RUNTIME_STATE_ID } from '../lib/constants'
import { INVITEE_MAX_BODY_BYTES, resolveInviteeRoute } from '../lib/invitee-route'
import { buildElevenLabsScopedBucketKey, ELEVENLABS_RATE_LIMITS, enforceElevenLabsRateLimits } from '../lib/rate-limit'
import { computeCredentialRouteKey } from '../lib/route-keys'
import { generateLinkToken, hashLinkToken } from '../lib/invitee'
import {
  findPostCallRouteKey,
  registerPostCallRouteKeys,
  syncPostCallRouteKeys,
} from '../lib/postCall/route-key-registry'
import { signPostCallPayload } from '../lib/postCall/signature'
import { applyElevenLabsEnvPreset } from '../lib/preset'
import registerRouteKeysSubscriber from '../subscribers/register-post-call-route-keys'
import { POST as postCallWebhook } from '../api/webhooks/post-call/[credentialRouteKey]/route'
import { POST as toolRoute } from '../api/b/[routeKey]/tools/[toolName]/route'
import { POST as conversationLinkRoute } from '../api/conversations/[id]/link/route'
import { resetUntrustedAdmissionState } from '@open-mercato/core/modules/integrations/lib/untrusted-webhook-admission'

const mockFindOne = jest.fn()
const mockAuth = jest.fn()
const mockAuthDetailed = jest.fn()
const mockEnqueuePostCall = jest.fn(async () => undefined)
let mockContainer: { resolve: <T>(name: string, options?: unknown) => T } | null = null

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOne(...args),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => mockContainer),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => mockAuth(...args),
  resolveAuthFromRequestDetailed: (...args: unknown[]) => mockAuthDetailed(...args),
  TRUSTED_AUTH_CONTEXT_SYMBOL: Symbol.for('open-mercato.auth.trustedContext'),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback: string) => fallback }),
}))

jest.mock('@open-mercato/core/modules/integrations/lib/credentials-service', () => ({
  inspectStoredCredentials: jest.fn(async () => ({ state: 'missing' })),
}))

jest.mock('../lib/postCall/queue', () => ({
  enqueuePostCallJob: (...args: unknown[]) => mockEnqueuePostCall(...args),
}))

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const CONVERSATION_ID = '33333333-3333-4333-8333-333333333333'
const USER = '44444444-4444-4444-8444-444444444444'
const API_KEY = 'xi_route_key_test'
const ROUTE_KEY = computeCredentialRouteKey(API_KEY)

type LimiterCall = { key: string; prefix: string }

function makeLimiter(denyPrefix: string | null = null) {
  const calls: LimiterCall[] = []
  return {
    calls,
    limiter: {
      trustProxyDepth: 1,
      consume: jest.fn(async (key: string, config: { keyPrefix: string; points: number }) => {
        calls.push({ key, prefix: config.keyPrefix })
        const allowed = config.keyPrefix !== denyPrefix
        return { allowed, remainingPoints: allowed ? 1 : 0, msBeforeNext: 1000, consumedPoints: 1 }
      }),
    },
  }
}

function makeContainer(services: Record<string, unknown>) {
  return {
    resolve: <T,>(name: string) => {
      if (!(name in services)) {
        const error = new Error(`Could not resolve '${name}'.`)
        error.name = 'AwilixResolutionError'
        throw error
      }
      return services[name] as T
    },
  }
}

function conversationRecord(overrides: Partial<ElevenLabsConversation> = {}): ElevenLabsConversation {
  return Object.assign(new ElevenLabsConversation(), {
    id: CONVERSATION_ID,
    tenantId: TENANT,
    organizationId: ORG,
    status: 'requested',
    inviteeKind: 'user',
    inviteeRef: USER,
    deadlineAt: new Date(Date.now() + 60_000),
    ...overrides,
  })
}

function routeParams(params: Record<string, string>) {
  return { params: Promise.resolve(params) }
}

const previousEnterprise = process.env.OM_ENABLE_ENTERPRISE_MODULES

beforeEach(() => {
  process.env.OM_ENABLE_ENTERPRISE_MODULES = 'true'
  mockFindOne.mockReset()
  mockAuth.mockReset()
  mockAuth.mockResolvedValue(null)
  mockAuthDetailed.mockReset()
  mockAuthDetailed.mockImplementation(async (...args: unknown[]) => {
    const auth = await mockAuth(...args)
    return { auth, status: auth ? 'authenticated' : 'invalid' }
  })
  mockEnqueuePostCall.mockReset()
  mockEnqueuePostCall.mockResolvedValue(undefined)
  mockContainer = null
})

afterAll(() => {
  process.env.OM_ENABLE_ENTERPRISE_MODULES = previousEnterprise
})

describe('enforceElevenLabsRateLimits', () => {
  it('keys by client IP, by a fixed global key or by an explicit value, in order', async () => {
    const { limiter, calls } = makeLimiter()
    const container = makeContainer({ rateLimiterService: limiter })
    const req = new Request('https://om.test/x', { method: 'POST', headers: { 'x-forwarded-for': '203.0.113.7' } })
    const limited = await enforceElevenLabsRateLimits(container, req, [
      { config: ELEVENLABS_RATE_LIMITS.toolPerIp, key: 'ip' },
      { config: ELEVENLABS_RATE_LIMITS.postCallGlobal, key: 'global' },
      { config: ELEVENLABS_RATE_LIMITS.toolPerRouteKey, key: { value: 'route_1' } },
    ])
    expect(limited).toBeNull()
    expect(calls).toEqual([
      { key: '203.0.113.7', prefix: 'elevenlabs:tool:ip' },
      { key: 'all', prefix: 'elevenlabs:post-call:global' },
      { key: 'route_1', prefix: 'elevenlabs:tool:route' },
    ])
  })

  it('answers 429 from the first exhausted ceiling and fails open without a limiter', async () => {
    const { limiter, calls } = makeLimiter('elevenlabs:tool:ip')
    const req = new Request('https://om.test/x', { method: 'POST' })
    const limited = await enforceElevenLabsRateLimits(makeContainer({ rateLimiterService: limiter }), req, [
      { config: ELEVENLABS_RATE_LIMITS.toolPerIp, key: 'ip' },
      { config: ELEVENLABS_RATE_LIMITS.toolPerRouteKey, key: { value: 'route_1' } },
    ])
    expect(limited?.status).toBe(429)
    expect(calls).toHaveLength(1)
    expect(await enforceElevenLabsRateLimits(makeContainer({}), req, [{ config: ELEVENLABS_RATE_LIMITS.toolPerIp, key: 'ip' }])).toBeNull()
  })

  it('fails open and reports telemetry safely even when the limiter and telemetry throw', async () => {
    const reported: string[] = []
    const unregister = registerTelemetryErrorReporter((_err, ctx) => {
      reported.push(ctx?.code ?? '')
      throw new Error('telemetry sink failure')
    })
    try {
      const brokenLimiter = {
        trustProxyDepth: 0,
        consume: jest.fn(async () => {
          throw new Error('redis down')
        }),
      }
      const req = new Request('https://om.test/x', { method: 'POST' })
      const result = await enforceElevenLabsRateLimits(
        makeContainer({ rateLimiterService: brokenLimiter }),
        req,
        [{ config: ELEVENLABS_RATE_LIMITS.toolPerIp, key: 'ip' }],
      )
      expect(result).toBeNull()
      expect(reported).toEqual(['elevenlabs.rate_limit_failed'])
    } finally {
      unregister()
    }
  })
})

describe('post-call route key registry', () => {
  it('inserts each well-formed key once with on-conflict-do-nothing', async () => {
    const execute = jest.fn(async () => [])
    const count = await registerPostCallRouteKeys({ execute } as never, [ROUTE_KEY, ROUTE_KEY, null, 'short', undefined], { tenantId: TENANT, organizationId: ORG })
    expect(count).toBe(1)
    expect(execute).toHaveBeenCalledTimes(1)
    const [sql, params] = execute.mock.calls[0] as unknown as [string, unknown[]]
    expect(sql).toContain('on conflict ("route_key") do nothing')
    expect(params).toEqual([ROUTE_KEY, TENANT, ORG])
  })

  it('syncs the API-key-derived key and the key stored at webhook registration', async () => {
    const execute = jest.fn(async () => [])
    const stored = 'stored_route_key_123456'
    const store = {
      getRaw: jest.fn(async (id: string) => (id === ELEVENLABS_INTEGRATION_ID ? { apiKey: API_KEY } : id === ELEVENLABS_RUNTIME_STATE_ID ? { postCallWebhookRouteKey: stored } : null)),
    }
    await syncPostCallRouteKeys({ execute } as never, store, { tenantId: TENANT, organizationId: ORG })
    expect(execute.mock.calls.map((call) => (call as unknown as [string, unknown[]])[1][0])).toEqual([ROUTE_KEY, stored])
  })

  it('looks a key up only when it is well-formed', async () => {
    mockFindOne.mockResolvedValueOnce(Object.assign(new ElevenLabsWebhookRouteKey(), { routeKey: ROUTE_KEY, tenantId: TENANT, organizationId: ORG }))
    expect(await findPostCallRouteKey({} as never, ROUTE_KEY)).toEqual({ routeKey: ROUTE_KEY, tenantId: TENANT, organizationId: ORG })
    expect(await findPostCallRouteKey({} as never, 'bad key')).toBeNull()
    expect(mockFindOne).toHaveBeenCalledTimes(1)
  })

  it('the credentials subscriber registers keys for ElevenLabs only', async () => {
    const execute = jest.fn(async () => [])
    const em = { fork: () => em, execute }
    const ctx = makeContainer({
      em,
      integrationCredentialsService: { getRaw: jest.fn(async (id: string) => (id === ELEVENLABS_INTEGRATION_ID ? { apiKey: API_KEY } : {})) },
    })
    await registerRouteKeysSubscriber({ integrationId: 'stripe', tenantId: TENANT, organizationId: ORG }, ctx)
    expect(execute).not.toHaveBeenCalled()
    await registerRouteKeysSubscriber({ integrationId: ELEVENLABS_INTEGRATION_ID, tenantId: TENANT, organizationId: ORG }, ctx)
    expect(execute).toHaveBeenCalledWith(expect.any(String), [ROUTE_KEY, TENANT, ORG])
  })

  it('the env preset registers the route key of the applied API key', async () => {
    const registerRouteKey = jest.fn(async () => undefined)
    await applyElevenLabsEnvPreset({
      credentialsService: { getRaw: jest.fn(async () => null), save: jest.fn(async () => undefined) },
      integrationStateService: { upsert: jest.fn(async () => undefined) },
      scope: { tenantId: TENANT, organizationId: ORG },
      env: { OM_ELEVENLABS_API_KEY: API_KEY },
      registerRouteKey,
    })
    expect(registerRouteKey).toHaveBeenCalledWith(API_KEY, { tenantId: TENANT, organizationId: ORG })
  })
})

describe('post-call webhook route', () => {
  it('rejects an unknown route key with 401 without reading the body', async () => {
    const { limiter, calls } = makeLimiter()
    const em = { fork: () => em }
    mockContainer = makeContainer({ rateLimiterService: limiter, em })
    mockFindOne.mockResolvedValue(null)
    const body = JSON.stringify({ type: 'post_call_transcription', data: { conversation_id: 'conv' } })
    const req = new Request(`https://om.test/api/elevenlabs/webhooks/post-call/${ROUTE_KEY}`, {
      method: 'POST',
      body,
      headers: {
        'x-forwarded-for': '198.51.100.2',
        'elevenlabs-signature': signPostCallPayload('whsec_unknown', body),
      },
    })
    const response = await postCallWebhook(req, routeParams({ credentialRouteKey: ROUTE_KEY }))
    expect(response.status).toBe(401)
    expect(await response.json()).toEqual({ ok: false, code: 'verification_failed', error: 'Webhook verification failed.' })
    expect(req.bodyUsed).toBe(false)
    expect(calls.map((call) => call.prefix)).toEqual(['elevenlabs:post-call:ip'])
    expect(calls[0].key).toBe('198.51.100.2')
  })

  it('applies the per-IP ceiling before any lookup when a trusted client IP is present', async () => {
    const { limiter } = makeLimiter('elevenlabs:post-call:ip')
    const em = { fork: () => em }
    mockContainer = makeContainer({ rateLimiterService: limiter, em })
    const response = await postCallWebhook(
      new Request('https://om.test/x', {
        method: 'POST',
        body: '{}',
        headers: { 'x-forwarded-for': '203.0.113.7' },
      }),
      routeParams({ credentialRouteKey: ROUTE_KEY }),
    )
    expect(response.status).toBe(429)
    expect(mockFindOne).not.toHaveBeenCalled()
  })
})

describe('server-tool route', () => {
  it('applies per-IP and per-route-key ceilings before the binding lookup when a trusted client IP is present', async () => {
    const { limiter, calls } = makeLimiter('elevenlabs:tool:route')
    const em = { fork: () => em }
    mockContainer = makeContainer({ rateLimiterService: limiter, em })
    const response = await toolRoute(
      new Request('https://om.test/x', {
        method: 'POST',
        body: '{}',
        headers: { 'x-om-tool-secret': 'omts_x', 'x-forwarded-for': '203.0.113.7' },
      }),
      routeParams({ routeKey: 'route_key_abcdefghijkl', toolName: 'customers.search' }),
    )
    expect(response.status).toBe(429)
    expect(calls).toEqual([
      { key: '203.0.113.7', prefix: 'elevenlabs:tool:ip' },
      { key: 'route_key_abcdefghijkl', prefix: 'elevenlabs:tool:route' },
    ])
    expect(mockFindOne).not.toHaveBeenCalled()
  })
})

describe('invitee routes', () => {
  function inviteeContainer(limiterDeny: string | null = null) {
    const { limiter } = makeLimiter(limiterDeny)
    const em = { fork: () => em }
    mockContainer = makeContainer({
      rateLimiterService: limiter,
      em,
      integrationStateService: { isEnabled: jest.fn(async () => true) },
    })
  }

  async function call(options: { body?: string; headers?: Record<string, string> } = {}) {
    const req = new Request(`https://om.test/api/elevenlabs/conversations/${CONVERSATION_ID}/accept`, {
      method: 'POST',
      body: options.body ?? '{}',
      headers: options.headers,
    })
    return resolveInviteeRoute(req, routeParams({ id: CONVERSATION_ID }))
  }

  async function failure(result: Awaited<ReturnType<typeof resolveInviteeRoute>>) {
    if (result.ok) throw new Error('[internal] expected a failure')
    return { status: result.response.status, body: await result.response.json() }
  }

  it('answers unknown, unauthenticated and wrong-invitee requests identically', async () => {
    inviteeContainer()
    mockFindOne.mockResolvedValue(null)
    const unknown = await failure(await call({ headers: { 'x-om-conversation-link': generateLinkToken() } }))
    mockFindOne.mockResolvedValue(conversationRecord())
    const anonymous = await failure(await call())
    mockFindOne.mockResolvedValue(conversationRecord())
    mockAuth.mockResolvedValueOnce({ sub: '99999999-9999-4999-8999-999999999999', tenantId: TENANT })
    const otherUser = await failure(await call({ headers: { authorization: 'Bearer other-user-jwt' } }))
    expect(mockAuth).toHaveBeenCalledTimes(1)
    mockFindOne.mockResolvedValue(conversationRecord({ inviteeKind: 'link', inviteeRef: hashLinkToken(generateLinkToken()) }))
    const wrongLink = await failure(await call({ headers: { 'x-om-conversation-link': generateLinkToken() } }))
    expect(unknown).toEqual({ status: 404, body: { ok: false, code: 'conversation_not_found', error: 'Conversation not found.' } })
    expect(anonymous).toEqual(unknown)
    expect(otherUser).toEqual(unknown)
    expect(wrongLink).toEqual(unknown)
  })

  it('lets the bound invitee through with a link token from the body', async () => {
    inviteeContainer()
    const token = generateLinkToken()
    mockFindOne.mockResolvedValueOnce(conversationRecord({ inviteeKind: 'link', inviteeRef: hashLinkToken(token) }))
    const result = await call({ body: JSON.stringify({ token }) })
    expect(result.ok).toBe(true)
  })

  it('refuses a body over 4 KB with 413 and rate-limits per IP before any lookup when a trusted IP is present', async () => {
    inviteeContainer()
    const tooLarge = await failure(await call({ body: JSON.stringify({ token: 'x'.repeat(INVITEE_MAX_BODY_BYTES) }) }))
    expect(tooLarge.status).toBe(413)
    inviteeContainer('elevenlabs:invitee:ip')
    const limited = await failure(await call({ headers: { 'x-forwarded-for': '203.0.113.7' } }))
    expect(limited.status).toBe(429)
    expect(mockFindOne).not.toHaveBeenCalled()
  })
})

describe('trustProxyDepth=0 bucket isolation and staff link limiter (#14664)', () => {
  const OTHER_TENANT = '55555555-5555-4555-8555-555555555555'
  const OTHER_ORG = '66666666-6666-4666-8666-666666666666'
  const OTHER_CONVERSATION_ID = '77777777-7777-4777-8777-777777777777'
  const OTHER_USER = '88888888-8888-4888-8888-888888888888'
  const POST_CALL_SECRET = 'whsec_test_post_call_secret'
  const OTHER_API_KEY = 'xi_route_key_other'
  const OTHER_ROUTE_KEY = computeCredentialRouteKey(OTHER_API_KEY)
  const TOOL_ROUTE_KEY = 'rk_0123456789abcdefghijklmnop'
  const OTHER_TOOL_ROUTE_KEY = 'rk_zyxwvutsrqponmlkjihgfedcba'
  const TOOL_SECRET = 'omts_valid_tool_secret'

  let activeLimiter: object | null = null

  function createStatefulLimiter(trustProxyDepth: number) {
    const counts = new Map<string, number>()
    const limiter = {
      trustProxyDepth,
      consume: jest.fn(async (key: string, config: { points: number; duration: number; keyPrefix?: string }) => {
        const bucketKey = `${config.keyPrefix ?? ''}:${key}`
        const nextCount = (counts.get(bucketKey) ?? 0) + 1
        counts.set(bucketKey, nextCount)
        const allowed = nextCount <= config.points
        return {
          allowed,
          remainingPoints: Math.max(0, config.points - nextCount),
          msBeforeNext: allowed ? 0 : config.duration * 1000,
          consumedPoints: nextCount,
        }
      }),
      get: jest.fn(async (key: string, config: { points: number; duration: number; keyPrefix?: string }) => {
        const bucketKey = `${config.keyPrefix ?? ''}:${key}`
        const consumed = counts.get(bucketKey)
        if (!consumed) return null
        const remainingPoints = Math.max(0, config.points - consumed)
        return {
          allowed: remainingPoints > 0,
          remainingPoints,
          msBeforeNext: remainingPoints > 0 ? 0 : config.duration * 1000,
          consumedPoints: consumed,
        }
      }),
      reward: jest.fn(async (key: string, points: number, config: { points: number; duration: number; keyPrefix?: string }) => {
        const bucketKey = `${config.keyPrefix ?? ''}:${key}`
        const nextCount = Math.max(0, (counts.get(bucketKey) ?? 0) - points)
        counts.set(bucketKey, nextCount)
        return {
          allowed: true,
          remainingPoints: Math.max(0, config.points - nextCount),
          msBeforeNext: 0,
          consumedPoints: nextCount,
        }
      }),
    }
    activeLimiter = limiter
    return { counts, limiter }
  }

  afterEach(() => {
    resetUntrustedAdmissionState(activeLimiter)
    activeLimiter = null
  })

  it('invitee routes at trustProxyDepth=0 allow valid link tokens after bad requests exhaust the shared failure bucket, and still 429 bad requests', async () => {
    const { counts, limiter } = createStatefulLimiter(0)
    const em = { fork: () => em }
    const validToken = generateLinkToken()
    const validConversation = conversationRecord({
      id: CONVERSATION_ID,
      inviteeKind: 'link',
      inviteeRef: hashLinkToken(validToken),
    })
    const otherToken = generateLinkToken()
    const otherConversation = conversationRecord({
      id: OTHER_CONVERSATION_ID,
      tenantId: OTHER_TENANT,
      organizationId: OTHER_ORG,
      inviteeKind: 'link',
      inviteeRef: hashLinkToken(otherToken),
    })
    mockContainer = makeContainer({
      rateLimiterService: limiter,
      em,
      integrationStateService: { isEnabled: jest.fn(async () => true) },
    })
    mockFindOne.mockImplementation(async (_em: unknown, _entity: unknown, where: { id?: string }) => {
      if (where.id === CONVERSATION_ID) return validConversation
      if (where.id === OTHER_CONVERSATION_ID) return otherConversation
      return null
    })

    // Exhaust the shared unverified bucket (60 failed requests) with wrong tokens and missing credentials.
    const repeatedWrongToken = generateLinkToken()
    for (let attempt = 0; attempt < 60; attempt += 1) {
      const req = new Request(`https://om.test/api/elevenlabs/conversations/${CONVERSATION_ID}/decline`, {
        method: 'POST',
        body: '{}',
        headers: {
          'x-forwarded-for': `198.51.100.${(attempt % 200) + 1}`,
          'user-agent': `flood-agent/${attempt}`,
          ...(attempt < 30 ? {} : { 'x-om-conversation-link': repeatedWrongToken }),
        },
      })
      const result = await resolveInviteeRoute(req, routeParams({ id: CONVERSATION_ID }))
      expect(result.ok).toBe(false)
      if (!result.ok) expect(result.response.status).toBe(404)
    }

    // Valid call with the real link token still succeeds and refunds its admission token.
    const validResult = await resolveInviteeRoute(
      new Request(`https://om.test/api/elevenlabs/conversations/${CONVERSATION_ID}/accept`, {
        method: 'POST',
        body: JSON.stringify({ token: validToken }),
      }),
      routeParams({ id: CONVERSATION_ID }),
    )
    expect(validResult.ok).toBe(true)
    expect(counts.get('elevenlabs:invitee:admission:invitee') ?? 0).toBe(0)

    // One more bad request (replayed wrong token, even with rotating unrelated cookies, or missing credentials) gets 429 without DB lookups.
    mockFindOne.mockClear()
    const replayedWrong = await resolveInviteeRoute(
      new Request(`https://om.test/api/elevenlabs/conversations/${CONVERSATION_ID}/decline`, {
        method: 'POST',
        body: '{}',
        headers: {
          'x-om-conversation-link': repeatedWrongToken,
          'x-forwarded-for': '203.0.113.55',
          cookie: 'unrelated=rotate-1; pad=abc',
        },
      }),
      routeParams({ id: CONVERSATION_ID }),
    )
    expect(replayedWrong.ok).toBe(false)
    if (!replayedWrong.ok) expect(replayedWrong.response.status).toBe(429)
    expect(mockFindOne).not.toHaveBeenCalled()

    const anonymousAfterExhaustion = await resolveInviteeRoute(
      new Request(`https://om.test/api/elevenlabs/conversations/${OTHER_CONVERSATION_ID}/decline`, {
        method: 'POST',
        body: '{}',
      }),
      routeParams({ id: OTHER_CONVERSATION_ID }),
    )
    expect(anonymousAfterExhaustion.ok).toBe(false)
    if (!anonymousAfterExhaustion.ok) expect(anonymousAfterExhaustion.response.status).toBe(429)

    // Verified per-conversation buckets isolate tenants from each other.
    for (let attempt = 0; attempt < 59; attempt += 1) {
      const ok = await resolveInviteeRoute(
        new Request(`https://om.test/api/elevenlabs/conversations/${CONVERSATION_ID}/accept`, {
          method: 'POST',
          body: JSON.stringify({ token: validToken }),
        }),
        routeParams({ id: CONVERSATION_ID }),
      )
      expect(ok.ok).toBe(true)
    }
    const convALimited = await resolveInviteeRoute(
      new Request(`https://om.test/api/elevenlabs/conversations/${CONVERSATION_ID}/accept`, {
        method: 'POST',
        body: JSON.stringify({ token: validToken }),
      }),
      routeParams({ id: CONVERSATION_ID }),
    )
    expect(convALimited.ok).toBe(false)
    if (!convALimited.ok) expect(convALimited.response.status).toBe(429)

    const convBAllowed = await resolveInviteeRoute(
      new Request(`https://om.test/api/elevenlabs/conversations/${OTHER_CONVERSATION_ID}/accept`, {
        method: 'POST',
        body: JSON.stringify({ token: otherToken }),
      }),
      routeParams({ id: OTHER_CONVERSATION_ID }),
    )
    expect(convBAllowed.ok).toBe(true)

    // Bound authenticated user is not colliding with another user's failed attempt fingerprint.
    const userConversationId = '99999999-9999-4999-8999-999999999999'
    const userConversation = conversationRecord({
      id: userConversationId,
      inviteeKind: 'user',
      inviteeRef: USER,
    })
    mockFindOne.mockImplementation(async (_em: unknown, _entity: unknown, where: { id?: string }) =>
      where.id === userConversationId ? userConversation : null,
    )
    mockAuth.mockResolvedValueOnce({ sub: OTHER_USER, tenantId: TENANT })
    const wrongUser = await resolveInviteeRoute(
      new Request(`https://om.test/api/elevenlabs/conversations/${userConversationId}/accept`, {
        method: 'POST',
        body: '{}',
        headers: { authorization: 'Bearer wrong-user-jwt' },
      }),
      routeParams({ id: userConversationId }),
    )
    expect(wrongUser.ok).toBe(false)
    if (!wrongUser.ok) expect(wrongUser.response.status).toBe(429)

    mockAuth.mockResolvedValueOnce({ sub: USER, tenantId: TENANT })
    const boundUser = await resolveInviteeRoute(
      new Request(`https://om.test/api/elevenlabs/conversations/${userConversationId}/accept`, {
        method: 'POST',
        body: '{}',
        headers: { authorization: 'Bearer bound-user-jwt' },
      }),
      routeParams({ id: userConversationId }),
    )
    expect(boundUser.ok).toBe(true)

    // Rotating bogus API keys are bounded by inviteeAdmission (10/10s) and never invoke getAuthFromRequest once denied.
    mockAuth.mockClear()
    mockAuth.mockResolvedValue(null)
    for (let attempt = 0; attempt < 9; attempt += 1) {
      const denied = await resolveInviteeRoute(
        new Request(`https://om.test/api/elevenlabs/conversations/${userConversationId}/accept`, {
          method: 'POST',
          body: '{}',
          headers: { 'x-api-key': `omk_bogus_${attempt}` },
        }),
        routeParams({ id: userConversationId }),
      )
      expect(denied.ok).toBe(false)
      if (!denied.ok) expect(denied.response.status).toBe(429)
    }
    mockAuth.mockClear()
    const overflowApiKey = await resolveInviteeRoute(
      new Request(`https://om.test/api/elevenlabs/conversations/${userConversationId}/accept`, {
        method: 'POST',
        body: '{}',
        headers: { 'x-api-key': 'omk_bogus_overflow' },
      }),
      routeParams({ id: userConversationId }),
    )
    expect(overflowApiKey.ok).toBe(false)
    if (!overflowApiKey.ok) expect(overflowApiKey.response.status).toBe(429)
    expect(mockAuth).not.toHaveBeenCalled()
  })

  it('invitee route releases the admission concurrency slot when em resolution throws at trustProxyDepth=0', async () => {
    const { limiter } = createStatefulLimiter(0)
    const token = generateLinkToken()
    const conv = conversationRecord({ inviteeKind: 'link', inviteeRef: hashLinkToken(token) })
    const healthyEm = { fork: () => healthyEm }
    const brokenEm = { fork: () => { throw new Error('em fork failed') } }
    let currentEm: { fork: () => unknown } = healthyEm
    mockContainer = makeContainer({
      rateLimiterService: limiter,
      em: { fork: () => currentEm.fork() },
      integrationStateService: { isEnabled: jest.fn(async () => true) },
    })
    mockFindOne.mockResolvedValue(conv)

    for (let attempt = 0; attempt < 60; attempt += 1) {
      await resolveInviteeRoute(
        new Request(`https://om.test/api/elevenlabs/conversations/${CONVERSATION_ID}/accept`, { method: 'POST', body: '{}' }),
        routeParams({ id: CONVERSATION_ID }),
      )
    }

    currentEm = brokenEm
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await expect(
        resolveInviteeRoute(
          new Request(`https://om.test/api/elevenlabs/conversations/${CONVERSATION_ID}/accept`, {
            method: 'POST',
            body: '{}',
            headers: { 'x-om-conversation-link': generateLinkToken() },
          }),
          routeParams({ id: CONVERSATION_ID }),
        ),
      ).rejects.toThrow('em fork failed')
    }

    currentEm = healthyEm
    const validAfterErrors = await resolveInviteeRoute(
      new Request(`https://om.test/api/elevenlabs/conversations/${CONVERSATION_ID}/accept`, {
        method: 'POST',
        body: '{}',
        headers: { 'x-om-conversation-link': token },
      }),
      routeParams({ id: CONVERSATION_ID }),
    )
    expect(validAfterErrors.ok).toBe(true)
  })

  it('invitee route does not charge unverified failures or poison negative fingerprints on transient auth resolution errors at trustProxyDepth=0', async () => {
    const { counts, limiter } = createStatefulLimiter(0)
    const em = { fork: () => em }
    const userConversation = conversationRecord({ inviteeKind: 'user', inviteeRef: USER })
    mockContainer = makeContainer({
      rateLimiterService: limiter,
      em,
      integrationStateService: { isEnabled: jest.fn(async () => true) },
    })
    mockFindOne.mockResolvedValue(userConversation)

    mockAuthDetailed.mockResolvedValueOnce({ auth: null, status: 'error' })
    const transientFail = await resolveInviteeRoute(
      new Request(`https://om.test/api/elevenlabs/conversations/${CONVERSATION_ID}/accept`, {
        method: 'POST',
        body: '{}',
        headers: { authorization: 'Bearer bound-user-transient-jwt' },
      }),
      routeParams({ id: CONVERSATION_ID }),
    )
    expect(transientFail.ok).toBe(false)
    if (!transientFail.ok) expect(transientFail.response.status).toBe(404)
    expect(counts.size).toBe(0)

    // Exhaust the unverified bucket afterward and verify the exact same Bearer token was NOT cached as negative.
    for (let attempt = 0; attempt < 60; attempt += 1) {
      await resolveInviteeRoute(
        new Request(`https://om.test/api/elevenlabs/conversations/${CONVERSATION_ID}/accept`, {
          method: 'POST',
          body: '{}',
        }),
        routeParams({ id: CONVERSATION_ID }),
      )
    }

    mockAuth.mockResolvedValueOnce({ sub: USER, tenantId: TENANT })
    const recovered = await resolveInviteeRoute(
      new Request(`https://om.test/api/elevenlabs/conversations/${CONVERSATION_ID}/accept`, {
        method: 'POST',
        body: '{}',
        headers: { authorization: 'Bearer bound-user-transient-jwt' },
      }),
      routeParams({ id: CONVERSATION_ID }),
    )
    expect(recovered.ok).toBe(true)
  })

  it('post-call webhook at trustProxyDepth=0 isolates valid signed webhooks from unverified floods and charges postCallGlobal only after verification', async () => {
    const { counts, limiter } = createStatefulLimiter(0)
    const persist = jest.fn(() => ({ flush: jest.fn(async () => undefined) }))
    const create = jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ id: 'receipt-1', ...data }))
    const em = { fork: () => em, persist, create, clear: jest.fn() }
    const credentialsService = {
      getRaw: jest.fn(async (id: string, scope: { tenantId: string }) => {
        if (id === ELEVENLABS_INTEGRATION_ID) {
          return {
            apiKey: scope.tenantId === TENANT ? API_KEY : OTHER_API_KEY,
            postCallWebhookSecret: POST_CALL_SECRET,
          }
        }
        return {}
      }),
    }
    mockContainer = makeContainer({
      rateLimiterService: limiter,
      em,
      integrationStateService: { isEnabled: jest.fn(async () => true) },
      integrationCredentialsService: credentialsService,
    })
    mockFindOne.mockImplementation(async (_em: unknown, entity: unknown, where: Record<string, unknown>) => {
      if (entity === ElevenLabsWebhookRouteKey) {
        if (where.routeKey === ROUTE_KEY) {
          return Object.assign(new ElevenLabsWebhookRouteKey(), { routeKey: ROUTE_KEY, tenantId: TENANT, organizationId: ORG })
        }
        if (where.routeKey === OTHER_ROUTE_KEY) {
          return Object.assign(new ElevenLabsWebhookRouteKey(), { routeKey: OTHER_ROUTE_KEY, tenantId: OTHER_TENANT, organizationId: OTHER_ORG })
        }
        return null
      }
      if (entity === ElevenLabsConversation) {
        if (where.remoteConversationId === 'conv_valid') {
          return conversationRecord({ remoteConversationId: 'conv_valid' })
        }
        if (where.remoteConversationId === 'conv_other') {
          return conversationRecord({
            id: OTHER_CONVERSATION_ID,
            tenantId: OTHER_TENANT,
            organizationId: OTHER_ORG,
            remoteConversationId: 'conv_other',
          })
        }
        return null
      }
      if (entity === ElevenLabsWebhookReceipt) return null
      return null
    })

    const payload = JSON.stringify({ type: 'post_call_transcription', data: { conversation_id: 'conv_valid' } })
    const wrongSig = signPostCallPayload('whsec_wrong', payload)

    // Exhaust the shared unverified bucket (300 failed requests: 150 missing signature + 150 wrong signature).
    for (let attempt = 0; attempt < 300; attempt += 1) {
      const req = new Request(`https://om.test/api/elevenlabs/webhooks/post-call/${ROUTE_KEY}`, {
        method: 'POST',
        body: payload,
        headers: {
          'x-forwarded-for': `198.51.100.${(attempt % 200) + 1}`,
          ...(attempt < 150 ? {} : { 'elevenlabs-signature': wrongSig }),
        },
      })
      const res = await postCallWebhook(req, routeParams({ credentialRouteKey: ROUTE_KEY }))
      expect(res.status).toBe(401)
    }

    // postCallGlobal must NOT have been charged by unverified traffic.
    expect(counts.get('elevenlabs:post-call:global:all') ?? 0).toBe(0)

    // A validly signed post-call delivery still succeeds with 200.
    const validRes = await postCallWebhook(
      new Request(`https://om.test/api/elevenlabs/webhooks/post-call/${ROUTE_KEY}`, {
        method: 'POST',
        body: payload,
        headers: { 'elevenlabs-signature': signPostCallPayload(POST_CALL_SECRET, payload) },
      }),
      routeParams({ credentialRouteKey: ROUTE_KEY }),
    )
    expect(validRes.status).toBe(200)
    expect(await validRes.json()).toEqual({ ok: true, status: 'accepted' })
    expect(mockEnqueuePostCall).toHaveBeenCalledTimes(1)
    expect(counts.get('elevenlabs:post-call:global:all')).toBe(1)
    expect(counts.get('elevenlabs:post-call:admission:post-call') ?? 0).toBe(0)

    // One more bad request gets 429 without DB work.
    mockFindOne.mockClear()
    const badAfterExhaustion = await postCallWebhook(
      new Request(`https://om.test/api/elevenlabs/webhooks/post-call/${ROUTE_KEY}`, {
        method: 'POST',
        body: payload,
        headers: { 'elevenlabs-signature': wrongSig },
      }),
      routeParams({ credentialRouteKey: ROUTE_KEY }),
    )
    expect(badAfterExhaustion.status).toBe(429)
    expect(mockFindOne).not.toHaveBeenCalled()

    // Verified per-route-key buckets isolate tenants at depth=0.
    for (let attempt = 0; attempt < 299; attempt += 1) {
      const ok = await postCallWebhook(
        new Request(`https://om.test/api/elevenlabs/webhooks/post-call/${ROUTE_KEY}`, {
          method: 'POST',
          body: payload,
          headers: { 'elevenlabs-signature': signPostCallPayload(POST_CALL_SECRET, payload) },
        }),
        routeParams({ credentialRouteKey: ROUTE_KEY }),
      )
      expect(ok.status).toBe(200)
    }
    const routeALimited = await postCallWebhook(
      new Request(`https://om.test/api/elevenlabs/webhooks/post-call/${ROUTE_KEY}`, {
        method: 'POST',
        body: payload,
        headers: { 'elevenlabs-signature': signPostCallPayload(POST_CALL_SECRET, payload) },
      }),
      routeParams({ credentialRouteKey: ROUTE_KEY }),
    )
    expect(routeALimited.status).toBe(429)

    const otherPayload = JSON.stringify({ type: 'post_call_transcription', data: { conversation_id: 'conv_other' } })
    const routeBAllowed = await postCallWebhook(
      new Request(`https://om.test/api/elevenlabs/webhooks/post-call/${OTHER_ROUTE_KEY}`, {
        method: 'POST',
        body: otherPayload,
        headers: { 'elevenlabs-signature': signPostCallPayload(POST_CALL_SECRET, otherPayload) },
      }),
      routeParams({ credentialRouteKey: OTHER_ROUTE_KEY }),
    )
    expect(routeBAllowed.status).toBe(200)
  })

  it('post-call webhook at trustProxyDepth=1 does not let multi-IP unverified floods consume postCallGlobal', async () => {
    const { counts, limiter } = createStatefulLimiter(1)
    const em = { fork: () => em }
    mockContainer = makeContainer({ rateLimiterService: limiter, em })
    mockFindOne.mockResolvedValue(null)

    for (let ipIndex = 1; ipIndex <= 5; ipIndex += 1) {
      const body = '{}'
      const res = await postCallWebhook(
        new Request(`https://om.test/api/elevenlabs/webhooks/post-call/${ROUTE_KEY}`, {
          method: 'POST',
          body,
          headers: {
            'x-forwarded-for': `198.51.100.${ipIndex}`,
            'elevenlabs-signature': signPostCallPayload('whsec_wrong', body),
          },
        }),
        routeParams({ credentialRouteKey: ROUTE_KEY }),
      )
      expect(res.status).toBe(401)
    }

    expect(counts.get('elevenlabs:post-call:global:all') ?? 0).toBe(0)
  })

  it('server-tool route at trustProxyDepth=0 isolates valid tool secrets from wrong-secret floods and still 429s bad requests', async () => {
    const { counts, limiter } = createStatefulLimiter(0)
    const execute = jest.fn(async () => ({ ok: true, result: { matched: 1 } }))
    const em = { fork: () => em }
    const bindingA = Object.assign(new ElevenLabsAgentBinding(), {
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      tenantId: TENANT,
      organizationId: ORG,
      routeKey: TOOL_ROUTE_KEY,
      allowedTools: ['customers.search'],
      isActive: true,
    })
    const bindingB = Object.assign(new ElevenLabsAgentBinding(), {
      id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      tenantId: OTHER_TENANT,
      organizationId: OTHER_ORG,
      routeKey: OTHER_TOOL_ROUTE_KEY,
      allowedTools: ['customers.search'],
      isActive: true,
    })
    const activeConvA = conversationRecord({
      bindingId: bindingA.id,
      agentRunId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      remoteConversationId: 'conv_tool_a',
      status: 'in_progress',
      context: { variables: {}, subject: null, dynamicVariables: {} },
    })
    const activeConvB = conversationRecord({
      id: OTHER_CONVERSATION_ID,
      tenantId: OTHER_TENANT,
      organizationId: OTHER_ORG,
      bindingId: bindingB.id,
      agentRunId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      remoteConversationId: 'conv_tool_b',
      status: 'in_progress',
      context: { variables: {}, subject: null, dynamicVariables: {} },
    })
    mockContainer = makeContainer({
      rateLimiterService: limiter,
      em,
      integrationCredentialsService: {
        getRaw: jest.fn(async (id: string) =>
          id === ELEVENLABS_INTEGRATION_ID ? { apiKey: API_KEY, toolSecret: TOOL_SECRET } : {},
        ),
      },
      integrationStateService: { isEnabled: jest.fn(async () => true) },
      agentExternalToolGateway: { execute },
    })
    mockFindOne.mockImplementation(async (_em: unknown, entity: unknown, where: Record<string, unknown>) => {
      if (entity === ElevenLabsAgentBinding) {
        if (where.routeKey === TOOL_ROUTE_KEY) return bindingA
        if (where.routeKey === OTHER_TOOL_ROUTE_KEY) return bindingB
        return null
      }
      if (entity === ElevenLabsConversation) {
        if (where.remoteConversationId === 'conv_tool_a') return activeConvA
        if (where.remoteConversationId === 'conv_tool_b') return activeConvB
        return null
      }
      return null
    })

    // Exhaust the shared unverified bucket (600 bad requests: wrong secret on valid key + missing secret).
    for (let attempt = 0; attempt < 600; attempt += 1) {
      const res = await toolRoute(
        new Request('https://om.test/api/elevenlabs/b/x/tools/customers.search', {
          method: 'POST',
          body: '{}',
          headers: attempt < 300 ? {} : { 'x-om-tool-secret': 'omts_wrong_secret' },
        }),
        routeParams({ routeKey: TOOL_ROUTE_KEY, toolName: 'customers.search' }),
      )
      expect(res.status).toBe(401)
    }

    // Wrong secrets did NOT charge the binding's hashed verified bucket, and raw routeKey is never used as a bucket key.
    const bindingABucketKey = buildElevenLabsScopedBucketKey([TENANT, ORG, bindingA.id])
    expect(counts.get(`elevenlabs:tool:route:${bindingABucketKey}`) ?? 0).toBe(0)
    expect(counts.get(`elevenlabs:tool:route:${TOOL_ROUTE_KEY}`) ?? 0).toBe(0)

    // Valid tool secret call succeeds with 200 and executes the gateway.
    const validRes = await toolRoute(
      new Request('https://om.test/api/elevenlabs/b/x/tools/customers.search', {
        method: 'POST',
        body: JSON.stringify({ conversation_id: 'conv_tool_a', query: 'ada' }),
        headers: { 'x-om-tool-secret': TOOL_SECRET },
      }),
      routeParams({ routeKey: TOOL_ROUTE_KEY, toolName: 'customers.search' }),
    )
    expect(validRes.status).toBe(200)
    expect(await validRes.json()).toEqual({ ok: true, result: { matched: 1 } })
    expect(counts.get('elevenlabs:tool:admission:tool') ?? 0).toBe(0)
    expect(counts.get(`elevenlabs:tool:route:${bindingABucketKey}`)).toBe(1)
    expect([...counts.keys()].some((key) => key.includes(TOOL_ROUTE_KEY))).toBe(false)

    // One more bad request gets 429 pre-DB.
    mockFindOne.mockClear()
    const badAfterExhaustion = await toolRoute(
      new Request('https://om.test/api/elevenlabs/b/x/tools/customers.search', {
        method: 'POST',
        body: '{}',
        headers: { 'x-om-tool-secret': 'omts_wrong_secret' },
      }),
      routeParams({ routeKey: TOOL_ROUTE_KEY, toolName: 'customers.search' }),
    )
    expect(badAfterExhaustion.status).toBe(429)
    expect(mockFindOne).not.toHaveBeenCalled()

    // Verified per-route-key buckets isolate bindings across tenants.
    for (let attempt = 0; attempt < 239; attempt += 1) {
      const ok = await toolRoute(
        new Request('https://om.test/api/elevenlabs/b/x/tools/customers.search', {
          method: 'POST',
          body: JSON.stringify({ conversation_id: 'conv_tool_a', query: 'ada' }),
          headers: { 'x-om-tool-secret': TOOL_SECRET },
        }),
        routeParams({ routeKey: TOOL_ROUTE_KEY, toolName: 'customers.search' }),
      )
      expect(ok.status).toBe(200)
    }
    const bindingALimited = await toolRoute(
      new Request('https://om.test/api/elevenlabs/b/x/tools/customers.search', {
        method: 'POST',
        body: JSON.stringify({ conversation_id: 'conv_tool_a', query: 'ada' }),
        headers: { 'x-om-tool-secret': TOOL_SECRET },
      }),
      routeParams({ routeKey: TOOL_ROUTE_KEY, toolName: 'customers.search' }),
    )
    expect(bindingALimited.status).toBe(429)

    const bindingBAllowed = await toolRoute(
      new Request('https://om.test/api/elevenlabs/b/x/tools/customers.search', {
        method: 'POST',
        body: JSON.stringify({ conversation_id: 'conv_tool_b', query: 'ada' }),
        headers: { 'x-om-tool-secret': TOOL_SECRET },
      }),
      routeParams({ routeKey: OTHER_TOOL_ROUTE_KEY, toolName: 'customers.search' }),
    )
    expect(bindingBAllowed.status).toBe(200)
  })

  it('staff conversations/[id]/link uses its own per-user bucket isolated from invitee floods and other users at trustProxyDepth=0', async () => {
    const { counts, limiter } = createStatefulLimiter(0)
    const em = { fork: () => em }
    const linkConversation = conversationRecord({
      inviteeKind: 'link',
      inviteeRef: hashLinkToken(generateLinkToken()),
    })
    mockContainer = makeContainer({
      rateLimiterService: limiter,
      em,
      integrationStateService: { isEnabled: jest.fn(async () => true) },
      integrationCredentialsService: { getRaw: jest.fn() },
      elevenLabsClientFactory: jest.fn(),
      commandBus: { execute: jest.fn(async () => ({ result: undefined })) },
    })
    mockFindOne.mockResolvedValue(linkConversation)

    // Exhaust the public invitee unverified bucket with 60 anonymous requests first.
    for (let attempt = 0; attempt < 60; attempt += 1) {
      const res = await resolveInviteeRoute(
        new Request(`https://om.test/api/elevenlabs/conversations/${CONVERSATION_ID}/decline`, {
          method: 'POST',
          body: '{}',
        }),
        routeParams({ id: CONVERSATION_ID }),
      )
      expect(res.ok).toBe(false)
    }

    // Authenticated staff user can still reissue links and gets their own 60/60s per-user bucket.
    mockAuth.mockResolvedValue({ sub: USER, tenantId: TENANT, orgId: ORG })
    for (let attempt = 0; attempt < 60; attempt += 1) {
      const res = await conversationLinkRoute(
        new Request(`https://om.test/api/elevenlabs/conversations/${CONVERSATION_ID}/link`, { method: 'POST' }),
        routeParams({ id: CONVERSATION_ID }),
      )
      expect(res.status).toBe(200)
    }
    expect(counts.get(`elevenlabs:conversation-link:user:${TENANT}:${USER}`)).toBe(60)

    const userALimited = await conversationLinkRoute(
      new Request(`https://om.test/api/elevenlabs/conversations/${CONVERSATION_ID}/link`, { method: 'POST' }),
      routeParams({ id: CONVERSATION_ID }),
    )
    expect(userALimited.status).toBe(429)

    // Another staff user is not blocked by User A's per-user bucket.
    mockAuth.mockResolvedValue({ sub: OTHER_USER, tenantId: TENANT, orgId: ORG })
    const userBAllowed = await conversationLinkRoute(
      new Request(`https://om.test/api/elevenlabs/conversations/${CONVERSATION_ID}/link`, { method: 'POST' }),
      routeParams({ id: CONVERSATION_ID }),
    )
    expect(userBAllowed.status).toBe(200)
  })

  it('post-call webhook releases the admission concurrency slot when em resolution throws at trustProxyDepth=0', async () => {
    const { limiter } = createStatefulLimiter(0)
    const persist = jest.fn(() => ({ flush: jest.fn(async () => undefined) }))
    const create = jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ id: 'receipt-em', ...data }))
    const healthyEm = { fork: () => healthyEm, persist, create, clear: jest.fn() }
    const brokenEm = { fork: () => { throw new Error('em fork failed') } }
    let currentEm: { fork: () => unknown } = healthyEm
    mockContainer = makeContainer({
      rateLimiterService: limiter,
      em: { fork: () => currentEm.fork() },
      integrationStateService: { isEnabled: jest.fn(async () => true) },
      integrationCredentialsService: {
        getRaw: jest.fn(async (id: string) =>
          id === ELEVENLABS_INTEGRATION_ID ? { apiKey: API_KEY, postCallWebhookSecret: POST_CALL_SECRET } : {},
        ),
      },
    })
    mockFindOne.mockImplementation(async (_em: unknown, entity: unknown, where: Record<string, unknown>) => {
      if (entity === ElevenLabsWebhookRouteKey && where.routeKey === ROUTE_KEY) {
        return Object.assign(new ElevenLabsWebhookRouteKey(), { routeKey: ROUTE_KEY, tenantId: TENANT, organizationId: ORG })
      }
      if (entity === ElevenLabsConversation && where.remoteConversationId === 'conv_after_em_err') {
        return conversationRecord({ remoteConversationId: 'conv_after_em_err' })
      }
      return null
    })

    for (let attempt = 0; attempt < 300; attempt += 1) {
      await postCallWebhook(
        new Request(`https://om.test/api/elevenlabs/webhooks/post-call/${ROUTE_KEY}`, { method: 'POST', body: '{}' }),
        routeParams({ credentialRouteKey: ROUTE_KEY }),
      )
    }

    currentEm = brokenEm
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const body = JSON.stringify({ type: 'post_call_transcription', data: { conversation_id: `err_${attempt}` } })
      const failed = await postCallWebhook(
        new Request(`https://om.test/api/elevenlabs/webhooks/post-call/${ROUTE_KEY}`, {
          method: 'POST',
          body,
          headers: { 'elevenlabs-signature': signPostCallPayload('whsec_other', body) },
        }),
        routeParams({ credentialRouteKey: ROUTE_KEY }),
      )
      expect(failed.status).toBe(500)
    }

    currentEm = healthyEm
    const validBody = JSON.stringify({ type: 'post_call_transcription', data: { conversation_id: 'conv_after_em_err' } })
    const ok = await postCallWebhook(
      new Request(`https://om.test/api/elevenlabs/webhooks/post-call/${ROUTE_KEY}`, {
        method: 'POST',
        body: validBody,
        headers: { 'elevenlabs-signature': signPostCallPayload(POST_CALL_SECRET, validBody) },
      }),
      routeParams({ credentialRouteKey: ROUTE_KEY }),
    )
    expect(ok.status).toBe(200)
  })
})
