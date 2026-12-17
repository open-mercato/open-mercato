import { createRequire } from 'node:module'
import type { Message, PubSub, Subscription, Topic } from '@google-cloud/pubsub'
import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  defineQueueDriver,
  QueueDriverError,
  type QueueDriverConsumer,
  type QueueDriverConsumerOptions,
  type QueueDriverContext,
  type QueueDriverRuntime,
  type QueuePreparedRoute,
  type QueueRedriveOptions,
} from '@open-mercato/queue/driver'
import { z } from 'zod'

const packageName = '@open-mercato/enterprise-queue-gcp-pubsub'
const packageVersion = createRequire(import.meta.url)('../package.json').version as string
const packageContext = { packageName }
const maxPayloadBytes = 9 * 1024 * 1024
const resourceName = z.string().min(3).max(255).regex(/^(?!goog)[a-zA-Z][a-zA-Z0-9._~+%\-]*$/)
const settingsSchema = z.strictObject({
  projectId: z.string().regex(/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/),
  topic: resourceName,
  subscription: resourceName,
  deadLetterTopic: resourceName,
  deadLetterSubscription: resourceName,
  leaseExtensionMs: z.number().int().min(10_000).max(3_600_000).default(600_000),
})

type Settings = z.infer<typeof settingsSchema>
type PubSubSdk = typeof import('@google-cloud/pubsub')

function resource(project: string, kind: 'topics' | 'subscriptions', name: string): string {
  return `projects/${project}/${kind}/${name}`
}

function requireEnterprise(): void {
  if (!parseBooleanWithDefault(process.env.OM_ENABLE_ENTERPRISE_MODULES, false)) {
    throw new QueueDriverError('enterprise_required', packageContext)
  }
}

function producer(client: PubSub, name: string, timeoutMs: number): Topic {
  return client.topic(name, { batching: { maxMessages: 1 }, gaxOpts: { timeout: timeoutMs } })
}

async function assertPullSubscription(
  subscription: Subscription,
  expectedTopic: string,
  signal: AbortSignal,
  timeoutMs: number,
  emulator: boolean,
  expectedDeadLetterTopic?: string,
): Promise<void> {
  const [metadata] = await subscription.getMetadata({ timeout: timeoutMs })
  signal.throwIfAborted()
  const attempts = metadata.deadLetterPolicy?.maxDeliveryAttempts ?? 0
  if (metadata.topic !== expectedTopic || metadata.detached || metadata.filter || metadata.pushConfig?.pushEndpoint
    || metadata.enableExactlyOnceDelivery || metadata.enableMessageOrdering
    || (expectedDeadLetterTopic && (metadata.deadLetterPolicy?.deadLetterTopic !== expectedDeadLetterTopic
      || attempts < 5 || attempts > 100))) {
    throw new QueueDriverError('invalid_route', packageContext)
  }
  if (!emulator) {
    const [permissions] = await subscription.iam.testPermissions(['pubsub.subscriptions.consume'], { timeout: timeoutMs })
    if (!permissions['pubsub.subscriptions.consume']) throw new QueueDriverError('unavailable', packageContext)
  }
  signal.throwIfAborted()
}

function settle(
  message: Message,
  disposition: Awaited<ReturnType<QueueDriverConsumerOptions['deliver']>>,
  maxLeaseMs: number,
): void {
  if (Date.now() - message.received >= maxLeaseMs) return
  if (disposition === 'ack') message.ack()
  else message.nack()
}

function startStreamingConsumer(
  subscription: Subscription,
  options: QueueDriverConsumerOptions,
  maxLeaseMs: number,
): QueueDriverConsumer {
  const { promise: stopped, resolve, reject } = Promise.withResolvers<void>()
  void stopped.catch(() => undefined)
  let accepting = true
  let inflight = 0
  let closing: Promise<void> | undefined
  let finished = false
  const close = () => {
    accepting = false
    closing ??= subscription.close().then(() => {
      finished = true
      resolve()
    }).catch(() => {
      reject(new QueueDriverError('unavailable', packageContext))
      throw new QueueDriverError('unavailable', packageContext)
    })
    return closing
  }
  subscription.on('error', () => {
    if (!finished) reject(new QueueDriverError('unavailable', packageContext))
    void close().catch(() => undefined)
  })
  subscription.on('close', () => {
    accepting = false
    if (!closing && !finished) reject(new QueueDriverError('unavailable', packageContext))
  })
  subscription.on('message', (message) => {
    if (!accepting || inflight >= options.concurrency) {
      message.nack()
      return
    }
    inflight += 1
    void Promise.resolve().then(async () => {
      const attempt = Number.isSafeInteger(message.deliveryAttempt) && message.deliveryAttempt > 0 ? message.deliveryAttempt : 1
      const disposition = await options.deliver(message.data.toString('utf8'), attempt)
      if (!finished) settle(message, disposition, maxLeaseMs)
    }).catch(() => {
      if (!finished) settle(message, 'retry', maxLeaseMs)
      getTelemetryRuntime()?.reportError(new QueueDriverError('unavailable', packageContext), {
        module: 'queue', code: 'queue.pubsub_delivery_failed',
      })
    }).finally(() => { inflight -= 1 })
  })
  return { stopped, close }
}

function unwrapForwardedMessage(
  sdk: PubSubSdk,
  message: Message,
  settings: Settings,
  isRecoverable: (encoded: string) => boolean,
): string | null {
  const originalSubscription = message.attributes.CloudPubSubDeadLetterSourceSubscription
  const originalProject = message.attributes.CloudPubSubDeadLetterSourceSubscriptionProject
  const fullSubscription = resource(settings.projectId, 'subscriptions', settings.subscription)
  if ((originalProject && originalProject !== settings.projectId)
    || (originalSubscription !== fullSubscription
      && (originalSubscription !== settings.subscription || originalProject !== settings.projectId))) return null
  const body = message.data.toString('utf8')
  if (isRecoverable(body)) return body
  try {
    const decoded = sdk.protos.google.pubsub.v1.PubsubMessage.decode(message.data).data
    const encoded = typeof decoded === 'string' ? Buffer.from(decoded, 'base64') : Buffer.from(decoded ?? [])
    const inner = encoded.toString('utf8')
    return isRecoverable(inner) ? inner : null
  } catch {
    return null
  }
}

async function redrive(
  sdk: PubSubSdk,
  subscription: Subscription,
  topic: Topic,
  settings: Settings,
  options: QueueRedriveOptions,
  timeoutMs: number,
): Promise<number> {
  const result = Promise.withResolvers<number>()
  let moved = 0
  let observed = 0
  let processed = 0
  let accepting = true
  let operation = Promise.resolve()
  let idle: ReturnType<typeof setTimeout> | undefined
  const fail = (cause: unknown) => {
    accepting = false
    clearTimeout(idle)
    result.reject(cause instanceof QueueDriverError ? cause : new QueueDriverError('unavailable', packageContext))
  }
  const abort = () => fail(new QueueDriverError('timeout', packageContext))
  const scheduleIdle = () => {
    clearTimeout(idle)
    idle = setTimeout(() => result.resolve(moved), Math.min(timeoutMs / 2, 1000))
  }
  options.signal.throwIfAborted()
  options.signal.addEventListener('abort', abort, { once: true })
  subscription.on('error', fail)
  subscription.on('message', (message) => {
    if (!accepting || observed >= options.limit) return
    observed += 1
    clearTimeout(idle)
    let encoded: string | null
    let progress: ReturnType<NonNullable<QueueRedriveOptions['observeDelivery']>> | undefined
    try {
      encoded = unwrapForwardedMessage(sdk, message, settings, options.isRecoverable)
      progress = options.observeDelivery?.(encoded)
    } catch (cause) {
      fail(cause)
      return
    }
    operation = operation.then(async () => {
      if (!accepting) return
      options.signal.throwIfAborted()
      if (encoded !== null) {
        const checkLease = () => {
          options.signal.throwIfAborted()
          if (!accepting || Date.now() - message.received >= settings.leaseExtensionMs) {
            throw new QueueDriverError('unavailable', packageContext)
          }
        }
        checkLease()
        const data = Buffer.from(encoded)
        progress?.publishing('source')
        try {
          await topic.publishMessage({ data })
        } catch {
          throw new QueueDriverError('publish_uncertain', packageContext)
        }
        progress?.accepted()
        checkLease()
        progress?.requestRemoval()
        message.ack()
        progress?.removalRequestCompleted()
        moved += 1
      } else {
        progress?.leaveUnacknowledged()
      }
      processed += 1
      if (processed >= options.limit) result.resolve(moved)
      else if (processed === observed && accepting) scheduleIdle()
    })
    void operation.catch(fail)
  })
  scheduleIdle()
  try {
    return await result.promise
  } finally {
    accepting = false
    clearTimeout(idle)
    options.signal.removeEventListener('abort', abort)
    await subscription.close()
    subscription.removeListener('error', fail)
  }
}

export const queueDriver = defineQueueDriver<Settings>({
  contractVersion: 1,
  edition: 'enterprise',
  packageVersion,
  prepareRoute({ settings }) {
    requireEnterprise()
    const result = settingsSchema.safeParse(settings)
    if (!result.success) throw new QueueDriverError('invalid_route', packageContext)
    const config = result.data
    if (config.topic === config.deadLetterTopic || config.subscription === config.deadLetterSubscription) {
      throw new QueueDriverError('invalid_route', packageContext)
    }
    return {
      settings: config,
      sourceIdentity: resource(config.projectId, 'subscriptions', config.subscription),
      deadLetterIdentity: resource(config.projectId, 'subscriptions', config.deadLetterSubscription),
      exclusiveIdentities: [resource(config.projectId, 'topics', config.topic), resource(config.projectId, 'topics', config.deadLetterTopic)],
      capabilities: {
        maxPayloadBytes, maxDelayMs: 0, leaseRenewal: true, abandonment: false,
        deadLetter: 'best-effort', statusMetrics: [],
      },
    }
  },
  async createDriver(context) {
    requireEnterprise()
    const emulator = Boolean(process.env.PUBSUB_EMULATOR_HOST)
    if (emulator && process.env.NODE_ENV === 'production') throw new QueueDriverError('invalid_configuration', packageContext)
    const sdk = await import('@google-cloud/pubsub')
    context.signal.throwIfAborted()
    return createRuntime(sdk, context, emulator)
  },
})

function createRuntime(sdk: PubSubSdk, context: QueueDriverContext<Settings>, emulator: boolean): QueueDriverRuntime<Settings> {
  const clients = new Map<string, PubSub>()
  const topics = new Map<string, Topic>()
  const consumers = new Set<QueueDriverConsumer>()
  const { timeoutMs } = context
  let closing: Promise<void> | undefined
  function client(projectId: string) {
    if (closing) throw new QueueDriverError('unavailable', packageContext)
    const existing = clients.get(projectId)
    if (existing) return existing
    const created = new sdk.PubSub({ projectId, emulatorMode: emulator })
    clients.set(projectId, created)
    return created
  }
  function publisher(settings: Settings): Topic {
    const name = resource(settings.projectId, 'topics', settings.topic)
    const existing = topics.get(name)
    if (existing) return existing
    const topic = producer(client(settings.projectId), name, timeoutMs)
    topics.set(name, topic)
    return topic
  }
  function subscriber(route: QueuePreparedRoute<Settings>, concurrency: number, deadLetter = false): Subscription {
    const { settings } = route
    const name = deadLetter ? settings.deadLetterSubscription : settings.subscription
    return client(settings.projectId).subscription(name, {
      flowControl: { maxMessages: concurrency, allowExcessMessages: false },
      streamingOptions: { maxStreams: 1 },
      maxExtensionTime: sdk.Duration.from({ milliseconds: settings.leaseExtensionMs }),
      closeOptions: {
        behavior: deadLetter ? sdk.SubscriptionCloseBehaviors.NackImmediately : sdk.SubscriptionCloseBehaviors.WaitForProcessing,
        timeout: sdk.Duration.from({ milliseconds: Math.min(timeoutMs / 2, 3000) }),
      },
    })
  }
  return {
    async publish({ settings }, encoded, { delayMs, signal }) {
      signal.throwIfAborted()
      if (delayMs !== 0) throw new QueueDriverError('unsupported_delay', packageContext)
      if (Buffer.byteLength(encoded) > maxPayloadBytes) throw new QueueDriverError('payload_too_large', packageContext)
      await publisher(settings).publishMessage({ data: Buffer.from(encoded) })
      signal.throwIfAborted()
    },
    async startConsumer(route, options) {
      const { settings } = route
      const sub = subscriber(route, options.concurrency)
      await assertPullSubscription(sub, resource(settings.projectId, 'topics', settings.topic), options.signal,
        timeoutMs, emulator, resource(settings.projectId, 'topics', settings.deadLetterTopic))
      const active = startStreamingConsumer(sub, options, settings.leaseExtensionMs)
      const consumer: QueueDriverConsumer = {
        stopped: active.stopped,
        close: (operation) => active.close(operation).finally(() => consumers.delete(consumer)),
      }
      consumers.add(consumer)
      return consumer
    },
    async redrive(route, options) {
      const { settings } = route
      const sub = subscriber(route, options.limit, true)
      await assertPullSubscription(sub, resource(settings.projectId, 'topics', settings.deadLetterTopic), options.signal,
        timeoutMs, emulator)
      return redrive(sdk, sub, publisher(settings), settings, options, timeoutMs)
    },
    close({ signal }) {
      closing ??= (async () => {
        const stops = await Promise.allSettled([...consumers].map((consumer) => consumer.close({ signal })))
        const connections = await Promise.allSettled([...clients.values()].map((entry) => entry.close()))
        if ([...stops, ...connections].some(({ status }) => status === 'rejected')) throw new QueueDriverError('unavailable', packageContext)
      })()
      return closing
    },
  }
}
