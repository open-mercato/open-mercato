import {
  defineQueueDriver,
  type QueueDriverConsumer,
  type QueueDriverContext,
  type QueueDriverRuntime,
  type QueuePreparedRoute,
} from '@open-mercato/queue/driver'
import {
  closeKafkaClient,
  createKafkaAdmin,
  createKafkaProducer,
  kafkaError,
  selectAvailableAuth,
  withKafkaAbort,
  type Admin,
  type ClusterIdentityGuard,
  type Producer,
} from '@open-mercato/enterprise-kafka-kit'
import packageMetadata from '../package.json' with { type: 'json' }
import { startKafkaConsumer } from './consumer'
import { buildFreshPublishHeaders, extractEnvelopeMeta } from './headers'
import { redriveKafkaDeadLetters } from './redrive'
import {
  KAFKA_QUEUE_PACKAGE_NAME,
  prepareKafkaRoute,
  requireEnterpriseKafkaQueue,
  type KafkaQueueRouteSettings,
} from './settings'
import { readKafkaRouteStatus } from './status'

type ProducerSession = {
  producer: Producer<string, Buffer, string, string>
  guard: ClusterIdentityGuard
  verifiedTopic: boolean
}

type AdminSession = {
  admin: Admin
  guard: ClusterIdentityGuard
}

async function verifyRouteClusterOnInit(
  route: QueuePreparedRoute<KafkaQueueRouteSettings>,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<void> {
  const { settings } = route
  const context = { packageName: KAFKA_QUEUE_PACKAGE_NAME, queueName: settings.queueName }
  // Least-privilege support: web, worker, and operator pods share identical QUEUE_ROUTES but mount only their own principal's secrets.
  const initAuth = selectAvailableAuth(
    [settings.auth, settings.consumerAuth, settings.operatorAuth],
    process.env,
    context,
  )
  const { admin, guard } = await createKafkaAdmin({
    clientId: `om-kafka-init-${settings.queueName}`,
    brokers: settings.brokers,
    expectedClusterId: settings.expectedClusterId,
    tls: settings.tls,
    auth: initAuth,
    timeoutMs,
    packageName: KAFKA_QUEUE_PACKAGE_NAME,
    queueName: settings.queueName,
  })
  try {
    await guard.verify(signal, true)
  } finally {
    await closeKafkaClient(admin, AbortSignal.timeout(Math.min(timeoutMs, 3_000)), context)
  }
}

async function createDriver(
  context: QueueDriverContext<KafkaQueueRouteSettings>,
): Promise<QueueDriverRuntime<KafkaQueueRouteSettings>> {
  requireEnterpriseKafkaQueue()

  // Verify exact expectedClusterId on reachable bootstrap endpoints before resolving initialization.
  await Promise.all(
    Array.from(context.routes.values()).map((route) =>
      verifyRouteClusterOnInit(route, context.timeoutMs, context.signal),
    ),
  )

  const producers = new Map<string, Promise<ProducerSession>>()
  const admins = new Map<string, Promise<AdminSession>>()
  const consumers = new Set<QueueDriverConsumer>()
  let closed = false
  let closePromise: Promise<void> | undefined

  function assertOpen(queueName?: string): void {
    if (closed) {
      throw kafkaError('unavailable', { packageName: KAFKA_QUEUE_PACKAGE_NAME, queueName })
    }
  }

  async function getProducerSession(
    route: QueuePreparedRoute<KafkaQueueRouteSettings>,
    signal: AbortSignal,
  ): Promise<ProducerSession> {
    const { settings } = route
    const errCtx = { packageName: KAFKA_QUEUE_PACKAGE_NAME, queueName: settings.queueName }
    assertOpen(settings.queueName)

    const existing = producers.get(route.sourceIdentity)
    if (existing) {
      const session = await withKafkaAbort(signal, () => existing, {
        abortCode: 'timeout',
        errorCode: 'unavailable',
        context: errCtx,
      })
      if (!session.producer.closed && !session.guard.isPoisoned()) {
        await session.guard.verify(signal)
        return session
      }
      if (producers.get(route.sourceIdentity) === existing) {
        producers.delete(route.sourceIdentity)
      }
      await closeKafkaClient(session.producer, AbortSignal.timeout(Math.min(context.timeoutMs, 2_000)), errCtx, true)
      if (session.guard.isPoisoned()) {
        throw kafkaError('unavailable', errCtx)
      }
    }

    const pending = (async (): Promise<ProducerSession> => {
      const { producer, guard } = await createKafkaProducer({
        clientId: `om-kafka-producer-${settings.queueName}`,
        brokers: settings.brokers,
        expectedClusterId: settings.expectedClusterId,
        tls: settings.tls,
        auth: settings.auth,
        timeoutMs: context.timeoutMs,
        compression: settings.compression,
        packageName: KAFKA_QUEUE_PACKAGE_NAME,
        queueName: settings.queueName,
      })
      try {
        await guard.verify(signal, true)
        // Web producer least-privilege check: verify work topic metadata reachability only.
        const meta = await withKafkaAbort(
          signal,
          () => producer.metadata({ topics: [settings.topic], autocreateTopics: false, forceUpdate: true }),
          { abortCode: 'timeout', errorCode: 'unavailable', context: errCtx },
        )
        const topicMeta = meta.topics.get(settings.topic)
        if (!topicMeta || topicMeta.partitionsCount < 1) {
          throw kafkaError('unavailable', errCtx)
        }
        if (closed) {
          await closeKafkaClient(producer, AbortSignal.timeout(Math.min(context.timeoutMs, 2_000)), errCtx, true)
          throw kafkaError('unavailable', errCtx)
        }
        return { producer, guard, verifiedTopic: true }
      } catch (error) {
        await closeKafkaClient(producer, AbortSignal.timeout(Math.min(context.timeoutMs, 2_000)), errCtx, true)
        throw error
      }
    })()

    producers.set(route.sourceIdentity, pending)
    try {
      return await pending
    } catch (error) {
      if (producers.get(route.sourceIdentity) === pending) {
        producers.delete(route.sourceIdentity)
      }
      throw error
    }
  }

  async function getAdminSession(
    route: QueuePreparedRoute<KafkaQueueRouteSettings>,
    signal: AbortSignal,
  ): Promise<AdminSession> {
    const { settings } = route
    const errCtx = { packageName: KAFKA_QUEUE_PACKAGE_NAME, queueName: settings.queueName }
    assertOpen(settings.queueName)

    const existing = admins.get(route.sourceIdentity)
    if (existing) {
      const session = await withKafkaAbort(signal, () => existing, {
        abortCode: 'timeout',
        errorCode: 'unavailable',
        context: errCtx,
      })
      if (!session.admin.closed && !session.guard.isPoisoned()) {
        await session.guard.verify(signal)
        return session
      }
      if (admins.get(route.sourceIdentity) === existing) {
        admins.delete(route.sourceIdentity)
      }
      await closeKafkaClient(session.admin, AbortSignal.timeout(Math.min(context.timeoutMs, 2_000)), errCtx)
      if (session.guard.isPoisoned()) {
        throw kafkaError('unavailable', errCtx)
      }
    }

    const pending = (async (): Promise<AdminSession> => {
      const adminAuth = selectAvailableAuth(
        [settings.auth, settings.operatorAuth, settings.consumerAuth],
        process.env,
        errCtx,
      )
      const { admin, guard } = await createKafkaAdmin({
        clientId: `om-kafka-admin-${settings.queueName}`,
        brokers: settings.brokers,
        expectedClusterId: settings.expectedClusterId,
        tls: settings.tls,
        auth: adminAuth,
        timeoutMs: context.timeoutMs,
        packageName: KAFKA_QUEUE_PACKAGE_NAME,
        queueName: settings.queueName,
      })
      try {
        await guard.verify(signal, true)
        if (closed) {
          await closeKafkaClient(admin, AbortSignal.timeout(Math.min(context.timeoutMs, 2_000)), errCtx)
          throw kafkaError('unavailable', errCtx)
        }
        return { admin, guard }
      } catch (error) {
        await closeKafkaClient(admin, AbortSignal.timeout(Math.min(context.timeoutMs, 2_000)), errCtx)
        throw error
      }
    })()

    admins.set(route.sourceIdentity, pending)
    try {
      return await pending
    } catch (error) {
      if (admins.get(route.sourceIdentity) === pending) {
        admins.delete(route.sourceIdentity)
      }
      throw error
    }
  }

  return {
    async publish(route, encoded, { delayMs, signal }) {
      const errCtx = { packageName: KAFKA_QUEUE_PACKAGE_NAME, queueName: route.settings.queueName }
      if (delayMs !== 0) {
        throw kafkaError('unsupported_delay', errCtx)
      }
      const valueBytes = Buffer.from(encoded, 'utf8')
      if (valueBytes.length > route.settings.maxPayloadBytes) {
        throw kafkaError('payload_too_large', errCtx)
      }
      assertOpen(route.settings.queueName)
      const session = await getProducerSession(route, signal)
      assertOpen(route.settings.queueName)

      const meta = extractEnvelopeMeta(encoded, route.settings.partitionKey)
      const headers = buildFreshPublishHeaders(route.settings.queueName, meta)

      await withKafkaAbort(
        signal,
        () =>
          session.producer.send({
            messages: [
              {
                topic: route.settings.topic,
                key: meta.partitionKey || undefined,
                value: valueBytes,
                headers,
              },
            ],
          }),
        { abortCode: 'publish_uncertain', errorCode: 'publish_uncertain', context: errCtx },
      )
    },

    async startConsumer(route, options) {
      assertOpen(route.settings.queueName)
      const consumer = await startKafkaConsumer({
        ...options,
        settings: route.settings,
        timeoutMs: context.timeoutMs,
      })
      if (closed) {
        await consumer.close({ signal: AbortSignal.timeout(context.timeoutMs) }).catch(() => undefined)
        throw kafkaError('unavailable', {
          packageName: KAFKA_QUEUE_PACKAGE_NAME,
          queueName: route.settings.queueName,
        })
      }
      consumers.add(consumer)
      void consumer.stopped.then(() => consumers.delete(consumer), () => consumers.delete(consumer))
      return consumer
    },

    async status(route, { signal }) {
      assertOpen(route.settings.queueName)
      const session = await getAdminSession(route, signal)
      return readKafkaRouteStatus(session.admin, session.guard, route.settings, signal)
    },

    async redrive(route, { signal, limit, isRecoverable }) {
      assertOpen(route.settings.queueName)
      return redriveKafkaDeadLetters({
        settings: route.settings,
        timeoutMs: context.timeoutMs,
        signal,
        limit,
        isRecoverable,
      })
    },

    close({ signal }) {
      closePromise ??= (async () => {
        closed = true
        const activeConsumers = Array.from(consumers)
        const activeProducers = Array.from(producers.values())
        const activeAdmins = Array.from(admins.values())
        producers.clear()
        admins.clear()

        const errCtx = { packageName: KAFKA_QUEUE_PACKAGE_NAME }
        const results = await Promise.allSettled([
          ...activeConsumers.map((consumer) => consumer.close({ signal })),
          ...activeProducers.map(async (pending) => {
            const session = await pending.catch(() => undefined)
            if (session) {
              await closeKafkaClient(session.producer, signal, errCtx, true)
            }
          }),
          ...activeAdmins.map(async (pending) => {
            const session = await pending.catch(() => undefined)
            if (session) {
              await closeKafkaClient(session.admin, signal, errCtx)
            }
          }),
        ])
        if (results.some((result) => result.status === 'rejected')) {
          throw kafkaError('unavailable', errCtx)
        }
      })()
      return closePromise
    },
  }
}

export const queueDriver = defineQueueDriver<KafkaQueueRouteSettings>({
  contractVersion: 1,
  edition: 'enterprise',
  packageVersion: packageMetadata.version,
  prepareRoute: prepareKafkaRoute,
  createDriver,
})

export {
  KAFKA_QUEUE_PACKAGE_NAME,
  kafkaRouteSchema,
  prepareKafkaRoute,
  requireEnterpriseKafkaQueue,
  type KafkaQueueRouteSettings,
} from './settings'
export { PartitionWatermarkTracker, type PendingPartitionCommit } from './watermark'
export {
  extractEnvelopeMeta,
  buildFreshPublishHeaders,
  buildRetryHeaders,
  buildForwardedRetryWorkHeaders,
  buildDeadLetterHeaders,
  parseAttemptHeader,
  parseRetryAtHeader,
} from './headers'
export { startRetryForwarder, type RetryForwarderHandle, type RetryForwarderOptions } from './retry-forwarder'
