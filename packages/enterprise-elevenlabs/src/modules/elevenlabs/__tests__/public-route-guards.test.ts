import { ElevenLabsConversation, ElevenLabsWebhookRouteKey } from '../data/entities'
import { ELEVENLABS_INTEGRATION_ID, ELEVENLABS_RUNTIME_STATE_ID } from '../lib/constants'
import { INVITEE_MAX_BODY_BYTES, resolveInviteeRoute } from '../lib/invitee-route'
import { ELEVENLABS_RATE_LIMITS, enforceElevenLabsRateLimits } from '../lib/rate-limit'
import { computeCredentialRouteKey } from '../lib/route-keys'
import { generateLinkToken, hashLinkToken } from '../lib/invitee'
import {
  findPostCallRouteKey,
  registerPostCallRouteKeys,
  syncPostCallRouteKeys,
} from '../lib/postCall/route-key-registry'
import { applyElevenLabsEnvPreset } from '../lib/preset'
import registerRouteKeysSubscriber from '../subscribers/register-post-call-route-keys'
import { POST as postCallWebhook } from '../api/webhooks/post-call/[credentialRouteKey]/route'
import { POST as toolRoute } from '../api/b/[routeKey]/tools/[toolName]/route'

const mockFindOne = jest.fn()
const mockAuth = jest.fn()
let mockContainer: { resolve: <T>(name: string, options?: unknown) => T } | null = null

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOne(...args),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => mockContainer),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => mockAuth(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback: string) => fallback }),
}))

jest.mock('@open-mercato/core/modules/integrations/lib/credentials-service', () => ({
  inspectStoredCredentials: jest.fn(async () => ({ state: 'missing' })),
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
    const req = new Request(`https://om.test/api/elevenlabs/webhooks/post-call/${ROUTE_KEY}`, {
      method: 'POST',
      body: JSON.stringify({ type: 'post_call_transcription', data: { conversation_id: 'conv' } }),
      headers: { 'x-forwarded-for': '198.51.100.2' },
    })
    const response = await postCallWebhook(req, routeParams({ credentialRouteKey: ROUTE_KEY }))
    expect(response.status).toBe(401)
    expect(await response.json()).toEqual({ ok: false, code: 'verification_failed', error: 'Webhook verification failed.' })
    expect(req.bodyUsed).toBe(false)
    expect(calls.map((call) => call.prefix)).toEqual(['elevenlabs:post-call:ip', 'elevenlabs:post-call:global'])
    expect(calls[0].key).toBe('198.51.100.2')
  })

  it('applies the per-IP ceiling before any lookup', async () => {
    const { limiter } = makeLimiter('elevenlabs:post-call:ip')
    const em = { fork: () => em }
    mockContainer = makeContainer({ rateLimiterService: limiter, em })
    const response = await postCallWebhook(
      new Request('https://om.test/x', { method: 'POST', body: '{}' }),
      routeParams({ credentialRouteKey: ROUTE_KEY }),
    )
    expect(response.status).toBe(429)
    expect(mockFindOne).not.toHaveBeenCalled()
  })
})

describe('server-tool route', () => {
  it('applies per-IP and per-route-key ceilings before the binding lookup', async () => {
    const { limiter, calls } = makeLimiter('elevenlabs:tool:route')
    const em = { fork: () => em }
    mockContainer = makeContainer({ rateLimiterService: limiter, em })
    const response = await toolRoute(
      new Request('https://om.test/x', { method: 'POST', body: '{}', headers: { 'x-om-tool-secret': 'omts_x' } }),
      routeParams({ routeKey: 'route_key_abcdefghijkl', toolName: 'customers.search' }),
    )
    expect(response.status).toBe(429)
    expect(calls).toEqual([
      { key: 'global', prefix: 'elevenlabs:tool:ip' },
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
    mockFindOne.mockResolvedValueOnce(null)
    const unknown = await failure(await call())
    mockFindOne.mockResolvedValueOnce(conversationRecord())
    const anonymous = await failure(await call())
    mockFindOne.mockResolvedValueOnce(conversationRecord())
    mockAuth.mockResolvedValueOnce({ sub: '99999999-9999-4999-8999-999999999999', tenantId: TENANT })
    const otherUser = await failure(await call())
    mockFindOne.mockResolvedValueOnce(conversationRecord({ inviteeKind: 'link', inviteeRef: hashLinkToken(generateLinkToken()) }))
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

  it('refuses a body over 4 KB with 413 and rate-limits per IP before any lookup', async () => {
    inviteeContainer()
    const tooLarge = await failure(await call({ body: JSON.stringify({ token: 'x'.repeat(INVITEE_MAX_BODY_BYTES) }) }))
    expect(tooLarge.status).toBe(413)
    inviteeContainer('elevenlabs:invitee:ip')
    const limited = await failure(await call())
    expect(limited.status).toBe(429)
    expect(mockFindOne).not.toHaveBeenCalled()
  })
})
