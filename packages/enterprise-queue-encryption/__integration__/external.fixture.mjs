import { randomBytes, randomUUID } from 'node:crypto'
import assert from 'node:assert/strict'
import { registerQueueProtection } from '@open-mercato/queue-provider-kit/payload-encryption'
import { createProtection } from '../dist/index.js'

const suffix = process.argv[2]
const tenantId = randomUUID()
const data = { tenantId, secret: 'synthetic-business-value' }
const dek = { tenantId, key: randomBytes(32).toString('base64') }
registerQueueProtection(createProtection(async () => ({
  requireWriteDek: () => dek,
  getCurrentReadDek: () => dek,
  getReadDeks: () => [],
})))
const host = await import('@open-mercato/queue/driver-runtime')
const name = '@open-mercato/enterprise-queue-' + suffix
const queueName = 'example-todos-bulk-complete'
process.env.QUEUE_STRATEGY = 'npm:' + name
process.env.QUEUE_ROUTES = JSON.stringify({ baseline: 'local', queues: { [queueName]: { source: 'fixture' } } })
const published = []
let deliver
const stopped = Promise.withResolvers()
const registration = {
  packageMetadata: { name, version: '1.0.0', openMercato: { queueDriver: { contractVersion: 1, edition: 'enterprise' } } },
  load: async () => ({
    contractVersion: 1, packageVersion: '1.0.0', edition: 'enterprise',
    prepareRoute: ({ settings }) => ({
      sourceIdentity: 'fixture', deadLetterIdentity: 'fixture-dlq', settings,
      capabilities: { maxPayloadBytes: 1024, maxDelayMs: 0, leaseRenewal: false, abandonment: false,
        deadLetter: 'best-effort', statusMetrics: ['ready', 'delayed'] },
    }),
    createDriver: async () => ({
      publish: async (_, encoded) => { published.push(encoded) },
      startConsumer: async (_, options) => {
        deliver = options.deliver
        return { close: async () => stopped.resolve(), stopped: stopped.promise }
      },
      close: async () => {},
    }),
  }),
}
let consumer
try {
  await host.initializeQueueProviders([registration])
  const producer = host.createExternalQueueProducer(queueName)
  await producer.enqueue(data)
  assert.ok(!published[0].includes(data.secret))
  await assert.rejects(producer.enqueue({ ...data, value: 'x'.repeat(700) }))
  assert.equal(published.length, 1)
  const received = []
  consumer = await host.startExternalQueueWorker(queueName, async job => { received.push(job.payload) }, { concurrency: 1 })
  assert.equal(await deliver(published[0], 1), 'ack')
  assert.deepEqual(received, [data])
} finally {
  await consumer?.close({ signal: AbortSignal.timeout(2000) })
  await host.closeQueueProviders()
  process.env.QUEUE_STRATEGY = 'local'
  process.env.QUEUE_ROUTES = ''
}
