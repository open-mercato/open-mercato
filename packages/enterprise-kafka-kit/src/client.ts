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
import { kafkaError, withKafkaAbort, type KafkaErrorContext } from './errors'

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
}

export function attachClusterIdentityGuard(
  client: Base,
  expectedClusterId: string,
  context: KafkaErrorContext = {},
  onMismatch?: () => void,
): ClusterIdentityGuard {
  let verifiedOnce = false
  let needsRevalidation = true
  let poisoned = false
  let inflightVerification: Promise<ClusterMetadata> | null = null

  function poison(observedId: string | undefined): void {
    if (!poisoned) {
      poisoned = true
      logger.error('Kafka cluster identity mismatch detected; blocking further route I/O', {
        packageName: context.packageName,
        queueName: context.queueName,
        hasObservedClusterId: Boolean(observedId),
      })
      try {
        onMismatch?.()
      } catch {
        // Ignore callback error; client stays poisoned.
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
    if (verifiedOnce) {
      needsRevalidation = true
    }
  })

  client.on('client:broker:disconnect', () => {
    if (verifiedOnce) {
      needsRevalidation = true
    }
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
    if (!inflightVerification) {
      inflightVerification = client
        .metadata({ topics: [], forceUpdate: true })
        .then((metadata) => {
          const observed = typeof metadata?.id === 'string' ? metadata.id.trim() : ''
          if (!observed || observed !== expectedClusterId) {
            poison(observed)
            throw kafkaError('unavailable', context)
          }
          verifiedOnce = true
          needsRevalidation = false
          return metadata
        })
        .finally(() => {
          inflightVerification = null
        })
    }
    return withKafkaAbort(signal, () => inflightVerification!, {
      abortCode: 'timeout',
      errorCode: 'unavailable',
      context,
    })
  }

  return {
    expectedClusterId,
    isPoisoned: () => poisoned,
    verify,
    markNeedsRevalidation() {
      needsRevalidation = true
    },
  }
}

function buildBaseOptions(config: KafkaClientBaseConfig) {
  const context: KafkaErrorContext = {
    packageName: config.packageName,
    queueName: config.queueName,
  }
  requireEnterpriseKafka(config.packageName)
  const resolvedAuth = resolveKafkaConnectionAuth({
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
  const base = buildBaseOptions(config)
  const { Admin: AdminClass } = await loadKafkaSdk()
  const admin = new AdminClass(base)
  const guard = attachClusterIdentityGuard(
    admin,
    config.expectedClusterId,
    { packageName: config.packageName, queueName: config.queueName },
    config.onClusterMismatch,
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
  const base = buildBaseOptions(config)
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
  const base = buildBaseOptions(config)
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
  )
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
  } catch {
    // Best-effort close inside caller's deadline.
  }
}
