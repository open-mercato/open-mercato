import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:net'
import test from 'node:test'
import { GenericContainer, Wait } from 'testcontainers'
import { createKafkaBroadcastProducer, parseKafkaBrokers } from '@open-mercato/enterprise-kafka-kit'
import { Admin } from '@platformatic/kafka'
import { createModuleEvents } from '@open-mercato/shared/modules/events'
import {
  CROSS_PROCESS_EVENT_INSTANCE_ID,
  publishCrossProcessEvent,
  registerCrossProcessEventListener,
  waitForBrowserEventTransportReady,
} from '@open-mercato/events/bridge'
import {
  defineEventTransportRegistration,
  getBrowserEventTransportState,
  initializeEventTransports,
  onBrowserEventTransportStateChange,
  resetEventTransportRuntimeForTests,
} from '@open-mercato/events/transport'
import pkg from '../package.json' with { type: 'json' }
import { createKafkaEventTransport, eventTransport } from '../dist/index.js'

const KAFKA_IMAGE = 'apache/kafka:3.9.1'
const POSTGRES_IMAGE = 'postgres:17-alpine'

createModuleEvents({
  moduleId: 'kafka_evt_transport_it',
  events: [
    { id: 'kafka_evt_transport_it.staff_updated', label: 'Staff update', clientBroadcast: true },
    { id: 'kafka_evt_transport_it.portal_updated', label: 'Portal update', portalBroadcast: true },
    { id: 'kafka_evt_transport_it.doc_revoked', label: 'Private doc revocation', crossProcessBroadcast: true },
  ],
})

async function waitForCondition(fn, timeoutMs = 15_000, intervalMs = 50) {
  const deadline = Date.now() + timeoutMs
  let lastError
  while (Date.now() < deadline) {
    try {
      const value = await fn()
      if (value) return value
    } catch (error) {
      lastError = error
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
  if (lastError) throw lastError
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`)
}

async function allocateFreePort() {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '0.0.0.0', () => {
      const { port } = server.address()
      server.close((error) => error ? reject(error) : resolve(port))
    })
  })
}

async function startKafkaContainer() {
  const hostPort = await allocateFreePort()
  const container = await new GenericContainer(KAFKA_IMAGE)
    .withExposedPorts({ container: 9092, host: hostPort })
    .withEnvironment({
      KAFKA_NODE_ID: '1',
      KAFKA_PROCESS_ROLES: 'broker,controller',
      KAFKA_LISTENERS: 'PLAINTEXT://0.0.0.0:9092,CONTROLLER://0.0.0.0:9093',
      KAFKA_ADVERTISED_LISTENERS: `PLAINTEXT://127.0.0.1:${hostPort}`,
      KAFKA_CONTROLLER_LISTENER_NAMES: 'CONTROLLER',
      KAFKA_LISTENER_SECURITY_PROTOCOL_MAP: 'CONTROLLER:PLAINTEXT,PLAINTEXT:PLAINTEXT',
      KAFKA_CONTROLLER_QUORUM_VOTERS: '1@localhost:9093',
      KAFKA_OFFSETS_TOPIC_REPLICATION_FACTOR: '1',
      KAFKA_TRANSACTION_STATE_LOG_REPLICATION_FACTOR: '1',
      KAFKA_TRANSACTION_STATE_LOG_MIN_ISR: '1',
      KAFKA_AUTO_CREATE_TOPICS_ENABLE: 'false',
      CLUSTER_ID: 'MkU3OEVBNTcwNTJENDM2Qk',
    })
    .withWaitStrategy(Wait.forLogMessage('Kafka Server started'))
    .start()
  return { container, broker: `127.0.0.1:${hostPort}` }
}

async function startPostgresContainer() {
  const container = await new GenericContainer(POSTGRES_IMAGE)
    .withExposedPorts(5432)
    .withEnvironment({
      POSTGRES_USER: 'om_test',
      POSTGRES_PASSWORD: 'om_test_password',
      POSTGRES_DB: 'om_event_transport_it',
    })
    .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
    .start()
  const host = container.getHost()
  const port = container.getMappedPort(5432)
  return {
    container,
    databaseUrl: `postgres://om_test:om_test_password@${host}:${port}/om_event_transport_it`,
  }
}

test('Phase 4: two-replica Kafka group-less browser fan-out, zero consumer groups, 503 outage recovery, and private PostgreSQL isolation', { timeout: 120_000 }, async () => {
  const originalEnv = { ...process.env }
  const [{ container: kafkaContainer, broker }, { container: pgContainer, databaseUrl }] = await Promise.all([
    startKafkaContainer(),
    startPostgresContainer(),
  ])

  const admin = new Admin({
    clientId: 'om-event-transport-it-admin',
    bootstrapBrokers: [broker],
  })

  const topic = `om.it.browser-events.${randomUUID().slice(0, 8)}`
  let kafkaPaused = false
  let replicaBTransport = null
  let replicaCTransport = null
  let workerTransport = null
  let mismatchedTransport = null
  let fixtureProducer = null
  let unsubReplicaA = null
  let unsubPrivate = null
  let unsubState = null

  try {
    const metadata = await admin.metadata({ topics: [], forceUpdate: true })
    const clusterId = metadata.id
    assert.ok(clusterId && clusterId.length > 0, 'Expected broker cluster ID')

    await admin.createTopics({
      topics: [topic],
      partitions: 3,
      replicas: 1,
    })

    process.env.OM_ENABLE_ENTERPRISE_MODULES = 'true'
    process.env.OM_BROWSER_EVENT_TRANSPORT = '@open-mercato/enterprise-event-transport-kafka'
    process.env.DATABASE_URL = databaseUrl

    const baseSettings = {
      brokers: [broker],
      expectedClusterId: clusterId,
      tls: false,
      topic,
      namespace: 'prod',
      metadataRefreshMs: 1_500,
      publishTimeoutMs: 2_000,
      fetchMaxWaitMs: 200,
    }

    // 1. Replica A runs through the real @open-mercato/events host bridge + transport runtime
    await resetEventTransportRuntimeForTests()
    await initializeEventTransports([
      defineEventTransportRegistration({
        packageMetadata: pkg,
        load: async () => eventTransport,
        settings: () => baseSettings,
      }),
    ])

    const replicaABrowserEvents = []
    const replicaAPrivateEvents = []
    const stateHistory = []
    unsubState = onBrowserEventTransportStateChange((state) => {
      stateHistory.push(state)
    })

    unsubReplicaA = registerCrossProcessEventListener(
      (envelope) => {
        if (envelope.originInstanceId === CROSS_PROCESS_EVENT_INSTANCE_ID) return
        replicaABrowserEvents.push(envelope)
      },
      { lane: 'browser' },
    )
    unsubPrivate = registerCrossProcessEventListener(
      (envelope) => {
        replicaAPrivateEvents.push(envelope)
      },
      { lane: 'private' },
    )

    assert.equal(await waitForBrowserEventTransportReady({ timeoutMs: 5_000 }), true)
    assert.equal(getBrowserEventTransportState(), 'ready')

    // 2. Replica B (same namespace 'prod') and Replica C (distinct namespace 'staging')
    replicaBTransport = createKafkaEventTransport(baseSettings)
    replicaCTransport = createKafkaEventTransport({
      ...baseSettings,
      namespace: 'staging',
    })
    workerTransport = createKafkaEventTransport(baseSettings)

    const replicaBEvents = []
    const replicaCEvents = []
    const replicaBSub = await replicaBTransport.subscribe({
      onMessage: (serialized) => {
        replicaBEvents.push(JSON.parse(serialized))
      },
      onStateChange: () => {},
    })
    const replicaCSub = await replicaCTransport.subscribe({
      onMessage: (serialized) => {
        replicaCEvents.push(JSON.parse(serialized))
      },
      onStateChange: () => {},
    })
    assert.equal(replicaBSub.state, 'ready')
    assert.equal(replicaCSub.state, 'ready')

    // 3. Worker publishes staff + portal browser broadcasts -> both Replica A & Replica B receive once; Replica C (different namespace) receives zero!
    const staffEnvelope = {
      event: 'kafka_evt_transport_it.staff_updated',
      payload: { id: 'todo-1', tenantId: 't1', organizationId: 'o1' },
      options: { tenantId: 't1', organizationId: 'o1' },
      originPid: 4242,
      originInstanceId: 'worker-instance-1',
    }
    const portalEnvelope = {
      event: 'kafka_evt_transport_it.portal_updated',
      payload: { id: 'order-1', tenantId: 't1', organizationId: 'o1', recipientUserId: 'cust-1' },
      options: { tenantId: 't1', organizationId: 'o1' },
      originPid: 4242,
      originInstanceId: 'worker-instance-1',
    }
    const fixture = await createKafkaBroadcastProducer({
      clientId: 'om-event-transport-it-fixtures',
      brokers: parseKafkaBrokers([broker], false),
      timeoutMs: baseSettings.publishTimeoutMs,
      tls: false,
    })
    fixtureProducer = fixture.producer
    await fixtureProducer.send({
      messages: [
        { 'x-om-lane': 'browser' },
        { 'x-om-namespace': 'prod' },
        { 'x-om-namespace': 'staging', 'x-om-lane': 'other' },
      ].map((headers) => ({
        topic,
        partition: 0,
        value: Buffer.from(JSON.stringify({
          ...staffEnvelope,
          payload: { ...staffEnvelope.payload, id: 'invalid-routing-headers' },
        })),
        headers,
      })),
    })
    for (const [namespace, marker] of [
      ['prod', 'prod-marker'],
      ['staging', 'staging-marker'],
    ]) {
      await fixtureProducer.send({
        messages: [{
          topic,
          partition: 0,
          value: Buffer.from(JSON.stringify({
            ...staffEnvelope,
            payload: { ...staffEnvelope.payload, id: marker },
          })),
          headers: { 'x-om-namespace': namespace, 'x-om-lane': 'browser' },
        }],
      })
    }
    await waitForCondition(() =>
      replicaABrowserEvents.some((event) => event.payload.id === 'prod-marker')
      && replicaBEvents.some((event) => event.payload.id === 'prod-marker')
      && replicaCEvents.some((event) => event.payload.id === 'staging-marker'),
    )
    assert.deepEqual(replicaABrowserEvents.map((event) => event.payload.id), ['prod-marker'])
    assert.deepEqual(replicaBEvents.map((event) => event.payload.id), ['prod-marker'])
    assert.deepEqual(replicaCEvents.map((event) => event.payload.id), ['staging-marker'])
    replicaABrowserEvents.length = 0
    replicaBEvents.length = 0
    replicaCEvents.length = 0

    await workerTransport.publish(JSON.stringify(staffEnvelope))
    await workerTransport.publish(JSON.stringify(portalEnvelope))

    // Also test self-echo suppression: publish via Replica A's host bridge -> Replica B receives it, Replica A suppresses its own echo!
    await publishCrossProcessEvent(
      'kafka_evt_transport_it.staff_updated',
      { id: 'from-replica-a', tenantId: 't1', organizationId: 'o1' },
      { tenantId: 't1', organizationId: 'o1' },
    )

    await waitForCondition(() => replicaABrowserEvents.length >= 2 && replicaBEvents.length >= 3, 10_000)

    assert.equal(replicaABrowserEvents.length, 2, 'Replica A should receive the 2 worker events and suppress its own echo')
    assert.deepEqual(
      replicaABrowserEvents.map((e) => e.event).sort(),
      ['kafka_evt_transport_it.portal_updated', 'kafka_evt_transport_it.staff_updated'],
    )
    assert.equal(replicaBEvents.length, 3, 'Replica B should receive all 3 prod broadcasts once')
    assert.equal(replicaCEvents.length, 0, 'Staging namespace replica must receive zero prod broadcasts')

    // Verify ZERO consumer groups were created on the Kafka cluster!
    const groups = await admin.listGroups()
    assert.equal(groups.size, 0, `Expected 0 consumer groups created for group-less SSE transport, got ${groups.size}`)

    // 4. Verify dynamic partition expansion is picked up on metadataRefreshMs
    await admin.createPartitions({
      topics: [{ name: topic, count: 4 }],
    })
    await new Promise((resolve) => setTimeout(resolve, 1_800))
    await workerTransport.publish(JSON.stringify({
      event: 'kafka_evt_transport_it.staff_updated',
      payload: { id: 'after-partition-expand', tenantId: 't1' },
      options: { tenantId: 't1' },
      originPid: 4242,
      originInstanceId: 'worker-instance-1',
    }))
    await waitForCondition(
      () => replicaABrowserEvents.some((e) => e.payload?.id === 'after-partition-expand'),
      10_000,
    )

    // 5. Simulate Kafka broker outage (docker pause) -> transport transitions to unavailable (SSE closes + 503),
    //    meanwhile private Documents coordination event STILL delivers over PostgreSQL!
    execFileSync('docker', ['pause', kafkaContainer.getId()])
    kafkaPaused = true

    await waitForCondition(() => getBrowserEventTransportState() === 'unavailable', 10_000)
    assert.equal(getBrowserEventTransportState(), 'unavailable')

    // Wait briefly for PG LISTEN client readiness if still connecting, then emit private revocation event
    await new Promise((resolve) => setTimeout(resolve, 300))
    await publishCrossProcessEvent(
      'kafka_evt_transport_it.doc_revoked',
      { documentId: 'doc-secret-1', action: 'reauth', tenantId: 't1' },
      { tenantId: 't1' },
    )
    await waitForCondition(() => replicaAPrivateEvents.length >= 1, 5_000)
    assert.equal(replicaAPrivateEvents[0].event, 'kafka_evt_transport_it.doc_revoked')
    assert.equal(
      replicaABrowserEvents.some((e) => e.event === 'kafka_evt_transport_it.doc_revoked'),
      false,
      'Private coordination events must never reach browser listeners',
    )

    // 6. Unpause Kafka -> Replica A automatically reconnects, re-seeks to LATEST, transitions back to ready,
    //    and delivers fresh post-recovery broadcasts!
    execFileSync('docker', ['unpause', kafkaContainer.getId()])
    kafkaPaused = false

    await waitForCondition(() => getBrowserEventTransportState() === 'ready', 15_000)
    assert.ok(stateHistory.includes('unavailable'), 'Expected unavailable state transition during Kafka outage')
    assert.equal(stateHistory[stateHistory.length - 1], 'ready', 'Expected final state ready after recovery')

    await workerTransport.publish(JSON.stringify({
      event: 'kafka_evt_transport_it.staff_updated',
      payload: { id: 'after-outage-recovery', tenantId: 't1' },
      options: { tenantId: 't1' },
      originPid: 4242,
      originInstanceId: 'worker-instance-1',
    }))
    await waitForCondition(
      () => replicaABrowserEvents.some((e) => e.payload?.id === 'after-outage-recovery'),
      10_000,
    )

    // Re-check zero consumer groups even after reconnect!
    const groupsAfterRecovery = await admin.listGroups()
    assert.equal(groupsAfterRecovery.size, 0, 'Expected 0 consumer groups even after reconnect recovery')

    // 7. Mismatched expectedClusterId fails closed
    mismatchedTransport = createKafkaEventTransport({
      ...baseSettings,
      expectedClusterId: 'WRONG_CLUSTER_ID',
    })
    const mismatchHealth = await mismatchedTransport.healthcheck({ timeoutMs: 2_000 })
    assert.equal(mismatchHealth.state, 'unavailable')
    await assert.rejects(
      () => mismatchedTransport.publish(JSON.stringify(staffEnvelope)),
      (err) => err?.name === 'EventTransportError',
    )

    await replicaBSub.unsubscribe()
    await replicaCSub.unsubscribe()
  } finally {
    if (kafkaPaused) {
      try {
        execFileSync('docker', ['unpause', kafkaContainer.getId()])
      } catch {
        // ignore unpause errors during teardown
      }
    }
    unsubReplicaA?.()
    unsubPrivate?.()
    unsubState?.()
    await Promise.allSettled([
      resetEventTransportRuntimeForTests(),
      replicaBTransport?.close(),
      replicaCTransport?.close(),
      workerTransport?.close(),
      mismatchedTransport?.close(),
      fixtureProducer?.close(),
      admin.close(),
    ])
    process.env = { ...originalEnv }
    await Promise.allSettled([
      kafkaContainer.stop(),
      pgContainer.stop(),
    ])
  }
})
