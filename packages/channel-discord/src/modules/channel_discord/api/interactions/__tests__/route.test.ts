import { generateKeyPairSync, sign } from 'node:crypto'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { registerTelemetryErrorReporter } from '@open-mercato/shared/lib/telemetry/runtime'
import { DEFAULT_WEBHOOK_BODY_LIMIT_BYTES } from '@open-mercato/shared/lib/webhooks'
import { resetUntrustedAdmissionState } from '@open-mercato/core/modules/integrations/lib/untrusted-webhook-admission'
import { resolveDiscordInteraction } from '../../../lib/interactions-handler'
import { getInteractionDispatchQueue } from '../../../lib/interactions-queue'
import { metadata, POST } from '../route'

jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: jest.fn() }))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({ findWithDecryption: jest.fn() }))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({ resolveTranslations: jest.fn() }))
jest.mock('@open-mercato/core/modules/communication_channels/data/entities', () => ({
  CommunicationChannel: class CommunicationChannel {},
}))
jest.mock('../../../lib/interactions-queue', () => ({ getInteractionDispatchQueue: jest.fn() }))
jest.mock('../../../lib/interactions-handler', () => {
  const actual = jest.requireActual<typeof import('../../../lib/interactions-handler')>('../../../lib/interactions-handler')
  return { ...actual, resolveDiscordInteraction: jest.fn(actual.resolveDiscordInteraction) }
})

const { publicKey, privateKey } = generateKeyPairSync('ed25519')
const publicKeyDer = publicKey.export({ type: 'spki', format: 'der' })
const publicKeyHex = publicKeyDer.subarray(publicKeyDer.length - 32).toString('hex')
const credentialsResolve = jest.fn()
const credentialsResolveById = jest.fn()
const entityManager = { fork: jest.fn() }
const containerResolve = jest.fn()
const encoder = new TextEncoder()

function signedHeaders(rawBody: string): Headers {
  const timestamp = String(Math.floor(Date.now() / 1000))
  return new Headers({
    'x-signature-timestamp': timestamp,
    'x-signature-ed25519': sign(null, Buffer.from(timestamp + rawBody), privateKey).toString('hex'),
  })
}

function streamingRequest(chunks: Uint8Array[], headers: Headers) {
  let nextChunk = 0
  const cancel = jest.fn()
  const pull = jest.fn((controller: ReadableStreamDefaultController<Uint8Array>) => {
    const chunk = chunks[nextChunk++]
    if (chunk) controller.enqueue(chunk)
    else controller.close()
  })
  const body = new ReadableStream<Uint8Array>({ pull, cancel }, { highWaterMark: 0 })
  const request = new Request('http://localhost/api/channel_discord/interactions', {
    method: 'POST', headers, body, duplex: 'half',
  } as RequestInit & { duplex: 'half' })
  return { request, pull, cancel }
}

function expectNoDownstreamWork() {
  expect(resolveDiscordInteraction).not.toHaveBeenCalled()
  expect(resolveTranslations).not.toHaveBeenCalled()
  expect(findWithDecryption).not.toHaveBeenCalled()
  expect(credentialsResolve).not.toHaveBeenCalled()
  expect(getInteractionDispatchQueue).not.toHaveBeenCalled()
}

describe('Discord interaction request body limits', () => {
  const previousLimit = process.env.OM_WEBHOOK_MAX_BODY_BYTES

  beforeEach(() => {
    jest.clearAllMocks()
    delete process.env.OM_WEBHOOK_MAX_BODY_BYTES
    entityManager.fork.mockReturnValue(entityManager)
    containerResolve.mockImplementation((name: string) => {
      if (name === 'em') return entityManager
      if (name === 'integrationCredentialsService') return { resolve: credentialsResolve, resolveById: credentialsResolveById }
      throw new Error(`[internal] Unexpected service ${name}`)
    })
    jest.mocked(createRequestContainer).mockResolvedValue({ resolve: containerResolve } as never)
    jest.mocked(resolveTranslations).mockResolvedValue({
      t: (key: string, fallback?: string) => fallback ?? key,
    } as never)
    jest.mocked(findWithDecryption).mockResolvedValue([{
      id: 'channel-1', channelType: 'discord', tenantId: 'tenant-1', organizationId: null,
      credentialsRef: 'discord', userId: null, providerKey: 'discord',
    }] as never)
    const credentials = { botToken: 'test-bot-token', applicationId: 'app-1', publicKey: publicKeyHex }
    credentialsResolve.mockResolvedValue(credentials)
    credentialsResolveById.mockResolvedValue(credentials)
  })

  afterAll(() => {
    if (previousLimit === undefined) delete process.env.OM_WEBHOOK_MAX_BODY_BYTES
    else process.env.OM_WEBHOOK_MAX_BODY_BYTES = previousLimit
  })

  it.each(['missing', 'malformed', 'stale'])('rejects %s signature headers before consuming the body', async (kind) => {
    const headers = signedHeaders('{}')
    if (kind === 'missing') headers.delete('x-signature-ed25519')
    if (kind === 'malformed') headers.set('x-signature-ed25519', 'not-a-signature')
    if (kind === 'stale') headers.set('x-signature-timestamp', '1')
    const { request, pull } = streamingRequest([encoder.encode('{}')], headers)

    expect((await POST(request)).status).toBe(401)
    expect(pull).not.toHaveBeenCalled()
    expect(request.bodyUsed).toBe(false)
    expectNoDownstreamWork()
  })

  it('rejects an oversized declared length before reading any body bytes', async () => {
    const headers = signedHeaders('{}')
    headers.set('content-length', String(DEFAULT_WEBHOOK_BODY_LIMIT_BYTES + 1))
    const { request, pull } = streamingRequest([encoder.encode('{}')], headers)

    const response = await POST(request)

    expect(response.status).toBe(413)
    expect(await response.json()).toEqual({ error: 'payload_too_large' })
    expect(pull).not.toHaveBeenCalled()
    expectNoDownstreamWork()
  })

  it.each([undefined, '2', 'invalid'])('bounds chunked input with Content-Length %s and cancels on overflow', async (declaredLength) => {
    process.env.OM_WEBHOOK_MAX_BODY_BYTES = '64'
    const headers = signedHeaders('{}')
    if (declaredLength !== undefined) headers.set('content-length', declaredLength)
    const { request, cancel, pull } = streamingRequest([
      new Uint8Array(32), new Uint8Array(33), encoder.encode('never read'),
    ], headers)

    const response = await POST(request)

    expect(response.status).toBe(413)
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(pull).toHaveBeenCalledTimes(2)
    expectNoDownstreamWork()
  })

  it.each([256, DEFAULT_WEBHOOK_BODY_LIMIT_BYTES])('accepts a signed PING at the exact %i-byte boundary', async (limit) => {
    if (limit !== DEFAULT_WEBHOOK_BODY_LIMIT_BYTES) process.env.OM_WEBHOOK_MAX_BODY_BYTES = String(limit)
    const payload = JSON.stringify({ type: 1, application_id: 'app-1', note: '€' })
    const rawBody = payload + ' '.repeat(limit - Buffer.byteLength(payload))
    const bytes = encoder.encode(rawBody)
    const split = bytes.indexOf(0xe2) + 1
    const headers = signedHeaders(rawBody)
    headers.set('content-length', String(limit))
    const { request } = streamingRequest([bytes.subarray(0, split), bytes.subarray(split)], headers)

    const response = await POST(request)

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ type: 1 })
    expect(resolveDiscordInteraction).toHaveBeenCalledWith(expect.objectContaining({ rawBody }))
    expect(credentialsResolve).toHaveBeenCalledTimes(1)
    expect(getInteractionDispatchQueue).not.toHaveBeenCalled()
  })

  it('preserves the signed PING handshake below the limit without Content-Length', async () => {
    const rawBody = JSON.stringify({ type: 1, application_id: 'app-1' })
    const { request } = streamingRequest([encoder.encode(rawBody)], signedHeaders(rawBody))

    const response = await POST(request)

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ type: 1 })
    expect(createRequestContainer).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['PING', 1, 'different-tenant'],
    ['command', 2, 'different-tenant'],
    ['component', 3, 'different-user'],
    ['modal', 5, 'different-user'],
  ])('rejects an ambiguous signed %s before any queue work (%s, %s)', async (_name, type, scope) => {
    const first = {
      id: 'channel-1', providerKey: 'discord', channelType: 'discord', tenantId: 'tenant-1', organizationId: 'org-1',
      credentialsRef: 'row-1', userId: 'user-1',
    }
    const second = {
      ...first, id: 'channel-2', credentialsRef: 'row-2', tenantId: scope === 'different-tenant' ? 'tenant-2' : 'tenant-1', userId: 'user-2',
    }
    const rawBody = JSON.stringify({
      type, id: 'interaction-1', application_id: 'app-1', token: 'test-interaction-token',
      channel_id: 'discord-channel-1', user: { id: 'discord-user-1' },
      data: { name: 'mercato', custom_id: 'test-component', components: [] },
    })
    for (const rows of [[first, second], [second, first]]) {
      jest.mocked(findWithDecryption).mockResolvedValue(rows as never)
      const response = await POST(new Request('http://localhost/api/channel_discord/interactions', {
        method: 'POST', headers: signedHeaders(rawBody), body: rawBody,
      }))
      expect(response.status).toBe(401)
      expect(await response.json()).toEqual({ error: 'ambiguous_signature' })
      expect(getInteractionDispatchQueue).not.toHaveBeenCalled()
    }
    expect(credentialsResolveById).toHaveBeenCalledWith('row-1', 'channel_discord', {
      tenantId: first.tenantId, organizationId: first.organizationId, userId: first.userId,
    })
    expect(credentialsResolveById).toHaveBeenCalledWith('row-2', 'channel_discord', {
      tenantId: second.tenantId, organizationId: second.organizationId, userId: second.userId,
    })
  })

  it.each([2, 3, 5])('dispatches an authorized type %i interaction only under its matching channel scope', async (type) => {
    const enqueue = jest.fn().mockResolvedValue(undefined)
    jest.mocked(getInteractionDispatchQueue).mockReturnValue({ enqueue } as never)
    jest.mocked(findWithDecryption).mockResolvedValue([
      { id: 'unrelated-channel', providerKey: 'discord', channelType: 'discord', tenantId: 'other-tenant', organizationId: null, credentialsRef: 'discord', userId: null },
      { id: 'channel-1', providerKey: 'discord', channelType: 'discord', tenantId: 'tenant-1', organizationId: 'org-1', credentialsRef: 'row-1', userId: 'user-1' },
    ] as never)
    credentialsResolve.mockImplementation(async (_integration: string, scope: { tenantId: string }) => ({
      botToken: 'test-bot-token', applicationId: 'app-1',
      publicKey: scope.tenantId === 'tenant-1' ? publicKeyHex : 'b'.repeat(64),
    }))
    const rawBody = JSON.stringify({
      type, id: 'interaction-1', application_id: 'app-1', token: 'test-interaction-token',
      channel_id: 'discord-channel-1', user: { id: 'discord-user-1' },
      data: { name: 'mercato', custom_id: 'test-component', components: [] },
    })
    const response = await POST(new Request('http://localhost/api/channel_discord/interactions', {
      method: 'POST', headers: signedHeaders(rawBody), body: rawBody,
    }))
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ type: 5 })
    expect(enqueue).toHaveBeenCalledTimes(1)
    expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({
      channelId: 'channel-1', tenantId: 'tenant-1', organizationId: 'org-1',
      credentialScope: { tenantId: 'tenant-1', organizationId: 'org-1', userId: 'user-1' },
      interaction: expect.objectContaining({ id: 'interaction-1', type }),
    }))
  })

  it('verifies each user-owned channel against its own credentials row', async () => {
    const otherKey = '11'.repeat(32)
    const resolveById = jest.fn(async (rowId: string) => ({
      botToken: `token-${rowId}`, applicationId: 'app-1', publicKey: rowId === 'row-b' ? publicKeyHex : otherKey,
    }))
    containerResolve.mockImplementation((name: string) => {
      if (name === 'em') return entityManager
      return { resolve: credentialsResolve, resolveById }
    })
    jest.mocked(findWithDecryption).mockResolvedValue(['row-a', 'row-b'].map((rowId) => ({
      id: `channel-${rowId}`, providerKey: 'discord', channelType: 'discord', tenantId: 'tenant-1',
      organizationId: null, credentialsRef: rowId, userId: 'user-1',
    })) as never)
    const rawBody = JSON.stringify({ type: 1, application_id: 'app-1' })
    const { request } = streamingRequest([encoder.encode(rawBody)], signedHeaders(rawBody))

    expect((await POST(request)).status).toBe(200)
    expect(resolveById.mock.calls.map((call) => call[0])).toEqual(['row-a', 'row-b'])
    expect(credentialsResolve).not.toHaveBeenCalled()
  })

  it('propagates a stream failure without calling the interaction handler', async () => {
    const failure = new Error('[internal] request stream failed')
    const body = new ReadableStream<Uint8Array>({ start(controller) { controller.error(failure) } })
    const request = new Request('http://localhost/api/channel_discord/interactions', {
      method: 'POST', headers: signedHeaders('{}'), body, duplex: 'half',
    } as RequestInit & { duplex: 'half' })

    await expect(POST(request)).rejects.toBe(failure)
    expectNoDownstreamWork()
  })
})

describe('Discord interaction rate-limit bucket isolation (#14664)', () => {
  const otherKeyPair = generateKeyPairSync('ed25519')
  const otherPublicKeyDer = otherKeyPair.publicKey.export({ type: 'spki', format: 'der' })
  const otherPublicKeyHex = otherPublicKeyDer.subarray(otherPublicKeyDer.length - 32).toString('hex')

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
    return { counts, limiter }
  }

  function signWithKey(rawBody: string, key: typeof privateKey, extraHeaders: Record<string, string> = {}): Headers {
    const timestamp = String(Math.floor(Date.now() / 1000))
    return new Headers({
      'x-signature-timestamp': timestamp,
      'x-signature-ed25519': sign(null, Buffer.from(timestamp + rawBody), key).toString('hex'),
      ...extraHeaders,
    })
  }

  let activeLimiter: object | null = null

  beforeEach(() => {
    jest.clearAllMocks()
    entityManager.fork.mockReturnValue(entityManager)
    jest.mocked(resolveTranslations).mockResolvedValue({
      t: (key: string, fallback?: string) => fallback ?? key,
    } as never)
    jest.mocked(findWithDecryption).mockResolvedValue([{
      id: 'channel-1', channelType: 'discord', tenantId: 'tenant-1', organizationId: 'org-1',
      credentialsRef: 'discord', userId: null, providerKey: 'discord',
    }] as never)
    const credentials = { botToken: 'test-bot-token', applicationId: 'app-1', publicKey: publicKeyHex }
    credentialsResolve.mockResolvedValue(credentials)
    credentialsResolveById.mockResolvedValue(credentials)
  })

  afterEach(() => {
    resetUntrustedAdmissionState(activeLimiter)
    activeLimiter = null
  })

  function installLimiter(trustProxyDepth: number) {
    const state = createStatefulLimiter(trustProxyDepth)
    activeLimiter = state.limiter
    containerResolve.mockImplementation((name: string) => {
      if (name === 'em') return entityManager
      if (name === 'integrationCredentialsService') return { resolve: credentialsResolve, resolveById: credentialsResolveById }
      if (name === 'rateLimiterService') return state.limiter
      throw new Error(`[internal] Unexpected service ${name}`)
    })
    jest.mocked(createRequestContainer).mockResolvedValue({ resolve: containerResolve } as never)
    return state
  }

  it('does not declare dispatcher-level metadata.POST.rateLimit', () => {
    expect('rateLimit' in metadata.POST).toBe(false)
  })

  it('at trustProxyDepth=0 throttles 125 unsigned requests while still returning 200 PONG for a valid signed PING', async () => {
    const { counts } = installLimiter(0)

    for (let attempt = 0; attempt < 120; attempt += 1) {
      const res = await POST(new Request('http://localhost/api/channel_discord/interactions', {
        method: 'POST',
        headers: { 'x-forwarded-for': `198.51.100.${(attempt % 200) + 1}` },
        body: '{}',
      }))
      expect(res.status).toBe(401)
    }

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const throttled = await POST(new Request('http://localhost/api/channel_discord/interactions', {
        method: 'POST',
        headers: { 'x-forwarded-for': `198.51.100.${210 + attempt}` },
        body: '{}',
      }))
      expect(throttled.status).toBe(429)
      expect(throttled.headers.get('retry-after')).toBe('60')
      expect(throttled.headers.get('x-ratelimit-limit')).toBe('120')
      expect(throttled.headers.get('x-ratelimit-remaining')).toBe('0')
    }
    expect(findWithDecryption).not.toHaveBeenCalled()
    expect(resolveTranslations).not.toHaveBeenCalled()

    const pingBody = JSON.stringify({ type: 1, application_id: 'app-1' })
    const validResponse = await POST(new Request('http://localhost/api/channel_discord/interactions', {
      method: 'POST',
      headers: signedHeaders(pingBody),
      body: pingBody,
    }))
    expect(validResponse.status).toBe(200)
    expect(await validResponse.json()).toEqual({ type: 1 })
    expect(counts.get('discord_interactions:admission:interactions') ?? 0).toBe(0)

    const oneMoreUnsigned = await POST(new Request('http://localhost/api/channel_discord/interactions', {
      method: 'POST',
      headers: { 'x-forwarded-for': '203.0.113.99' },
      body: '{}',
    }))
    expect(oneMoreUnsigned.status).toBe(429)
  })

  it('at trustProxyDepth=0 short-circuits replayed bad signatures pre-DB and bounds novel invalid probes', async () => {
    installLimiter(0)
    const badBody = JSON.stringify({ type: 1, application_id: 'app-1' })
    const badHeaders = signWithKey(badBody, otherKeyPair.privateKey)

    for (let attempt = 0; attempt < 120; attempt += 1) {
      const headers = new Headers(badHeaders)
      headers.set('x-forwarded-for', `198.51.100.${(attempt % 200) + 1}`)
      const res = await POST(new Request('http://localhost/api/channel_discord/interactions', {
        method: 'POST',
        headers,
        body: badBody,
      }))
      expect(res.status).toBe(401)
    }

    jest.mocked(findWithDecryption).mockClear()
    jest.mocked(resolveTranslations).mockClear()
    const replayed = await POST(new Request('http://localhost/api/channel_discord/interactions', {
      method: 'POST',
      headers: badHeaders,
      body: badBody,
    }))
    expect(replayed.status).toBe(429)
    expect(findWithDecryption).not.toHaveBeenCalled()
    expect(resolveTranslations).not.toHaveBeenCalled()

    // Valid signed PING succeeds even while unverified bucket is exhausted and refunds admission.
    const validPing = JSON.stringify({ type: 1, application_id: 'app-1', id: 'valid-1' })
    const validRes = await POST(new Request('http://localhost/api/channel_discord/interactions', {
      method: 'POST',
      headers: signedHeaders(validPing),
      body: validPing,
    }))
    expect(validRes.status).toBe(200)
    expect(await validRes.json()).toEqual({ type: 1 })

    // 10 novel invalid probes consume the under-pressure admission bucket; the 11th is rejected pre-DB.
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const novelBody = JSON.stringify({ type: 1, application_id: 'app-1', id: `novel-${attempt}` })
      const res = await POST(new Request('http://localhost/api/channel_discord/interactions', {
        method: 'POST',
        headers: signWithKey(novelBody, otherKeyPair.privateKey),
        body: novelBody,
      }))
      expect(res.status).toBe(429)
    }

    jest.mocked(findWithDecryption).mockClear()
    const overflowBody = JSON.stringify({ type: 1, application_id: 'app-1', id: 'novel-overflow' })
    const overflowRes = await POST(new Request('http://localhost/api/channel_discord/interactions', {
      method: 'POST',
      headers: signWithKey(overflowBody, otherKeyPair.privateKey),
      body: overflowBody,
    }))
    expect(overflowRes.status).toBe(429)
    expect(findWithDecryption).not.toHaveBeenCalled()
  })

  it('at trustProxyDepth=0 isolates verified per-channel buckets across tenants', async () => {
    installLimiter(0)
    jest.mocked(findWithDecryption).mockResolvedValue([
      { id: 'channel-a', channelType: 'discord', tenantId: 'tenant-a', organizationId: 'org-a', credentialsRef: 'discord', userId: null, providerKey: 'discord' },
      { id: 'channel-b', channelType: 'discord', tenantId: 'tenant-b', organizationId: 'org-b', credentialsRef: 'discord', userId: null, providerKey: 'discord' },
    ] as never)
    credentialsResolve.mockImplementation(async (_integration: string, scope: { tenantId: string }) => ({
      botToken: 'test-bot-token',
      applicationId: scope.tenantId === 'tenant-a' ? 'app-a' : 'app-b',
      publicKey: scope.tenantId === 'tenant-a' ? publicKeyHex : otherPublicKeyHex,
    }))

    const bodyA = JSON.stringify({ type: 1, application_id: 'app-a' })
    for (let attempt = 0; attempt < 120; attempt += 1) {
      const res = await POST(new Request('http://localhost/api/channel_discord/interactions', {
        method: 'POST',
        headers: signWithKey(bodyA, privateKey),
        body: bodyA,
      }))
      expect(res.status).toBe(200)
    }

    const limitedA = await POST(new Request('http://localhost/api/channel_discord/interactions', {
      method: 'POST',
      headers: signWithKey(bodyA, privateKey),
      body: bodyA,
    }))
    expect(limitedA.status).toBe(429)

    const bodyB = JSON.stringify({ type: 1, application_id: 'app-b' })
    const allowedB = await POST(new Request('http://localhost/api/channel_discord/interactions', {
      method: 'POST',
      headers: signWithKey(bodyB, otherKeyPair.privateKey),
      body: bodyB,
    }))
    expect(allowedB.status).toBe(200)
    expect(await allowedB.json()).toEqual({ type: 1 })
  })

  it('at trustProxyDepth=1 enforces per-IP limiting before reading the body while allowing another IP', async () => {
    installLimiter(1)
    const pingBody = JSON.stringify({ type: 1, application_id: 'app-1' })

    for (let attempt = 0; attempt < 120; attempt += 1) {
      const res = await POST(new Request('http://localhost/api/channel_discord/interactions', {
        method: 'POST',
        headers: { 'x-forwarded-for': '203.0.113.10' },
        body: '{}',
      }))
      expect(res.status).toBe(401)
    }

    const headersA = signWithKey(pingBody, privateKey, { 'x-forwarded-for': '203.0.113.10' })
    const { request: limitedReq, pull } = streamingRequest([encoder.encode(pingBody)], headersA)
    const limitedA = await POST(limitedReq)
    expect(limitedA.status).toBe(429)
    expect(pull).not.toHaveBeenCalled()
    expect(findWithDecryption).not.toHaveBeenCalled()

    const allowedB = await POST(new Request('http://localhost/api/channel_discord/interactions', {
      method: 'POST',
      headers: signWithKey(pingBody, privateKey, { 'x-forwarded-for': '203.0.113.11' }),
      body: pingBody,
    }))
    expect(allowedB.status).toBe(200)
    expect(await allowedB.json()).toEqual({ type: 1 })
  })

  it('does not charge the unverified bucket on 413 payload_too_large at trustProxyDepth=0', async () => {
    const { counts } = installLimiter(0)
    const headers = signedHeaders('{}')
    headers.set('content-length', String(DEFAULT_WEBHOOK_BODY_LIMIT_BYTES + 1))

    const response = await POST(new Request('http://localhost/api/channel_discord/interactions', {
      method: 'POST',
      headers,
      body: '{}',
    }))
    expect(response.status).toBe(413)
    expect(counts.size).toBe(0)
  })

  it('does not charge unverified failures or poison negative fingerprints on transient DB errors at trustProxyDepth=0', async () => {
    const { counts } = installLimiter(0)
    const reported: Array<{ code?: string }> = []
    const unregister = registerTelemetryErrorReporter((_error, context) => {
      reported.push({ code: context?.code })
    })
    try {
      const pingBody = JSON.stringify({ type: 1, application_id: 'app-1', id: 'db-err-1' })
      const headers = signWithKey(pingBody, privateKey)
      jest.mocked(findWithDecryption).mockRejectedValueOnce(new Error('db unavailable'))

      const failed = await POST(new Request('http://localhost/api/channel_discord/interactions', {
        method: 'POST',
        headers,
        body: pingBody,
      }))
      expect(failed.status).toBe(401)
      expect(counts.size).toBe(0)
      expect(reported).toEqual([{ code: 'channel_discord.interactions_lookup_failed' }])

      // Exhaust the unverified bucket afterward and verify the identical signed payload was NOT cached as negative.
      for (let attempt = 0; attempt < 120; attempt += 1) {
        await POST(new Request('http://localhost/api/channel_discord/interactions', { method: 'POST', body: '{}' }))
      }
      const retryOk = await POST(new Request('http://localhost/api/channel_discord/interactions', {
        method: 'POST',
        headers,
        body: pingBody,
      }))
      expect(retryOk.status).toBe(200)
      expect(await retryOk.json()).toEqual({ type: 1 })
    } finally {
      unregister()
    }
  })
})
