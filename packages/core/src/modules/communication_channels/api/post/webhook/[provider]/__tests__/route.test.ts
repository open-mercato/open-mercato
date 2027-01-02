/** @jest-environment node */

const mockFindOneWithDecryption = jest.fn()
const mockFindWithDecryption = jest.fn()
const mockCreateRequestContainer = jest.fn()
const mockRegistryGet = jest.fn()
const mockEnqueue = jest.fn()
const mockCredentialsResolve = jest.fn()
const mockEmitEvent = jest.fn()
const mockReportError = jest.fn()

const mockEm = {
  fork: jest.fn(),
}

const mockContainer = {
  resolve: jest.fn((token: string) => {
    if (token === 'em') return mockEm
    if (token === 'integrationCredentialsService') {
      return { resolve: mockCredentialsResolve }
    }
    return undefined
  }),
}

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...args),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => mockCreateRequestContainer(...args),
}))

jest.mock('../../../../../lib/adapter-registry-singleton', () => ({
  getChannelAdapterRegistry: () => ({ get: mockRegistryGet }),
}))

jest.mock('../../../../../lib/queue', () => ({
  COMMUNICATION_CHANNELS_QUEUES: {
    inbound: 'communication_channels.inbound',
    reactions: 'communication_channels.reactions',
  },
  getCommunicationChannelsQueue: () => ({ enqueue: mockEnqueue }),
}))

jest.mock('../../../../../events', () => ({
  emitCommunicationChannelsEvent: (...args: unknown[]) => mockEmitEvent(...args),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: (...args: unknown[]) => mockReportError(...args) }),
}))

import { resetUntrustedAdmissionState } from '@open-mercato/core/modules/integrations/lib/untrusted-webhook-admission'
import { metadata, POST } from '../route'

function systemEmailChannel(overrides: Record<string, unknown> = {}) {
  return {
    id: 'channel-1',
    providerKey: 'resend',
    channelType: 'email',
    tenantId: 'tenant-1',
    organizationId: 'org-1',
    userId: null,
    credentialsRef: null,
    ...overrides,
  }
}

function postWebhook(provider = 'resend') {
  return POST(
    new Request(`http://localhost/api/communication_channels/webhook/${provider}`, {
      method: 'POST',
      body: '{"type":"email.bounced"}',
    }),
    { params: Promise.resolve({ provider }) },
  )
}

const bounceUpdate = {
  externalMessageId: 'em_1',
  status: 'bounced',
  providerEventType: 'email.bounced',
  reason: 'Permanent: Mailbox does not exist',
  occurredAt: '2026-12-17T10:00:00.000Z',
}

describe('POST /api/communication_channels/webhook/[provider]', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockEm.fork.mockReturnValue(mockEm)
    mockCreateRequestContainer.mockResolvedValue(mockContainer)
    mockCredentialsResolve.mockResolvedValue({})
    mockEnqueue.mockResolvedValue(undefined)
    mockEmitEvent.mockResolvedValue(undefined)
  })

  it('rejects an oversized declared body before adapter verification', async () => {
    const verifyWebhook = jest.fn()
    mockRegistryGet.mockReturnValue({ verifyWebhook })
    const request = new Request('http://localhost/api/communication_channels/webhook/test', {
      method: 'POST',
      headers: { 'content-length': String(1024 * 1024 + 1) },
      body: '{}',
    })

    const response = await POST(request, { params: Promise.resolve({ provider: 'test' }) })

    expect(response.status).toBe(413)
    expect(verifyWebhook).not.toHaveBeenCalled()
    expect(mockFindWithDecryption).not.toHaveBeenCalled()
  })

  it('does not cap provider webhook verification to the newest 50 channels', async () => {
    const candidates = Array.from({ length: 60 }, (_, index) => {
      const n = String(index + 1).padStart(3, '0')
      return {
        id: `channel-${n}`,
        providerKey: 'test',
        channelType: 'email',
        tenantId: `tenant-${n}`,
        organizationId: null,
        userId: null,
        credentialsRef: null,
      }
    })
    mockFindWithDecryption.mockImplementation(
      async (
        _em: unknown,
        _entity: unknown,
        _where: unknown,
        options?: { limit?: number },
      ) => candidates.slice(0, options?.limit ?? candidates.length),
    )
    mockRegistryGet.mockReturnValue({
      verifyWebhook: jest.fn(async ({ scope }: { scope: { tenantId: string } }) => {
        if (scope.tenantId === 'tenant-060') {
          return { eventType: 'message', raw: { ok: true } }
        }
        throw new Error('signature mismatch')
      }),
    })

    const response = await POST(
      new Request('http://localhost/api/communication_channels/webhook/test', {
        method: 'POST',
        body: '{"ok":true}',
      }),
      { params: Promise.resolve({ provider: 'test' }) },
    )

    expect(response.status).toBe(202)
    expect(mockFindWithDecryption.mock.calls[0][3]).not.toHaveProperty('limit')
    expect(mockEnqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        channelId: 'channel-060',
        // Ingest scope uses the channel's REAL org (null here), matching the poll
        // and dedicated gmail webhook path — NOT the tenantId fallback
        // that `candidateScope` uses for credential/verify lookups (that fallback
        // must not leak into ingest, or dedup diverges for null-org channels).
        scope: { tenantId: 'tenant-060', organizationId: null },
      }),
    )
  })

  it('drops webhook events without enqueuing when the personal channel owner is deactivated (#13938)', async () => {
    mockFindWithDecryption.mockResolvedValue([
      {
        id: 'channel-personal',
        providerKey: 'test',
        channelType: 'email',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        userId: 'user-deactivated',
        credentialsRef: null,
      },
    ])
    mockFindOneWithDecryption.mockResolvedValueOnce(null)
    mockRegistryGet.mockReturnValue({
      verifyWebhook: jest.fn(async () => ({ eventType: 'message', raw: { ok: true } })),
    })

    const response = await POST(
      new Request('http://localhost/api/communication_channels/webhook/test', {
        method: 'POST',
        body: '{"ok":true}',
      }),
      { params: Promise.resolve({ provider: 'test' }) },
    )

    expect(response.status).toBe(202)
    expect(await response.json()).toEqual({ received: true, queued: false })
    expect(mockEnqueue).not.toHaveBeenCalled()
    expect(mockEmitEvent).not.toHaveBeenCalled()
  })

  describe('delivery status updates', () => {
    it('emits the delivery status in the scope of the channel that verified the signature', async () => {
      mockFindWithDecryption.mockResolvedValue([
        systemEmailChannel({ id: 'channel-other', tenantId: 'tenant-2', organizationId: 'org-2' }),
        systemEmailChannel(),
      ])
      mockRegistryGet.mockReturnValue({
        verifyWebhook: jest.fn(async ({ scope }: { scope: { tenantId: string } }) => {
          if (scope.tenantId !== 'tenant-1') throw new Error('signature mismatch')
          return { eventType: 'status_update', raw: {}, deliveryStatus: bounceUpdate }
        }),
      })

      const response = await postWebhook()

      expect(response.status).toBe(202)
      await expect(response.json()).resolves.toEqual({ received: true, queued: true, kind: 'delivery_status' })
      expect(mockEmitEvent).toHaveBeenCalledWith(
        'communication_channels.message.delivery_status',
        {
          channelId: 'channel-1',
          providerKey: 'resend',
          channelType: 'email',
          externalMessageId: 'em_1',
          status: 'bounced',
          providerEventType: 'email.bounced',
          reason: 'Permanent: Mailbox does not exist',
          occurredAt: '2026-12-17T10:00:00.000Z',
          tenantId: 'tenant-1',
          organizationId: 'org-1',
        },
        { persistent: true, tenantId: 'tenant-1', organizationId: 'org-1' },
      )
      expect(mockEnqueue).not.toHaveBeenCalled()
    })

    describe('tenants sharing one provider signing secret', () => {
      // Mirrors the Resend adapter: one shared secret verifies for every channel; a scope tag on
      // the event makes channels of other tenants reject it, an untagged event verifies for all.
      function sharedSecretAdapter(tenantTag: string | null) {
        return {
          verifyWebhook: jest.fn(async ({ scope }: { scope: { tenantId: string } }) => {
            if (tenantTag && tenantTag !== scope.tenantId) throw new Error('event belongs to another tenant')
            return { eventType: 'status_update', raw: {}, deliveryStatus: bounceUpdate }
          }),
        }
      }

      it('never records an untagged delivery status under a guessed tenant', async () => {
        mockFindWithDecryption.mockResolvedValue([
          systemEmailChannel({ id: 'channel-newest', tenantId: 'tenant-2', organizationId: 'org-2' }),
          systemEmailChannel(),
        ])
        const adapter = sharedSecretAdapter(null)
        mockRegistryGet.mockReturnValue(adapter)

        const response = await postWebhook()

        expect(response.status).toBe(202)
        await expect(response.json()).resolves.toEqual({
          received: true,
          queued: false,
          kind: 'delivery_status',
          reason: 'ambiguous_scope',
        })
        expect(adapter.verifyWebhook).toHaveBeenCalledTimes(2)
        expect(mockEmitEvent).not.toHaveBeenCalled()
        expect(mockEnqueue).not.toHaveBeenCalled()
      })

      it('records a tagged delivery status under the tagged tenant, not the newest channel', async () => {
        mockFindWithDecryption.mockResolvedValue([
          systemEmailChannel({ id: 'channel-newest', tenantId: 'tenant-2', organizationId: 'org-2' }),
          systemEmailChannel(),
          systemEmailChannel({ id: 'channel-oldest', tenantId: 'tenant-3', organizationId: 'org-3' }),
        ])
        mockRegistryGet.mockReturnValue(sharedSecretAdapter('tenant-1'))

        const response = await postWebhook()

        expect(response.status).toBe(202)
        expect(mockEmitEvent).toHaveBeenCalledTimes(1)
        expect(mockEmitEvent.mock.calls[0][1]).toMatchObject({ channelId: 'channel-1', tenantId: 'tenant-1', organizationId: 'org-1' })
      })

      it.each([
        ['two organizations', 'org-2', 'org-1'],
        ['a tenant-wide channel, then an organization channel', null, 'org-1'],
        ['an organization channel, then a tenant-wide channel', 'org-1', null],
      ])('never records an untagged delivery status verified in one tenant by %s', async (_label, first, second) => {
        mockFindWithDecryption.mockResolvedValue([
          systemEmailChannel({ id: 'channel-newest', organizationId: first }),
          systemEmailChannel({ organizationId: second }),
        ])
        mockRegistryGet.mockReturnValue(sharedSecretAdapter(null))

        const response = await postWebhook()

        expect(response.status).toBe(202)
        await expect(response.json()).resolves.toEqual({
          received: true,
          queued: false,
          kind: 'delivery_status',
          reason: 'ambiguous_scope',
        })
        expect(mockEmitEvent).not.toHaveBeenCalled()
        expect(mockEnqueue).not.toHaveBeenCalled()
      })

      it.each([['org-1'], [null]])('records an untagged delivery status when only channels of one scope verify it (organization %s)', async (organizationId) => {
        mockFindWithDecryption.mockResolvedValue([
          systemEmailChannel({ id: 'channel-newest', organizationId }),
          systemEmailChannel({ organizationId }),
        ])
        mockRegistryGet.mockReturnValue(sharedSecretAdapter(null))

        const response = await postWebhook()

        expect(response.status).toBe(202)
        expect(mockEmitEvent).toHaveBeenCalledTimes(1)
        expect(mockEmitEvent.mock.calls[0][1]).toMatchObject({ channelId: 'channel-newest', tenantId: 'tenant-1', organizationId })
      })
    })

    it('passes the tenant-wide channel credentials to verification even without a credentialsRef', async () => {
      mockFindWithDecryption.mockResolvedValue([systemEmailChannel()])
      mockCredentialsResolve.mockResolvedValue({ apiKey: 'key', webhookSecret: 'whsec_x' })
      const verifyWebhook = jest.fn(async () => ({ eventType: 'status_update', raw: {}, deliveryStatus: bounceUpdate }))
      mockRegistryGet.mockReturnValue({ verifyWebhook })

      await postWebhook()

      expect(mockCredentialsResolve).toHaveBeenCalledWith('channel_resend', {
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        userId: null,
      })
      expect(verifyWebhook).toHaveBeenCalledWith(
        expect.objectContaining({ credentials: { apiKey: 'key', webhookSecret: 'whsec_x' } }),
      )
    })

    it('truncates a long provider reason', async () => {
      mockFindWithDecryption.mockResolvedValue([systemEmailChannel()])
      mockRegistryGet.mockReturnValue({
        verifyWebhook: jest.fn(async () => ({
          eventType: 'status_update',
          raw: {},
          deliveryStatus: { ...bounceUpdate, reason: 'x'.repeat(2000) },
        })),
      })

      await postWebhook()

      expect(mockEmitEvent.mock.calls[0][1].reason).toHaveLength(500)
    })

    it('answers 500 so the provider retries when the event cannot be recorded', async () => {
      mockFindWithDecryption.mockResolvedValue([systemEmailChannel()])
      mockRegistryGet.mockReturnValue({
        verifyWebhook: jest.fn(async () => ({ eventType: 'status_update', raw: {}, deliveryStatus: bounceUpdate })),
      })
      mockEmitEvent.mockRejectedValue(new Error('bus down'))

      const response = await postWebhook()

      expect(response.status).toBe(500)
      expect(mockReportError).toHaveBeenCalledWith(
        expect.any(Error),
        expect.objectContaining({ code: 'communication_channels.delivery_status_event_failed' }),
      )
    })

    it('still acknowledges a status update without a delivery status as not handled', async () => {
      mockFindWithDecryption.mockResolvedValue([systemEmailChannel()])
      mockRegistryGet.mockReturnValue({
        verifyWebhook: jest.fn(async () => ({ eventType: 'status_update', raw: {} })),
      })

      const response = await postWebhook()

      expect(response.status).toBe(202)
      await expect(response.json()).resolves.toEqual(expect.objectContaining({ queued: false }))
      expect(mockEmitEvent).not.toHaveBeenCalled()
    })

    it('rejects with 401 when no channel verifies the signature', async () => {
      mockFindWithDecryption.mockResolvedValue([systemEmailChannel()])
      mockRegistryGet.mockReturnValue({
        verifyWebhook: jest.fn(async () => {
          throw new Error('signature mismatch')
        }),
      })

      const response = await postWebhook()

      expect(response.status).toBe(401)
      expect(mockEmitEvent).not.toHaveBeenCalled()
    })
  })

  describe('rate-limit bucket isolation (#14664)', () => {
    let activeLimiter: object | null = null

    function installStatefulLimiter(trustProxyDepth: number) {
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
      mockCreateRequestContainer.mockResolvedValue({
        resolve: jest.fn((token: string) => {
          if (token === 'em') return mockEm
          if (token === 'integrationCredentialsService') return { resolve: mockCredentialsResolve }
          if (token === 'rateLimiterService') return limiter
          return undefined
        }),
      })
      return { counts, limiter }
    }

    afterEach(() => {
      resetUntrustedAdmissionState(activeLimiter)
      activeLimiter = null
    })

    it('does not declare dispatcher-level metadata.POST.rateLimit', () => {
      expect('rateLimit' in metadata.POST).toBe(false)
    })

    it('returns 404 for unknown providers without consuming any rate-limit bucket', async () => {
      const { counts } = installStatefulLimiter(0)
      mockRegistryGet.mockReturnValue(undefined)

      const response = await postWebhook('does-not-exist')

      expect(response.status).toBe(404)
      expect(mockCreateRequestContainer).not.toHaveBeenCalled()
      expect(counts.size).toBe(0)
    })

    it('at trustProxyDepth=0 isolates unverified floods from valid signed webhooks and from other providers', async () => {
      const { counts } = installStatefulLimiter(0)
      const verifyWebhook = jest.fn(async ({ headers }: { headers: Record<string, string> }) => {
        if (headers['x-webhook-sig'] !== 'valid-sig') {
          throw new Error('signature mismatch')
        }
        return { eventType: 'message', raw: { ok: true } }
      })
      mockRegistryGet.mockImplementation((provider: string) =>
        provider === 'resend' || provider === 'slack' ? { verifyWebhook } : undefined,
      )
      mockFindWithDecryption.mockResolvedValue([systemEmailChannel()])

      for (let attempt = 0; attempt < 120; attempt += 1) {
        const res = await POST(
          new Request('http://localhost/api/communication_channels/webhook/resend', {
            method: 'POST',
            headers: { 'x-forwarded-for': `198.51.100.${(attempt % 200) + 1}` },
            body: '{"type":"forged"}',
          }),
          { params: Promise.resolve({ provider: 'resend' }) },
        )
        expect(res.status).toBe(401)
      }

      mockFindWithDecryption.mockClear()
      verifyWebhook.mockClear()
      const throttledReplay = await POST(
        new Request('http://localhost/api/communication_channels/webhook/resend', {
          method: 'POST',
          headers: { 'x-forwarded-for': '203.0.113.99' },
          body: '{"type":"forged"}',
        }),
        { params: Promise.resolve({ provider: 'resend' }) },
      )
      expect(throttledReplay.status).toBe(429)
      expect(throttledReplay.headers.get('retry-after')).toBe('60')
      expect(mockFindWithDecryption).not.toHaveBeenCalled()
      expect(verifyWebhook).not.toHaveBeenCalled()

      // Another provider stays completely isolated from resend's unverified flood.
      const otherProvider = await POST(
        new Request('http://localhost/api/communication_channels/webhook/slack', {
          method: 'POST',
          body: '{"type":"forged"}',
        }),
        { params: Promise.resolve({ provider: 'slack' }) },
      )
      expect(otherProvider.status).toBe(401)

      // Valid signed webhook on the flooded provider still succeeds and refunds admission.
      const validResponse = await POST(
        new Request('http://localhost/api/communication_channels/webhook/resend', {
          method: 'POST',
          headers: { 'x-webhook-sig': 'valid-sig' },
          body: '{"type":"real"}',
        }),
        { params: Promise.resolve({ provider: 'resend' }) },
      )
      expect(validResponse.status).toBe(202)
      expect(mockEnqueue).toHaveBeenCalledTimes(1)
      expect(counts.get('cc_webhook_inbound:admission:resend') ?? 0).toBe(0)
    })

    it('at trustProxyDepth=0 isolates verified per-channel buckets across tenants', async () => {
      installStatefulLimiter(0)
      mockFindWithDecryption.mockResolvedValue([
        systemEmailChannel({ id: 'channel-a', tenantId: 'tenant-a', organizationId: 'org-a' }),
        systemEmailChannel({ id: 'channel-b', tenantId: 'tenant-b', organizationId: 'org-b' }),
      ])
      mockRegistryGet.mockReturnValue({
        verifyWebhook: jest.fn(async ({ headers, scope }: { headers: Record<string, string>; scope: { tenantId: string } }) => {
          if (headers['x-tenant-sig'] !== scope.tenantId) throw new Error('signature mismatch')
          return { eventType: 'message', raw: { ok: true } }
        }),
      })

      for (let attempt = 0; attempt < 120; attempt += 1) {
        const res = await POST(
          new Request('http://localhost/api/communication_channels/webhook/resend', {
            method: 'POST',
            headers: { 'x-tenant-sig': 'tenant-a' },
            body: '{}',
          }),
          { params: Promise.resolve({ provider: 'resend' }) },
        )
        expect(res.status).toBe(202)
      }

      const limitedA = await POST(
        new Request('http://localhost/api/communication_channels/webhook/resend', {
          method: 'POST',
          headers: { 'x-tenant-sig': 'tenant-a' },
          body: '{}',
        }),
        { params: Promise.resolve({ provider: 'resend' }) },
      )
      expect(limitedA.status).toBe(429)

      const allowedB = await POST(
        new Request('http://localhost/api/communication_channels/webhook/resend', {
          method: 'POST',
          headers: { 'x-tenant-sig': 'tenant-b' },
          body: '{}',
        }),
        { params: Promise.resolve({ provider: 'resend' }) },
      )
      expect(allowedB.status).toBe(202)
    })

    it('at trustProxyDepth=1 enforces per-IP per-provider rate limiting before body reading', async () => {
      installStatefulLimiter(1)
      const verifyWebhook = jest.fn(async () => ({ eventType: 'message', raw: { ok: true } }))
      mockRegistryGet.mockReturnValue({ verifyWebhook })
      mockFindWithDecryption.mockResolvedValue([systemEmailChannel()])

      for (let attempt = 0; attempt < 120; attempt += 1) {
        const res = await POST(
          new Request('http://localhost/api/communication_channels/webhook/resend', {
            method: 'POST',
            headers: { 'x-forwarded-for': '203.0.113.5' },
            body: '{}',
          }),
          { params: Promise.resolve({ provider: 'resend' }) },
        )
        expect(res.status).toBe(202)
      }

      mockFindWithDecryption.mockClear()
      verifyWebhook.mockClear()
      const limitedIpA = await POST(
        new Request('http://localhost/api/communication_channels/webhook/resend', {
          method: 'POST',
          headers: { 'x-forwarded-for': '203.0.113.5' },
          body: '{}',
        }),
        { params: Promise.resolve({ provider: 'resend' }) },
      )
      expect(limitedIpA.status).toBe(429)
      expect(mockFindWithDecryption).not.toHaveBeenCalled()
      expect(verifyWebhook).not.toHaveBeenCalled()

      const allowedIpB = await POST(
        new Request('http://localhost/api/communication_channels/webhook/resend', {
          method: 'POST',
          headers: { 'x-forwarded-for': '203.0.113.6' },
          body: '{}',
        }),
        { params: Promise.resolve({ provider: 'resend' }) },
      )
      expect(allowedIpB.status).toBe(202)
    })

    it('does not charge unverified failures on 413 payload_too_large or database lookup errors at trustProxyDepth=0', async () => {
      const { counts } = installStatefulLimiter(0)
      mockRegistryGet.mockReturnValue({ verifyWebhook: jest.fn() })

      const tooLarge = await POST(
        new Request('http://localhost/api/communication_channels/webhook/resend', {
          method: 'POST',
          headers: { 'content-length': String(1024 * 1024 + 1) },
          body: '{}',
        }),
        { params: Promise.resolve({ provider: 'resend' }) },
      )
      expect(tooLarge.status).toBe(413)

      mockFindWithDecryption.mockRejectedValueOnce(new Error('db unavailable'))
      const lookupFailed = await postWebhook('resend')
      expect(lookupFailed.status).toBe(401)
      expect(mockReportError).toHaveBeenCalledWith(
        expect.any(Error),
        expect.objectContaining({ code: 'communication_channels.webhook_lookup_failed' }),
      )
      expect(counts.size).toBe(0)
    })

    it('isolates ambiguous delivery-status webhooks into provider:ambiguous without draining a verified channel bucket', async () => {
      const { counts } = installStatefulLimiter(0)
      const channelA = systemEmailChannel({ id: 'ch-a', tenantId: 'tenant-a', organizationId: 'org-a' })
      const channelB = systemEmailChannel({ id: 'ch-b', tenantId: 'tenant-b', organizationId: 'org-b' })
      mockFindWithDecryption.mockResolvedValue([channelA, channelB])
      mockRegistryGet.mockReturnValue({
        verifyWebhook: jest.fn(async ({ headers, scope }: { headers: Record<string, string>; scope: { tenantId: string } }) => {
          if (headers['x-ambiguous'] === '1') {
            return { eventType: 'status_update', deliveryStatus: { status: 'delivered', externalMessageId: 'ext-1' }, raw: {} }
          }
          if (headers['x-tenant-sig'] === scope.tenantId) {
            return { eventType: 'message', raw: {} }
          }
          throw new Error('invalid signature')
        }),
      })

      for (let attempt = 0; attempt < 120; attempt += 1) {
        const res = await POST(
          new Request('http://localhost/api/communication_channels/webhook/resend', {
            method: 'POST',
            headers: { 'x-ambiguous': '1' },
            body: '{}',
          }),
          { params: Promise.resolve({ provider: 'resend' }) },
        )
        expect(res.status).toBe(202)
      }
      expect(counts.get('cc_webhook_inbound:verified:resend:ambiguous')).toBe(120)

      const ambiguousLimited = await POST(
        new Request('http://localhost/api/communication_channels/webhook/resend', {
          method: 'POST',
          headers: { 'x-ambiguous': '1' },
          body: '{}',
        }),
        { params: Promise.resolve({ provider: 'resend' }) },
      )
      expect(ambiguousLimited.status).toBe(429)

      const verifiedStillAllowed = await POST(
        new Request('http://localhost/api/communication_channels/webhook/resend', {
          method: 'POST',
          headers: { 'x-tenant-sig': 'tenant-a' },
          body: '{}',
        }),
        { params: Promise.resolve({ provider: 'resend' }) },
      )
      expect(verifiedStillAllowed.status).toBe(202)
    })

    it('releases the admission concurrency slot even when em resolution throws at trustProxyDepth=0', async () => {
      installStatefulLimiter(0)
      mockRegistryGet.mockReturnValue({
        verifyWebhook: jest.fn(async () => ({ eventType: 'message', raw: {} })),
      })
      mockFindWithDecryption.mockResolvedValue([systemEmailChannel()])

      // Exhaust the unverified bucket so under-pressure concurrency cap (2) is active.
      mockRegistryGet.mockReturnValueOnce({ verifyWebhook: jest.fn(async () => { throw new Error('bad') }) })
      for (let attempt = 0; attempt < 120; attempt += 1) {
        mockRegistryGet.mockReturnValueOnce({ verifyWebhook: jest.fn(async () => { throw new Error('bad') }) })
        await postWebhook('resend')
      }

      // Throw during em.fork() 3 times (exceeding under-pressure concurrency cap of 2).
      for (let attempt = 0; attempt < 3; attempt += 1) {
        mockEm.fork.mockImplementationOnce(() => {
          throw new Error('em fork failed')
        })
        const failed = await POST(
          new Request('http://localhost/api/communication_channels/webhook/resend', {
            method: 'POST',
            headers: { 'x-attempt': String(attempt) },
            body: `{"attempt":${attempt}}`,
          }),
          { params: Promise.resolve({ provider: 'resend' }) },
        )
        expect(failed.status).toBe(401)
      }

      // Scope must NOT be wedged — a valid signed webhook still succeeds.
      mockRegistryGet.mockReturnValue({
        verifyWebhook: jest.fn(async () => ({ eventType: 'message', raw: {} })),
      })
      const validAfterErrors = await POST(
        new Request('http://localhost/api/communication_channels/webhook/resend', {
          method: 'POST',
          headers: { 'x-valid': '1' },
          body: '{"valid":true}',
        }),
        { params: Promise.resolve({ provider: 'resend' }) },
      )
      expect(validAfterErrors.status).toBe(202)
    })
  })
})
