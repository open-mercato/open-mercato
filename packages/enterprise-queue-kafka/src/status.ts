import {
  loadKafkaSdk,
  safeReportKafkaError,
  withKafkaAbort,
  type Admin,
  type ClusterIdentityGuard,
} from '@open-mercato/enterprise-kafka-kit'
import { KAFKA_QUEUE_PACKAGE_NAME, type KafkaQueueRouteSettings } from './settings'

async function computeTopicGroupLag(
  admin: Admin,
  topic: string,
  groupId: string,
  signal: AbortSignal,
  context: { packageName: string; queueName: string },
): Promise<number | null> {
  try {
    const sdk = await loadKafkaSdk()
    const metadata = await withKafkaAbort(
      signal,
      () => admin.metadata({ topics: [topic], autocreateTopics: false, forceUpdate: true }),
      { abortCode: 'timeout', errorCode: 'unavailable', context },
    )
    const topicMeta = metadata.topics.get(topic)
    if (!topicMeta || topicMeta.partitionsCount < 1) return null

    const partitionIndexes = Array.from({ length: topicMeta.partitionsCount }, (_, index) => index)
    const [highTopics, lowTopics, groupOffsets] = await withKafkaAbort(
      signal,
      () =>
        Promise.all([
          admin.listOffsets({
            topics: [
              {
                name: topic,
                partitions: partitionIndexes.map((partitionIndex) => ({
                  partitionIndex,
                  timestamp: sdk.ListOffsetTimestamps.LATEST,
                })),
              },
            ],
          }),
          admin.listOffsets({
            topics: [
              {
                name: topic,
                partitions: partitionIndexes.map((partitionIndex) => ({
                  partitionIndex,
                  timestamp: sdk.ListOffsetTimestamps.EARLIEST,
                })),
              },
            ],
          }),
          admin.listConsumerGroupOffsets({
            groups: [
              {
                groupId,
                topics: [{ name: topic, partitionIndexes }],
              },
            ],
          }),
        ]),
      { abortCode: 'timeout', errorCode: 'unavailable', context },
    )

    const highMap = new Map<number, bigint>()
    for (const part of highTopics[0]?.partitions ?? []) {
      highMap.set(part.partitionIndex, part.offset)
    }
    const lowMap = new Map<number, bigint>()
    for (const part of lowTopics[0]?.partitions ?? []) {
      lowMap.set(part.partitionIndex, part.offset)
    }
    const committedMap = new Map<number, bigint>()
    for (const groupEntry of groupOffsets) {
      if (groupEntry.groupId !== groupId) continue
      for (const topicEntry of groupEntry.topics) {
        if (topicEntry.name !== topic) continue
        for (const part of topicEntry.partitions) {
          if (part.committedOffset >= 0n) {
            committedMap.set(part.partitionIndex, part.committedOffset)
          }
        }
      }
    }

    let totalLag = 0n
    for (const partitionIndex of partitionIndexes) {
      const high = highMap.get(partitionIndex)
      const low = lowMap.get(partitionIndex)
      if (high === undefined || low === undefined) return null
      const committed = committedMap.get(partitionIndex)
      const floor = committed !== undefined && committed > low ? committed : low
      const lag = high > floor ? high - floor : 0n
      totalLag += lag
    }
    return Number(totalLag)
  } catch (error) {
    safeReportKafkaError(error, 'queue.kafka_status_lag_failed', context)
    return null
  }
}

export async function readKafkaRouteStatus(
  admin: Admin,
  guard: ClusterIdentityGuard,
  settings: KafkaQueueRouteSettings,
  signal: AbortSignal,
): Promise<Record<string, number | null>> {
  const context = { packageName: KAFKA_QUEUE_PACKAGE_NAME, queueName: settings.queueName }
  await guard.verify(signal)

  const [ready, retryReady, deadLetterReady, consumers] = await Promise.all([
    computeTopicGroupLag(admin, settings.topic, settings.consumerGroup, signal, context),
    settings.retryTopic && settings.retryConsumerGroup
      ? computeTopicGroupLag(admin, settings.retryTopic, settings.retryConsumerGroup, signal, context)
      : Promise.resolve(null),
    computeTopicGroupLag(admin, settings.deadLetterTopic, settings.redriveConsumerGroup, signal, context),
    (async (): Promise<number | null> => {
      try {
        const groups = await withKafkaAbort(
          signal,
          () => admin.describeGroups({ groups: [settings.consumerGroup] }),
          { abortCode: 'timeout', errorCode: 'unavailable', context },
        )
        const group = groups.get(settings.consumerGroup)
        if (!group || group.error) return null
        return group.members.size
      } catch (error) {
        safeReportKafkaError(error, 'queue.kafka_status_group_failed', context)
        return null
      }
    })(),
  ])

  return {
    ready,
    retryReady,
    deadLetterReady,
    consumers,
  }
}
