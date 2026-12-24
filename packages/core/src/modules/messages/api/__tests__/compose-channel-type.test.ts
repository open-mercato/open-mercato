const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const userId = '33333333-3333-4333-8333-333333333333'
const messageId = '44444444-4444-4444-8444-444444444444'
const conversationId = '66666666-6666-4666-8666-666666666666'

const em = { fork: jest.fn(), find: jest.fn(), findOne: jest.fn() }
const commandBusExecuteMock = jest.fn()
const resolveChannelTypeMock = jest.fn()
const resolveChannelThreadAccessMock = jest.fn()
const userHasAllFeaturesMock = jest.fn()

const container = {
  resolve: jest.fn((name: string) => {
    if (name === 'em') return em
    if (name === 'commandBus') return { execute: (...args: unknown[]) => commandBusExecuteMock(...args) }
    if (name === 'communicationChannelsResolveChannelType') return resolveChannelTypeMock
    if (name === 'communicationChannelsResolveChannelThreadAccess') return resolveChannelThreadAccessMock
    if (name === 'rbacService') return { userHasAllFeatures: userHasAllFeaturesMock }
    throw new Error(`Unexpected container resolve: ${name}`)
  }),
}

const CHANNEL_THREAD_ID = '55555555-5555-4555-8555-555555555555'

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => container),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(async () => ({
    sub: userId,
    tenantId,
    orgId: organizationId,
    features: ['messages.compose', 'messages.view', 'messages.email'],
  })),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (key: string, fallback: string) => fallback,
  })),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (emInstance: typeof em, entity: unknown, filters: unknown) =>
    emInstance.find(entity, filters),
  findOneWithDecryption: (emInstance: typeof em, entity: unknown, filters: unknown) =>
    emInstance.findOne(entity, filters),
}))

jest.mock('../guards', () => ({
  resolveUserFeatures: jest.fn(() => ['*']),
  runMessageMutationGuards: jest.fn(async () => ({ ok: true, afterSuccessCallbacks: [] })),
  runMessageMutationGuardAfterSuccess: jest.fn(async () => undefined),
}))

jest.mock('../../lib/routeHelpers', () => {
  const actual = jest.requireActual('../../lib/routeHelpers')
  return { ...actual, canUseMessageEmailFeature: jest.fn(async () => true) }
})

jest.mock('../../lib/externalEmailBudget', () => ({
  ...jest.requireActual('../../lib/externalEmailBudget'),
  checkExternalEmailBudget: jest.fn(async () => null),
}))

import { GET as listMessages, POST as composeMessage } from '../route'
import { Message } from '../../data/entities'
import { ChannelThreadMapping } from '@open-mercato/core/modules/communication_channels/data/entities'
import { resolveChannelThreadAccessSafely } from '@open-mercato/core/modules/communication_channels/lib/channel-thread-access'

function publicComposeBody(extra: Record<string, unknown> = {}) {
  return {
    visibility: 'public',
    sourceEntityType: 'communication_channels.external_conversation',
    sourceEntityId: conversationId,
    subject: 'Re: hello',
    body: 'Answering on the guild channel',
    recipients: [],
    ...extra,
  }
}

function composeRequest(body: Record<string, unknown>) {
  return new Request('http://localhost/api/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

/** A parent the caller sent, so the reply-parent read gate lets it through. */
function givenOwnParent(threadId: string = messageId) {
  em.findOne.mockImplementation(async (entity: { name?: string }) =>
    entity?.name === 'Message'
      ? { id: messageId, threadId, senderUserId: userId, visibility: 'public', organizationId, tenantId }
      : null,
  )
}

function composeInput(): Record<string, unknown> {
  const call = commandBusExecuteMock.mock.calls.find(
    (args: unknown[]) => args[0] === 'messages.messages.compose',
  )
  return (call as any[])[1].input as Record<string, unknown>
}

beforeEach(() => {
  jest.clearAllMocks()
  em.fork.mockReturnValue(em)
  em.find.mockResolvedValue([])
  em.findOne.mockResolvedValue(null)
  userHasAllFeaturesMock.mockResolvedValue(true)
  // #5535: a public compose naming a channel conversation is attached to that
  // conversation's existing thread, so the default fixture resolves one.
  resolveChannelThreadAccessMock.mockResolvedValue({
    messageThreadId: CHANNEL_THREAD_ID,
    externalConversationId: conversationId,
    channelId: '77777777-7777-4777-8777-777777777777',
    channelType: 'discord',
    canAccess: true,
  })
  commandBusExecuteMock.mockImplementation(async () => ({
    result: { id: messageId, threadId: 'thread-1' },
    logEntry: null,
  }))
})

describe('POST /api/messages — source channel type resolution (#4975)', () => {
  it('composes without an external email when the conversation is a non-email channel', async () => {
    resolveChannelTypeMock.mockResolvedValue('discord')

    const response = await composeMessage(composeRequest(publicComposeBody()))

    expect(response.status).toBe(201)
    expect(composeInput().sourceChannelType).toBe('discord')
    expect(resolveChannelTypeMock).toHaveBeenCalledWith(
      container,
      { tenantId, organizationId },
      { externalConversationId: conversationId, messageId: null },
    )
  })

  it('ignores a client-supplied channel type', async () => {
    // Otherwise any caller could waive the externalEmail requirement simply by
    // claiming the message came from a chat channel.
    resolveChannelTypeMock.mockResolvedValue(null)

    const response = await composeMessage(
      composeRequest(publicComposeBody({ sourceChannelType: 'discord' })),
    )
    // #7503: a validator refusal answers 400 with a message, not a bare 500.
    expect(response.status).toBe(400)
    expect(commandBusExecuteMock).not.toHaveBeenCalled()
  })

  it('does not let a client-supplied type override the resolved one', async () => {
    resolveChannelTypeMock.mockResolvedValue('email')

    const response = await composeMessage(
      composeRequest(publicComposeBody({ sourceChannelType: 'discord' })),
    )
    expect(response.status).toBe(400)
    expect(commandBusExecuteMock).not.toHaveBeenCalled()
  })

  it('keeps requiring an external email when the source resolves to an email channel', async () => {
    resolveChannelTypeMock.mockResolvedValue('email')

    const rejected = await composeMessage(composeRequest(publicComposeBody()))
    expect(rejected.status).toBe(400)

    resolveChannelTypeMock.mockResolvedValue('email')
    const response = await composeMessage(
      composeRequest(publicComposeBody({ externalEmail: 'jane@example.com' })),
    )
    expect(response.status).toBe(201)
  })

  it('fails closed when the source cannot be resolved to a channel', async () => {
    resolveChannelTypeMock.mockResolvedValue(null)

    const response = await composeMessage(composeRequest(publicComposeBody()))
    expect(response.status).toBe(400)
    expect(commandBusExecuteMock).not.toHaveBeenCalled()
  })

  it('resolves through the parent message when that is the only channel-ish hint', async () => {
    // The mirror of the conversation hop, and the one the route actually reads
    // off an untrusted body for every threaded reply.
    resolveChannelTypeMock.mockResolvedValue('discord')
    givenOwnParent()

    const response = await composeMessage(
      composeRequest({
        visibility: 'public',
        parentMessageId: messageId,
        subject: 'Re: hello',
        body: 'Answering in-thread',
        recipients: [],
      }),
    )

    expect(response.status).toBe(201)
    expect(resolveChannelTypeMock).toHaveBeenCalledWith(
      container,
      { tenantId, organizationId },
      { externalConversationId: null, messageId },
    )
    expect(composeInput().sourceChannelType).toBe('discord')
  })

  it('does not attempt resolution for a message with no channel-ish source', async () => {
    const response = await composeMessage(
      composeRequest({
        visibility: 'internal',
        subject: 'Internal note',
        body: 'For the team',
        recipients: [{ userId, type: 'to' }],
      }),
    )

    expect(response.status).toBe(201)
    expect(resolveChannelTypeMock).not.toHaveBeenCalled()
    expect(composeInput().sourceChannelType).toBeUndefined()
  })
})

describe('POST /api/messages — server-only compose fields', () => {
  it('drops a client-supplied sentAt (#6095)', async () => {
    // `sentAt` exists so channel ingest can stamp the provider's receive time.
    // A browser caller must not be able to backdate a message with it.
    resolveChannelTypeMock.mockResolvedValue('email')

    const response = await composeMessage(
      composeRequest(
        publicComposeBody({ externalEmail: 'jane@example.com', sentAt: '2020-01-01T00:00:00.000Z' }),
      ),
    )

    expect(response.status).toBe(201)
    expect(composeInput().sentAt).toBeUndefined()
  })

  it('drops a client-supplied inboundFromChannel flag (#6093)', async () => {
    // The flag lets channel ingest address an inbound message to the assigned
    // user despite public visibility. A browser caller must not be able to
    // waive the recipients rule by asserting it.
    resolveChannelTypeMock.mockResolvedValue('email')

    const response = await composeMessage(
      composeRequest(
        publicComposeBody({
          externalEmail: 'jane@example.com',
          inboundFromChannel: true,
          recipients: [{ userId, type: 'to' }],
        }),
      ),
    )
    expect(response.status).toBe(400)
    expect(commandBusExecuteMock).not.toHaveBeenCalled()
  })
})

describe('POST /api/messages — the channel-type lookup stays off the compose hot path', () => {
  // `sourceChannelType` is consulted by exactly one validator branch. Every
  // compose below carries a channel-ish hint and would have paid for a DI
  // resolve plus a `MessageChannelLink` query whose answer nothing could read.
  it('skips resolution for an internal threaded reply', async () => {
    givenOwnParent()
    const response = await composeMessage(
      composeRequest({
        visibility: 'internal',
        parentMessageId: messageId,
        subject: 'Re: internal',
        body: 'For the team',
        recipients: [{ userId, type: 'to' }],
      }),
    )

    expect(response.status).toBe(201)
    expect(resolveChannelTypeMock).not.toHaveBeenCalled()
  })

  it('skips resolution for a public compose that already supplies an address', async () => {
    const response = await composeMessage(
      composeRequest(publicComposeBody({ externalEmail: 'jane@example.com' })),
    )

    expect(response.status).toBe(201)
    expect(resolveChannelTypeMock).not.toHaveBeenCalled()
  })

  it('skips resolution for a draft', async () => {
    const response = await composeMessage(composeRequest(publicComposeBody({ isDraft: true })))

    expect(response.status).toBe(201)
    expect(resolveChannelTypeMock).not.toHaveBeenCalled()
  })

  it('still resolves — and still fails closed — for a public compose with no address', async () => {
    // The skip must not become a waiver: the one branch that reads the answer
    // keeps getting it, and an unresolvable source keeps the pre-#4975 rule.
    resolveChannelTypeMock.mockResolvedValue(null)

    const response = await composeMessage(composeRequest(publicComposeBody()))
    expect(response.status).toBe(400)
    expect(resolveChannelTypeMock).toHaveBeenCalledTimes(1)
  })
})

// #5535 — composing on a channel conversation used to open a brand-new thread:
// 201, no ChannelThreadMapping, no outbound link, and nothing ever delivered.
// A success response for a message that never leaves the building is worse than
// a refusal, so the route now either threads the message onto the conversation
// or says why it cannot.
describe('POST /api/messages — channel conversation deliverability (#5535)', () => {
  it('threads a public compose onto the conversation existing thread', async () => {
    resolveChannelTypeMock.mockResolvedValue('discord')

    const response = await composeMessage(composeRequest(publicComposeBody()))

    expect(response.status).toBe(201)
    expect(resolveChannelThreadAccessMock).toHaveBeenCalledWith(
      container,
      { tenantId, organizationId },
      { externalConversationId: conversationId },
      { userId, features: ['*'] },
    )
    expect(composeInput().parentMessageId).toBe(CHANNEL_THREAD_ID)
  })

  it('refuses with 409 when the conversation has no channel thread to deliver into', async () => {
    resolveChannelTypeMock.mockResolvedValue('discord')
    resolveChannelThreadAccessMock.mockResolvedValue(null)

    const response = await composeMessage(composeRequest(publicComposeBody()))

    expect(response.status).toBe(409)
    await expect(response.json()).resolves.toEqual({
      error: 'Conversation has no channel thread to deliver into',
    })
    expect(commandBusExecuteMock).not.toHaveBeenCalled()
  })

  it('refuses with 403 when the caller may not act on the channel behind the thread', async () => {
    resolveChannelTypeMock.mockResolvedValue('email')
    resolveChannelThreadAccessMock.mockResolvedValue({
      messageThreadId: CHANNEL_THREAD_ID,
      externalConversationId: conversationId,
      channelId: '77777777-7777-4777-8777-777777777777',
      channelType: 'email',
      canAccess: false,
    })

    const response = await composeMessage(
      composeRequest(publicComposeBody({ externalEmail: 'jane@example.com' })),
    )

    expect(response.status).toBe(403)
    expect(commandBusExecuteMock).not.toHaveBeenCalled()
  })

  it('leaves a caller-supplied parent message alone when the caller may act on its channel', async () => {
    resolveChannelTypeMock.mockResolvedValue('discord')
    givenOwnParent(CHANNEL_THREAD_ID)

    const response = await composeMessage(
      composeRequest(publicComposeBody({ parentMessageId: messageId })),
    )

    expect(response.status).toBe(201)
    expect(composeInput().parentMessageId).toBe(messageId)
  })

  // #5645 review: naming the parent explicitly used to skip the channel gate
  // entirely, so `messages.compose` plus a known message id delivered to a
  // tenant-wide channel's correspondent.
  it('refuses with 403 when the caller-supplied parent sits on a channel they may not act on', async () => {
    resolveChannelTypeMock.mockResolvedValue('discord')
    em.findOne.mockResolvedValue({
      id: messageId,
      threadId: CHANNEL_THREAD_ID,
      organizationId,
      tenantId,
    })
    resolveChannelThreadAccessMock.mockResolvedValue({
      messageThreadId: CHANNEL_THREAD_ID,
      externalConversationId: conversationId,
      channelId: '77777777-7777-4777-8777-777777777777',
      channelType: 'discord',
      canAccess: false,
    })

    const response = await composeMessage(
      composeRequest(publicComposeBody({ parentMessageId: messageId })),
    )

    expect(response.status).toBe(403)
    expect(commandBusExecuteMock).not.toHaveBeenCalled()
    expect(resolveChannelThreadAccessMock).toHaveBeenCalledWith(
      container,
      { tenantId, organizationId },
      { messageThreadId: CHANNEL_THREAD_ID },
      expect.objectContaining({ userId }),
      { throwOnError: true },
    )
  })

  it('denies a public parented compose when the hub lookup fails', async () => {
    resolveChannelTypeMock.mockResolvedValue('discord')
    resolveChannelThreadAccessMock.mockImplementation(resolveChannelThreadAccessSafely)
    em.find.mockImplementation(async (entity: unknown) => {
      if (entity === ChannelThreadMapping) throw new Error('connection terminated')
      return []
    })
    em.findOne.mockImplementation(async (entity: unknown) => {
      if (entity === Message) return { id: messageId, threadId: CHANNEL_THREAD_ID, senderUserId: userId }
      return null
    })

    const response = await composeMessage(
      composeRequest(publicComposeBody({ parentMessageId: messageId })),
    )

    expect(response.status).toBe(403)
    expect(commandBusExecuteMock).not.toHaveBeenCalled()
  })

  // #6432: the hub grants every shared channel regardless of features, so
  // `canAccess` alone refused no one there. Both channel branches now apply the
  // same `messages.view` gate as reply and forward.
  describe('without messages.view on a shared channel the hub grants', () => {
    beforeEach(() => {
      resolveChannelTypeMock.mockResolvedValue('discord')
      userHasAllFeaturesMock.mockResolvedValue(false)
    })

    it('refuses the rethread compose naming the conversation', async () => {
      const response = await composeMessage(composeRequest(publicComposeBody()))

      expect(response.status).toBe(403)
      expect(commandBusExecuteMock).not.toHaveBeenCalled()
      expect(userHasAllFeaturesMock).toHaveBeenCalledWith(userId, ['messages.view'], {
        tenantId,
        organizationId,
      })
    })

    it('refuses the compose naming a parent on the channel thread', async () => {
      em.findOne.mockResolvedValue({ id: messageId, threadId: CHANNEL_THREAD_ID, organizationId, tenantId })

      const response = await composeMessage(
        composeRequest(publicComposeBody({ parentMessageId: messageId })),
      )

      expect(response.status).toBe(403)
      expect(commandBusExecuteMock).not.toHaveBeenCalled()
    })

    it('still lets a compose onto an internal thread through', async () => {
      resolveChannelThreadAccessMock.mockResolvedValue(null)
      givenOwnParent()

      const response = await composeMessage(
        composeRequest(publicComposeBody({ parentMessageId: messageId })),
      )

      expect(response.status).toBe(201)
    })
  })

  it('leaves a caller-supplied parent on an internal thread alone', async () => {
    resolveChannelTypeMock.mockResolvedValue('discord')
    resolveChannelThreadAccessMock.mockResolvedValue(null)
    givenOwnParent()

    const response = await composeMessage(
      composeRequest(publicComposeBody({ parentMessageId: messageId })),
    )

    expect(response.status).toBe(201)
    expect(composeInput().parentMessageId).toBe(messageId)
  })

  it('leaves drafts and internal notes on the conversation untouched', async () => {
    const draft = await composeMessage(composeRequest(publicComposeBody({ isDraft: true })))
    expect(draft.status).toBe(201)

    const internalNote = await composeMessage(
      composeRequest({
        visibility: 'internal',
        sourceEntityType: 'communication_channels.external_conversation',
        sourceEntityId: conversationId,
        subject: 'Note to the team',
        body: 'Handled by phone',
        recipients: [{ userId, type: 'to' }],
      }),
    )
    expect(internalNote.status).toBe(201)
    expect(resolveChannelThreadAccessMock).not.toHaveBeenCalled()
  })
})

// #7503 — a compose/list payload the validator rejects used to escape the
// handler as an uncaught ZodError, which Next.js answered as a bare 500 with
// an empty body. The caller got no reason and the UI fell back to a generic
// "could not send" toast. These must answer 400 with the repo-standard
// `{ error, details }` shape (#7508 review): `error` is a stable, translated
// label — never the raw Zod validator message — and `details` carries the
// Zod issues for callers that want field-level detail.
describe('POST /api/messages — validator rejections answer 400, not a bare 500 (#7503)', () => {
  it('answers 400 with the stable error label when required fields are missing, instead of throwing', async () => {
    const response = await composeMessage(composeRequest({}))

    expect(response.status).toBe(400)
    const body = await response.json()
    expect(body.error).toBe('Invalid message payload')
    expect(Array.isArray(body.details)).toBe(true)
    expect(body.details.length).toBeGreaterThan(0)
    expect(commandBusExecuteMock).not.toHaveBeenCalled()
  })

  it('answers 400 when the subject exceeds the 500-character limit', async () => {
    const response = await composeMessage(
      composeRequest({
        visibility: 'internal',
        recipients: [{ userId, type: 'to' }],
        subject: 'x'.repeat(501),
        body: 'x',
      }),
    )

    expect(response.status).toBe(400)
    const body = await response.json()
    expect(body.error).toBe('Invalid message payload')
    expect(body.details.some((issue: { path: unknown[] }) => issue.path.includes('subject'))).toBe(true)
    expect(commandBusExecuteMock).not.toHaveBeenCalled()
  })

  it('answers 400 when a recipient userId is not a UUID', async () => {
    const response = await composeMessage(
      composeRequest({
        visibility: 'internal',
        recipients: [{ userId: 'not-a-uuid', type: 'to' }],
        subject: 'x',
        body: 'x',
      }),
    )

    expect(response.status).toBe(400)
    const body = await response.json()
    expect(body.error).toBe('Invalid message payload')
    expect(Array.isArray(body.details)).toBe(true)
    expect(body.details.length).toBeGreaterThan(0)
    expect(commandBusExecuteMock).not.toHaveBeenCalled()
  })

  it('answers 400 for an action link the href refine rejects', async () => {
    const response = await composeMessage(
      composeRequest({
        visibility: 'internal',
        recipients: [{ userId, type: 'to' }],
        subject: 'x',
        body: 'x',
        actionData: {
          actions: [{ id: 'go', label: 'Open', href: '//evil.example.com/x', isTerminal: true }],
        },
      }),
    )

    expect(response.status).toBe(400)
    const body = await response.json()
    expect(body.error).toBe('Invalid message payload')
    expect(Array.isArray(body.details)).toBe(true)
    expect(body.details.length).toBeGreaterThan(0)
    expect(commandBusExecuteMock).not.toHaveBeenCalled()
  })

  it('answers 400 when a composed action carries a commandId (#13916)', async () => {
    const response = await composeMessage(
      composeRequest({
        visibility: 'internal',
        recipients: [{ userId, type: 'to' }],
        subject: 'Lunch menu',
        body: 'Today we have pasta',
        actionData: {
          actions: [{ id: 'ok', label: 'Got it', commandId: 'staff.leave-requests.accept', isTerminal: true }],
        },
      }),
    )

    expect(response.status).toBe(400)
    const body = await response.json()
    expect(body.error).toBe('Invalid message payload')
    expect(Array.isArray(body.details)).toBe(true)
    expect(body.details.some((issue: { path: unknown[] }) => issue.path.includes('commandId'))).toBe(true)
    expect(commandBusExecuteMock).not.toHaveBeenCalled()
  })
})

describe('GET /api/messages — validator rejections answer 400, not a bare 500 (#7503)', () => {
  it('answers 400 with the stable error label for an unknown folder value, instead of throwing', async () => {
    const response = await listMessages(
      new Request('http://localhost/api/messages?folder=not-a-real-folder'),
    )

    expect(response.status).toBe(400)
    const body = await response.json()
    expect(body.error).toBe('Invalid request parameters')
    expect(Array.isArray(body.details)).toBe(true)
    expect(body.details.length).toBeGreaterThan(0)
    expect(body.details.some((issue: { path: unknown[] }) => issue.path.includes('folder'))).toBe(true)
  })
})
