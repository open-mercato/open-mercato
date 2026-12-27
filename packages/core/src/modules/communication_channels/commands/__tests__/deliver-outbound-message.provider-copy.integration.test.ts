/** @jest-environment node */
import { randomUUID } from 'node:crypto'
import { MikroORM } from '@mikro-orm/core'
import { PostgreSqlDriver, type EntityManager } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import * as entities from '../../data/entities'
import { Message, MessageExternalParticipant } from '../../../messages/data/entities'
import { EXTERNAL_CONVERSATION_SOURCE_ENTITY_TYPE } from '../../../messages/lib/messageSourceEntityTypes'
import deliverOutboundMessageCommand from '../deliver-outbound-message'
import ingestInboundMessageCommand from '../ingest-inbound-message'
import processInboundReactionCommand from '../process-inbound-reaction'
import { emitCommunicationChannelsEvent } from '../../events'
import { AcceptedOutboundPersistenceError } from '../../lib/accepted-outbound-delivery'
import { resolveOutboundReplyExternalId } from '../../lib/outbound-reply-ref'
import { matchThread } from '../../lib/thread-matcher'

const mockFindOneHook: { afterRead: ((entity: unknown) => Promise<void>) | null } = { afterRead: null }

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(
    async (em: EntityManager, entity: unknown, where: Record<string, unknown>, options?: Record<string, unknown>) =>
      em.find(entity as never, where as never, options as never),
  ),
  findOneWithDecryption: jest.fn(
    async (em: EntityManager, entity: unknown, where: Record<string, unknown>, options?: Record<string, unknown>) => {
      const row = await em.findOne(entity as never, where as never, options as never)
      if (mockFindOneHook.afterRead) await mockFindOneHook.afterRead(entity)
      return row
    },
  ),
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

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const { ChannelThreadMapping, CommunicationChannel, ExternalConversation, ExternalMessage, MessageChannelLink } = entities

const DATABASE_NAME = 'deliver_provider_copy_test'
const DATABASE_USER = 'deliver_provider_copy'
const DATABASE_PASSWORD = 'deliver_provider_copy'
const PROVIDER_MESSAGE_ID = 'chat-msg-1001'

type TestOrm = MikroORM<PostgreSqlDriver, EntityManager<PostgreSqlDriver>>

describeWithPostgres('deliver_outbound when the provider copy is ingested before the success flush (real PostgreSQL)', () => {
  let postgres: StartedTestContainer | null = null
  let orm: TestOrm | null = null

  function rootEm(): EntityManager {
    if (!orm) throw new Error('[internal] ORM is not started')
    return orm.em.fork()
  }

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({ POSTGRES_DB: DATABASE_NAME, POSTGRES_USER: DATABASE_USER, POSTGRES_PASSWORD: DATABASE_PASSWORD })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()
    orm = await MikroORM.init<PostgreSqlDriver, EntityManager<PostgreSqlDriver>>({
      driver: PostgreSqlDriver,
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: DATABASE_NAME,
      user: DATABASE_USER,
      password: DATABASE_PASSWORD,
      entities: [
        ...(Object.values(entities).filter((value) => typeof value === 'function') as never[]),
        Message as never,
        MessageExternalParticipant as never,
      ],
      debug: false,
      pool: { min: 0, max: 8 },
    })
    await orm.schema.create()
  }, 180_000)

  afterAll(async () => {
    await orm?.close(true)
    await postgres?.stop()
  })

  afterEach(() => {
    mockFindOneHook.afterRead = null
    jest.mocked(emitCommunicationChannelsEvent).mockClear()
  })

  // Holds each recovery after its read of the stored copy until both
  // recoveries arrive or the wait times out. Without the row locks both reach it
  // and continue together on the same unclaimed state; with them the second one
  // is still blocked in PostgreSQL, so the first one times out and commits alone.
  function holdLockedReadsTogether(entity: unknown, timeoutMs = 750) {
    let arrived = 0
    let releaseAll: () => void = () => undefined
    const allArrived = new Promise<void>((resolve) => {
      releaseAll = resolve
    })
    mockFindOneHook.afterRead = async (readEntity) => {
      if (readEntity !== entity) return
      arrived += 1
      if (arrived >= 2) releaseAll()
      await Promise.race([allArrived, new Promise((resolve) => setTimeout(resolve, timeoutMs))])
    }
  }

  async function seedStoredProviderCopy(messageCount: number) {
    const em = rootEm()
    const tenantId = randomUUID()
    const organizationId = randomUUID()
    const channel = em.create(CommunicationChannel, {
      providerKey: 'echo_chat',
      channelType: 'chat',
      displayName: 'Team chat',
      userId: null,
      isActive: true,
      tenantId,
      organizationId,
    } as never)
    await em.flush()
    const conversation = em.create(ExternalConversation, {
      channelId: channel.id,
      externalConversationId: 'room-1',
      tenantId,
      organizationId,
    } as never)
    await em.flush()
    const threadId = randomUUID()
    em.create(ChannelThreadMapping, {
      externalConversationId: conversation.id,
      messageThreadId: threadId,
      channelId: channel.id,
      providerKey: 'echo_chat',
      externalThreadRef: 'room-1',
      tenantId,
      organizationId,
    } as never)
    const storedCopy = em.create(ExternalMessage, {
      channelId: channel.id,
      conversationId: conversation.id,
      externalMessageId: PROVIDER_MESSAGE_ID,
      direction: 'inbound',
      senderIdentifier: 'bot',
      providerTimestamp: new Date(),
      tenantId,
      organizationId,
    } as never)
    const deliveries = Array.from({ length: messageCount }, (_, index) => {
      const message = em.create(Message, {
        id: randomUUID(),
        senderUserId: randomUUID(),
        subject: 'Status',
        body: `Deploy ${index} is done`,
        threadId,
        sourceEntityType: EXTERNAL_CONVERSATION_SOURCE_ENTITY_TYPE,
        sourceEntityId: conversation.id,
        tenantId,
        organizationId,
      } as never)
      const link = em.create(MessageChannelLink, {
        messageId: message.id,
        externalConversationId: conversation.id,
        providerKey: 'echo_chat',
        channelType: 'chat',
        direction: 'outbound',
        deliveryStatus: 'pending',
        tenantId,
        organizationId,
      } as never)
      return { message, link }
    })
    await em.flush()
    const scope = { tenantId, organizationId }
    const retryPersistence = ({ message, link }: (typeof deliveries)[number]) =>
      retryAcceptedDelivery({ scope, channelId: channel.id, messageId: message.id, channelLinkId: link.id })
    return { channel, storedCopy, deliveries, retryPersistence, tenantId }
  }

  function retryAcceptedDelivery({
    scope,
    channelId,
    messageId,
    channelLinkId,
  }: {
    scope: { tenantId: string; organizationId: string | null }
    channelId: string
    messageId: string
    channelLinkId: string
  }) {
    const root = rootEm()
    return deliverOutboundMessageCommand.execute(
      {
        messageId,
        scope,
        acceptedDelivery: {
          messageId,
          channelLinkId,
          channelId,
          status: 'sent',
          externalMessageId: PROVIDER_MESSAGE_ID,
          messageIdHeader: PROVIDER_MESSAGE_ID,
          providerTimestamp: new Date().toISOString(),
        },
      } as never,
      {
        auth: null,
        systemActor: true,
        organizationScope: null,
        selectedOrganizationId: scope.organizationId,
        organizationIds: scope.organizationId ? [scope.organizationId] : null,
        container: {
          resolve: (name: string) => {
            if (name === 'em') return root
            throw new Error(`[internal] unexpected resolve ${name}`)
          },
        },
      } as never,
    )
  }

  function emOnlyCtx(organizationId: string | null) {
    const root = rootEm()
    return {
      auth: null,
      organizationScope: null,
      selectedOrganizationId: organizationId,
      organizationIds: organizationId ? [organizationId] : null,
      container: {
        resolve: (name: string) => {
          if (name === 'em') return root
          throw new Error(`[internal] unexpected resolve ${name}`)
        },
      },
    }
  }

  function sentEvents() {
    return jest
      .mocked(emitCommunicationChannelsEvent)
      .mock.calls.filter(([eventId]) => eventId === 'communication_channels.message.sent')
  }

  it('lets only one of two overlapping recoveries of the same message record the delivery and emit it', async () => {
    const { storedCopy, deliveries, retryPersistence } = await seedStoredProviderCopy(1)
    holdLockedReadsTogether(ExternalMessage)

    const results = await Promise.all([retryPersistence(deliveries[0]), retryPersistence(deliveries[0])])

    const [delivery] = deliveries
    expect(results.map((result) => result.status).sort()).toEqual(['already_delivered', 'delivered'])
    expect(results.find((result) => result.status === 'delivered')).toMatchObject({ externalMessageId: storedCopy.id })
    expect(sentEvents()).toHaveLength(1)
    const link = await rootEm().findOneOrFail(MessageChannelLink, { id: delivery.link.id })
    expect(link.deliveryStatus).toBe('sent')
    expect(link.externalMessageId).toBe(storedCopy.id)
  }, 60_000)

  it('lets only one of two messages that received the same provider id claim the stored copy', async () => {
    const { storedCopy, deliveries, retryPersistence, tenantId } = await seedStoredProviderCopy(2)
    holdLockedReadsTogether(ExternalMessage)

    const settled = await Promise.allSettled(deliveries.map((delivery) => retryPersistence(delivery)))

    const delivered = settled.filter((outcome) => outcome.status === 'fulfilled')
    const refused = settled.filter((outcome) => outcome.status === 'rejected')
    expect(delivered).toHaveLength(1)
    expect(refused).toHaveLength(1)
    expect((refused[0] as PromiseRejectedResult).reason).toBeInstanceOf(AcceptedOutboundPersistenceError)
    expect(sentEvents()).toHaveLength(1)
    const claims = await rootEm().find(MessageChannelLink, {
      externalMessageId: storedCopy.id,
      direction: 'outbound',
      tenantId,
    })
    expect(claims).toHaveLength(1)
  }, 60_000)

  it('keeps another organization on a tenant-wide channel away from the delivery recorded on its provider copy', async () => {
    // The recovery looks the stored copy up without an organization filter. The
    // shipped ingest paths stamp the channel's own organization, so a copy under
    // another organization of the tenant is seeded directly: a guard that nothing
    // the other organization owns changes or reaches the sent message.
    const em = rootEm()
    const tenantId = randomUUID()
    const otherOrganizationId = randomUUID()
    const channel = em.create(CommunicationChannel, {
      providerKey: 'echo_chat',
      channelType: 'chat',
      displayName: 'Shared chat',
      userId: null,
      isActive: true,
      tenantId,
      organizationId: null,
    } as never)
    await em.flush()
    const conversation = em.create(ExternalConversation, {
      channelId: channel.id,
      externalConversationId: 'room-1',
      tenantId,
      organizationId: null,
    } as never)
    await em.flush()
    const threadId = randomUUID()
    em.create(ChannelThreadMapping, {
      externalConversationId: conversation.id,
      messageThreadId: threadId,
      channelId: channel.id,
      providerKey: 'echo_chat',
      externalThreadRef: 'room-1',
      tenantId,
      organizationId: null,
    } as never)
    const linkFields = {
      externalConversationId: conversation.id,
      providerKey: 'echo_chat',
      channelType: 'chat',
      tenantId,
    }
    const createMessage = (organizationId: string | null, messageThreadId: string, body: string) =>
      em.create(Message, {
        id: randomUUID(),
        senderUserId: randomUUID(),
        subject: 'Status',
        body,
        threadId: messageThreadId,
        sourceEntityType: EXTERNAL_CONVERSATION_SOURCE_ENTITY_TYPE,
        sourceEntityId: conversation.id,
        tenantId,
        organizationId,
      } as never)
    const sent = createMessage(null, threadId, 'Deploy is done')
    const sentLink = em.create(MessageChannelLink, {
      ...linkFields,
      messageId: sent.id,
      direction: 'outbound',
      deliveryStatus: 'pending',
      organizationId: null,
    } as never)
    const otherOrgCopy = em.create(ExternalMessage, {
      id: randomUUID(),
      channelId: channel.id,
      conversationId: conversation.id,
      externalMessageId: PROVIDER_MESSAGE_ID,
      direction: 'inbound',
      senderIdentifier: 'bot',
      providerTimestamp: new Date(),
      tenantId,
      organizationId: otherOrganizationId,
    } as never)
    const otherOrgThreadId = randomUUID()
    const otherOrgReceived = createMessage(otherOrganizationId, otherOrgThreadId, 'Deploy is done')
    const otherOrgInboundLink = em.create(MessageChannelLink, {
      ...linkFields,
      messageId: otherOrgReceived.id,
      externalMessageId: otherOrgCopy.id,
      direction: 'inbound',
      deliveryStatus: 'received',
      organizationId: otherOrganizationId,
    } as never)
    const otherOrgPending = createMessage(otherOrganizationId, otherOrgThreadId, 'Still deploying')
    const otherOrgPendingLink = em.create(MessageChannelLink, {
      ...linkFields,
      messageId: otherOrgPending.id,
      direction: 'outbound',
      deliveryStatus: 'pending',
      organizationId: otherOrganizationId,
    } as never)
    await em.flush()

    const result = await retryAcceptedDelivery({
      scope: { tenantId, organizationId: null },
      channelId: channel.id,
      messageId: sent.id,
      channelLinkId: sentLink.id,
    })

    expect(result).toMatchObject({ status: 'delivered', messageId: sent.id, externalMessageId: otherOrgCopy.id })
    expect(sentEvents()).toHaveLength(1)
    const check = rootEm()
    const storedSentLink = await check.findOneOrFail(MessageChannelLink, { id: sentLink.id })
    expect(storedSentLink).toMatchObject({ deliveryStatus: 'sent', externalMessageId: otherOrgCopy.id, organizationId: null })
    const storedInboundLink = await check.findOneOrFail(MessageChannelLink, { id: otherOrgInboundLink.id })
    expect(storedInboundLink).toMatchObject({
      messageId: otherOrgReceived.id,
      direction: 'inbound',
      deliveryStatus: 'received',
      externalMessageId: otherOrgCopy.id,
      organizationId: otherOrganizationId,
    })
    const storedPendingLink = await check.findOneOrFail(MessageChannelLink, { id: otherOrgPendingLink.id })
    expect(storedPendingLink.deliveryStatus).toBe('pending')
    expect(storedPendingLink.externalMessageId ?? null).toBeNull()
    const storedCopy = await check.findOneOrFail(ExternalMessage, { id: otherOrgCopy.id })
    expect(storedCopy).toMatchObject({ direction: 'inbound', organizationId: otherOrganizationId })
    expect(await check.count(ExternalMessage, { channelId: channel.id })).toBe(1)

    const otherOrgReaction = await processInboundReactionCommand.execute(
      {
        channelId: channel.id,
        providerKey: 'echo_chat',
        channelType: 'chat',
        scope: { tenantId, organizationId: otherOrganizationId },
        event: { externalMessageId: PROVIDER_MESSAGE_ID, emoji: '👍', userIdentifier: 'U-1', action: 'added' },
      } as never,
      emOnlyCtx(otherOrganizationId) as never,
    )
    expect(otherOrgReaction).toMatchObject({ status: 'added', messageId: otherOrgReceived.id })

    const replyRef = (parentMessageId: string, organizationId: string | null) =>
      resolveOutboundReplyExternalId(rootEm(), {
        parentMessageId,
        externalConversationId: conversation.id,
        capabilities: { threading: true },
        scope: { tenantId, organizationId },
      })
    expect(await replyRef(otherOrgReceived.id, otherOrganizationId)).toBe(PROVIDER_MESSAGE_ID)
    expect(await replyRef(sent.id, null)).toBeNull()
    expect(await replyRef(sent.id, otherOrganizationId)).toBeNull()
  }, 60_000)

  it('does not record a delivery on a provider copy that another tenant stored under the same channel key', async () => {
    const { storedCopy, deliveries, retryPersistence } = await seedStoredProviderCopy(1)
    const foreignTenantId = randomUUID()
    await rootEm().nativeUpdate(ExternalMessage, { id: storedCopy.id }, { tenantId: foreignTenantId })

    await expect(retryPersistence(deliveries[0])).rejects.toBeInstanceOf(AcceptedOutboundPersistenceError)

    expect(sentEvents()).toHaveLength(0)
    const check = rootEm()
    const link = await check.findOneOrFail(MessageChannelLink, { id: deliveries[0].link.id })
    expect(link.deliveryStatus).toBe('pending')
    expect(link.externalMessageId ?? null).toBeNull()
    const foreignCopy = await check.findOneOrFail(ExternalMessage, { id: storedCopy.id })
    expect(foreignCopy).toMatchObject({ tenantId: foreignTenantId, direction: 'inbound' })
    expect(await check.count(MessageChannelLink, { externalMessageId: storedCopy.id })).toBe(0)
  }, 60_000)

  it('records the delivery on the stored provider copy, never sends twice, and routes reactions to the sent message', async () => {
    // A channel adapter whose inbound feed also returns the messages it sent,
    // under the same provider id (chat platforms whose event stream includes the
    // bot's own messages). The feed is ingested while the send is in flight, so
    // the provider copy takes (channelId, externalMessageId) before the delivery's
    // success flush does.
    const em = rootEm()
    const tenantId = randomUUID()
    const organizationId = randomUUID()
    const channel = em.create(CommunicationChannel, {
      providerKey: 'echo_chat',
      channelType: 'chat',
      displayName: 'Team chat',
      userId: null,
      isActive: true,
      tenantId,
      organizationId,
    } as never)
    await em.flush()
    const conversation = em.create(ExternalConversation, {
      channelId: channel.id,
      externalConversationId: 'room-1',
      tenantId,
      organizationId,
    } as never)
    await em.flush()
    const threadId = randomUUID()
    const message = em.create(Message, {
      senderUserId: randomUUID(),
      subject: 'Status',
      body: 'Deploy is done',
      threadId,
      sourceEntityType: EXTERNAL_CONVERSATION_SOURCE_ENTITY_TYPE,
      sourceEntityId: conversation.id,
      tenantId,
      organizationId,
    } as never)
    em.create(ChannelThreadMapping, {
      externalConversationId: conversation.id,
      messageThreadId: threadId,
      channelId: channel.id,
      providerKey: 'echo_chat',
      externalThreadRef: 'room-1',
      tenantId,
      organizationId,
    } as never)
    await em.flush()

    const scope = { tenantId, organizationId }
    const composeBus = {
      execute: jest.fn(async () => ({ result: { id: randomUUID(), threadId } })),
    }
    let feedIngested = false
    const sendMessage = jest.fn(async () => {
      if (!feedIngested) {
        feedIngested = true
        await ingestInboundMessageCommand.execute(
          {
            channelId: channel.id,
            providerKey: 'echo_chat',
            channelType: 'chat',
            scope,
            message: {
              externalMessageId: PROVIDER_MESSAGE_ID,
              externalConversationId: 'room-1',
              senderIdentifier: 'bot',
              body: 'Deploy is done',
              bodyFormat: 'text',
              timestamp: new Date(),
              channelPayload: {},
              channelContentType: 'text/plain',
              channelMetadata: {},
            },
          } as never,
          ctxFor(composeBus) as never,
        )
      }
      return { externalMessageId: PROVIDER_MESSAGE_ID, status: 'sent' as const, metadata: {} }
    })
    const adapter = {
      providerKey: 'echo_chat',
      channelType: 'chat',
      capabilities: {},
      convertOutbound: jest.fn(async ({ body }: { body: string }) => ({ content: { text: body }, metadata: {} })),
      sendMessage,
    }

    function ctxFor(commandBus: unknown) {
      const root = rootEm()
      return {
        auth: null,
        organizationScope: null,
        selectedOrganizationId: organizationId,
        organizationIds: [organizationId],
        container: {
          resolve: (name: string) => {
            if (name === 'em') return root
            if (name === 'channelAdapterRegistry') return { get: () => adapter }
            if (name === 'commandBus') return commandBus
            throw new Error(`[internal] unexpected resolve ${name}`)
          },
        },
      }
    }

    const first = await deliverOutboundMessageCommand.execute(
      { messageId: message.id, scope } as never,
      ctxFor(composeBus) as never,
    )
    const replay = await deliverOutboundMessageCommand.execute(
      { messageId: message.id, scope } as never,
      ctxFor(composeBus) as never,
    )

    const check = rootEm()
    const storedRows = await check.find(ExternalMessage, { channelId: channel.id })
    expect(storedRows).toHaveLength(1)
    const [storedCopy] = storedRows
    expect(storedCopy.externalMessageId).toBe(PROVIDER_MESSAGE_ID)
    const outboundLink = await check.findOneOrFail(MessageChannelLink, { messageId: message.id, tenantId })

    expect(sendMessage).toHaveBeenCalledTimes(1)
    expect(first).toEqual({
      status: 'delivered',
      messageId: message.id,
      channelLinkId: outboundLink.id,
      externalMessageId: storedCopy.id,
      providerKey: 'echo_chat',
    })
    expect(replay).toEqual({ status: 'already_delivered', messageId: message.id, channelLinkId: outboundLink.id })
    expect(outboundLink.deliveryStatus).toBe('sent')
    expect(outboundLink.externalMessageId).toBe(storedCopy.id)
    expect(outboundLink.channelMetadata).toMatchObject({ externalMessageId: PROVIDER_MESSAGE_ID })

    const linksOnStoredCopy = await check.find(MessageChannelLink, { externalMessageId: storedCopy.id, tenantId })
    expect(linksOnStoredCopy.map((link) => link.direction).sort()).toEqual(['inbound', 'outbound'])

    const reaction = await processInboundReactionCommand.execute(
      {
        channelId: channel.id,
        providerKey: 'echo_chat',
        channelType: 'chat',
        scope,
        event: { externalMessageId: PROVIDER_MESSAGE_ID, emoji: '👍', userIdentifier: 'U-1', action: 'added' },
      } as never,
      ctxFor(composeBus) as never,
    )
    expect(reaction).toMatchObject({ status: 'added', messageId: message.id })
  }, 60_000)

  it('sends once on concurrent redelivery and dedups Gmail SENT copy during and after failed read-back (#9077)', async () => {
    const em = rootEm()
    const tenantId = randomUUID()
    const organizationId = randomUUID()
    const channel = em.create(CommunicationChannel, {
      providerKey: 'gmail',
      channelType: 'email',
      externalIdentifier: 'alice@gmail.com',
      displayName: 'Alice Gmail',
      userId: randomUUID(),
      isActive: true,
      tenantId,
      organizationId,
    } as never)
    await em.flush()
    const threadId = randomUUID()
    const placeholderRef = `outbound:${threadId}`
    const conversation = em.create(ExternalConversation, {
      channelId: channel.id,
      externalConversationId: placeholderRef,
      tenantId,
      organizationId,
    } as never)
    await em.flush()
    const message = em.create(Message, {
      senderUserId: channel.userId,
      subject: 'Proposal',
      body: 'Please find details attached',
      threadId,
      sourceEntityType: EXTERNAL_CONVERSATION_SOURCE_ENTITY_TYPE,
      sourceEntityId: conversation.id,
      tenantId,
      organizationId,
    } as never)
    await em.flush()
    em.create(ChannelThreadMapping, {
      externalConversationId: conversation.id,
      messageThreadId: threadId,
      channelId: channel.id,
      providerKey: 'gmail',
      externalThreadRef: placeholderRef,
      tenantId,
      organizationId,
    } as never)
    const link = em.create(MessageChannelLink, {
      messageId: message.id,
      externalConversationId: conversation.id,
      providerKey: 'gmail',
      channelType: 'email',
      direction: 'outbound',
      deliveryStatus: 'pending',
      channelMetadata: { to: ['bob@example.com'], subject: 'Proposal', inReplyTo: null },
      tenantId,
      organizationId,
    } as never)
    await em.flush()

    const scope = { tenantId, organizationId }
    const gmailThreadRef = 'gmail-thread:gm-9077'
    let releaseReadBack: () => void = () => undefined
    const readBackHeld = new Promise<void>((resolve) => {
      releaseReadBack = resolve
    })
    let sendStarted: () => void = () => undefined
    const firstInSend = new Promise<void>((resolve) => {
      sendStarted = resolve
    })
    const sendMessage = jest.fn(async () => {
      sendStarted()
      await readBackHeld
      return {
        status: 'sent' as const,
        externalMessageId: '<client-built@gmail.com>',
        conversationId: gmailThreadRef,
        metadata: { gmailMessageId: 'gm-msg-9077', providerMessageId: 'gm-msg-9077' },
      }
    })
    const adapter = {
      providerKey: 'gmail',
      channelType: 'email',
      capabilities: {},
      convertOutbound: jest.fn(async ({ body, channelMetadata }: { body: string; channelMetadata: Record<string, unknown> }) => ({
        content: { text: body },
        metadata: { ...channelMetadata, messageId: '<client-built@gmail.com>' },
      })),
      sendMessage,
    }
    const ctxFor = () => {
      const root = rootEm()
      return {
        auth: null,
        organizationScope: null,
        selectedOrganizationId: organizationId,
        organizationIds: [organizationId],
        container: {
          resolve: (name: string) => {
            if (name === 'em') return root
            if (name === 'channelAdapterRegistry') return { get: () => adapter }
            if (name === 'commandBus') return { execute: jest.fn(async () => ({ result: { id: randomUUID(), threadId } })) }
            throw new Error(`[internal] unexpected resolve ${name}`)
          },
        },
      } as never
    }

    const delivery1 = deliverOutboundMessageCommand.execute({ messageId: message.id, scope } as never, ctxFor())
    await firstInSend

    // Concurrent redelivery while delivery 1 is still inside the read-back window.
    const delivery2 = await deliverOutboundMessageCommand.execute({ messageId: message.id, scope } as never, ctxFor())
    expect(delivery2).toEqual({ status: 'already_delivered', messageId: message.id, channelLinkId: link.id })
    expect(sendMessage).toHaveBeenCalledTimes(1)

    // Poll lands during the read-back window and sees Gmail's SENT copy.
    jest.mocked(matchThread).mockResolvedValueOnce({
      messageThreadId: threadId,
      matchedBy: 'token-references',
      confidence: 'high',
    })
    const pollDuringReadBack = await ingestInboundMessageCommand.execute(
      {
        channelId: channel.id,
        providerKey: 'gmail',
        channelType: 'email',
        scope,
        message: {
          externalMessageId: 'gmail-minted@mail.gmail.com',
          externalConversationId: gmailThreadRef,
          senderIdentifier: 'alice@gmail.com',
          subject: 'Proposal',
          body: 'Please find details attached',
          bodyFormat: 'text',
          timestamp: new Date(),
          channelPayload: { to: [{ address: 'bob@example.com' }] },
          channelContentType: 'email/mime',
          channelMetadata: {
            messageId: 'gmail-minted@mail.gmail.com',
            providerMessageId: 'gm-msg-9077',
            isSentCopy: true,
          },
        },
      } as never,
      ctxFor(),
    )
    expect(pollDuringReadBack).toMatchObject({
      status: 'duplicate',
      conversationId: conversation.id,
      channelLinkId: link.id,
      existingDirection: 'outbound',
    })

    // Delivery 1 finishes after failed read-back (no Gmail Message-ID, only providerMessageId).
    releaseReadBack()
    const delivery1Result = await delivery1
    expect(delivery1Result).toMatchObject({ status: 'delivered', channelLinkId: link.id })

    // Next poll after failed read-back still dedups via providerMessageId.
    const pollAfterFailedReadBack = await ingestInboundMessageCommand.execute(
      {
        channelId: channel.id,
        providerKey: 'gmail',
        channelType: 'email',
        scope,
        message: {
          externalMessageId: 'gmail-minted@mail.gmail.com',
          externalConversationId: gmailThreadRef,
          senderIdentifier: 'alice@gmail.com',
          subject: 'Proposal',
          body: 'Please find details attached',
          bodyFormat: 'text',
          timestamp: new Date(),
          channelPayload: { to: [{ address: 'bob@example.com' }] },
          channelContentType: 'email/mime',
          channelMetadata: {
            messageId: 'gmail-minted@mail.gmail.com',
            providerMessageId: 'gm-msg-9077',
            isSentCopy: true,
          },
        },
      } as never,
      ctxFor(),
    )
    expect(pollAfterFailedReadBack).toMatchObject({
      status: 'duplicate',
      conversationId: conversation.id,
      channelLinkId: link.id,
      existingDirection: 'outbound',
    })

    const check = rootEm()
    const storedConvs = await check.find(ExternalConversation, { channelId: channel.id })
    expect(storedConvs).toHaveLength(1)
    expect(storedConvs[0].externalConversationId).toBe(gmailThreadRef)
    const storedMsgs = await check.find(ExternalMessage, { channelId: channel.id })
    expect(storedMsgs).toHaveLength(1)
    const storedLink = await check.findOneOrFail(MessageChannelLink, { id: link.id })
    expect(storedLink.deliveryStatus).toBe('sent')
    expect(storedLink.channelMetadata).toMatchObject({
      messageId: 'client-built@gmail.com',
      providerMessageId: 'gm-msg-9077',
    })
    expect(storedLink.channelMetadata).not.toHaveProperty('deliveryClaimToken')
    expect(storedLink.channelMetadata).not.toHaveProperty('deliveryClaimExpiresAt')
  }, 60_000)
})
