/** @jest-environment node */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { MikroORM } from '@mikro-orm/core'
import { PostgreSqlDriver, type EntityManager } from '@mikro-orm/postgresql'
import { createQueue, type Queue, type QueuedJob } from '@open-mercato/queue'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import type { StartedTestContainer } from 'testcontainers'
import * as entities from '../../data/entities'
import { Message, MessageExternalParticipant } from '../../../messages/data/entities'
import { EXTERNAL_CONVERSATION_SOURCE_ENTITY_TYPE } from '../../../messages/lib/messageSourceEntityTypes'
import deliverOutboundMessageCommand, {
  type DeliverOutboundMessageInput,
} from '../../commands/deliver-outbound-message'
import { emitCommunicationChannelsEvent } from '../../events'
import handleOutboundDelivery, { type OutboundDeliveryPayload } from '../outbound-delivery'

let activeQueue: Queue<Record<string, unknown>> | null = null

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(
    async (em: EntityManager, entity: unknown, where: Record<string, unknown>, options?: Record<string, unknown>) =>
      em.find(entity as never, where as never, options as never),
  ),
  findOneWithDecryption: jest.fn(
    async (em: EntityManager, entity: unknown, where: Record<string, unknown>, options?: Record<string, unknown>) =>
      em.findOne(entity as never, where as never, options as never),
  ),
}))

jest.mock('../../events', () => ({
  emitCommunicationChannelsEvent: jest.fn(async () => undefined),
}))

jest.mock('../../lib/thread-token', () => ({
  getOrCreateThreadToken: jest.fn(async () => ({ token: null })),
}))

jest.mock('../../lib/queue', () => ({
  COMMUNICATION_CHANNELS_QUEUES: {
    outbound: 'communication-channels-outbound',
    draftOutbound: 'communication-channels-draft-outbound',
  },
  getCommunicationChannelsQueue: () => {
    if (!activeQueue) throw new Error('[internal] Test outbound queue not initialized')
    return activeQueue
  },
}))

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const {
  ChannelThreadMapping,
  CommunicationChannel,
  ExternalConversation,
  ExternalMessage,
  MessageChannelLink,
} = entities

type TestOrm = MikroORM<PostgreSqlDriver, EntityManager<PostgreSqlDriver>>

describeWithPostgres('outbound-delivery worker timeout, retry, and late provider settlement (real PostgreSQL + local queue)', () => {
  let postgres: StartedTestContainer | null = null
  let orm: TestOrm | null = null
  let queueDir: string | null = null
  const originalTimeoutEnv = process.env.OM_CHANNEL_SEND_TIMEOUT_MS

  function rootEm(): EntityManager {
    if (!orm) throw new Error('[internal] ORM is not started')
    return orm.em.fork()
  }

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    class LocalLoopbackPostgres extends GenericContainer {
      protected override async beforeContainerCreated(): Promise<void> {
        this.hostConfig.PortBindings = {
          '5432/tcp': [{ HostIp: '127.0.0.1', HostPort: '0' }],
        }
      }
    }
    const dbName = 'outbound_timeout_test'
    const dbPassword = randomUUID()
    postgres = await new LocalLoopbackPostgres('postgres:16')
      .withEnvironment({ POSTGRES_DB: dbName, POSTGRES_PASSWORD: dbPassword })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()
    orm = await MikroORM.init<PostgreSqlDriver, EntityManager<PostgreSqlDriver>>({
      driver: PostgreSqlDriver,
      host: '127.0.0.1',
      port: postgres.getMappedPort(5432),
      dbName,
      user: 'postgres',
      password: dbPassword,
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
    if (originalTimeoutEnv === undefined) {
      delete process.env.OM_CHANNEL_SEND_TIMEOUT_MS
    } else {
      process.env.OM_CHANNEL_SEND_TIMEOUT_MS = originalTimeoutEnv
    }
    await activeQueue?.close().catch(() => undefined)
    activeQueue = null
    if (queueDir) {
      fs.rmSync(queueDir, { recursive: true, force: true })
      queueDir = null
    }
    await orm?.close(true)
    await postgres?.stop()
  })

  beforeEach(() => {
    process.env.OM_CHANNEL_SEND_TIMEOUT_MS = '5000'
    jest.mocked(emitCommunicationChannelsEvent).mockClear()
    if (queueDir) fs.rmSync(queueDir, { recursive: true, force: true })
    queueDir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-outbound-timeout-q-'))
    activeQueue = createQueue<Record<string, unknown>>('communication-channels-outbound', 'local', {
      baseDir: queueDir,
      concurrency: 1,
    })
  })

  afterEach(async () => {
    await activeQueue?.close().catch(() => undefined)
    activeQueue = null
    if (queueDir) {
      fs.rmSync(queueDir, { recursive: true, force: true })
      queueDir = null
    }
  })

  async function seedOutboundFixture() {
    const em = rootEm()
    const tenantId = randomUUID()
    const organizationId = randomUUID()
    const channel = em.create(CommunicationChannel, {
      providerKey: 'ses',
      channelType: 'email',
      displayName: 'Transactional SES',
      userId: null,
      isActive: true,
      tenantId,
      organizationId,
    } as never)
    await em.flush()

    const conversation = em.create(ExternalConversation, {
      channelId: channel.id,
      externalConversationId: `thread-${randomUUID()}`,
      tenantId,
      organizationId,
    } as never)
    await em.flush()

    const threadId = randomUUID()
    em.create(ChannelThreadMapping, {
      externalConversationId: conversation.id,
      messageThreadId: threadId,
      channelId: channel.id,
      providerKey: 'ses',
      externalThreadRef: conversation.externalConversationId,
      tenantId,
      organizationId,
    } as never)

    const message = em.create(Message, {
      id: randomUUID(),
      senderUserId: randomUUID(),
      subject: 'Order update',
      body: 'Your order is ready',
      threadId,
      sourceEntityType: EXTERNAL_CONVERSATION_SOURCE_ENTITY_TYPE,
      sourceEntityId: conversation.id,
      tenantId,
      organizationId,
    } as never)

    const link = em.create(MessageChannelLink, {
      messageId: message.id,
      externalConversationId: conversation.id,
      providerKey: 'ses',
      channelType: 'email',
      direction: 'outbound',
      deliveryStatus: 'pending',
      tenantId,
      organizationId,
    } as never)

    await em.flush()
    return {
      scope: { tenantId, organizationId },
      channel,
      conversation,
      message,
      link,
    }
  }

  function makeWorkerCtx(sendMessage: jest.Mock) {
    const resolve = <T,>(name: string): T => {
      if (name === 'em') return rootEm() as T
      if (name === 'channelAdapterRegistry') {
        return {
          get: () => ({
            providerKey: 'ses',
            capabilities: {},
            convertOutbound: async () => ({
              content: { subject: 'Order update', body: 'Your order is ready' },
              metadata: { to: ['buyer@example.com'] },
            }),
            sendMessage,
          }),
        } as T
      }
      if (name === 'commandBus') {
        return {
          execute: async (_id: string, options: { input: DeliverOutboundMessageInput; ctx: CommandRuntimeContext }) => ({
            result: await deliverOutboundMessageCommand.execute(options.input, options.ctx),
          }),
        } as T
      }
      throw new Error(`[internal] Unexpected DI resolve: ${name}`)
    }
    const registered = new Set(['em', 'channelAdapterRegistry', 'commandBus'])
    return {
      jobId: `job-${randomUUID()}`,
      queueName: 'communication-channels-outbound',
      attemptNumber: 1,
      resolve,
      container: {
        resolve,
        hasRegistration: (name: string) => registered.has(name),
      } as unknown as CommandRuntimeContext['container'],
    }
  }

  async function runQueuedJobs(sendMessage: jest.Mock): Promise<OutboundDeliveryPayload[]> {
    const processed: OutboundDeliveryPayload[] = []
    await activeQueue!.process(async (job) => {
      const payload = job.payload as unknown as OutboundDeliveryPayload
      processed.push(payload)
      await handleOutboundDelivery(
        job as unknown as QueuedJob<OutboundDeliveryPayload>,
        makeWorkerCtx(sendMessage),
      )
    }, { limit: 1 })
    return processed
  }

  it.each(['resolve', 'reject'] as const)(
    'times out and aborts attempt 1, persists transient failure, retries to sent, and ignores late provider %s without duplicate receipt',
    async (lateOutcome) => {
      const fixture = await seedOutboundFixture()
      const unhandled: unknown[] = []
      const onUnhandled = (reason: unknown) => unhandled.push(reason)
      process.on('unhandledRejection', onUnhandled)

      let settleAttempt1: ((mode: 'resolve' | 'reject') => void) | null = null
      let capturedSignal: AbortSignal | undefined
      let callCount = 0

      const sendMessage = jest.fn((input: { signal?: AbortSignal }) => {
        callCount += 1
        if (callCount === 1) {
          capturedSignal = input.signal
          return new Promise((resolve, reject) => {
            settleAttempt1 = (mode) => {
              if (mode === 'resolve') {
                resolve({
                  externalMessageId: 'late-stale-provider-id',
                  conversationId: fixture.conversation.externalConversationId,
                  status: 'sent',
                })
              } else {
                reject(new Error('late provider network reset'))
              }
            }
          })
        }
        return Promise.resolve({
          externalMessageId: 'retry-committed-provider-id',
          conversationId: fixture.conversation.externalConversationId,
          status: 'sent',
        })
      })

      try {
        // Attempt 1 via real LocalQueue + real outbound-delivery worker + real PostgreSQL
        await activeQueue!.enqueue({ messageId: fixture.message.id, scope: fixture.scope, attempt: 1 })
        const attempt1Jobs = await runQueuedJobs(sendMessage)
        expect(attempt1Jobs).toHaveLength(1)
        expect(capturedSignal?.aborted).toBe(true)

        // Verify persisted PostgreSQL state after timeout
        const afterTimeoutEm = rootEm()
        const failedLink = await afterTimeoutEm.findOneOrFail(MessageChannelLink, { id: fixture.link.id })
        expect(failedLink.deliveryStatus).toBe('failed')
        expect(failedLink.channelMetadata).toMatchObject({
          lastError: expect.stringMatching(/timed out/i),
          transient: true,
        })
        expect(await afterTimeoutEm.count(ExternalMessage, { tenantId: fixture.scope.tenantId })).toBe(0)

        const mockEmit = jest.mocked(emitCommunicationChannelsEvent)
        expect(mockEmit).toHaveBeenCalledTimes(1)
        expect(mockEmit).toHaveBeenCalledWith(
          'communication_channels.message.delivery_failed',
          expect.objectContaining({
            messageId: fixture.message.id,
            channelLinkId: fixture.link.id,
            transient: true,
            error: expect.stringMatching(/timed out.*send_timeout/i),
          }),
          { persistent: true },
        )

        // Attempt 2: worker re-enqueued the retry job into LocalQueue with backoff delay — wait until due and process
        let attempt2Jobs: OutboundDeliveryPayload[] = []
        const deadline = Date.now() + 5_000
        while (attempt2Jobs.length === 0 && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 250))
          attempt2Jobs = await runQueuedJobs(sendMessage)
        }
        expect(attempt2Jobs).toHaveLength(1)
        expect(attempt2Jobs[0]).toMatchObject({
          messageId: fixture.message.id,
          scope: fixture.scope,
          attempt: 2,
        })

        const afterRetryEm = rootEm()
        const sentLink = await afterRetryEm.findOneOrFail(MessageChannelLink, { id: fixture.link.id })
        expect(sentLink.deliveryStatus).toBe('sent')
        const receiptsAfterRetry = await afterRetryEm.find(ExternalMessage, {
          tenantId: fixture.scope.tenantId,
          channelId: fixture.channel.id,
        })
        expect(receiptsAfterRetry).toHaveLength(1)
        expect(receiptsAfterRetry[0].externalMessageId).toBe('retry-committed-provider-id')
        expect(sentLink.externalMessageId).toBe(receiptsAfterRetry[0].id)
        expect(mockEmit).toHaveBeenCalledTimes(2)
        expect(mockEmit).toHaveBeenLastCalledWith(
          'communication_channels.message.sent',
          expect.objectContaining({
            messageId: fixture.message.id,
            externalMessageId: receiptsAfterRetry[0].id,
          }),
          { persistent: true },
        )

        // Settle attempt 1's hanging provider call LATE (resolve or reject)
        expect(settleAttempt1).not.toBeNull()
        settleAttempt1!(lateOutcome)
        await new Promise((resolve) => setTimeout(resolve, 100))

        // Verify no unhandled rejection, no duplicate receipt, no status regression, no extra events
        expect(unhandled).toEqual([])
        const finalEm = rootEm()
        const finalLink = await finalEm.findOneOrFail(MessageChannelLink, { id: fixture.link.id })
        expect(finalLink.deliveryStatus).toBe('sent')
        expect(finalLink.externalMessageId).toBe(receiptsAfterRetry[0].id)
        const finalReceipts = await finalEm.find(ExternalMessage, {
          tenantId: fixture.scope.tenantId,
          channelId: fixture.channel.id,
        })
        expect(finalReceipts).toHaveLength(1)
        expect(finalReceipts[0].externalMessageId).toBe('retry-committed-provider-id')
        expect(mockEmit).toHaveBeenCalledTimes(2)
      } finally {
        process.off('unhandledRejection', onUnhandled)
      }
    },
    30_000,
  )
})
