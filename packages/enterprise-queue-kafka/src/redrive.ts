import { createLogger } from '@open-mercato/shared/lib/logger'
import {
  closeKafkaClient,
  createKafkaAdmin,
  createKafkaConsumer,
  createKafkaProducer,
  kafkaError,
  loadKafkaSdk,
  redactKafkaErrorSummary,
  safeReportKafkaError,
  withKafkaAbort,
  type Admin,
  type ClusterIdentityGuard,
  type Consumer,
  type GroupAssignment,
  type Message,
  type MessagesStream,
  type Producer,
} from '@open-mercato/enterprise-kafka-kit'
import { buildFreshPublishHeaders, extractEnvelopeMeta } from './headers'
import { KAFKA_QUEUE_PACKAGE_NAME, type KafkaQueueRouteSettings } from './settings'

const logger = createLogger('queue').child({ component: 'kafka-redrive' })

export type KafkaRedriveOptions = {
  settings: KafkaQueueRouteSettings
  timeoutMs: number
  signal: AbortSignal
  limit: number
  isRecoverable(encoded: string): boolean
}

async function readDltWatermarks(
  admin: Admin,
  settings: KafkaQueueRouteSettings,
  signal: AbortSignal,
  context: { packageName: string; queueName: string },
): Promise<{
  partitionIndexes: number[]
  high: Map<number, bigint>
  low: Map<number, bigint>
  committed: Map<number, bigint>
}> {
  const sdk = await loadKafkaSdk()
  const metadata = await withKafkaAbort(
    signal,
    () =>
      admin.metadata({
        topics: [settings.deadLetterTopic, settings.topic],
        autocreateTopics: false,
        forceUpdate: true,
      }),
    { abortCode: 'timeout', errorCode: 'unavailable', context },
  )
  const dltMeta = metadata.topics.get(settings.deadLetterTopic)
  const workMeta = metadata.topics.get(settings.topic)
  if (!dltMeta || dltMeta.partitionsCount < 1 || !workMeta || workMeta.partitionsCount < 1) {
    throw kafkaError('unavailable', context)
  }

  const partitionIndexes = Array.from({ length: dltMeta.partitionsCount }, (_, index) => index)
  const [highTopics, lowTopics, groupOffsets] = await withKafkaAbort(
    signal,
    () =>
      Promise.all([
        admin.listOffsets({
          topics: [
            {
              name: settings.deadLetterTopic,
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
              name: settings.deadLetterTopic,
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
              groupId: settings.redriveConsumerGroup,
              topics: [{ name: settings.deadLetterTopic, partitionIndexes }],
            },
          ],
        }),
      ]),
    { abortCode: 'timeout', errorCode: 'unavailable', context },
  )

  const high = new Map<number, bigint>()
  for (const part of highTopics[0]?.partitions ?? []) {
    high.set(part.partitionIndex, part.offset)
  }
  const low = new Map<number, bigint>()
  for (const part of lowTopics[0]?.partitions ?? []) {
    low.set(part.partitionIndex, part.offset)
  }
  const committed = new Map<number, bigint>()
  for (const groupEntry of groupOffsets) {
    if (groupEntry.groupId !== settings.redriveConsumerGroup) continue
    for (const topicEntry of groupEntry.topics) {
      if (topicEntry.name !== settings.deadLetterTopic) continue
      for (const part of topicEntry.partitions) {
        if (part.committedOffset >= 0n) {
          committed.set(part.partitionIndex, part.committedOffset)
        }
      }
    }
  }
  return { partitionIndexes, high, low, committed }
}

export async function redriveKafkaDeadLetters(options: KafkaRedriveOptions): Promise<number> {
  const { settings, timeoutMs, signal, limit, isRecoverable } = options
  const context = { packageName: KAFKA_QUEUE_PACKAGE_NAME, queueName: settings.queueName }

  if (!settings.operatorAuth) {
    throw kafkaError('unsupported_operation', context)
  }
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw kafkaError('invalid_configuration', context)
  }

  let admin: Admin | undefined
  let producer: Producer<string, Buffer, string, string> | undefined
  let consumer: Consumer<string, Buffer, string, string> | undefined
  let stream: MessagesStream<string, Buffer, string, string> | undefined

  const cleanup = async () => {
    const closeSignal = AbortSignal.timeout(Math.min(timeoutMs, 3_000))
    await closeKafkaClient(stream, closeSignal, context)
    await closeKafkaClient(consumer, closeSignal, context, true)
    await Promise.allSettled([
      closeKafkaClient(producer, closeSignal, context, true),
      closeKafkaClient(admin, closeSignal, context),
    ])
  }

  const ownedPartitions = new Map<
    number,
    { epoch: number; generationId: number; halted: boolean; targetEnd: bigint; nextOffset: bigint }
  >()
  let rebalanceEpoch = 0
  let finished = false
  let moved = 0
  let pendingMessageChain: Promise<void> = Promise.resolve()
  const doneResolvers = Promise.withResolvers<number>()
  let idleTimer: ReturnType<typeof setTimeout> | undefined
  let revalidating = false
  let rejoining = false
  let pendingMessages = 0

  function updateStreamFlow(): void {
    if (!stream) return
    if (finished || revalidating || rejoining || pendingMessages > 0) {
      stream.pause()
    } else {
      stream.resume()
    }
  }

  function clearIdleTimer(): void {
    if (idleTimer) {
      clearTimeout(idleTimer)
      idleTimer = undefined
    }
  }

  function finishOk(): void {
    if (finished) return
    finished = true
    clearIdleTimer()
    stream?.pause()
    doneResolvers.resolve(moved)
  }

  function finishError(err: unknown): void {
    if (finished) return
    finished = true
    clearIdleTimer()
    stream?.pause()
    doneResolvers.reject(err instanceof Error ? err : kafkaError('unavailable', context))
  }

  function revokeLocalOwnership(): void {
    rebalanceEpoch += 1
    for (const state of ownedPartitions.values()) {
      state.epoch += 1
      state.halted = true
    }
    ownedPartitions.clear()
  }

  try {
    const createdAdmin = await createKafkaAdmin({
      clientId: `om-kafka-redrive-admin-${settings.queueName}`,
      brokers: settings.brokers,
      expectedClusterId: settings.expectedClusterId,
      tls: settings.tls,
      auth: settings.operatorAuth,
      timeoutMs,
      packageName: KAFKA_QUEUE_PACKAGE_NAME,
      queueName: settings.queueName,
      onClusterMismatch: () => finishError(kafkaError('unavailable', context)),
    })
    admin = createdAdmin.admin
    const adminGuard = createdAdmin.guard
    await adminGuard.verify(signal, true)

    const initialWatermarks = await readDltWatermarks(admin, settings, signal, context)
    const hasAnyLag = initialWatermarks.partitionIndexes.some((partition) => {
      const high = initialWatermarks.high.get(partition) ?? 0n
      const low = initialWatermarks.low.get(partition) ?? 0n
      const committed = initialWatermarks.committed.get(partition)
      const floor = committed !== undefined && committed > low ? committed : low
      return high > floor
    })
    if (!hasAnyLag) {
      return 0
    }

    const createdProducer = await createKafkaProducer({
      clientId: `om-kafka-redrive-producer-${settings.queueName}`,
      brokers: settings.brokers,
      expectedClusterId: settings.expectedClusterId,
      tls: settings.tls,
      auth: settings.operatorAuth,
      timeoutMs,
      compression: settings.compression,
      packageName: KAFKA_QUEUE_PACKAGE_NAME,
      queueName: settings.queueName,
      onClusterMismatch: () => finishError(kafkaError('unavailable', context)),
    })
    producer = createdProducer.producer
    const producerGuard: ClusterIdentityGuard = createdProducer.guard
    await producerGuard.verify(signal, true)

    const sdk = await loadKafkaSdk()
    const redriveSessionTimeoutMs = Math.min(settings.sessionTimeoutMs, 6_000)
    const redriveHeartbeatMs = Math.min(settings.heartbeatIntervalMs, Math.floor(redriveSessionTimeoutMs / 3))
    const redriveRebalanceTimeoutMs = Math.min(settings.maxPollIntervalMs, 6_000)

    const createdConsumer = await createKafkaConsumer({
      clientId: `om-kafka-redrive-consumer-${settings.queueName}`,
      brokers: settings.brokers,
      expectedClusterId: settings.expectedClusterId,
      tls: settings.tls,
      auth: settings.operatorAuth,
      timeoutMs,
      groupId: settings.redriveConsumerGroup,
      sessionTimeoutMs: redriveSessionTimeoutMs,
      heartbeatIntervalMs: redriveHeartbeatMs,
      rebalanceTimeoutMs: redriveRebalanceTimeoutMs,
      packageName: KAFKA_QUEUE_PACKAGE_NAME,
      queueName: settings.queueName,
      onClusterMismatch: () => finishError(kafkaError('unavailable', context)),
      onNeedsRevalidation: () => {
        if (finished || revalidating || !consumerGuard) return
        revalidating = true
        updateStreamFlow()
        void consumerGuard
          .verify(signal, true)
          .then(() => {
            if (finished) return
            revalidating = false
            updateStreamFlow()
          })
          .catch((error) => {
            if (finished) return
            safeReportKafkaError(error, 'queue.kafka_redrive_revalidation_failed', context)
            finishError(kafkaError('unavailable', context))
          })
      },
    })
    consumer = createdConsumer.consumer
    const consumerGuard: ClusterIdentityGuard = createdConsumer.guard
    await consumerGuard.verify(signal, true)

    function allOwnedPartitionsDone(): boolean {
      if (moved >= limit) return true
      if (ownedPartitions.size === 0) return false
      for (const state of ownedPartitions.values()) {
        if (!state.halted && state.nextOffset < state.targetEnd) {
          return false
        }
      }
      return true
    }

    function resetIdleTimer(): void {
      clearIdleTimer()
      if (finished) return
      idleTimer = setTimeout(() => {
        if (finished) return
        void (async () => {
          try {
            await adminGuard.verify(signal)
            const fresh = await readDltWatermarks(admin!, settings, signal, context)
            let hasRemaining = false
            for (const [partition, state] of ownedPartitions.entries()) {
              if (state.halted) continue
              const low = fresh.low.get(partition) ?? 0n
              const committed = fresh.committed.get(partition)
              const floor = committed !== undefined && committed > low ? committed : low
              if (floor > state.nextOffset) {
                state.nextOffset = floor
              }
              if (state.nextOffset < state.targetEnd) {
                hasRemaining = true
              }
            }
            if (!hasRemaining || allOwnedPartitionsDone()) {
              finishOk()
            } else {
              resetIdleTimer()
            }
          } catch (error) {
            safeReportKafkaError(error, 'queue.kafka_redrive_watermark_check_failed', context)
            finishError(error)
          }
        })()
      }, 1_500)
      idleTimer.unref()
    }

    function applyJoinAssignments(
      assignments: GroupAssignment[] | undefined,
      generationId: number,
      watermarks = initialWatermarks,
    ): void {
      revokeLocalOwnership()
      const assigned: number[] = []
      for (const assignment of assignments ?? []) {
        if (assignment.topic === settings.deadLetterTopic) {
          for (const partition of assignment.partitions) assigned.push(partition)
        }
      }
      if (assigned.length === 0) {
        finishOk()
        return
      }
      for (const partition of assigned) {
        const high = watermarks.high.get(partition) ?? 0n
        const low = watermarks.low.get(partition) ?? 0n
        const committed = watermarks.committed.get(partition)
        const floor = committed !== undefined && committed > low ? committed : low
        ownedPartitions.set(partition, {
          epoch: 1,
          generationId,
          halted: floor >= high,
          targetEnd: high,
          nextOffset: floor,
        })
      }
      if (allOwnedPartitionsDone()) {
        finishOk()
      } else {
        resetIdleTimer()
      }
    }

    function isOwnerCurrent(partition: number, epoch: number, generationId: number): boolean {
      if (finished || signal.aborted) return false
      if (!consumer || consumerGuard.isPoisoned() || producerGuard.isPoisoned() || adminGuard.isPoisoned()) {
        return false
      }
      const state = ownedPartitions.get(partition)
      return Boolean(
        state &&
        !state.halted &&
        state.epoch === epoch &&
        state.generationId === generationId &&
        consumer.generationId === generationId,
      )
    }

    let joinCount = 0
    consumer.on('consumer:group:rebalance', () => {
      rejoining = true
      revokeLocalOwnership()
      updateStreamFlow()
    })
    consumer.on('consumer:group:leave', () => {
      revokeLocalOwnership()
    })
    consumer.on('consumer:group:lost', () => {
      revokeLocalOwnership()
      if (!finished) {
        safeReportKafkaError(kafkaError('unavailable', context), 'queue.kafka_redrive_group_lost', context)
        finishError(kafkaError('unavailable', context))
      }
    })
    consumer.on('consumer:heartbeat:stalled', () => {
      if (!finished) {
        safeReportKafkaError(kafkaError('unavailable', context), 'queue.kafka_redrive_heartbeat_stalled', context)
        finishError(kafkaError('unavailable', context))
      }
    })
    consumer.on('error', (error: unknown) => {
      if (!finished) {
        const summary = redactKafkaErrorSummary(error)
        logger.error('Kafka redrive consumer emitted fatal error', {
          queueName: settings.queueName,
          errorName: summary.name,
          errorCode: summary.code,
        })
        safeReportKafkaError(error, 'queue.kafka_redrive_consumer_error', context)
        finishError(kafkaError('unavailable', context))
      }
    })
    consumer.on('consumer:group:join', (payload) => {
      if (finished) return
      joinCount += 1
      const joinedGeneration = payload.generationId ?? consumer!.generationId
      if (joinCount === 1) {
        rejoining = false
        applyJoinAssignments(payload.assignments, joinedGeneration, initialWatermarks)
        updateStreamFlow()
        return
      }
      // On subsequent rebalance joins, refresh committed offsets so nextOffset reflects prior owners' progress.
      rejoining = true
      updateStreamFlow()
      void readDltWatermarks(admin!, settings, signal, context)
        .then((fresh) => {
          if (finished || consumer!.generationId !== joinedGeneration) return
          rejoining = false
          applyJoinAssignments(payload.assignments, joinedGeneration, fresh)
          updateStreamFlow()
        })
        .catch((error) => {
          if (finished) return
          safeReportKafkaError(error, 'queue.kafka_redrive_rejoin_watermark_failed', context)
          finishError(error)
        })
    })

    const onAbort = () => {
      revokeLocalOwnership()
      finishError(kafkaError('timeout', context))
    }
    signal.addEventListener('abort', onAbort, { once: true })

    try {
      stream = await withKafkaAbort(
        signal,
        () =>
          consumer!.consume({
            topics: [settings.deadLetterTopic],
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

      if (consumer.assignments && ownedPartitions.size === 0 && !finished) {
        applyJoinAssignments(consumer.assignments, consumer.generationId, initialWatermarks)
      }
      updateStreamFlow()

      if (!finished) {
        stream.on('data', (message: Message<string, Buffer, string, string>) => {
          if (finished || signal.aborted) return
          const current = ownedPartitions.get(message.partition)
          if (!current) return
          const stampedGen = message.metadata?.omGenerationId
          const stampedEpoch = message.metadata?.omRebalanceEpoch
          if (stampedGen !== current.generationId || stampedEpoch !== rebalanceEpoch) {
            return
          }
          pendingMessages += 1
          updateStreamFlow()
          clearIdleTimer()
          pendingMessageChain = pendingMessageChain.then(async () => {
            try {
              if (finished || signal.aborted) return
              const state = ownedPartitions.get(message.partition)
              if (!state || state.halted) return

              const capturedEpoch = state.epoch
              const capturedGeneration = state.generationId
              if (!isOwnerCurrent(message.partition, capturedEpoch, capturedGeneration)) {
                return
              }
              if (message.offset < state.nextOffset) {
                return
              }

              const rawValue = Buffer.isBuffer(message.value)
                ? message.value
                : Buffer.from(message.value ?? '')
              const encoded =
                rawValue.length <= settings.maxPayloadBytes ? rawValue.toString('utf8') : null

              if (encoded === null || !isRecoverable(encoded)) {
                logger.warn('Kafka redrive encountered malformed DLT record', {
                  queueName: settings.queueName,
                  topic: settings.deadLetterTopic,
                  partition: message.partition,
                  offset: message.offset.toString(),
                  reason: 'malformed_dlt_record',
                  skipMalformed: settings.redriveSkipMalformed,
                })
                safeReportKafkaError(
                  kafkaError('invalid_envelope', context),
                  'queue.kafka_malformed_dlt_record',
                  {
                    queueName: settings.queueName,
                    partition: message.partition,
                    offset: message.offset.toString(),
                    reason: 'malformed_dlt_record',
                  },
                )

                if (!settings.redriveSkipMalformed) {
                  state.halted = true
                  return
                }

                await consumerGuard.verify(signal)
                if (!isOwnerCurrent(message.partition, capturedEpoch, capturedGeneration)) return
                try {
                  await withKafkaAbort(
                    signal,
                    () =>
                      consumer!.commit({
                        offsets: [
                          {
                            topic: settings.deadLetterTopic,
                            partition: message.partition,
                            offset: message.offset + 1n,
                            leaderEpoch: message.leaderEpoch,
                          },
                        ],
                      }),
                    { abortCode: 'timeout', errorCode: 'unavailable', context },
                  )
                } catch (commitError) {
                  if (!isOwnerCurrent(message.partition, capturedEpoch, capturedGeneration)) return
                  throw commitError
                }
                state.nextOffset = message.offset + 1n
                return
              }

              const meta = extractEnvelopeMeta(encoded, settings.partitionKey)
              const headers = buildFreshPublishHeaders(settings.queueName, meta, {
                redrivenFromDlt: true,
              })

              await producerGuard.verify(signal)
              if (!isOwnerCurrent(message.partition, capturedEpoch, capturedGeneration)) return

              await withKafkaAbort(
                signal,
                () =>
                  producer!.send({
                    messages: [
                      {
                        topic: settings.topic,
                        key: meta.partitionKey || undefined,
                        value: rawValue,
                        headers,
                      },
                    ],
                  }),
                { abortCode: 'timeout', errorCode: 'unavailable', context },
              )

              await consumerGuard.verify(signal)
              if (!isOwnerCurrent(message.partition, capturedEpoch, capturedGeneration)) return

              try {
                await withKafkaAbort(
                  signal,
                  () =>
                    consumer!.commit({
                      offsets: [
                        {
                          topic: settings.deadLetterTopic,
                          partition: message.partition,
                          offset: message.offset + 1n,
                          leaderEpoch: message.leaderEpoch,
                        },
                      ],
                    }),
                  { abortCode: 'timeout', errorCode: 'unavailable', context },
                )
              } catch (commitError) {
                // Rebalance revoked ownership while publish/commit was in flight: do not abort other owned partitions.
                if (!isOwnerCurrent(message.partition, capturedEpoch, capturedGeneration)) return
                throw commitError
              }

              moved += 1
              state.nextOffset = message.offset + 1n
            } catch (error) {
              finishError(error)
            } finally {
              pendingMessages = Math.max(0, pendingMessages - 1)
              if (!finished) {
                if (moved >= limit || allOwnedPartitionsDone()) {
                  finishOk()
                } else if (pendingMessages === 0 && !rejoining && ownedPartitions.size > 0) {
                  resetIdleTimer()
                }
              }
              updateStreamFlow()
            }
          })
        })

        stream.on('error', (error) => {
          if (!finished) {
            safeReportKafkaError(error, 'queue.kafka_redrive_stream_error', context)
            finishError(error)
          }
        })
        stream.on('close', () => {
          if (!finished) {
            safeReportKafkaError(kafkaError('unavailable', context), 'queue.kafka_redrive_stream_closed_unexpectedly', context)
            finishError(kafkaError('unavailable', context))
          }
        })
      }

      const result = await doneResolvers.promise
      await pendingMessageChain.catch(() => undefined)
      return result
    } finally {
      clearIdleTimer()
      signal.removeEventListener('abort', onAbort)
    }
  } finally {
    await cleanup()
  }
}
