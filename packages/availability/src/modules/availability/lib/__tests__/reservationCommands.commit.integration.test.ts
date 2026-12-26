/** @jest-environment node */
import { randomUUID } from 'node:crypto'
import { MikroORM } from '@mikro-orm/core'
import { PostgreSqlDriver, type EntityManager } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import { commandRegistry, type CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import {
  beginTransactionLifetime,
  completeTransactionLifetime,
} from '@open-mercato/shared/lib/commands/transaction-lifetime'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { availabilityProviderRegistry } from '@open-mercato/shared/lib/availability'
import * as wmsEntities from '@open-mercato/core/modules/wms/data/entities'
import {
  InventoryBalance,
  InventoryReservation,
  ProductInventoryProfile,
  Warehouse,
  WarehouseLocation,
} from '@open-mercato/core/modules/wms/data/entities'
import {
  inventoryReservationCreateSchema,
  inventoryReservationReleaseSchema,
} from '@open-mercato/core/modules/wms/data/validators'
import { WmsReservationService } from '@open-mercato/core/modules/wms/lib/wmsReservationService'
import { releaseInventoryForCancelledOrder } from '@open-mercato/core/modules/wms_sales/lib/salesOrderInventoryAutomation'
import { AvailabilityPolicy, AvailabilityReservation } from '../../data/entities'
import { createPolicyResolutionService } from '../policyResolution'
import { reserveAvailability, type CommitAvailabilityResult } from '../reservationCommands'
import { CATALOG_VARIANTS_TABLE_SQL, seedCatalogVariant, softDeleteCatalogVariant } from './reservationCatalogFixture'
import '../../commands/reservations'

type RecordedEvent = { eventId: string; payload: Record<string, unknown> }

const mockRecordedEvents: RecordedEvent[] = []

jest.mock('../../events', () => {
  const actual = jest.requireActual('../../events')
  return {
    ...actual,
    emitAvailabilityEvent: jest.fn(async (eventId: string, payload: Record<string, unknown>) => {
      mockRecordedEvents.push({ eventId, payload })
    }),
  }
})

jest.mock('@open-mercato/core/modules/wms/events', () => {
  const actual = jest.requireActual('@open-mercato/core/modules/wms/events')
  return {
    ...actual,
    emitWmsEvent: jest.fn(async (eventId: string, payload: Record<string, unknown>) => {
      mockRecordedEvents.push({ eventId, payload })
    }),
  }
})

jest.mock('@open-mercato/core/modules/wms/lib/wmsIntegrationToggles', () => ({
  readWmsIntegrationToggle: jest.fn(async () => true),
}))

jest.mock('@open-mercato/shared/security/enabledModulesRegistry', () => ({
  isModuleEnabled: () => true,
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn().mockResolvedValue({ translate: (key: string, fallback?: string) => fallback ?? key }),
}))

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const DATABASE_NAME = 'availability_commit_test'
const DATABASE_USER = 'availability_commit'
const DATABASE_PASSWORD = 'availability_commit'
const CASE_TIMEOUT_MS = 60_000
const LOCK_WAIT_TIMEOUT_MS = 15_000
const LOCK_POLL_INTERVAL_MS = 20

type TestOrm = MikroORM<PostgreSqlDriver, EntityManager<PostgreSqlDriver>>

type Scope = { tenantId: string; organizationId: string }

type StockedVariant = { catalogProductId: string; catalogVariantId: string; warehouseId: string }

const entityClasses = [...Object.values(wmsEntities), AvailabilityPolicy, AvailabilityReservation]

function newScope(): Scope {
  return { tenantId: randomUUID(), organizationId: randomUUID() }
}

function shortCode(prefix: string): string {
  return `${prefix}-${randomUUID().slice(0, 8)}`
}

function eventsNamed(eventId: string): RecordedEvent[] {
  return mockRecordedEvents.filter((event) => event.eventId === eventId)
}

function warehouseIdOf(row: InventoryReservation): string {
  return typeof row.warehouse === 'string' ? row.warehouse : row.warehouse.id
}

function commitHandler() {
  const handler = commandRegistry.get<unknown, CommitAvailabilityResult>('availability.commit')
  if (!handler) throw new Error('[internal] availability.commit is not registered')
  return handler
}

describeWithPostgres('availability.commit on real PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let orm: TestOrm | undefined
  let container: CommandRuntimeContext['container']
  const wmsService = new WmsReservationService()
  const createForFeature = jest.fn(async () => [])

  function activeOrm(): TestOrm {
    if (!orm) throw new Error('[internal] PostgreSQL test ORM unavailable')
    return orm
  }

  function buildContainer(): CommandRuntimeContext['container'] {
    const services: Record<string, unknown> = {}
    const resolver = {
      resolve: (name: string, options?: { allowUnregistered?: boolean }) => {
        if (name in services) return services[name]
        if (options?.allowUnregistered) return undefined
        throw new Error(`[internal] unexpected resolve: ${name}`)
      },
    }
    services.em = activeOrm().em
    services.wmsReservationService = wmsService
    services.ProductInventoryProfile = ProductInventoryProfile
    services.moduleConfigService = { getValue: async () => 'auto' }
    services.notificationService = { createForFeature }
    services.policyResolutionService = createPolicyResolutionService(
      resolver as unknown as { resolve: <T = unknown>(name: string) => T },
    )
    return resolver as unknown as CommandRuntimeContext['container']
  }

  function callerCtx(scope: Scope, extra: Partial<CommandRuntimeContext> = {}): CommandRuntimeContext {
    return {
      container,
      auth: { sub: randomUUID(), tenantId: scope.tenantId, orgId: scope.organizationId },
      organizationScope: null,
      selectedOrganizationId: scope.organizationId,
      organizationIds: [scope.organizationId],
      ...extra,
    } as CommandRuntimeContext
  }

  async function seedWarehouse(scope: Scope, quantityOnHand: number, catalogVariantId: string, isPrimary = false): Promise<string> {
    const em = activeOrm().em.fork()
    const warehouse = em.create(Warehouse, { ...scope, name: shortCode('Warehouse'), code: shortCode('WH'), isActive: true, isPrimary })
    const location = em.create(WarehouseLocation, { ...scope, warehouse, code: shortCode('BIN'), type: 'bin', isActive: true })
    em.create(InventoryBalance, {
      ...scope,
      warehouse,
      location,
      catalogVariantId,
      quantityOnHand: String(quantityOnHand),
      quantityReserved: '0',
      quantityAllocated: '0',
    })
    await em.flush()
    return warehouse.id
  }

  async function seedVariant(scope: Scope, quantityOnHand: number): Promise<StockedVariant> {
    const catalogProductId = randomUUID()
    const catalogVariantId = randomUUID()
    const warehouseId = await seedWarehouse(scope, quantityOnHand, catalogVariantId, true)
    const em = activeOrm().em.fork()
    await seedCatalogVariant(em, scope, catalogProductId, catalogVariantId)
    em.create(ProductInventoryProfile, {
      ...scope,
      catalogProductId,
      catalogVariantId,
      defaultUom: 'unit',
      defaultStrategy: 'fifo',
      safetyStock: '0',
    })
    await em.flush()
    return { catalogProductId, catalogVariantId, warehouseId }
  }

  async function reserveHold(scope: Scope, variant: StockedVariant, quantity: number, overrides: Record<string, unknown> = {}) {
    const input = {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      items: [{ catalogProductId: variant.catalogProductId, catalogVariantId: variant.catalogVariantId, quantity }],
      sourceType: 'checkout',
      sourceId: randomUUID(),
      idempotencyKey: `checkout-${randomUUID()}`,
      ...overrides,
    }
    const result = await reserveAvailability(container, input)
    if (!result.reserved) throw new Error('[internal] the fixture reserve was refused')
    return input
  }

  function commitInput(scope: Scope, idempotencyKey: string, orderId: string) {
    return { tenantId: scope.tenantId, organizationId: scope.organizationId, idempotencyKey, orderId }
  }

  async function sweep(scope: Scope, idempotencyKey: string): Promise<boolean> {
    return activeOrm().em.fork().transactional(async (trx) => {
      const affected = await trx.nativeUpdate(
        AvailabilityReservation,
        { tenantId: scope.tenantId, organizationId: scope.organizationId, idempotencyKey, status: 'active' },
        { status: 'expired', statusReason: 'ttl', updatedAt: new Date() },
      )
      if (affected === 0) return false
      const hold = await trx.findOneOrFail(
        AvailabilityReservation,
        { tenantId: scope.tenantId, organizationId: scope.organizationId, idempotencyKey },
        { refresh: true },
      )
      for (const reservationId of hold.wmsReservationIds) {
        await wmsService.releaseInTransaction(trx as EntityManager, callerCtx(scope), { ...scope, reservationId, reason: 'ttl' })
      }
      return true
    })
  }

  async function hold(scope: Scope, idempotencyKey: string): Promise<AvailabilityReservation> {
    return activeOrm().em.fork().findOneOrFail(AvailabilityReservation, { ...scope, idempotencyKey })
  }

  async function rows(scope: Scope, filter: Record<string, unknown>): Promise<InventoryReservation[]> {
    return activeOrm().em.fork().find(InventoryReservation, { ...scope, ...filter }, { orderBy: { createdAt: 'asc' } })
  }

  async function reservedQuantity(scope: Scope, catalogVariantId: string): Promise<number> {
    const result = await activeOrm().em.fork().execute<Array<{ reserved: string | null }>>(
      'select sum(quantity_reserved) as reserved from wms_inventory_balances where tenant_id = ? and organization_id = ? and catalog_variant_id = ?',
      [scope.tenantId, scope.organizationId, catalogVariantId],
    )
    return Number(result[0]?.reserved ?? 0)
  }

  function sumQuantity(list: InventoryReservation[]): number {
    return list.reduce((sum, row) => sum + Number(row.quantity), 0)
  }

  async function waitUntilSomeSessionIsBlocked(unlessSettled: () => boolean): Promise<void> {
    const deadline = Date.now() + LOCK_WAIT_TIMEOUT_MS
    while (Date.now() < deadline) {
      if (unlessSettled()) return
      const result = await activeOrm().em.fork().execute<Array<{ waiting: number }>>(
        'select count(*)::int as waiting from pg_stat_activity where datname = current_database() and cardinality(pg_blocking_pids(pid)) > 0',
      )
      if ((result[0]?.waiting ?? 0) >= 1) return
      await new Promise((resolve) => setTimeout(resolve, LOCK_POLL_INTERVAL_MS))
    }
    throw new Error('[internal] timed out waiting for a session blocked on a lock')
  }

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16-alpine')
      .withEnvironment({ POSTGRES_DB: DATABASE_NAME, POSTGRES_USER: DATABASE_USER, POSTGRES_PASSWORD: DATABASE_PASSWORD })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .withStartupTimeout(120_000)
      .start()
    orm = (await MikroORM.init({
      driver: PostgreSqlDriver,
      entities: entityClasses,
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: DATABASE_NAME,
      user: DATABASE_USER,
      password: DATABASE_PASSWORD,
      debug: false,
      pool: { min: 0, max: 16 },
    })) as TestOrm
    await orm.schema.create()
    await orm.em.fork().execute(CATALOG_VARIANTS_TABLE_SQL)
    await orm.em.fork().execute(
      'create table sales_orders (id uuid primary key, tenant_id uuid not null, organization_id uuid not null, order_number text, status text, fulfillment_status text)',
    )
    await orm.em.fork().execute(
      'create table sales_order_lines (id uuid primary key, order_id uuid not null, tenant_id uuid not null, organization_id uuid not null, kind text not null, product_variant_id uuid, quantity numeric(16,4) not null, line_number int not null)',
    )
    availabilityProviderRegistry.register({ id: 'wms', getAvailability: async () => ({ byItem: {} }) })
    container = buildContainer()
  }, 180_000)

  beforeEach(() => {
    mockRecordedEvents.length = 0
    createForFeature.mockClear()
  })

  afterAll(async () => {
    availabilityProviderRegistry.reset()
    await orm?.close(true)
    await postgres?.stop()
  }, 60_000)

  it('lets exactly one of commit and an expiry-style sweep win, and recovers the hold when the sweep won', async () => {
    const outcomes = new Set<string>()
    for (let iteration = 0; iteration < 6; iteration += 1) {
      const scope = newScope()
      const variant = await seedVariant(scope, 4)
      const reserved = await reserveHold(scope, variant, 2)
      const orderId = randomUUID()
      const commit = commitHandler().execute(commitInput(scope, reserved.idempotencyKey, orderId), callerCtx(scope))
      const swept = sweep(scope, reserved.idempotencyKey)
      const [result, sweepWon] = await Promise.all([commit, swept])

      outcomes.add(result.status)
      expect(result.status).toBe(sweepWon ? 'recovered' : 'committed')
      expect(await hold(scope, reserved.idempotencyKey)).toMatchObject({ status: 'committed', orderId })
      const active = await rows(scope, { status: 'active' })
      expect(active.every((row) => row.sourceType === 'order' && row.sourceId === orderId && row.expiresAt == null)).toBe(true)
      expect(sumQuantity(active)).toBe(2)
      expect(await reservedQuantity(scope, variant.catalogVariantId)).toBe(2)
    }
    expect(outcomes.size).toBeGreaterThan(0)
  }, CASE_TIMEOUT_MS * 2)

  it('converts the rows in place on the active path and rewrites their source and key', async () => {
    const scope = newScope()
    const variant = await seedVariant(scope, 4)
    const reserved = await reserveHold(scope, variant, 2)
    const [checkoutRow] = await rows(scope, { status: 'active' })
    const orderId = randomUUID()
    mockRecordedEvents.length = 0

    const result = await commitHandler().execute(commitInput(scope, reserved.idempotencyKey, orderId), callerCtx(scope))

    expect(result).toEqual({ reservationId: expect.any(String), status: 'committed', shortfall: [] })
    const [converted] = await rows(scope, { status: 'active' })
    expect(converted.id).toBe(checkoutRow.id)
    expect(converted).toMatchObject({ sourceType: 'order', sourceId: orderId, expiresAt: null })
    expect(converted.idempotencyKey).toContain(`|hold:${result.reservationId}`)
    expect(converted.metadata).toMatchObject({ convertedFromCheckout: true })
    expect(await reservedQuantity(scope, variant.catalogVariantId)).toBe(2)
    expect(eventsNamed('availability.reservation.committed')).toHaveLength(1)
    expect(eventsNamed('availability.reservation.committed')[0].payload).toMatchObject({ orderId, sourceId: reserved.sourceId })
  }, CASE_TIMEOUT_MS)

  it('recovers a swept hold with order rows when stock remains, and marks it stock_lost when the stock is gone', async () => {
    const scope = newScope()
    const variant = await seedVariant(scope, 2)
    const recoverable = await reserveHold(scope, variant, 2)
    expect(await sweep(scope, recoverable.idempotencyKey)).toBe(true)
    mockRecordedEvents.length = 0
    const recoveredOrder = randomUUID()

    const recovered = await commitHandler().execute(commitInput(scope, recoverable.idempotencyKey, recoveredOrder), callerCtx(scope))

    expect(recovered.status).toBe('recovered')
    const recoveredHold = await hold(scope, recoverable.idempotencyKey)
    const orderRows = await rows(scope, { sourceType: 'order', sourceId: recoveredOrder, status: 'active' })
    expect(recoveredHold).toMatchObject({ status: 'committed', orderId: recoveredOrder })
    expect(recoveredHold.wmsReservationIds).toEqual(orderRows.map((row) => row.id))
    expect(sumQuantity(orderRows)).toBe(2)
    expect(eventsNamed('availability.reservation.committed')[0].payload).toMatchObject({ recovered: true, orderId: recoveredOrder })

    const second = newScope()
    const scarce = await seedVariant(second, 2)
    const lost = await reserveHold(second, scarce, 2)
    expect(await sweep(second, lost.idempotencyKey)).toBe(true)
    await reserveHold(second, scarce, 2)
    mockRecordedEvents.length = 0
    const lostOrder = randomUUID()

    const result = await commitHandler().execute(commitInput(second, lost.idempotencyKey, lostOrder), callerCtx(second))

    const shortfall = [{ catalogProductId: scarce.catalogProductId, catalogVariantId: scarce.catalogVariantId, requested: 2, available: 0 }]
    expect(result).toEqual({ reservationId: expect.any(String), status: 'stock_lost', shortfall })
    expect(await hold(second, lost.idempotencyKey)).toMatchObject({
      status: 'stock_lost',
      orderId: lostOrder,
      statusReason: 'stock_lost_after_payment',
      shortfall,
    })
    expect(await rows(second, { sourceType: 'order' })).toHaveLength(0)
    expect(await reservedQuantity(second, scarce.catalogVariantId)).toBe(2)
    expect(eventsNamed('availability.shortfall.detected')).toHaveLength(1)
    expect(eventsNamed('availability.shortfall.detected')[0].payload).toMatchObject({ reason: 'stock_lost_after_payment', orderId: lostOrder })
    expect(createForFeature).toHaveBeenCalledTimes(1)
    mockRecordedEvents.length = 0

    const repeated = await commitHandler().execute(commitInput(second, lost.idempotencyKey, lostOrder), callerCtx(second))

    expect(repeated).toEqual(result)
    expect(mockRecordedEvents).toEqual([])
    expect(createForFeature).toHaveBeenCalledTimes(1)
    await expect(
      commitHandler().execute(commitInput(second, lost.idempotencyKey, randomUUID()), callerCtx(second)),
    ).rejects.toMatchObject({ status: 409, body: { error: 'idempotency_key_mismatch' } })
  }, CASE_TIMEOUT_MS)

  it('marks a swept hold stock_lost with a shortfall line, never a raw 409, when its catalog variant was deleted', async () => {
    const scope = newScope()
    const variant = await seedVariant(scope, 5)
    const reserved = await reserveHold(scope, variant, 2)
    expect(await sweep(scope, reserved.idempotencyKey)).toBe(true)
    await softDeleteCatalogVariant(activeOrm().em.fork(), scope, variant.catalogVariantId)
    mockRecordedEvents.length = 0
    const orderId = randomUUID()

    const result = await commitHandler().execute(commitInput(scope, reserved.idempotencyKey, orderId), callerCtx(scope))

    const shortfall = [{ catalogProductId: variant.catalogProductId, catalogVariantId: variant.catalogVariantId, requested: 2, available: 0 }]
    expect(result).toEqual({ reservationId: expect.any(String), status: 'stock_lost', shortfall })
    expect(await hold(scope, reserved.idempotencyKey)).toMatchObject({
      status: 'stock_lost',
      orderId,
      statusReason: 'stock_lost_after_payment',
      shortfall,
    })
    expect(await rows(scope, { sourceType: 'order' })).toHaveLength(0)
    expect(await rows(scope, { status: 'active' })).toHaveLength(0)
    expect(await reservedQuantity(scope, variant.catalogVariantId)).toBe(0)
    expect(eventsNamed('availability.shortfall.detected')).toHaveLength(1)
    expect(eventsNamed('availability.shortfall.detected')[0].payload).toMatchObject({ reason: 'stock_lost_after_payment', orderId, lines: shortfall })
    expect(createForFeature).toHaveBeenCalledTimes(1)
  }, CASE_TIMEOUT_MS)

  it('re-gates only what the order does not hold yet when the automation already reserved part of it', async () => {
    const scope = newScope()
    const variant = await seedVariant(scope, 5)
    const reserved = await reserveHold(scope, variant, 3)
    expect(await sweep(scope, reserved.idempotencyKey)).toBe(true)
    const orderId = randomUUID()
    const automation = await activeOrm().em.fork().transactional((trx) =>
      wmsService.reserveIfNeededInTransaction(
        trx as EntityManager,
        callerCtx(scope),
        inventoryReservationCreateSchema.parse({
          ...scope,
          warehouseId: variant.warehouseId,
          catalogVariantId: variant.catalogVariantId,
          quantity: 1,
          sourceType: 'order',
          sourceId: orderId,
          priorReservationCount: 0,
          requiredQuantity: 3,
        }),
      ),
    )
    expect(automation).not.toBeNull()

    const result = await commitHandler().execute(commitInput(scope, reserved.idempotencyKey, orderId), callerCtx(scope))

    expect(result.status).toBe('recovered')
    const orderRows = await rows(scope, { sourceType: 'order', sourceId: orderId, status: 'active' })
    expect(sumQuantity(orderRows)).toBe(3)
    const recoveredHold = await hold(scope, reserved.idempotencyKey)
    expect(recoveredHold.wmsReservationIds).not.toContain(automation?.reservationId)
    expect(sumQuantity(orderRows.filter((row) => recoveredHold.wmsReservationIds.includes(row.id)))).toBe(2)
    expect(await reservedQuantity(scope, variant.catalogVariantId)).toBe(3)
  }, CASE_TIMEOUT_MS)

  it('recovers within the hold warehouse_ids even when another warehouse is primary', async () => {
    const scope = newScope()
    const variant = await seedVariant(scope, 5)
    const secondaryWarehouseId = await seedWarehouse(scope, 5, variant.catalogVariantId)
    const reserved = await reserveHold(scope, variant, 2, { warehouseIds: [secondaryWarehouseId] })
    expect(await sweep(scope, reserved.idempotencyKey)).toBe(true)
    const orderId = randomUUID()

    const result = await commitHandler().execute(commitInput(scope, reserved.idempotencyKey, orderId), callerCtx(scope))

    expect(result.status).toBe('recovered')
    const orderRows = await rows(scope, { sourceType: 'order', sourceId: orderId, status: 'active' })
    expect(sumQuantity(orderRows)).toBe(2)
    expect(orderRows.every((row) => warehouseIdOf(row) === secondaryWarehouseId)).toBe(true)
  }, CASE_TIMEOUT_MS)

  it('answers 409 commit_conflict and writes nothing when the hold moves before the recovery CAS', async () => {
    const scope = newScope()
    const variant = await seedVariant(scope, 4)
    const reserved = await reserveHold(scope, variant, 2)
    expect(await sweep(scope, reserved.idempotencyKey)).toBe(true)
    const blocker = activeOrm().em.fork()
    await blocker.begin()
    try {
      await blocker.execute(
        'select id from availability_reservations where tenant_id = ? and organization_id = ? and idempotency_key = ? for update',
        [scope.tenantId, scope.organizationId, reserved.idempotencyKey],
      )
      let settled = false
      const commit = commitHandler()
        .execute(commitInput(scope, reserved.idempotencyKey, randomUUID()), callerCtx(scope))
        .then(
          (value) => ({ ok: true as const, value }),
          (error: unknown) => ({ ok: false as const, error }),
        )
        .finally(() => {
          settled = true
        })
      await waitUntilSomeSessionIsBlocked(() => settled)
      expect(settled).toBe(false)
      await blocker.execute(
        "update availability_reservations set status = 'released', status_reason = 'checkout_abandoned' where tenant_id = ? and organization_id = ? and idempotency_key = ?",
        [scope.tenantId, scope.organizationId, reserved.idempotencyKey],
      )
      await blocker.commit()

      const outcome = await commit
      expect(outcome.ok).toBe(false)
      if (!outcome.ok) expect(outcome.error).toMatchObject({ status: 409, body: { error: 'commit_conflict' } })
    } finally {
      if (blocker.isInTransaction()) await blocker.rollback()
    }
    expect(await hold(scope, reserved.idempotencyKey)).toMatchObject({ status: 'released', orderId: null })
    expect(await rows(scope, { sourceType: 'order' })).toHaveLength(0)
    expect(await reservedQuantity(scope, variant.catalogVariantId)).toBe(0)
    expect(eventsNamed('availability.reservation.committed')).toHaveLength(0)
  }, CASE_TIMEOUT_MS)

  it('leaves the hold active, its rows checkout and nothing emitted when the caller transaction rolls back', async () => {
    const scope = newScope()
    const variant = await seedVariant(scope, 4)
    const reserved = await reserveHold(scope, variant, 2)
    mockRecordedEvents.length = 0
    const callerEm = activeOrm().em.fork() as EntityManager
    await callerEm.begin()
    const lifetime = beginTransactionLifetime(callerEm)

    const result = await commitHandler().execute(
      commitInput(scope, reserved.idempotencyKey, randomUUID()),
      callerCtx(scope, { transactionalEm: callerEm }),
    )
    expect(result.status).toBe('committed')

    await callerEm.rollback()
    await completeTransactionLifetime(callerEm, lifetime, 'rolled_back')

    expect(await hold(scope, reserved.idempotencyKey)).toMatchObject({ status: 'active', orderId: null })
    const active = await rows(scope, { status: 'active' })
    expect(active.map((row) => row.sourceType)).toEqual(['checkout'])
    expect(await reservedQuantity(scope, variant.catalogVariantId)).toBe(2)
    expect(mockRecordedEvents).toEqual([])

    const lostScope = newScope()
    const scarce = await seedVariant(lostScope, 2)
    const lost = await reserveHold(lostScope, scarce, 2)
    expect(await sweep(lostScope, lost.idempotencyKey)).toBe(true)
    await reserveHold(lostScope, scarce, 2)
    mockRecordedEvents.length = 0
    const lostEm = activeOrm().em.fork() as EntityManager
    await lostEm.begin()
    const lostLifetime = beginTransactionLifetime(lostEm)

    const lostResult = await commitHandler().execute(
      commitInput(lostScope, lost.idempotencyKey, randomUUID()),
      callerCtx(lostScope, { transactionalEm: lostEm }),
    )
    expect(lostResult.status).toBe('stock_lost')

    await lostEm.rollback()
    await completeTransactionLifetime(lostEm, lostLifetime, 'rolled_back')

    expect(await hold(lostScope, lost.idempotencyKey)).toMatchObject({ status: 'expired', orderId: null })
    expect(mockRecordedEvents).toEqual([])
    expect(createForFeature).not.toHaveBeenCalled()
  }, CASE_TIMEOUT_MS)

  it('releases the converted rows when the committed order is cancelled', async () => {
    const scope = newScope()
    const variant = await seedVariant(scope, 4)
    const reserved = await reserveHold(scope, variant, 2)
    const orderId = randomUUID()
    const em = activeOrm().em.fork()
    await em.execute(
      'insert into sales_orders (id, tenant_id, organization_id, order_number, status) values (?, ?, ?, ?, ?)',
      [orderId, scope.tenantId, scope.organizationId, `SO-${orderId.slice(0, 8)}`, 'canceled'],
    )
    await em.execute(
      'insert into sales_order_lines (id, order_id, tenant_id, organization_id, kind, product_variant_id, quantity, line_number) values (?, ?, ?, ?, ?, ?, ?, ?)',
      [randomUUID(), orderId, scope.tenantId, scope.organizationId, 'product', variant.catalogVariantId, '2', 1],
    )
    await commitHandler().execute(commitInput(scope, reserved.idempotencyKey, orderId), callerCtx(scope))
    expect(await reservedQuantity(scope, variant.catalogVariantId)).toBe(2)

    const commandBus = {
      async execute(commandId: string, args: { input: Record<string, unknown>; ctx: CommandRuntimeContext }) {
        if (commandId !== 'wms.inventory.release') throw new Error(`[internal] unexpected command: ${commandId}`)
        const input = inventoryReservationReleaseSchema.parse(args.input)
        const result = await activeOrm().em.fork().transactional((trx) =>
          wmsService.releaseInTransaction(trx as EntityManager, args.ctx, input),
        )
        if (result.alreadyReleased) throw new CrudHttpError(409, { error: 'invalid_reservation_state' })
        return { result }
      },
    }
    const queryEngine = {
      async query(entityId: string, options: { tenantId: string; organizationId: string; filters?: Record<string, { $eq?: string }> }) {
        const reader = activeOrm().em.fork()
        if (entityId === 'sales:sales_order') {
          const items = await reader.execute(
            'select id, order_number, status, fulfillment_status, tenant_id, organization_id from sales_orders where id = ? and tenant_id = ? and organization_id = ?',
            [options.filters?.id?.$eq, options.tenantId, options.organizationId],
          )
          return { items }
        }
        throw new Error(`[internal] unexpected query: ${entityId}`)
      },
    }
    const resolve = <T>(name: string): T => {
      if (name === 'em') return activeOrm().em as unknown as T
      if (name === 'commandBus') return commandBus as unknown as T
      if (name === 'queryEngine') return queryEngine as unknown as T
      throw new Error(`[internal] unexpected resolve: ${name}`)
    }
    const eventCtx = {
      ...scope,
      container: {
        resolve,
        hasRegistration: (name: string) => name === 'em' || name === 'commandBus' || name === 'queryEngine',
      },
      resolve,
    }

    await releaseInventoryForCancelledOrder({ orderId, ...scope }, eventCtx as never)

    expect(await rows(scope, { status: 'active' })).toHaveLength(0)
    expect(await reservedQuantity(scope, variant.catalogVariantId)).toBe(0)
  }, CASE_TIMEOUT_MS)

  it('keeps tenants and organizations apart: another organization finds nothing and another tenant is refused', async () => {
    const scope = newScope()
    const variant = await seedVariant(scope, 4)
    const reserved = await reserveHold(scope, variant, 2)
    const otherOrganization = { tenantId: scope.tenantId, organizationId: randomUUID() }
    const otherTenant = newScope()

    await expect(
      commitHandler().execute(commitInput(otherOrganization, reserved.idempotencyKey, randomUUID()), callerCtx(otherOrganization)),
    ).rejects.toMatchObject({ status: 404, body: { error: 'reservation_not_found' } })
    await expect(
      commitHandler().execute(commitInput(scope, reserved.idempotencyKey, randomUUID()), callerCtx(otherTenant)),
    ).rejects.toMatchObject({ status: 403 })

    expect(await hold(scope, reserved.idempotencyKey)).toMatchObject({ status: 'active', orderId: null })
    expect((await rows(scope, { status: 'active' })).map((row) => row.sourceType)).toEqual(['checkout'])
  }, CASE_TIMEOUT_MS)
})
