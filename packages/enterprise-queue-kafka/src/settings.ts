import { z } from 'zod'
import { QueueDriverError, type QueuePreparedRoute } from '@open-mercato/queue/driver'
import {
  isOperatorAuthDistinct,
  kafkaAuthSchema,
  kafkaExpectedClusterIdSchema,
  kafkaGroupIdSchema,
  kafkaResourceIdentity,
  kafkaTopicNameSchema,
  parseKafkaBrokers,
  requireEnterpriseKafka,
  validateAuthForTls,
  type KafkaAuthConfig,
  type ParsedKafkaBroker,
} from '@open-mercato/enterprise-kafka-kit'

export const KAFKA_QUEUE_PACKAGE_NAME = '@open-mercato/enterprise-queue-kafka'

export const kafkaRouteSchema = z.strictObject({
  brokers: z.array(z.string().min(1).max(512)).min(1).max(32),
  expectedClusterId: kafkaExpectedClusterIdSchema,
  tls: z.boolean().default(true),
  auth: kafkaAuthSchema.optional(),
  consumerAuth: kafkaAuthSchema.optional(),
  operatorAuth: kafkaAuthSchema.optional(),
  topic: kafkaTopicNameSchema,
  deadLetterTopic: kafkaTopicNameSchema,
  retryTopic: kafkaTopicNameSchema.optional(),
  consumerGroup: kafkaGroupIdSchema,
  retryConsumerGroup: kafkaGroupIdSchema.optional(),
  redriveConsumerGroup: kafkaGroupIdSchema.optional(),
  deliveryLimit: z.int().min(1).max(20).default(5),
  retryDelayMs: z.int().min(1_000).max(60_000).optional(),
  inProcessBackoffMs: z.int().min(100).max(5_000).default(500),
  deadLetterRetentionMs: z.int().min(60_000).max(2_592_000_000).default(604_800_000),
  maxPayloadBytes: z.int().min(1).max(900_000).default(900_000),
  compression: z.enum(['none', 'gzip']).default('gzip'),
  partitionKey: z.enum(['job-id', 'tenant-id']).default('job-id'),
  maxInFlightPerPartition: z.int().min(1).max(20).default(1),
  maxPollIntervalMs: z.int().min(10_000).max(1_800_000).default(300_000),
  sessionTimeoutMs: z.int().min(6_000).max(120_000).default(30_000),
  heartbeatIntervalMs: z.int().min(1_000).max(40_000).default(3_000),
  verifyBrokerConfig: z.boolean().default(false),
  redriveSkipMalformed: z.boolean().default(false),
})

export type KafkaQueueRouteSettings = {
  queueName: string
  brokers: readonly ParsedKafkaBroker[]
  expectedClusterId: string
  tls: boolean
  auth?: KafkaAuthConfig
  consumerAuth?: KafkaAuthConfig
  operatorAuth?: KafkaAuthConfig
  topic: string
  deadLetterTopic: string
  retryTopic?: string
  consumerGroup: string
  retryConsumerGroup?: string
  redriveConsumerGroup: string
  deliveryLimit: number
  retryDelayMs?: number
  inProcessBackoffMs: number
  deadLetterRetentionMs: number
  maxPayloadBytes: number
  compression: 'none' | 'gzip'
  partitionKey: 'job-id' | 'tenant-id'
  maxInFlightPerPartition: number
  maxPollIntervalMs: number
  sessionTimeoutMs: number
  heartbeatIntervalMs: number
  verifyBrokerConfig: boolean
  redriveSkipMalformed: boolean
}

export function requireEnterpriseKafkaQueue(): void {
  requireEnterpriseKafka(KAFKA_QUEUE_PACKAGE_NAME)
}

export function prepareKafkaRoute(input: {
  queueName: string
  settings: unknown
}): QueuePreparedRoute<KafkaQueueRouteSettings> {
  const context = { packageName: KAFKA_QUEUE_PACKAGE_NAME, queueName: input.queueName }
  const parsed = kafkaRouteSchema.safeParse(input.settings)
  if (!parsed.success) {
    throw new QueueDriverError('invalid_route', context)
  }
  const data = parsed.data

  const brokers = parseKafkaBrokers(data.brokers, data.tls)
  if (!brokers) {
    throw new QueueDriverError('invalid_route', context)
  }

  if (
    !validateAuthForTls(data.auth, data.tls) ||
    !validateAuthForTls(data.consumerAuth, data.tls) ||
    !validateAuthForTls(data.operatorAuth, data.tls)
  ) {
    throw new QueueDriverError('invalid_route', context)
  }

  if (!isOperatorAuthDistinct(data.operatorAuth, [data.auth, data.consumerAuth], data.tls)) {
    throw new QueueDriverError('invalid_route', context)
  }

  // Topic uniqueness
  if (data.topic === data.deadLetterTopic) {
    throw new QueueDriverError('invalid_route', context)
  }
  if (data.retryTopic !== undefined) {
    if (data.retryTopic === data.topic || data.retryTopic === data.deadLetterTopic) {
      throw new QueueDriverError('invalid_route', context)
    }
  } else {
    // retryConsumerGroup and retryDelayMs are valid only when retryTopic is configured.
    if (data.retryConsumerGroup !== undefined || data.retryDelayMs !== undefined) {
      throw new QueueDriverError('invalid_route', context)
    }
    // Without retryTopic, deliveryLimit is capped at 5 and in-process retry dwell < maxPollIntervalMs / 4.
    if (data.deliveryLimit > 5) {
      throw new QueueDriverError('invalid_route', context)
    }
    if ((data.deliveryLimit - 1) * data.inProcessBackoffMs > Math.floor(data.maxPollIntervalMs / 4)) {
      throw new QueueDriverError('invalid_route', context)
    }
  }

  // Timeout cross-field constraints
  if (data.sessionTimeoutMs >= data.maxPollIntervalMs) {
    throw new QueueDriverError('invalid_route', context)
  }
  if (data.heartbeatIntervalMs > Math.floor(data.sessionTimeoutMs / 3)) {
    throw new QueueDriverError('invalid_route', context)
  }

  // Resolve and validate derived consumer groups
  const retryConsumerGroup = data.retryTopic !== undefined
    ? (data.retryConsumerGroup ?? `${data.consumerGroup}.retry`)
    : undefined
  const redriveConsumerGroup = data.redriveConsumerGroup ?? `${data.consumerGroup}.redrive`

  if (!kafkaGroupIdSchema.safeParse(redriveConsumerGroup).success) {
    throw new QueueDriverError('invalid_route', context)
  }
  if (retryConsumerGroup !== undefined && !kafkaGroupIdSchema.safeParse(retryConsumerGroup).success) {
    throw new QueueDriverError('invalid_route', context)
  }

  if (data.consumerGroup === redriveConsumerGroup) {
    throw new QueueDriverError('invalid_route', context)
  }
  if (
    retryConsumerGroup !== undefined &&
    (retryConsumerGroup === data.consumerGroup || retryConsumerGroup === redriveConsumerGroup)
  ) {
    throw new QueueDriverError('invalid_route', context)
  }

  const retryDelayMs = data.retryTopic !== undefined ? (data.retryDelayMs ?? 5_000) : undefined
  const clusterIdentity = data.expectedClusterId

  const sourceIdentity = kafkaResourceIdentity(clusterIdentity, 'topic', data.topic)
  const deadLetterIdentity = kafkaResourceIdentity(clusterIdentity, 'topic', data.deadLetterTopic)
  const exclusiveIdentities: string[] = [
    kafkaResourceIdentity(clusterIdentity, 'group', data.consumerGroup),
    kafkaResourceIdentity(clusterIdentity, 'group', redriveConsumerGroup),
  ]
  if (data.retryTopic !== undefined && retryConsumerGroup !== undefined) {
    exclusiveIdentities.push(
      kafkaResourceIdentity(clusterIdentity, 'topic', data.retryTopic),
      kafkaResourceIdentity(clusterIdentity, 'group', retryConsumerGroup),
    )
  }

  const settings: KafkaQueueRouteSettings = Object.freeze({
    queueName: input.queueName,
    brokers: Object.freeze(brokers),
    expectedClusterId: data.expectedClusterId,
    tls: data.tls,
    auth: data.auth,
    consumerAuth: data.consumerAuth,
    operatorAuth: data.operatorAuth,
    topic: data.topic,
    deadLetterTopic: data.deadLetterTopic,
    retryTopic: data.retryTopic,
    consumerGroup: data.consumerGroup,
    retryConsumerGroup,
    redriveConsumerGroup,
    deliveryLimit: data.deliveryLimit,
    retryDelayMs,
    inProcessBackoffMs: data.inProcessBackoffMs,
    deadLetterRetentionMs: data.deadLetterRetentionMs,
    maxPayloadBytes: data.maxPayloadBytes,
    compression: data.compression,
    partitionKey: data.partitionKey,
    maxInFlightPerPartition: data.maxInFlightPerPartition,
    maxPollIntervalMs: data.maxPollIntervalMs,
    sessionTimeoutMs: data.sessionTimeoutMs,
    heartbeatIntervalMs: data.heartbeatIntervalMs,
    verifyBrokerConfig: data.verifyBrokerConfig,
    redriveSkipMalformed: data.redriveSkipMalformed,
  })

  return {
    settings,
    sourceIdentity,
    deadLetterIdentity,
    exclusiveIdentities,
    capabilities: {
      maxPayloadBytes: settings.maxPayloadBytes,
      maxDelayMs: 0,
      leaseRenewal: false,
      abandonment: false,
      deadLetter: 'guaranteed',
      deadLetterRetentionMs: settings.deadLetterRetentionMs,
      statusMetrics: ['ready', 'retryReady', 'deadLetterReady', 'consumers'],
    },
  }
}
