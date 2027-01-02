/** @jest-environment node */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { MikroORM } from '@mikro-orm/core'
import { PostgreSqlDriver, type EntityManager } from '@mikro-orm/postgresql'
import { createQueue, type Queue } from '@open-mercato/queue'
import type { StartedTestContainer } from 'testcontainers'
import * as salesEntities from '../../data/entities'
import { SalesOrder, SalesQuote } from '../../data/entities'
import handlePersonDelete from '../reconcileOnCustomerDelete'
import handleCompanyDelete from '../reconcileOnCompanyDelete'
import handleAddressDelete from '../reconcileOnAddressDelete'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const SALES_ENTITY_CLASSES = Object.values(salesEntities).filter(
  (value): value is new (...args: unknown[]) => unknown => typeof value === 'function',
)

type SalesCleanupEventJob =
  | { event: 'customers.person.deleted'; payload: { entityId: string; tenantId: string } }
  | { event: 'customers.company.deleted'; payload: { entityId: string; tenantId: string } }
  | { event: 'customers.address.deleted'; payload: { id: string; tenantId: string } }

type TestOrm = MikroORM<PostgreSqlDriver, EntityManager<PostgreSqlDriver>>

describeWithPostgres('sales CRM delete cleanup retries & tenant scoping (real PostgreSQL + local queue)', () => {
  let postgres: StartedTestContainer | null = null
  let orm: TestOrm | null = null
  let queueDir: string | null = null
  let queue: Queue<SalesCleanupEventJob> | null = null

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
    const dbName = 'sales_crm_cleanup_retry'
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
      entities: SALES_ENTITY_CLASSES as never[],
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
    queueDir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-sales-cleanup-q-'))
    queue = createQueue<SalesCleanupEventJob>('events-sales-crm-cleanup', 'local', {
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
      const wrapEm = (sourceEm: EntityManager): EntityManager => new Proxy(sourceEm, {
        get(target, prop, receiver) {
          if (prop === 'nativeUpdate') {
            return async (...args: Parameters<EntityManager['nativeUpdate']>) => {
              if (failNextUpdate.remaining > 0) {
                failNextUpdate.remaining -= 1
                throw new Error('simulated transient PostgreSQL write failure')
              }
              return target.nativeUpdate(...args)
            }
          }
          if (prop === 'transactional') {
            return async (cb: (tx: EntityManager) => Promise<unknown>, options?: unknown) =>
              target.transactional((tx) => cb(wrapEm(tx)), options as never)
          }
          const value = Reflect.get(target, prop, receiver)
          return typeof value === 'function' ? value.bind(target) : value
        },
      })
      const guardedEm = wrapEm(realEm)
      const ctx = {
        resolve: <T,>(name: string): T => {
          if (name === 'em') return guardedEm as T
          throw new Error(`[internal] Unexpected resolve ${name}`)
        },
      }
      if (job.payload.event === 'customers.person.deleted') {
        await handlePersonDelete(job.payload.payload, ctx)
      } else if (job.payload.event === 'customers.company.deleted') {
        await handleCompanyDelete(job.payload.payload, ctx)
      } else {
        await handleAddressDelete(job.payload.payload, ctx)
      }
    }, { limit: 1 })
  }

  it.each(['customers.person.deleted', 'customers.company.deleted'] as const)(
    'retries failed %s reconciliation to clear only target tenant order & quote customerEntityId and redelivers idempotently',
    async (event) => {
      const tenantA = randomUUID()
      const tenantB = randomUUID()
      const orgA = randomUUID()
      const orgB = randomUUID()
      const deletedCustomerId = randomUUID()
      const siblingCustomerId = randomUUID()

      const em = rootEm()
      const targetOrder = em.create(SalesOrder, {
        tenantId: tenantA,
        organizationId: orgA,
        orderNumber: `ORD-T-${randomUUID().slice(0, 8)}`,
        currencyCode: 'USD',
        customerEntityId: deletedCustomerId,
      } as never)
      const targetQuote = em.create(SalesQuote, {
        tenantId: tenantA,
        organizationId: orgA,
        quoteNumber: `QUO-T-${randomUUID().slice(0, 8)}`,
        currencyCode: 'USD',
        customerEntityId: deletedCustomerId,
      } as never)
      const siblingOrder = em.create(SalesOrder, {
        tenantId: tenantA,
        organizationId: orgA,
        orderNumber: `ORD-S-${randomUUID().slice(0, 8)}`,
        currencyCode: 'USD',
        customerEntityId: siblingCustomerId,
      } as never)
      const otherTenantOrder = em.create(SalesOrder, {
        tenantId: tenantB,
        organizationId: orgB,
        orderNumber: `ORD-B-${randomUUID().slice(0, 8)}`,
        currencyCode: 'USD',
        customerEntityId: deletedCustomerId,
      } as never)
      const otherTenantQuote = em.create(SalesQuote, {
        tenantId: tenantB,
        organizationId: orgB,
        quoteNumber: `QUO-B-${randomUUID().slice(0, 8)}`,
        currencyCode: 'USD',
        customerEntityId: deletedCustomerId,
      } as never)
      em.persist([targetOrder, targetQuote, siblingOrder, otherTenantOrder, otherTenantQuote])
      await em.flush()

      const job: SalesCleanupEventJob = {
        event,
        payload: { entityId: deletedCustomerId, tenantId: tenantA },
      }

      const observedAttempts: Array<{ jobId: string; attemptNumber: number }> = []

      // Attempt 1: fails on first nativeUpdate — subscriber rethrows and LocalQueue schedules automatic retry
      const jobId = await queue!.enqueue(job)
      const attempt1 = await processOneEventJob({ remaining: 1 }, observedAttempts)
      expect(attempt1.failed).toBe(1)
      expect(observedAttempts).toEqual([{ jobId, attemptNumber: 1 }])

      // Attempt 2: LocalQueue's own automatic retry succeeds and clears ONLY tenantA target order & quote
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

      const verifyEm = rootEm()
      expect((await verifyEm.findOneOrFail(SalesOrder, { id: targetOrder.id })).customerEntityId).toBeNull()
      expect((await verifyEm.findOneOrFail(SalesQuote, { id: targetQuote.id })).customerEntityId).toBeNull()
      expect((await verifyEm.findOneOrFail(SalesOrder, { id: siblingOrder.id })).customerEntityId).toBe(siblingCustomerId)
      expect((await verifyEm.findOneOrFail(SalesOrder, { id: otherTenantOrder.id })).customerEntityId).toBe(deletedCustomerId)
      expect((await verifyEm.findOneOrFail(SalesQuote, { id: otherTenantQuote.id })).customerEntityId).toBe(deletedCustomerId)

      // Attempt 3: redelivery is idempotent
      await queue!.enqueue(job)
      const attempt3 = await processOneEventJob({ remaining: 0 }, observedAttempts)
      expect(attempt3.processed).toBe(1)
      expect(attempt3.failed).toBe(0)

      const finalEm = rootEm()
      expect((await finalEm.findOneOrFail(SalesOrder, { id: targetOrder.id })).customerEntityId).toBeNull()
      expect((await finalEm.findOneOrFail(SalesQuote, { id: targetQuote.id })).customerEntityId).toBeNull()
      expect((await finalEm.findOneOrFail(SalesOrder, { id: siblingOrder.id })).customerEntityId).toBe(siblingCustomerId)
      expect((await finalEm.findOneOrFail(SalesOrder, { id: otherTenantOrder.id })).customerEntityId).toBe(deletedCustomerId)
    },
  )

  it('retries failed customers.address.deleted reconciliation to clear only target tenant billing/shipping refs and redelivers idempotently', async () => {
    const tenantA = randomUUID()
    const tenantB = randomUUID()
    const orgA = randomUUID()
    const orgB = randomUUID()
    const deletedAddressId = randomUUID()
    const keptAddressId = randomUUID()

    const em = rootEm()
    const targetOrder = em.create(SalesOrder, {
      tenantId: tenantA,
      organizationId: orgA,
      orderNumber: `ORD-A-${randomUUID().slice(0, 8)}`,
      currencyCode: 'USD',
      billingAddressId: deletedAddressId,
      shippingAddressId: keptAddressId,
    } as never)
    const targetQuote = em.create(SalesQuote, {
      tenantId: tenantA,
      organizationId: orgA,
      quoteNumber: `QUO-A-${randomUUID().slice(0, 8)}`,
      currencyCode: 'USD',
      billingAddressId: keptAddressId,
      shippingAddressId: deletedAddressId,
    } as never)
    const otherTenantOrder = em.create(SalesOrder, {
      tenantId: tenantB,
      organizationId: orgB,
      orderNumber: `ORD-TB-${randomUUID().slice(0, 8)}`,
      currencyCode: 'USD',
      billingAddressId: deletedAddressId,
      shippingAddressId: deletedAddressId,
    } as never)
    em.persist([targetOrder, targetQuote, otherTenantOrder])
    await em.flush()

    const job: SalesCleanupEventJob = {
      event: 'customers.address.deleted',
      payload: { id: deletedAddressId, tenantId: tenantA },
    }

    const observedAttempts: Array<{ jobId: string; attemptNumber: number }> = []

    // Attempt 1 fails — LocalQueue schedules automatic retry
    const jobId = await queue!.enqueue(job)
    const attempt1 = await processOneEventJob({ remaining: 1 }, observedAttempts)
    expect(attempt1.failed).toBe(1)
    expect(observedAttempts).toEqual([{ jobId, attemptNumber: 1 }])

    // Attempt 2: LocalQueue's own automatic retry clears only matching tenantA billing/shipping references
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

    const verifyEm = rootEm()
    const updatedOrder = await verifyEm.findOneOrFail(SalesOrder, { id: targetOrder.id })
    const updatedQuote = await verifyEm.findOneOrFail(SalesQuote, { id: targetQuote.id })
    const untouchedOtherOrder = await verifyEm.findOneOrFail(SalesOrder, { id: otherTenantOrder.id })
    expect(updatedOrder.billingAddressId).toBeNull()
    expect(updatedOrder.shippingAddressId).toBe(keptAddressId)
    expect(updatedQuote.billingAddressId).toBe(keptAddressId)
    expect(updatedQuote.shippingAddressId).toBeNull()
    expect(untouchedOtherOrder.billingAddressId).toBe(deletedAddressId)
    expect(untouchedOtherOrder.shippingAddressId).toBe(deletedAddressId)

    // Attempt 3 redelivers cleanly without altering kept or cross-tenant references
    await queue!.enqueue(job)
    const attempt3 = await processOneEventJob({ remaining: 0 }, observedAttempts)
    expect(attempt3.processed).toBe(1)
    expect(attempt3.failed).toBe(0)

    const finalEm = rootEm()
    expect((await finalEm.findOneOrFail(SalesOrder, { id: targetOrder.id })).shippingAddressId).toBe(keptAddressId)
    expect((await finalEm.findOneOrFail(SalesQuote, { id: targetQuote.id })).billingAddressId).toBe(keptAddressId)
    expect((await finalEm.findOneOrFail(SalesOrder, { id: otherTenantOrder.id })).billingAddressId).toBe(deletedAddressId)
  })
})
