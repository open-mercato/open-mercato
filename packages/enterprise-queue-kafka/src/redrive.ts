import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  closeKafkaClient,
  createKafkaAdmin,
  createKafkaConsumer,
  createKafkaProducer,
  kafkaError,
  loadKafkaSdk,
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
    })
    consumer = createdConsumer.consumer
    const consumerGuard: ClusterIdentityGuard = createdConsumer.guard
    await consumerGuard.verify(signal, true)

    // Partition ownership tracking for exclusive broker-coordinated redrive.
    const ownedPartitions = new Map<number, { epoch: number; generationId: number; halted: boolean; targetEnd: bigint; nextOffset: bigint }>()
    let finished = false
    let moved = 0
    let pendingMessageChain: Promise<void> = Promise.resolve()
    const doneResolvers = Promise.withResolvers<number>()
    let idleTimer: ReturnType<typeof setTimeout> | undefined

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
      for (const state of ownedPartitions.values()) {
        state.epoch += 1
        state.halted = true
      }
      ownedPartitions.clear()
    }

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
            const fresh = await readDltWatermarks(admin!, settings, AbortSignal.timeout(2_000), context)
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
          } catch {
            if (!finished) finishOk()
          }
        })()
      }, 1_500)
      idleTimer.unref()
    }

    function applyJoinAssignments(assignments: GroupAssignment[] | undefined, generationId: number): void {
      revokeLocalOwnership()
      const assigned: number[] = []
      for (const assignment of assignments ?? []) {
        if (assignment.topic === settings.deadLetterTopic) {
          for (const p of assignment.partitions) assigned.push(p)
        }
      }
      if (assigned.length === 0) {
        // Another concurrent redrive owns all partitions.
        finishOk()
        return
      }
      for (const partition of assigned) {
        const high = initialWatermarks.high.get(partition) ?? 0n
        const low = initialWatermarks.low.get(partition) ?? 0n
        const committed = initialWatermarks.committed.get(partition)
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
      if (!consumer || consumerGuard.isPoisoned() || producerGuard.isPoisoned()) return false
      const state = ownedPartitions.get(partition)
      return Boolean(
        state &&
        !state.halted &&
        state.epoch === epoch &&
        state.generationId === generationId &&
        consumer.generationId === generationId,
      )
    }

    consumer.on('consumer:group:rebalance', () => {
      revokeLocalOwnership()
      stream?.pause()
    })
    consumer.on('consumer:group:leave', () => {
      revokeLocalOwnership()
    })
    consumer.on('consumer:group:lost', () => {
      revokeLocalOwnership()
    })
    consumer.on('consumer:group:join', (payload) => {
      if (finished) return
      applyJoinAssignments(payload.assignments, payload.generationId ?? consumer!.generationId)
      if (!finished) {
        stream?.resume()
      }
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
          }),
        { abortCode: 'timeout', errorCode: 'unavailable', context },
      )

      if (consumer.assignments && ownedPartitions.size === 0 && !finished) {
        applyJoinAssignments(consumer.assignments, consumer.generationId)
      }

      if (!finished) {
        stream.on('data', (message: Message<string, Buffer, string, string>) => {
          if (finished || signal.aborted) return
          stream?.pause()
          clearIdleTimer()
          pendingMessageChain = pendingMessageChain.then(async () => {
            if (finished || signal.aborted) return
            const state = ownedPartitions.get(message.partition)
            if (!state || state.halted) {
              if (!finished && !allOwnedPartitionsDone()) {
                resetIdleTimer()
                stream?.resume()
              } else {
                finishOk()
              }
              return
            }

            const capturedEpoch = state.epoch
            const capturedGeneration = state.generationId

            if (!isOwnerCurrent(message.partition, capturedEpoch, capturedGeneration)) {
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
              getTelemetryRuntime()?.reportError(kafkaError('invalid_envelope', context), {
                module: 'queue',
                code: 'queue.kafka_malformed_dlt_record',
                attributes: {
                  queueName: settings.queueName,
                  partition: message.partition,
                  offset: message.offset.toString(),
                  reason: 'malformed_dlt_record',
                },
              })

              if (!settings.redriveSkipMalformed) {
                // Fail-closed: halt this partition immediately before reading or publishing any subsequent record.
                state.halted = true
                if (allOwnedPartitionsDone()) {
                  finishOk()
                } else {
                  resetIdleTimer()
                  stream?.resume()
                }
                return
              }

              // Explicit skip mode: commit past the malformed offset and continue.
              if (!isOwnerCurrent(message.partition, capturedEpoch, capturedGeneration)) return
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
              state.nextOffset = message.offset + 1n
              if (allOwnedPartitionsDone()) {
                finishOk()
              } else {
                resetIdleTimer()
                stream?.resume()
              }
              return
            }

            // Recoverable record: republish preserving original jobId, then commit immediately.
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
                      key: meta.partitionKey,
                      value: rawValue,
                      headers,
                    },
                  ],
                }),
              { abortCode: 'timeout', errorCode: 'unavailable', context },
            )

            // Re-verify ownership before committing so a stale owner never commits.
            if (!isOwnerCurrent(message.partition, capturedEpoch, capturedGeneration)) return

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

            moved += 1
            state.nextOffset = message.offset + 1n

            if (moved >= limit || allOwnedPartitionsDone()) {
              finishOk()
            } else {
              resetIdleTimer()
              stream?.resume()
            }
          }).catch((error) => {
            finishError(error)
          })
        })

        stream.on('error', (error) => {
          if (!finished) {
            finishError(error)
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
