import { z } from 'zod'
import { EventTransportError } from '@open-mercato/events/transport'
import {
  kafkaAuthSchema,
  kafkaExpectedClusterIdSchema,
  kafkaTopicNameSchema,
  parseKafkaBrokers,
  validateAuthForTls,
  type KafkaAuthConfig,
  type ParsedKafkaBroker,
} from '@open-mercato/enterprise-kafka-kit'

export const KAFKA_EVENT_TRANSPORT_PACKAGE_NAME = '@open-mercato/enterprise-event-transport-kafka'

export const DEFAULT_METADATA_REFRESH_MS = 60_000
export const DEFAULT_PUBLISH_TIMEOUT_MS = 3_000
export const DEFAULT_FETCH_MAX_WAIT_MS = 500

export const kafkaEventTransportNamespaceSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/)

export const kafkaEventTransportSchema = z.strictObject({
  brokers: z.array(z.string().min(1)).min(1).max(32),
  expectedClusterId: kafkaExpectedClusterIdSchema.optional(),
  tls: z.boolean().default(true),
  auth: kafkaAuthSchema.optional(),
  topic: kafkaTopicNameSchema,
  namespace: kafkaEventTransportNamespaceSchema,
  metadataRefreshMs: z.number().int().min(1_000).max(600_000).default(DEFAULT_METADATA_REFRESH_MS),
  publishTimeoutMs: z.number().int().min(250).max(30_000).default(DEFAULT_PUBLISH_TIMEOUT_MS),
  fetchMaxWaitMs: z.number().int().min(50).max(5_000).default(DEFAULT_FETCH_MAX_WAIT_MS),
})

export type KafkaEventTransportRawSettings = z.input<typeof kafkaEventTransportSchema>

export type ParsedKafkaEventTransportSettings = {
  brokers: readonly ParsedKafkaBroker[]
  expectedClusterId?: string
  tls: boolean
  auth?: KafkaAuthConfig
  topic: string
  namespace: string
  metadataRefreshMs: number
  publishTimeoutMs: number
  fetchMaxWaitMs: number
}

export function parseKafkaEventTransportSettings(
  raw: unknown,
): ParsedKafkaEventTransportSettings {
  const parsed = kafkaEventTransportSchema.safeParse(raw)
  if (!parsed.success) {
    throw new EventTransportError(
      'invalid_configuration',
      `[internal] Invalid Kafka browser event transport settings for ${KAFKA_EVENT_TRANSPORT_PACKAGE_NAME}.`,
      { packageName: KAFKA_EVENT_TRANSPORT_PACKAGE_NAME, providerId: KAFKA_EVENT_TRANSPORT_PACKAGE_NAME },
    )
  }

  const data = parsed.data
  const brokers = parseKafkaBrokers(data.brokers, data.tls)
  if (!brokers || !validateAuthForTls(data.auth, data.tls)) {
    throw new EventTransportError(
      'invalid_configuration',
      `[internal] Invalid Kafka broker or TLS/auth settings for ${KAFKA_EVENT_TRANSPORT_PACKAGE_NAME}.`,
      {
        packageName: KAFKA_EVENT_TRANSPORT_PACKAGE_NAME,
        providerId: KAFKA_EVENT_TRANSPORT_PACKAGE_NAME,
      },
    )
  }

  return {
    brokers,
    ...(data.expectedClusterId ? { expectedClusterId: data.expectedClusterId } : {}),
    tls: data.tls,
    ...(data.auth ? { auth: data.auth } : {}),
    topic: data.topic,
    namespace: data.namespace,
    metadataRefreshMs: data.metadataRefreshMs,
    publishTimeoutMs: data.publishTimeoutMs,
    fetchMaxWaitMs: data.fetchMaxWaitMs,
  }
}
