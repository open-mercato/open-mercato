import type {
  Admin,
  Base,
  ClusterMetadata,
  Consumer,
  ConsumerOptions,
  Producer,
  ProducerOptions,
} from '@platformatic/kafka'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { resolveKafkaConnectionAuth } from './auth'
import { requireEnterpriseKafka, type KafkaAuthConfig, type ParsedKafkaBroker } from './config'
import { kafkaError, safeReportKafkaError, withKafkaAbort, type KafkaErrorContext } from './errors'

const logger = createLogger('enterprise-kafka-kit')

export type KafkaSdkModule = typeof import('@platformatic/kafka')

let cachedSdk: Promise<KafkaSdkModule> | undefined

export function loadKafkaSdk(): Promise<KafkaSdkModule> {
  cachedSdk ??= import('@platformatic/kafka')
  return cachedSdk
}

export type ClusterIdentityGuard = {
  readonly expectedClusterId: string
  readonly isPoisoned: () => boolean
  readonly needsRevalidation: () => boolean
  verify(signal: AbortSignal, force?: boolean): Promise<ClusterMetadata>
  markNeedsRevalidation(): void
}

export type KafkaClientBaseConfig = {
  clientId: string
  brokers: readonly ParsedKafkaBroker[]
  expectedClusterId: string
  tls: boolean
  auth?: KafkaAuthConfig
  timeoutMs: number
  packageName?: string
  queueName?: string
  env?: Record<string, string | undefined>
  onClusterMismatch?: () => void
  onNeedsRevalidation?: () => void
}

export type KafkaOptionalClusterBaseConfig = Omit<KafkaClientBaseConfig, 'expectedClusterId'> & {
  expectedClusterId?: string
}

export function attachClusterIdentityGuard(
  client: Base,
  expectedClusterId: string,
  context: KafkaErrorContext = {},
  onMismatch?: () => void,
  onNeedsRevalidation?: () => void,
): ClusterIdentityGuard {
  let verifiedOnce = false
  let needsRevalidation = true
  let reconnectEpoch = 0
  let poisoned = false
  let inflightVerification: { epoch: number; promise: Promise<ClusterMetadata> } | null = null

  function poison(observedId: string | undefined): void {
    if (!poisoned) {
      poisoned = true
      logger.error('Kafka cluster identity mismatch detected; blocking further route I/O', {
        packageName: context.packageName,
        queueName: context.queueName,
        hasObservedClusterId: Boolean(observedId),
      })
      safeReportKafkaError(kafkaError('unavailable', context), 'queue.kafka_cluster_mismatch', {
        packageName: context.packageName,
        queueName: context.queueName,
      })
      try {
        onMismatch?.()
      } catch (callbackError) {
        safeReportKafkaError(callbackError, 'queue.kafka_cluster_mismatch_callback_failed', {
          packageName: context.packageName,
          queueName: context.queueName,
        })
      }
    }
  }

  client.on('client:metadata', (metadata: ClusterMetadata) => {
    const id = typeof metadata?.id === 'string' ? metadata.id.trim() : ''
    if (!id || id !== expectedClusterId) {
      poison(id)
    }
  })

  client.on('client:broker:connect', () => {
    reconnectEpoch += 1
    needsRevalidation = true
    if (verifiedOnce && !poisoned) {
      try {
        onNeedsRevalidation?.()
      } catch (callbackError) {
        safeReportKafkaError(callbackError, 'queue.kafka_revalidation_callback_failed', {
          packageName: context.packageName,
          queueName: context.queueName,
        })
      }
    }
  })

  client.on('client:broker:disconnect', () => {
    reconnectEpoch += 1
    needsRevalidation = true
  })

  async function verify(signal: AbortSignal, force = false): Promise<ClusterMetadata> {
    if (poisoned) {
      throw kafkaError('unavailable', context)
    }
    if (!force && verifiedOnce && !needsRevalidation && client.currentMetadata) {
      const currentId = typeof client.currentMetadata.id === 'string' ? client.currentMetadata.id.trim() : ''
      if (currentId === expectedClusterId) {
        return client.currentMetadata
      }
      poison(currentId)
      throw kafkaError('unavailable', context)
    }

    const startedEpoch = reconnectEpoch
    if (!inflightVerification || inflightVerification.epoch !== startedEpoch) {
      const promise = client
        .metadata({ topics: [], forceUpdate: true })
        .then((metadata) => {
          const observed = typeof metadata?.id === 'string' ? metadata.id.trim() : ''
          if (!observed || observed !== expectedClusterId) {
            poison(observed)
            throw kafkaError('unavailable', context)
          }
          verifiedOnce = true
          // Only clear needsRevalidation if no newer reconnect occurred while metadata was in flight.
          if (reconnectEpoch === startedEpoch) {
            needsRevalidation = false
          }
          return metadata
        })
        .finally(() => {
          if (inflightVerification?.promise === promise) {
            inflightVerification = null
          }
        })
      inflightVerification = { epoch: startedEpoch, promise }
    }

    const result = await withKafkaAbort(signal, () => inflightVerification!.promise, {
      abortCode: 'timeout',
      errorCode: 'unavailable',
      context,
    })

    // If a reconnect fired while we were awaiting an older metadata check, re-run against the current connection.
    if (reconnectEpoch !== startedEpoch) {
      return verify(signal, true)
    }
    return result
  }

  return {
    expectedClusterId,
    isPoisoned: () => poisoned,
    needsRevalidation: () => needsRevalidation,
    verify,
    markNeedsRevalidation() {
      reconnectEpoch += 1
      needsRevalidation = true
    },
  }
}

async function buildBaseOptions(config: KafkaOptionalClusterBaseConfig) {
  const context: KafkaErrorContext = {
    packageName: config.packageName,
    queueName: config.queueName,
  }
  requireEnterpriseKafka(config.packageName)
  const resolvedAuth = await resolveKafkaConnectionAuth({
    tls: config.tls,
    auth: config.auth,
    env: config.env,
    context,
  })
  const boundedTimeout = Math.max(1_000, Math.min(config.timeoutMs, 30_000))
  return {
    clientId: config.clientId,
    bootstrapBrokers: config.brokers.map((broker) => broker.address),
    connectTimeout: boundedTimeout,
    requestTimeout: boundedTimeout,
    timeout: boundedTimeout,
    autocreateTopics: false,
    retries: 2,
    retryDelay: 250,
    ...(resolvedAuth.tls ? { tls: resolvedAuth.tls } : {}),
    ...(resolvedAuth.sasl ? { sasl: resolvedAuth.sasl } : {}),
  }
}

export async function createKafkaAdmin(config: KafkaClientBaseConfig): Promise<{
  admin: Admin
  guard: ClusterIdentityGuard
}> {
  const base = await buildBaseOptions(config)
  const { Admin: AdminClass } = await loadKafkaSdk()
  const admin = new AdminClass(base)
  const guard = attachClusterIdentityGuard(
    admin,
    config.expectedClusterId,
    { packageName: config.packageName, queueName: config.queueName },
    config.onClusterMismatch,
    config.onNeedsRevalidation,
  )
  return { admin, guard }
}

export type KafkaProducerConfig = KafkaClientBaseConfig & {
  compression: 'none' | 'gzip'
}

export async function createKafkaProducer(config: KafkaProducerConfig): Promise<{
  producer: Producer<string, Buffer, string, string>
  guard: ClusterIdentityGuard
}> {
  const base = await buildBaseOptions(config)
  const {
    Producer: ProducerClass,
    ProduceAcks,
    CompressionAlgorithms,
    stringSerializers,
  } = await loadKafkaSdk()
  const producerOptions: ProducerOptions<string, Buffer, string, string> = {
    ...base,
    idempotent: true,
    acks: ProduceAcks.ALL,
    compression: config.compression === 'gzip' ? CompressionAlgorithms.GZIP : CompressionAlgorithms.NONE,
    autocreateTopics: false,
    serializers: {
      key: stringSerializers.key,
      headerKey: stringSerializers.headerKey,
      headerValue: stringSerializers.headerValue,
    },
  }
  const producer = new ProducerClass<string, Buffer, string, string>(producerOptions)
  const guard = attachClusterIdentityGuard(
    producer,
    config.expectedClusterId,
    { packageName: config.packageName, queueName: config.queueName },
    config.onClusterMismatch,
    config.onNeedsRevalidation,
  )
  return { producer, guard }
}

export type KafkaConsumerConfig = KafkaClientBaseConfig & {
  groupId: string
  sessionTimeoutMs: number
  heartbeatIntervalMs: number
  rebalanceTimeoutMs: number
}

export async function createKafkaConsumer(config: KafkaConsumerConfig): Promise<{
  consumer: Consumer<string, Buffer, string, string>
  guard: ClusterIdentityGuard
}> {
  const base = await buildBaseOptions(config)
  const { Consumer: ConsumerClass, stringDeserializers } = await loadKafkaSdk()
  const consumerOptions: ConsumerOptions<string, Buffer, string, string> = {
    ...base,
    groupId: config.groupId,
    sessionTimeout: config.sessionTimeoutMs,
    heartbeatInterval: config.heartbeatIntervalMs,
    rebalanceTimeout: config.rebalanceTimeoutMs,
    autocommit: false,
    deserializers: {
      key: stringDeserializers.key,
      headerKey: stringDeserializers.headerKey,
      headerValue: stringDeserializers.headerValue,
    },
  }
  const consumer = new ConsumerClass<string, Buffer, string, string>(consumerOptions)
  const guard = attachClusterIdentityGuard(
    consumer,
    config.expectedClusterId,
    { packageName: config.packageName, queueName: config.queueName },
    config.onClusterMismatch,
    config.onNeedsRevalidation,
  )
  return { consumer, guard }
}

/**
 * Best-effort low-latency producer (`acks: 1`, `idempotent: false`) for live
 * browser event fan-out. Never used for durable job queues.
 */
export async function createKafkaBroadcastProducer(config: KafkaOptionalClusterBaseConfig): Promise<{
  producer: Producer<string, Buffer, string, string>
  guard?: ClusterIdentityGuard
}> {
  const base = await buildBaseOptions(config)
  const {
    Producer: ProducerClass,
    ProduceAcks,
    CompressionAlgorithms,
    stringSerializers,
  } = await loadKafkaSdk()
  const producerOptions: ProducerOptions<string, Buffer, string, string> = {
    ...base,
    idempotent: false,
    acks: ProduceAcks.LEADER,
    compression: CompressionAlgorithms.NONE,
    autocreateTopics: false,
    retries: 0,
    serializers: {
      key: stringSerializers.key,
      headerKey: stringSerializers.headerKey,
      headerValue: stringSerializers.headerValue,
    },
  }
  const producer = new ProducerClass<string, Buffer, string, string>(producerOptions)
  const guard = config.expectedClusterId
    ? attachClusterIdentityGuard(
        producer,
        config.expectedClusterId,
        { packageName: config.packageName, queueName: config.queueName },
        config.onClusterMismatch,
        config.onNeedsRevalidation,
      )
    : undefined
  return { producer, guard }
}

/**
 * Direct-fetch consumer client for group-less manual partition assignment.
 * Callers must use only `metadata()`, `listOffsets()`, and `fetch()` — never
 * `joinGroup()`, `consume()`, or `commit()` — so zero broker consumer groups
 * are created.
 */
export async function createKafkaDirectFetchConsumer(config: KafkaOptionalClusterBaseConfig): Promise<{
  consumer: Consumer<string, Buffer, string, string>
  guard?: ClusterIdentityGuard
}> {
  const base = await buildBaseOptions(config)
  const { Consumer: ConsumerClass, stringDeserializers } = await loadKafkaSdk()
  const consumerOptions: ConsumerOptions<string, Buffer, string, string> = {
    ...base,
    groupId: `${config.clientId}-manual-unused`,
    autocommit: false,
    retries: 0,
    deserializers: {
      key: stringDeserializers.key,
      headerKey: stringDeserializers.headerKey,
      headerValue: stringDeserializers.headerValue,
    },
  }
  const consumer = new ConsumerClass<string, Buffer, string, string>(consumerOptions)
  const guard = config.expectedClusterId
    ? attachClusterIdentityGuard(
        consumer,
        config.expectedClusterId,
        { packageName: config.packageName, queueName: config.queueName },
        config.onClusterMismatch,
        config.onNeedsRevalidation,
      )
    : undefined
  return { consumer, guard }
}

export async function closeKafkaClient(
  client: { close(force?: boolean): Promise<void> } | undefined,
  signal: AbortSignal,
  context: KafkaErrorContext = {},
  force?: boolean,
): Promise<void> {
  if (!client) return
  try {
    await withKafkaAbort(signal, () => (force !== undefined ? client.close(force) : client.close()), {
      abortCode: 'timeout',
      errorCode: 'unavailable',
      context,
    })
  } catch (error) {
    safeReportKafkaError(error, 'queue.kafka_client_close_failed', {
      packageName: context.packageName,
      queueName: context.queueName,
    })
  }
}
