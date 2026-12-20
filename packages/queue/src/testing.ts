import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import {
  QUEUE_DRIVER_CONTRACT_VERSION,
  type QueueDriverDefinition,
  type QueueDriverEnvelope,
} from './driver'

export type QueueDriverConformanceOptions<Settings> = {
  definition: QueueDriverDefinition<Settings>
  queueName: string
  settings: unknown
  timeoutMs?: number
  redelivery?: boolean
}

/** Exercise the public driver independently of the app or any broker SDK. */
export async function verifyQueueDriverConformance<Settings>({
  definition, queueName, settings, timeoutMs = 15_000, redelivery = true,
}: QueueDriverConformanceOptions<Settings>): Promise<void> {
  assert.equal(definition.contractVersion, QUEUE_DRIVER_CONTRACT_VERSION)
  const route = definition.prepareRoute({ queueName, settings })
  assert.notEqual(route.sourceIdentity, route.deadLetterIdentity)
  const started = AbortSignal.timeout(timeoutMs)
  const runtime = await definition.createDriver({ signal: started, routes: new Map([[queueName, route]]), timeoutMs })
  const envelope: QueueDriverEnvelope = {
    version: QUEUE_DRIVER_CONTRACT_VERSION,
    queueName,
    id: randomUUID(),
    createdAt: new Date().toISOString(),
    payload: { tenantId: 'queue-conformance-tenant', organizationId: 'queue-conformance-org' },
    metadata: { purpose: 'queue provider conformance' },
  }
  const encoded = JSON.stringify(envelope)
  const delivery = Promise.withResolvers<void>()
  void delivery.promise.catch(() => undefined)
  const timeout = setTimeout(() => delivery.reject(new Error('[internal] Conformance job was not delivered')), timeoutMs)
  let attempts = 0
  try {
    const consumer = await runtime.startConsumer(route, {
      signal: started,
      concurrency: 1,
      async deliver(message, attempt) {
        try {
          assert.deepEqual(JSON.parse(message), envelope)
          assert(Number.isSafeInteger(attempt) && attempt >= 1)
          attempts += 1
          if (redelivery && attempts === 1) return 'retry'
          delivery.resolve()
          return 'ack'
        } catch (error) {
          delivery.reject(error)
          return 'quarantine'
        }
      },
    })
    try {
      await runtime.publish(route, encoded, { delayMs: 0, signal: AbortSignal.timeout(timeoutMs) })
      await Promise.race([delivery.promise, consumer.stopped.then(() => { throw new Error('[internal] Conformance consumer stopped early') })])
    } finally {
      await consumer.close({ signal: AbortSignal.timeout(timeoutMs) })
    }
  } finally {
    clearTimeout(timeout)
    await runtime.close({ signal: AbortSignal.timeout(timeoutMs) })
  }
}
