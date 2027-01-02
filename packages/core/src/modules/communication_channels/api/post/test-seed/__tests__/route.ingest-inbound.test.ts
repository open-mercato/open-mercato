/** @jest-environment node */

const mockGetAuthFromRequest = jest.fn()
const mockCreateRequestContainer = jest.fn()
const mockFindOneWithDecryption = jest.fn()
const mockCommandExecute = jest.fn()
const mockNormalizeInbound = jest.fn()
const mockLoadAcl = jest.fn()
const mockRawSql = jest.fn()

const mockEm = {
  fork: jest.fn(),
  create: jest.fn(),
  persist: jest.fn(),
  flush: jest.fn(),
  find: jest.fn(),
  getConnection: jest.fn(() => ({ execute: mockRawSql })),
}

const mockContainer = {
  resolve: jest.fn((token: string) => {
    if (token === 'em') return mockEm
    if (token === 'rbacService') return { loadAcl: mockLoadAcl }
    if (token === 'commandBus') return { execute: (...args: unknown[]) => mockCommandExecute(...args) }
    if (token === 'channelAdapterRegistry') {
      return { get: () => ({ normalizeInbound: mockNormalizeInbound }) }
    }
    return undefined
  }),
}

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => mockGetAuthFromRequest(...args),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => mockCreateRequestContainer(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (key: string, fallback?: string) =>
      key === 'api.errors.serviceUnavailable' ? 'Service temporarily unavailable' : fallback ?? key,
  }),
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
}))

jest.mock('../../../../events', () => ({
  emitCommunicationChannelsEvent: jest.fn(async () => undefined),
}))

jest.mock('../../../../lib/test-seed', () => ({
  TEST_SEED_PROVIDER_KEY: '__test_seed__',
  TEST_SEED_CHAT_PROVIDER_KEY: '__test_seed_chat__',
  ensureTestSeedAdapterRegistered: jest.fn(),
  isTestChannelSeedingEnabled: () => true,
}))

import { z } from 'zod'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { EncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { CommandInterceptorError } from '@open-mercato/shared/lib/commands/errors'
import { POST } from '../route'

const CALLER_USER = 'caller-user-id'
const CALLER_TENANT = '11111111-1111-4111-8111-111111111111'
const CALLER_ORG = '22222222-2222-4222-8222-222222222222'
const OTHER_ORG = '22222222-2222-4222-8222-222222222223'
const CHANNEL_ID = '33333333-3333-4333-8333-333333333333'

const ORG_ROWS = [
  { id: CALLER_ORG, descendantIds: [] },
  { id: OTHER_ORG, descendantIds: [] },
]

function ingestRequest(overrides: Record<string, unknown> = {}, cookie?: string): Request {
  return new Request('http://localhost/api/communication_channels/test-seed', {
    method: 'POST',
    headers: cookie ? { cookie } : undefined,
    body: JSON.stringify({
      action: 'ingest-inbound',
      channelId: CHANNEL_ID,
      senderIdentifier: '1499156851487539260',
      senderDisplayName: 'Karol Kapsa',
      body: 'hello from a guild channel',
      externalMessageId: 'chat-message-1',
      externalConversationId: 'chat-conversation-1',
      ...overrides,
    }),
  })
}

beforeEach(() => {
  jest.clearAllMocks()
  mockEm.fork.mockReturnValue(mockEm)
  mockEm.find.mockImplementation(async (_entity: unknown, filter: Record<string, unknown>) => {
    const requested = (filter?.id as { $in?: unknown } | undefined)?.$in
    if (!Array.isArray(requested)) return ORG_ROWS
    return ORG_ROWS.filter((org) => requested.includes(org.id))
  })
  mockCreateRequestContainer.mockResolvedValue(mockContainer)
  mockGetAuthFromRequest.mockResolvedValue({
    sub: CALLER_USER,
    tenantId: CALLER_TENANT,
    orgId: CALLER_ORG,
  })
  mockLoadAcl.mockResolvedValue({
    isSuperAdmin: false,
    features: ['communication_channels.connect_user_channel'],
    organizations: null,
  })
  mockFindOneWithDecryption.mockResolvedValue({
    id: CHANNEL_ID,
    userId: CALLER_USER,
    providerKey: '__test_seed_chat__',
    channelType: 'discord',
    // A real chat channel carries no email-derived identifier (#4977).
    externalIdentifier: null,
  })
  mockNormalizeInbound.mockImplementation(async (raw: { raw: Record<string, unknown> }) => ({
    externalMessageId: raw.raw.externalMessageId,
    externalConversationId: raw.raw.externalConversationId,
    senderIdentifier: raw.raw.senderIdentifier,
    senderDisplayName: raw.raw.senderDisplayName,
    body: raw.raw.body,
    bodyFormat: 'text',
    timestamp: new Date(),
    channelPayload: {},
    channelContentType: 'text/plain',
    channelMetadata: {},
  }))
  mockCommandExecute.mockResolvedValue({
    result: {
      status: 'created',
      messageId: 'message-1',
      externalConversationId: 'conversation-1',
      channelLinkId: 'link-1',
    },
  })
})

describe('POST /api/communication_channels/test-seed — ingest-inbound (#4975)', () => {
  it('drives the real ingest command instead of seeding rows behind it', async () => {
    const response = await POST(ingestRequest())

    expect(response.status).toBe(201)
    expect(mockNormalizeInbound).toHaveBeenCalledTimes(1)
    expect(mockCommandExecute).toHaveBeenCalledWith(
      'communication_channels.message.ingest_inbound',
      expect.anything(),
    )
    // No SQL shortcut: the platform message must come from the compose command.
    expect(mockRawSql).not.toHaveBeenCalled()
  })

  it('passes the channel row type through, so the hub applies the right identity contract', async () => {
    await POST(ingestRequest())

    const ingestInput = mockCommandExecute.mock.calls[0][1].input
    expect(ingestInput.channelType).toBe('discord')
    expect(ingestInput.providerKey).toBe('__test_seed_chat__')
    expect(ingestInput.scope).toEqual({ tenantId: CALLER_TENANT, organizationId: CALLER_ORG })
  })

  it('never invents an address anywhere in the ingested payload', async () => {
    await POST(ingestRequest())

    const ingestInput = mockCommandExecute.mock.calls[0][1].input
    expect(JSON.stringify(ingestInput)).not.toContain('@')
    expect(ingestInput.message.senderIdentifier).toBe('1499156851487539260')
  })

  it('reports the ingest outcome verbatim', async () => {
    const response = await POST(ingestRequest())

    expect(await response.json()).toEqual({
      status: 'created',
      messageId: 'message-1',
      conversationId: 'conversation-1',
      channelLinkId: 'link-1',
      channelType: 'discord',
    })
  })

  it('ingests against the email-shaped stub as an email channel, forwarding the subject (#6089)', async () => {
    mockFindOneWithDecryption.mockResolvedValue({
      id: CHANNEL_ID,
      userId: CALLER_USER,
      providerKey: '__test_seed__',
      channelType: 'email',
      externalIdentifier: 'seed@test-seed.local',
    })

    const response = await POST(
      ingestRequest({
        senderIdentifier: 'inbound-sender@example.test',
        senderDisplayName: 'Inbound Sender',
        subject: 'Inbound subject',
      }),
    )

    expect(response.status).toBe(201)
    // The channel's own provider key and type, so the hub applies the email
    // identity contract (mandatory externalEmail derived from the sender).
    const ingestInput = mockCommandExecute.mock.calls[0][1].input
    expect(ingestInput.channelType).toBe('email')
    expect(ingestInput.providerKey).toBe('__test_seed__')
    const rawFrame = mockNormalizeInbound.mock.calls[0][0].raw
    expect(rawFrame.senderIdentifier).toBe('inbound-sender@example.test')
    expect(rawFrame.subject).toBe('Inbound subject')
  })

  it('refuses to ingest against a channel connected through a non-stub provider', async () => {
    // Ingest does not verify that providerKey matches the channel it names, so
    // accepting an arbitrary channel here would run a real provider adapter
    // and silently stamp its provider onto the link.
    mockFindOneWithDecryption.mockResolvedValue({
      id: CHANNEL_ID,
      userId: CALLER_USER,
      providerKey: 'imap',
      channelType: 'email',
      externalIdentifier: 'seed@test-seed.local',
    })

    const response = await POST(ingestRequest())

    expect(response.status).toBe(422)
    expect(mockCommandExecute).not.toHaveBeenCalled()
  })

  it('refuses to ingest against a channel the caller does not own', async () => {
    mockFindOneWithDecryption.mockResolvedValue(null)

    const response = await POST(ingestRequest())

    expect(response.status).toBe(404)
    expect(mockCommandExecute).not.toHaveBeenCalled()
  })

  it('scopes ingest-inbound to the authorized selected organization rather than home auth.orgId', async () => {
    mockLoadAcl.mockResolvedValue({
      isSuperAdmin: false,
      features: ['communication_channels.connect_user_channel'],
      organizations: [CALLER_ORG, OTHER_ORG],
    })

    const response = await POST(ingestRequest({}, `om_selected_org=${OTHER_ORG}`))

    expect(response.status).toBe(201)
    expect(mockFindOneWithDecryption).toHaveBeenCalledWith(
      mockEm,
      expect.anything(),
      { id: CHANNEL_ID, tenantId: CALLER_TENANT, organizationId: OTHER_ORG, deletedAt: null },
      undefined,
      { tenantId: CALLER_TENANT, organizationId: OTHER_ORG },
    )
    const [, args] = mockCommandExecute.mock.calls[0]
    expect(args.input.scope).toEqual({ tenantId: CALLER_TENANT, organizationId: OTHER_ORG })
    expect(args.ctx.selectedOrganizationId).toBe(OTHER_ORG)
    expect(args.ctx.organizationIds).toEqual([OTHER_ORG])
    expect(args.ctx.auth).toMatchObject({ orgId: OTHER_ORG })
  })
})

describe('POST /api/communication_channels/test-seed — ingest-inbound failures (#6392)', () => {
  it('answers 422 with the adapter message when normalizeInbound rejects the frame', async () => {
    mockNormalizeInbound.mockRejectedValue(
      new Error('[internal] TestSeedChannelAdapter requires an email-shaped senderIdentifier'),
    )

    const response = await POST(ingestRequest())

    expect(response.status).toBe(422)
    expect(await response.json()).toEqual({
      error: '[internal] TestSeedChannelAdapter requires an email-shaped senderIdentifier',
    })
    expect(mockCommandExecute).not.toHaveBeenCalled()
  })

  it('answers 422 with the zod issues when compose rejects the message', async () => {
    const zodError = z.object({ body: z.string() }).safeParse({}).error
    mockCommandExecute.mockRejectedValue(zodError)

    const response = await POST(ingestRequest({ body: undefined }))

    expect(response.status).toBe(422)
    const payload = await response.json()
    expect(payload.error).toEqual(expect.any(String))
    expect(payload.issues).toEqual([expect.objectContaining({ path: ['body'] })])
  })

  it('passes a CrudHttpError status and body through', async () => {
    mockCommandExecute.mockRejectedValue(new CrudHttpError(409, { error: 'Conflict' }))

    const response = await POST(ingestRequest())

    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({ error: 'Conflict' })
  })

  it('answers an encryption outage with the translated message, its code and Retry-After (QA N2b)', async () => {
    mockCommandExecute.mockRejectedValue(new EncryptionUnavailableError({ retryAfterSeconds: 5 }))

    const response = await POST(ingestRequest())

    expect(response.status).toBe(503)
    expect(response.headers.get('Retry-After')).toBe('5')
    const payload = await response.json()
    expect(payload.code).toBe('ENCRYPTION_UNAVAILABLE')
    expect(payload.error).toBe('Service temporarily unavailable')
  })

  it('passes a command interceptor rejection status and body through', async () => {
    mockCommandExecute.mockRejectedValue(
      new CommandInterceptorError('Blocked', { status: 403, body: { error: 'Blocked by policy' } }),
    )

    const response = await POST(ingestRequest())

    expect(response.status).toBe(403)
    expect(await response.json()).toEqual({ error: 'Blocked by policy' })
  })

  it('answers a non-empty 500 for an unexpected command failure', async () => {
    mockCommandExecute.mockRejectedValue(new Error('boom'))

    const response = await POST(ingestRequest())

    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({ error: 'boom' })
  })
})
