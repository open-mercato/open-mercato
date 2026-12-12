import { setTimeout as sleep } from 'node:timers/promises'
import { createLogger } from '@open-mercato/shared/lib/logger'
import {
  closeKafkaClient,
  createKafkaConsumer,
  createKafkaProducer,
  kafkaError,
  loadKafkaSdk,
  redactKafkaErrorSummary,
  safeReportKafkaError,
  withKafkaAbort,
  type ClusterIdentityGuard,
  type Consumer,
  type GroupAssignment,
  type Message,
  type MessagesStream,
  type Producer,
} from '@open-mercato/enterprise-kafka-kit'
import {
  buildDeadLetterHeaders,
  buildForwardedRetryWorkHeaders,
  parseAttemptHeader,
  parseRetryAtHeader,
} from './headers'
import { KAFKA_QUEUE_PACKAGE_NAME, type KafkaQueueRouteSettings } from './settings'

const logger = createLogger('queue').child({ component: 'kafka-retry-forwarder' })
const MAX_CONSECUTIVE_SETTLEMENT_FAILURES = 8
const MAX_BUFFERED_RETRY_RECORDS = 16

type PartitionState = {
  epoch: number
  generationId: number
  controller: AbortController
  queue: Array<Message<string, Buffer, string, string>>
  processing: boolean
  lastCommittedOffset: bigint | null
}

export type RetryForwarderHandle = {
  stopped: Promise<void>
  close(signal: AbortSignal): Promise<void>
}

export type RetryForwarderOptions = {
  settings: KafkaQueueRouteSettings
  timeoutMs: number
  signal: AbortSignal
  now?: () => number
}

export async function startRetryForwarder(options: RetryForwarderOptions): Promise<RetryForwarderHandle> {
  const { settings, timeoutMs, signal } = options
  const now = options.now ?? Date.now
  const retryTopic = settings.retryTopic
  const retryGroup = settings.retryConsumerGroup
  const retryDelayMs = settings.retryDelayMs
  const context = { packageName: KAFKA_QUEUE_PACKAGE_NAME, queueName: settings.queueName }

  if (!retryTopic || !retryGroup || retryDelayMs === undefined) {
    throw kafkaError('invalid_configuration', context)
  }

  const workerAuth = settings.consumerAuth ?? settings.auth
  const stoppedResolvers = Promise.withResolvers<void>()
  let settled = false
  let closing = false
  let closePromise: Promise<void> | undefined
  let revalidating = false
  let rebalanceEpoch = 0
  let consecutiveFailures = 0
  let commitChain: Promise<void> = Promise.resolve()

  const partitions = new Map<number, PartitionState>()
  let stream: MessagesStream<string, Buffer, string, string> | undefined
  let consumer: Consumer<string, Buffer, string, string> | undefined
  let consumerGuard: ClusterIdentityGuard | undefined
  let producer: Producer<string, Buffer, string, string> | undefined
  let producerGuard: ClusterIdentityGuard | undefined

  function failFatal(err: unknown): void {
    if (settled) return
    settled = true
    closing = true
    revokeAllPartitions()
    stream?.pause()
    stoppedResolvers.reject(err instanceof Error ? err : kafkaError('unavailable', context))
  }

  function completeClean(): void {
    if (settled) return
    settled = true
    stoppedResolvers.resolve()
  }

  function revokeAllPartitions(): void {
    rebalanceEpoch += 1
    for (const state of partitions.values()) {
      state.epoch += 1
      state.queue.length = 0
      state.controller.abort()
      state.controller = new AbortController()
    }
  }

  function applyAssignments(assignments: GroupAssignment[] | undefined, generationId: number): void {
    rebalanceEpoch += 1
    const owned = new Set<number>()
    for (const assignment of assignments ?? []) {
      if (assignment.topic === retryTopic) {
        for (const partition of assignment.partitions) owned.add(partition)
      }
    }
    for (const [partition, state] of partitions.entries()) {
      if (!owned.has(partition)) {
        state.epoch += 1
        state.queue.length = 0
        state.controller.abort()
        partitions.delete(partition)
      } else {
        state.epoch += 1
        state.generationId = generationId
        state.queue.length = 0
        state.controller.abort()
        state.controller = new AbortController()
        state.lastCommittedOffset = null
      }
    }
    for (const partition of owned) {
      if (!partitions.has(partition)) {
        partitions.set(partition, {
          epoch: 1,
          generationId,
          controller: new AbortController(),
          queue: [],
          processing: false,
          lastCommittedOffset: null,
        })
      }
    }
    updateStreamFlow()
  }

  function isOwnerCurrent(partition: number, epoch: number, generationId: number): boolean {
    if (closing || settled) return false
    if (!consumer || consumerGuard?.isPoisoned() || producerGuard?.isPoisoned()) return false
    const state = partitions.get(partition)
    return Boolean(state && state.epoch === epoch && state.generationId === generationId && consumer.generationId === generationId)
  }

  function updateStreamFlow(): void {
    if (!stream || closing || settled) return
    if (revalidating) {
      stream.pause()
      return
    }
    let totalBuffered = 0
    for (const state of partitions.values()) {
      totalBuffered += state.queue.length
    }
    const maxBuffer = Math.max(partitions.size * 2, MAX_BUFFERED_RETRY_RECORDS)
    if (totalBuffered >= maxBuffer) {
      stream.pause()
    } else {
      stream.resume()
    }
  }

  function triggerReconnectRevalidation(): void {
    if (closing || settled || revalidating || !consumerGuard) return
    revalidating = true
    stream?.pause()
    void consumerGuard
      .verify(AbortSignal.timeout(timeoutMs), true)
      .then(() => {
        if (closing || settled) return
        revalidating = false
        updateStreamFlow()
      })
      .catch((error) => {
        if (closing || settled) return
        safeReportKafkaError(error, 'queue.kafka_retry_revalidation_failed', context)
        failFatal(kafkaError('unavailable', context))
      })
  }

  function commitOffsetSerialized(
    partition: number,
    capturedEpoch: number,
    capturedGeneration: number,
    offset: bigint,
    leaderEpoch: number,
    opSignal: AbortSignal,
  ): Promise<void> {
    const task = commitChain.then(async () => {
      if (!isOwnerCurrent(partition, capturedEpoch, capturedGeneration)) return
      const state = partitions.get(partition)
      if (!state) return
      if (state.lastCommittedOffset !== null && offset <= state.lastCommittedOffset) return
      await consumerGuard!.verify(opSignal)
      if (!isOwnerCurrent(partition, capturedEpoch, capturedGeneration)) return
      await withKafkaAbort(
        opSignal,
        () =>
          consumer!.commit({
            offsets: [{ topic: retryTopic!, partition, offset, leaderEpoch }],
          }),
        { abortCode: 'timeout', errorCode: 'unavailable', context },
      )
      if (state.epoch === capturedEpoch && state.generationId === capturedGeneration) {
        state.lastCommittedOffset = offset
      }
    })
    commitChain = task.catch(() => undefined)
    return task
  }

  async function processPartitionQueue(partition: number, state: PartitionState): Promise<void> {
    if (state.processing) return
    state.processing = true
    updateStreamFlow()
    try {
      while (!closing && !settled && state.queue.length > 0) {
        const message = state.queue.shift()!
        const capturedEpoch = state.epoch
        const capturedGeneration = state.generationId
        const epochSignal = state.controller.signal

        if (!isOwnerCurrent(partition, capturedEpoch, capturedGeneration)) {
          return
        }
        if (state.lastCommittedOffset !== null && message.offset < state.lastCommittedOffset) {
          continue
        }

        const retryAtMs = parseRetryAtHeader(message.headers)
        const rawValue = Buffer.isBuffer(message.value)
          ? message.value
          : Buffer.from(message.value ?? '')

        if (retryAtMs === null) {
          const attempt = parseAttemptHeader(message.headers)
          const dlqHeaders = buildDeadLetterHeaders({
            sourceHeaders: message.headers,
            queueName: settings.queueName,
            reason: 'quarantine',
            attempt,
            originalTopic: retryTopic!,
            originalPartition: partition,
            originalOffset: message.offset,
          })
          try {
            const opSignal = AbortSignal.any([epochSignal, AbortSignal.timeout(timeoutMs)])
            await producerGuard!.verify(opSignal)
            if (!isOwnerCurrent(partition, capturedEpoch, capturedGeneration)) return
            await withKafkaAbort(
              opSignal,
              () =>
                producer!.send({
                  messages: [
                    {
                      topic: settings.deadLetterTopic,
                      key: message.key || undefined,
                      value: rawValue,
                      headers: dlqHeaders,
                    },
                  ],
                }),
              { abortCode: 'timeout', errorCode: 'unavailable', context },
            )
            await commitOffsetSerialized(
              partition,
              capturedEpoch,
              capturedGeneration,
              message.offset + 1n,
              message.leaderEpoch,
              opSignal,
            )
            consecutiveFailures = 0
          } catch (error) {
            if (!isOwnerCurrent(partition, capturedEpoch, capturedGeneration)) return
            await handleSettlementFailure(error, epochSignal)
            if (!closing && !settled && isOwnerCurrent(partition, capturedEpoch, capturedGeneration)) {
              state.queue.unshift(message)
            }
          }
          continue
        }

        // Compute bounded head wait ONCE using monotonic timer (immune to wall-clock jumps during wait).
        const waitMs = Math.max(0, Math.min(retryAtMs - now(), retryDelayMs!))
        if (waitMs > 0) {
          try {
            await sleep(waitMs, undefined, { signal: epochSignal })
          } catch {
            if (!isOwnerCurrent(partition, capturedEpoch, capturedGeneration)) return
          }
        }

        if (!isOwnerCurrent(partition, capturedEpoch, capturedGeneration)) return

        const forwardedHeaders = buildForwardedRetryWorkHeaders(message.headers, settings.queueName)
        try {
          const opSignal = AbortSignal.any([epochSignal, AbortSignal.timeout(timeoutMs)])
          await producerGuard!.verify(opSignal)
          if (!isOwnerCurrent(partition, capturedEpoch, capturedGeneration)) return
          await withKafkaAbort(
            opSignal,
            () =>
              producer!.send({
                messages: [
                  {
                    topic: settings.topic,
                    key: message.key || undefined,
                    value: rawValue,
                    headers: forwardedHeaders,
                  },
                ],
              }),
            { abortCode: 'timeout', errorCode: 'unavailable', context },
          )
          await commitOffsetSerialized(
            partition,
            capturedEpoch,
            capturedGeneration,
            message.offset + 1n,
            message.leaderEpoch,
            opSignal,
          )
          consecutiveFailures = 0
        } catch (error) {
          if (!isOwnerCurrent(partition, capturedEpoch, capturedGeneration)) return
          await handleSettlementFailure(error, epochSignal)
          if (!closing && !settled && isOwnerCurrent(partition, capturedEpoch, capturedGeneration)) {
            state.queue.unshift(message)
          }
        }
      }
    } finally {
      state.processing = false
      updateStreamFlow()
    }
  }

  async function handleSettlementFailure(error: unknown, epochSignal: AbortSignal): Promise<void> {
    consecutiveFailures += 1
    const summary = redactKafkaErrorSummary(error)
    logger.error('Kafka retry forwarder failed to settle retry record', {
      queueName: settings.queueName,
      consecutiveFailures,
      errorName: summary.name,
      errorCode: summary.code,
    })
    safeReportKafkaError(error, 'queue.kafka_retry_forward_failed', context)
    if (consecutiveFailures >= MAX_CONSECUTIVE_SETTLEMENT_FAILURES) {
      failFatal(kafkaError('unavailable', context))
      return
    }
    const backoff = Math.min(200 * 2 ** (consecutiveFailures - 1), 2_000)
    await sleep(backoff, undefined, { signal: epochSignal }).catch(() => undefined)
  }

  try {
    const sdk = await loadKafkaSdk()
    const createdProducer = await createKafkaProducer({
      clientId: `om-kafka-retry-producer-${settings.queueName}`,
      brokers: settings.brokers,
      expectedClusterId: settings.expectedClusterId,
      tls: settings.tls,
      auth: workerAuth,
      timeoutMs,
      compression: settings.compression,
      packageName: KAFKA_QUEUE_PACKAGE_NAME,
      queueName: settings.queueName,
      onClusterMismatch: () => failFatal(kafkaError('unavailable', context)),
    })
    producer = createdProducer.producer
    producerGuard = createdProducer.guard
    await producerGuard.verify(signal, true)

    const createdConsumer = await createKafkaConsumer({
      clientId: `om-kafka-retry-consumer-${settings.queueName}`,
      brokers: settings.brokers,
      expectedClusterId: settings.expectedClusterId,
      tls: settings.tls,
      auth: workerAuth,
      timeoutMs,
      groupId: retryGroup,
      sessionTimeoutMs: settings.sessionTimeoutMs,
      heartbeatIntervalMs: settings.heartbeatIntervalMs,
      rebalanceTimeoutMs: settings.maxPollIntervalMs,
      packageName: KAFKA_QUEUE_PACKAGE_NAME,
      queueName: settings.queueName,
      onClusterMismatch: () => failFatal(kafkaError('unavailable', context)),
      onNeedsRevalidation: () => triggerReconnectRevalidation(),
    })
    consumer = createdConsumer.consumer
    consumerGuard = createdConsumer.guard
    await consumerGuard.verify(signal, true)

    consumer.on('consumer:group:rebalance', () => {
      revokeAllPartitions()
    })
    consumer.on('consumer:group:leave', () => {
      revokeAllPartitions()
    })
    consumer.on('consumer:group:lost', () => {
      revokeAllPartitions()
      if (!closing) {
        safeReportKafkaError(kafkaError('unavailable', context), 'queue.kafka_retry_group_lost', context)
        failFatal(kafkaError('unavailable', context))
      }
    })
    consumer.on('consumer:heartbeat:stalled', () => {
      if (!closing) {
        safeReportKafkaError(kafkaError('unavailable', context), 'queue.kafka_retry_heartbeat_stalled', context)
        failFatal(kafkaError('unavailable', context))
      }
    })
    consumer.on('error', (error: unknown) => {
      if (!closing) {
        const summary = redactKafkaErrorSummary(error)
        logger.error('Kafka retry consumer emitted fatal error', {
          queueName: settings.queueName,
          errorName: summary.name,
          errorCode: summary.code,
        })
        safeReportKafkaError(error, 'queue.kafka_retry_consumer_error', context)
        failFatal(kafkaError('unavailable', context))
      }
    })
    consumer.on('consumer:group:join', (payload) => {
      applyAssignments(payload.assignments, payload.generationId ?? consumer!.generationId)
    })

    stream = await withKafkaAbort(
      signal,
      () =>
        consumer!.consume({
          topics: [retryTopic],
          mode: sdk.MessagesStreamModes.COMMITTED,
          fallbackMode: sdk.MessagesStreamFallbackModes.EARLIEST,
          autocommit: false,
          deserializers: {
            key: sdk.stringDeserializers.key,
            headerKey: sdk.stringDeserializers.headerKey,
            headerValue: sdk.stringDeserializers.headerValue,
            value: (data, _headers, messageToConsume) => {
              if (messageToConsume) {
                messageToConsume.metadata = {
                  ...messageToConsume.metadata,
                  omGenerationId: consumer!.generationId,
                  omRebalanceEpoch: rebalanceEpoch,
                }
              }
              return data
            },
          },
        }),
      { abortCode: 'timeout', errorCode: 'unavailable', context },
    )

    if (consumer.assignments && partitions.size === 0) {
      applyAssignments(consumer.assignments, consumer.generationId)
    }

    stream.on('data', (message: Message<string, Buffer, string, string>) => {
      if (closing || settled) return
      const state = partitions.get(message.partition)
      if (!state) return
      const stampedGen = message.metadata?.omGenerationId
      const stampedEpoch = message.metadata?.omRebalanceEpoch
      if (stampedGen !== state.generationId || stampedEpoch !== rebalanceEpoch) {
        return
      }
      state.queue.push(message)
      updateStreamFlow()
      void processPartitionQueue(message.partition, state).catch((error) => {
        safeReportKafkaError(error, 'queue.kafka_retry_queue_unhandled', context)
        failFatal(kafkaError('unavailable', context))
      })
    })

    stream.on('error', (error) => {
      if (!closing) {
        safeReportKafkaError(error, 'queue.kafka_retry_stream_error', context)
        failFatal(kafkaError('unavailable', context))
      }
    })
    stream.on('close', () => {
      if (!closing && !settled) {
        safeReportKafkaError(kafkaError('unavailable', context), 'queue.kafka_retry_stream_closed_unexpectedly', context)
        failFatal(kafkaError('unavailable', context))
      }
    })
  } catch (error) {
    const closeSignal = AbortSignal.timeout(Math.min(timeoutMs, 3_000))
    await closeKafkaClient(stream, closeSignal, context)
    await closeKafkaClient(consumer, closeSignal, context, true)
    await closeKafkaClient(producer, closeSignal, context, true)
    throw error
  }

  return {
    stopped: stoppedResolvers.promise,
    close(closeSignal: AbortSignal) {
      closePromise ??= (async () => {
        closing = true
        revokeAllPartitions()
        stream?.pause()
        await commitChain.catch(() => undefined)
        await closeKafkaClient(stream, closeSignal, context)
        await closeKafkaClient(consumer, closeSignal, context, true)
        await closeKafkaClient(producer, closeSignal, context, true)
        completeClean()
      })()
      return closePromise
    },
  }
}
