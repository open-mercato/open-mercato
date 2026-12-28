/** @jest-environment node */

import { createHmac } from 'node:crypto'
import { Webhook } from 'svix'
import * as emailParser from '@open-mercato/inbox-ops/modules/inbox_ops/lib/emailParser'
import { legacyContentHash, parseInboundEmail } from '@open-mercato/inbox-ops/modules/inbox_ops/lib/emailParser'
import { POST } from '../inbound'
import { InboxSettings, InboxEmail } from '../../../data/entities'

interface MockEntityManager {
  fork: jest.Mock<MockEntityManager, []>
  findOne: jest.Mock<Promise<unknown>, [unknown, Record<string, unknown>?]>
  create: jest.Mock<Record<string, unknown>, [unknown, Record<string, unknown>]>
  persist: jest.Mock<void, [unknown]>
  flush: jest.Mock<Promise<void>, []>
  getConnection: jest.Mock<{ execute: jest.Mock<Promise<unknown[]>, [string, unknown[]?]> }, []>
}

const mockEm: MockEntityManager = {
  fork: jest.fn<MockEntityManager, []>(),
  findOne: jest.fn<Promise<unknown>, [unknown, Record<string, unknown>?]>(),
  create: jest.fn<Record<string, unknown>, [unknown, Record<string, unknown>]>(),
  persist: jest.fn<void, [unknown]>(),
  flush: jest.fn<Promise<void>, []>(),
  getConnection: jest.fn(() => ({ execute: jest.fn<Promise<unknown[]>, [string, unknown[]?]>(async () => []) })),
}

const mockFindOneWithDecryption = jest.fn()
const mockFindWithDecryption = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...args),
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
}))

const mockContainer = {
  resolve: jest.fn((token: string): unknown => {
    if (token === 'em') return mockEm
    return null
  }),
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => mockContainer),
}))

const mockEmitInboxOpsEvent = jest.fn()
jest.mock('@open-mercato/inbox-ops/modules/inbox_ops/events', () => ({
  emitInboxOpsEvent: (...args: unknown[]) => mockEmitInboxOpsEvent(...args),
}))

const mockGetResendEmail = jest.fn()
jest.mock('resend', () => ({
  Resend: jest.fn(() => ({ emails: { receiving: { get: mockGetResendEmail } } })),
}))

jest.mock('@open-mercato/inbox-ops/modules/inbox_ops/lib/rateLimiter', () => ({
  checkRateLimit: jest.fn(() => ({ allowed: true })),
}))

const WEBHOOK_SECRET = 'test-webhook-secret'

function makeSignatureWith(secret: string, body: string, timestamp: string) {
  const expected = createHmac('sha256', secret)
    .update(`${timestamp}.${body}`)
    .digest('hex')
  return `sha256=${expected}`
}

function makeSignature(body: string, timestamp: string) {
  return makeSignatureWith(WEBHOOK_SECRET, body, timestamp)
}

function makeSignedRequestWith(secret: string, payload: Record<string, unknown>, forwardedFor?: string) {
  const body = JSON.stringify(payload)
  const timestamp = String(Math.floor(Date.now() / 1000))
  const signature = makeSignatureWith(secret, body, timestamp)

  return new Request('http://localhost/api/inbox_ops/webhook/inbound', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'content-length': String(body.length),
      'x-webhook-signature': signature,
      'x-webhook-timestamp': timestamp,
      ...(forwardedFor ? { 'x-forwarded-for': forwardedFor } : {}),
    },
    body,
  })
}

function makeSignedRequest(payload: Record<string, unknown>) {
  return makeSignedRequestWith(WEBHOOK_SECRET, payload)
}

const validPayload = {
  from: 'John Doe <john@example.com>',
  to: 'ops-123@inbox.mercato.local',
  subject: 'New order',
  text: 'Please create an order for 10 widgets.',
  messageId: '<msg-001@example.com>',
}

const mockSettings = {
  id: 'settings-1',
  inboxAddress: 'ops-123@inbox.mercato.local',
  isActive: true,
  tenantId: 'tenant-1',
  organizationId: 'org-1',
  deletedAt: null,
}

describe('POST /api/inbox_ops/webhook/inbound', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockFindOneWithDecryption.mockReset()
    mockFindWithDecryption.mockImplementation(async (em, entity, where) => {
      const matches = await Promise.all(where.inboxAddress.$in.map((inboxAddress: string) =>
        mockFindOneWithDecryption(em, entity, { inboxAddress })))
      return matches.filter(Boolean)
    })
    process.env.INBOX_OPS_WEBHOOK_SECRET = WEBHOOK_SECRET
    mockEm.fork.mockReturnValue(mockEm)
    mockEm.flush.mockResolvedValue(undefined)
    mockEmitInboxOpsEvent.mockResolvedValue(undefined)
    mockEm.create.mockImplementation((_entity: unknown, data: Record<string, unknown>) => ({
      id: 'email-1',
      ...data,
    }))
  })

  afterEach(() => {
    delete process.env.INBOX_OPS_WEBHOOK_SECRET
  })

  it('returns 503 when webhook secret is not configured', async () => {
    delete process.env.INBOX_OPS_WEBHOOK_SECRET

    const response = await POST(makeSignedRequest(validPayload))
    expect(response.status).toBe(503)
  })

  it('returns 400 for invalid HMAC signature', async () => {
    const body = JSON.stringify(validPayload)
    const timestamp = String(Math.floor(Date.now() / 1000))

    const request = new Request('http://localhost/api/inbox_ops/webhook/inbound', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': String(body.length),
        'x-webhook-signature': 'sha256=invalid_signature_here',
        'x-webhook-timestamp': timestamp,
      },
      body,
    })

    const response = await POST(request)
    expect(response.status).toBe(400)
    const payload = await response.json()
    expect(payload.error).toContain('Invalid signature')
  })

  it('returns 400 for replay attack (old timestamp)', async () => {
    const body = JSON.stringify(validPayload)
    const oldTimestamp = String(Math.floor(Date.now() / 1000) - 600) // 10 minutes ago
    const signature = makeSignature(body, oldTimestamp)

    const request = new Request('http://localhost/api/inbox_ops/webhook/inbound', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': String(body.length),
        'x-webhook-signature': signature,
        'x-webhook-timestamp': oldTimestamp,
      },
      body,
    })

    const response = await POST(request)
    expect(response.status).toBe(400)
  })

  it('returns 413 for oversized payload', async () => {
    const body = JSON.stringify(validPayload)
    const timestamp = String(Math.floor(Date.now() / 1000))
    const signature = makeSignature(body, timestamp)

    const request = new Request('http://localhost/api/inbox_ops/webhook/inbound', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': String(3 * 1024 * 1024), // 3MB
        'x-webhook-signature': signature,
        'x-webhook-timestamp': timestamp,
      },
      body,
    })

    const response = await POST(request)
    expect(response.status).toBe(413)
    expect(mockContainer.resolve).not.toHaveBeenCalled()
  })

  it('returns 400 when missing recipient address', async () => {
    const payloadNoTo = { ...validPayload, to: undefined }
    const response = await POST(makeSignedRequest(payloadNoTo as any))
    const result = await response.json()

    expect(response.status).toBe(400)
    expect(result.error).toContain('Missing recipient')
  })

  it('returns 200 (silent OK) when no matching settings found', async () => {
    mockFindOneWithDecryption.mockResolvedValueOnce(null)

    const response = await POST(makeSignedRequest(validPayload))
    const result = await response.json()

    expect(response.status).toBe(200)
    expect(result.ok).toBe(true)
    expect(mockEm.create).not.toHaveBeenCalled()
  })

  it('creates email and emits event for valid payload', async () => {
    mockFindOneWithDecryption
      .mockResolvedValueOnce(mockSettings) // InboxSettings found
      .mockResolvedValueOnce(null)         // no duplicate by messageId
      .mockResolvedValueOnce(null)         // no duplicate by contentHash

    const response = await POST(makeSignedRequest(validPayload))
    const result = await response.json()

    expect(response.status).toBe(200)
    expect(result.ok).toBe(true)
    expect(mockEm.create).toHaveBeenCalledWith(
      InboxEmail,
      expect.objectContaining({
        subject: 'New order',
        forwardedByAddress: 'john@example.com',
        status: 'received',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      }),
    )
    expect(mockEm.persist).toHaveBeenCalled()
    expect(mockEm.flush).toHaveBeenCalled()
    expect(mockEmitInboxOpsEvent).toHaveBeenCalledWith(
      'inbox_ops.email.received',
      expect.objectContaining({
        emailId: 'email-1',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      }),
      { persistent: true, tenantId: 'tenant-1', organizationId: 'org-1' },
    )
  })

  it('deduplicates by messageId and returns OK without creating', async () => {
    const existingEmail = { id: 'existing-1', messageId: '<msg-001@example.com>' }
    mockFindOneWithDecryption
      .mockResolvedValueOnce(mockSettings)   // settings
      .mockResolvedValueOnce(existingEmail)  // duplicate by messageId

    const response = await POST(makeSignedRequest(validPayload))
    const result = await response.json()

    expect(response.status).toBe(200)
    expect(result.ok).toBe(true)
    expect(mockEm.create).not.toHaveBeenCalled()
    expect(mockEmitInboxOpsEvent).toHaveBeenCalledWith(
      'inbox_ops.email.deduplicated',
      expect.objectContaining({
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      }),
      { tenantId: 'tenant-1', organizationId: 'org-1' },
    )
  })

  it('deduplicates by contentHash when messageId is new', async () => {
    const existingByHash = { id: 'existing-2', contentHash: 'abc123' }
    mockFindOneWithDecryption
      .mockResolvedValueOnce(mockSettings)   // settings
      .mockResolvedValueOnce(null)           // no messageId match
      .mockResolvedValueOnce(existingByHash) // duplicate by contentHash

    const response = await POST(makeSignedRequest(validPayload))
    const result = await response.json()

    expect(response.status).toBe(200)
    expect(result.ok).toBe(true)
    expect(mockEm.create).not.toHaveBeenCalled()
  })

  it('compares the complete message when a historical prefix hash matches', async () => {
    const prefix = 'Standard order details. '.repeat(40)
    const historical = { ...validPayload, text: prefix + '10 cartons' }
    const legacy = {
      contentHash: legacyContentHash(parseInboundEmail(historical)),
      rawText: historical.text, subject: historical.subject, forwardedByAddress: 'john@example.com',
    }
    mockFindOneWithDecryption.mockImplementation(async (_, entity, where) => {
      if (entity === InboxSettings) return mockSettings
      return where.contentHash === legacy.contentHash ? legacy : null
    })
    for (const text of [historical.text, prefix + '20 cartons']) {
      expect((await POST(makeSignedRequest({ ...validPayload, text }))).status).toBe(200)
    }
    expect(mockEm.persist).toHaveBeenCalledTimes(1)
    expect(mockEm.persist).toHaveBeenCalledWith(expect.objectContaining({ rawText: prefix + '20 cartons' }))
    const cleared = { ...legacy, rawText: null }
    mockFindOneWithDecryption.mockResolvedValueOnce(mockSettings).mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null).mockResolvedValueOnce(cleared)
    await POST(makeSignedRequest(historical))
    expect(mockEm.persist).toHaveBeenCalledTimes(2)
  })

  it('suppresses deleted delivery replays including a concurrent insert winner', async () => {
    const winner = { id: 'winner', messageId: validPayload.messageId, deletedAt: new Date() }
    mockFindOneWithDecryption.mockResolvedValueOnce(mockSettings).mockResolvedValueOnce(winner)
    expect((await POST(makeSignedRequest(validPayload))).status).toBe(200)
    expect(mockFindOneWithDecryption.mock.calls[1][2]).not.toHaveProperty('deletedAt')
    expect(mockEm.persist).not.toHaveBeenCalled()
    mockFindOneWithDecryption.mockResolvedValueOnce(mockSettings).mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValueOnce(winner)
    mockEm.flush.mockRejectedValueOnce(Object.assign(new Error('duplicate key'), { code: '23505' }))
    expect((await POST(makeSignedRequest(validPayload))).status).toBe(200)
    expect(mockEmitInboxOpsEvent.mock.calls.map(([event]) => event)).toEqual([
      'inbox_ops.email.deduplicated', 'inbox_ops.email.deduplicated',
    ])
  })

  it.each(['custom', 'resend'])('routes %s to exactly one configured recipient', async (provider) => {
    const original = process.env
    const secret = `whsec_${Buffer.from('test-resend-signing-secret').toString('base64')}`
    process.env = { ...original, RESEND_WEBHOOK_SIGNING_SECRET: secret, RESEND_API_KEY: 'test-key' }
    const send = async (to: string[]) => {
      if (provider === 'custom') return POST(makeSignedRequest({ ...validPayload, to }))
      const timestamp = new Date()
      const body = JSON.stringify({ type: 'email.received', data: { email_id: 'email-id', to } })
      mockGetResendEmail.mockResolvedValueOnce({ data: { ...validPayload, to: [] }, error: null })
      return POST(new Request('http://localhost/api/inbox_ops/webhook/inbound', {
        method: 'POST', body,
        headers: {
          'svix-id': 'test-id',
          'svix-timestamp': String(Math.floor(timestamp.getTime() / 1000)),
          'svix-signature': new Webhook(secret).sign('test-id', timestamp, body),
        },
      }))
    }
    mockFindOneWithDecryption.mockImplementation(async (_, entity, where) => {
      if (entity !== InboxSettings) return null
      if (where.inboxAddress === validPayload.to) return mockSettings
      if (where.inboxAddress === 'other@example.com') return { ...mockSettings, id: 'other' }
      return null
    })
    try {
      const destination = `"Order, Ops" <${validPayload.to.toUpperCase()}>`
      expect((await send([destination, 'first@example.com'])).status).toBe(200)
      expect((await send(['first@example.com', destination, validPayload.to])).status).toBe(200)
      expect((await send([])).status).toBe(400)
      expect((await send([destination, 'other@example.com'])).status).toBe(400)
      expect(mockEm.persist).toHaveBeenCalledTimes(2)
      expect(mockEm.persist).toHaveBeenCalledWith(expect.objectContaining({ toAddress: validPayload.to }))
    } finally {
      process.env = original
    }
  })

  it('handles missing signature header', async () => {
    const body = JSON.stringify(validPayload)
    const request = new Request('http://localhost/api/inbox_ops/webhook/inbound', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': String(body.length),
      },
      body,
    })

    const response = await POST(request)
    expect(response.status).toBe(400)
  })

  it('returns 400 for malformed JSON body', async () => {
    const malformedBody = '{not valid json'
    const timestamp = String(Math.floor(Date.now() / 1000))
    const signature = makeSignature(malformedBody, timestamp)

    const request = new Request('http://localhost/api/inbox_ops/webhook/inbound', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': String(malformedBody.length),
        'x-webhook-signature': signature,
        'x-webhook-timestamp': timestamp,
      },
      body: malformedBody,
    })

    const response = await POST(request)
    const result = await response.json()

    expect(response.status).toBe(400)
    expect(result.error).toContain('Invalid JSON')
  })

  it('returns 429 when rate limiter rejects the request', async () => {
    const { checkRateLimit } = jest.requireMock('@open-mercato/inbox-ops/modules/inbox_ops/lib/rateLimiter') as {
      checkRateLimit: jest.Mock
    }
    checkRateLimit.mockReturnValueOnce({ allowed: false, retryAfterSeconds: 30 })

    const response = await POST(makeSignedRequest(validPayload))
    const result = await response.json()

    expect(response.status).toBe(429)
    expect(result.error).toContain('Rate limit')
    expect(response.headers.get('Retry-After')).toBe('30')
  })

  it('uses the existing Resend and tenant quotas for a verified Resend delivery', async () => {
    const signingSecret = `whsec_${Buffer.from('test-resend-signing-secret').toString('base64')}`
    const timestamp = new Date()
    const webhookId = 'resend-message-1'
    const emailId = 'resend-email-1'
    const body = JSON.stringify({ type: 'email.received', data: { email_id: emailId } })
    const request = new Request('http://localhost/api/inbox_ops/webhook/inbound', {
      method: 'POST',
      headers: {
        'svix-id': webhookId,
        'svix-timestamp': String(Math.floor(timestamp.getTime() / 1000)),
        'svix-signature': new Webhook(signingSecret).sign(webhookId, timestamp, body),
      },
      body,
    })
    const { checkRateLimit } = jest.requireMock('@open-mercato/inbox-ops/modules/inbox_ops/lib/rateLimiter') as {
      checkRateLimit: jest.Mock
    }
    const originalSigningSecret = process.env.RESEND_WEBHOOK_SIGNING_SECRET
    const originalApiKey = process.env.RESEND_API_KEY
    process.env.RESEND_WEBHOOK_SIGNING_SECRET = signingSecret
    process.env.RESEND_API_KEY = 'test-resend-key'
    mockGetResendEmail.mockResolvedValueOnce({ data: { ...validPayload, to: [validPayload.to] }, error: null })
    mockFindOneWithDecryption.mockResolvedValueOnce(mockSettings).mockResolvedValueOnce(null)

    try {
      expect((await POST(request)).status).toBe(200)
      expect(mockGetResendEmail).toHaveBeenCalledWith(emailId)
      expect(checkRateLimit.mock.calls).toEqual([
        [null, 'webhook:resend'],
        [null, `webhook:tenant:${mockSettings.tenantId}`, mockSettings.tenantId],
      ])
    } finally {
      if (originalSigningSecret === undefined) delete process.env.RESEND_WEBHOOK_SIGNING_SECRET
      else process.env.RESEND_WEBHOOK_SIGNING_SECRET = originalSigningSecret
      if (originalApiKey === undefined) delete process.env.RESEND_API_KEY
      else process.env.RESEND_API_KEY = originalApiKey
    }
  })

  it('keeps a stable global fallback quota for authenticated mail to unknown inboxes', async () => {
    const { checkRateLimit } = jest.requireMock('@open-mercato/inbox-ops/modules/inbox_ops/lib/rateLimiter') as {
      checkRateLimit: jest.Mock
    }
    mockFindOneWithDecryption.mockResolvedValue(null)

    await POST(makeSignedRequest({ ...validPayload, subject: 'first body variant' }))
    await POST(makeSignedRequest({ ...validPayload, subject: 'second different body' }))

    const customGlobalKeys = checkRateLimit.mock.calls
      .map((call) => call[1] as string)
      .filter((key) => key.startsWith('webhook:verified:custom:'))

    expect(customGlobalKeys.length).toBe(2)
    expect(customGlobalKeys[0]).toMatch(/^webhook:verified:custom:[0-9a-f]{32}$/)
    expect(customGlobalKeys[0]).toBe(customGlobalKeys[1])
  })

  describe('per-tenant webhook secret binding (issue #2698)', () => {
    const TENANT_SECRET = 'per-tenant-secret-abcdefabcdef'
    const settingsWithSecret = { ...mockSettings, webhookSecret: TENANT_SECRET }

    it('rejects the GLOBAL secret when the target inbox has its own secret', async () => {
      // Settings (with a per-tenant secret) resolve fine, but the request was
      // signed with the global secret — it must NOT be accepted for this inbox.
      mockFindOneWithDecryption.mockResolvedValueOnce(settingsWithSecret)

      const response = await POST(makeSignedRequestWith(WEBHOOK_SECRET, validPayload))
      const result = await response.json()

      expect(response.status).toBe(400)
      expect(result.error).toContain('Invalid signature')
      expect(mockEm.create).not.toHaveBeenCalled()
    })

    it.each([true, false])('accepts an inbox-specific signature with global configuration %s', async (globalConfigured) => {
      if (!globalConfigured) delete process.env.INBOX_OPS_WEBHOOK_SECRET
      mockFindOneWithDecryption
        .mockResolvedValueOnce(settingsWithSecret) // settings found
        .mockResolvedValueOnce(null) // no dup by messageId
        .mockResolvedValueOnce(null) // no dup by contentHash

      const response = await POST(makeSignedRequestWith(TENANT_SECRET, validPayload))
      const result = await response.json()

      expect(response.status).toBe(200)
      expect(result.ok).toBe(true)
      expect(mockEm.create).toHaveBeenCalled()
    })

    it('still accepts the global secret when the inbox has no per-tenant secret', async () => {
      mockFindOneWithDecryption
        .mockResolvedValueOnce(mockSettings) // no webhookSecret on this inbox
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null)

      const response = await POST(makeSignedRequestWith(WEBHOOK_SECRET, validPayload))
      const result = await response.json()

      expect(response.status).toBe(200)
      expect(result.ok).toBe(true)
      expect(mockEm.create).toHaveBeenCalled()
    })

    it('returns silent 200 for an unknown inbox only when the global signature is valid', async () => {
      mockFindOneWithDecryption.mockResolvedValueOnce(null) // no settings for this `to`

      const response = await POST(makeSignedRequestWith(WEBHOOK_SECRET, validPayload))
      const result = await response.json()

      expect(response.status).toBe(200)
      expect(result.ok).toBe(true)
      expect(mockEm.create).not.toHaveBeenCalled()
    })

    it('rejects a bogus-secret signature for an unknown inbox (no probe oracle)', async () => {
      mockFindOneWithDecryption.mockResolvedValueOnce(null)

      const response = await POST(makeSignedRequestWith('attacker-guessed-secret-xyz', validPayload))
      const result = await response.json()

      expect(response.status).toBe(400)
      expect(result.error).toContain('Invalid signature')
      expect(mockEm.create).not.toHaveBeenCalled()
    })
  })

  describe('admission and verified quota isolation', () => {
    const realLimiter = jest.requireActual<typeof import('../../../lib/rateLimiter')>(
      '@open-mercato/inbox-ops/modules/inbox_ops/lib/rateLimiter',
    )
    const { checkRateLimit } = jest.requireMock('@open-mercato/inbox-ops/modules/inbox_ops/lib/rateLimiter') as {
      checkRateLimit: jest.Mock
    }
    const tenantSecret = 'tenant-specific-webhook-secret'
    const anotherSettings = {
      ...mockSettings,
      id: 'settings-2',
      tenantId: 'tenant-2',
      organizationId: 'org-2',
      inboxAddress: 'ops-other@inbox.mercato.local',
    }
    const cacheEntries = new Map<string, unknown>()
    const cache = {
      get: jest.fn(async (key: string) => cacheEntries.get(key) ?? null),
      set: jest.fn(async (key: string, value: unknown) => { cacheEntries.set(key, value) }),
    }

    beforeEach(() => {
      realLimiter.__resetRateLimiterFallback()
      cacheEntries.clear()
      checkRateLimit.mockImplementation(realLimiter.checkRateLimit)
      mockContainer.resolve.mockImplementation((token: string): unknown => {
        if (token === 'em') return mockEm
        if (token === 'cache') return cache
        if (token === 'rateLimiterService') return { trustProxyDepth: 1 }
        return null
      })
      mockFindOneWithDecryption.mockReset()
      mockFindOneWithDecryption.mockImplementation(async (_em: unknown, entity: unknown, where: Record<string, unknown>) => {
        if (entity !== InboxSettings) return null
        if (where.inboxAddress === anotherSettings.inboxAddress) return anotherSettings
        if (where.inboxAddress === mockSettings.inboxAddress) return { ...mockSettings, webhookSecret: tenantSecret }
        return null
      })
    })

    afterEach(() => {
      realLimiter.__resetRateLimiterFallback()
      checkRateLimit.mockImplementation(() => ({ allowed: true }))
      mockContainer.resolve.mockImplementation((token: string): unknown => token === 'em' ? mockEm : null)
    })

    it.each(['shared cache', 'missing cache', 'cache read error', 'cache write error'])(
      'enforces a source quota before the inbox lookup with %s',
      async (cacheMode) => {
        checkRateLimit.mockImplementation((currentCache, key, tenantId) =>
          realLimiter.checkRateLimit(currentCache, key, tenantId, { maxPerMinute: 1, maxPerHour: 10, maxPerDay: 20 }),
        )
        if (cacheMode !== 'shared cache') {
          mockContainer.resolve.mockImplementation((token: string): unknown => {
            if (token === 'em') return mockEm
            if (token === 'rateLimiterService') return { trustProxyDepth: 1 }
            if (token !== 'cache') return null
            if (cacheMode === 'missing cache') throw new Error('[internal] cache unavailable')
            return {
              get: async () => {
                if (cacheMode === 'cache read error') throw new Error('[internal] cache read failed')
                return null
              },
              set: async () => { throw new Error('[internal] cache write failed') },
            }
          })
        }

        const firstPayload = { ...validPayload, to: anotherSettings.inboxAddress }
        const accepted = await POST(makeSignedRequestWith(WEBHOOK_SECRET, firstPayload, '192.0.2.10'))
        expect(accepted.status).toBe(200)
        const lookups = mockFindOneWithDecryption.mock.calls.length
        const rejected = await POST(makeSignedRequestWith(tenantSecret, validPayload, '192.0.2.20, 192.0.2.10'))
        expect(rejected.status).toBe(429)
        expect(rejected.headers.get('Retry-After')).toBeTruthy()
        expect(mockFindOneWithDecryption).toHaveBeenCalledTimes(lookups)

        const otherClient = await POST(makeSignedRequestWith(tenantSecret, validPayload, '192.0.2.20'))
        expect(otherClient.status).toBe(200)
        expect(mockEm.create).toHaveBeenCalledWith(InboxEmail, expect.objectContaining({
          tenantId: mockSettings.tenantId,
          organizationId: mockSettings.organizationId,
        }))
      },
    )

    it('isolates verified quota for dedicated and global-secret inboxes at the same trusted address', async () => {
      const dedicatedBucket = `webhook:verified:custom:inbox:${mockSettings.id}`
      const globalBucket = `webhook:verified:custom:inbox:${anotherSettings.id}`
      cacheEntries.set(`inbox_ops:rate_limit:${dedicatedBucket}`, Array<number>(10).fill(Date.now()))

      const response = await POST(makeSignedRequestWith(tenantSecret, validPayload, '192.0.2.10'))
      expect(response.status).toBe(429)
      expect(response.headers.get('Retry-After')).toBeTruthy()
      expect(mockEm.create).not.toHaveBeenCalled()
      expect(checkRateLimit).toHaveBeenLastCalledWith(cache, dedicatedBucket, mockSettings.tenantId, undefined, expect.objectContaining({ trustProxyDepth: 1 }))

      const secondPayload = { ...validPayload, to: anotherSettings.inboxAddress }
      const otherInbox = await POST(makeSignedRequestWith(WEBHOOK_SECRET, secondPayload, '192.0.2.10'))
      expect(otherInbox.status).toBe(200)
      expect(checkRateLimit).toHaveBeenCalledWith(cache, globalBucket, anotherSettings.tenantId, undefined, expect.objectContaining({ trustProxyDepth: 1 }))
      expect(checkRateLimit).toHaveBeenLastCalledWith(cache, `webhook:tenant:${anotherSettings.tenantId}`, anotherSettings.tenantId, undefined, expect.objectContaining({ trustProxyDepth: 1 }))
      expect(mockEm.create).toHaveBeenCalledTimes(1)
    })

    it('charges no verified quota when the global secret targets a dedicated-secret inbox', async () => {
      expect((await POST(makeSignedRequest(validPayload))).status).toBe(400)
      expect(checkRateLimit.mock.calls.map((call) => call[1])).toEqual([
        expect.stringMatching(/^webhook:admission:custom:global:/),
      ])
      expect(mockEm.create).not.toHaveBeenCalled()
    })

    it.each([
      { depth: 0, forwarded: '192.0.2.10' },
      { depth: 2, forwarded: '192.0.2.10' },
      { depth: 1, forwarded: 'not-an-address' },
    ])('preserves bounded admission without a trusted address ($depth, $forwarded)', async ({ depth, forwarded }) => {
      mockContainer.resolve.mockImplementation((token: string): unknown => {
        if (token === 'em') return mockEm
        if (token === 'cache') return cache
        if (token === 'rateLimiterService') return { trustProxyDepth: depth }
        return null
      })
      cacheEntries.set('inbox_ops:rate_limit:webhook:admission:custom:unverified', Array<number>(300).fill(Date.now()))

      const response = await POST(makeSignedRequestWith(tenantSecret, validPayload, forwarded))
      expect(response.status).toBe(429)
      expect(checkRateLimit).toHaveBeenCalledWith(
        cache, 'webhook:admission:custom:unverified', undefined,
        { maxPerMinute: 300, maxPerHour: 3000, maxPerDay: 30000 },
        expect.objectContaining({ trustProxyDepth: depth }),
      )
      expect(mockFindOneWithDecryption).not.toHaveBeenCalled()

      const secondPayload = { ...validPayload, to: anotherSettings.inboxAddress }
      const globalFallback = await POST(makeSignedRequestWith(WEBHOOK_SECRET, secondPayload, forwarded))
      expect(globalFallback.status).toBe(200)
    })
  })

  describe('ReDoS and pre-parse admission rate-limit protection (issue #13926)', () => {
    it('rejects unsigned requests with 32,000 spaces or angle brackets in `to` without parsing or DB lookup', async () => {
      const parseSpy = jest.spyOn(emailParser, 'parseAddressListField')
      const timestamp = String(Math.floor(Date.now() / 1000))
      const payloads = [
        JSON.stringify({ to: `a${' '.repeat(32_000)}b` }),
        JSON.stringify({ to: '<'.repeat(32_000) }),
      ]

      try {
        const startedAt = performance.now()
        for (const body of payloads) {
          const response = await POST(new Request('http://localhost/api/inbox_ops/webhook/inbound', {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-webhook-signature': '00',
              'x-webhook-timestamp': timestamp,
            },
            body,
          }))
          expect(response.status).toBe(400)
          expect(await response.json()).toEqual({ error: 'Invalid signature' })
        }
        const elapsedMs = performance.now() - startedAt

        expect(elapsedMs).toBeLessThan(100)
        expect(parseSpy).not.toHaveBeenCalled()
        expect(mockFindOneWithDecryption).not.toHaveBeenCalled()
      } finally {
        parseSpy.mockRestore()
      }
    })

    it('rejects syntactically hex-valid unsigned requests with 32,000 spaces or `<` immediately without DB lookup', async () => {
      const timestamp = String(Math.floor(Date.now() / 1000))
      const bogusHexSignature = `sha256=${'0'.repeat(64)}`
      const payloads = [
        JSON.stringify({ to: `a${' '.repeat(32_000)}b` }),
        JSON.stringify({ to: '<'.repeat(32_000) }),
      ]

      const startedAt = performance.now()
      for (const body of payloads) {
        const response = await POST(new Request('http://localhost/api/inbox_ops/webhook/inbound', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-webhook-signature': bogusHexSignature,
            'x-webhook-timestamp': timestamp,
          },
          body,
        }))
        expect(response.status).toBe(400)
        expect(await response.json()).toEqual({ error: 'Missing recipient address' })
      }
      const elapsedMs = performance.now() - startedAt

      expect(elapsedMs).toBeLessThan(100)
      expect(mockFindOneWithDecryption).not.toHaveBeenCalled()
    })

    it('rejects requests with more than 1,000 recipient entries (including duplicates) before DB lookup', async () => {
      const timestamp = String(Math.floor(Date.now() / 1000))
      const bogusHexSignature = `sha256=${'0'.repeat(64)}`
      const duplicateCommaPayload = JSON.stringify({ to: Array.from({ length: 1001 }, () => 'dup@example.com').join(',') })
      const duplicateArrayPayload = JSON.stringify({ to: Array.from({ length: 1001 }, () => 'dup@example.com') })

      for (const body of [duplicateCommaPayload, duplicateArrayPayload]) {
        const response = await POST(new Request('http://localhost/api/inbox_ops/webhook/inbound', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-webhook-signature': bogusHexSignature,
            'x-webhook-timestamp': timestamp,
          },
          body,
        }))
        expect(response.status).toBe(400)
        expect(await response.json()).toEqual({ error: 'Too many recipients' })
      }
      expect(mockFindOneWithDecryption).not.toHaveBeenCalled()
    })

    it('rejects rate-limited custom webhook requests before JSON.parse and before recipient parsing', async () => {
      const { checkRateLimit } = jest.requireMock('@open-mercato/inbox-ops/modules/inbox_ops/lib/rateLimiter') as {
        checkRateLimit: jest.Mock
      }
      const jsonParseSpy = jest.spyOn(JSON, 'parse')
      const addressParseSpy = jest.spyOn(emailParser, 'parseAddressListField')
      const timestamp = String(Math.floor(Date.now() / 1000))

      try {
        checkRateLimit.mockReturnValueOnce({ allowed: false, retryAfterSeconds: 45 })
        const response = await POST(new Request('http://localhost/api/inbox_ops/webhook/inbound', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-webhook-signature': `sha256=${'0'.repeat(64)}`,
            'x-webhook-timestamp': timestamp,
          },
          body: '{not-valid-json',
        }))

        expect(response.status).toBe(429)
        expect(response.headers.get('Retry-After')).toBe('45')
        expect(jsonParseSpy).not.toHaveBeenCalled()
        expect(addressParseSpy).not.toHaveBeenCalled()
        expect(mockFindOneWithDecryption).not.toHaveBeenCalled()
      } finally {
        jsonParseSpy.mockRestore()
        addressParseSpy.mockRestore()
      }
    })

    it('rejects rate-limited Resend webhook requests before fetching Resend email or parsing recipients', async () => {
      const { checkRateLimit } = jest.requireMock('@open-mercato/inbox-ops/modules/inbox_ops/lib/rateLimiter') as {
        checkRateLimit: jest.Mock
      }
      const signingSecret = `whsec_${Buffer.from('test-resend-signing-secret').toString('base64')}`
      const timestamp = new Date()
      const webhookId = 'resend-rate-limited-1'
      const body = JSON.stringify({ type: 'email.received', data: { email_id: 'email-rl-1' } })
      const originalSigningSecret = process.env.RESEND_WEBHOOK_SIGNING_SECRET
      const originalResendApiKey = process.env.RESEND_API_KEY
      process.env.RESEND_WEBHOOK_SIGNING_SECRET = signingSecret
      process.env.RESEND_API_KEY = 're_test_key'

      const addressParseSpy = jest.spyOn(emailParser, 'parseAddressListField')
      try {
        checkRateLimit.mockReturnValueOnce({ allowed: false, retryAfterSeconds: 20 })
        const response = await POST(new Request('http://localhost/api/inbox_ops/webhook/inbound', {
          method: 'POST',
          headers: {
            'svix-id': webhookId,
            'svix-timestamp': String(Math.floor(timestamp.getTime() / 1000)),
            'svix-signature': new Webhook(signingSecret).sign(webhookId, timestamp, body),
          },
          body,
        }))

        expect(response.status).toBe(429)
        expect(response.headers.get('Retry-After')).toBe('20')
        expect(addressParseSpy).not.toHaveBeenCalled()
        expect(mockGetResendEmail).not.toHaveBeenCalled()
        expect(mockFindOneWithDecryption).not.toHaveBeenCalled()
      } finally {
        addressParseSpy.mockRestore()
        if (originalSigningSecret === undefined) delete process.env.RESEND_WEBHOOK_SIGNING_SECRET
        else process.env.RESEND_WEBHOOK_SIGNING_SECRET = originalSigningSecret
      }
    })

    it('bounds oversized HTML fetched from Resend and handles deeply nested blockquotes quickly (#14651)', async () => {
      const signingSecret = `whsec_${Buffer.from('test-resend-signing-secret').toString('base64')}`
      const timestamp = new Date()
      const webhookId = 'resend-nested-html-1'
      const body = JSON.stringify({ type: 'email.received', data: { email_id: 'email-nested-1', to: ['ops-123@inbox.mercato.local'] } })
      const originalSigningSecret = process.env.RESEND_WEBHOOK_SIGNING_SECRET
      const originalResendApiKey = process.env.RESEND_API_KEY
      process.env.RESEND_WEBHOOK_SIGNING_SECRET = signingSecret
      process.env.RESEND_API_KEY = 're_test_key'

      const oversizedHtml = `${'<blockquote>'.repeat(400)}<p>Urgent order</p>${'a\n'.repeat(1_200_000)}${'</blockquote>'.repeat(400)}`
      mockGetResendEmail.mockResolvedValueOnce({
        data: {
          from: 'buyer@example.com',
          to: ['ops-123@inbox.mercato.local'],
          subject: 'Deeply nested Resend email',
          html: oversizedHtml,
          message_id: '<resend-nested-1@example.com>',
          attachments: [],
        },
        error: null,
      })
      mockFindOneWithDecryption
        .mockResolvedValueOnce(mockSettings)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null)

      try {
        const start = performance.now()
        const response = await POST(new Request('http://localhost/api/inbox_ops/webhook/inbound', {
          method: 'POST',
          headers: {
            'svix-id': webhookId,
            'svix-timestamp': String(Math.floor(timestamp.getTime() / 1000)),
            'svix-signature': new Webhook(signingSecret).sign(webhookId, timestamp, body),
          },
          body,
        }))
        const elapsedMs = performance.now() - start

        expect(response.status).toBe(200)
        expect(elapsedMs).toBeLessThan(1000)
        const createdEmail = mockEm.create.mock.calls.find(([entity]) => entity === InboxEmail)?.[1] as {
          rawHtml?: string
          cleanedText?: string
        } | undefined
        expect(createdEmail).toBeDefined()
        expect((createdEmail?.rawHtml ?? '').length).toBeLessThanOrEqual(2 * 1024 * 1024)
        expect(createdEmail?.cleanedText).toContain('Urgent order')
      } finally {
        if (originalSigningSecret === undefined) delete process.env.RESEND_WEBHOOK_SIGNING_SECRET
        else process.env.RESEND_WEBHOOK_SIGNING_SECRET = originalSigningSecret
        if (originalResendApiKey === undefined) delete process.env.RESEND_API_KEY
        else process.env.RESEND_API_KEY = originalResendApiKey
      }
    })
  })
})
