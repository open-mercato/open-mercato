import { User } from '@open-mercato/core/modules/auth/data/entities'
import { runEmailRetryTick, STUCK_HAND_OFF_AFTER_MS } from '../email-retry-tick.worker'
import { Message, MessageExternalParticipant } from '../../data/entities'

const findOneWithDecryptionMock = jest.fn()
const findWithDecryptionMock = jest.fn()
const enqueueMessageEmailJobMock = jest.fn(async () => undefined)
const emitMessagesEventMock = jest.fn(async () => undefined)

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryptionMock(...args),
  findWithDecryption: (...args: unknown[]) => findWithDecryptionMock(...args),
}))

jest.mock('@open-mercato/shared/lib/db/advisoryLock', () => ({
  withAdvisoryXactLock: (em: unknown, _key: string, fn: (tx: unknown) => Promise<unknown>) => fn(em),
}))

jest.mock('../send-email.worker', () => ({
  enqueueMessageEmailJob: (...args: unknown[]) => enqueueMessageEmailJobMock(...args),
}))

jest.mock('../../events', () => ({
  emitMessagesEvent: (...args: unknown[]) => emitMessagesEventMock(...args),
}))

const handOffMock = jest.fn()
jest.mock('../../lib/composeSenderDelegation', () => ({
  handOffMessageToSender: (...args: unknown[]) => handOffMock(...args),
}))

describe('messages email retry tick', () => {
  const scope = { tenantId: 'tenant-1', organizationId: 'org-1' }
  const now = new Date('2026-11-20T12:00:00Z')
  const enqueueOutbound = jest.fn(async () => undefined)

  function makeEm() {
    const em = {
      nativeUpdate: jest.fn(async () => 1),
      count: jest.fn(async (_entity: unknown, where: Record<string, unknown>) => (where.deliveryStatus === 'failed' ? 1 : 0)),
      fork: () => em,
      transactional: async (fn: (trx: unknown) => Promise<unknown>) => fn(em),
    }
    return em
  }

  const container = {
    resolve: <T,>(name: string): T => {
      if (name === 'communicationChannelsEnqueueOutboundDelivery') return enqueueOutbound as unknown as T
      throw new Error(`unexpected resolve: ${name}`)
    },
  }

  function prime(participants: Array<Record<string, unknown>>, messages: Array<Record<string, unknown>>) {
    findWithDecryptionMock.mockImplementation(async (_em: unknown, entity: unknown) => {
      if (entity === MessageExternalParticipant) return participants
      if (entity === Message) return messages
      return []
    })
  }

  beforeEach(() => {
    jest.clearAllMocks()
    findOneWithDecryptionMock.mockResolvedValue({ id: 'user-1', isConfirmed: true })
  })

  it('selects only due pending participants of its own tenant and organization', async () => {
    prime([], [])

    await runEmailRetryTick(makeEm() as never, container, scope, now)

    const [, entity, where, options, decryptionScope] = findWithDecryptionMock.mock.calls[0]
    expect(entity).toBe(MessageExternalParticipant)
    expect(where).toEqual({
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      deliveryStatus: 'pending',
      $or: [
        { nextAttemptAt: { $lte: now } },
        { nextAttemptAt: null, createdAt: { $lte: new Date(now.getTime() - 300_000) } },
      ],
    })
    expect(options).toMatchObject({ limit: 200 })
    expect(decryptionScope).toEqual(scope)
    expect(findWithDecryptionMock).toHaveBeenCalledTimes(1)
  })

  it('re-enqueues each message on the path that owns its delivery', async () => {
    const sentAt = new Date(now.getTime() - 3_600_000)
    prime(
      [
        { id: 'p-1', messageId: 'm-system' },
        { id: 'p-2', messageId: 'm-separate' },
        { id: 'p-3', messageId: 'm-separate' },
        { id: 'p-4', messageId: 'm-joint' },
      ],
      [
        { id: 'm-system', sentAt, sourceEntityType: null, emailDeliveryRoute: 'system', emailSendSeparately: false },
        { id: 'm-separate', sentAt, sourceEntityType: 'communication_channels.send_as_user', emailSendSeparately: true },
        { id: 'm-joint', sentAt, sourceEntityType: 'communication_channels.send_as_user', emailSendSeparately: false },
      ],
    )

    const result = await runEmailRetryTick(makeEm() as never, container, scope, now)

    expect(result).toEqual({ enqueued: 4, expired: 0 })
    expect(findWithDecryptionMock.mock.calls[1][2]).toMatchObject({ tenantId: 'tenant-1', organizationId: 'org-1', deletedAt: null })
    expect(enqueueMessageEmailJobMock).toHaveBeenCalledWith({ type: 'external_participants', messageId: 'm-system', ...scope })
    expect(enqueueOutbound.mock.calls).toEqual([
      [{ messageId: 'm-separate', scope, externalParticipantId: 'p-2' }],
      [{ messageId: 'm-separate', scope, externalParticipantId: 'p-3' }],
      [{ messageId: 'm-joint', scope, externalParticipantId: null }],
    ])
  })

  it.each([
    ['email delivery is disabled', { sourceEntityType: null, emailDeliveryRoute: null }],
    ['the message belongs to a channel conversation', { sourceEntityType: 'communication_channels.external_conversation', emailDeliveryRoute: null }],
    ['the mailbox hand-off has not linked the message yet', { sourceEntityType: null, emailDeliveryRoute: 'send_as_user' }],
  ])('queues no platform email when %s', async (_case, route) => {
    prime(
      [{ id: 'p-1', messageId: 'm-1' }],
      [{ id: 'm-1', sentAt: new Date(now.getTime() - 3_600_000), emailSendSeparately: false, ...route }],
    )

    const result = await runEmailRetryTick(makeEm() as never, container, scope, now)

    expect(result).toEqual({ enqueued: 0, expired: 0 })
    expect(enqueueMessageEmailJobMock).not.toHaveBeenCalled()
    expect(enqueueOutbound).not.toHaveBeenCalled()
  })

  it('dispatches a linked mailbox message whose outbound job was never queued', async () => {
    prime(
      [{ id: 'p-1', messageId: 'm-1' }, { id: 'p-2', messageId: 'm-1' }],
      [{
        id: 'm-1',
        sentAt: new Date(now.getTime() - 3_600_000),
        sourceEntityType: 'communication_channels.send_as_user',
        emailDeliveryRoute: 'send_as_user',
        emailSendSeparately: true,
      }],
    )

    const result = await runEmailRetryTick(makeEm() as never, container, scope, now)

    expect(result).toEqual({ enqueued: 2, expired: 0 })
    expect(enqueueMessageEmailJobMock).not.toHaveBeenCalled()
    expect(enqueueOutbound.mock.calls).toEqual([
      [{ messageId: 'm-1', scope, externalParticipantId: 'p-1' }],
      [{ messageId: 'm-1', scope, externalParticipantId: 'p-2' }],
    ])
  })

  it('closes participants of a deleted message but leaves those of a live draft', async () => {
    findWithDecryptionMock.mockImplementation(async (_em: unknown, entity: unknown, where: Record<string, unknown>) => {
      if (entity === MessageExternalParticipant) {
        return [{ id: 'p-del', messageId: 'm-del' }, { id: 'p-draft', messageId: 'm-draft' }]
      }
      if (entity === Message && where.isDraft === false) return []
      if (entity === Message) return [{ id: 'm-draft' }]
      return []
    })
    const em = makeEm()

    const result = await runEmailRetryTick(em as never, container, scope, now)

    expect(result).toEqual({ enqueued: 0, expired: 1 })
    expect(em.nativeUpdate).toHaveBeenCalledTimes(1)
    expect(em.nativeUpdate).toHaveBeenCalledWith(
      MessageExternalParticipant,
      { messageId: 'm-del', ...scope, deliveryStatus: 'pending', id: 'p-del' },
      { deliveryStatus: 'failed', deliveryError: 'message deleted', nextAttemptAt: null },
    )
  })

  it('fails participants past the delivery window instead of re-enqueueing them', async () => {
    prime(
      [{ id: 'p-1', messageId: 'm-old' }],
      [{ id: 'm-old', sentAt: new Date(now.getTime() - 25 * 3_600_000), sourceEntityType: null, emailSendSeparately: false }],
    )
    const em = makeEm()

    const result = await runEmailRetryTick(em as never, container, scope, now)

    expect(result).toEqual({ enqueued: 0, expired: 1 })
    expect(enqueueMessageEmailJobMock).not.toHaveBeenCalled()
    expect(em.nativeUpdate).toHaveBeenCalledWith(
      MessageExternalParticipant,
      { messageId: 'm-old', ...scope, deliveryStatus: 'pending', id: 'p-1' },
      { deliveryStatus: 'failed', deliveryError: 'delivery window exceeded', nextAttemptAt: null },
    )
    expect(emitMessagesEventMock).toHaveBeenCalledWith(
      'messages.message.delivery_finished',
      { messageId: 'm-old', sentCount: 0, failedCount: 1, ...scope },
      { persistent: true, ...scope },
    )
  })
  describe('stuck send-as-user hand-off', () => {
    const stuckMessage = (ageMs: number, extra: Record<string, unknown> = {}) => ({
      id: 'm-stuck',
      senderUserId: 'user-1',
      senderChannelId: 'channel-1',
      sentAt: new Date(now.getTime() - ageMs),
      sourceEntityType: null,
      emailDeliveryRoute: 'send_as_user',
      emailSendSeparately: false,
      ...extra,
    })

    it('retries the hand-off of a message committed without a mailbox link', async () => {
      prime([{ id: 'p-1', messageId: 'm-stuck' }], [stuckMessage(11 * 60_000)])
      handOffMock.mockResolvedValue({ ok: true })

      await runEmailRetryTick(makeEm() as never, container, scope, now)

      expect(handOffMock).toHaveBeenCalledWith(
        container,
        { userId: 'user-1', ...scope },
        { senderChannelId: 'channel-1', messageId: 'm-stuck' },
      )
    })

    it('leaves a fresh message and an already linked one alone', async () => {
      prime(
        [{ id: 'p-1', messageId: 'm-stuck' }, { id: 'p-2', messageId: 'm-linked' }],
        [stuckMessage(2 * 60_000), stuckMessage(11 * 60_000, { id: 'm-linked', sourceEntityType: 'communication_channels.send_as_user' })],
      )

      await runEmailRetryTick(makeEm() as never, container, scope, now)

      expect(handOffMock).not.toHaveBeenCalled()
    })

    it('keeps participants pending on a transient refusal', async () => {
      prime([{ id: 'p-1', messageId: 'm-stuck' }], [stuckMessage(11 * 60_000)])
      handOffMock.mockResolvedValue({ ok: false, status: 503, error: 'busy', fieldErrors: {} })
      const em = makeEm()

      await runEmailRetryTick(em as never, container, scope, now)

      expect(em.nativeUpdate).not.toHaveBeenCalled()
    })

    it('keeps participants pending on a 5xx refusal and fails on an uncoded 4xx with the real reason', async () => {
      prime([{ id: 'p-1', messageId: 'm-stuck' }], [stuckMessage(11 * 60_000)])
      const em = makeEm()
      handOffMock.mockResolvedValue({ ok: false, status: 500, error: 'boom', fieldErrors: {} })
      await runEmailRetryTick(em as never, container, scope, now)
      expect(em.nativeUpdate).not.toHaveBeenCalled()

      handOffMock.mockResolvedValue({ ok: false, status: 422, error: 'no recipients', fieldErrors: {} })
      await runEmailRetryTick(em as never, container, scope, now)
      expect(em.nativeUpdate).toHaveBeenCalledWith(
        MessageExternalParticipant,
        { messageId: 'm-stuck', ...scope, deliveryStatus: 'pending', id: 'p-1' },
        { deliveryStatus: 'failed', deliveryError: 'no recipients', nextAttemptAt: null },
      )
    })

    it('swallows a thrown hand-off and keeps participants pending', async () => {
      prime([{ id: 'p-1', messageId: 'm-stuck' }], [stuckMessage(11 * 60_000)])
      handOffMock.mockRejectedValue(new Error('network down'))
      const em = makeEm()

      await expect(runEmailRetryTick(em as never, container, scope, now)).resolves.toEqual({ enqueued: 0, expired: 0 })

      expect(em.nativeUpdate).not.toHaveBeenCalled()
    })

    it('retries exactly at the 10 minute boundary', async () => {
      prime([{ id: 'p-1', messageId: 'm-stuck' }], [stuckMessage(STUCK_HAND_OFF_AFTER_MS)])
      handOffMock.mockResolvedValue({ ok: true })

      await runEmailRetryTick(makeEm() as never, container, scope, now)
      expect(handOffMock).toHaveBeenCalledTimes(1)

      prime([{ id: 'p-1', messageId: 'm-stuck' }], [stuckMessage(STUCK_HAND_OFF_AFTER_MS - 1)])
      await runEmailRetryTick(makeEm() as never, container, scope, now)
      expect(handOffMock).toHaveBeenCalledTimes(1)
    })

    it('expires a stuck message past the delivery window without handing off', async () => {
      prime([{ id: 'p-1', messageId: 'm-stuck' }], [stuckMessage(25 * 3_600_000)])
      const em = makeEm()

      const result = await runEmailRetryTick(em as never, container, scope, now)

      expect(result).toEqual({ enqueued: 0, expired: 1 })
      expect(handOffMock).not.toHaveBeenCalled()
      expect(em.nativeUpdate).toHaveBeenCalledWith(
        MessageExternalParticipant,
        expect.objectContaining({ id: 'p-1' }),
        expect.objectContaining({ deliveryStatus: 'failed', deliveryError: 'delivery window exceeded' }),
      )
    })

    it('fails participants without handing off when the sender is deactivated', async () => {
      prime([{ id: 'p-1', messageId: 'm-stuck' }], [stuckMessage(11 * 60_000)])
      findOneWithDecryptionMock.mockResolvedValueOnce(null)
      const em = makeEm()

      await runEmailRetryTick(em as never, container, scope, now)

      expect(findOneWithDecryptionMock).toHaveBeenCalledWith(
        em,
        User,
        { id: 'user-1', tenantId: 'tenant-1', deletedAt: null, isConfirmed: true },
        { fields: ['id', 'isConfirmed'] },
        scope,
      )
      expect(handOffMock).not.toHaveBeenCalled()
      expect(em.nativeUpdate).toHaveBeenCalledWith(
        MessageExternalParticipant,
        { messageId: 'm-stuck', ...scope, deliveryStatus: 'pending', id: 'p-1' },
        { deliveryStatus: 'failed', deliveryError: 'mailbox unavailable', nextAttemptAt: null },
      )
      expect(em.nativeUpdate).toHaveBeenCalledWith(
        Message,
        expect.objectContaining({ id: 'm-stuck', ...scope }),
        expect.objectContaining({ externalEmailError: 'mailbox unavailable' }),
      )
    })

    it('marks participants failed when the mailbox refuses the hand-off', async () => {
      prime([{ id: 'p-1', messageId: 'm-stuck' }], [stuckMessage(11 * 60_000)])
      handOffMock.mockResolvedValue({ ok: false, status: 422, error: 'no mailbox', fieldErrors: {}, code: 'channel_unavailable' })
      const em = makeEm()

      await runEmailRetryTick(em as never, container, scope, now)

      expect(em.nativeUpdate).toHaveBeenCalledWith(
        MessageExternalParticipant,
        { messageId: 'm-stuck', ...scope, deliveryStatus: 'pending', id: 'p-1' },
        { deliveryStatus: 'failed', deliveryError: 'mailbox unavailable', nextAttemptAt: null },
      )
      expect(emitMessagesEventMock).toHaveBeenCalledWith(
        'messages.message.delivery_finished',
        expect.objectContaining({ messageId: 'm-stuck', failedCount: 1 }),
        { persistent: true, ...scope },
      )
    })
  })
})
