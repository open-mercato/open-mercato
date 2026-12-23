import { randomUUID } from 'node:crypto'
import {
  EVENT_TRANSPORT_CONTRACT_VERSION,
  EventTransportError,
  type EventTransportDefinition,
  type EventTransportHealthSnapshot,
  type EventTransportRuntime,
  type EventTransportState,
  type EventTransportSubscriptionHandle,
} from '@open-mercato/events/transport'
import { createLogger } from '@open-mercato/shared/lib/logger'
import {
  closeKafkaClient,
  createKafkaBroadcastProducer,
  createKafkaDirectFetchConsumer,
  loadKafkaSdk,
  requireEnterpriseKafka,
  safeReportKafkaError,
  withKafkaAbort,
  type ClusterIdentityGuard,
  type Consumer,
  type Producer,
} from '@open-mercato/enterprise-kafka-kit'
import pkg from '../package.json' with { type: 'json' }
import {
  KAFKA_EVENT_TRANSPORT_PACKAGE_NAME,
  parseKafkaEventTransportSettings,
  type ParsedKafkaEventTransportSettings,
} from './settings'

const logger = createLogger('enterprise-event-transport-kafka')

const HEADER_NAMESPACE = 'x-om-namespace'
const HEADER_LANE = 'x-om-lane'
const LANE_BROWSER = 'browser'
const CONTROL_BATCH_FLAG = 0x20
const OFFSET_OUT_OF_RANGE_CODE = 1
const MAX_FETCH_BYTES = 1_048_576
const MAX_PARTITION_BYTES = 262_144
const RECONNECT_MIN_MS = 250
const RECONNECT_MAX_MS = 2_000
const CLOSE_TIMEOUT_MS = 3_000

function assertEnterpriseEnabled(): void {
  try {
    requireEnterpriseKafka(KAFKA_EVENT_TRANSPORT_PACKAGE_NAME)
  } catch (error) {
    throw new EventTransportError('enterprise_required', undefined, {
      providerId: KAFKA_EVENT_TRANSPORT_PACKAGE_NAME,
      packageName: KAFKA_EVENT_TRANSPORT_PACKAGE_NAME,
      cause: error,
    })
  }
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    if (typeof timer.unref === 'function') timer.unref()
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function readRecordHeader(
  headers: ReadonlyArray<[Buffer | null, Buffer | null]> | undefined,
  targetName: string,
): string | null {
  let value: string | null = null
  for (const [key, headerValue] of headers ?? []) {
    if (key?.toString('utf8') !== targetName) continue
    if (value !== null || !headerValue) return null
    value = headerValue.toString('utf8')
  }
  return value
}

function buildCombinedSignal(parent: AbortSignal | undefined, timeoutMs: number): {
  signal: AbortSignal
  cleanup: () => void
} {
  const controller = new AbortController()
  const onParentAbort = () => controller.abort()
  if (parent) {
    if (parent.aborted) controller.abort()
    else parent.addEventListener('abort', onParentAbort, { once: true })
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  if (typeof timer.unref === 'function') timer.unref()
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer)
      parent?.removeEventListener('abort', onParentAbort)
    },
  }
}

type ActiveSubscription = {
  state: EventTransportState
  unsubscribe: () => Promise<void>
}

export function createKafkaEventTransport(
  rawSettings: unknown,
  env: Record<string, string | undefined> = process.env,
): EventTransportRuntime {
  assertEnterpriseEnabled()
  const settings: ParsedKafkaEventTransportSettings = parseKafkaEventTransportSettings(rawSettings)
  const instanceId = randomUUID().slice(0, 8)
  const clientIdBase = `om-browser-events-${settings.namespace}-${instanceId}`.slice(0, 128)

  let closed = false
  const shutdown = new AbortController()

  async function closeProducer(producer: Producer<string, Buffer, string, string>): Promise<void> {
    const { signal, cleanup } = buildCombinedSignal(undefined, CLOSE_TIMEOUT_MS)
    try {
      await closeKafkaClient(producer, signal, { packageName: KAFKA_EVENT_TRANSPORT_PACKAGE_NAME })
    } finally {
      cleanup()
    }
  }
  let producerState: {
    producer: Producer<string, Buffer, string, string>
    guard?: ClusterIdentityGuard
  } | null = null
  let producerInitPromise: Promise<{
    producer: Producer<string, Buffer, string, string>
    guard?: ClusterIdentityGuard
  }> | null = null
  const activeSubscriptions = new Set<ActiveSubscription>()

  async function ensureProducer(signal: AbortSignal): Promise<{
    producer: Producer<string, Buffer, string, string>
    guard?: ClusterIdentityGuard
  }> {
    if (closed) {
      throw new EventTransportError('unavailable', undefined, {
        providerId: KAFKA_EVENT_TRANSPORT_PACKAGE_NAME,
        packageName: KAFKA_EVENT_TRANSPORT_PACKAGE_NAME,
      })
    }
    if (producerState) {
      if (producerState.guard?.isPoisoned()) {
        throw new EventTransportError('unavailable', undefined, {
          providerId: KAFKA_EVENT_TRANSPORT_PACKAGE_NAME,
          packageName: KAFKA_EVENT_TRANSPORT_PACKAGE_NAME,
        })
      }
      if (producerState.guard?.needsRevalidation()) {
        await producerState.guard.verify(signal)
      }
      return producerState
    }

    if (!producerInitPromise) {
      producerInitPromise = (async () => {
        const created = await createKafkaBroadcastProducer({
          clientId: `${clientIdBase}-pub`,
          brokers: settings.brokers,
          expectedClusterId: settings.expectedClusterId,
          tls: settings.tls,
          auth: settings.auth,
          timeoutMs: settings.publishTimeoutMs,
          packageName: KAFKA_EVENT_TRANSPORT_PACKAGE_NAME,
          env,
        })
        const initSignal = AbortSignal.any([signal, shutdown.signal])
        try {
          initSignal.throwIfAborted()
          await created.guard?.verify(initSignal, true)
          initSignal.throwIfAborted()
          producerState = created
          return created
        } catch (error) {
          await closeProducer(created.producer)
          throw error
        }
      })().finally(() => {
        producerInitPromise = null
      })
    }
    return producerInitPromise
  }

  async function publish(
    serializedEnvelope: string,
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<void> {
    if (closed) {
      throw new EventTransportError('unavailable', undefined, {
        providerId: KAFKA_EVENT_TRANSPORT_PACKAGE_NAME,
        packageName: KAFKA_EVENT_TRANSPORT_PACKAGE_NAME,
      })
    }
    const timeoutMs = Math.max(
      250,
      Math.min(options?.timeoutMs ?? settings.publishTimeoutMs, settings.publishTimeoutMs),
    )
    const { signal, cleanup } = buildCombinedSignal(options?.signal, timeoutMs)
    try {
      const { producer, guard } = await ensureProducer(signal)
      if (guard?.isPoisoned()) {
        throw new EventTransportError('unavailable', undefined, {
          providerId: KAFKA_EVENT_TRANSPORT_PACKAGE_NAME,
          packageName: KAFKA_EVENT_TRANSPORT_PACKAGE_NAME,
        })
      }
      const valueBuffer = Buffer.from(serializedEnvelope, 'utf8')
      await withKafkaAbort(
        signal,
        () =>
          producer.send({
            messages: [
              {
                topic: settings.topic,
                value: valueBuffer,
                headers: {
                  [HEADER_NAMESPACE]: settings.namespace,
                  [HEADER_LANE]: LANE_BROWSER,
                },
              },
            ],
          }),
        {
          abortCode: 'timeout',
          errorCode: 'unavailable',
          context: { packageName: KAFKA_EVENT_TRANSPORT_PACKAGE_NAME },
        },
      )
    } catch (error) {
      const failedProducer = producerState?.producer
      if (failedProducer && !producerState?.guard?.isPoisoned()) {
        producerState = null
        const resetCtrl = new AbortController()
        const resetTimer = setTimeout(() => resetCtrl.abort(), 1_000)
        if (typeof resetTimer.unref === 'function') resetTimer.unref()
        void closeKafkaClient(failedProducer, resetCtrl.signal, {
          packageName: KAFKA_EVENT_TRANSPORT_PACKAGE_NAME,
        }).finally(() => clearTimeout(resetTimer))
      }
      if (error instanceof EventTransportError) throw error
      const code = signal.aborted ? 'timeout' : 'publish_failed'
      throw new EventTransportError(code, undefined, {
        providerId: KAFKA_EVENT_TRANSPORT_PACKAGE_NAME,
        packageName: KAFKA_EVENT_TRANSPORT_PACKAGE_NAME,
      })
    } finally {
      cleanup()
    }
  }

  async function subscribe(options: {
    onMessage: (serializedEnvelope: string) => void | Promise<void>
    onStateChange: (state: EventTransportState, reasonCode?: string) => void
    signal?: AbortSignal
  }): Promise<EventTransportSubscriptionHandle> {
    if (closed) {
      throw new EventTransportError('unavailable', undefined, {
        providerId: KAFKA_EVENT_TRANSPORT_PACKAGE_NAME,
        packageName: KAFKA_EVENT_TRANSPORT_PACKAGE_NAME,
      })
    }

    const subAbort = new AbortController()
    const subSignal = AbortSignal.any(
      options.signal ? [subAbort.signal, shutdown.signal, options.signal] : [subAbort.signal, shutdown.signal],
    )

    let currentState: EventTransportState = 'unavailable'
    let consumer: Consumer<string, Buffer, string, string> | null = null
    let guard: ClusterIdentityGuard | undefined
    let topicId = ''
    const partitionOffsets = new Map<number, bigint>()
    const partitionLeaders = new Map<number, number>()
    let lastMetadataRefreshAt = 0

    const setState = (next: EventTransportState, reasonCode?: string) => {
      if (subSignal.aborted || (currentState === next && next === 'ready')) return
      const changed = currentState !== next
      currentState = next
      record.state = next
      if (changed || next === 'unavailable') {
        try {
          options.onStateChange(next, reasonCode)
        } catch (callbackError) {
          safeReportKafkaError(callbackError, 'events.kafka_transport_state_callback_failed', {
            packageName: KAFKA_EVENT_TRANSPORT_PACKAGE_NAME,
          })
        }
      }
    }

    async function ensureConsumerClient(): Promise<{
      consumer: Consumer<string, Buffer, string, string>
      guard?: ClusterIdentityGuard
    }> {
      if (consumer) return { consumer, guard }
      const created = await createKafkaDirectFetchConsumer({
        clientId: `${clientIdBase}-sub-${randomUUID().slice(0, 6)}`,
        brokers: settings.brokers,
        expectedClusterId: settings.expectedClusterId,
        tls: settings.tls,
        auth: settings.auth,
        timeoutMs: Math.max(settings.publishTimeoutMs, 2_000),
        packageName: KAFKA_EVENT_TRANSPORT_PACKAGE_NAME,
        env,
        onClusterMismatch: () => {
          setState('unavailable', 'cluster_mismatch')
        },
      })
      consumer = created.consumer
      guard = created.guard
      consumer.topics.track(settings.topic)
      consumer.on('client:broker:disconnect', () => {
        setState('unavailable', 'broker_disconnected')
      })
      return created
    }

    async function resetConsumerClient(): Promise<void> {
      const existing = consumer
      consumer = null
      guard = undefined
      if (!existing) return
      const closeCtrl = new AbortController()
      const closeTimer = setTimeout(() => closeCtrl.abort(), CLOSE_TIMEOUT_MS)
      if (typeof closeTimer.unref === 'function') closeTimer.unref()
      try {
        await closeKafkaClient(existing, closeCtrl.signal, {
          packageName: KAFKA_EVENT_TRANSPORT_PACKAGE_NAME,
        }, true)
      } finally {
        clearTimeout(closeTimer)
      }
    }

    async function assignAndSeekToEnd(
      opSignal: AbortSignal,
      incrementalOnly: boolean,
    ): Promise<void> {
      const { ListOffsetTimestamps } = await loadKafkaSdk()
      opSignal.throwIfAborted()
      const { consumer: client, guard: activeGuard } = await ensureConsumerClient()
      opSignal.throwIfAborted()
      if (activeGuard) {
        if (activeGuard.isPoisoned()) {
          throw new EventTransportError('unavailable', undefined, {
            providerId: KAFKA_EVENT_TRANSPORT_PACKAGE_NAME,
            packageName: KAFKA_EVENT_TRANSPORT_PACKAGE_NAME,
          })
        }
        await activeGuard.verify(opSignal, true)
      }

      const metadata = await withKafkaAbort(
        opSignal,
        () => client.metadata({ topics: [settings.topic], forceUpdate: true }),
        {
          abortCode: 'timeout',
          errorCode: 'unavailable',
          context: { packageName: KAFKA_EVENT_TRANSPORT_PACKAGE_NAME },
        },
      )
      const topicMeta = metadata.topics.get(settings.topic)
      if (!topicMeta || !topicMeta.id || topicMeta.partitions.length === 0) {
        throw new EventTransportError('unavailable', undefined, {
          providerId: KAFKA_EVENT_TRANSPORT_PACKAGE_NAME,
          packageName: KAFKA_EVENT_TRANSPORT_PACKAGE_NAME,
        })
      }
      topicId = topicMeta.id

      const partitionsToSeek: number[] = []
      const nextLeaders = new Map<number, number>()
      for (let index = 0; index < topicMeta.partitions.length; index += 1) {
        const part = topicMeta.partitions[index]
        if (!part || part.leader < 0) continue
        nextLeaders.set(index, part.leader)
        if (!incrementalOnly || !partitionOffsets.has(index)) {
          partitionsToSeek.push(index)
        }
      }

      if (nextLeaders.size === 0) {
        throw new EventTransportError('unavailable', undefined, {
          providerId: KAFKA_EVENT_TRANSPORT_PACKAGE_NAME,
          packageName: KAFKA_EVENT_TRANSPORT_PACKAGE_NAME,
        })
      }

      if (!incrementalOnly) {
        partitionOffsets.clear()
      }

      if (partitionsToSeek.length > 0) {
        const listed = await withKafkaAbort(
          opSignal,
          () =>
            client.listOffsets({
              topics: [settings.topic],
              partitions: { [settings.topic]: partitionsToSeek },
              timestamp: ListOffsetTimestamps.LATEST,
            }),
          {
            abortCode: 'timeout',
            errorCode: 'unavailable',
            context: { packageName: KAFKA_EVENT_TRANSPORT_PACKAGE_NAME },
          },
        )
        const topicOffsets = listed.get(settings.topic) ?? []
        for (const partitionIndex of partitionsToSeek) {
          const endOffset = topicOffsets[partitionIndex]
          if (typeof endOffset !== 'bigint' || endOffset < 0n) {
            throw new EventTransportError('unavailable', undefined, {
              providerId: KAFKA_EVENT_TRANSPORT_PACKAGE_NAME,
              packageName: KAFKA_EVENT_TRANSPORT_PACKAGE_NAME,
            })
          }
          partitionOffsets.set(partitionIndex, endOffset)
        }
      }

      // Remove any partitions no longer present in metadata and refresh leaders.
      for (const existingPartition of Array.from(partitionOffsets.keys())) {
        if (!nextLeaders.has(existingPartition)) {
          partitionOffsets.delete(existingPartition)
        }
      }
      partitionLeaders.clear()
      for (const [partIdx, leaderNode] of nextLeaders.entries()) {
        partitionLeaders.set(partIdx, leaderNode)
      }
      lastMetadataRefreshAt = Date.now()
    }

    async function runFetchCycle(): Promise<void> {
      const client = consumer
      if (!client || partitionLeaders.size === 0) {
        throw new Error('direct consumer not assigned')
      }

      if (guard?.isPoisoned()) {
        throw new EventTransportError('unavailable', undefined, {
          providerId: KAFKA_EVENT_TRANSPORT_PACKAGE_NAME,
          packageName: KAFKA_EVENT_TRANSPORT_PACKAGE_NAME,
        })
      }

      if (Date.now() - lastMetadataRefreshAt >= settings.metadataRefreshMs) {
        const { signal: refreshSignal, cleanup } = buildCombinedSignal(
          subSignal,
          Math.max(settings.publishTimeoutMs, 3_000),
        )
        try {
          await assignAndSeekToEnd(refreshSignal, true)
        } finally {
          cleanup()
        }
      }

      const byLeader = new Map<number, number[]>()
      for (const [partitionIndex, leaderNode] of partitionLeaders.entries()) {
        let list = byLeader.get(leaderNode)
        if (!list) {
          list = []
          byLeader.set(leaderNode, list)
        }
        list.push(partitionIndex)
      }

      const fetchTimeoutMs = Math.max(settings.fetchMaxWaitMs + 2_500, settings.publishTimeoutMs)
      const { signal: fetchSignal, cleanup: cleanupFetch } = buildCombinedSignal(
        subSignal,
        fetchTimeoutMs,
      )
      let responses
      try {
        responses = await withKafkaAbort(
          fetchSignal,
          () =>
            Promise.all(
              Array.from(byLeader.entries()).map(([node, partitions]) =>
                client.fetch({
                  node,
                  minBytes: 1,
                  maxWaitTime: settings.fetchMaxWaitMs,
                  maxBytes: MAX_FETCH_BYTES,
                  topics: [
                    {
                      topicId,
                      partitions: partitions.map((partition) => ({
                        partition,
                        currentLeaderEpoch: -1,
                        fetchOffset: partitionOffsets.get(partition) ?? 0n,
                        lastFetchedEpoch: -1,
                        partitionMaxBytes: MAX_PARTITION_BYTES,
                      })),
                    },
                  ],
                }),
              ),
            ),
          {
            abortCode: 'timeout',
            errorCode: 'unavailable',
            context: { packageName: KAFKA_EVENT_TRANSPORT_PACKAGE_NAME },
          },
        )
      } finally {
        cleanupFetch()
      }

      for (const response of responses) {
        if (response.errorCode !== 0) {
          throw new Error(`fetch response error code ${response.errorCode}`)
        }
        for (const topicResponse of response.responses) {
          for (const partitionResponse of topicResponse.partitions) {
            const partIdx = partitionResponse.partitionIndex
            if (partitionResponse.errorCode === OFFSET_OUT_OF_RANGE_CODE) {
              if (partitionResponse.highWatermark >= 0n) {
                partitionOffsets.set(partIdx, partitionResponse.highWatermark)
              } else {
                lastMetadataRefreshAt = 0
              }
              continue
            }
            if (partitionResponse.errorCode !== 0) {
              throw new Error(`partition fetch error code ${partitionResponse.errorCode}`)
            }
            const requestedOffset = partitionOffsets.get(partIdx) ?? 0n
            const batches = partitionResponse.records
            if (!batches || batches.length === 0) continue

            for (const batch of batches) {
              const lastOffset = batch.firstOffset + BigInt(batch.lastOffsetDelta)
              const nextOffset = lastOffset + 1n
              const currentTracked = partitionOffsets.get(partIdx) ?? 0n
              if (nextOffset > currentTracked) {
                partitionOffsets.set(partIdx, nextOffset)
              }

              if ((batch.attributes & CONTROL_BATCH_FLAG) !== 0) continue

              for (const record of batch.records) {
                if (subSignal.aborted) return
                const recordOffset = batch.firstOffset + BigInt(record.offsetDelta)
                if (recordOffset < requestedOffset) continue
                if (!record.value) continue
                const headerNamespace = readRecordHeader(record.headers, HEADER_NAMESPACE)
                if (headerNamespace !== settings.namespace || readRecordHeader(record.headers, HEADER_LANE) !== LANE_BROWSER) {
                  continue
                }
                const serialized = record.value.toString('utf8')
                try {
                  await Promise.resolve(options.onMessage(serialized))
                } catch (handlerError) {
                  logger.warn('Browser event transport message handler error', {
                    lane: LANE_BROWSER,
                    namespace: settings.namespace,
                  })
                  safeReportKafkaError(handlerError, 'events.kafka_transport_message_handler_failed', {
                    lane: LANE_BROWSER,
                    namespace: settings.namespace,
                  })
                }
              }
            }
          }
        }
      }
    }

    const finished = Promise.withResolvers<void>()
    const unsubscribe = async (): Promise<void> => {
      subAbort.abort()
      await finished.promise
    }
    const record: ActiveSubscription = { state: currentState, unsubscribe }
    activeSubscriptions.add(record)

    const finishSubscription = async (): Promise<void> => {
      try {
        await resetConsumerClient()
      } finally {
        currentState = 'unavailable'
        activeSubscriptions.delete(record)
        finished.resolve()
      }
    }

    let initialReady = false
    const initialTimeoutMs = Math.min(Math.max(settings.publishTimeoutMs, 2_000), 5_000)
    const { signal: initSignal, cleanup: cleanupInit } = buildCombinedSignal(subSignal, initialTimeoutMs)
    try {
      try {
        await assignAndSeekToEnd(initSignal, false)
        initialReady = true
      } catch {
        await resetConsumerClient()
      }
      if (subSignal.aborted) {
        throw new EventTransportError('unavailable', undefined, {
          providerId: KAFKA_EVENT_TRANSPORT_PACKAGE_NAME,
          packageName: KAFKA_EVENT_TRANSPORT_PACKAGE_NAME,
        })
      }
    } catch (error) {
      await finishSubscription()
      throw error
    } finally {
      cleanupInit()
    }

    currentState = initialReady ? 'ready' : 'unavailable'
    record.state = currentState

    // Start the continuous group-less manual partition fetch loop.
    void (async () => {
      let assigned = initialReady
      let backoffMs = RECONNECT_MIN_MS
      try {
        while (!subSignal.aborted) {
          if (guard?.isPoisoned()) {
            setState('unavailable', 'cluster_mismatch')
            break
          }

          if (!assigned) {
            const { signal: connectSignal, cleanup } = buildCombinedSignal(
              subSignal,
              Math.max(settings.publishTimeoutMs, 3_000),
            )
            try {
              await assignAndSeekToEnd(connectSignal, false)
              assigned = true
              backoffMs = RECONNECT_MIN_MS
              setState('ready')
            } catch {
              if (subSignal.aborted) break
              assigned = false
              const reasonCode = guard?.isPoisoned() ? 'cluster_mismatch' : 'broker_unavailable'
              setState('unavailable', reasonCode)
              await resetConsumerClient()
              if (reasonCode === 'cluster_mismatch') break
              await abortableSleep(backoffMs, subSignal)
              backoffMs = Math.min(backoffMs * 2, RECONNECT_MAX_MS)
              continue
            } finally {
              cleanup()
            }
          }

          try {
            await runFetchCycle()
          } catch {
            if (subSignal.aborted) break
            assigned = false
            const reasonCode = guard?.isPoisoned() ? 'cluster_mismatch' : 'broker_disconnected'
            setState('unavailable', reasonCode)
            await resetConsumerClient()
            if (reasonCode === 'cluster_mismatch') break
            await abortableSleep(backoffMs, subSignal)
            backoffMs = Math.min(backoffMs * 2, RECONNECT_MAX_MS)
          }
        }
      } finally {
        await finishSubscription()
      }
    })()

    return {
      get state() {
        return currentState
      },
      unsubscribe,
    }
  }

  async function healthcheck(options?: {
    signal?: AbortSignal
    timeoutMs?: number
  }): Promise<EventTransportHealthSnapshot> {
    if (closed) {
      return { state: 'unavailable', reasonCode: 'closed' }
    }
    if (activeSubscriptions.size > 0) {
      const anyReady = Array.from(activeSubscriptions).some((sub) => sub.state === 'ready')
      return anyReady
        ? { state: 'ready' }
        : { state: 'unavailable', reasonCode: 'subscription_unavailable' }
    }
    const timeoutMs = Math.max(250, Math.min(options?.timeoutMs ?? settings.publishTimeoutMs, 10_000))
    const { signal, cleanup } = buildCombinedSignal(options?.signal, timeoutMs)
    try {
      const { producer, guard } = await ensureProducer(signal)
      if (guard) {
        await guard.verify(signal, true)
      } else {
        await withKafkaAbort(
          signal,
          () => producer.metadata({ topics: [settings.topic], forceUpdate: true }),
          {
            abortCode: 'timeout',
            errorCode: 'unavailable',
            context: { packageName: KAFKA_EVENT_TRANSPORT_PACKAGE_NAME },
          },
        )
      }
      return { state: 'ready' }
    } catch {
      return { state: 'unavailable', reasonCode: 'broker_unavailable' }
    } finally {
      cleanup()
    }
  }

  let closing: Promise<void> | undefined

  function close(): Promise<void> {
    if (closing) return closing
    closed = true
    shutdown.abort()
    const pendingProducer = producerInitPromise
    const subs = Array.from(activeSubscriptions)
    const existingProducer = producerState?.producer
    producerState = null
    closing = Promise.allSettled([
      ...subs.map((sub) => sub.unsubscribe()),
      pendingProducer,
      existingProducer ? closeProducer(existingProducer) : undefined,
    ]).then(() => undefined)
    return closing
  }

  return {
    id: KAFKA_EVENT_TRANSPORT_PACKAGE_NAME,
    namespace: settings.namespace,
    publish,
    subscribe,
    healthcheck,
    close,
  }
}

export const eventTransport: EventTransportDefinition = {
  id: KAFKA_EVENT_TRANSPORT_PACKAGE_NAME,
  packageName: KAFKA_EVENT_TRANSPORT_PACKAGE_NAME,
  contractVersion: EVENT_TRANSPORT_CONTRACT_VERSION,
  packageVersion: pkg.version,
  edition: 'enterprise',
  createTransport({ settings, env }) {
    return createKafkaEventTransport(settings, env)
  },
}
