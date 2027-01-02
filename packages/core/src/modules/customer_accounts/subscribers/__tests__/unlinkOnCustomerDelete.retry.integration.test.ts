/** @jest-environment node */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { MikroORM } from '@mikro-orm/core'
import { PostgreSqlDriver, type EntityManager } from '@mikro-orm/postgresql'
import { createQueue, type Queue } from '@open-mercato/queue'
import type { StartedTestContainer } from 'testcontainers'
import { CustomerUser } from '../../data/entities'
import handleUnlinkPerson from '../unlinkOnPersonDelete'
import handleUnlinkCompany from '../unlinkOnCompanyDelete'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

type EventJobPayload = {
  event: 'customers.person.deleted' | 'customers.company.deleted'
  payload: { entityId: string; tenantId: string }
}

type TestOrm = MikroORM<PostgreSqlDriver, EntityManager<PostgreSqlDriver>>

describeWithPostgres('customer_accounts CRM delete cleanup retries & tenant scoping (real PostgreSQL + local queue)', () => {
  let postgres: StartedTestContainer | null = null
  let orm: TestOrm | null = null
  let queueDir: string | null = null
  let queue: Queue<EventJobPayload> | null = null

  function rootEm(): EntityManager {
    if (!orm) throw new Error('[internal] ORM is not started')
    return orm.em.fork()
  }

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    class LocalLoopbackPostgres extends GenericContainer {
      protected override async beforeContainerCreated(): Promise<void> {
        this.hostConfig.PortBindings = {
          '5432/tcp': [{ HostIp: '127.0.0.1', HostPort: '0' }],
        }
      }
    }
    const dbName = 'customer_accounts_unlink_retry'
    const dbPassword = randomUUID()
    postgres = await new LocalLoopbackPostgres('postgres:16')
      .withEnvironment({ POSTGRES_DB: dbName, POSTGRES_PASSWORD: dbPassword })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()
    orm = await MikroORM.init<PostgreSqlDriver, EntityManager<PostgreSqlDriver>>({
      driver: PostgreSqlDriver,
      host: '127.0.0.1',
      port: postgres.getMappedPort(5432),
      dbName,
      user: 'postgres',
      password: dbPassword,
      entities: [CustomerUser],
      debug: false,
      pool: { min: 0, max: 6 },
    })
    await orm.schema.create()
  }, 180_000)

  afterAll(async () => {
    await queue?.close().catch(() => undefined)
    if (queueDir) fs.rmSync(queueDir, { recursive: true, force: true })
    await orm?.close(true)
    await postgres?.stop()
  })

  beforeEach(async () => {
    await orm!.schema.clear()
    if (queueDir) fs.rmSync(queueDir, { recursive: true, force: true })
    queueDir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-ca-unlink-q-'))
    queue = createQueue<EventJobPayload>('events-customer-accounts-unlink', 'local', {
      baseDir: queueDir,
      concurrency: 1,
    })
  })

  afterEach(async () => {
    await queue?.close().catch(() => undefined)
    queue = null
    if (queueDir) {
      fs.rmSync(queueDir, { recursive: true, force: true })
      queueDir = null
    }
  })

  async function processOneEventJob(
    failNextUpdate: { remaining: number },
    observedAttempts: Array<{ jobId: string; attemptNumber: number }>,
  ) {
    return queue!.process(async (job, jobCtx) => {
      observedAttempts.push({ jobId: job.id, attemptNumber: jobCtx.attemptNumber })
      const realEm = rootEm()
      const guardedEm = new Proxy(realEm, {
        get(target, prop, receiver) {
          if (prop === 'nativeUpdate') {
            return async (...args: Parameters<EntityManager['nativeUpdate']>) => {
              if (failNextUpdate.remaining > 0) {
                failNextUpdate.remaining -= 1
                throw new Error('simulated transient PostgreSQL disconnect')
              }
              return target.nativeUpdate(...args)
            }
          }
          const value = Reflect.get(target, prop, receiver)
          return typeof value === 'function' ? value.bind(target) : value
        },
      })
      const ctx = {
        resolve: <T,>(name: string): T => {
          if (name === 'em') return guardedEm as T
          throw new Error(`[internal] Unexpected resolve ${name}`)
        },
      }
      if (job.payload.event === 'customers.person.deleted') {
        await handleUnlinkPerson(job.payload.payload, ctx)
      } else {
        await handleUnlinkCompany(job.payload.payload, ctx)
      }
    }, { limit: 1 })
  }

  it.each([
    {
      event: 'customers.person.deleted' as const,
      field: 'personEntityId' as const,
    },
    {
      event: 'customers.company.deleted' as const,
      field: 'customerEntityId' as const,
    },
  ])(
    'retries failed $event cleanup to clear only target tenant references and redelivers idempotently',
    async ({ event, field }) => {
      const tenantA = randomUUID()
      const tenantB = randomUUID()
      const orgA = randomUUID()
      const orgB = randomUUID()
      const deletedEntityId = randomUUID()
      const siblingEntityId = randomUUID()

      const seedEm = rootEm()
      const targetUser = seedEm.create(CustomerUser, {
        tenantId: tenantA,
        organizationId: orgA,
        email: `target-${randomUUID()}@example.test`,
        emailHash: randomUUID(),
        displayName: 'Target User',
        [field]: deletedEntityId,
      })
      const siblingUser = seedEm.create(CustomerUser, {
        tenantId: tenantA,
        organizationId: orgA,
        email: `sibling-${randomUUID()}@example.test`,
        emailHash: randomUUID(),
        displayName: 'Sibling User',
        [field]: siblingEntityId,
      })
      const otherTenantUser = seedEm.create(CustomerUser, {
        tenantId: tenantB,
        organizationId: orgB,
        email: `other-tenant-${randomUUID()}@example.test`,
        emailHash: randomUUID(),
        displayName: 'Other Tenant User',
        // Same UUID in another tenant proves tenant scoping on nativeUpdate
        [field]: deletedEntityId,
      })
      seedEm.persist([targetUser, siblingUser, otherTenantUser])
      await seedEm.flush()

      const jobPayload: EventJobPayload = {
        event,
        payload: { entityId: deletedEntityId, tenantId: tenantA },
      }

      const observedAttempts: Array<{ jobId: string; attemptNumber: number }> = []

      // Attempt 1: transient DB failure — subscriber rethrows so LocalQueue fails & schedules automatic retry
      const jobId = await queue!.enqueue(jobPayload)
      const attempt1 = await processOneEventJob({ remaining: 1 }, observedAttempts)
      expect(attempt1.failed).toBe(1)
      expect(attempt1.processed).toBe(0)
      expect(observedAttempts).toEqual([{ jobId, attemptNumber: 1 }])

      const afterFailEm = rootEm()
      expect((await afterFailEm.findOneOrFail(CustomerUser, { id: targetUser.id }))[field]).toBe(deletedEntityId)
      expect((await afterFailEm.findOneOrFail(CustomerUser, { id: siblingUser.id }))[field]).toBe(siblingEntityId)
      expect((await afterFailEm.findOneOrFail(CustomerUser, { id: otherTenantUser.id }))[field]).toBe(deletedEntityId)

      // Attempt 2: LocalQueue's own automatic retry of the SAME job succeeds and clears ONLY tenantA target reference
      let attempt2 = { processed: 0, failed: 0 }
      const retryDeadline = Date.now() + 5_000
      while (attempt2.processed === 0 && Date.now() < retryDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 250))
        attempt2 = await processOneEventJob({ remaining: 0 }, observedAttempts)
      }
      expect(attempt2.processed).toBe(1)
      expect(attempt2.failed).toBe(0)
      expect(observedAttempts).toEqual([
        { jobId, attemptNumber: 1 },
        { jobId, attemptNumber: 2 },
      ])

      const afterRetryEm = rootEm()
      const clearedTarget = await afterRetryEm.findOneOrFail(CustomerUser, { id: targetUser.id })
      const untouchedSibling = await afterRetryEm.findOneOrFail(CustomerUser, { id: siblingUser.id })
      const untouchedOtherTenant = await afterRetryEm.findOneOrFail(CustomerUser, { id: otherTenantUser.id })
      expect(clearedTarget[field]).toBeNull()
      expect(untouchedSibling[field]).toBe(siblingEntityId)
      expect(untouchedOtherTenant[field]).toBe(deletedEntityId)

      const targetUpdatedAfterRetry = clearedTarget.updatedAt?.getTime() ?? null
      const siblingUpdatedAfterRetry = untouchedSibling.updatedAt?.getTime() ?? null
      const otherTenantUpdatedAfterRetry = untouchedOtherTenant.updatedAt?.getTime() ?? null

      // Attempt 3: redelivery of the same event is idempotent with zero extra effects
      await new Promise((resolve) => setTimeout(resolve, 20))
      await queue!.enqueue(jobPayload)
      const attempt3 = await processOneEventJob({ remaining: 0 }, observedAttempts)
      expect(attempt3.processed).toBe(1)
      expect(attempt3.failed).toBe(0)

      const afterRedeliverEm = rootEm()
      const finalTarget = await afterRedeliverEm.findOneOrFail(CustomerUser, { id: targetUser.id })
      const finalSibling = await afterRedeliverEm.findOneOrFail(CustomerUser, { id: siblingUser.id })
      const finalOtherTenant = await afterRedeliverEm.findOneOrFail(CustomerUser, { id: otherTenantUser.id })
      expect(finalTarget[field]).toBeNull()
      expect(finalTarget.updatedAt?.getTime() ?? null).toBe(targetUpdatedAfterRetry)
      expect(finalSibling[field]).toBe(siblingEntityId)
      expect(finalSibling.updatedAt?.getTime() ?? null).toBe(siblingUpdatedAfterRetry)
      expect(finalOtherTenant[field]).toBe(deletedEntityId)
      expect(finalOtherTenant.updatedAt?.getTime() ?? null).toBe(otherTenantUpdatedAfterRetry)
    },
  )
})
