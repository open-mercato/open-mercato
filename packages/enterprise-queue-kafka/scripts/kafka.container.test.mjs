import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import net from 'node:net'
import { after, before, describe, it } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { GenericContainer, Wait } from 'testcontainers'
import {
  Admin,
  Consumer,
  Producer,
  ProduceAcks,
  MessagesStreamModes,
  MessagesStreamFallbackModes,
  stringDeserializers,
  stringSerializers,
} from '@platformatic/kafka'
import { verifyQueueDriverConformance } from '@open-mercato/queue/testing'
import {
  defineQueueProviderRegistration,
  QUEUE_DRIVER_CONTRACT_VERSION,
} from '@open-mercato/queue/driver'
import {
  closeQueueProviders,
  createExternalQueueProducer,
  describeQueueRouting,
  getExternalQueueStatus,
  initializeQueueProviders,
  redriveExternalQueue,
  startExternalQueueWorker,
} from '@open-mercato/queue/driver-runtime'
import kafkaMetadata from '../package.json' with { type: 'json' }
import { queueDriver, startRetryForwarder } from '../dist/index.js'
import { waitForKafkaGroupCoordinator } from './kafka-group-readiness.mjs'

const KAFKA_IMAGE = process.env.OM_KAFKA_TEST_IMAGE || 'apache/kafka:3.9.1'
const CLUSTER_ID = 'MkU3OEVBNTcwNTJENDM2Qk'

function deadline(ms = 10_000) {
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

async function eventually(read, ready, maxWaitMs = 15_000) {
  const signal = deadline(maxWaitMs)
  let lastValue
  while (!signal.aborted) {
    lastValue = await read()
    if (ready(lastValue)) return lastValue
    await wait(50)
  }
  throw new Error(`[internal] Kafka test timed out waiting for expected state; last=${JSON.stringify(lastValue)}`)
}

function makeEnvelope(queueName, payload, id = `job-${randomUUID()}`) {
  return JSON.stringify({
    version: QUEUE_DRIVER_CONTRACT_VERSION,
    queueName,
    id,
    createdAt: new Date().toISOString(),
    payload,
  })
}

describe('Enterprise Kafka queue driver (real Apache Kafka KRaft broker)', () => {
  let container
  let broker
  let aliasBroker
  let admin
  let rawProducer
  const createdTopics = []
  const previousEnterprise = process.env.OM_ENABLE_ENTERPRISE_MODULES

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
    aliasBroker = `localhost:${port}`
    admin = new Admin({ clientId: 'om-kafka-test-admin', bootstrapBrokers: [broker] })
    rawProducer = new Producer({
      clientId: 'om-kafka-test-raw-producer',
      bootstrapBrokers: [broker],
      acks: ProduceAcks.ALL,
      serializers: stringSerializers,
      autocreateTopics: false,
    })
  })

  after(async () => {
    if (admin && createdTopics.length > 0) {
      await admin.deleteTopics({ topics: [...createdTopics] }).catch(() => undefined)
    }
    await rawProducer?.close().catch(() => undefined)
    await admin?.close().catch(() => undefined)
    await container?.stop({ remove: true, removeVolumes: true }).catch(() => undefined)
    if (previousEnterprise === undefined) delete process.env.OM_ENABLE_ENTERPRISE_MODULES
    else process.env.OM_ENABLE_ENTERPRISE_MODULES = previousEnterprise
  })

  async function createTopicSet(partitions = 2, dltRetentionMs = 604_800_000) {
    const id = randomUUID().slice(0, 8)
    const topic = `om.test.${id}.work`
    const retryTopic = `om.test.${id}.retry`
    const deadLetterTopic = `om.test.${id}.dlt`
    const consumerGroup = `om.test.${id}.workers`
    await admin.createTopics({
      topics: [
        { topic, partitions, replicas: 1 },
        { topic: retryTopic, partitions, replicas: 1 },
        { topic: deadLetterTopic, partitions, replicas: 1 },
      ],
      configs: [{ name: 'retention.ms', value: String(dltRetentionMs) }],
    })
    createdTopics.push(topic, retryTopic, deadLetterTopic)
    return { topic, retryTopic, deadLetterTopic, consumerGroup }
  }

  function routeSettings(topics, overrides = {}) {
    return {
      brokers: [broker],
      expectedClusterId: CLUSTER_ID,
      tls: false,
      topic: topics.topic,
      deadLetterTopic: topics.deadLetterTopic,
      consumerGroup: topics.consumerGroup,
      sessionTimeoutMs: 6_000,
      heartbeatIntervalMs: 1_500,
      maxPollIntervalMs: 30_000,
      ...overrides,
    }
  }

  it('passes verifyQueueDriverConformance with retryTopic and without retryTopic', async () => {
    const tWithRetry = await createTopicSet(1)
    await waitForKafkaGroupCoordinator(admin, [tWithRetry.consumerGroup, `${tWithRetry.consumerGroup}.retry`])
    await verifyQueueDriverConformance({
      definition: queueDriver,
      queueName: 'example-todos-bulk-complete',
      settings: routeSettings(tWithRetry, {
        retryTopic: tWithRetry.retryTopic,
        retryDelayMs: 1_000,
        deliveryLimit: 3,
      }),
      timeoutMs: 20_000,
      redelivery: true,
    })

    const tInProcess = await createTopicSet(1)
    await verifyQueueDriverConformance({
      definition: queueDriver,
      queueName: 'example-todos-bulk-complete',
      settings: routeSettings(tInProcess, {
        inProcessBackoffMs: 100,
        deliveryLimit: 3,
      }),
      timeoutMs: 15_000,
      redelivery: true,
    })
  })

  it('rejects mismatched expectedClusterId on createDriver and preserves identity parity across bootstrap aliases', async () => {
    const topics = await createTopicSet(1)
    const badRoute = queueDriver.prepareRoute({
      queueName: 'example-todos-bulk-complete',
      settings: routeSettings(topics, { expectedClusterId: 'wrong-cluster-id' }),
    })
    await assert.rejects(
      () =>
        queueDriver.createDriver({
          routes: new Map([['example-todos-bulk-complete', badRoute]]),
          signal: deadline(5_000),
          timeoutMs: 5_000,
        }),
      (err) => err?.code === 'unavailable',
    )

    const routeA = queueDriver.prepareRoute({
      queueName: 'example-todos-bulk-complete',
      settings: routeSettings(topics, { brokers: [broker] }),
    })
    const routeB = queueDriver.prepareRoute({
      queueName: 'example-todos-bulk-complete',
      settings: routeSettings(topics, { brokers: [aliasBroker] }),
    })
    assert.equal(routeA.sourceIdentity, routeB.sourceIdentity)
    assert.equal(routeA.deadLetterIdentity, routeB.deadLetterIdentity)
    assert.deepEqual(routeA.exclusiveIdentities, routeB.exclusiveIdentities)
  })

  it('verifies tenant-id partition keying, verifyBrokerConfig DLT retention, delay/size rejection, and lowWatermark > 0 lag', async () => {
    const topics = await createTopicSet(1, 120_000)
    const tenantUuid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'

    // verifyBrokerConfig fails closed when deadLetterRetentionMs > broker retention.ms
    const tooHighRetention = queueDriver.prepareRoute({
      queueName: 'example-todos-bulk-complete',
      settings: routeSettings(topics, {
        verifyBrokerConfig: true,
        deadLetterRetentionMs: 604_800_000,
      }),
    })
    const runtime = await queueDriver.createDriver({
      routes: new Map([['example-todos-bulk-complete', tooHighRetention]]),
      signal: deadline(),
      timeoutMs: 10_000,
    })
    try {
      await assert.rejects(
        () =>
          runtime.startConsumer(tooHighRetention, {
            signal: deadline(),
            concurrency: 1,
            deliver: async () => 'ack',
          }),
        (err) => err?.code === 'incompatible_route',
      )

      // Valid retention + tenant-id partition keying
      const validRoute = queueDriver.prepareRoute({
        queueName: 'example-todos-bulk-complete',
        settings: routeSettings(topics, {
          verifyBrokerConfig: true,
          deadLetterRetentionMs: 120_000,
          partitionKey: 'tenant-id',
          maxPayloadBytes: 256,
        }),
      })

      // Delay > 0 and oversize payload rejected before broker I/O
      await assert.rejects(
        () => runtime.publish(validRoute, makeEnvelope('example-todos-bulk-complete', {}), { delayMs: 500, signal: deadline() }),
        (err) => err?.code === 'unsupported_delay',
      )
      await assert.rejects(
        () => runtime.publish(validRoute, 'x'.repeat(300), { delayMs: 0, signal: deadline() }),
        (err) => err?.code === 'payload_too_large',
      )

      // Publish with scope.tenantId (example-todos-bulk-complete shape) and verify Kafka key
      const encoded = makeEnvelope('example-todos-bulk-complete', { scope: { tenantId: tenantUuid } })
      await runtime.publish(validRoute, encoded, { delayMs: 0, signal: deadline() })

      const keyCheckConsumer = new Consumer({
        clientId: 'key-check',
        bootstrapBrokers: [broker],
        groupId: `key-check-${randomUUID().slice(0, 8)}`,
        deserializers: stringDeserializers,
      })
      try {
        const keyStream = await keyCheckConsumer.consume({
          topics: [topics.topic],
          mode: MessagesStreamModes.EARLIEST,
          fallbackMode: MessagesStreamFallbackModes.EARLIEST,
          autocommit: false,
        })
        const firstMsg = await new Promise((resolve, reject) => {
          const t = setTimeout(() => reject(new Error('timeout reading key')), 5_000)
          keyStream.once('data', (m) => {
            clearTimeout(t)
            resolve(m)
          })
        })
        assert.equal(firstMsg.key, tenantUuid)
        assert.equal(firstMsg.headers.get('x-om-attempt'), '1')
        assert.equal(firstMsg.headers.get('x-om-envelope-version'), '1')
        await keyStream.close()
      } finally {
        await keyCheckConsumer.close()
      }

      // Test status() deadLetterReady when lowWatermark > 0 after log truncation (deleteRecords)
      await rawProducer.send({
        messages: [
          { topic: topics.deadLetterTopic, partition: 0, key: 'd1', value: 'v1' },
          { topic: topics.deadLetterTopic, partition: 0, key: 'd2', value: 'v2' },
          { topic: topics.deadLetterTopic, partition: 0, key: 'd3', value: 'v3' },
        ],
      })
      await admin.deleteRecords({
        topics: [{ name: topics.deadLetterTopic, partitions: [{ partition: 0, offset: 2n }] }],
      })
      const status = await runtime.status(validRoute, { signal: deadline() })
      assert.equal(status.deadLetterReady, 1, 'deadLetterReady must subtract lowWatermark when uncommitted')
      assert.equal(status.retryReady, null)
    } finally {
      await runtime.close({ signal: deadline() })
    }
  })

  it('bounds retry-topic head wait to retryDelayMs under skewed/inverted/far-future timestamps and quarantines invalid retry timestamps', async () => {
    const topics = await createTopicSet(1)
    const route = queueDriver.prepareRoute({
      queueName: 'example-todos-bulk-complete',
      settings: routeSettings(topics, {
        retryTopic: topics.retryTopic,
        retryDelayMs: 1_000,
        deliveryLimit: 5,
      }),
    })
    const runtime = await queueDriver.createDriver({
      routes: new Map([['example-todos-bulk-complete', route]]),
      signal: deadline(),
      timeoutMs: 10_000,
    })

    const received = []
    const consumer = await runtime.startConsumer(route, {
      signal: deadline(),
      concurrency: 1,
      async deliver(encoded, attempt) {
        received.push({ id: JSON.parse(encoded).id, attempt, at: Date.now() })
        return 'ack'
      },
    })

    try {
      const startMs = Date.now()
      const envFarFuture = makeEnvelope('example-todos-bulk-complete', { order: 1 }, 'job-far-future')
      const envEarlier = makeEnvelope('example-todos-bulk-complete', { order: 2 }, 'job-earlier')
      const envBadTimestamp = makeEnvelope('example-todos-bulk-complete', { order: 3 }, 'job-bad-ts')

      // Append inverted timestamps + malformed timestamp directly into retryTopic partition 0
      await rawProducer.send({
        messages: [
          {
            topic: topics.retryTopic,
            partition: 0,
            key: 'job-far-future',
            value: envFarFuture,
            headers: {
              'x-om-queue': 'example-todos-bulk-complete',
              'x-om-job-id': 'job-far-future',
              'x-om-attempt': '2',
              'x-om-envelope-version': '1',
              'x-om-retry-at': String(startMs + 60_000), // Far future: MUST clamp to 1_000ms!
            },
          },
          {
            topic: topics.retryTopic,
            partition: 0,
            key: 'job-earlier',
            value: envEarlier,
            headers: {
              'x-om-queue': 'example-todos-bulk-complete',
              'x-om-job-id': 'job-earlier',
              'x-om-attempt': '3',
              'x-om-envelope-version': '1',
              'x-om-retry-at': String(startMs + 100), // Inverted earlier target time behind head
            },
          },
          {
            topic: topics.retryTopic,
            partition: 0,
            key: 'job-bad-ts',
            value: envBadTimestamp,
            headers: {
              'x-om-queue': 'example-todos-bulk-complete',
              'x-om-job-id': 'job-bad-ts',
              'x-om-attempt': '2',
              'x-om-envelope-version': '1',
              'x-om-retry-at': 'not-a-number',
            },
          },
        ],
      })

      await eventually(() => received.length, (len) => len === 2, 10_000)
      const elapsedMs = Date.now() - startMs

      // Far-future record was clamped to ~1_000ms (nowhere near 60_000ms!)
      assert.ok(elapsedMs < 6_000, `Expected far-future wait to clamp to retryDelayMs (1s), elapsed=${elapsedMs}ms`)
      assert.equal(received[0].id, 'job-far-future')
      assert.equal(received[0].attempt, 2)
      assert.equal(received[1].id, 'job-earlier')
      assert.equal(received[1].attempt, 3)

      // Invalid x-om-retry-at record quarantined directly to DLT
      await eventually(
        () => runtime.status(route, { signal: deadline() }),
        (s) => s.deadLetterReady === 1 && s.retryReady === 0,
        10_000,
      )
    } finally {
      await consumer.close({ signal: deadline() })
      await runtime.close({ signal: deadline() })
    }
  })

  it('dead-letters poison/malformed work without stalling healthy jobs and enforces fail-closed vs skip-malformed redrive', async () => {
    const topics = await createTopicSet(1)
    const routeFailClosed = queueDriver.prepareRoute({
      queueName: 'example-todos-bulk-complete',
      settings: routeSettings(topics, {
        retryTopic: topics.retryTopic,
        retryDelayMs: 1_000,
        deliveryLimit: 2,
        operatorAuth: { sasl: { mechanism: 'none' } },
        redriveSkipMalformed: false,
      }),
    })
    const routeNoOperator = queueDriver.prepareRoute({
      queueName: 'example-todos-bulk-complete',
      settings: routeSettings(topics, {
        retryTopic: topics.retryTopic,
        retryDelayMs: 1_000,
        deliveryLimit: 2,
      }),
    })
    const routeSkipMalformed = queueDriver.prepareRoute({
      queueName: 'example-todos-bulk-complete',
      settings: routeSettings(topics, {
        retryTopic: topics.retryTopic,
        retryDelayMs: 1_000,
        deliveryLimit: 2,
        operatorAuth: { sasl: { mechanism: 'none' } },
        redriveSkipMalformed: true,
      }),
    })

    const runtime = await queueDriver.createDriver({
      routes: new Map([['example-todos-bulk-complete', routeFailClosed]]),
      signal: deadline(),
      timeoutMs: 10_000,
    })

    let acceptPoison = false
    const seen = []
    const consumer = await runtime.startConsumer(routeFailClosed, {
      signal: deadline(),
      concurrency: 1,
      async deliver(encoded, attempt) {
        if (encoded === 'not-valid-json') return 'quarantine'
        const parsed = JSON.parse(encoded)
        seen.push({ id: parsed.id, attempt })
        if (parsed.id === 'job-poison' && !acceptPoison) return 'retry'
        return 'ack'
      },
    })

    try {
      const poisonEnv = makeEnvelope('example-todos-bulk-complete', { kind: 'poison' }, 'job-poison')
      const healthyEnv = makeEnvelope('example-todos-bulk-complete', { kind: 'healthy' }, 'job-healthy')

      // Malformed record first, then poison, then healthy
      await runtime.publish(routeFailClosed, 'not-valid-json', { delayMs: 0, signal: deadline() })
      await runtime.publish(routeFailClosed, poisonEnv, { delayMs: 0, signal: deadline() })
      await runtime.publish(routeFailClosed, healthyEnv, { delayMs: 0, signal: deadline() })

      // Healthy completes; malformed + poison end up in DLT (malformed at offset 0, poison at offset 1)
      await eventually(
        () => runtime.status(routeFailClosed, { signal: deadline() }),
        (s) => s.deadLetterReady === 2 && s.ready === 0 && s.retryReady === 0,
        15_000,
      )
      assert.ok(seen.some((e) => e.id === 'job-healthy' && e.attempt === 1))
      assert.equal(seen.filter((e) => e.id === 'job-poison').length, 2)

      // Missing operatorAuth fails closed with unsupported_operation
      await assert.rejects(
        () =>
          runtime.redrive(routeNoOperator, {
            signal: deadline(),
            limit: 10,
            isRecoverable: (encoded) => encoded !== 'not-valid-json',
          }),
        (err) => err?.code === 'unsupported_operation',
      )

      // Default redriveSkipMalformed: false stops at malformed offset 0 BEFORE publishing poison at offset 1
      acceptPoison = true
      const movedFailClosed = await runtime.redrive(routeFailClosed, {
        signal: deadline(10_000),
        limit: 10,
        isRecoverable: (encoded) => encoded !== 'not-valid-json',
      })
      assert.equal(movedFailClosed, 0)
      assert.equal((await runtime.status(routeFailClosed, { signal: deadline() })).deadLetterReady, 2)

      // Opt-in redriveSkipMalformed: true skips malformed offset 0 and republishes poison preserving jobId
      const redriveStart = Date.now()
      const movedSkip = await runtime.redrive(routeSkipMalformed, {
        signal: deadline(10_000),
        limit: 10,
        isRecoverable: (encoded) => encoded !== 'not-valid-json',
      })
      assert.equal(movedSkip, 1)
      assert.ok(Date.now() - redriveStart < 10_000)

      await eventually(
        () => seen.filter((e) => e.id === 'job-poison').length,
        (count) => count === 3,
        10_000,
      )
      // Redriven attempt resets to 1
      assert.equal(seen.filter((e) => e.id === 'job-poison')[2].attempt, 1)
      assert.equal((await runtime.status(routeSkipMalformed, { signal: deadline() })).deadLetterReady, 0)
    } finally {
      await consumer.close({ signal: deadline() })
      await runtime.close({ signal: deadline() })
    }
  })

  it('handles concurrent redrive calls across a multi-partition DLT with exclusive partition ownership and zero loss', async () => {
    const topics = await createTopicSet(2)
    const route = queueDriver.prepareRoute({
      queueName: 'example-todos-bulk-complete',
      settings: routeSettings(topics, {
        operatorAuth: { sasl: { mechanism: 'none' } },
      }),
    })
    const runtime = await queueDriver.createDriver({
      routes: new Map([['example-todos-bulk-complete', route]]),
      signal: deadline(),
      timeoutMs: 10_000,
    })

    try {
      const ids = ['job-r0', 'job-r1', 'job-r2', 'job-r3']
      await rawProducer.send({
        messages: ids.map((id, idx) => ({
          topic: topics.deadLetterTopic,
          partition: idx % 2,
          key: id,
          value: makeEnvelope('example-todos-bulk-complete', { idx }, id),
        })),
      })

      const [movedA, movedB] = await Promise.all([
        runtime.redrive(route, { signal: deadline(10_000), limit: 10, isRecoverable: () => true }),
        runtime.redrive(route, { signal: deadline(10_000), limit: 10, isRecoverable: () => true }),
      ])

      assert.equal(movedA + movedB, 4, `Expected exact total 4 moved across concurrent redrives, got ${movedA}+${movedB}`)
      const status = await runtime.status(route, { signal: deadline() })
      assert.equal(status.deadLetterReady, 0)
      assert.equal(status.ready, 4)
    } finally {
      await runtime.close({ signal: deadline() })
    }
  })

  it('enforces contiguous watermark under maxInFlightPerPartition > 1 and redelivers uncommitted head after close timeout', async () => {
    const topics = await createTopicSet(1)
    const route = queueDriver.prepareRoute({
      queueName: 'example-todos-bulk-complete',
      settings: routeSettings(topics, {
        maxInFlightPerPartition: 2,
      }),
    })
    const runtime = await queueDriver.createDriver({
      routes: new Map([['example-todos-bulk-complete', route]]),
      signal: deadline(),
      timeoutMs: 10_000,
    })

    const headStarted = Promise.withResolvers()
    const secondDone = Promise.withResolvers()
    const releaseHead = Promise.withResolvers()

    try {
      await runtime.publish(route, makeEnvelope('example-todos-bulk-complete', { n: 1 }, 'job-head'), { delayMs: 0, signal: deadline() })
      await runtime.publish(route, makeEnvelope('example-todos-bulk-complete', { n: 2 }, 'job-second'), { delayMs: 0, signal: deadline() })

      const c1 = await runtime.startConsumer(route, {
        signal: deadline(),
        concurrency: 2,
        async deliver(encoded) {
          const { id } = JSON.parse(encoded)
          if (id === 'job-head') {
            headStarted.resolve()
            await releaseHead.promise
            return 'ack'
          }
          secondDone.resolve()
          return 'ack'
        },
      })

      await Promise.all([headStarted.promise, secondDone.promise])
      // Close with tight deadline while offset 0 is still in-flight (offset 1 settled, but contiguous watermark MUST NOT advance!)
      await assert.rejects(() => c1.close({ signal: deadline(40) }), (err) => err?.code === 'timeout')
      releaseHead.resolve()

      // Fresh consumer must receive job-head again (never lost!)
      const redelivered = []
      const c2 = await runtime.startConsumer(route, {
        signal: deadline(),
        concurrency: 1,
        async deliver(encoded) {
          redelivered.push(JSON.parse(encoded).id)
          return 'ack'
        },
      })
      try {
        await eventually(() => redelivered.includes('job-head'), Boolean, 10_000)
      } finally {
        await c2.close({ signal: deadline() })
      }
    } finally {
      await runtime.close({ signal: deadline() })
    }
  })

  it('fences revoked partitions on consumer-group rebalance so stale handlers suppress retry/DLT produces and commits', async () => {
    const topics = await createTopicSet(2)
    const route = queueDriver.prepareRoute({
      queueName: 'example-todos-bulk-complete',
      settings: routeSettings(topics, {
        retryTopic: topics.retryTopic,
        retryDelayMs: 1_000,
        deliveryLimit: 2,
      }),
    })
    const runtime = await queueDriver.createDriver({
      routes: new Map([['example-todos-bulk-complete', route]]),
      signal: deadline(),
      timeoutMs: 10_000,
    })

    const stalledOnP0 = Promise.withResolvers()
    const stalledOnP1 = Promise.withResolvers()
    const releaseC1 = Promise.withResolvers()
    const c2Received = []

    const c1 = await runtime.startConsumer(route, {
      signal: deadline(),
      concurrency: 2,
      async deliver(encoded) {
        const { id } = JSON.parse(encoded)
        if (id === 'job-p0') stalledOnP0.resolve()
        if (id === 'job-p1') stalledOnP1.resolve()
        await releaseC1.promise
        // Returning 'quarantine' AFTER rebalance: any revoked partition MUST suppress DLT produce!
        return 'quarantine'
      },
    })

    let c2
    try {
      await rawProducer.send({
        messages: [
          { topic: topics.topic, partition: 0, key: 'job-p0', value: makeEnvelope('example-todos-bulk-complete', { p: 0 }, 'job-p0') },
          { topic: topics.topic, partition: 1, key: 'job-p1', value: makeEnvelope('example-todos-bulk-complete', { p: 1 }, 'job-p1') },
        ],
      })
      await Promise.all([stalledOnP0.promise, stalledOnP1.promise])

      // Join c2 to trigger rebalance: one partition revokes from c1 and moves to c2
      c2 = await runtime.startConsumer(route, {
        signal: deadline(),
        concurrency: 2,
        async deliver(encoded) {
          c2Received.push(JSON.parse(encoded).id)
          return 'ack'
        },
      })

      // Wait until c2 receives and acks its newly assigned partition's uncommitted record
      await eventually(() => c2Received.length >= 1, Boolean, 15_000)

      // Now release c1's stale handlers: BOTH partitions experienced rebalance revocation on c1,
      // so stale epochs MUST suppress DLT produces!
      releaseC1.resolve()
      await wait(400)

      const status = await runtime.status(route, { signal: deadline() })
      assert.equal(status.deadLetterReady, 0, 'Stale handlers after rebalance must suppress DLT produce')
    } finally {
      releaseC1.resolve()
      await c2?.close({ signal: deadline() }).catch(() => undefined)
      await c1.close({ signal: deadline() }).catch(() => undefined)
      await runtime.close({ signal: deadline() })
    }
  })

  it('integrates end-to-end through @open-mercato/queue driver-runtime for example-todos-bulk-complete', async () => {
    const topics = await createTopicSet(1)
    const routesJson = JSON.stringify({
      baseline: 'local',
      queues: {
        'example-todos-bulk-complete': routeSettings(topics, {
          retryTopic: topics.retryTopic,
          retryDelayMs: 1_000,
          deliveryLimit: 2,
          operatorAuth: { sasl: { mechanism: 'none' } },
        }),
      },
    })
    const prevStrategy = process.env.QUEUE_STRATEGY
    const prevRoutes = process.env.QUEUE_ROUTES
    const prevBaseDir = process.env.QUEUE_BASE_DIR
    const tempQueueDir = `/tmp/om-kafka-test-queue-${randomUUID().slice(0, 8)}`
    process.env.QUEUE_STRATEGY = 'npm:@open-mercato/enterprise-queue-kafka'
    process.env.QUEUE_ROUTES = routesJson
    process.env.QUEUE_BASE_DIR = tempQueueDir

    const registration = defineQueueProviderRegistration({
      packageMetadata: kafkaMetadata,
      load: async () => queueDriver,
    })

    try {
      await initializeQueueProviders([registration], { timeoutMs: 10_000 })
      const routing = await describeQueueRouting(['example-todos-bulk-complete'])
      assert.equal(routing.selection.mode, 'npm')
      assert.equal(routing.selection.packageName, '@open-mercato/enterprise-queue-kafka')
      assert.match(routing.fingerprint, /^[a-f0-9]{64}$/)

      const producer = createExternalQueueProducer('example-todos-bulk-complete')
      let failOnce = true
      const handled = []
      const worker = await startExternalQueueWorker(
        'example-todos-bulk-complete',
        async (job, ctx) => {
          handled.push({ jobId: ctx.jobId, attempt: ctx.attemptNumber, payload: job.payload })
          if (failOnce) {
            failOnce = false
            throw new Error('transient failure')
          }
        },
        { concurrency: 1 },
      )
      assert.ok(worker)
      try {
        const jobId = await producer.enqueue({ todoIds: ['t1'], scope: { tenantId: '11111111-1111-4111-8111-111111111111' } })
        await eventually(() => handled.length === 2, Boolean, 15_000)
        assert.equal(handled[0].jobId, jobId)
        assert.equal(handled[0].attempt, 1)
        assert.equal(handled[1].jobId, jobId)
        assert.equal(handled[1].attempt, 2)

        const status = await getExternalQueueStatus('example-todos-bulk-complete')
        assert.equal(status?.metrics.ready, 0)
        assert.equal(status?.metrics.deadLetterReady, 0)
        assert.equal(await redriveExternalQueue('example-todos-bulk-complete', 5), 0)
      } finally {
        await worker.close({ signal: deadline() })
      }
    } finally {
      await closeQueueProviders().catch(() => undefined)
      if (prevStrategy === undefined) delete process.env.QUEUE_STRATEGY
      else process.env.QUEUE_STRATEGY = prevStrategy
      if (prevRoutes === undefined) delete process.env.QUEUE_ROUTES
      else process.env.QUEUE_ROUTES = prevRoutes
      if (prevBaseDir === undefined) delete process.env.QUEUE_BASE_DIR
      else process.env.QUEUE_BASE_DIR = prevBaseDir
      const { rm } = await import('node:fs/promises')
      await rm(tempQueueDir, { recursive: true, force: true }).catch(() => undefined)
    }
  })

  it('does not dead-letter healthy jobs when worker closes gracefully during in-process retries', async () => {
    const topics = await createTopicSet(1)
    const route = queueDriver.prepareRoute({
      queueName: 'example-todos-bulk-complete',
      settings: routeSettings(topics, {
        inProcessBackoffMs: 250,
        deliveryLimit: 3,
      }),
    })
    const runtime = await queueDriver.createDriver({
      routes: new Map([['example-todos-bulk-complete', route]]),
      signal: deadline(),
      timeoutMs: 10_000,
    })

    const firstAttemptSeen = Promise.withResolvers()
    let accepting = true
    const consumer = await runtime.startConsumer(route, {
      signal: deadline(),
      concurrency: 1,
      async deliver() {
        firstAttemptSeen.resolve()
        if (!accepting) return 'retry'
        return 'retry'
      },
    })

    try {
      await runtime.publish(
        route,
        makeEnvelope('example-todos-bulk-complete', { kind: 'shutdown-safe' }, 'job-shutdown-safe'),
        { delayMs: 0, signal: deadline() },
      )
      await firstAttemptSeen.promise
      accepting = false
      await consumer.close({ signal: deadline(5_000) })

      const status = await runtime.status(route, { signal: deadline() })
      assert.equal(status.deadLetterReady, 0, 'Graceful shutdown must never dead-letter an uncommitted retried job')
      assert.equal(status.ready, 1, 'Uncommitted job must remain ready for redelivery after restart')
    } finally {
      await runtime.close({ signal: deadline() })
    }
  })

  it('keeps retry-forwarder monotonic timer bounded under wall-clock jumps during wait', async () => {
    const topics = await createTopicSet(1)
    const route = queueDriver.prepareRoute({
      queueName: 'example-todos-bulk-complete',
      settings: routeSettings(topics, {
        retryTopic: topics.retryTopic,
        retryDelayMs: 1_000,
        deliveryLimit: 3,
      }),
    })

    let simulatedWallClock = Date.now()
    const forwarder = await startRetryForwarder({
      settings: route.settings,
      timeoutMs: 10_000,
      signal: deadline(),
      now: () => simulatedWallClock,
    })

    const verifyConsumer = new Consumer({
      clientId: 'clock-jump-verify',
      bootstrapBrokers: [broker],
      groupId: `clock-jump-verify-${randomUUID().slice(0, 8)}`,
      deserializers: stringDeserializers,
    })
    const verifyStream = await verifyConsumer.consume({
      topics: [topics.topic],
      mode: MessagesStreamModes.EARLIEST,
      fallbackMode: MessagesStreamFallbackModes.EARLIEST,
      autocommit: false,
    })

    try {
      const startMs = Date.now()
      const received = Promise.withResolvers()
      verifyStream.once('data', (msg) => received.resolve(msg))

      await rawProducer.send({
        messages: [
          {
            topic: topics.retryTopic,
            partition: 0,
            key: 'job-clock-jump',
            value: makeEnvelope('example-todos-bulk-complete', { kind: 'clock' }, 'job-clock-jump'),
            headers: {
              'x-om-queue': 'example-todos-bulk-complete',
              'x-om-job-id': 'job-clock-jump',
              'x-om-attempt': '2',
              'x-om-envelope-version': '1',
              'x-om-retry-at': String(simulatedWallClock + 1_000),
            },
          },
        ],
      })

      // Jump wall clock backwards by 1 hour mid-wait; monotonic timer MUST still forward in ~1s!
      await wait(150)
      simulatedWallClock -= 3_600_000

      const forwarded = await Promise.race([
        received.promise,
        wait(5_000).then(() => {
          throw new Error('Retry forwarder stalled after wall-clock jump')
        }),
      ])
      const elapsedMs = Date.now() - startMs
      assert.equal(forwarded.headers.get('x-om-attempt'), '2')
      assert.ok(elapsedMs < 4_000, `Expected bounded monotonic wait despite wall-clock jump, elapsed=${elapsedMs}ms`)
    } finally {
      await verifyStream.close().catch(() => undefined)
      await verifyConsumer.close(true).catch(() => undefined)
      await forwarder.close(deadline()).catch(() => undefined)
    }
  })

  it('maintains consumer-group heartbeat liveness under slow backpressured handlers', async () => {
    const topics = await createTopicSet(1)
    const route = queueDriver.prepareRoute({
      queueName: 'example-todos-bulk-complete',
      settings: routeSettings(topics, {
        sessionTimeoutMs: 6_000,
        heartbeatIntervalMs: 1_000,
        maxPollIntervalMs: 15_000,
      }),
    })
    const runtime = await queueDriver.createDriver({
      routes: new Map([['example-todos-bulk-complete', route]]),
      signal: deadline(),
      timeoutMs: 10_000,
    })

    const completed = []
    const consumer = await runtime.startConsumer(route, {
      signal: deadline(),
      concurrency: 1,
      async deliver(encoded) {
        const { id } = JSON.parse(encoded)
        if (id === 'job-slow') {
          await wait(3_500)
        }
        completed.push(id)
        return 'ack'
      },
    })

    try {
      await runtime.publish(route, makeEnvelope('example-todos-bulk-complete', {}, 'job-slow'), { delayMs: 0, signal: deadline() })
      await runtime.publish(route, makeEnvelope('example-todos-bulk-complete', {}, 'job-after-slow'), { delayMs: 0, signal: deadline() })

      await eventually(() => completed.length === 2, Boolean, 15_000)
      assert.deepEqual(completed, ['job-slow', 'job-after-slow'])
      const status = await runtime.status(route, { signal: deadline() })
      assert.equal(status.consumers, 1)
      assert.equal(status.ready, 0)
    } finally {
      await consumer.close({ signal: deadline() })
      await runtime.close({ signal: deadline() })
    }
  })
})
