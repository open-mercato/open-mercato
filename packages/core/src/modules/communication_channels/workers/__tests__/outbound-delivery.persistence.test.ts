import { asValue, createContainer } from 'awilix'
import type { QueuedJob } from '@open-mercato/queue'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { Message } from '../../../messages/data/entities'
import { recordExternalDeliverySummary, settleExternalParticipants } from '../../../messages/lib/externalParticipants'
import deliverOutboundMessage, { type DeliverOutboundMessageInput } from '../../commands/deliver-outbound-message'
import { ChannelThreadMapping, CommunicationChannel, ExternalConversation, ExternalMessage, MessageChannelLink } from '../../data/entities'
import { emitCommunicationChannelsEvent } from '../../events'
import handle from '../outbound-delivery'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
  findWithDecryption: jest.fn(async () => []),
}))
jest.mock('../../events', () => ({ emitCommunicationChannelsEvent: jest.fn() }))
jest.mock('../../../messages/lib/externalParticipants', () => ({
  ...jest.requireActual('../../../messages/lib/externalParticipants'),
  settleExternalParticipants: jest.fn(async () => ({ finished: true })),
  recordExternalDeliverySummary: jest.fn(async () => undefined),
}))
jest.mock('../../lib/thread-token', () => ({
  getOrCreateThreadToken: jest.fn(async () => ({ token: null })),
}))
jest.mock('@open-mercato/shared/lib/logger', () => {
  const logger = { debug: jest.fn(), warn: jest.fn(), error: jest.fn() }
  return { createLogger: () => ({ ...logger, child: () => logger }) }
})
jest.mock('../../lib/queue', () => ({
  COMMUNICATION_CHANNELS_QUEUES: { outbound: 'communication-channels-outbound' },
  getCommunicationChannelsQueue: () => ({ enqueue: enqueueMock }),
}))

const mockFindOne = jest.mocked(findOneWithDecryption)
const mockFindMany = jest.mocked(findWithDecryption)
const mockSettle = jest.mocked(settleExternalParticipants)
const mockSummary = jest.mocked(recordExternalDeliverySummary)
const mockEmit = jest.mocked(emitCommunicationChannelsEvent)
type WorkerPayload = Parameters<typeof handle>[0]['payload']
type PersistencePayload = Extract<WorkerPayload, { acceptedDelivery: unknown }>
const enqueueMock = jest.fn<Promise<string>, [PersistencePayload, { delayMs: number }]>()

const messageId = '550e8400-e29b-41d4-a716-446655440010'
const scope = {
  tenantId: '550e8400-e29b-41d4-a716-446655440020',
  organizationId: '550e8400-e29b-41d4-a716-446655440030',
}
const channelLinkId = '550e8400-e29b-41d4-a716-446655440040'
const channelId = '550e8400-e29b-41d4-a716-446655440050'
const conversationId = '550e8400-e29b-41d4-a716-446655440060'
const sentEvent = 'communication_channels.message.sent'
const failedEvent = 'communication_channels.message.delivery_failed'

function makeDelivery({
  writeErrors = [],
  status = 'sent',
  linkStatus = 'pending',
  providerConversationId = 'provider-conversation',
  providerMessageIdHeader = '<sent@example.com>',
  participants = [],
}: {
  writeErrors?: string[]
  status?: 'sent' | 'queued'
  linkStatus?: 'pending' | 'failed'
  providerConversationId?: string
  providerMessageIdHeader?: string
  participants?: Array<{ id: string; email: string; role: 'to' | 'cc' | 'bcc' }>
} = {}) {
  const sendMessage = jest.fn(async () => ({
    externalMessageId: 'provider-message',
    conversationId: providerConversationId,
    status,
    metadata: { messageId: providerMessageIdHeader, token: 'provider-secret' },
  }))
  const convertOutbound = jest.fn(async () => ({
    content: { body: 'private-content' },
    metadata: { rawMessage: 'private-raw-message' },
  }))
  const channel = { id: channelId, isActive: true, providerKey: 'gmail', channelType: 'email' }
  const mapping = {
    channelId,
    externalConversationId: conversationId,
    externalThreadRef: 'provider-conversation',
    providerKey: channel.providerKey,
  }
  let committedLink = {
    id: channelLinkId,
    direction: 'outbound',
    externalConversationId: conversationId,
    providerKey: channel.providerKey,
    channelType: channel.channelType,
    channelMetadata: { subject: 'private-subject', ...(participants.length ? { bcc: ['hidden@example.com'] } : {}) } as Record<string, unknown>,
    deliveryStatus: linkStatus as string,
  }
  const persistedMessages: Record<string, unknown>[] = []
  const writes = [...writeErrors]
  const fork = jest.fn(() => {
    const link = structuredClone(committedLink)
    let externalMessage: Record<string, unknown> | undefined
    const em = {
      link,
      begin: jest.fn(),
      commit: jest.fn(),
      rollback: jest.fn(),
      create: jest.fn((entity: unknown, row: Record<string, unknown>) => {
        expect(entity).toBe(ExternalMessage)
        return row
      }),
      persist: jest.fn((row: Record<string, unknown>) => { externalMessage = row }),
      nativeUpdate: jest.fn(async () => participants.length),
      count: jest.fn(async () => 0),
      flush: jest.fn(async () => {
        if (externalMessage && writes.length) {
          throw Object.assign(new Error('write failed with private database context'), { code: writes.shift() })
        }
        if (externalMessage) persistedMessages.push(externalMessage)
        committedLink = structuredClone(link)
      }),
      execute: jest.fn(async (sql: string, params: unknown[] = []) => {
        if (sql.includes('SELECT delivery_status')) {
          return [{ delivery_status: committedLink.deliveryStatus }]
        }
        if (sql.includes("SET delivery_status = 'pending'")) {
          const [claimToken, expiresAtIso] = params as string[]
          committedLink.deliveryStatus = 'pending'
          committedLink.channelMetadata = {
            ...committedLink.channelMetadata,
            deliveryClaimToken: claimToken,
            deliveryClaimExpiresAt: expiresAtIso,
          }
          return [{ id: committedLink.id }]
        }
        if (sql.includes("SET delivery_status = 'failed'")) {
          const [metadataJson] = params as string[]
          committedLink.deliveryStatus = 'failed'
          committedLink.channelMetadata = JSON.parse(metadataJson) as Record<string, unknown>
          return [{ id: committedLink.id }]
        }
        return []
      }),
    }
    return em
  })
  const resolve = <T,>(name: string): T => {
    if (name === 'em') return { fork } as T
    if (name === 'channelAdapterRegistry') {
      return { get: () => ({ providerKey: channel.providerKey, capabilities: {}, convertOutbound, sendMessage }) } as T
    }
    if (name === 'commandBus') {
      return {
        execute: async (_id: string, options: { input: DeliverOutboundMessageInput; ctx: CommandRuntimeContext }) => ({
          result: await deliverOutboundMessage.execute(options.input, options.ctx),
        }),
      } as T
    }
    throw new Error(`[internal] No fixture for ${name}`)
  }
  const container = createContainer()
  container.register(Object.fromEntries(
    ['em', 'channelAdapterRegistry', 'commandBus'].map((name) => [name, asValue(resolve(name))]),
  ))
  mockFindMany.mockResolvedValue(participants as never)
  mockFindOne.mockImplementation(async (em, entity, filters) => {
    if (!filters || typeof filters !== 'object' || !('tenantId' in filters) || !('organizationId' in filters)) {
      throw new Error('[internal] Fixture requires explicit outbound query scope')
    }
    if (filters.tenantId !== scope.tenantId || filters.organizationId !== scope.organizationId) return null
    if (entity === Message) return { id: messageId, threadId: messageId } as never
    if (entity === MessageChannelLink) return (em as unknown as ReturnType<typeof fork>).link as never
    if (entity === ChannelThreadMapping) return mapping as never
    if (entity === ExternalConversation) return { externalConversationId: mapping.externalThreadRef } as never
    if (entity === CommunicationChannel) return channel as never
    return null
  })
  return {
    link: () => committedLink,
    sendMessage,
    convertOutbound,
    persistedMessages,
    run: (payload: WorkerPayload = { messageId, scope }) => {
      const job: QueuedJob<WorkerPayload> = {
        id: 'job',
        payload,
        createdAt: new Date().toISOString(),
      }
      return handle(job, { jobId: job.id, queueName: 'communication-channels-outbound', attemptNumber: 1, container, resolve: container.resolve.bind(container) })
    },
  }
}

beforeEach(() => {
  jest.clearAllMocks()
  enqueueMock.mockReset().mockResolvedValue('retry-job')
  mockEmit.mockReset().mockResolvedValue(undefined)
})

it.each([
  { writeErrors: ['57P01'], status: 'sent', linkStatus: 'pending' },
  { writeErrors: ['57P01', '57P01'], status: 'queued', linkStatus: 'failed' },
] as const)('retries only persistence after an accepted $status result and $writeErrors', async ({ writeErrors, status, linkStatus }) => {
  const delivery = makeDelivery({ writeErrors: [...writeErrors], status, linkStatus })
  await delivery.run()

  expect(delivery.link().deliveryStatus).toBe('pending')
  expect(mockEmit).not.toHaveBeenCalled()
  for (const [index] of writeErrors.entries()) {
    const [retry] = enqueueMock.mock.calls[index]
    expect(retry).toEqual({
      scope,
      attempt: index + 2,
      acceptedDelivery: {
        messageId, channelLinkId, channelId, status,
        externalMessageId: 'provider-message',
        providerConversationId: 'provider-conversation',
        messageIdHeader: 'sent@example.com',
        providerTimestamp: expect.any(String),
      },
    })
    await delivery.run(JSON.parse(JSON.stringify(retry)))
  }

  expect(enqueueMock).toHaveBeenCalledTimes(writeErrors.length)
  expect(delivery.sendMessage).toHaveBeenCalledTimes(1)
  expect(delivery.convertOutbound).toHaveBeenCalledTimes(1)
  expect(delivery.link()).toMatchObject({
    deliveryStatus: status,
    externalMessageId: delivery.persistedMessages[0]?.id,
    channelMetadata: { messageId: 'sent@example.com', subject: 'private-subject' },
  })
  expect(delivery.persistedMessages).toEqual([expect.objectContaining({ ...scope, externalMessageId: 'provider-message' })])
  expect(mockEmit).toHaveBeenCalledTimes(1)
  expect(mockEmit).toHaveBeenCalledWith(sentEvent, expect.objectContaining({
    ...scope, providerTimestamp: enqueueMock.mock.calls[0][0].acceptedDelivery.providerTimestamp,
  }), { persistent: true, ...scope })
})

it('settles claimed participants from the receipt when resuming persistence without sending again', async () => {
  const participants = [
    { id: '550e8400-e29b-41d4-a716-446655440071', email: 'to@example.com', role: 'to' as const },
    { id: '550e8400-e29b-41d4-a716-446655440072', email: 'cc@example.com', role: 'cc' as const },
    { id: '550e8400-e29b-41d4-a716-446655440073', email: 'bcc@example.com', role: 'bcc' as const },
  ]
  const externalParticipantId = '550e8400-e29b-41d4-a716-446655440070'
  const delivery = makeDelivery({ writeErrors: ['57P01'], participants })

  await delivery.run({ messageId, scope, externalParticipantId })
  const [retry] = enqueueMock.mock.calls[0]
  expect(retry.externalParticipantId).toBe(externalParticipantId)
  expect(retry.acceptedDelivery.participants).toEqual({
    claimedUntil: expect.any(String),
    to: ['to@example.com'],
    cc: ['cc@example.com'],
    sent: participants.map((participant) => participant.id),
    failed: [],
    retry: [],
  })

  await delivery.run(JSON.parse(JSON.stringify(retry)))

  expect(delivery.sendMessage).toHaveBeenCalledTimes(1)
  expect(mockSettle).toHaveBeenCalledTimes(2)
  expect(mockSettle.mock.calls[1].slice(1)).toEqual(mockSettle.mock.calls[0].slice(1))
  expect(mockSettle.mock.calls[1][3]).toEqual({ claimedUntil: new Date(retry.acceptedDelivery.participants!.claimedUntil!) })
  expect(mockSummary).toHaveBeenCalledTimes(2)
  expect(delivery.link().deliveryStatus).toBe('sent')
  expect(delivery.link().channelMetadata).toEqual(expect.objectContaining({ to: ['to@example.com'], cc: ['cc@example.com'] }))
  expect(delivery.link().channelMetadata).not.toHaveProperty('bcc')
})

it('retries persistence after a committed draft send without sending again', async () => {
  const delivery = makeDelivery({ writeErrors: ['57P01'] })
  await delivery.run({ messageId, scope, draftLinkId: channelLinkId })

  expect(enqueueMock).toHaveBeenCalledTimes(1)
  const [retry] = enqueueMock.mock.calls[0]
  expect(retry).toEqual({
    scope,
    attempt: 2,
    acceptedDelivery: expect.objectContaining({ messageId, channelLinkId, channelId }),
  })

  await delivery.run(retry)

  expect(delivery.sendMessage).toHaveBeenCalledTimes(1)
  expect(delivery.link().deliveryStatus).toBe('sent')
  expect(enqueueMock).toHaveBeenCalledTimes(1)
})

it('recovers accepted delivery when optional identifiers cannot be included in the receipt', async () => {
  const delivery = makeDelivery({
    writeErrors: ['57P01'],
    providerConversationId: 'provider conversation',
    providerMessageIdHeader: 'm'.repeat(1025),
  })

  await delivery.run()
  const [retry] = enqueueMock.mock.calls[0]
  expect(retry.acceptedDelivery.providerConversationId).toBeUndefined()
  expect(retry.acceptedDelivery.messageIdHeader).toBeUndefined()

  await delivery.run(JSON.parse(JSON.stringify(retry)))

  expect(delivery.sendMessage).toHaveBeenCalledTimes(1)
  expect(delivery.link().deliveryStatus).toBe('sent')
  expect(delivery.persistedMessages).toHaveLength(1)
})

it('keeps a committed send successful when event publication fails', async () => {
  const delivery = makeDelivery()
  mockEmit.mockRejectedValueOnce(new Error('publisher unavailable'))

  await delivery.run()
  await delivery.run()

  expect(delivery.sendMessage).toHaveBeenCalledTimes(1)
  expect(delivery.link().deliveryStatus).toBe('sent')
  expect(mockEmit.mock.calls.map(([event]) => event)).toEqual([sentEvent])
  expect(enqueueMock).not.toHaveBeenCalled()
})

it.each(['25006', '23505'])('leaves the link pending after permanent storage error %s', async (code) => {
  const delivery = makeDelivery({ writeErrors: [code] })

  await expect(delivery.run()).resolves.toBeUndefined()

  expect(delivery.link().deliveryStatus).toBe('pending')
  expect(delivery.sendMessage).toHaveBeenCalledTimes(1)
  expect(enqueueMock).not.toHaveBeenCalled()
  expect(mockEmit).not.toHaveBeenCalledWith(failedEvent, expect.anything(), expect.anything())
})

it('respects the retry limit without triggering queue redelivery', async () => {
  const delivery = makeDelivery({ writeErrors: ['57P01', '57P01', '57P01', '57P01'] })

  await delivery.run()
  await delivery.run(enqueueMock.mock.calls[0][0])
  await expect(delivery.run(enqueueMock.mock.calls[1][0])).resolves.toBeUndefined()

  expect(enqueueMock).toHaveBeenCalledTimes(2)
  expect(delivery.sendMessage).toHaveBeenCalledTimes(1)
  expect(delivery.link().deliveryStatus).toBe('pending')
  expect(mockEmit).not.toHaveBeenCalled()
})

it('acknowledges the original job when handing off its receipt to the queue throws', async () => {
  const delivery = makeDelivery({ writeErrors: ['57P01'] })
  enqueueMock.mockRejectedValueOnce(new Error('queue unavailable'))

  await expect(delivery.run()).resolves.toBeUndefined()

  expect(delivery.sendMessage).toHaveBeenCalledTimes(1)
  expect(delivery.link().deliveryStatus).toBe('pending')
  expect(mockEmit).not.toHaveBeenCalled()
})

it('does not send or persist with a receipt for another link, channel or organization', async () => {
  const delivery = makeDelivery({ writeErrors: ['57P01'] })
  await delivery.run()
  const [retry] = enqueueMock.mock.calls[0]
  const receipt = retry.acceptedDelivery

  await delivery.run({ ...retry, acceptedDelivery: { ...receipt, channelLinkId: channelId } })
  await delivery.run({ ...retry, acceptedDelivery: { ...receipt, channelId: channelLinkId } })
  await delivery.run({ ...retry, scope: { ...scope, organizationId: channelId } })

  expect(delivery.sendMessage).toHaveBeenCalledTimes(1)
  expect(delivery.link().deliveryStatus).toBe('pending')
  expect(delivery.persistedMessages).toHaveLength(0)
  expect(mockEmit).not.toHaveBeenCalled()
})

it('fails closed on a malformed persistence job', async () => {
  const delivery = makeDelivery()
  const malformedJob = { messageId, scope, acceptedDelivery: null } as unknown as WorkerPayload

  await expect(delivery.run(malformedJob)).resolves.toBeUndefined()

  expect(delivery.sendMessage).not.toHaveBeenCalled()
  expect(delivery.persistedMessages).toHaveLength(0)
  expect(enqueueMock).not.toHaveBeenCalled()
})

it('accepts recovery receipts only in trusted worker contexts', async () => {
  const delivery = makeDelivery({ writeErrors: ['57P01'] })
  await delivery.run()
  const [{ acceptedDelivery }] = enqueueMock.mock.calls[0]
  const context = {
    container: createContainer(),
    auth: null,
    organizationScope: null,
    selectedOrganizationId: scope.organizationId,
    organizationIds: [scope.organizationId],
  }
  mockFindOne.mockClear()

  await expect(deliverOutboundMessage.execute({ messageId, scope, acceptedDelivery }, context))
    .resolves.toEqual({ status: 'no_channel_link' })
  await expect(deliverOutboundMessage.execute({ messageId, scope, acceptedDelivery }, {
    ...context,
    auth: { sub: 'staff-user', tenantId: scope.tenantId, orgId: scope.organizationId },
    systemActor: true,
  })).resolves.toEqual({ status: 'no_channel_link' })
  expect(mockFindOne).not.toHaveBeenCalled()
})
