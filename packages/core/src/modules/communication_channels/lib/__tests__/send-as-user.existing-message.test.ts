const enqueueMock = jest.fn(async (_job: unknown) => 'job-id')
const commandExecuteMock = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
  findWithDecryption: jest.fn(),
}))

jest.mock('../../../messages/lib/attachments', () => ({
  getMessageAttachments: jest.fn(async () => []),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ t: (key: string) => `translated:${key}` }),
}))

jest.mock('../mutation-guards', () => ({
  ...jest.requireActual('../mutation-guards'),
  guardOutboundCreate: jest.fn(async () => undefined),
}))

jest.mock('../queue', () => ({
  ...jest.requireActual('../queue'),
  getCommunicationChannelsQueue: jest.fn(() => ({ enqueue: enqueueMock })),
}))

import reconcileExpiredDelivery from '../../subscribers/reconcile-expired-email-delivery'
import { LockMode } from '@mikro-orm/core'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { sendAsUser, validateSenderChannel } from '../send-as-user'
import { ChannelMutationBlockedError, guardOutboundCreate } from '../mutation-guards'
import { CommunicationChannel, ExternalConversation, MessageChannelLink } from '../../data/entities'
import { Message, MessageExternalParticipant } from '../../../messages/data/entities'
import { DELIVERY_WINDOW_EXCEEDED_ERROR } from '../../../messages/lib/externalParticipants'

const mockFindOne = findOneWithDecryption as jest.MockedFunction<typeof findOneWithDecryption>
const mockFind = findWithDecryption as jest.MockedFunction<typeof findWithDecryption>
const mockGuard = guardOutboundCreate as jest.MockedFunction<typeof guardOutboundCreate>

const actor = { userId: 'user-1', tenantId: 'tenant-1', organizationId: 'org-1' }
const scope = { tenantId: 'tenant-1', organizationId: 'org-1' }
const input = { userChannelId: 'ch-1', messageId: 'msg-1' }

function makeContainer(options: { scheduler?: boolean } = {}) {
  const created: Array<{ entity: unknown; data: Record<string, unknown> }> = []
  const em = {
    fork: jest.fn(),
    create: jest.fn((entity: unknown, data: Record<string, unknown>) => {
      const record = { id: `row-${created.length + 1}`, ...data }
      created.push({ entity, data: record })
      return record
    }),
    persist: jest.fn(),
    flush: jest.fn(async () => undefined),
    nativeUpdate: jest.fn(async () => 1),
    count: jest.fn(async () => 0),
    transactional: jest.fn(async (callback: (trx: unknown) => Promise<void>): Promise<void> => callback(em)),
  }
  em.fork.mockReturnValue(em)
  const container = {
    resolve: (name: string) => {
      if (name === 'em') return em
      if (name === 'commandBus') return { execute: commandExecuteMock }
      if (name === 'channelAdapterRegistry') return { get: () => ({ capabilities: { fileSharing: true } }) }
      throw new Error(`unexpected resolve: ${name}`)
    },
    hasRegistration: (name: string) => name === 'schedulerService' && options.scheduler === true,
  }
  return { container: container as never, em, created }
}

function prime(options: { message?: Record<string, unknown>; linked?: boolean; retryLink?: Record<string, unknown> } = {}) {
  const message = {
    id: 'msg-1',
    threadId: 'thread-1',
    senderUserId: 'user-1',
    visibility: 'public',
    isDraft: false,
    subject: 'Quote',
    body: 'Hello **there**',
    bodyFormat: 'text',
    emailSendSeparately: false,
    ...options.message,
  }
  mockFindOne.mockImplementation(async (_em, entity) => {
    if (entity === Message) return message as never
    if (entity === MessageChannelLink) return (options.retryLink ?? (options.linked ? { id: 'link-0' } : null)) as never
    if (entity === ExternalConversation && options.retryLink) return { id: 'conv-1' } as never
    if (entity === CommunicationChannel) {
      return { id: 'ch-1', userId: 'user-1', isActive: true, status: 'connected', providerKey: 'imap', channelType: 'email' } as never
    }
    return null as never
  })
}

function primeParticipants(participants: Array<{ id: string; role: string; email: string }>) {
  mockFind.mockImplementation(async (_em, entity) => (entity === MessageExternalParticipant ? participants : []) as never)
}

function links(created: Array<{ entity: unknown; data: Record<string, unknown> }>) {
  return created.filter((row) => row.entity === MessageChannelLink).map((row) => row.data)
}

describe('sendAsUser — existing message', () => {
  beforeEach(() => {
    enqueueMock.mockClear()
    commandExecuteMock.mockReset()
    mockFindOne.mockReset()
    mockFind.mockReset()
    mockGuard.mockReset()
    mockGuard.mockResolvedValue(undefined)
    primeParticipants([
      { id: 'p-a', role: 'to', email: 'a@example.com' },
      { id: 'p-b', role: 'to', email: 'b@example.com' },
      { id: 'p-c', role: 'cc', email: 'c@example.com' },
    ])
  })

  describe('retrying failed CRM recipients', () => {
    const message = { sourceEntityType: 'communication_channels.send_as_user', sourceEntityId: 'ch-1' }
    const retryFailed = { personId: 'person-1', requiredPolicyId: 'customers.crm_outreach', deliveryFailureId: 'failure-1' }
    const channelMetadata = {
      deliveryFailureId: 'failure-1',
      crmPersonId: 'person-1',
      outboundRequiredPolicyIds: ['customers.crm_outreach'],
      outboundPolicyContext: { version: 1, channel: 'email', personId: 'person-1' },
    }

    it('leaves ordinary partial rejection to the sender without locking its pending channel link', async () => {
      const { container, em } = makeContainer()
      await reconcileExpiredDelivery({ ...scope, messageId: input.messageId, failedCount: 1, sentCount: 1 }, container)
      expect(em.count).toHaveBeenCalledWith(MessageExternalParticipant, {
        ...scope, messageId: input.messageId, deliveryStatus: 'failed', sentAt: null, deliveryError: DELIVERY_WINDOW_EXCEEDED_ERROR,
      })
      expect(em.transactional).not.toHaveBeenCalled()
    })

    it('reconciles an expired retry once and allows resending only to the unsent recipients', async () => {
      const retryLink = {
        id: 'link-1', externalConversationId: 'conv-1', externalMessageId: 'sent-copy',
        deliveryStatus: 'pending', channelMetadata: { ...channelMetadata },
      }
      prime({ message, retryLink })
      const { container, em } = makeContainer()
      const event = { ...scope, messageId: input.messageId, failedCount: 1, sentCount: 1 }
      em.count.mockResolvedValueOnce(1).mockResolvedValueOnce(1)
      await reconcileExpiredDelivery(event, container)
      expect(retryLink.deliveryStatus).toBe('pending')
      em.count.mockResolvedValueOnce(1).mockResolvedValueOnce(0).mockResolvedValueOnce(0)
      await reconcileExpiredDelivery(event, container)
      expect(retryLink.deliveryStatus).toBe('pending')
      em.count.mockResolvedValueOnce(1).mockResolvedValueOnce(0).mockResolvedValueOnce(1)
      await reconcileExpiredDelivery(event, container)
      expect(retryLink.deliveryStatus).toBe('sent')
      const deliveryFailureId = retryLink.channelMetadata.deliveryFailureId
      expect(deliveryFailureId).not.toEqual(retryFailed.deliveryFailureId)
      em.count.mockResolvedValueOnce(1)
      await reconcileExpiredDelivery(event, container)
      expect(retryLink.channelMetadata.deliveryFailureId).toBe(deliveryFailureId)
      const retry = { ...input, retryFailed: { ...retryFailed, deliveryFailureId } }
      expect(await sendAsUser(container, actor, retry)).toMatchObject({ ok: true, messageId: input.messageId })
      expect(em.nativeUpdate).toHaveBeenCalledWith(
        MessageExternalParticipant,
        { messageId: input.messageId, ...scope, deliveryStatus: 'failed', sentAt: null },
        { deliveryStatus: 'pending', nextAttemptAt: null, deliveryError: null },
      )
      expect(await sendAsUser(container, actor, retry)).toMatchObject({ ok: false, status: 409 })
      expect(enqueueMock).toHaveBeenCalledTimes(1)
    })

    it('leaves an ambiguous provider outcome untouched under the delivery lock', async () => {
      const retryLink = {
        deliveryStatus: 'failed',
        channelMetadata: { ...channelMetadata, lastError: 'delivery_outcome_unknown' },
      }
      prime({ message, retryLink })
      const { container, em } = makeContainer()
      expect(await sendAsUser(container, actor, { ...input, retryFailed })).toMatchObject({ ok: false, status: 409 })
      expect(mockFindOne).toHaveBeenCalledWith(
        em, MessageChannelLink, expect.objectContaining({ ...scope, messageId: input.messageId }),
        { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true }, scope,
      )
      expect(retryLink.channelMetadata.deliveryFailureId).toBe(retryFailed.deliveryFailureId)
      expect(retryLink.deliveryStatus).toBe('failed')
      expect(em.nativeUpdate).not.toHaveBeenCalled()
      expect(enqueueMock).not.toHaveBeenCalled()
    })

    it.each([undefined, '2026-01-01T10:00:00.000Z'])('retains the earliest approved reply cutoff (%s) on a manual retry', async (original) => {
      const stopOnReplySince = '2026-02-01T10:00:00.000Z'
      const retryLink = {
        id: 'link-1', externalConversationId: 'conv-1', deliveryStatus: 'failed',
        channelMetadata: {
          ...channelMetadata,
          outboundPolicyContext: { ...channelMetadata.outboundPolicyContext, stopOnReplySince: original },
        },
      }
      prime({ message, retryLink })
      const { container } = makeContainer()
      await expect(sendAsUser(container, actor, { ...input, retryFailed: { ...retryFailed, stopOnReplySince } }))
        .resolves.toMatchObject({ ok: true })
      expect(retryLink.channelMetadata.outboundPolicyContext).toEqual({
        ...channelMetadata.outboundPolicyContext, stopOnReplySince: original ?? stopOnReplySince,
      })
    })

    it.each(['sent', 'failed'])('reuses the %s link under lock and consumes the failure once', async (deliveryStatus) => {
      const retryLink = { id: 'link-1', externalConversationId: 'conv-1', deliveryStatus, channelMetadata }
      prime({ message, retryLink })
      const { container, em, created } = makeContainer()
      const result = await sendAsUser(container, actor, { ...input, retryFailed })
      expect(result).toMatchObject({ ok: true, messageId: 'msg-1', threadId: 'thread-1' })
      expect(mockFindOne).toHaveBeenCalledWith(
        em, MessageChannelLink,
        { ...scope, messageId: input.messageId, direction: 'outbound', providerKey: 'imap', channelType: 'email', externalParticipantId: null },
        { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true }, scope,
      )
      expect(mockFindOne).toHaveBeenCalledWith(em, ExternalConversation, { id: 'conv-1', channelId: 'ch-1', ...scope }, undefined, scope)
      expect(em.nativeUpdate).toHaveBeenCalledWith(
        MessageExternalParticipant,
        { messageId: input.messageId, ...scope, deliveryStatus: 'failed', sentAt: null },
        { deliveryStatus: 'pending', nextAttemptAt: null, deliveryError: null },
      )
      expect(retryLink.deliveryStatus).toBe('pending')
      expect(retryLink.channelMetadata).not.toHaveProperty('deliveryFailureId')
      expect(retryLink.channelMetadata.outboundRequiredPolicyIds).toEqual(['customers.crm_outreach'])
      expect(created).toHaveLength(0)
      expect(commandExecuteMock).not.toHaveBeenCalled()
      expect(await sendAsUser(container, actor, { ...input, retryFailed })).toMatchObject({ ok: false, status: 409 })
      retryLink.deliveryStatus = 'failed'
      retryLink.channelMetadata.deliveryFailureId = 'failure-2'
      expect(await sendAsUser(container, actor, { ...input, retryFailed })).toMatchObject({ ok: false, status: 409 })
      expect(enqueueMock).toHaveBeenCalledTimes(1)
      expect(em.nativeUpdate).toHaveBeenCalledTimes(1)
    })

    it.each([
      { reason: 'another sender', senderUserId: 'someone-else' },
      { reason: 'different mailbox', sourceEntityId: 'ch-2' },
      { reason: 'unrelated message', sourceEntityType: null },
      { reason: 'separate deliveries', emailSendSeparately: true },
      { reason: 'another person', metadata: { crmPersonId: 'person-2' } },
      { reason: 'mismatched outreach context', metadata: { outboundPolicyContext: { personId: 'person-2' } } },
      { reason: 'missing outreach policy', metadata: { outboundRequiredPolicyIds: [] } },
      { reason: 'pending delivery', pending: 1 },
      { reason: 'no unsent failures', updated: 0 },
    ])('refuses $reason', async ({ metadata, pending, updated, ...overrides }) => {
      const retryLink = { deliveryStatus: 'failed', channelMetadata: { ...channelMetadata, ...metadata } }
      prime({ message: { ...message, ...overrides }, retryLink })
      const { container, em } = makeContainer()
      em.count.mockResolvedValue(pending ?? 0)
      em.nativeUpdate.mockResolvedValue(updated ?? 1)
      expect(await sendAsUser(container, actor, { ...input, retryFailed })).toMatchObject({ ok: false })
      expect(retryLink.deliveryStatus).toBe('failed')
      expect(enqueueMock).not.toHaveBeenCalled()
    })
  })

  it('links and enqueues the message without composing a new one', async () => {
    prime()
    const { container, em, created } = makeContainer()

    const result = await sendAsUser(container, actor, input)

    expect(result).toEqual({ ok: true, messageId: 'msg-1', threadId: 'thread-1', channelId: 'ch-1', providerKey: 'imap' })
    expect(commandExecuteMock).not.toHaveBeenCalled()
    expect(links(created)).toEqual([
      expect.objectContaining({
        messageId: 'msg-1',
        externalParticipantId: null,
        direction: 'outbound',
        deliveryStatus: 'pending',
        channelPayload: { text: 'Hello **there**' },
        channelMetadata: expect.objectContaining({ to: ['a@example.com', 'b@example.com'], cc: ['c@example.com'], bcc: [], subject: 'Quote' }),
      }),
    ])
    expect(em.nativeUpdate).toHaveBeenCalledWith(
      Message,
      { id: 'msg-1', ...scope },
      { sourceEntityType: 'communication_channels.send_as_user', sourceEntityId: 'ch-1', emailDeliveryRoute: 'send_as_user' },
    )
    expect(enqueueMock).toHaveBeenCalledTimes(1)
    expect(enqueueMock.mock.calls[0][0]).toEqual({ messageId: 'msg-1', scope, attempt: 1 })
  })

  it('replays stored sender delivery options when the caller passes no metadata', async () => {
    prime({
      message: {
        senderDeliveryOptions: {
          channelMetadata: { crmPersonId: 'person-1', crmVisibility: 'shared' },
          inReplyTo: '<parent@example.com>',
          references: ['<root@example.com>', '<parent@example.com>'],
        },
      },
    })
    const { container, created } = makeContainer()

    await sendAsUser(container, actor, input)

    expect(links(created)[0].channelMetadata).toEqual(expect.objectContaining({
      crmPersonId: 'person-1',
      crmVisibility: 'shared',
      inReplyTo: '<parent@example.com>',
      references: ['<root@example.com>', '<parent@example.com>'],
      cc: ['c@example.com'],
    }))
  })

  it.each([
    ['no metadata', undefined],
    ['its own metadata', { origin: 'caller', outboundRequiredPolicyIds: [], outboundPolicyContext: { personId: 'person-2' } }],
  ])('keeps the stored outbound policy when the caller passes %s', async (_label, channelMetadata) => {
    const outboundPolicyContext = { version: 1, channel: 'email', personId: 'person-1' }
    prime({
      message: {
        senderDeliveryOptions: {
          channelMetadata: {
            crmPersonId: 'person-1',
            outboundRequiredPolicyIds: ['customers.crm_outreach'],
            outboundPolicyContext,
          },
        },
      },
    })
    const { container, created } = makeContainer()

    await sendAsUser(container, actor, { ...input, channelMetadata })

    expect(links(created)[0].channelMetadata).toEqual(expect.objectContaining({
      outboundRequiredPolicyIds: ['customers.crm_outreach'],
      outboundPolicyContext,
    }))
  })

  it('prefers caller metadata over stored sender delivery options', async () => {
    prime({ message: { senderDeliveryOptions: { channelMetadata: { crmPersonId: 'person-1' }, inReplyTo: '<x@example.com>' } } })
    const { container, created } = makeContainer()

    await sendAsUser(container, actor, { ...input, channelMetadata: { origin: 'caller' } })

    const metadata = links(created)[0].channelMetadata as Record<string, unknown>
    expect(metadata).toEqual(expect.objectContaining({ origin: 'caller', inReplyTo: null, references: [] }))
    expect(metadata.crmPersonId).toBeUndefined()
  })

  it('marks participants that were never queued as pending', async () => {
    prime()
    const { container, em } = makeContainer()

    await sendAsUser(container, actor, input)

    expect(em.nativeUpdate).toHaveBeenCalledWith(
      MessageExternalParticipant,
      { messageId: 'msg-1', ...scope, deliveryStatus: null },
      { deliveryStatus: 'pending' },
    )
  })

  it('creates one link and job per "to" participant for a separate send', async () => {
    prime({ message: { emailSendSeparately: true } })
    primeParticipants([
      { id: 'p-a', role: 'to', email: 'a@example.com' },
      { id: 'p-b', role: 'to', email: 'b@example.com' },
    ])
    const { container, created } = makeContainer()

    await sendAsUser(container, actor, input)

    expect(links(created)).toEqual([
      expect.objectContaining({ externalParticipantId: 'p-a', channelMetadata: expect.objectContaining({ to: ['a@example.com'], cc: [], bcc: [] }) }),
      expect.objectContaining({ externalParticipantId: 'p-b', channelMetadata: expect.objectContaining({ to: ['b@example.com'], cc: [], bcc: [] }) }),
    ])
    expect(enqueueMock.mock.calls.map(([job]) => (job as { externalParticipantId?: string }).externalParticipantId)).toEqual(['p-a', 'p-b'])
  })

  it('counts committed links as handed off when queueing fails after the first separate job was accepted', async () => {
    prime({ message: { emailSendSeparately: true } })
    primeParticipants([
      { id: 'p-a', role: 'to', email: 'a@example.com' },
      { id: 'p-b', role: 'to', email: 'b@example.com' },
    ])
    enqueueMock.mockResolvedValueOnce('job-a').mockRejectedValueOnce(new Error('queue down'))
    const { container, created, em } = makeContainer()

    const result = await sendAsUser(container, actor, input)

    expect(result).toEqual(expect.objectContaining({ ok: true, messageId: 'msg-1' }))
    expect(links(created)).toHaveLength(2)
    expect(enqueueMock).toHaveBeenCalledTimes(2)
    expect(em.nativeUpdate).toHaveBeenCalledWith(
      Message,
      { id: 'msg-1', ...scope },
      expect.objectContaining({ sourceEntityType: 'communication_channels.send_as_user', emailDeliveryRoute: 'send_as_user' }),
    )
  })

  it('keeps the send-separately rule for a message with copies', async () => {
    prime({ message: { emailSendSeparately: true } })
    const { container, created } = makeContainer()

    const result = await sendAsUser(container, actor, input)

    expect(result).toMatchObject({ ok: false, status: 400, fieldErrors: { cc: 'translated:messages.errors.sendSeparatelyWithCopies' } })
    expect(links(created)).toHaveLength(0)
  })

  it('refuses a message the actor did not author', async () => {
    prime({ message: { senderUserId: 'someone-else' } })
    const { container, created } = makeContainer()

    const result = await sendAsUser(container, actor, input)

    expect(result).toMatchObject({ ok: false, status: 403 })
    expect(links(created)).toHaveLength(0)
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it('refuses an internal message and an unsent draft', async () => {
    prime({ message: { visibility: 'internal' } })
    await expect(sendAsUser(makeContainer().container, actor, input)).resolves.toMatchObject({ ok: false, status: 422 })
    prime({ message: { isDraft: true } })
    await expect(sendAsUser(makeContainer().container, actor, input)).resolves.toMatchObject({ ok: false, status: 409 })
  })

  it('hands over a scheduled message the release worker holds as releasing', async () => {
    prime({ message: { isDraft: true, status: 'releasing' } })
    const { container, created } = makeContainer()

    await expect(sendAsUser(container, actor, input)).resolves.toMatchObject({ ok: true, messageId: 'msg-1' })
    expect(links(created)).toHaveLength(1)
  })

  it('answers 409 "already linked" when an outbound link exists', async () => {
    prime({ linked: true })
    const { container, created } = makeContainer()

    const result = await sendAsUser(container, actor, input)

    expect(result).toMatchObject({ ok: false, status: 409, code: 'already_linked' })
    expect(links(created)).toHaveLength(0)
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it('re-checks the release claim under a row lock and refuses a superseded release worker', async () => {
    prime({ message: { isDraft: true, status: 'releasing', scheduledReleaseAttempts: 2 } })
    const { container, em, created } = makeContainer()

    const result = await sendAsUser(container, actor, { ...input, expectedReleaseAttempts: 1 })

    expect(result).toMatchObject({ ok: false, status: 409, code: 'release_superseded' })
    expect(mockFindOne).toHaveBeenCalledWith(
      em,
      Message,
      { id: 'msg-1', ...scope, deletedAt: null },
      expect.objectContaining({ lockMode: LockMode.PESSIMISTIC_WRITE }),
      scope,
    )
    expect(links(created)).toHaveLength(0)
    expect(em.nativeUpdate).not.toHaveBeenCalled()
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it('refuses when a concurrent hand-off committed a link before the lock was taken', async () => {
    prime({ message: { isDraft: true, status: 'releasing', scheduledReleaseAttempts: 1 } })
    const primed = mockFindOne.getMockImplementation()
    let linkLookups = 0
    mockFindOne.mockImplementation(async (...args) => {
      if (args[1] === MessageChannelLink) return (++linkLookups > 1 ? { id: 'link-other' } : null) as never
      return primed!(...args)
    })
    const { container, em, created } = makeContainer()

    const result = await sendAsUser(container, actor, { ...input, expectedReleaseAttempts: 1 })

    expect(result).toMatchObject({ ok: false, status: 409, code: 'already_linked' })
    expect(links(created)).toHaveLength(0)
    expect(em.nativeUpdate).not.toHaveBeenCalled()
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it('reports a channel that requires re-authentication as unavailable', async () => {
    prime()
    mockGuard.mockRejectedValue(new ChannelMutationBlockedError('channel_requires_reauth', 'ch-1', 'Channel requires re-authentication'))
    const { container, created } = makeContainer()

    const result = await sendAsUser(container, actor, input)

    expect(result).toMatchObject({ ok: false, status: 422, code: 'channel_unavailable' })
    expect(links(created)).toHaveLength(0)
  })
})

describe('validateSenderChannel', () => {
  beforeEach(() => {
    mockFindOne.mockReset()
    mockGuard.mockReset()
    mockGuard.mockResolvedValue(undefined)
  })

  it('accepts an owned connected channel and refuses another user\'s', async () => {
    prime()
    await expect(validateSenderChannel(makeContainer().container, actor, 'ch-1')).resolves.toEqual({ ok: true, supportsAttachments: true })
    await expect(validateSenderChannel(makeContainer().container, { ...actor, userId: 'user-2' }, 'ch-1'))
      .resolves.toMatchObject({ ok: false, status: 403, code: 'channel_unavailable' })
  })

  it.each(['2', BigInt('9007199254740993')])('returns a JSON-safe mailbox identity only to its owner (generation %s)', async (lifecycleGeneration) => {
    mockFindOne.mockResolvedValue({
      id: 'ch-1', userId: actor.userId, channelType: 'email', providerKey: 'imap', lifecycleGeneration,
      isActive: true, status: 'connected', externalIdentifier: 'sender@example.test', credentialsRef: 'private',
    })
    const validate = (userId: string) => validateSenderChannel(
      makeContainer().container, { ...actor, userId }, 'ch-1', { includeIdentity: true },
    )
    await expect(validate(actor.userId)).resolves.toEqual({
      ok: true, supportsAttachments: true,
      identity: { id: 'ch-1', channelType: 'email', address: 'sender@example.test', lifecycleGeneration: String(lifecycleGeneration) },
    })
    const denied = await validate('user-2')
    expect(denied.ok).toBe(false)
    expect(denied).not.toHaveProperty('identity')
  })
})

describe('sendAsUser — scheduled compose', () => {
  const composeInput = {
    userChannelId: 'ch-1',
    to: ['a@example.com'],
    cc: ['c@example.com'],
    bcc: ['d@example.com'],
    subject: 'Quote',
    body: { plain: 'Hello' },
    inReplyTo: '<parent@example.com>',
    references: ['<parent@example.com>'],
    channelMetadata: { crmPersonId: 'person-1', crmVisibility: 'shared' },
    scheduledAt: new Date('2099-01-01T10:00:00.000Z'),
  }

  beforeEach(() => {
    enqueueMock.mockClear()
    commandExecuteMock.mockReset()
    mockFindOne.mockReset()
    mockFind.mockReset()
    mockGuard.mockReset()
    mockGuard.mockResolvedValue(undefined)
    prime()
  })

  it('stores the message as scheduled with its delivery options and skips link and enqueue', async () => {
    commandExecuteMock.mockResolvedValue({ result: { id: 'msg-9', threadId: null } })
    const { container, created } = makeContainer({ scheduler: true })

    const result = await sendAsUser(container, actor, composeInput)

    expect(result).toEqual({
      ok: true,
      messageId: 'msg-9',
      threadId: 'msg-9',
      channelId: 'ch-1',
      providerKey: 'imap',
      scheduledAt: '2099-01-01T10:00:00.000Z',
    })
    const [commandId, { input: commandInput }] = commandExecuteMock.mock.calls[0]
    expect(commandId).toBe('messages.messages.compose')
    expect(commandInput).toEqual(expect.objectContaining({
      isDraft: false,
      scheduledAt: composeInput.scheduledAt,
      senderChannelId: 'ch-1',
      senderDeliveryOptions: {
        channelMetadata: expect.objectContaining({ crmPersonId: 'person-1', crmVisibility: 'shared' }),
        inReplyTo: '<parent@example.com>',
        references: ['<parent@example.com>'],
      },
      externalParticipants: [
        { email: 'a@example.com', role: 'to' },
        { email: 'c@example.com', role: 'cc' },
        { email: 'd@example.com', role: 'bcc' },
      ],
    }))
    expect(links(created)).toHaveLength(0)
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it('refuses with 422 when the scheduler is not available', async () => {
    const { container } = makeContainer()

    const result = await sendAsUser(container, actor, composeInput)

    expect(result).toMatchObject({
      ok: false,
      status: 422,
      code: 'scheduling_unavailable',
      fieldErrors: { scheduledAt: 'translated:messages.errors.schedulingUnavailable' },
    })
    expect(commandExecuteMock).not.toHaveBeenCalled()
  })

  it('maps a compose validation error on scheduledAt to a field error', async () => {
    const { z } = jest.requireActual<typeof import('zod')>('zod')
    commandExecuteMock.mockRejectedValue(new z.ZodError([
      { code: 'custom', path: ['scheduledAt'], message: 'messages.errors.scheduleInPast' },
    ]))
    const { container } = makeContainer({ scheduler: true })

    const result = await sendAsUser(container, actor, composeInput)

    expect(result).toEqual({
      ok: false,
      status: 400,
      error: 'translated:messages.errors.scheduleInPast',
      fieldErrors: { scheduledAt: 'translated:messages.errors.scheduleInPast' },
    })
  })
})
