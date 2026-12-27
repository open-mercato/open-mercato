import 'reflect-metadata'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import net from 'node:net'
import { after, before, describe, it } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { GenericContainer, Wait } from 'testcontainers'
import { Admin } from '@platformatic/kafka'
import { ReflectMetadataProvider } from '@mikro-orm/decorators/legacy'
import { MikroORM } from '@mikro-orm/postgresql'
import { defineQueueProviderRegistration } from '@open-mercato/queue/driver'
import {
  closeQueueProviders,
  describeQueueRouting,
  initializeQueueProviders,
  startExternalQueueWorker,
} from '@open-mercato/queue/driver-runtime'
import { registerModules } from '@open-mercato/shared/lib/modules/registry'
import {
  defineSchedulerTriggerProviderRegistration,
  initializeSchedulerTriggerProviders,
  resetSchedulerTriggerProviderRuntimeForTests,
} from '../../scheduler/dist/trigger-provider.js'
import {
  ScheduledJob,
  ScheduledJobOccurrence,
  SchedulerTriggerHeartbeat,
} from '../../scheduler/dist/modules/scheduler/data/entities.js'
import { Migration20260123000000 } from '../../scheduler/dist/modules/scheduler/migrations/Migration20260123104444.js'
import { Migration20260126100000 } from '../../scheduler/dist/modules/scheduler/migrations/Migration20260126100000.js'
import { Migration20260126143000 } from '../../scheduler/dist/modules/scheduler/migrations/Migration20260126143000.js'
import { Migration20261211120000 } from '../../scheduler/dist/modules/scheduler/migrations/Migration20261211120000.js'
import { Migration20261212120000 } from '../../scheduler/dist/modules/scheduler/migrations/Migration20261212120000.js'
import { Migration20261214120000 } from '../../scheduler/dist/modules/scheduler/migrations/Migration20261214120000.js'
import { Migration20261214141758 } from '../../scheduler/dist/modules/scheduler/migrations/Migration20261214141758.js'
import {
  createPostgresActiveClockCallbacks,
  listPostgresScheduleExecutionsInEm,
  publishPendingOccurrencesInEm,
  reserveDueOccurrencesInEm,
  reserveManualOccurrenceInEm,
} from '../../scheduler/dist/modules/scheduler/lib/postgresTriggerStore.js'
import executeScheduleWorker from '../../scheduler/dist/modules/scheduler/workers/execute-schedule.worker.js'
import postgresTriggerMetadata from '../../scheduler-provider-postgres/package.json' with { type: 'json' }
import { postgresSchedulerTriggerProvider } from '../../scheduler-provider-postgres/dist/index.js'
import kafkaMetadata from '../package.json' with { type: 'json' }
import { queueDriver } from '../dist/index.js'
import { waitForKafkaGroupCoordinator } from './kafka-group-readiness.mjs'

const KAFKA_IMAGE = process.env.OM_KAFKA_TEST_IMAGE || 'apache/kafka:3.9.1'
const POSTGRES_IMAGE = process.env.OM_PG_TEST_IMAGE || 'postgres:17-alpine'
const CLUSTER_ID = 'MkU3OEVBNTcwNTJENDM2Qk'
const QUEUE_HOST_KEY = Symbol.for('@open-mercato/queue/driver-runtime/v1')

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
  throw new Error(`[internal] Kafka scheduler test timed out; last=${JSON.stringify(lastValue)}`)
}

async function resetQueueHost() {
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
}

describe('Enterprise Kafka Redis-free Scheduler Execution qualification (Phase 3, real PostgreSQL + KRaft)', () => {
  let kafkaContainer
  let pgContainer
  let broker
  let admin
  let orm
  const createdTopics = []
  const savedEnv = {
    OM_ENABLE_ENTERPRISE_MODULES: process.env.OM_ENABLE_ENTERPRISE_MODULES,
    QUEUE_STRATEGY: process.env.QUEUE_STRATEGY,
    QUEUE_ROUTES: process.env.QUEUE_ROUTES,
    OM_SCHEDULER_TRIGGER_PROVIDER: process.env.OM_SCHEDULER_TRIGGER_PROVIDER,
    REDIS_URL: process.env.REDIS_URL,
  }

  function restoreEnv() {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }

  async function createTopic(name, partitions = 2) {
    await admin.createTopics({ topics: [name], partitions, replicas: 1 })
    createdTopics.push(name)
  }

  before(async () => {
    // Guarantee zero Redis dependency throughout the entire Phase 3 suite.
    delete process.env.REDIS_URL
    process.env.OM_ENABLE_ENTERPRISE_MODULES = 'true'

    const kafkaPort = await allocateFreePort()
    const [startedKafka, startedPg] = await Promise.all([
      new GenericContainer(KAFKA_IMAGE)
        .withExposedPorts({ container: kafkaPort, host: kafkaPort })
        .withEnvironment({
          KAFKA_NODE_ID: '1',
          KAFKA_PROCESS_ROLES: 'broker,controller',
          KAFKA_LISTENERS: `PLAINTEXT://0.0.0.0:${kafkaPort},CONTROLLER://0.0.0.0:9093`,
          KAFKA_ADVERTISED_LISTENERS: `PLAINTEXT://127.0.0.1:${kafkaPort}`,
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
        .start(),
      new GenericContainer(POSTGRES_IMAGE)
        .withExposedPorts(5432)
        .withEnvironment({
          POSTGRES_USER: 'om_test',
          POSTGRES_PASSWORD: 'om_test_password',
          POSTGRES_DB: 'om_scheduler_test',
        })
        .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
        .withStartupTimeout(60_000)
        .start(),
    ])

    kafkaContainer = startedKafka
    pgContainer = startedPg
    broker = `127.0.0.1:${kafkaPort}`
    admin = new Admin({ clientId: 'om-kafka-sched-test-admin', bootstrapBrokers: [broker] })

    const pgPort = pgContainer.getMappedPort(5432)
    const pgUrl = `postgres://om_test:om_test_password@127.0.0.1:${pgPort}/om_scheduler_test`
    orm = await MikroORM.init({
      clientUrl: pgUrl,
      metadataProvider: ReflectMetadataProvider,
      entities: [ScheduledJob, ScheduledJobOccurrence, SchedulerTriggerHeartbeat],
      pool: { min: 1, max: 5 },
    })

    // Run all scheduler migrations including Migration20261212120000 (up, down, up idempotency check).
    const em = orm.em.fork()
    const driver = em.getDriver()
    const runMigration = async (MigrationClass, dir) => {
      const m = new MigrationClass(driver, orm.config)
      await m[dir]()
      for (const sql of m.getQueries()) {
        await em.execute(sql)
      }
    }
    await runMigration(Migration20260123000000, 'up')
    await runMigration(Migration20260126100000, 'up')
    await runMigration(Migration20260126143000, 'up')
    await runMigration(Migration20261211120000, 'up')
    await runMigration(Migration20261212120000, 'up')
    await runMigration(Migration20261212120000, 'down')
    await runMigration(Migration20261212120000, 'up')
    await runMigration(Migration20261214120000, 'up')
    await runMigration(Migration20261214141758, 'up')

    // Register example module with a scheduler-safe target queue so execute-schedule.worker authorizes it.
    registerModules([
      {
        id: 'example',
        workers: [
          {
            id: 'example:todos-bulk-complete',
            queue: 'example-todos-bulk-complete',
            concurrency: 2,
            schedulerTarget: {
              allowed: true,
              requiredFeatures: [],
            },
            handler: async () => undefined,
          },
        ],
      },
    ])
  })

  after(async () => {
    await resetSchedulerTriggerProviderRuntimeForTests().catch(() => undefined)
    await resetQueueHost()
    if (orm) await orm.close(true).catch(() => undefined)
    if (admin && createdTopics.length > 0) {
      await admin.deleteTopics({ topics: [...createdTopics] }).catch(() => undefined)
    }
    if (admin) await admin.close().catch(() => undefined)
    if (kafkaContainer) await kafkaContainer.stop().catch(() => undefined)
    if (pgContainer) await pgContainer.stop().catch(() => undefined)
    restoreEnv()
  })

  it('executes recurring and manual schedules over Kafka without Redis, fences duplicate rebalance delivery, rejects stale revisions, and projects occurrence history', async () => {
    const suffix = randomUUID().slice(0, 8)
    const schedWork = `om.test.sched.work.${suffix}`
    const schedDlt = `om.test.sched.dlt.${suffix}`
    const targetWork = `om.test.target.work.${suffix}`
    const targetDlt = `om.test.target.dlt.${suffix}`
    const schedulerGroup = `om.test.sched.workers.${suffix}`
    const targetGroup = `om.test.target.workers.${suffix}`
    await createTopic(schedWork, 2)
    await createTopic(schedDlt, 1)
    await createTopic(targetWork, 2)
    await createTopic(targetDlt, 1)
    await waitForKafkaGroupCoordinator(admin, [schedulerGroup, targetGroup])

    await resetSchedulerTriggerProviderRuntimeForTests()
    await resetQueueHost()

    process.env.OM_ENABLE_ENTERPRISE_MODULES = 'true'
    process.env.OM_SCHEDULER_TRIGGER_PROVIDER = 'open-mercato/postgres'
    process.env.QUEUE_STRATEGY = `npm:${kafkaMetadata.name}`
    process.env.QUEUE_ROUTES = JSON.stringify({
      baseline: 'local',
      queues: {
        'scheduler-execution': {
          brokers: [broker],
          expectedClusterId: CLUSTER_ID,
          tls: false,
          topic: schedWork,
          deadLetterTopic: schedDlt,
          consumerGroup: schedulerGroup,
          partitionKey: 'tenant-id',
        },
        'example-todos-bulk-complete': {
          brokers: [broker],
          expectedClusterId: CLUSTER_ID,
          tls: false,
          topic: targetWork,
          deadLetterTopic: targetDlt,
          consumerGroup: targetGroup,
          partitionKey: 'tenant-id',
        },
      },
    })

    const queueReg = defineQueueProviderRegistration({
      packageMetadata: kafkaMetadata,
      load: async () => queueDriver,
    })
    const pgTriggerReg = defineSchedulerTriggerProviderRegistration({
      packageMetadata: postgresTriggerMetadata,
      load: async () => postgresSchedulerTriggerProvider,
    })

    await initializeQueueProviders([queueReg])
    await initializeSchedulerTriggerProviders([pgTriggerReg])

    const routing = await describeQueueRouting()
    assert.equal(
      routing.routes.find((r) => r.queueName === 'scheduler-execution')?.transport,
      kafkaMetadata.name,
    )

    const tenantId = randomUUID()
    const orgId = randomUUID()
    const userId = randomUUID()
    const scheduleId = randomUUID()
    const dueTime = new Date(Date.now() - 60_000)

    const seedEm = orm.em.fork()
    await seedEm.execute(
      `insert into scheduled_jobs (
         id, tenant_id, organization_id, scope_type, name, schedule_type, schedule_value, timezone,
         target_type, target_queue, target_payload, source_type, source_module, is_enabled, trigger_revision, next_run_at
       ) values (?, ?, ?, 'organization', 'Kafka Periodic Sync', 'interval', '15m', 'UTC',
         'queue', 'example-todos-bulk-complete', '{}'::jsonb, 'module', 'example', true, 1, ?)`,
      [scheduleId, tenantId, orgId, dueTime],
    )

    const targetDeliveries = []
    const rbacService = {
      tenantHasFeature: async () => true,
      userHasAllFeatures: async () => true,
    }

    const { callbacks, close: closeCallbacks } = createPostgresActiveClockCallbacks({
      emProvider: () => orm.em,
    })

    let schedConsumer
    let targetConsumer
    try {
      schedConsumer = await startExternalQueueWorker(
        'scheduler-execution',
        async (job, ctx) => {
          const jobEm = orm.em.fork({ clear: true })
          try {
            await executeScheduleWorker(job, {
              ...ctx,
              resolve: (token) => {
                if (token === 'em') return jobEm
                if (token === 'rbacService') return rbacService
                throw new Error(`unexpected resolve(${token})`)
              },
            })
          } finally {
            jobEm.clear()
          }
        },
        { concurrency: 2 },
      )
      targetConsumer = await startExternalQueueWorker(
        'example-todos-bulk-complete',
        async (job) => {
          targetDeliveries.push(job.payload)
        },
        { concurrency: 2 },
      )

      // 1. Recurring occurrence reservation -> Kafka publish -> worker -> Kafka target queue.
      const reserved = await callbacks.reserveDueOccurrences({
        batchSize: 10,
        leaseOwner: 'ctrl-a',
        signal: deadline(),
      })
      assert.equal(reserved.reservedCount, 1)

      const [{ next_run_at: nextRunAfterRecurring }] = await orm.em.fork().execute(
        'select next_run_at from scheduled_jobs where id = ?',
        [scheduleId],
      )
      assert.ok(new Date(nextRunAfterRecurring).getTime() > Date.now(), 'recurring reservation advances next_run_at')

      const publishedRecurring = await callbacks.publishPendingOccurrences({
        batchSize: 10,
        leaseOwner: 'ctrl-a',
        leaseMs: 30_000,
        maxAttempts: 5,
        signal: deadline(),
      })
      assert.equal(publishedRecurring.publishedCount, 1)

      await eventually(() => targetDeliveries.length, (n) => n === 1, 20_000)
      assert.equal(targetDeliveries[0]._jobOrigin, 'scheduler')
      assert.equal(targetDeliveries[0].tenantId, tenantId)

      // 2. Manual reservation (HTTP actor) -> does NOT change next_run_at -> simulated crash after broker accept
      //    -> lease expires -> second publication with SAME occurrenceId/jobId -> atomic claim fences duplicate!
      const manualEm = orm.em.fork()
      const scheduleRow = await manualEm.findOneOrFail(ScheduledJob, { id: scheduleId })
      const manualReservation = await reserveManualOccurrenceInEm(manualEm, {
        schedule: scheduleRow,
        triggeredByUserId: userId,
      })

      const [{ next_run_at: nextRunAfterManual }] = await orm.em.fork().execute(
        'select next_run_at from scheduled_jobs where id = ?',
        [scheduleId],
      )
      assert.equal(
        new Date(nextRunAfterManual).toISOString(),
        new Date(nextRunAfterRecurring).toISOString(),
        'manual trigger must not advance recurring cadence',
      )

      // First publish succeeds onto Kafka, then simulate publisher crash before marking delivery_state='accepted'
      // by resetting delivery_state='pending' and expired lease, then running publishPendingOccurrences again!
      const firstManualPub = await callbacks.publishPendingOccurrences({
        batchSize: 10,
        leaseOwner: 'ctrl-crash',
        leaseMs: 30_000,
        maxAttempts: 5,
        signal: deadline(),
      })
      assert.equal(firstManualPub.publishedCount, 1)
      await eventually(() => targetDeliveries.length, (n) => n === 2, 20_000)

      // Simulate duplicate Kafka redelivery of the exact same manual occurrence after crash/rebalance:
      // directly republish the same manual occurrence envelope onto Kafka and verify worker claim fences it!
      await orm.em.fork().execute(
        `update scheduled_job_occurrences
         set delivery_state = 'pending', lease_owner = null, lease_expires_at = null
         where id = ?`,
        [manualReservation.occurrenceId],
      )
      // Directly exercise publishPendingOccurrencesInEm with a forced duplicate envelope onto Kafka:
      const dupPub = await publishPendingOccurrencesInEm(
        orm.em.fork(),
        async (envelope, opts) => {
          // Publish duplicate to Kafka through the same external producer.
          const { createRoutedQueueProducer } = await import('@open-mercato/queue/factory')
          return createRoutedQueueProducer('scheduler-execution').enqueue(envelope, { jobId: opts.jobId })
        },
        { batchSize: 10, leaseOwner: 'ctrl-recover', leaseMs: 30_000, maxAttempts: 5 },
      )
      assert.equal(dupPub.publishedCount, 0, 'already completed execution_state must not be re-claimed for publication')

      // Even if a duplicate message arrives directly on Kafka for the same already-completed occurrence,
      // the worker's atomic claimScheduledJobOccurrence must reject it with zero extra target enqueues!
      const { createRoutedQueueProducer } = await import('@open-mercato/queue/factory')
      await createRoutedQueueProducer('scheduler-execution').enqueue({
        scheduleId,
        tenantId,
        organizationId: orgId,
        scopeType: 'organization',
        triggerType: 'manual',
        triggeredByUserId: userId,
        occurrenceId: manualReservation.occurrenceId,
        triggerRevision: 1,
        scheduledAt: manualReservation.scheduledAt.toISOString(),
      }, { jobId: manualReservation.queueJobId })
      await wait(1_000)
      assert.equal(targetDeliveries.length, 2, 'duplicate occurrence delivery must be fenced to 1 execution')

      // 3. Stale revision: reserve a CLI manual occurrence (triggeredByUserId: null) at revision 1,
      //    then bump schedule.trigger_revision to 2 before publication -> superseded/skipped, zero execution!
      const cliReservation = await reserveManualOccurrenceInEm(orm.em.fork(), {
        schedule: scheduleRow,
        triggeredByUserId: null,
      })
      await orm.em.fork().execute(
        'update scheduled_jobs set trigger_revision = 2 where id = ?',
        [scheduleId],
      )
      const stalePub = await callbacks.publishPendingOccurrences({
        batchSize: 10,
        leaseOwner: 'ctrl-stale',
        leaseMs: 30_000,
        maxAttempts: 5,
        signal: deadline(),
      })
      assert.equal(stalePub.publishedCount, 0)
      const [staleRow] = await orm.em.fork().execute(
        'select delivery_state, execution_state from scheduled_job_occurrences where id = ?',
        [cliReservation.occurrenceId],
      )
      assert.equal(staleRow.delivery_state, 'superseded')
      assert.equal(staleRow.execution_state, 'skipped')
      assert.equal(targetDeliveries.length, 2)

      // 4. Verify OpenAPI execution history DTO projection from PostgreSQL with zero Redis.
      const history = await listPostgresScheduleExecutionsInEm(orm.em.fork(), {
        scheduleId,
        limit: 20,
      })
      assert.equal(history.length, 3)
      const manualItem = history.find((item) => item.id === manualReservation.occurrenceId)
      const recurringItem = history.find((item) => item.triggerType === 'scheduled')
      assert.ok(manualItem, 'expected manual occurrence in history')
      assert.equal(manualItem.triggerType, 'manual')
      assert.equal(manualItem.triggeredByUserId, userId)
      assert.equal(manualItem.status, 'completed')
      assert.equal(manualItem.queueJobId, manualReservation.queueJobId)
      assert.equal(manualItem.queueName, 'scheduler-execution')
      assert.ok(typeof manualItem.durationMs === 'number' && manualItem.durationMs >= 0)

      assert.ok(recurringItem, 'expected recurring occurrence in history')
      assert.equal(recurringItem.triggerType, 'scheduled')
      assert.equal(recurringItem.triggeredByUserId, null)
      assert.equal(recurringItem.status, 'completed')
    } finally {
      if (schedConsumer) await schedConsumer.close({ signal: deadline(10_000) }).catch(() => undefined)
      if (targetConsumer) await targetConsumer.close({ signal: deadline(10_000) }).catch(() => undefined)
      await closeCallbacks().catch(() => undefined)
      await resetSchedulerTriggerProviderRuntimeForTests().catch(() => undefined)
      await resetQueueHost()
    }
  })
})
