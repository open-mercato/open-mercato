import { setTimeout as sleep } from 'node:timers/promises'
import type { QueueDriverConsumer, QueueDriverConsumerOptions, QueueDriverDisposition } from '@open-mercato/queue/driver'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  closeKafkaClient,
  createKafkaAdmin,
  createKafkaConsumer,
  createKafkaProducer,
  kafkaError,
  loadKafkaSdk,
  redactKafkaErrorSummary,
  withKafkaAbort,
  type Admin,
  type ClusterIdentityGuard,
  type Consumer,
  type GroupAssignment,
  type Message,
  type MessagesStream,
  type Producer,
} from '@open-mercato/enterprise-kafka-kit'
import {
  buildDeadLetterHeaders,
  buildRetryHeaders,
  parseAttemptHeader,
} from './headers'
import { startRetryForwarder, type RetryForwarderHandle } from './retry-forwarder'
import { KAFKA_QUEUE_PACKAGE_NAME, type KafkaQueueRouteSettings } from './settings'
import { PartitionWatermarkTracker } from './watermark'

const logger = createLogger('queue').child({ component: 'kafka-worker' })
const COMMIT_FLUSH_INTERVAL_MS = 250
const MAX_CONSECUTIVE_SETTLEMENT_FAILURES = 8

type PartitionState = {
  epoch: number
  generationId: number
  controller: AbortController
  watermark: PartitionWatermarkTracker
  pending: Array<Message<string, Buffer, string, string>>
  inFlight: number
}

export type StartKafkaConsumerOptions = QueueDriverConsumerOptions & {
  settings: KafkaQueueRouteSettings
  timeoutMs: number
}

async function verifyWorkerTopics(
  admin: Admin,
  guard: ClusterIdentityGuard,
  settings: KafkaQueueRouteSettings,
  signal: AbortSignal,
): Promise<void> {
  const context = { packageName: KAFKA_QUEUE_PACKAGE_NAME, queueName: settings.queueName }
  await guard.verify(signal, true)
  const requiredTopics = [
    settings.topic,
    settings.deadLetterTopic,
    ...(settings.retryTopic ? [settings.retryTopic] : []),
  ]
  const metadata = await withKafkaAbort(
    signal,
    () => admin.metadata({ topics: requiredTopics, autocreateTopics: false, forceUpdate: true }),
    { abortCode: 'timeout', errorCode: 'unavailable', context },
  )
  for (const topic of requiredTopics) {
    const info = metadata.topics.get(topic)
    if (!info || info.partitionsCount < 1) {
      throw kafkaError('unavailable', context)
    }
  }
  if (settings.verifyBrokerConfig) {
    const sdk = await loadKafkaSdk()
    const configs = await withKafkaAbort(
      signal,
      () =>
        admin.describeConfigs({
          resources: [
            {
              resourceType: sdk.ConfigResourceTypes.TOPIC,
              resourceName: settings.deadLetterTopic,
              configurationKeys: ['retention.ms'],
            },
          ],
        }),
      { abortCode: 'timeout', errorCode: 'unavailable', context },
    )
    const retentionEntry = configs[0]?.configs.find((entry) => entry.name === 'retention.ms')
    const retentionValue = retentionEntry?.value !== null && retentionEntry?.value !== undefined
      ? Number(retentionEntry.value)
      : Number.NaN
    if (
      !Number.isFinite(retentionValue) ||
      (retentionValue !== -1 && retentionValue < settings.deadLetterRetentionMs)
    ) {
      throw kafkaError('incompatible_route', context)
    }
  }
}

export async function startKafkaConsumer(options: StartKafkaConsumerOptions): Promise<QueueDriverConsumer> {
  const { settings, timeoutMs, signal, concurrency, deliver } = options
  const context = { packageName: KAFKA_QUEUE_PACKAGE_NAME, queueName: settings.queueName }
  const maxPerPartition = Math.min(settings.maxInFlightPerPartition, concurrency)
  const workerAuth = settings.consumerAuth ?? settings.auth

  const stoppedResolvers = Promise.withResolvers<void>()
  let settled = false
  let closing = false
  let totalInFlight = 0
  let consecutiveSettlementFailures = 0
  let drainResolvers: PromiseWithResolvers<void> | null = null

  const partitions = new Map<number, PartitionState>()
  let commitTimer: ReturnType<typeof setInterval> | undefined
  let commitInFlight = false
  let stream: MessagesStream<string, Buffer, string, string> | undefined
  let consumer: Consumer<string, Buffer, string, string> | undefined
  let consumerGuard: ClusterIdentityGuard | undefined
  let producer: Producer<string, Buffer, string, string> | undefined
  let producerGuard: ClusterIdentityGuard | undefined
  let retryForwarder: RetryForwarderHandle | undefined

  function maybeResolveDrain(): void {
    if (totalInFlight === 0 && drainResolvers) {
      drainResolvers.resolve()
      drainResolvers = null
    }
  }

  function failFatal(err: unknown): void {
    if (settled) return
    settled = true
    closing = true
    if (commitTimer) {
      clearInterval(commitTimer)
      commitTimer = undefined
    }
    revokeAllPartitions(false)
    stream?.pause()
    stoppedResolvers.reject(err instanceof Error ? err : kafkaError('unavailable', context))
  }

  function completeClean(): void {
    if (settled) return
    settled = true
    if (commitTimer) {
      clearInterval(commitTimer)
      commitTimer = undefined
    }
    stoppedResolvers.resolve()
  }

  function isOwnerCurrent(partition: number, epoch: number, generationId: number): boolean {
    if (settled) return false
    if (!consumer || consumerGuard?.isPoisoned() || producerGuard?.isPoisoned()) return false
    const state = partitions.get(partition)
    return Boolean(
      state &&
      state.epoch === epoch &&
      state.generationId === generationId &&
      consumer.generationId === generationId,
    )
  }

  function collectPendingCommits(expectedGeneration?: number) {
    const offsets: Array<{ topic: string; partition: number; offset: bigint; leaderEpoch: number }> = []
    for (const [partition, state] of partitions.entries()) {
      if (expectedGeneration !== undefined && state.generationId !== expectedGeneration) continue
      const pending = state.watermark.getPendingCommit()
      if (pending) {
        offsets.push({
          topic: settings.topic,
          partition,
          offset: pending.offset,
          leaderEpoch: pending.leaderEpoch,
        })
      }
    }
    return offsets
  }

  async function flushPendingCommits(commitSignal?: AbortSignal, expectedGeneration?: number): Promise<void> {
    if (!consumer || consumerGuard?.isPoisoned()) return
    const targetGeneration = expectedGeneration ?? consumer.generationId
    const offsets = collectPendingCommits(targetGeneration)
    if (offsets.length === 0) return
    if (consumer.generationId !== targetGeneration) return
    const boundedSignal = commitSignal ?? AbortSignal.timeout(Math.min(timeoutMs, 3_000))
    try {
      await withKafkaAbort(
        boundedSignal,
        () => consumer!.commit({ offsets }),
        { abortCode: 'timeout', errorCode: 'unavailable', context },
      )
      for (const entry of offsets) {
        const state = partitions.get(entry.partition)
        if (state && state.generationId === targetGeneration) {
          state.watermark.markCommitted(entry.offset)
        }
      }
    } catch {
      // Stale generation or transient coordinator error: uncommitted offsets remain safe for redelivery.
    }
  }

  function revokeAllPartitions(attemptFlush: boolean): void {
    const currentGen = consumer?.generationId
    const pendingOffsets = attemptFlush && currentGen !== undefined ? collectPendingCommits(currentGen) : []
    for (const state of partitions.values()) {
      state.epoch += 1
      state.pending.length = 0
      state.controller.abort()
      state.controller = new AbortController()
      state.watermark.reset()
    }
    if (attemptFlush && pendingOffsets.length > 0 && consumer && currentGen !== undefined && consumer.generationId === currentGen && !consumerGuard?.isPoisoned()) {
      // Best-effort synchronous kickoff to commit already-settled contiguous offsets before revocation finishes.
      void consumer.commit({ offsets: pendingOffsets }).catch(() => undefined)
    }
  }

  function applyAssignments(assignments: GroupAssignment[] | undefined, generationId: number): void {
    const owned = new Set<number>()
    for (const assignment of assignments ?? []) {
      if (assignment.topic === settings.topic) {
        for (const p of assignment.partitions) owned.add(p)
      }
    }
    for (const [partition, state] of partitions.entries()) {
      if (!owned.has(partition)) {
        state.epoch += 1
        state.pending.length = 0
        state.controller.abort()
        state.watermark.reset()
        partitions.delete(partition)
      } else {
        state.epoch += 1
        state.generationId = generationId
        state.pending.length = 0
        state.controller.abort()
        state.controller = new AbortController()
        state.watermark.reset()
      }
    }
    for (const partition of owned) {
      if (!partitions.has(partition)) {
        partitions.set(partition, {
          epoch: 1,
          generationId,
          controller: new AbortController(),
          watermark: new PartitionWatermarkTracker(),
          pending: [],
          inFlight: 0,
        })
      }
    }
    updateStreamFlow()
  }

  function updateStreamFlow(): void {
    if (!stream || closing || settled) return
    let hasQueued = false
    for (const state of partitions.values()) {
      if (state.pending.length > 0) {
        hasQueued = true
        break
      }
    }
    if (totalInFlight >= concurrency || hasQueued) {
      stream.pause()
    } else {
      stream.resume()
    }
  }

  function pumpPending(): void {
    if (closing || settled) return
    let dispatched = true
    while (dispatched && totalInFlight < concurrency) {
      dispatched = false
      for (const [partition, state] of partitions.entries()) {
        if (totalInFlight >= concurrency) break
        if (state.inFlight < maxPerPartition && state.pending.length > 0) {
          const message = state.pending.shift()!
          dispatchMessage(partition, state, message)
          dispatched = true
        }
      }
    }
    updateStreamFlow()
  }

  async function produceWithFencing(
    partition: number,
    capturedEpoch: number,
    capturedGeneration: number,
    epochSignal: AbortSignal,
    topic: string,
    key: string,
    value: Buffer,
    headers: Record<string, string>,
  ): Promise<boolean> {
    let attempts = 0
    while (true) {
      if (!isOwnerCurrent(partition, capturedEpoch, capturedGeneration)) return false
      try {
        const opSignal = AbortSignal.any([epochSignal, AbortSignal.timeout(timeoutMs)])
        await producerGuard!.verify(opSignal)
        if (!isOwnerCurrent(partition, capturedEpoch, capturedGeneration)) return false
        await withKafkaAbort(
          opSignal,
          () =>
            producer!.send({
              messages: [{ topic, key, value, headers }],
            }),
          { abortCode: 'timeout', errorCode: 'unavailable', context },
        )
        consecutiveSettlementFailures = 0
        return isOwnerCurrent(partition, capturedEpoch, capturedGeneration)
      } catch (error) {
        if (!isOwnerCurrent(partition, capturedEpoch, capturedGeneration)) return false
        attempts += 1
        consecutiveSettlementFailures += 1
        const summary = redactKafkaErrorSummary(error)
        logger.error('Kafka worker failed to settle record to retry/DLT', {
          queueName: settings.queueName,
          attempts,
          consecutiveSettlementFailures,
          errorName: summary.name,
          errorCode: summary.code,
        })
        getTelemetryRuntime()?.reportError(kafkaError('unavailable', context), {
          module: 'queue',
          code: 'queue.kafka_settlement_failed',
          attributes: context,
        })
        if (consecutiveSettlementFailures >= MAX_CONSECUTIVE_SETTLEMENT_FAILURES) {
          throw kafkaError('unavailable', context)
        }
        const baseBackoff = Math.min(200 * 2 ** (attempts - 1), 2_000)
        const jittered = Math.round(baseBackoff * (0.8 + Math.random() * 0.4))
        try {
          await sleep(jittered, undefined, { signal: epochSignal })
        } catch {
          return false
        }
      }
    }
  }

  async function settleDisposition(
    partition: number,
    state: PartitionState,
    capturedEpoch: number,
    capturedGeneration: number,
    epochSignal: AbortSignal,
    message: Message<string, Buffer, string, string>,
    rawValue: Buffer,
    encoded: string | null,
    initialAttempt: number,
    initialDisposition: QueueDriverDisposition,
  ): Promise<void> {
    let disposition = initialDisposition
    let attempt = initialAttempt

    // Bounded in-process retries when retryTopic is omitted.
    if (disposition === 'retry' && !settings.retryTopic) {
      while (disposition === 'retry' && attempt < settings.deliveryLimit) {
        if (!isOwnerCurrent(partition, capturedEpoch, capturedGeneration)) return
        try {
          await sleep(settings.inProcessBackoffMs, undefined, { signal: epochSignal })
        } catch {
          return
        }
        if (!isOwnerCurrent(partition, capturedEpoch, capturedGeneration)) return
        attempt += 1
        if (encoded === null) {
          disposition = 'quarantine'
          break
        }
        disposition = await deliver(encoded, attempt)
      }
    }

    if (!isOwnerCurrent(partition, capturedEpoch, capturedGeneration)) {
      // Partition was revoked while handler ran: suppress both offset commit AND retry/DLT produce.
      return
    }

    if (disposition === 'ack') {
      state.watermark.settle(message.offset)
      consecutiveSettlementFailures = 0
      if (maxPerPartition === 1) {
        await flushPendingCommits(undefined, capturedGeneration)
      }
      return
    }

    if (disposition === 'retry' && settings.retryTopic && attempt < settings.deliveryLimit) {
      const retryHeaders = buildRetryHeaders(
        message.headers,
        settings.queueName,
        attempt + 1,
        Date.now() + settings.retryDelayMs!,
      )
      const produced = await produceWithFencing(
        partition,
        capturedEpoch,
        capturedGeneration,
        epochSignal,
        settings.retryTopic,
        message.key ?? '',
        rawValue,
        retryHeaders,
      )
      if (!produced) return
      state.watermark.settle(message.offset)
      consecutiveSettlementFailures = 0
      if (maxPerPartition === 1) {
        await flushPendingCommits(undefined, capturedGeneration)
      }
      return
    }

    // Terminal failure (quarantine or deliveryLimit exhausted): confirmed DLT produce before offset settlement.
    const dlqReason: 'quarantine' | 'delivery_limit_exceeded' =
      disposition === 'quarantine' ? 'quarantine' : 'delivery_limit_exceeded'
    const dlqHeaders = buildDeadLetterHeaders({
      sourceHeaders: message.headers,
      queueName: settings.queueName,
      reason: dlqReason,
      attempt,
      originalTopic: settings.topic,
      originalPartition: partition,
      originalOffset: message.offset,
    })
    const produced = await produceWithFencing(
      partition,
      capturedEpoch,
      capturedGeneration,
      epochSignal,
      settings.deadLetterTopic,
      message.key ?? '',
      rawValue,
      dlqHeaders,
    )
    if (!produced) return
    state.watermark.settle(message.offset)
    consecutiveSettlementFailures = 0
    if (maxPerPartition === 1) {
      await flushPendingCommits(undefined, capturedGeneration)
    }
  }

  function dispatchMessage(
    partition: number,
    state: PartitionState,
    message: Message<string, Buffer, string, string>,
  ): void {
    const capturedEpoch = state.epoch
    const capturedGeneration = state.generationId
    const epochSignal = state.controller.signal

    state.inFlight += 1
    totalInFlight += 1
    state.watermark.admit(message.offset, message.leaderEpoch)
    updateStreamFlow()

    void (async () => {
      try {
        if (!isOwnerCurrent(partition, capturedEpoch, capturedGeneration)) return
        const rawValue = Buffer.isBuffer(message.value)
          ? message.value
          : Buffer.from(message.value ?? '')
        const attempt = parseAttemptHeader(message.headers)
        const encoded = rawValue.length <= settings.maxPayloadBytes ? rawValue.toString('utf8') : null
        const disposition: QueueDriverDisposition =
          encoded === null ? 'quarantine' : await deliver(encoded, attempt)

        await settleDisposition(
          partition,
          state,
          capturedEpoch,
          capturedGeneration,
          epochSignal,
          message,
          rawValue,
          encoded,
          attempt,
          disposition,
        )
      } catch {
        if (!isOwnerCurrent(partition, capturedEpoch, capturedGeneration)) return
        // Bounded settlement retries exhausted: fail stopped without committing source offset.
        failFatal(kafkaError('unavailable', context))
      } finally {
        state.inFlight = Math.max(0, state.inFlight - 1)
        totalInFlight = Math.max(0, totalInFlight - 1)
        maybeResolveDrain()
        pumpPending()
      }
    })()
  }

  let verifyAdmin: Admin | undefined
  try {
    // 1. Startup topic existence (+ optional DLT retention) & cluster identity check
    const createdAdmin = await createKafkaAdmin({
      clientId: `om-kafka-worker-admin-${settings.queueName}`,
      brokers: settings.brokers,
      expectedClusterId: settings.expectedClusterId,
      tls: settings.tls,
      auth: workerAuth,
      timeoutMs,
      packageName: KAFKA_QUEUE_PACKAGE_NAME,
      queueName: settings.queueName,
    })
    verifyAdmin = createdAdmin.admin
    await verifyWorkerTopics(verifyAdmin, createdAdmin.guard, settings, signal)
    await closeKafkaClient(verifyAdmin, AbortSignal.timeout(Math.min(timeoutMs, 3_000)), context)
    verifyAdmin = undefined

    // 2. Worker producer for retry & DLT handoffs (acks: -1, idempotent)
    const createdProducer = await createKafkaProducer({
      clientId: `om-kafka-worker-producer-${settings.queueName}`,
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

    // 3. Optional forward-only retry topic consumer
    if (settings.retryTopic) {
      retryForwarder = await startRetryForwarder({
        settings,
        timeoutMs,
        signal,
      })
      void retryForwarder.stopped.catch((err) => {
        if (!closing) failFatal(err)
      })
    }

    // 4. Primary work consumer
    const sdk = await loadKafkaSdk()
    const createdConsumer = await createKafkaConsumer({
      clientId: `om-kafka-worker-consumer-${settings.queueName}`,
      brokers: settings.brokers,
      expectedClusterId: settings.expectedClusterId,
      tls: settings.tls,
      auth: workerAuth,
      timeoutMs,
      groupId: settings.consumerGroup,
      sessionTimeoutMs: settings.sessionTimeoutMs,
      heartbeatIntervalMs: settings.heartbeatIntervalMs,
      rebalanceTimeoutMs: settings.maxPollIntervalMs,
      packageName: KAFKA_QUEUE_PACKAGE_NAME,
      queueName: settings.queueName,
      onClusterMismatch: () => failFatal(kafkaError('unavailable', context)),
    })
    consumer = createdConsumer.consumer
    consumerGuard = createdConsumer.guard
    await consumerGuard.verify(signal, true)

    consumer.on('consumer:group:rebalance', () => {
      revokeAllPartitions(true)
    })
    consumer.on('consumer:group:leave', () => {
      revokeAllPartitions(false)
    })
    consumer.on('consumer:group:lost', () => {
      revokeAllPartitions(false)
    })
    consumer.on('consumer:group:join', (payload) => {
      applyAssignments(payload.assignments, payload.generationId ?? consumer!.generationId)
    })

    stream = await withKafkaAbort(
      signal,
      () =>
        consumer!.consume({
          topics: [settings.topic],
          mode: sdk.MessagesStreamModes.COMMITTED,
          fallbackMode: sdk.MessagesStreamFallbackModes.EARLIEST,
          autocommit: false,
        }),
      { abortCode: 'timeout', errorCode: 'unavailable', context },
    )

    if (consumer.assignments) {
      applyAssignments(consumer.assignments, consumer.generationId)
    }

    stream.on('data', (message: Message<string, Buffer, string, string>) => {
      if (closing || settled) return
      let state = partitions.get(message.partition)
      if (!state) {
        state = {
          epoch: 1,
          generationId: consumer!.generationId,
          controller: new AbortController(),
          watermark: new PartitionWatermarkTracker(),
          pending: [],
          inFlight: 0,
        }
        partitions.set(message.partition, state)
      }
      state.pending.push(message)
      pumpPending()
    })

    stream.on('error', () => {
      if (!closing) {
        failFatal(kafkaError('unavailable', context))
      }
    })

    commitTimer = setInterval(() => {
      if (commitInFlight || closing || settled) return
      commitInFlight = true
      void flushPendingCommits().finally(() => {
        commitInFlight = false
      })
    }, COMMIT_FLUSH_INTERVAL_MS)
    commitTimer.unref()
  } catch (error) {
    const cleanupSignal = AbortSignal.timeout(Math.min(timeoutMs, 3_000))
    if (commitTimer) clearInterval(commitTimer)
    await closeKafkaClient(verifyAdmin, cleanupSignal, context)
    await retryForwarder?.close(cleanupSignal).catch(() => undefined)
    await closeKafkaClient(stream, cleanupSignal, context)
    await closeKafkaClient(consumer, cleanupSignal, context)
    await closeKafkaClient(producer, cleanupSignal, context)
    throw error
  }

  return {
    stopped: stoppedResolvers.promise,
    async close({ signal: closeSignal }) {
      closing = true
      stream?.pause()
      for (const state of partitions.values()) {
        state.pending.length = 0
      }
      if (commitTimer) {
        clearInterval(commitTimer)
        commitTimer = undefined
      }

      // Wait for in-flight jobs to drain up to closeSignal deadline.
      if (totalInFlight > 0) {
        drainResolvers = Promise.withResolvers<void>()
        try {
          await withKafkaAbort(closeSignal, () => drainResolvers!.promise, {
            abortCode: 'timeout',
            errorCode: 'timeout',
            context,
          })
        } catch (error) {
          // Timed out draining: abort active epochs and tear down stream before consumer so leaveGroup runs cleanly.
          revokeAllPartitions(false)
          const teardownSignal = AbortSignal.timeout(Math.min(timeoutMs, 3_000))
          await closeKafkaClient(stream, teardownSignal, context)
          await closeKafkaClient(consumer, teardownSignal, context, true)
          await Promise.allSettled([
            retryForwarder?.close(teardownSignal),
            closeKafkaClient(producer, teardownSignal, context, true),
          ])
          completeClean()
          throw error
        }
      }

      // Commit all contiguous settled offsets before leaving the group.
      await flushPendingCommits(closeSignal)
      revokeAllPartitions(false)

      await closeKafkaClient(stream, closeSignal, context)
      await closeKafkaClient(consumer, closeSignal, context, true)
      await Promise.allSettled([
        retryForwarder?.close(closeSignal),
        closeKafkaClient(producer, closeSignal, context, true),
      ])
      completeClean()
    },
  }
}
