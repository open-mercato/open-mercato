import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { GenericContainer, Wait } from 'testcontainers'
import { Admin } from '@platformatic/kafka'
import { defineQueueProviderRegistration } from '@open-mercato/queue/driver'
import {
  closeQueueProviders,
  describeQueueRouting,
  getExternalQueueStatus,
  initializeQueueProviders,
  startExternalQueueWorker,
} from '@open-mercato/queue/driver-runtime'
import { createEventBus } from '../../events/dist/index.js'
import eventsWorkerHandler from '../../events/dist/modules/events/workers/events.worker.js'
import kafkaMetadata from '../package.json' with { type: 'json' }
import { queueDriver } from '../dist/index.js'
import { waitForKafkaGroupCoordinator } from './kafka-group-readiness.mjs'

const KAFKA_IMAGE = process.env.OM_KAFKA_TEST_IMAGE || 'apache/kafka:3.9.1'
const CLUSTER_ID = 'MkU3OEVBNTcwNTJENDM2Qk'
const QUEUE_HOST_KEY = Symbol.for('@open-mercato/queue/driver-runtime/v1')
const ROUTED_ACTIVE_KEY = '__openMercatoEventsRoutedProducerActive__'
const ROUTED_FLUSH_KEY = '__openMercatoEventsRoutedProducerFlushPromise__'
const BROADCAST_SHUTDOWN_KEY = '__openMercatoBroadcastCoalescerShutdown__'

function deadline(ms = 15_000) {
  return AbortSignal.timeout(ms)
}

async function allocateFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      srv.close(() => resolve(addr.port))
    })
    srv.on('error', reject)
  })
}

async function eventually(read, ready, maxWaitMs = 20_000) {
  const signal = deadline(maxWaitMs)
  let lastValue
  while (!signal.aborted) {
    lastValue = await read()
    if (ready(lastValue)) return lastValue
    await wait(50)
  }
  throw new Error(`[internal] Kafka events test timed out; last=${JSON.stringify(lastValue)}`)
}

describe('Enterprise Kafka persistent events qualification (Phase 2, real KRaft broker)', () => {
  let container
  let broker
  let admin
  const createdTopics = []
  const previousEnv = {
    OM_ENABLE_ENTERPRISE_MODULES: process.env.OM_ENABLE_ENTERPRISE_MODULES,
    QUEUE_STRATEGY: process.env.QUEUE_STRATEGY,
    QUEUE_ROUTES: process.env.QUEUE_ROUTES,
    OM_EVENTS_SINGLE_DELIVERY: process.env.OM_EVENTS_SINGLE_DELIVERY,
  }

  function restoreEnv() {
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }

  async function resetRuntimeHost() {
    const host = globalThis[QUEUE_HOST_KEY]
    if (host?.initialization) {
      await closeQueueProviders().catch(() => undefined)
    }
    if (host && typeof host === 'object') {
      host.loadManifest = undefined
      host.initialization = undefined
      host.selectionMemo = undefined
      host.closing = undefined
      host.defaultRegistrations?.clear?.()
      host.defaultSettings?.clear?.()
      host.defaultPromises?.clear?.()
      host.resolvedDefault?.clear?.()
    }
    delete globalThis[ROUTED_ACTIVE_KEY]
    delete globalThis[ROUTED_FLUSH_KEY]
    delete globalThis[BROADCAST_SHUTDOWN_KEY]
  }

  async function createTopic(name, partitions = 2) {
    await admin.createTopics({
      topics: [name],
      partitions,
      replicas: 1,
    })
    createdTopics.push(name)
  }

  before(async () => {
    process.env.OM_ENABLE_ENTERPRISE_MODULES = 'true'
    const port = await allocateFreePort()
    container = await new GenericContainer(KAFKA_IMAGE)
      .withExposedPorts({ container: port, host: port })
      .withEnvironment({
        KAFKA_NODE_ID: '1',
        KAFKA_PROCESS_ROLES: 'broker,controller',
        KAFKA_LISTENERS: `PLAINTEXT://0.0.0.0:${port},CONTROLLER://0.0.0.0:9093`,
        KAFKA_ADVERTISED_LISTENERS: `PLAINTEXT://127.0.0.1:${port}`,
        KAFKA_CONTROLLER_LISTENER_NAMES: 'CONTROLLER',
        KAFKA_LISTENER_SECURITY_PROTOCOL_MAP: 'CONTROLLER:PLAINTEXT,PLAINTEXT:PLAINTEXT',
        KAFKA_CONTROLLER_QUORUM_VOTERS: '1@localhost:9093',
        KAFKA_OFFSETS_TOPIC_REPLICATION_FACTOR: '1',
        KAFKA_TRANSACTION_STATE_LOG_REPLICATION_FACTOR: '1',
        KAFKA_TRANSACTION_STATE_LOG_MIN_ISR: '1',
        KAFKA_GROUP_INITIAL_REBALANCE_DELAY_MS: '0',
        KAFKA_AUTO_CREATE_TOPICS_ENABLE: 'false',
        CLUSTER_ID,
      })
      .withWaitStrategy(Wait.forLogMessage(/Kafka Server started/))
      .withStartupTimeout(90_000)
      .start()

    broker = `127.0.0.1:${port}`
    admin = new Admin({ clientId: 'om-kafka-events-test-admin', bootstrapBrokers: [broker] })
  })

  after(async () => {
    await resetRuntimeHost()
    if (admin && createdTopics.length > 0) {
      await admin.deleteTopics({ topics: [...createdTopics] }).catch(() => undefined)
    }
    if (admin) await admin.close().catch(() => undefined)
    if (container) await container.stop().catch(() => undefined)
    restoreEnv()
  })

  it('routes persistent events through Kafka to events.worker.ts with single-delivery, wildcard scope, retry -> DLT, clearQueue fail-closed, explicit strategy bypass, oversize error, and shutdown flush', async () => {
    const suffix = randomUUID().slice(0, 8)
    const workTopic = `om.test.events.work.${suffix}`
    const retryTopic = `om.test.events.retry.${suffix}`
    const dltTopic = `om.test.events.dlt.${suffix}`
    const consumerGroup = `om.test.events.workers.${suffix}`
    await createTopic(workTopic, 2)
    await createTopic(retryTopic, 2)
    await createTopic(dltTopic, 1)
    await waitForKafkaGroupCoordinator(admin, [consumerGroup, `${consumerGroup}.retry`])

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kafka-events-local-'))
    const origCwd = process.cwd()
    process.chdir(tmpDir)

    await resetRuntimeHost()
    process.env.OM_ENABLE_ENTERPRISE_MODULES = 'true'
    process.env.OM_EVENTS_SINGLE_DELIVERY = 'true'
    process.env.QUEUE_STRATEGY = `npm:${kafkaMetadata.name}`
    process.env.QUEUE_ROUTES = JSON.stringify({
      baseline: 'local',
      queues: {
        events: {
          brokers: [broker],
          expectedClusterId: CLUSTER_ID,
          tls: false,
          topic: workTopic,
          retryTopic,
          deadLetterTopic: dltTopic,
          consumerGroup,
          deliveryLimit: 2,
          retryDelayMs: 1_000,
          partitionKey: 'tenant-id',
          maxPayloadBytes: 4_096,
        },
      },
    })

    const registration = defineQueueProviderRegistration({
      packageMetadata: kafkaMetadata,
      load: async () => queueDriver,
    })

    let workerConsumer
    try {
      await initializeQueueProviders([registration])
      const routing = await describeQueueRouting()
      const eventsRoute = routing.routes.find((entry) => entry.queueName === 'events')
      assert.equal(eventsRoute?.transport, kafkaMetadata.name)

      const tenantId = '11111111-1111-4111-8111-111111111111'
      const organizationId = '22222222-2222-4222-8222-222222222222'
      const inlineCalls = []
      const workerCalls = []
      let poisonAttempts = 0

      const producerBus = createEventBus({ resolve: (name) => name })
      producerBus.registerModuleSubscribers([
        { id: 'ephemeral-sub', event: 'customers.person.created', persistent: false, handler: () => { inlineCalls.push('ephemeral') } },
        { id: 'persistent-sub', event: 'customers.person.created', persistent: true, handler: () => { inlineCalls.push('persistent-inline-should-skip') } },
      ])

      const workerBus = createEventBus({ resolve: (name) => name })
      workerBus.registerModuleSubscribers([
        {
          id: 'exact-persistent',
          event: 'customers.person.created',
          persistent: true,
          handler: (payload, ctx) => {
            workerCalls.push({
              id: 'exact-persistent',
              eventName: ctx.eventName,
              tenantId: ctx.tenantId,
              organizationId: ctx.organizationId,
              recordId: payload.id,
            })
          },
        },
        {
          id: 'wildcard-persistent',
          event: '*',
          persistent: true,
          handler: (payload, ctx) => {
            if (ctx.eventName === 'customers.person.created') {
              workerCalls.push({
                id: 'wildcard-persistent',
                eventName: ctx.eventName,
                tenantId: ctx.tenantId,
                organizationId: ctx.organizationId,
                recordId: payload.id,
              })
            }
          },
        },
        {
          id: 'always-fails',
          event: 'customers.person.poison',
          persistent: true,
          handler: () => {
            poisonAttempts += 1
            throw new Error('downstream persistent subscriber failure')
          },
        },
      ])

      workerConsumer = await startExternalQueueWorker(
        'events',
        async (job, ctx) => {
          await eventsWorkerHandler(job, {
            ...ctx,
            resolve: (name) => {
              if (name === 'eventBus') return workerBus
              throw new Error(`unexpected resolve(${name})`)
            },
          })
        },
        { concurrency: 2 },
      )
      assert.ok(workerConsumer, 'expected external events worker consumer')

      // 1. Emit declared persistent event with trusted scope (and spoofed payload scope).
      await producerBus.emit(
        'customers.person.created',
        { id: 'person-42', tenantId: '99999999-9999-4999-8999-999999999999' },
        { persistent: true, tenantId, organizationId },
      )

      // Single-delivery: only ephemeral subscriber ran inline.
      assert.deepEqual(inlineCalls, ['ephemeral'])

      // Worker dispatches exact + wildcard persistent subscribers with trusted scope (not payload scope).
      await eventually(() => workerCalls.length, (count) => count === 2, 20_000)
      assert.deepEqual(
        workerCalls.sort((a, b) => a.id.localeCompare(b.id)),
        [
          {
            id: 'exact-persistent',
            eventName: 'customers.person.created',
            tenantId,
            organizationId,
            recordId: 'person-42',
          },
          {
            id: 'wildcard-persistent',
            eventName: 'customers.person.created',
            tenantId,
            organizationId,
            recordId: 'person-42',
          },
        ],
      )

      // 2. Failing persistent subscriber retries via retryTopic and lands in DLT at deliveryLimit=2.
      await producerBus.emit(
        'customers.person.poison',
        { id: 'poison-1' },
        { persistent: true, tenantId, organizationId },
      )
      await eventually(
        async () => {
          const st = await getExternalQueueStatus('events')
          return { poisonAttempts, dlt: st?.metrics?.deadLetterReady ?? 0 }
        },
        (state) => state.poisonAttempts >= 2 && state.dlt >= 1,
        25_000,
      )

      // 3. bus.clearQueue() fails closed with QueueDriverError('unsupported_operation').
      await assert.rejects(
        () => producerBus.clearQueue(),
        (err) => err?.name === 'QueueDriverError' && err?.code === 'unsupported_operation',
      )

      // 4. Oversize persistent event fails closed with payload_too_large.
      await assert.rejects(
        () => producerBus.emit(
          'customers.person.created',
          { id: 'oversize', blob: 'x'.repeat(8_000) },
          { persistent: true, tenantId, organizationId },
        ),
        (err) => err?.name === 'QueueDriverError' && err?.code === 'payload_too_large',
      )

      // 5. Explicit createEventBus({ queueStrategy: 'local' }) bypasses Kafka and writes local queue.
      const localBus = createEventBus({ resolve: (name) => name, queueStrategy: 'local' })
      await localBus.emit('customers.person.local', { id: 'local-1' }, { persistent: true })
      const localQueuePath = path.join(path.resolve('.mercato/queue', 'events'), 'queue.json')
      const localJobs = JSON.parse(fs.readFileSync(localQueuePath, 'utf8'))
      assert.equal(localJobs.length, 1)
      await localBus.clearQueue()

      // 6. Verify unrouted 'events' stays on baseline when QUEUE_ROUTES omits 'events'.
      await workerConsumer.close({ signal: deadline(10_000) })
      workerConsumer = undefined
      await resetRuntimeHost()

      const otherWork = `om.test.todos.work.${suffix}`
      const otherDlt = `om.test.todos.dlt.${suffix}`
      await createTopic(otherWork, 1)
      await createTopic(otherDlt, 1)
      process.env.QUEUE_ROUTES = JSON.stringify({
        baseline: 'local',
        queues: {
          'example-todos-bulk-complete': {
            brokers: [broker],
            expectedClusterId: CLUSTER_ID,
            tls: false,
            topic: otherWork,
            deadLetterTopic: otherDlt,
            consumerGroup: `om.test.todos.workers.${suffix}`,
          },
        },
      })
      await initializeQueueProviders([registration])
      const unroutedBus = createEventBus({ resolve: (name) => name })
      await unroutedBus.emit('customers.person.baseline', { id: 'baseline-1' }, { persistent: true })
      const baselineJobs = JSON.parse(fs.readFileSync(localQueuePath, 'utf8'))
      assert.equal(baselineJobs.length, 1)
      await unroutedBus.clearQueue()
    } finally {
      if (workerConsumer) await workerConsumer.close({ signal: deadline(10_000) }).catch(() => undefined)
      await resetRuntimeHost()
      process.chdir(origCwd)
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})
