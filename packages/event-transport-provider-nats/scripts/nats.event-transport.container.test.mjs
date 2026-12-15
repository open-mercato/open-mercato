import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { Client as PgClient } from 'pg'
import { GenericContainer, Wait } from 'testcontainers'
import { createModuleEvents } from '@open-mercato/shared/modules/events'
import {
  CROSS_PROCESS_EVENT_INSTANCE_ID,
  publishCrossProcessEvent,
  registerCrossProcessEventListener,
  waitForBrowserEventTransportReady,
} from '@open-mercato/events/bridge'
import { createEventBus } from '@open-mercato/events/bus'
import {
  closeEventTransports,
  defineEventTransportRegistration,
  getBrowserEventTransportState,
  initializeEventTransports,
  onBrowserEventTransportStateChange,
  resetEventTransportRuntimeForTests,
} from '@open-mercato/events/transport'
import postgresPkg from '@open-mercato/event-transport-provider-postgres/package.json' with { type: 'json' }
import {
  createPostgresEventTransport,
  eventTransport as postgresEventTransport,
} from '@open-mercato/event-transport-provider-postgres'
import natsPkg from '../package.json' with { type: 'json' }
import { createNatsEventTransport, eventTransport as natsEventTransport } from '../dist/index.js'

const NATS_IMAGE = 'nats:2.10-alpine'
const POSTGRES_IMAGE = 'postgres:17-alpine'

createModuleEvents({
  moduleId: 'nats_evt_transport_it',
  events: [
    { id: 'nats_evt_transport_it.staff_updated', label: 'Staff update', clientBroadcast: true },
    { id: 'nats_evt_transport_it.portal_updated', label: 'Portal update', portalBroadcast: true },
    { id: 'nats_evt_transport_it.progress_tick', label: 'Progress tick', clientBroadcast: true },
    { id: 'nats_evt_transport_it.doc_revoked', label: 'Private doc revocation', crossProcessBroadcast: true },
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
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      server.close((error) => (error ? reject(error) : resolve(port)))
    })
  })
}

async function startNatsContainer() {
  const hostPort = await allocateFreePort()
  const container = await new GenericContainer(NATS_IMAGE)
    .withExposedPorts({ container: 4222, host: hostPort })
    .withWaitStrategy(Wait.forLogMessage('Server is ready'))
    .start()
  return {
    container,
    serverUrl: `nats://127.0.0.1:${hostPort}`,
  }
}

async function startPostgresContainer() {
  const container = await new GenericContainer(POSTGRES_IMAGE)
    .withExposedPorts(5432)
    .withEnvironment({
      POSTGRES_USER: 'om_test',
      POSTGRES_PASSWORD: 'om_test_password',
      POSTGRES_DB: 'om_event_transport_nats_it',
    })
    .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
    .start()
  const host = container.getHost()
  const port = container.getMappedPort(5432)
  return {
    container,
    databaseUrl: `postgres://om_test:om_test_password@${host}:${port}/om_event_transport_nats_it`,
  }
}

test('Real PostgreSQL + Core NATS qualification: default PG parity, two-replica NATS fan-out, disconnect/rejoin recovery, private lane isolation, persistent subscriber independence, and burst comparison', { timeout: 180_000 }, async () => {
  const originalEnv = { ...process.env }
  const [{ container: natsContainer, serverUrl }, { container: pgContainer, databaseUrl }] = await Promise.all([
    startNatsContainer(),
    startPostgresContainer(),
  ])

  const localQueueDir = mkdtempSync(path.join(tmpdir(), 'om-nats-evt-queue-'))
  let natsStopped = false

  try {
    // -----------------------------------------------------------------------
    // 1. Default PostgreSQL npm package parity against real PostgreSQL
    // -----------------------------------------------------------------------
    process.env.DATABASE_URL = databaseUrl
    delete process.env.OM_BROWSER_EVENT_TRANSPORT
    await resetEventTransportRuntimeForTests()
    await initializeEventTransports([
      defineEventTransportRegistration({
        packageMetadata: postgresPkg,
        load: async () => postgresEventTransport,
        settings: () => ({}),
      }),
    ])

    const pgReceived = []
    const unsubPgHost = registerCrossProcessEventListener((envelope) => {
      pgReceived.push(envelope)
    })

    // Separate PostgreSQL publisher process simulation
    const pgRemotePublisher = createPostgresEventTransport({ connectionString: databaseUrl })
    await waitForCondition(async () => {
      const probePayload = JSON.stringify({
        event: 'nats_evt_transport_it.staff_updated',
        payload: { id: 'pg-warmup', tenantId: 't1' },
        options: { tenantId: 't1' },
        originPid: 99999,
        originInstanceId: 'pg-warmup-proc',
      })
      await pgRemotePublisher.publish(probePayload)
      await new Promise((resolve) => setTimeout(resolve, 100))
      return pgReceived.some((e) => e.payload?.id === 'pg-warmup')
    }, 10_000, 100)

    // Oversize browser payload truncates; oversize private payload drops.
    await publishCrossProcessEvent(
      'nats_evt_transport_it.staff_updated',
      { id: 'oversize-staff', tenantId: 't1', huge: 'x'.repeat(10_000) },
      { tenantId: 't1' },
    )
    await publishCrossProcessEvent(
      'nats_evt_transport_it.doc_revoked',
      { documentId: 'oversize-doc', tenantId: 't1', huge: 'x'.repeat(10_000) },
      { tenantId: 't1' },
    )
    await waitForCondition(() => pgReceived.some((e) => e.payload?.id === 'oversize-staff'), 5_000)
    const truncated = pgReceived.find((e) => e.payload?.id === 'oversize-staff')
    assert.equal(truncated.payload.truncated, true)
    assert.equal(pgReceived.some((e) => e.event === 'nats_evt_transport_it.doc_revoked'), false)

    // Burst benchmark on PostgreSQL baseline (200 progress events)
    const pgBurstCount = 200
    const pgBurstReceived = []
    const unsubPgBurst = registerCrossProcessEventListener((envelope) => {
      if (envelope.event === 'nats_evt_transport_it.progress_tick') {
        pgBurstReceived.push(envelope)
      }
    })
    const pgBurstStart = performance.now()
    for (let i = 0; i < pgBurstCount; i += 1) {
      await publishCrossProcessEvent(
        'nats_evt_transport_it.progress_tick',
        { id: `pg-tick-${i}`, seq: i, tenantId: 't1' },
        { tenantId: 't1' },
      )
    }
    await waitForCondition(() => pgBurstReceived.length >= pgBurstCount, 15_000, 25)
    const pgBurstMs = Math.round(performance.now() - pgBurstStart)

    const pgActivityClient = new PgClient({ connectionString: databaseUrl })
    await pgActivityClient.connect()
    const pgBaselineConnections = await pgActivityClient.query(
      `SELECT count(*)::int AS cnt FROM pg_stat_activity WHERE datname = 'om_event_transport_nats_it' AND pid <> pg_backend_pid()`,
    )
    const pgBridgeConnectionCount = pgBaselineConnections.rows[0].cnt

    unsubPgBurst()
    unsubPgHost()
    await pgRemotePublisher.close()
    await closeEventTransports()

    // -----------------------------------------------------------------------
    // 2. Core NATS two-replica fan-out, namespace isolation, disconnect/rejoin,
    //    private PostgreSQL isolation, and durable persistent queue independence
    // -----------------------------------------------------------------------
    process.env.OM_BROWSER_EVENT_TRANSPORT = 'open-mercato/nats'
    await resetEventTransportRuntimeForTests()

    const natsSettingsProd = {
      servers: [serverUrl],
      namespace: 'prod',
      connectTimeoutMs: 3_000,
      publishTimeoutMs: 2_000,
      reconnectTimeWaitMs: 250,
      pingIntervalMs: 500,
      maxPingOut: 2,
    }

    await initializeEventTransports([
      defineEventTransportRegistration({
        packageMetadata: postgresPkg,
        load: async () => postgresEventTransport,
        settings: () => ({}),
      }),
      defineEventTransportRegistration({
        packageMetadata: natsPkg,
        load: async () => natsEventTransport,
        settings: () => natsSettingsProd,
      }),
    ])

    const replicaABrowserEvents = []
    const replicaAPrivateEvents = []
    const stateHistory = []
    const unsubState = onBrowserEventTransportStateChange((state) => {
      stateHistory.push(state)
    })

    // Replica A (full @open-mercato/events host bridge)
    const unsubReplicaA = registerCrossProcessEventListener(
      (envelope) => {
        if (envelope.originInstanceId === CROSS_PROCESS_EVENT_INSTANCE_ID) return
        replicaABrowserEvents.push(envelope)
      },
      { lane: 'browser' },
    )
    const unsubPrivate = registerCrossProcessEventListener(
      (envelope) => {
        replicaAPrivateEvents.push(envelope)
      },
      { lane: 'private' },
    )

    assert.equal(await waitForBrowserEventTransportReady({ timeoutMs: 5_000 }), true)
    assert.equal(getBrowserEventTransportState(), 'ready')

    // Replica B (same namespace 'prod'), Replica C (distinct namespace 'staging'), Worker publisher
    const replicaBTransport = createNatsEventTransport(natsSettingsProd)
    const replicaCTransport = createNatsEventTransport({ ...natsSettingsProd, namespace: 'staging' })
    const workerTransport = createNatsEventTransport(natsSettingsProd)

    const replicaBEvents = []
    const replicaCEvents = []
    const subB = await replicaBTransport.subscribe({
      onMessage: (serialized) => { replicaBEvents.push(JSON.parse(serialized)) },
      onStateChange: () => {},
    })
    const subC = await replicaCTransport.subscribe({
      onMessage: (serialized) => { replicaCEvents.push(JSON.parse(serialized)) },
      onStateChange: () => {},
    })
    assert.equal(subB.state, 'ready')
    assert.equal(subC.state, 'ready')

    // Worker publishes staff + portal broadcasts -> both Replica A and Replica B receive once; Replica C gets zero!
    const staffEnvelope = {
      event: 'nats_evt_transport_it.staff_updated',
      payload: { id: 'nats-staff-1', tenantId: 't1', organizationId: 'o1' },
      options: { tenantId: 't1', organizationId: 'o1' },
      originPid: 4242,
      originInstanceId: 'worker-instance-1',
    }
    const portalEnvelope = {
      event: 'nats_evt_transport_it.portal_updated',
      payload: { id: 'nats-portal-1', tenantId: 't1', organizationId: 'o1', recipientUserId: 'cust-1' },
      options: { tenantId: 't1', organizationId: 'o1' },
      originPid: 4242,
      originInstanceId: 'worker-instance-1',
    }
    await workerTransport.publish(JSON.stringify(staffEnvelope))
    await workerTransport.publish(JSON.stringify(portalEnvelope))

    await waitForCondition(
      () => replicaABrowserEvents.length === 2 && replicaBEvents.length === 2,
      10_000,
    )
    assert.deepEqual(
      replicaABrowserEvents.map((e) => e.payload.id),
      ['nats-staff-1', 'nats-portal-1'],
    )
    assert.deepEqual(
      replicaBEvents.map((e) => e.payload.id),
      ['nats-staff-1', 'nats-portal-1'],
    )
    assert.equal(replicaCEvents.length, 0, 'Distinct namespace staging must not receive prod broadcasts')

    // Host self-echo suppression: Replica A publishes via host bridge -> Replica B receives it, Replica A suppresses self-echo
    await publishCrossProcessEvent(
      'nats_evt_transport_it.staff_updated',
      { id: 'local-from-a', tenantId: 't1' },
      { tenantId: 't1' },
    )
    await waitForCondition(() => replicaBEvents.some((e) => e.payload.id === 'local-from-a'), 5_000)
    await new Promise((resolve) => setTimeout(resolve, 150))
    assert.equal(replicaABrowserEvents.some((e) => e.payload.id === 'local-from-a'), false)

    // Burst benchmark on Core NATS (200 progress events) + verify 0 PG notifications during browser burst!
    const pgBurstSpyClient = new PgClient({ connectionString: databaseUrl })
    await pgBurstSpyClient.connect()
    await pgBurstSpyClient.query('LISTEN om_event_bridge')
    let pgNotifiesDuringNatsBurst = 0
    pgBurstSpyClient.on('notification', () => {
      pgNotifiesDuringNatsBurst += 1
    })

    const natsBurstReceived = []
    const unsubNatsBurst = registerCrossProcessEventListener(
      (envelope) => {
        if (envelope.event === 'nats_evt_transport_it.progress_tick') {
          natsBurstReceived.push(envelope)
        }
      },
      { lane: 'browser' },
    )
    const natsBurstStart = performance.now()
    for (let i = 0; i < pgBurstCount; i += 1) {
      await workerTransport.publish(
        JSON.stringify({
          event: 'nats_evt_transport_it.progress_tick',
          payload: { id: `nats-tick-${i}`, seq: i, tenantId: 't1' },
          options: { tenantId: 't1' },
          originPid: 4242,
          originInstanceId: 'worker-instance-1',
        }),
      )
    }
    await waitForCondition(() => natsBurstReceived.length >= pgBurstCount, 15_000, 25)
    const natsBurstMs = Math.round(performance.now() - natsBurstStart)
    assert.equal(pgNotifiesDuringNatsBurst, 0, 'Browser burst on Core NATS must produce 0 PostgreSQL pg_notify calls')
    unsubNatsBurst()
    await pgBurstSpyClient.end()

    // -----------------------------------------------------------------------
    // 3. Outage: stop NATS container -> browser lane goes unavailable (503),
    //    private Documents event STILL delivers via PostgreSQL, PG browser
    //    envelopes ignored, persistent events queue stays independent!
    // -----------------------------------------------------------------------
    execFileSync('docker', ['stop', natsContainer.getId()], { stdio: 'ignore' })
    natsStopped = true

    await waitForCondition(() => getBrowserEventTransportState() === 'unavailable', 10_000, 50)
    assert.ok(stateHistory.includes('unavailable'), 'Expected unavailable state transition on NATS outage')

    // Emit private Documents revocation while NATS is DOWN -> must deliver via PostgreSQL to private lane only!
    await publishCrossProcessEvent(
      'nats_evt_transport_it.doc_revoked',
      { documentId: 'doc-outage-1', tenantId: 't1', action: 'invalidate' },
      { tenantId: 't1' },
    )
    await waitForCondition(
      () => replicaAPrivateEvents.some((e) => e.payload?.documentId === 'doc-outage-1'),
      10_000,
    )
    assert.equal(
      replicaABrowserEvents.some((e) => e.event === 'nats_evt_transport_it.doc_revoked'),
      false,
      'Private event must never reach browser listeners',
    )

    // Inject a browser-class event directly onto PostgreSQL om_event_bridge during NATS outage -> MUST be ignored!
    const pgInjector = new PgClient({ connectionString: databaseUrl })
    await pgInjector.connect()
    await pgInjector.query('SELECT pg_notify($1, $2)', [
      'om_event_bridge',
      JSON.stringify({
        event: 'nats_evt_transport_it.staff_updated',
        payload: { id: 'pg-injected-during-outage', tenantId: 't1' },
        options: { tenantId: 't1' },
        originPid: 77777,
        originInstanceId: 'legacy-pg-proc',
      }),
    ])
    await pgInjector.end()
    await new Promise((resolve) => setTimeout(resolve, 250))
    assert.equal(
      replicaABrowserEvents.some((e) => e.payload?.id === 'pg-injected-during-outage'),
      false,
      'Process configured with Core NATS must ignore PostgreSQL browser envelopes even during outage',
    )

    // Persistent `events` queue subscriber remains independently delivered during NATS outage!
    process.env.QUEUE_BASE_DIR = localQueueDir
    process.env.QUEUE_STRATEGY = 'local'
    process.env.OM_EVENTS_SINGLE_DELIVERY = 'false'
    const persistentReceived = []
    const bus = createEventBus({
      resolve: () => { throw new Error('unused') },
      queueStrategy: 'local',
    })
    bus.on(
      'nats_evt_transport_it.staff_updated',
      async (payload) => { persistentReceived.push(payload) },
      { persistent: true, id: 'it-persistent-sub' },
    )
    await bus.emit(
      'nats_evt_transport_it.staff_updated',
      { id: 'durable-during-outage', tenantId: 't1' },
      { persistent: true, tenantId: 't1' },
    )
    assert.equal(persistentReceived.length, 1)
    assert.equal(persistentReceived[0].id, 'durable-during-outage')

    // -----------------------------------------------------------------------
    // 4. Recovery: restart NATS container -> subscriptions rejoin & resume delivery!
    // -----------------------------------------------------------------------
    execFileSync('docker', ['start', natsContainer.getId()], { stdio: 'ignore' })
    natsStopped = false

    await waitForCondition(() => getBrowserEventTransportState() === 'ready', 15_000, 100)
    await waitForCondition(() => subB.state === 'ready', 15_000, 100)

    // Re-publish after recovery (fresh publisher or reconnected worker)
    const recoveredWorker = createNatsEventTransport(natsSettingsProd)
    await recoveredWorker.publish(
      JSON.stringify({
        event: 'nats_evt_transport_it.staff_updated',
        payload: { id: 'nats-after-recovery', tenantId: 't1' },
        options: { tenantId: 't1' },
        originPid: 4243,
        originInstanceId: 'worker-instance-2',
      }),
    )

    await waitForCondition(
      () =>
        replicaABrowserEvents.some((e) => e.payload.id === 'nats-after-recovery')
        && replicaBEvents.some((e) => e.payload.id === 'nats-after-recovery'),
      10_000,
    )

    console.log(
      JSON.stringify({
        qualification: 'cross-process-event-transport-providers',
        burstEvents: pgBurstCount,
        postgresBaseline: {
          elapsedMs: pgBurstMs,
          delivered: pgBurstReceived.length,
          pgBridgeConnectionsObserved: pgBridgeConnectionCount,
          pgNotificationsSent: pgBurstCount,
        },
        coreNats: {
          elapsedMs: natsBurstMs,
          delivered: natsBurstReceived.length,
          pgNotificationsDuringBrowserBurst: pgNotifiesDuringNatsBurst,
        },
      }, null, 2),
    )

    unsubReplicaA()
    unsubPrivate()
    unsubState()
    await subB.unsubscribe()
    await subC.unsubscribe()
    await Promise.all([
      replicaBTransport.close(),
      replicaCTransport.close(),
      workerTransport.close(),
      recoveredWorker.close(),
      pgActivityClient.end(),
      closeEventTransports(),
    ])
  } finally {
    if (natsStopped) {
      try {
        execFileSync('docker', ['start', natsContainer.getId()], { stdio: 'ignore' })
      } catch {
        // ignore cleanup error
      }
    }
    rmSync(localQueueDir, { recursive: true, force: true })
    await resetEventTransportRuntimeForTests().catch(() => undefined)
    process.env = { ...originalEnv }
    await Promise.allSettled([natsContainer.stop(), pgContainer.stop()])
  }
})
