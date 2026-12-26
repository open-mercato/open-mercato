/** @jest-environment node */
import { randomUUID } from 'node:crypto'
import { MikroORM } from '@mikro-orm/core'
import { PostgreSqlDriver, type EntityManager } from '@mikro-orm/postgresql'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { StartedTestContainer } from 'testcontainers'
import * as wmsEntities from '@open-mercato/core/modules/wms/data/entities'
import {
  InventoryBalance,
  InventoryReservation,
  SalesOrderWarehouseAssignment,
  Warehouse,
  WarehouseLocation,
} from '@open-mercato/core/modules/wms/data/entities'
import {
  inventoryReservationCreateSchema,
  inventoryReservationReleaseSchema,
} from '@open-mercato/core/modules/wms/data/validators'
import { emitWmsEvent } from '@open-mercato/core/modules/wms/events'
import { WmsReservationService } from '@open-mercato/core/modules/wms/lib/wmsReservationService'
import {
  reconcileInventoryForUpdatedOrder,
  releaseInventoryForCancelledOrder,
  releaseInventoryForDeletedOrder,
  reholdInventoryForRevivedOrder,
  reserveInventoryForConfirmedOrder,
} from '../salesOrderInventoryAutomation'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn((em: { find: (...args: unknown[]) => unknown }, ...args: unknown[]) => em.find(...args.slice(0, 3))),
  findOneWithDecryption: jest.fn((em: { findOne: (...args: unknown[]) => unknown }, ...args: unknown[]) => em.findOne(...args.slice(0, 3))),
}))

jest.mock('@open-mercato/core/modules/wms/events', () => ({
  emitWmsEvent: jest.fn(async () => undefined),
}))

jest.mock('@open-mercato/core/modules/wms/lib/wmsIntegrationToggles', () => ({
  readWmsIntegrationToggle: jest.fn(async () => true),
}))

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const DATABASE_NAME = 'wms_sales_order_hold_lifecycle_test'
const DATABASE_USER = 'wms_sales_order_hold_lifecycle'
const DATABASE_PASSWORD = 'wms_sales_order_hold_lifecycle'
const LOCK_WAIT_TIMEOUT_MS = 15_000
const LOCK_POLL_INTERVAL_MS = 20
const ORDER_HOLD_LOCK_SQL = 'select pg_advisory_xact_lock(hashtextextended(?, 0))'

type TestOrm = MikroORM<PostgreSqlDriver, EntityManager<PostgreSqlDriver>>

type Fixture = {
  tenantId: string
  organizationId: string
  warehouseId: string
  balanceId: string
  catalogVariantId: string
}

type QueryOptions = {
  tenantId: string
  organizationId: string
  filters?: Record<string, { $eq?: string }>
}

type Deferred = { promise: Promise<void>; resolve: () => void }

function createDeferred(): Deferred {
  let resolve: () => void = () => undefined
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

const entityClasses = Object.values(wmsEntities).filter(
  (value): value is new (...args: never[]) => object => typeof value === 'function',
)

function trackSettlement<T>(promise: Promise<T>): { promise: Promise<T>; settled: () => boolean } {
  let isSettled = false
  const tracked = promise.finally(() => {
    isSettled = true
  })
  return { promise: tracked, settled: () => isSettled }
}

describeWithPostgres('wms_sales order hold lifecycle (PostgreSQL)', () => {
  let postgres: StartedTestContainer | undefined
  let orm: TestOrm | undefined
  const service = new WmsReservationService()
  let afterReserveCommit: (() => Promise<void>) | null = null
  let beforeRelease: (() => Promise<void>) | null = null

  function activeOrm(): TestOrm {
    if (!orm) throw new Error('[internal] PostgreSQL test ORM unavailable')
    return orm
  }

  const commandBus = {
    async execute(commandId: string, args: { input: Record<string, unknown>; ctx: CommandRuntimeContext }) {
      if (commandId === 'wms.inventory.reserve') {
        const input = inventoryReservationCreateSchema.parse(args.input)
        const result = await activeOrm().em.fork().transactional((trx) =>
          service.reserveInTransaction(trx as EntityManager, args.ctx, input),
        )
        const pause = afterReserveCommit
        if (pause) {
          afterReserveCommit = null
          await pause()
        }
        return { result }
      }
      if (commandId === 'wms.inventory.release') {
        const pause = beforeRelease
        if (pause) {
          beforeRelease = null
          await pause()
        }
        const input = inventoryReservationReleaseSchema.parse(args.input)
        const result = await activeOrm().em.fork().transactional((trx) =>
          service.releaseInTransaction(trx as EntityManager, args.ctx, input),
        )
        if (result.alreadyReleased) throw new CrudHttpError(409, { error: 'invalid_reservation_state' })
        return { result }
      }
      throw new Error(`[internal] unexpected command: ${commandId}`)
    },
  }

  const queryEngine = {
    async query(entityId: string, options: QueryOptions) {
      const em = activeOrm().em.fork()
      if (entityId === 'sales:sales_order') {
        const orderId = options.filters?.id?.$eq
        const items = await em.execute(
          'select id, order_number, status, fulfillment_status, tenant_id, organization_id from sales_orders where id = ? and tenant_id = ? and organization_id = ?',
          [orderId, options.tenantId, options.organizationId],
        )
        return { items }
      }
      if (entityId === 'sales:sales_order_line') {
        const orderId = options.filters?.order_id?.$eq
        const items = await em.execute(
          'select id, kind, product_variant_id, quantity, line_number from sales_order_lines where order_id = ? and tenant_id = ? and organization_id = ? order by line_number',
          [orderId, options.tenantId, options.organizationId],
        )
        return { items }
      }
      throw new Error(`[internal] unexpected query: ${entityId}`)
    },
  }

  function buildEventContext(trusted?: { tenantId: string; organizationId: string }) {
    const resolve = <T>(name: string): T => {
      if (name === 'em') return activeOrm().em as unknown as T
      if (name === 'commandBus') return commandBus as unknown as T
      if (name === 'queryEngine') return queryEngine as unknown as T
      throw new Error(`[internal] unexpected resolve: ${name}`)
    }
    const container = {
      resolve,
      hasRegistration: (name: string) => name === 'em' || name === 'commandBus' || name === 'queryEngine',
    } as unknown as CommandRuntimeContext['container']
    return {
      ...(trusted ?? {}),
      container,
      resolve,
    }
  }

  async function seedFixture(quantityOnHand: string, base?: { tenantId: string }): Promise<Fixture> {
    const em = activeOrm().em.fork()
    const tenantId = base?.tenantId ?? randomUUID()
    const organizationId = randomUUID()
    const catalogVariantId = randomUUID()
    const warehouse = em.create(Warehouse, {
      tenantId,
      organizationId,
      name: 'Main',
      code: `WH-${randomUUID()}`,
      isPrimary: true,
    })
    const location = em.create(WarehouseLocation, { tenantId, organizationId, warehouse, code: 'BIN-1', type: 'bin' })
    const balance = em.create(InventoryBalance, {
      tenantId,
      organizationId,
      warehouse,
      location,
      catalogVariantId,
      quantityOnHand,
      quantityReserved: '0',
      quantityAllocated: '0',
    })
    await em.flush()
    await em.execute(
      'insert into catalog_product_variants (id, tenant_id, organization_id) values (?, ?, ?)',
      [catalogVariantId, tenantId, organizationId],
    )
    return { tenantId, organizationId, warehouseId: warehouse.id, balanceId: balance.id, catalogVariantId }
  }

  async function seedOrder(fixture: Fixture, status: string, quantity: number, orderId: string = randomUUID()): Promise<string> {
    const em = activeOrm().em.fork()
    await em.execute(
      'insert into sales_orders (id, tenant_id, organization_id, order_number, status) values (?, ?, ?, ?, ?)',
      [orderId, fixture.tenantId, fixture.organizationId, `SO-${orderId.slice(0, 8)}`, status],
    )
    await em.execute(
      'insert into sales_order_lines (id, order_id, tenant_id, organization_id, kind, product_variant_id, quantity, line_number) values (?, ?, ?, ?, ?, ?, ?, ?)',
      [randomUUID(), orderId, fixture.tenantId, fixture.organizationId, 'product', fixture.catalogVariantId, String(quantity), 1],
    )
    return orderId
  }

  async function setOrderStatus(orderId: string, status: string): Promise<void> {
    await activeOrm().em.fork().execute('update sales_orders set status = ? where id = ?', [status, orderId])
  }

  async function setOrderFulfillmentStatus(orderId: string, fulfillmentStatus: string): Promise<void> {
    await activeOrm()
      .em.fork()
      .execute('update sales_orders set fulfillment_status = ? where id = ?', [fulfillmentStatus, orderId])
  }

  async function holdOrder(fixture: Fixture, orderId: string, quantity: number, organizationId = fixture.organizationId) {
    return service.reserveInTransaction(
      activeOrm().em.fork() as EntityManager,
      {
        container: { resolve: () => undefined },
        auth: null,
        tenantId: fixture.tenantId,
        organizationScope: null,
        selectedOrganizationId: organizationId,
        organizationIds: [organizationId],
      } as unknown as CommandRuntimeContext,
      inventoryReservationCreateSchema.parse({
        tenantId: fixture.tenantId,
        organizationId,
        warehouseId: fixture.warehouseId,
        catalogVariantId: fixture.catalogVariantId,
        quantity,
        sourceType: 'order',
        sourceId: orderId,
        metadata: { automation: 'sales.order.confirmed', orderId },
      }),
    )
  }

  async function readOrderHolds(fixture: Fixture, orderId: string) {
    const em = activeOrm().em.fork()
    const reservations = await em.find(InventoryReservation, {
      sourceType: 'order',
      sourceId: orderId,
      organizationId: fixture.organizationId,
    })
    const balance = await em.findOneOrFail(InventoryBalance, { id: fixture.balanceId })
    const active = reservations.filter((reservation) => reservation.status === 'active')
    return {
      active,
      released: reservations.filter((reservation) => reservation.status === 'released'),
      activeQuantity: active.reduce((sum, reservation) => sum + Number(reservation.quantity), 0),
      quantityReserved: Number(balance.quantityReserved),
    }
  }

  async function countActiveRowsFromAnotherConnection(orderId: string): Promise<number> {
    const rows = await activeOrm().em.fork().execute<Array<{ total: number }>>(
      "select count(*)::int as total from wms_inventory_reservations where source_id = ? and status = 'active'",
      [orderId],
    )
    return rows[0]?.total ?? 0
  }

  async function waitUntilAdvisoryLockIsAwaited(unlessSettled: () => boolean, expectedWaiters = 1): Promise<void> {
    const deadline = Date.now() + LOCK_WAIT_TIMEOUT_MS
    while (Date.now() < deadline) {
      if (unlessSettled()) return
      const rows = await activeOrm().em.fork().execute<Array<{ waiting: number }>>(
        "select count(*)::int as waiting from pg_locks where locktype = 'advisory' and not granted",
      )
      if ((rows[0]?.waiting ?? 0) >= expectedWaiters) return
      await new Promise((resolve) => setTimeout(resolve, LOCK_POLL_INTERVAL_MS))
    }
    throw new Error('[internal] timed out waiting for a session blocked on the order hold lock')
  }

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16-alpine')
      .withEnvironment({ POSTGRES_DB: DATABASE_NAME, POSTGRES_USER: DATABASE_USER, POSTGRES_PASSWORD: DATABASE_PASSWORD })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .start()
    orm = await MikroORM.init({
      driver: PostgreSqlDriver,
      entities: entityClasses,
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: DATABASE_NAME,
      user: DATABASE_USER,
      password: DATABASE_PASSWORD,
    }) as TestOrm
    await orm.schema.create()
    const em = orm.em.fork()
    await em.execute(
      'create table catalog_product_variants (id uuid primary key, product_id uuid, organization_id uuid not null, tenant_id uuid not null, deleted_at timestamptz)',
    )
    await em.execute(
      'create table sales_orders (id uuid primary key, tenant_id uuid not null, organization_id uuid not null, order_number text, status text, fulfillment_status text)',
    )
    await em.execute(
      'create table sales_order_lines (id uuid primary key, order_id uuid not null, tenant_id uuid not null, organization_id uuid not null, kind text not null, product_variant_id uuid, quantity numeric(16,4) not null, line_number int not null)',
    )
  }, 120_000)

  afterAll(async () => {
    await orm?.close(true)
    await postgres?.stop()
  }, 30_000)

  afterEach(() => {
    afterReserveCommit = null
    beforeRelease = null
  })

  it('waits while another connection holds the order lock and finishes after it commits', async () => {
    const fixture = await seedFixture('10')
    const orderId = await seedOrder(fixture, 'canceled', 3)
    await holdOrder(fixture, orderId, 3)

    const lockHolder = activeOrm().em.fork()
    await lockHolder.begin()
    await lockHolder.execute(ORDER_HOLD_LOCK_SQL, [`wms_sales_order_hold_lifecycle:${orderId}`])

    const handler = trackSettlement(
      releaseInventoryForCancelledOrder(
        { orderId, tenantId: fixture.tenantId, organizationId: fixture.organizationId },
        buildEventContext(),
      ),
    )
    try {
      await waitUntilAdvisoryLockIsAwaited(handler.settled)
      expect(handler.settled()).toBe(false)
      expect((await readOrderHolds(fixture, orderId)).activeQuantity).toBe(3)
    } finally {
      await lockHolder.commit()
    }
    await handler.promise

    const state = await readOrderHolds(fixture, orderId)
    expect(state.active).toHaveLength(0)
    expect(state.quantityReserved).toBe(0)
  })

  it('queues duplicate totals deliveries on the order hold lock and trims the excess only once', async () => {
    const fixture = await seedFixture('10')
    const orderId = await seedOrder(fixture, 'confirmed', 5)
    await holdOrder(fixture, orderId, 10)
    const scope = { tenantId: fixture.tenantId, organizationId: fixture.organizationId }
    const payload = { documentKind: 'order', documentId: orderId, ...scope }
    const lockHolder = activeOrm().em.fork()
    await lockHolder.begin()
    await lockHolder.execute(ORDER_HOLD_LOCK_SQL, [`wms_sales_order_hold_lifecycle:${orderId}`])

    const deliveries = [
      trackSettlement(reconcileInventoryForUpdatedOrder(payload, buildEventContext(scope))),
      trackSettlement(reconcileInventoryForUpdatedOrder(payload, buildEventContext(scope))),
    ]
    const anySettled = () => deliveries.some((delivery) => delivery.settled())
    try {
      await waitUntilAdvisoryLockIsAwaited(anySettled, deliveries.length)
      expect(anySettled()).toBe(false)
    } finally {
      await lockHolder.commit()
      await Promise.all(deliveries.map((delivery) => delivery.promise))
    }

    const state = await readOrderHolds(fixture, orderId)
    expect(state.active).toHaveLength(1)
    expect(state.activeQuantity).toBe(5)
    expect(state.quantityReserved).toBe(5)
  })

  it('keeps a racing cancel waiting until the re-hold finishes, and ends with no active row and nothing reserved', async () => {
    const fixture = await seedFixture('10')
    const orderId = await seedOrder(fixture, 'canceled', 3)
    const original = await holdOrder(fixture, orderId, 3)
    await releaseInventoryForCancelledOrder(
      { orderId, tenantId: fixture.tenantId, organizationId: fixture.organizationId },
      buildEventContext(),
    )
    expect((await readOrderHolds(fixture, orderId)).released.map((row) => row.id)).toEqual([original.reservationId])
    await setOrderStatus(orderId, 'on_hold')

    const reserveCommitted = createDeferred()
    const barrier = createDeferred()
    afterReserveCommit = async () => {
      reserveCommitted.resolve()
      await barrier.promise
    }
    const rehold = trackSettlement(
      reholdInventoryForRevivedOrder(
        { orderId, tenantId: fixture.tenantId, organizationId: fixture.organizationId },
        buildEventContext({ tenantId: fixture.tenantId, organizationId: fixture.organizationId }),
      ),
    )
    let cancel: { promise: Promise<void>; settled: () => boolean } | null = null
    try {
      await reserveCommitted.promise
      expect(await countActiveRowsFromAnotherConnection(orderId)).toBe(1)

      await setOrderStatus(orderId, 'canceled')
      cancel = trackSettlement(
        releaseInventoryForCancelledOrder(
          { orderId, tenantId: fixture.tenantId, organizationId: fixture.organizationId },
          buildEventContext(),
        ),
      )
      await waitUntilAdvisoryLockIsAwaited(cancel.settled)
      expect(cancel.settled()).toBe(false)
      expect(rehold.settled()).toBe(false)
    } finally {
      barrier.resolve()
    }
    await rehold.promise
    await cancel?.promise

    const state = await readOrderHolds(fixture, orderId)
    expect(state.active).toHaveLength(0)
    expect(state.quantityReserved).toBe(0)
  })

  it('releases nothing when sales.order.deleted is redelivered after the undo restored the order', async () => {
    const fixture = await seedFixture('10')
    const orderId = await seedOrder(fixture, 'confirmed', 3)
    await holdOrder(fixture, orderId, 3)

    await releaseInventoryForDeletedOrder(
      { orderId, tenantId: fixture.tenantId, organizationId: fixture.organizationId },
      buildEventContext({ tenantId: fixture.tenantId, organizationId: fixture.organizationId }),
    )

    const state = await readOrderHolds(fixture, orderId)
    expect(state.activeQuantity).toBe(3)
    expect(state.quantityReserved).toBe(3)
  })

  it('releases the holds of a deleted order with reason sales.order.deleted and holds them again on revival', async () => {
    const fixture = await seedFixture('10')
    const orderId = randomUUID()
    await holdOrder(fixture, orderId, 3)
    const trusted = { tenantId: fixture.tenantId, organizationId: fixture.organizationId }

    await releaseInventoryForDeletedOrder({ orderId, ...trusted }, buildEventContext(trusted))
    let state = await readOrderHolds(fixture, orderId)
    expect(state.active).toHaveLength(0)
    expect(state.quantityReserved).toBe(0)
    expect(state.released[0]?.metadata).toEqual(expect.objectContaining({ releasedReason: 'sales.order.deleted' }))

    await seedOrder(fixture, 'on_hold', 3, orderId)
    await reholdInventoryForRevivedOrder({ orderId, ...trusted }, buildEventContext(trusted))
    state = await readOrderHolds(fixture, orderId)
    expect(state.activeQuantity).toBe(3)
    expect(state.quantityReserved).toBe(3)
  })

  it('holds nothing on confirm, releases on cancel and holds nothing on revival for a confirmed order whose fulfillment is cancelled', async () => {
    const fixture = await seedFixture('10')
    const orderId = await seedOrder(fixture, 'confirmed', 3)
    await setOrderFulfillmentStatus(orderId, 'cancelled')
    const trusted = { tenantId: fixture.tenantId, organizationId: fixture.organizationId }

    await reserveInventoryForConfirmedOrder({ orderId, ...trusted }, buildEventContext(trusted))
    let state = await readOrderHolds(fixture, orderId)
    expect(state.active).toHaveLength(0)
    expect(state.quantityReserved).toBe(0)

    await holdOrder(fixture, orderId, 3)
    await releaseInventoryForCancelledOrder({ orderId, ...trusted }, buildEventContext(trusted))
    state = await readOrderHolds(fixture, orderId)
    expect(state.active).toHaveLength(0)
    expect(state.quantityReserved).toBe(0)
    expect(state.released[0]?.metadata).toEqual(expect.objectContaining({ releasedReason: 'sales.order.cancelled' }))

    await reholdInventoryForRevivedOrder({ orderId, ...trusted }, buildEventContext(trusted))
    state = await readOrderHolds(fixture, orderId)
    expect(state.active).toHaveLength(0)
    expect(state.quantityReserved).toBe(0)
  })

  async function seedSecondWarehouse(fixture: Fixture, orderId: string, quantityOnHand: string, assign = true) {
    const em = activeOrm().em.fork()
    const scope = { tenantId: fixture.tenantId, organizationId: fixture.organizationId }
    const warehouse = em.create(Warehouse, { ...scope, name: 'Second', code: `WH-${randomUUID()}` })
    const location = em.create(WarehouseLocation, { ...scope, warehouse, code: 'BIN-1', type: 'bin' })
    const balance = em.create(InventoryBalance, {
      ...scope,
      warehouse,
      location,
      catalogVariantId: fixture.catalogVariantId,
      quantityOnHand,
      quantityReserved: '0',
      quantityAllocated: '0',
    })
    if (assign) em.create(SalesOrderWarehouseAssignment, { ...scope, salesOrderId: orderId, warehouse })
    await em.flush()
    return {
      warehouseId: warehouse.id,
      quantityReserved: async () =>
        Number((await activeOrm().em.fork().findOneOrFail(InventoryBalance, { id: balance.id })).quantityReserved),
    }
  }

  async function markAllocated(reservationId: string): Promise<void> {
    await activeOrm().em.fork().execute(
      `update wms_inventory_reservations set metadata = coalesce(metadata, '{}'::jsonb) || '{"allocationState":"allocated"}'::jsonb where id = ?`,
      [reservationId],
    )
  }

  async function runConfirmedReservation(fixture: Fixture, orderId: string): Promise<void> {
    jest.mocked(emitWmsEvent).mockClear()
    const trusted = { tenantId: fixture.tenantId, organizationId: fixture.organizationId }
    await reserveInventoryForConfirmedOrder({ orderId, ...trusted }, buildEventContext(trusted))
  }

  function heldWarehouses(holds: InventoryReservation[]): Array<[string, number]> {
    return holds.map((hold) => [hold.warehouse.id, Number(hold.quantity)])
  }

  function expectShortfall(reservedQuantity: number, shortfallQuantity: number): void {
    expect(emitWmsEvent).toHaveBeenCalledWith(
      'wms.inventory.reservation_shortfall',
      expect.objectContaining({
        shortfalls: [expect.objectContaining({ reservedQuantity, shortfallQuantity })],
      }),
      expect.anything(),
    )
  }

  it('moves the hold of an order reassigned to another warehouse into that warehouse', async () => {
    const fixture = await seedFixture('10')
    const orderId = await seedOrder(fixture, 'confirmed', 3)
    await holdOrder(fixture, orderId, 3)
    const second = await seedSecondWarehouse(fixture, orderId, '10')

    await runConfirmedReservation(fixture, orderId)

    const state = await readOrderHolds(fixture, orderId)
    expect(state.quantityReserved).toBe(0)
    expect(state.released[0]?.metadata).toEqual(
      expect.objectContaining({ releasedReason: 'wms.sales_order.warehouse_reassigned' }),
    )
    expect(heldWarehouses(state.active)).toEqual([[second.warehouseId, 3]])
    expect(await second.quantityReserved()).toBe(3)
  })

  it('releases the old hold and reports a shortfall when the newly assigned warehouse is short', async () => {
    const fixture = await seedFixture('10')
    const orderId = await seedOrder(fixture, 'confirmed', 3)
    await holdOrder(fixture, orderId, 3)
    const second = await seedSecondWarehouse(fixture, orderId, '1')

    await runConfirmedReservation(fixture, orderId)

    const state = await readOrderHolds(fixture, orderId)
    expect(state.quantityReserved).toBe(0)
    expect(heldWarehouses(state.active)).toEqual([[second.warehouseId, 1]])
    expectShortfall(1, 2)
  })

  it('keeps the part already held in the newly assigned warehouse and moves only the rest', async () => {
    const fixture = await seedFixture('10')
    const orderId = await seedOrder(fixture, 'confirmed', 3)
    await holdOrder(fixture, orderId, 2)
    const second = await seedSecondWarehouse(fixture, orderId, '10')
    const keptHold = await holdOrder({ ...fixture, warehouseId: second.warehouseId }, orderId, 1)

    await runConfirmedReservation(fixture, orderId)

    const state = await readOrderHolds(fixture, orderId)
    expect(state.quantityReserved).toBe(0)
    expect(state.active.every((hold) => hold.warehouse.id === second.warehouseId)).toBe(true)
    expect(state.active.map((hold) => hold.id)).toContain(keptHold.reservationId)
    expect(state.activeQuantity).toBe(3)
    expect(await second.quantityReserved()).toBe(3)
  })

  it('keeps an allocated hold in the old warehouse and counts it toward the demand', async () => {
    const fixture = await seedFixture('10')
    const orderId = await seedOrder(fixture, 'confirmed', 3)
    const oldHold = await holdOrder(fixture, orderId, 3)
    await markAllocated(oldHold.reservationId)
    const second = await seedSecondWarehouse(fixture, orderId, '10')

    await runConfirmedReservation(fixture, orderId)

    expect(heldWarehouses((await readOrderHolds(fixture, orderId)).active)).toEqual([[fixture.warehouseId, 3]])
    expect(await second.quantityReserved()).toBe(0)
  })

  it('leaves holds in any warehouse alone when the order has no explicit assignment', async () => {
    const fixture = await seedFixture('10')
    const orderId = await seedOrder(fixture, 'confirmed', 3)
    await holdOrder(fixture, orderId, 3)
    const second = await seedSecondWarehouse(fixture, orderId, '10', false)

    await runConfirmedReservation(fixture, orderId)

    expect(heldWarehouses((await readOrderHolds(fixture, orderId)).active)).toEqual([[fixture.warehouseId, 3]])
    expect(await second.quantityReserved()).toBe(0)
  })

  it('counts an old hold a picker allocates before the reassignment releases it', async () => {
    const fixture = await seedFixture('10')
    const orderId = await seedOrder(fixture, 'confirmed', 4)
    const oldHold = await holdOrder(fixture, orderId, 3)
    await seedSecondWarehouse(fixture, orderId, '0')
    beforeRelease = () => markAllocated(oldHold.reservationId)

    await runConfirmedReservation(fixture, orderId)

    expect(beforeRelease).toBeNull()
    const state = await readOrderHolds(fixture, orderId)
    expect(state.active.map((hold) => hold.id)).toEqual([oldHold.reservationId])
    expect(state.quantityReserved).toBe(3)
    expectShortfall(3, 1)
  })

  it("leaves another organization's rows and balances untouched", async () => {
    const fixture = await seedFixture('10')
    const otherOrganization = await seedFixture('10', {
      tenantId: fixture.tenantId,
    })
    const orderId = randomUUID()
    await holdOrder(fixture, orderId, 3)
    await holdOrder(otherOrganization, orderId, 4)

    await releaseInventoryForDeletedOrder(
      { orderId, tenantId: fixture.tenantId, organizationId: otherOrganization.organizationId },
      buildEventContext({ tenantId: fixture.tenantId, organizationId: fixture.organizationId }),
    )

    const trustedState = await readOrderHolds(fixture, orderId)
    expect(trustedState.active).toHaveLength(0)
    expect(trustedState.quantityReserved).toBe(0)
    const otherState = await readOrderHolds(otherOrganization, orderId)
    expect(otherState.activeQuantity).toBe(4)
    expect(otherState.quantityReserved).toBe(4)
  })
})
