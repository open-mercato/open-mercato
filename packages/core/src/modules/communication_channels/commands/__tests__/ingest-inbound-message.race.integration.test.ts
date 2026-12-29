/** @jest-environment node */
import { randomUUID } from 'node:crypto'
import { MikroORM } from '@mikro-orm/core'
import { PostgreSqlDriver, type EntityManager } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import * as entities from '../../data/entities'
import ingestInboundMessageCommand, {
  type IngestInboundMessageInput,
  type IngestInboundMessageResult,
} from '../ingest-inbound-message'
import { emitCommunicationChannelsEvent } from '../../events'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(),
  findOneWithDecryption: jest.fn(
    async (em: EntityManager, entity: unknown, where: Record<string, unknown>, options?: Record<string, unknown>) =>
      em.findOne(entity as never, where as never, options as never),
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

const { ChannelThreadMapping, CommunicationChannel, ExternalConversation, ExternalMessage, MessageChannelLink } =
  entities

const mockEmit = emitCommunicationChannelsEvent as jest.MockedFunction<typeof emitCommunicationChannelsEvent>

const DATABASE_NAME = 'ingest_race_test'
const DATABASE_USER = 'ingest_race'
const DATABASE_PASSWORD = 'ingest_race'
const CASE_TIMEOUT_MS = 30_000
const CRM_SENDER_EMAIL = 'alice@example.com'

type TestOrm = MikroORM<PostgreSqlDriver, EntityManager<PostgreSqlDriver>>

type Deferred = { promise: Promise<void>; resolve: () => void }

type Seed = { tenantId: string; organizationId: string; channelId: string; conversationId: string; contactPersonId: string }

function createDeferred(): Deferred {
  let resolve: () => void = () => undefined
  const promise = new Promise<void>((resolveDeferred) => {
    resolve = resolveDeferred
  })
  return { promise, resolve }
}

/**
 * A compose stand-in that is idempotent on the inbound key, like
 * `messages.messages.compose`, and parks each call until the test releases it.
 * Parking happens after the ingest looked up the thread mapping, which is
 * exactly the window two jobs race through.
 */
function createParkedCompose(expectedCalls: number) {
  const composedByKey = new Map<string, string>()
  const reached = Array.from({ length: expectedCalls }, () => createDeferred())
  const release = Array.from({ length: expectedCalls }, () => createDeferred())
  let calls = 0
  const commandBus = {
    execute: jest.fn(async (_id: string, { input }: { input: { idempotencyKey: string } }) => {
      const slot = calls
      calls += 1
      reached[slot]?.resolve()
      await release[slot]?.promise
      const existing = composedByKey.get(input.idempotencyKey)
      if (existing) return { result: { id: existing, threadId: existing } }
      const id = randomUUID()
      composedByKey.set(input.idempotencyKey, id)
      return { result: { id, threadId: id } }
    }),
  }
  return { commandBus, composedByKey, reached, release }
}

describeWithPostgres('ingest_inbound races on real PostgreSQL (#11164)', () => {
  let postgres: StartedTestContainer | null = null
  let orm: TestOrm | null = null

  function rootEm(): EntityManager {
    if (!orm) throw new Error('[internal] ORM is not started')
    return orm.em.fork()
  }

  function commandCtx(commandBus: unknown, target: Seed) {
    const root = rootEm()
    return {
      auth: null,
      organizationScope: null,
      selectedOrganizationId: null,
      organizationIds: null,
      container: {
        resolve: (name: string) => {
          if (name === 'em') return root
          if (name === 'channelAdapterRegistry') return { get: () => ({ providerKey: 'gmail', capabilities: {} }) }
          if (name === 'commandBus') return commandBus
          if (name === 'inboundEmailContactLookup') {
            return async (address: string, scope: IngestInboundMessageInput['scope']) => {
              const matchesScope = scope.tenantId === target.tenantId && scope.organizationId === target.organizationId
              return matchesScope && address === CRM_SENDER_EMAIL ? target.contactPersonId : undefined
            }
          }
          throw new Error(`[internal] unexpected resolve ${name}`)
        },
      },
    } as never
  }

  async function seed(): Promise<Seed> {
    const em = rootEm()
    const tenantId = randomUUID()
    const organizationId = randomUUID()
    const channel = em.create(CommunicationChannel, {
      providerKey: 'gmail',
      channelType: 'email',
      displayName: 'Inbox',
      userId: null,
      tenantId,
      organizationId,
    } as never)
    await em.flush()
    const conversation = em.create(ExternalConversation, {
      channelId: channel.id,
      externalConversationId: 'gmail-thread-1',
      tenantId,
      organizationId,
    } as never)
    await em.flush()
    return { tenantId, organizationId, channelId: channel.id, conversationId: conversation.id, contactPersonId: randomUUID() }
  }

  function input(target: Seed, externalMessageId: string): IngestInboundMessageInput {
    return {
      channelId: target.channelId,
      providerKey: 'gmail',
      channelType: 'email',
      scope: { tenantId: target.tenantId, organizationId: target.organizationId },
      message: {
        externalMessageId,
        externalConversationId: 'gmail-thread-1',
        senderIdentifier: CRM_SENDER_EMAIL,
        subject: 'Quote',
        body: `Body of ${externalMessageId}`,
        bodyFormat: 'text',
        timestamp: new Date('2026-11-20T10:00:00.000Z'),
        channelPayload: {},
        channelContentType: 'email/mime',
        channelMetadata: {},
      },
    } as IngestInboundMessageInput
  }

  async function rows(target: Seed) {
    const em = rootEm()
    const mappings = await em.find(ChannelThreadMapping, { externalConversationId: target.conversationId })
    const messages = await em.find(ExternalMessage, { channelId: target.channelId })
    const links = await em.find(MessageChannelLink, { externalConversationId: target.conversationId })
    return { mappings, messages, links }
  }

  function receivedPayloads(): Array<Record<string, unknown>> {
    return mockEmit.mock.calls
      .filter(([eventId]) => eventId === 'communication_channels.message.received')
      .map(([, payload]) => payload as Record<string, unknown>)
  }

  async function raceTwo(
    target: Seed,
    firstId: string,
    secondId: string,
  ): Promise<{ first: IngestInboundMessageResult; second: IngestInboundMessageResult; composedByKey: Map<string, string> }> {
    const compose = createParkedCompose(2)
    const first = ingestInboundMessageCommand.execute(input(target, firstId) as never, commandCtx(compose.commandBus, target))
    await compose.reached[0].promise
    const second = ingestInboundMessageCommand.execute(input(target, secondId) as never, commandCtx(compose.commandBus, target))
    await compose.reached[1].promise
    compose.release[0].resolve()
    const firstResult = await first
    compose.release[1].resolve()
    const secondResult = await second
    return { first: firstResult, second: secondResult, composedByKey: compose.composedByKey }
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
      entities: Object.values(entities).filter((value) => typeof value === 'function') as never,
      debug: false,
      pool: { min: 0, max: 8 },
    })
    await orm.schema.create()
  }, 180_000)

  afterAll(async () => {
    await orm?.close(true)
    await postgres?.stop()
  })

  beforeEach(() => {
    mockEmit.mockClear()
  })

  it('links the second message of a new conversation that lost the thread mapping race', async () => {
    const target = await seed()

    const { first, second, composedByKey } = await raceTwo(target, 'gmail-message-1', 'gmail-message-2')

    expect(first.status).toBe('created')
    expect(second.status).toBe('created')
    const { mappings, messages, links } = await rows(target)
    expect(mappings).toHaveLength(1)
    expect(second.threadMappingId).toBe(mappings[0].id)
    expect(messages.map((row) => row.externalMessageId).sort()).toEqual(['gmail-message-1', 'gmail-message-2'])
    const composedIds = [...composedByKey.values()]
    expect(composedIds).toHaveLength(2)
    expect(links.map((link) => link.messageId).sort()).toEqual([...composedIds].sort())
    const secondLink = links.find((link) => link.messageId === second.messageId)
    expect(secondLink?.id).toBe(second.channelLinkId)
    expect(secondLink?.externalMessageId).toBe(second.externalMessageId)
    const received = receivedPayloads()
    expect(received).toHaveLength(2)
    expect(received.map((payload) => payload.messageId).sort()).toEqual([...composedIds].sort())
  }, CASE_TIMEOUT_MS)

  it('returns the winner’s rows when the same message of a new conversation is ingested twice at once', async () => {
    const target = await seed()

    const { first, second } = await raceTwo(target, 'gmail-message-1', 'gmail-message-1')

    expect(first.status).toBe('created')
    expect(second).toEqual({
      status: 'duplicate',
      externalConversationId: target.conversationId,
      externalMessageId: 'gmail-message-1',
      messageId: first.messageId,
      channelLinkId: first.channelLinkId,
      conversationId: target.conversationId,
      existingDirection: 'inbound',
    })
    const { mappings, messages, links } = await rows(target)
    expect(mappings).toHaveLength(1)
    expect(messages).toHaveLength(1)
    expect(links).toHaveLength(1)
    expect(receivedPayloads()).toHaveLength(1)
  }, CASE_TIMEOUT_MS)
})
