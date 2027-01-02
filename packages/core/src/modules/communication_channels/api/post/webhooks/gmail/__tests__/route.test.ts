/** @jest-environment node */

const mockVerify = jest.fn()
const mockDecode = jest.fn()
const mockFindWithDecryption = jest.fn()
const mockEnqueue = jest.fn()

jest.mock('../../../../../lib/gmail-pubsub-jwt', () => ({
  decodeGmailPubSubBody: (...args: unknown[]) => mockDecode(...args),
  getGmailPubSubVerifier: jest.fn(() => ({ verify: mockVerify })),
  GmailPubSubJwtError: class GmailPubSubJwtError extends Error {},
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...args),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: (token: string) => (token === 'em' ? { fork: () => ({}) } : undefined),
  })),
}))

jest.mock('../../../../../lib/queue', () => ({
  COMMUNICATION_CHANNELS_QUEUES: {
    gmailHistorySync: 'communication-channels-gmail-history-sync',
  },
  getCommunicationChannelsQueue: () => ({ enqueue: mockEnqueue }),
}))

import { User } from '@open-mercato/core/modules/auth/data/entities'
import { POST } from '../route'

describe('POST /api/communication_channels/webhooks/gmail', () => {
  const originalAudience = process.env.OM_GMAIL_PUBSUB_AUDIENCE
  const originalEmail = process.env.OM_GMAIL_PUBSUB_SERVICE_ACCOUNT_EMAIL

  beforeEach(() => {
    jest.clearAllMocks()
    process.env.OM_GMAIL_PUBSUB_AUDIENCE = 'https://app.example/api/communication_channels/webhooks/gmail'
    process.env.OM_GMAIL_PUBSUB_SERVICE_ACCOUNT_EMAIL = 'gmail-push@example.iam.gserviceaccount.com'
  })

  afterAll(() => {
    if (originalAudience === undefined) delete process.env.OM_GMAIL_PUBSUB_AUDIENCE
    else process.env.OM_GMAIL_PUBSUB_AUDIENCE = originalAudience
    if (originalEmail === undefined) delete process.env.OM_GMAIL_PUBSUB_SERVICE_ACCOUNT_EMAIL
    else process.env.OM_GMAIL_PUBSUB_SERVICE_ACCOUNT_EMAIL = originalEmail
  })

  it('rejects an oversized declared body before JWT verification', async () => {
    const request = new Request('http://localhost/api/communication_channels/webhooks/gmail', {
      method: 'POST',
      headers: { 'content-length': String(1024 * 1024 + 1) },
      body: '{}',
    })

    const response = await POST(request)

    expect(response.status).toBe(413)
    expect(mockVerify).not.toHaveBeenCalled()
  })

  it('skips deactivated personal channel owners while enqueuing active and shared Gmail channels (#13938)', async () => {
    mockVerify.mockResolvedValue(undefined)
    mockDecode.mockReturnValue({ emailAddress: 'mailbox@example.com', historyId: '999' })
    mockFindWithDecryption.mockImplementation(async (_em: unknown, entity: unknown) => {
      if (entity === User) return [{ id: 'user-active' }]
      return [
        { id: 'ch-deactivated', tenantId: 't-1', organizationId: 'o-1', userId: 'user-deactivated' },
        { id: 'ch-active', tenantId: 't-1', organizationId: 'o-1', userId: 'user-active' },
        { id: 'ch-shared', tenantId: 't-1', organizationId: 'o-1', userId: null },
      ]
    })

    const request = new Request('http://localhost/api/communication_channels/webhooks/gmail', {
      method: 'POST',
      headers: { authorization: 'Bearer test-token' },
      body: '{}',
    })

    const response = await POST(request)

    expect(response.status).toBe(204)
    expect(mockEnqueue.mock.calls.map((c) => (c[0] as { channelId: string }).channelId)).toEqual([
      'ch-active',
      'ch-shared',
    ])
  })
})
