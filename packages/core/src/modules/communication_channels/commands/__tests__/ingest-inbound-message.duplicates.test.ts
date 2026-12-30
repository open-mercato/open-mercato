jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
  findWithDecryption: jest.fn(),
}))

jest.mock('../../events', () => ({
  emitCommunicationChannelsEvent: jest.fn(async () => undefined),
}))

jest.mock('../../lib/thread-matcher', () => ({
  ...jest.requireActual('../../lib/thread-matcher'),
  matchThread: jest.fn(async () => null),
}))

jest.mock('../../lib/contact-resolver', () => ({
  resolveContact: jest.fn(async () => null),
}))

jest.mock('../../lib/system-user', () => ({
  resolveCommunicationChannelsSystemUserId: jest.fn(async () => '00000000-0000-0000-0000-000000000000'),
  COMMUNICATION_CHANNELS_SYSTEM_USER_ID: '00000000-0000-0000-0000-000000000000',
}))

const mockReportError = jest.fn()
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: mockReportError }),
}))

import { randomUUID } from 'node:crypto'
import ingestInboundMessageCommand, {
  normalizeEmailAddress,
  type IngestInboundMessageInput,
} from '../ingest-inbound-message'
import { normalizeMimeInbound } from '../../lib/email-mime'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { emitCommunicationChannelsEvent } from '../../events'
import { classifyOutboundError } from '../../lib/error-classification'
import { matchThread } from '../../lib/thread-matcher'
import { InboundSourcesChangedError } from '../../lib/inbound-sources-fence'
import {
  ChannelThreadMapping,
  CommunicationChannel,
  ExternalConversation,
  ExternalMessage,
  MessageChannelLink,
} from '../../data/entities'

const mockFindOne = findOneWithDecryption as jest.MockedFunction<typeof findOneWithDecryption>
const mockEmit = emitCommunicationChannelsEvent as jest.MockedFunction<typeof emitCommunicationChannelsEvent>

const TENANT_ID = '550e8400-e29b-41d4-a716-446655440020'
const ORG_ID = '550e8400-e29b-41d4-a716-446655440030'
const OTHER_ORG_ID = '550e8400-e29b-41d4-a716-446655440031'
const CHANNEL_ID = '550e8400-e29b-41d4-a716-446655440040'
const OWNER_ID = '550e8400-e29b-41d4-a716-446655440077'

type Row = Record<string, any>
type EntityClass = abstract new (...args: never[]) => unknown

const UNIQUE_KEYS = new Map<EntityClass, { constraint: string; columns: string[] }>([
  [ExternalMessage, { constraint: 'external_messages_channel_external_uq', columns: ['channelId', 'externalMessageId'] }],
  [MessageChannelLink, { constraint: 'message_channel_links_message_uq', columns: ['messageId'] }],
  [ChannelThreadMapping, { constraint: 'channel_thread_mappings_ext_conv_uq', columns: ['externalConversationId', 'tenantId'] }],
  [ExternalConversation, { constraint: 'external_conversations_channel_external_uq', columns: ['channelId', 'externalConversationId'] }],
])

function uniqueViolation(constraint: string): Error {
  return Object.assign(new Error(`duplicate key value violates unique constraint "${constraint}"`), {
    code: '23505',
    constraint,
  })
}

/**
 * A tiny committed-rows store with the hub's unique indexes, so concurrent
 * ingests interleave the way they do against Postgres: a flush inserts all of
 * its pending rows or none, and the loser of a unique index gets a 23505.
 */
function createStore() {
  const tables = new Map<EntityClass, Row[]>()
  const table = (entity: EntityClass) => {
    if (!tables.has(entity)) tables.set(entity, [])
    return tables.get(entity) as Row[]
  }
  const matches = (row: Row, where: Row) =>
    Object.entries(where).every(([key, value]) => value === undefined || (row[key] ?? null) === (value ?? null))

  const createEm = () => {
    const pending: Array<{ entity: EntityClass; row: Row }> = []
    const em: any = {
      create: jest.fn((entity: EntityClass, data: Row) => ({ id: data.id ?? randomUUID(), ...data, __entity: entity })),
      persist: jest.fn((row: Row) => {
        pending.push({ entity: row.__entity, row })
      }),
      flush: jest.fn(async () => {
        for (const { entity, row } of pending) {
          const unique = UNIQUE_KEYS.get(entity)
          if (!unique) continue
          const clash = table(entity).some((stored) => unique.columns.every((column) => stored[column] === row[column]))
          if (clash) throw uniqueViolation(unique.constraint)
        }
        for (const { entity, row } of pending.splice(0)) table(entity).push(row)
      }),
      getConnection: () => ({ execute: jest.fn().mockResolvedValue([]) }),
      fork: () => createEm(),
    }
    return em
  }

  mockFindOne.mockImplementation((async (_em: unknown, entity: EntityClass, where: Row) =>
    table(entity).find((row) => matches(row, where)) ?? null) as never)

  return { table, createEm }
}

function emailInput(overrides: Partial<IngestInboundMessageInput['message']> = {}): IngestInboundMessageInput {
  return {
    channelId: CHANNEL_ID,
    providerKey: 'gmail',
    channelType: 'email',
    scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
    message: {
      externalMessageId: 'gmail-message-1',
      externalConversationId: 'gmail-thread-1',
      senderIdentifier: 'alice@example.com',
      senderDisplayName: 'Alice',
      subject: 'Quote',
      body: 'Hello',
      bodyFormat: 'text',
      timestamp: new Date('2026-11-20T10:00:00.000Z'),
      channelPayload: {},
      channelContentType: 'email/mime',
      channelMetadata: {},
      ...overrides,
    },
  } as IngestInboundMessageInput
}

function createRuntime(store: ReturnType<typeof createStore>, composeGate?: (key: string) => Promise<void>) {
  const composedByKey = new Map<string, string>()
  const commandBus = {
    execute: jest.fn(async (_id: string, { input }: { input: Row }) => {
      if (composeGate) await composeGate(input.idempotencyKey)
      const existing = composedByKey.get(input.idempotencyKey)
      if (existing) return { result: { id: existing, threadId: existing } }
      const id = randomUUID()
      composedByKey.set(input.idempotencyKey, id)
      return { result: { id, threadId: input.parentMessageId ?? id } }
    }),
  }
  const forks: any[] = []
  const rootEm: any = {
    fork: () => {
      const em = store.createEm()
      forks.push(em)
      return em
    },
  }
  const ctx: any = {
    container: {
      resolve: (name: string) => {
        if (name === 'em') return rootEm
        if (name === 'channelAdapterRegistry') return { get: () => ({ providerKey: 'gmail', capabilities: {} }) }
        if (name === 'commandBus') return commandBus
        return null
      },
    },
  }
  return { ctx, commandBus, composedByKey, forks }
}

function seedChannel(store: ReturnType<typeof createStore>) {
  store.table(CommunicationChannel).push({
    id: CHANNEL_ID,
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    deletedAt: null,
    isActive: true,
    userId: OWNER_ID,
  })
}

function seedConversation(store: ReturnType<typeof createStore>): Row {
  const conversation = {
    id: randomUUID(),
    channelId: CHANNEL_ID,
    externalConversationId: 'gmail-thread-1',
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    lastMessageAt: null,
  }
  store.table(ExternalConversation).push(conversation)
  return conversation
}

function seedStoredMessage(
  store: ReturnType<typeof createStore>,
  conversation: Row,
  options: { direction: 'inbound' | 'outbound'; organizationId?: string; withLink?: boolean },
) {
  const external = {
    id: randomUUID(),
    channelId: CHANNEL_ID,
    conversationId: conversation.id,
    externalMessageId: 'gmail-message-1',
    direction: options.direction,
    tenantId: TENANT_ID,
    organizationId: options.organizationId ?? ORG_ID,
  }
  store.table(ExternalMessage).push(external)
  const link = {
    id: randomUUID(),
    messageId: randomUUID(),
    externalConversationId: conversation.id,
    externalMessageId: external.id,
    direction: options.direction,
    tenantId: TENANT_ID,
    organizationId: options.organizationId ?? ORG_ID,
  }
  if (options.withLink !== false) store.table(MessageChannelLink).push(link)
  return { external, link }
}

function receivedEvents() {
  return mockEmit.mock.calls.filter(([eventId]) => eventId === 'communication_channels.message.received')
}

beforeEach(() => {
  mockFindOne.mockReset()
  mockEmit.mockClear()
  mockReportError.mockClear()
})

describe('ingest_inbound — duplicate results identify the stored message (#11164)', () => {
  it('pre-check: returns the stored link, conversation and inbound direction without writing', async () => {
    const store = createStore()
    seedChannel(store)
    const conversation = seedConversation(store)
    const { external, link } = seedStoredMessage(store, conversation, { direction: 'inbound' })
    const { ctx, commandBus, forks } = createRuntime(store)

    const result = await ingestInboundMessageCommand.execute(emailInput() as never, ctx)

    expect(result).toEqual({
      status: 'duplicate',
      externalConversationId: conversation.id,
      externalMessageId: external.id,
      messageId: link.messageId,
      channelLinkId: link.id,
      conversationId: conversation.id,
      existingDirection: 'inbound',
    })
    expect(commandBus.execute).not.toHaveBeenCalled()
    expect(forks[0].persist).not.toHaveBeenCalled()
    expect(forks[0].flush).not.toHaveBeenCalled()
    expect(mockEmit).not.toHaveBeenCalled()
  })

  it('recognizes a legacy INBOX replay but admits a new message with the same UID after a rebuild', async () => {
    const store = createStore()
    seedChannel(store)
    const { ctx } = createRuntime(store)
    const legacyExternalMessageId = 'imap:7@alice@example.com'
    const providerTimestamp = new Date('2026-11-20T10:00:00Z')
    const ingest = (externalMessageId: string, text: string) => {
      const input = emailInput({
        externalMessageId,
        providerTimestamp,
        body: text,
        channelPayload: { messageId: externalMessageId, text },
        channelMetadata: externalMessageId === legacyExternalMessageId ? {} : { legacyExternalMessageId },
      })
      return ingestInboundMessageCommand.execute({ ...input, providerKey: 'imap' } as never, ctx)
    }

    const old = await ingest(legacyExternalMessageId, 'Old')
    expect(old.status).toBe('created')
    const replay = await ingest('imap:INBOX:5:7@alice@example.com', 'Old')
    expect(replay).toMatchObject({ status: 'duplicate', messageId: old.messageId })

    const next = await ingest('imap:INBOX:6:7@alice@example.com', 'New')
    expect(next.status).toBe('created')
    expect(next.messageId).not.toBe(old.messageId)
    await expect(ingest('imap:INBOX:6:7@alice@example.com', 'New')).resolves.toMatchObject({
      status: 'duplicate', messageId: next.messageId,
    })
    expect(receivedEvents()).toHaveLength(2)
  })

  it.each(['to', 'cc', 'bcc'])('distinguishes a reused legacy INBOX UID with different %s recipients', async (role) => {
    const store = createStore()
    seedChannel(store)
    const { ctx } = createRuntime(store)
    const legacyExternalMessageId = 'imap:7@alice@example.com'
    const ingest = (externalMessageId: string, address: string) => {
      const input = emailInput({
        externalMessageId,
        providerTimestamp: new Date('2026-11-20T10:00:00Z'),
        channelPayload: { messageId: externalMessageId, text: 'Invoice', [role]: [{ address }] },
        channelMetadata: externalMessageId === legacyExternalMessageId ? {} : { legacyExternalMessageId },
      })
      return ingestInboundMessageCommand.execute({ ...input, providerKey: 'imap' } as never, ctx)
    }

    const old = await ingest(legacyExternalMessageId, 'previous@example.com')
    await expect(ingest('imap:INBOX:5:7@alice@example.com', 'Previous@example.com'))
      .resolves.toMatchObject({ status: 'duplicate', messageId: old.messageId })
    await expect(ingest('imap:INBOX:6:7@alice@example.com', 'new@example.com')).resolves.toMatchObject({ status: 'created' })
    expect(receivedEvents()).toHaveLength(2)
  })

  it('pre-check: reports an outbound stored row as outbound', async () => {
    const store = createStore()
    seedChannel(store)
    const conversation = seedConversation(store)
    seedStoredMessage(store, conversation, { direction: 'outbound' })
    const { ctx } = createRuntime(store)

    const result = await ingestInboundMessageCommand.execute(emailInput() as never, ctx)

    expect(result.status).toBe('duplicate')
    expect(result.existingDirection).toBe('outbound')
  })

  it('pre-check: names the inbound link of a provider copy an outbound delivery also points at', async () => {
    const store = createStore()
    seedChannel(store)
    const conversation = seedConversation(store)
    const { external, link } = seedStoredMessage(store, conversation, { direction: 'inbound' })
    store.table(MessageChannelLink).unshift({
      id: randomUUID(),
      messageId: randomUUID(),
      externalConversationId: conversation.id,
      externalMessageId: external.id,
      direction: 'outbound',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    })
    const { ctx } = createRuntime(store)

    const result = await ingestInboundMessageCommand.execute(emailInput() as never, ctx)

    expect(result).toMatchObject({
      status: 'duplicate',
      messageId: link.messageId,
      channelLinkId: link.id,
      existingDirection: 'inbound',
    })
  })

  it('pre-check: leaves the link ids out when the stored message has no link', async () => {
    const store = createStore()
    seedChannel(store)
    const conversation = seedConversation(store)
    const { external } = seedStoredMessage(store, conversation, { direction: 'inbound', withLink: false })
    const { ctx } = createRuntime(store)

    const result = await ingestInboundMessageCommand.execute(emailInput() as never, ctx)

    expect(result).toEqual({
      status: 'duplicate',
      externalConversationId: conversation.id,
      externalMessageId: external.id,
      conversationId: conversation.id,
      existingDirection: 'inbound',
    })
    expect(result).not.toHaveProperty('messageId')
    expect(result).not.toHaveProperty('channelLinkId')
  })

  it('sent-folder copy: returns the matched outbound link and keeps the provider ids', async () => {
    const store = createStore()
    seedChannel(store)
    const { ctx, commandBus } = createRuntime(store)
    const outboundLink = { id: randomUUID(), message_id: randomUUID(), external_conversation_id: randomUUID() }
    const execute = jest.fn().mockResolvedValue([outboundLink])
    const rootEm = ctx.container.resolve('em')
    const originalFork = rootEm.fork
    rootEm.fork = () => {
      const em = originalFork()
      em.getConnection = () => ({ execute })
      return em
    }

    const result = await ingestInboundMessageCommand.execute(
      emailInput({ channelMetadata: { messageId: '<sent-1@open-mercato.example>' } }) as never,
      ctx,
    )

    expect(result).toEqual({
      status: 'duplicate',
      externalConversationId: 'gmail-thread-1',
      externalMessageId: 'gmail-message-1',
      messageId: outboundLink.message_id,
      channelLinkId: outboundLink.id,
      conversationId: outboundLink.external_conversation_id,
      existingDirection: 'outbound',
    })
    expect(execute.mock.calls[0][0]).toContain('link.message_id')
    expect(execute.mock.calls[0][0]).toContain('link.external_conversation_id')
    expect(commandBus.execute).not.toHaveBeenCalled()
    expect(mockEmit).not.toHaveBeenCalled()
  })

  it('final flush: a message stored by a racing job is a duplicate that names that job’s rows', async () => {
    const store = createStore()
    seedChannel(store)
    const conversation = seedConversation(store)
    let stored: ReturnType<typeof seedStoredMessage> | null = null
    const { ctx, forks } = createRuntime(store, async () => {
      stored = seedStoredMessage(store, conversation, { direction: 'inbound' })
    })

    const result = await ingestInboundMessageCommand.execute(emailInput() as never, ctx)

    expect(stored).not.toBeNull()
    expect(result).toEqual({
      status: 'duplicate',
      externalConversationId: conversation.id,
      externalMessageId: 'gmail-message-1',
      messageId: stored!.link.messageId,
      channelLinkId: stored!.link.id,
      conversationId: conversation.id,
      existingDirection: 'inbound',
    })
    const reRead = mockFindOne.mock.calls.filter(
      ([em, entity]) => em === forks[1] && entity === ExternalMessage,
    )
    expect(reRead).toHaveLength(1)
    expect(reRead[0][2]).toEqual({ channelId: CHANNEL_ID, externalMessageId: 'gmail-message-1', tenantId: TENANT_ID })
    expect(forks[1].persist).not.toHaveBeenCalled()
    expect(mockEmit).not.toHaveBeenCalled()
    expect(mockReportError).not.toHaveBeenCalled()
  })

  it('final flush: a stored message of another organization keeps the legacy ids only', async () => {
    const store = createStore()
    seedChannel(store)
    const conversation = seedConversation(store)
    const { ctx } = createRuntime(store, async () => {
      seedStoredMessage(store, conversation, { direction: 'inbound', organizationId: OTHER_ORG_ID })
    })

    const result = await ingestInboundMessageCommand.execute(emailInput() as never, ctx)

    expect(result).toEqual({
      status: 'duplicate',
      externalConversationId: conversation.id,
      externalMessageId: 'gmail-message-1',
    })
    expect(mockReportError).toHaveBeenCalledTimes(1)
  })

  it('created: keeps its result shape, with no duplicate-only fields', async () => {
    const store = createStore()
    seedChannel(store)
    const { ctx } = createRuntime(store)

    const result = await ingestInboundMessageCommand.execute(emailInput() as never, ctx)

    expect(result.status).toBe('created')
    expect(result.externalConversationId).toBe(store.table(ExternalConversation)[0].id)
    expect(Object.keys(result).sort()).toEqual([
      'channelLinkId',
      'contactPersonId',
      'externalConversationId',
      'externalMessageId',
      'messageId',
      'status',
      'threadMappingId',
    ])
  })
})

describe('ingest_inbound — thread mapping race on a new conversation (#11164)', () => {
  it('links the second message of a new conversation after the first job stored the mapping', async () => {
    const store = createStore()
    seedChannel(store)
    seedConversation(store)
    let releaseFirst: () => void = () => undefined
    const firstMayCompose = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    let releaseSecond: () => void = () => undefined
    const secondMayCompose = new Promise<void>((resolve) => {
      releaseSecond = resolve
    })
    const gate = async (key: string) => {
      if (key.endsWith(':gmail-message-1')) await firstMayCompose
      if (key.endsWith(':gmail-message-2')) await secondMayCompose
    }
    const { ctx, commandBus, composedByKey } = createRuntime(store, gate)

    const first = ingestInboundMessageCommand.execute(emailInput() as never, ctx)
    const second = ingestInboundMessageCommand.execute(
      emailInput({ externalMessageId: 'gmail-message-2', body: 'Second' }) as never,
      ctx,
    )
    await new Promise((resolve) => setImmediate(resolve))
    releaseFirst()
    const firstResult = await first
    releaseSecond()
    const secondResult = await second

    expect(firstResult.status).toBe('created')
    expect(secondResult.status).toBe('created')
    const mappings = store.table(ChannelThreadMapping)
    expect(mappings).toHaveLength(1)
    expect(secondResult.threadMappingId).toBe(mappings[0].id)

    const links = store.table(MessageChannelLink)
    const composedIds = [...composedByKey.values()]
    expect(composedIds).toHaveLength(2)
    expect(commandBus.execute).toHaveBeenCalledTimes(2)
    for (const messageId of composedIds) {
      expect(links.filter((link) => link.messageId === messageId)).toHaveLength(1)
    }
    expect(store.table(ExternalMessage).map((row) => row.externalMessageId).sort()).toEqual([
      'gmail-message-1',
      'gmail-message-2',
    ])
    expect(secondResult.messageId).toBe(composedByKey.get(`cc:${CHANNEL_ID}:gmail-message-2`))
    expect(secondResult.channelLinkId).toBe(links.find((link) => link.messageId === secondResult.messageId)?.id)

    const received = receivedEvents().map(([, payload]) => payload as Row)
    expect(received).toHaveLength(2)
    expect(received.map((payload) => payload.messageId).sort()).toEqual(composedIds.sort())
    const secondEvent = received.find((payload) => payload.messageId === secondResult.messageId)
    expect(secondEvent?.channelLinkId).toBe(secondResult.channelLinkId)
    expect(secondEvent?.externalMessageId).toBe(secondResult.externalMessageId)
    expect(mockReportError).not.toHaveBeenCalled()
  })

  it('throws a transient error when the single retry fails', async () => {
    const retryFailure = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })
    const store = createStore()
    seedChannel(store)
    const conversation = seedConversation(store)
    const { ctx, forks } = createRuntime(store, async () => {
      store.table(ChannelThreadMapping).push({
        id: randomUUID(),
        externalConversationId: conversation.id,
        messageThreadId: randomUUID(),
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
      })
    })
    const rootEm = ctx.container.resolve('em')
    const originalFork = rootEm.fork
    let forkCount = 0
    rootEm.fork = () => {
      const em = originalFork()
      forkCount += 1
      if (forkCount === 2) em.flush = jest.fn().mockRejectedValue(retryFailure)
      return em
    }

    const failure = await ingestInboundMessageCommand
      .execute(emailInput() as never, ctx)
      .then(() => null, (err: unknown) => err)

    expect(failure).toBeInstanceOf(Error)
    expect(classifyOutboundError(failure).transient).toBe(true)
    expect((failure as Error & { cause?: unknown }).cause).toBe(retryFailure)
    expect(forks).toHaveLength(2)
    expect(store.table(ExternalMessage)).toHaveLength(0)
    expect(receivedEvents()).toHaveLength(0)
  })

  it('throws a transient error when the single retry hits another unique violation', async () => {
    const retryViolation = uniqueViolation('external_messages_channel_external_uq')
    const store = createStore()
    seedChannel(store)
    const conversation = seedConversation(store)
    const { ctx } = createRuntime(store, async () => {
      store.table(ChannelThreadMapping).push({
        id: randomUUID(),
        externalConversationId: conversation.id,
        messageThreadId: randomUUID(),
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
      })
    })
    const rootEm = ctx.container.resolve('em')
    const originalFork = rootEm.fork
    let forkCount = 0
    rootEm.fork = () => {
      const em = originalFork()
      forkCount += 1
      if (forkCount === 2) em.flush = jest.fn().mockRejectedValue(retryViolation)
      return em
    }

    const failure = await ingestInboundMessageCommand
      .execute(emailInput() as never, ctx)
      .then(() => null, (err: unknown) => err)

    expect(failure).toBeInstanceOf(Error)
    expect(classifyOutboundError(failure).transient).toBe(true)
    expect((failure as Error & { cause?: unknown }).cause).toBe(retryViolation)
    expect(receivedEvents()).toHaveLength(0)
  })

  it('rethrows a permanent retry failure unchanged so it is not retried forever', async () => {
    const permanent = new Error('value too long for type character varying(255)')
    const store = createStore()
    seedChannel(store)
    const conversation = seedConversation(store)
    const { ctx } = createRuntime(store, async () => {
      store.table(ChannelThreadMapping).push({
        id: randomUUID(),
        externalConversationId: conversation.id,
        messageThreadId: randomUUID(),
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
      })
    })
    const rootEm = ctx.container.resolve('em')
    const originalFork = rootEm.fork
    let forkCount = 0
    rootEm.fork = () => {
      const em = originalFork()
      forkCount += 1
      if (forkCount === 2) em.flush = jest.fn().mockRejectedValue(permanent)
      return em
    }

    const failure = await ingestInboundMessageCommand
      .execute(emailInput() as never, ctx)
      .then(() => null, (err: unknown) => err)

    expect(failure).toBe(permanent)
    expect(classifyOutboundError(failure).transient).toBe(false)
    expect(receivedEvents()).toHaveLength(0)
  })

  it('throws a transient error when another job created the same new conversation first, and the retry links it', async () => {
    const store = createStore()
    seedChannel(store)
    const { ctx, commandBus } = createRuntime(store)
    const rootEm = ctx.container.resolve('em')
    const originalFork = rootEm.fork
    let forkCount = 0
    let winnerConversationId: string | null = null
    rootEm.fork = () => {
      const em = originalFork()
      forkCount += 1
      if (forkCount === 1) {
        const originalFlush = em.flush
        em.flush = jest.fn(async () => {
          winnerConversationId = seedConversation(store).id as string
          return originalFlush()
        })
      }
      return em
    }

    const failure = await ingestInboundMessageCommand
      .execute(emailInput() as never, ctx)
      .then(() => null, (err: unknown) => err)

    expect(failure).toBeInstanceOf(Error)
    expect(classifyOutboundError(failure).transient).toBe(true)
    expect((failure as Error & { cause?: unknown }).cause).toMatchObject({ constraint: 'external_conversations_channel_external_uq' })
    expect(commandBus.execute).not.toHaveBeenCalled()
    expect(receivedEvents()).toHaveLength(0)

    const retried = await ingestInboundMessageCommand.execute(emailInput() as never, ctx)

    expect(retried.status).toBe('created')
    expect(retried.externalConversationId).toBe(winnerConversationId)
    expect(store.table(ExternalConversation)).toHaveLength(1)
    expect(store.table(ChannelThreadMapping)).toHaveLength(1)
    expect(receivedEvents()).toHaveLength(1)
    expect(mockEmit.mock.calls.filter(([eventId]) => eventId === 'communication_channels.conversation.created')).toHaveLength(0)
  })

  it('throws a transient error when the clashing mapping is gone by the time it is read back', async () => {
    const store = createStore()
    seedChannel(store)
    seedConversation(store)
    const { ctx, forks } = createRuntime(store)
    const rootEm = ctx.container.resolve('em')
    const originalFork = rootEm.fork
    let forkCount = 0
    rootEm.fork = () => {
      const em = originalFork()
      forkCount += 1
      if (forkCount === 1) {
        let flushCount = 0
        em.flush = jest.fn(async () => {
          flushCount += 1
          if (flushCount === 2) throw uniqueViolation('channel_thread_mappings_ext_conv_uq')
        })
      }
      return em
    }

    const failure = await ingestInboundMessageCommand
      .execute(emailInput() as never, ctx)
      .then(() => null, (err: unknown) => err)

    expect(failure).toBeInstanceOf(Error)
    expect(classifyOutboundError(failure).transient).toBe(true)
    expect((failure as Error & { cause?: unknown }).cause).toMatchObject({ constraint: 'channel_thread_mappings_ext_conv_uq' })
    expect(forks[1].persist).not.toHaveBeenCalled()
    expect(store.table(ExternalMessage)).toHaveLength(0)
    expect(receivedEvents()).toHaveLength(0)
    expect(mockReportError).not.toHaveBeenCalled()
  })

  it('final flush: reports a stored outbound row as outbound', async () => {
    const store = createStore()
    seedChannel(store)
    const conversation = seedConversation(store)
    const { ctx } = createRuntime(store, async () => {
      seedStoredMessage(store, conversation, { direction: 'outbound' })
    })

    const result = await ingestInboundMessageCommand.execute(emailInput() as never, ctx)

    expect(result.status).toBe('duplicate')
    expect(result.existingDirection).toBe('outbound')
  })

  it('reports a mapping clash with another organization as a duplicate instead of retrying forever', async () => {
    const store = createStore()
    seedChannel(store)
    const conversation = seedConversation(store)
    const { ctx, forks } = createRuntime(store, async () => {
      store.table(ChannelThreadMapping).push({
        id: randomUUID(),
        externalConversationId: conversation.id,
        messageThreadId: randomUUID(),
        tenantId: TENANT_ID,
        organizationId: OTHER_ORG_ID,
      })
    })

    const result = await ingestInboundMessageCommand.execute(emailInput() as never, ctx)

    expect(result).toEqual({
      status: 'duplicate',
      externalConversationId: conversation.id,
      externalMessageId: 'gmail-message-1',
    })
    expect(forks[1].persist).not.toHaveBeenCalled()
    expect(mockReportError).toHaveBeenCalledTimes(1)
    expect(receivedEvents()).toHaveLength(0)
  })

  it('treats the same message whose mapping clashed first as a duplicate of the stored rows', async () => {
    const store = createStore()
    seedChannel(store)
    const conversation = seedConversation(store)
    let stored: ReturnType<typeof seedStoredMessage> | null = null
    const { ctx, forks } = createRuntime(store, async () => {
      store.table(ChannelThreadMapping).push({
        id: randomUUID(),
        externalConversationId: conversation.id,
        messageThreadId: randomUUID(),
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
      })
      stored = seedStoredMessage(store, conversation, { direction: 'inbound' })
    })
    const rootEm = ctx.container.resolve('em')
    const originalFork = rootEm.fork
    let forkCount = 0
    rootEm.fork = () => {
      const em = originalFork()
      forkCount += 1
      if (forkCount === 1) {
        const commit = em.flush
        let flushCount = 0
        em.flush = jest.fn(async () => {
          flushCount += 1
          if (flushCount === 2) throw uniqueViolation('channel_thread_mappings_ext_conv_uq')
          return commit()
        })
      }
      return em
    }

    const result = await ingestInboundMessageCommand.execute(emailInput() as never, ctx)

    expect(result).toMatchObject({
      status: 'duplicate',
      messageId: stored!.link.messageId,
      channelLinkId: stored!.link.id,
      existingDirection: 'inbound',
    })
    expect(forks[1].persist).not.toHaveBeenCalled()
    expect(mockReportError).not.toHaveBeenCalled()
    expect(receivedEvents()).toHaveLength(0)
  })

  it('keeps an unexplained unique violation a reported duplicate, without a retry', async () => {
    const store = createStore()
    seedChannel(store)
    seedConversation(store)
    const { ctx, forks } = createRuntime(store)
    const rootEm = ctx.container.resolve('em')
    const originalFork = rootEm.fork
    let forkCount = 0
    rootEm.fork = () => {
      const em = originalFork()
      forkCount += 1
      if (forkCount === 1) {
        let flushCount = 0
        em.flush = jest.fn(async () => {
          flushCount += 1
          if (flushCount === 2) throw uniqueViolation('message_channel_links_message_uq')
        })
      }
      return em
    }

    const result = await ingestInboundMessageCommand.execute(emailInput() as never, ctx)

    expect(result).toEqual({
      status: 'duplicate',
      externalConversationId: store.table(ExternalConversation)[0].id,
      externalMessageId: 'gmail-message-1',
    })
    expect(forks).toHaveLength(2)
    expect(forks[1].persist).not.toHaveBeenCalled()
    expect(forks[1].flush).not.toHaveBeenCalled()
    expect(mockReportError).toHaveBeenCalledTimes(1)
    expect(mockReportError.mock.calls[0][1]).toMatchObject({
      module: 'communication_channels',
      code: 'communication_channels.ingest_unexplained_unique_violation',
      attributes: { constraint: 'message_channel_links_message_uq' },
    })
    expect(receivedEvents()).toHaveLength(0)
  })

  it('does not retry a mapping violation when this attempt did not insert the mapping', async () => {
    const store = createStore()
    seedChannel(store)
    const conversation = seedConversation(store)
    store.table(ChannelThreadMapping).push({
      id: randomUUID(),
      channelId: CHANNEL_ID,
      externalConversationId: conversation.id,
      messageThreadId: randomUUID(),
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    })
    const { ctx, forks } = createRuntime(store)
    const rootEm = ctx.container.resolve('em')
    const originalFork = rootEm.fork
    let forkCount = 0
    rootEm.fork = () => {
      const em = originalFork()
      forkCount += 1
      if (forkCount === 1) {
        let flushCount = 0
        em.flush = jest.fn(async () => {
          flushCount += 1
          if (flushCount === 2) throw uniqueViolation('channel_thread_mappings_ext_conv_uq')
        })
      }
      return em
    }

    const result = await ingestInboundMessageCommand.execute(emailInput() as never, ctx)

    expect(result.status).toBe('duplicate')
    expect(forks[1].persist).not.toHaveBeenCalled()
    expect(mockReportError).toHaveBeenCalledTimes(1)
  })
})

describe('ingest_inbound — Gmail sent-copy dedup and read-back window (#9077)', () => {
  const mockMatchThread = matchThread as jest.MockedFunction<typeof matchThread>
  const THREAD_ID = '550e8400-e29b-41d4-a716-446655440099'
  const PLACEHOLDER_REF = `outbound:${THREAD_ID}`
  const GMAIL_THREAD_REF = 'gmail-thread:gm-thread-9077'

  afterEach(() => {
    mockMatchThread.mockReset()
    mockMatchThread.mockResolvedValue(null)
  })

  function seedGmailChannel(store: ReturnType<typeof createStore>) {
    store.table(CommunicationChannel).push({
      id: CHANNEL_ID,
      externalIdentifier: 'alice@gmail.com',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      channelType: 'email',
      deletedAt: null,
      isActive: true,
      userId: OWNER_ID,
    })
  }

  function seedPlaceholderConversation(store: ReturnType<typeof createStore>) {
    const conversation: Row = {
      id: randomUUID(),
      channelId: CHANNEL_ID,
      externalConversationId: PLACEHOLDER_REF,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      lastMessageAt: null,
    }
    const mapping: Row = {
      id: randomUUID(),
      channelId: CHANNEL_ID,
      externalConversationId: conversation.id,
      messageThreadId: THREAD_ID,
      externalThreadRef: PLACEHOLDER_REF,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    }
    const link: Row = {
      id: randomUUID(),
      messageId: randomUUID(),
      externalConversationId: conversation.id,
      externalMessageId: null,
      direction: 'outbound',
      deliveryStatus: 'pending',
      channelMetadata: { to: ['bob@example.com'], subject: 'Quote', inReplyTo: null },
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    }
    store.table(ExternalConversation).push(conversation)
    store.table(ChannelThreadMapping).push(mapping)
    store.table(MessageChannelLink).push(link)
    return { conversation, mapping, link }
  }

  function attachStoreConnection(store: ReturnType<typeof createStore>, ctx: Row) {
    const rootEm = (ctx.container as { resolve: (name: string) => any }).resolve('em')
    const originalFork = rootEm.fork
    const decorate = (em: any) => {
      em.transactional = (cb: (tx: unknown) => Promise<unknown>) => cb(em)
      em.fork = () => decorate(originalFork())
      em.getConnection = () => ({
        execute: jest.fn(async (sql: string, params: unknown[] = []) => {
          if (sql.includes("link.direction = 'outbound'") && sql.includes('link.external_message_id IS NULL')) {
            return store
              .table(MessageChannelLink)
              .filter((row) => row.direction === 'outbound' && row.deliveryStatus === 'pending' && row.externalMessageId == null)
              .map((row) => ({
                id: row.id,
                message_id: row.messageId,
                external_conversation_id: row.externalConversationId,
                channel_metadata: row.channelMetadata,
              }))
          }
          if (sql.includes("link.direction = 'outbound'") && sql.includes('providerMessageId')) {
            const matches = store.table(MessageChannelLink).filter((row) => {
              const meta = (row.channelMetadata ?? {}) as Record<string, unknown>
              return (
                row.direction === 'outbound' &&
                params.some((param) => param === meta.messageId || param === meta.providerMessageId)
              )
            })
            return matches.map((row) => ({
              id: row.id,
              message_id: row.messageId,
              external_conversation_id: row.externalConversationId,
            }))
          }
          return []
        }),
      })
      return em
    }
    rootEm.fork = () => decorate(originalFork())
  }

  it('dedups Gmail SENT copy by providerMessageId when Message-ID read-back failed', async () => {
    const store = createStore()
    seedGmailChannel(store)
    const { conversation, link } = seedPlaceholderConversation(store)
    link.deliveryStatus = 'sent'
    link.externalMessageId = randomUUID()
    link.channelMetadata = { messageId: 'client-built@gmail.com', providerMessageId: 'gm-msg-1' }
    const { ctx, commandBus } = createRuntime(store)
    attachStoreConnection(store, ctx)

    const result = await ingestInboundMessageCommand.execute(
      emailInput({
        externalMessageId: 'gmail-minted@mail.gmail.com',
        externalConversationId: GMAIL_THREAD_REF,
        senderIdentifier: 'alice@gmail.com',
        channelMetadata: {
          messageId: 'gmail-minted@mail.gmail.com',
          providerMessageId: 'gm-msg-1',
          isSentCopy: true,
        },
      }) as never,
      ctx,
    )

    expect(result).toEqual({
      status: 'duplicate',
      externalConversationId: GMAIL_THREAD_REF,
      externalMessageId: 'gmail-minted@mail.gmail.com',
      messageId: link.messageId,
      channelLinkId: link.id,
      conversationId: conversation.id,
      existingDirection: 'outbound',
    })
    expect(commandBus.execute).not.toHaveBeenCalled()
    expect(mockEmit).not.toHaveBeenCalled()
  })

  it('adopts the outbound placeholder and skips the SENT copy when polled during read-back', async () => {
    const store = createStore()
    seedGmailChannel(store)
    const { conversation, mapping, link } = seedPlaceholderConversation(store)
    mockMatchThread.mockResolvedValueOnce({
      messageThreadId: THREAD_ID,
      matchedBy: 'token-references',
      confidence: 'high',
    })
    const { ctx, commandBus } = createRuntime(store)
    attachStoreConnection(store, ctx)

    const result = await ingestInboundMessageCommand.execute(
      emailInput({
        externalMessageId: 'gmail-minted@mail.gmail.com',
        externalConversationId: GMAIL_THREAD_REF,
        senderIdentifier: 'alice@gmail.com',
        subject: 'Quote',
        channelPayload: { to: [{ address: 'bob@example.com' }] },
        channelMetadata: {
          messageId: 'gmail-minted@mail.gmail.com',
          providerMessageId: 'gm-msg-2',
          isSentCopy: true,
        },
      }) as never,
      ctx,
    )

    expect(result).toEqual({
      status: 'duplicate',
      externalConversationId: GMAIL_THREAD_REF,
      externalMessageId: 'gmail-minted@mail.gmail.com',
      messageId: link.messageId,
      channelLinkId: link.id,
      conversationId: conversation.id,
      existingDirection: 'outbound',
    })
    expect(store.table(ExternalConversation)).toHaveLength(1)
    expect(conversation.externalConversationId).toBe(GMAIL_THREAD_REF)
    expect(mapping.externalThreadRef).toBe(GMAIL_THREAD_REF)
    expect(commandBus.execute).not.toHaveBeenCalled()
    expect(mockEmit).not.toHaveBeenCalled()
  })

  it('adopts the outbound placeholder and ingests a customer reply that lands during read-back', async () => {
    const store = createStore()
    seedGmailChannel(store)
    const { conversation, mapping } = seedPlaceholderConversation(store)
    mockMatchThread.mockResolvedValueOnce({
      messageThreadId: THREAD_ID,
      matchedBy: 'token-references',
      confidence: 'high',
    })
    const { ctx, commandBus } = createRuntime(store)
    attachStoreConnection(store, ctx)

    const result = await ingestInboundMessageCommand.execute(
      emailInput({
        externalMessageId: 'customer-reply@example.com',
        externalConversationId: GMAIL_THREAD_REF,
        senderIdentifier: 'bob@example.com',
        subject: 'Re: Quote',
        channelPayload: { to: [{ address: 'alice@gmail.com' }] },
        channelMetadata: {
          messageId: 'customer-reply@example.com',
          providerMessageId: 'gm-reply-1',
          isSentCopy: false,
        },
      }) as never,
      ctx,
    )

    expect(result.status).toBe('created')
    expect(result.externalConversationId).toBe(conversation.id)
    expect(store.table(ExternalConversation)).toHaveLength(1)
    expect(store.table(ChannelThreadMapping)).toHaveLength(1)
    expect(conversation.externalConversationId).toBe(GMAIL_THREAD_REF)
    expect(mapping.externalThreadRef).toBe(GMAIL_THREAD_REF)
    expect(commandBus.execute).toHaveBeenCalledTimes(1)
  })

  it('does not suppress an inbound message with isSentCopy=false even when From matches the mailbox', async () => {
    const store = createStore()
    seedGmailChannel(store)
    const { conversation } = seedPlaceholderConversation(store)
    mockMatchThread.mockResolvedValueOnce({
      messageThreadId: THREAD_ID,
      matchedBy: 'token-references',
      confidence: 'high',
    })
    const { ctx, commandBus } = createRuntime(store)
    attachStoreConnection(store, ctx)

    const result = await ingestInboundMessageCommand.execute(
      emailInput({
        externalMessageId: 'spoofed@example.com',
        externalConversationId: GMAIL_THREAD_REF,
        senderIdentifier: 'alice@gmail.com',
        subject: 'Quote',
        channelPayload: { to: [{ address: 'bob@example.com' }] },
        channelMetadata: {
          messageId: 'spoofed@example.com',
          providerMessageId: 'gm-spoof-1',
          isSentCopy: false,
        },
      }) as never,
      ctx,
    )

    expect(result.status).toBe('created')
    expect(result.externalConversationId).toBe(conversation.id)
    expect(commandBus.execute).toHaveBeenCalledTimes(1)
  })

  it('propagates InboundSourcesChangedError when the fence guard rejects placeholder adoption', async () => {
    const store = createStore()
    seedGmailChannel(store)
    const { conversation, mapping } = seedPlaceholderConversation(store)
    mockMatchThread.mockResolvedValueOnce({
      messageThreadId: THREAD_ID,
      matchedBy: 'token-references',
      confidence: 'high',
    })
    const { ctx, commandBus } = createRuntime(store)
    const rootEm = (ctx.container as { resolve: (name: string) => any }).resolve('em')
    const originalFork = rootEm.fork
    const decorate = (em: any) => {
      const execute = jest.fn(async (sql: string) => {
        if (sql.toLowerCase().includes('for share')) throw new InboundSourcesChangedError('changed')
        return []
      })
      em.transactional = async (cb: (tx: unknown) => Promise<unknown>) => cb(em)
      em.fork = () => decorate(originalFork())
      em.execute = execute
      em.getConnection = () => ({ execute })
      return em
    }
    rootEm.fork = () => decorate(originalFork())

    await expect(
      ingestInboundMessageCommand.execute(
        {
          ...emailInput({
            externalMessageId: 'customer-reply@example.com',
            externalConversationId: GMAIL_THREAD_REF,
            senderIdentifier: 'bob@example.com',
            channelMetadata: { isSentCopy: false },
          }),
          expectedInboundSourcesVersion: 123456,
        } as never,
        ctx,
      ),
    ).rejects.toBeInstanceOf(InboundSourcesChangedError)

    expect(conversation.externalConversationId).toBe(PLACEHOLDER_REF)
    expect(mapping.externalThreadRef).toBe(PLACEHOLDER_REF)
    expect(store.table(ExternalConversation)).toHaveLength(1)
    expect(commandBus.execute).not.toHaveBeenCalled()
  })
})

describe('normalizeEmailAddress & oversized sender protection (#14959)', () => {
  const mockMatchThread = matchThread as jest.MockedFunction<typeof matchThread>
  it('extracts and normalizes email addresses identically to angle-bracket parsing in linear time', () => {
    expect(normalizeEmailAddress('Alice <Alice@Example.com>')).toBe('alice@example.com')
    expect(normalizeEmailAddress('<alice@example.com>')).toBe('alice@example.com')
    expect(normalizeEmailAddress('  BOB@Example.COM  ')).toBe('bob@example.com')
    expect(normalizeEmailAddress('Alice <> <alice@example.com>')).toBe('alice@example.com')
    expect(normalizeEmailAddress('<>')).toBe('<>')
    expect(normalizeEmailAddress('   ')).toBeNull()
    expect(normalizeEmailAddress(null)).toBeNull()

    const start = performance.now()
    expect(normalizeEmailAddress('<'.repeat(100_000))).toBe('<'.repeat(100_000))
    expect(normalizeEmailAddress('<>'.repeat(50_000))).toBe('<>'.repeat(50_000))
    expect(performance.now() - start).toBeLessThan(100)
  })

  it('ingests an IMAP/MS365 reply with a valid thread token and 100,000-character sender within 100ms', async () => {
    const store = createStore()
    store.table(CommunicationChannel).push({
      id: CHANNEL_ID,
      providerKey: 'imap',
      channelType: 'email',
      externalIdentifier: 'mailbox@example.com',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      ownerUserId: OWNER_ID,
      isActive: true,
      deletedAt: null,
    })
    const threadId = randomUUID()
    mockMatchThread.mockResolvedValueOnce({
      messageThreadId: threadId,
      matchedBy: 'token-references',
      confidence: 'high',
    })
    const { ctx, commandBus } = createRuntime(store)

    const normalized = normalizeMimeInbound({
      parsed: {
        messageId: '<reply-14959@example.com>',
        inReplyTo: '<root-14959@example.com>',
        references: ['<root-14959@example.com>'],
        from: { value: [{ address: '<'.repeat(100_000), name: 'Flood' }] },
        to: { value: [{ address: 'mailbox@example.com' }] },
        subject: 'Re: Quote',
        text: 'Reply body',
        date: new Date('2026-12-30T10:00:00.000Z'),
      },
      accountIdentifier: 'mailbox@example.com',
      fallbackMessageId: 'imap:14959@mailbox@example.com',
      resolveConversationId: ({ messageId, references }) => references[0] ?? messageId,
    })

    const startedAt = performance.now()
    const result = await ingestInboundMessageCommand.execute(
      {
        channelId: CHANNEL_ID,
        providerKey: 'imap',
        channelType: 'email',
        scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
        message: normalized,
      } as never,
      ctx,
    )
    const elapsedMs = performance.now() - startedAt

    expect(elapsedMs).toBeLessThan(100)
    expect(result.status).toBe('created')
    expect(commandBus.execute).toHaveBeenCalledTimes(1)
  })

  it('rejects a direct ingest call with an oversized senderIdentifier above 320 chars immediately', async () => {
    const store = createStore()
    const { ctx } = createRuntime(store)

    const startedAt = performance.now()
    await expect(
      ingestInboundMessageCommand.execute(
        emailInput({
          providerKey: 'imap',
          senderIdentifier: '<'.repeat(100_000),
        } as never) as never,
        ctx,
      ),
    ).rejects.toThrow()
    expect(performance.now() - startedAt).toBeLessThan(100)
  })

  it('does not stall when channelPayload.to contains 100,000 unmatched angle brackets during echo detection', async () => {
    const store = createStore()
    store.table(CommunicationChannel).push({
      id: CHANNEL_ID,
      providerKey: 'imap',
      channelType: 'email',
      externalIdentifier: 'mailbox@example.com',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      ownerUserId: OWNER_ID,
      isActive: true,
      deletedAt: null,
    })
    mockMatchThread.mockResolvedValueOnce({
      messageThreadId: randomUUID(),
      matchedBy: 'token-references',
      confidence: 'high',
    })
    const { ctx } = createRuntime(store)

    const startedAt = performance.now()
    const result = await ingestInboundMessageCommand.execute(
      {
        channelId: CHANNEL_ID,
        providerKey: 'imap',
        channelType: 'email',
        scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
        message: {
          ...emailInput({
            externalMessageId: 'reply-to-redos@example.com',
            externalConversationId: 'conv-to-redos',
            senderIdentifier: 'mailbox@example.com',
            channelPayload: { to: [{ address: '<'.repeat(100_000) }] },
            channelMetadata: { messageId: 'reply-to-redos@example.com' },
          }).message,
        },
      } as never,
      ctx,
    )
    const elapsedMs = performance.now() - startedAt

    expect(elapsedMs).toBeLessThan(100)
    expect(result.status).toBe('created')
  })
})
