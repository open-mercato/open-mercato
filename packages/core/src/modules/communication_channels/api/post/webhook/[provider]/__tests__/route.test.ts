/** @jest-environment node */

const mockFindWithDecryption = jest.fn()
const mockCreateRequestContainer = jest.fn()
const mockRegistryGet = jest.fn()
const mockEnqueue = jest.fn()
const mockCredentialsResolve = jest.fn()
const mockEmitEvent = jest.fn()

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

import { POST } from '../route'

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
    expect(mockCreateRequestContainer).not.toHaveBeenCalled()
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
        { persistent: true },
      )
      expect(mockEnqueue).not.toHaveBeenCalled()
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
})
