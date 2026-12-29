/** @jest-environment node */
import { randomUUID } from 'node:crypto'
import { MikroORM } from '@mikro-orm/core'
import { PostgreSqlDriver, type EntityManager } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import { commandRegistry, type CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { availabilityProviderRegistry } from '@open-mercato/shared/lib/availability'
import * as wmsEntities from '@open-mercato/core/modules/wms/data/entities'
import {
  InventoryBalance,
  InventoryReservation,
  ProductInventoryProfile,
  Warehouse,
  WarehouseLocation,
} from '@open-mercato/core/modules/wms/data/entities'
import { WmsReservationService } from '@open-mercato/core/modules/wms/lib/wmsReservationService'
import { reserveInventoryForConfirmedOrder } from '@open-mercato/core/modules/wms_sales/lib/salesOrderInventoryAutomation'
import '@open-mercato/core/modules/wms/commands/inventory-actions'
import { AvailabilityPolicy, AvailabilityReservation } from '../../data/entities'
import { createPolicyResolutionService } from '../policyResolution'
import type { CommitAvailabilityResult, ReserveAvailabilityResult } from '../reservationCommands'
import { CATALOG_VARIANTS_TABLE_SQL, seedCatalogVariant } from './reservationCatalogFixture'
import '../../commands/reservations'

jest.mock('../../events', () => {
  const actual = jest.requireActual('../../events')
  return { ...actual, emitAvailabilityEvent: jest.fn(async () => undefined) }
})

jest.mock('@open-mercato/core/modules/wms/events', () => {
  const actual = jest.requireActual('@open-mercato/core/modules/wms/events')
  return { ...actual, emitWmsEvent: jest.fn(async () => undefined) }
})

jest.mock('@open-mercato/shared/lib/commands/helpers', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/commands/helpers'),
  emitCrudSideEffects: jest.fn(async () => undefined),
}))

jest.mock('@open-mercato/core/modules/wms/lib/wmsIntegrationToggles', () => ({
  readWmsIntegrationToggle: jest.fn(async () => true),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn().mockResolvedValue({ translate: (key: string, fallback?: string) => fallback ?? key }),
}))

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const DATABASE_NAME = 'availability_confirmed_first_test'
const DATABASE_USER = 'availability_confirmed_first'
const DATABASE_PASSWORD = 'availability_confirmed_first'
const CASE_TIMEOUT_MS = 90_000
const WAIT_TIMEOUT_MS = 15_000
const POLL_INTERVAL_MS = 20

type TestOrm = MikroORM<PostgreSqlDriver, EntityManager<PostgreSqlDriver>>

type Scope = { tenantId: string; organizationId: string }

type CheckoutFixture = {
  scope: Scope
  catalogProductId: string
  catalogVariantId: string
  warehouseIds: string[]
  orderId: string
  idempotencyKey: string
  holdId: string
  checkoutRowIds: string[]
}

type HoldState = { orderHeld: number; checkoutHeld: number; quantityReserved: number; holdStatus: string }

type Pause = { reached: Promise<void>; release: () => void }

type HeldRowLock = { holderPid: number; release: () => Promise<void> }

const entityClasses = [...Object.values(wmsEntities), AvailabilityPolicy, AvailabilityReservation]

function registeredCommand<TResult>(commandId: string) {
  const handler = commandRegistry.get<unknown, TResult>(commandId)
  if (!handler) throw new Error(`[internal] command ${commandId} is not registered`)
  return handler
}

function warehouseIdOf(row: InventoryReservation | InventoryBalance): string {
  return typeof row.warehouse === 'string' ? row.warehouse : row.warehouse.id
}

describeWithPostgres('confirmed-first conversion: availability.commit vs the sales.order.confirmed reserve (#9183 scenario 4)', () => {
  let postgres: StartedTestContainer | undefined
  let orm: TestOrm | undefined
  const wmsService = new WmsReservationService()
  const salesOrders = new Map<string, { scope: Scope; variantId: string; quantity: number }>()
  const pauses = new Map<string, Array<{ signalReached: () => void; released: Promise<void> }>>()
  let resolver: { resolve: <T>(name: string, options?: { allowUnregistered?: boolean }) => T }

  function activeOrm(): TestOrm {
    if (!orm) throw new Error('[internal] PostgreSQL test ORM unavailable')
    return orm
  }

  const commandBus = {
    async execute(commandId: string, args: { input: Record<string, unknown>; ctx: CommandRuntimeContext }) {
      const pause = pauses.get(commandId)?.shift()
      if (pause) {
        pause.signalReached()
        await pause.released
      }
      const result = await registeredCommand<unknown>(commandId).execute(args.input, args.ctx)
      return { result }
    },
  }

  function pauseBefore(commandId: string): Pause {
    let signalReached: () => void = () => undefined
    let release: () => void = () => undefined
    const reached = new Promise<void>((resolve) => {
      signalReached = resolve
    })
    const released = new Promise<void>((resolve) => {
      release = resolve
    })
    pauses.set(commandId, [...(pauses.get(commandId) ?? []), { signalReached, released }])
    return { reached, release }
  }

  const queryEngine = {
    async query(entityId: string, options: { tenantId: string; organizationId: string; filters?: Record<string, { $eq?: string }> }) {
      if (entityId === 'sales:sales_order') {
        const orderId = options.filters?.id?.$eq ?? ''
        const order = salesOrders.get(orderId)
        const items = order && order.scope.organizationId === options.organizationId
          ? [{ id: orderId, order_number: `SO-${orderId.slice(0, 8)}`, status: 'confirmed', tenant_id: order.scope.tenantId, organization_id: order.scope.organizationId }]
          : []
        return { items }
      }
      if (entityId === 'sales:sales_order_line') {
        const orderId = options.filters?.order_id?.$eq ?? ''
        const order = salesOrders.get(orderId)
        const items = order
          ? [{ id: `${orderId}-line-1`, kind: 'product', product_variant_id: order.variantId, quantity: String(order.quantity), line_number: 1 }]
          : []
        return { items }
      }
      throw new Error(`[internal] unexpected query: ${entityId}`)
    },
  }

  function callerCtx(scope: Scope): CommandRuntimeContext {
    return {
      container: resolver,
      auth: { sub: 'checkout-system', tenantId: scope.tenantId, orgId: scope.organizationId },
      organizationScope: null,
      selectedOrganizationId: scope.organizationId,
      organizationIds: [scope.organizationId],
    } as unknown as CommandRuntimeContext
  }

  function automationCtx(scope: Scope): CommandRuntimeContext {
    return {
      container: resolver,
      auth: null,
      organizationScope: null,
      selectedOrganizationId: scope.organizationId,
      organizationIds: [scope.organizationId],
    } as unknown as CommandRuntimeContext
  }

  async function seedCheckoutHold(input: { onHand: number[]; quantity: number; holdWarehouses?: number[] }): Promise<CheckoutFixture> {
    const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
    const catalogProductId = randomUUID()
    const catalogVariantId = randomUUID()
    const em = activeOrm().em.fork()
    const warehouseIds: string[] = []
    for (const [index, onHand] of input.onHand.entries()) {
      const suffix = randomUUID().slice(0, 8)
      const warehouse = em.create(Warehouse, {
        ...scope,
        name: `Confirmed-first ${index} ${suffix}`,
        code: `WH-${index}-${suffix}`,
        isActive: true,
        isPrimary: false,
      })
      const location = em.create(WarehouseLocation, { ...scope, warehouse, code: `BIN-${suffix}`, type: 'bin', isActive: true })
      em.create(InventoryBalance, {
        ...scope,
        warehouse,
        location,
        catalogVariantId,
        quantityOnHand: String(onHand),
        quantityReserved: '0',
        quantityAllocated: '0',
      })
      await em.flush()
      warehouseIds.push(warehouse.id)
    }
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

    const idempotencyKey = `confirmed-first-${randomUUID()}`
    const reserved = await registeredCommand<ReserveAvailabilityResult>('availability.reserve').execute(
      {
        ...scope,
        items: [{ catalogProductId, catalogVariantId, quantity: input.quantity }],
        sourceType: 'checkout',
        sourceId: randomUUID(),
        idempotencyKey,
        ...(input.holdWarehouses ? { warehouseIds: input.holdWarehouses.map((index) => warehouseIds[index]) } : {}),
      },
      callerCtx(scope),
    )
    if (!reserved.reserved || !reserved.reservationId) throw new Error('[internal] the checkout hold fixture could not reserve stock')
    const hold = await activeOrm().em.fork().findOneOrFail(AvailabilityReservation, { ...scope, idempotencyKey })
    const orderId = randomUUID()
    salesOrders.set(orderId, { scope, variantId: catalogVariantId, quantity: input.quantity })
    return {
      scope,
      catalogProductId,
      catalogVariantId,
      warehouseIds,
      orderId,
      idempotencyKey,
      holdId: hold.id,
      checkoutRowIds: hold.wmsReservationIds,
    }
  }

  function commit(fixture: CheckoutFixture): Promise<CommitAvailabilityResult> {
    return registeredCommand<CommitAvailabilityResult>('availability.commit').execute(
      { ...fixture.scope, idempotencyKey: fixture.idempotencyKey, orderId: fixture.orderId },
      callerCtx(fixture.scope),
    )
  }

  function runOrderConfirmedAutomation(fixture: CheckoutFixture): Promise<void> {
    return reserveInventoryForConfirmedOrder(
      { orderId: fixture.orderId, ...fixture.scope },
      {
        ...fixture.scope,
        container: {
          resolve: resolver.resolve,
          hasRegistration: (name: string) => name !== 'commandOperationLedger',
        },
        resolve: resolver.resolve,
      } as never,
    )
  }

  function automationReserve(fixture: CheckoutFixture, input: { warehouseId: string; quantity: number; priorReservationCount?: number }) {
    return registeredCommand<{ reservationId: string }>('wms.inventory.reserve').execute(
      {
        ...fixture.scope,
        warehouseId: input.warehouseId,
        catalogVariantId: fixture.catalogVariantId,
        quantity: input.quantity,
        sourceType: 'order',
        sourceId: fixture.orderId,
        priorReservationCount: input.priorReservationCount ?? 0,
        requiredQuantity: salesOrders.get(fixture.orderId)?.quantity,
        metadata: { automation: 'sales.order.confirmed', orderId: fixture.orderId },
      },
      automationCtx(fixture.scope),
    )
  }

  async function readHoldState(fixture: CheckoutFixture): Promise<HoldState> {
    const em = activeOrm().em.fork()
    const active = await em.find(InventoryReservation, { ...fixture.scope, catalogVariantId: fixture.catalogVariantId, status: 'active' })
    const sum = (list: InventoryReservation[]) => list.reduce((total, row) => total + Number(row.quantity), 0)
    const balances = await em.find(InventoryBalance, { ...fixture.scope, catalogVariantId: fixture.catalogVariantId })
    const hold = await em.findOneOrFail(AvailabilityReservation, { ...fixture.scope, idempotencyKey: fixture.idempotencyKey })
    return {
      orderHeld: sum(active.filter((row) => row.sourceType === 'order' && row.sourceId === fixture.orderId)),
      checkoutHeld: sum(active.filter((row) => row.sourceType === 'checkout')),
      quantityReserved: balances.reduce((total, balance) => total + Number(balance.quantityReserved), 0),
      holdStatus: hold.status,
    }
  }

  async function holdRowLock(table: 'wms_inventory_reservations' | 'wms_inventory_balances', id: string): Promise<HeldRowLock> {
    let signalAcquired: (holderPid: number) => void = () => undefined
    let signalRelease: () => void = () => undefined
    const acquired = new Promise<number>((resolve) => {
      signalAcquired = resolve
    })
    const releaseRequested = new Promise<void>((resolve) => {
      signalRelease = resolve
    })
    const holding = activeOrm().em.fork().transactional(async (trx) => {
      await trx.execute(`select id from ${table} where id = ? for update`, [id])
      const [backend] = await trx.execute<Array<{ pid: number }>>('select pg_backend_pid() as pid')
      signalAcquired(backend.pid)
      await releaseRequested
    })
    const holderPid = await Promise.race([acquired, holding.then(() => -1)])
    if (holderPid < 0) throw new Error('[internal] the row-lock holder finished before acquiring the lock')
    return {
      holderPid,
      release: async () => {
        signalRelease()
        await holding
      },
    }
  }

  async function waitUntil(condition: () => Promise<boolean>, unlessSettled: () => boolean, label: string): Promise<void> {
    const deadline = Date.now() + WAIT_TIMEOUT_MS
    while (Date.now() < deadline) {
      if (unlessSettled()) return
      if (await condition()) return
      await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS))
    }
    throw new Error(`[internal] timed out waiting for ${label}`)
  }

  async function countBlockedBy(holderPid: number): Promise<number> {
    const result = await activeOrm().em.fork().execute<Array<{ waiting: number }>>(
      'select count(*)::int as waiting from pg_stat_activity where ?::int = any(pg_blocking_pids(pid))',
      [holderPid],
    )
    return result[0]?.waiting ?? 0
  }

  async function countAdvisoryWaiters(): Promise<number> {
    const result = await activeOrm().em.fork().execute<Array<{ waiting: number }>>(
      "select count(*)::int as waiting from pg_locks where locktype = 'advisory' and not granted",
    )
    return result[0]?.waiting ?? 0
  }

  async function countLockWaiters(): Promise<number> {
    const result = await activeOrm().em.fork().execute<Array<{ waiting: number }>>(
      'select count(*)::int as waiting from pg_stat_activity where datname = current_database() and cardinality(pg_blocking_pids(pid)) > 0',
    )
    return result[0]?.waiting ?? 0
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
      pool: { min: 0, max: 20 },
    })) as TestOrm
    await orm.schema.create()
    await orm.em.fork().execute(CATALOG_VARIANTS_TABLE_SQL)
    availabilityProviderRegistry.register({ id: 'wms', getAvailability: async () => ({ byItem: {} }) })
    const services: Record<string, unknown> = {
      em: orm.em,
      commandBus,
      queryEngine,
      wmsReservationService: wmsService,
      ProductInventoryProfile,
      moduleConfigService: { getValue: async () => 'auto' },
    }
    resolver = {
      resolve: <T,>(name: string, options?: { allowUnregistered?: boolean }): T => {
        if (name in services) return services[name] as T
        if (options?.allowUnregistered) return undefined as T
        throw new Error(`[internal] unexpected resolve: ${name}`)
      },
    }
    services.policyResolutionService = createPolicyResolutionService(
      resolver as unknown as { resolve: <T = unknown>(name: string) => T },
    )
  }, 180_000)

  afterEach(() => {
    pauses.clear()
  })

  afterAll(async () => {
    availabilityProviderRegistry.reset()
    await orm?.close(true)
    await postgres?.stop()
  }, 60_000)

  it('spends a shared covering order row once across two checkout rows in different warehouses', async () => {
    const fixture = await seedCheckoutHold({ onHand: [3, 3], quantity: 4 })
    const checkoutRows = await activeOrm().em.fork().find(InventoryReservation, { ...fixture.scope, sourceType: 'checkout', status: 'active' })
    expect(checkoutRows).toHaveLength(2)
    const smallerRow = checkoutRows.reduce((min, row) => (Number(row.quantity) < Number(min.quantity) ? row : min))
    await automationReserve(fixture, { warehouseId: warehouseIdOf(smallerRow), quantity: 2 })

    expect((await commit(fixture)).status).toBe('committed')

    const state = await readHoldState(fixture)
    expect(state).toEqual({ orderHeld: 4, checkoutHeld: 0, quantityReserved: 4, holdStatus: 'committed' })
  }, CASE_TIMEOUT_MS)

  it('releases the checkout row when the confirmed order already holds all of it', async () => {
    const fixture = await seedCheckoutHold({ onHand: [4], quantity: 2 })

    await runOrderConfirmedAutomation(fixture)
    expect(await readHoldState(fixture)).toEqual({ orderHeld: 2, checkoutHeld: 2, quantityReserved: 4, holdStatus: 'active' })

    expect((await commit(fixture)).status).toBe('committed')
    expect(await readHoldState(fixture)).toEqual({ orderHeld: 2, checkoutHeld: 0, quantityReserved: 2, holdStatus: 'committed' })
    const checkoutRow = await activeOrm().em.fork().findOneOrFail(InventoryReservation, { id: fixture.checkoutRowIds[0] })
    expect(checkoutRow.status).toBe('released')
  }, CASE_TIMEOUT_MS)

  it('shrinks the checkout row to the uncovered part and converts it when the order holds part of it', async () => {
    const fixture = await seedCheckoutHold({ onHand: [3], quantity: 2 })

    await runOrderConfirmedAutomation(fixture)
    expect(await readHoldState(fixture)).toEqual({ orderHeld: 1, checkoutHeld: 2, quantityReserved: 3, holdStatus: 'active' })

    expect((await commit(fixture)).status).toBe('committed')
    expect(await readHoldState(fixture)).toEqual({ orderHeld: 2, checkoutHeld: 0, quantityReserved: 2, holdStatus: 'committed' })
    const converted = await activeOrm().em.fork().findOneOrFail(InventoryReservation, { id: fixture.checkoutRowIds[0] })
    expect(converted).toMatchObject({ status: 'active', sourceType: 'order', sourceId: fixture.orderId })
    expect(Number(converted.quantity)).toBe(1)
  }, CASE_TIMEOUT_MS)

  it('lets the automation reserve nothing more after commit converted the hold', async () => {
    const fixture = await seedCheckoutHold({ onHand: [4], quantity: 2 })

    expect((await commit(fixture)).status).toBe('committed')
    await runOrderConfirmedAutomation(fixture)

    expect(await readHoldState(fixture)).toEqual({ orderHeld: 2, checkoutHeld: 0, quantityReserved: 2, holdStatus: 'committed' })
  }, CASE_TIMEOUT_MS)

  it.each([
    { label: 'stock for both', onHand: 4 },
    { label: 'partial stock', onHand: 3 },
  ])('caps an automation acting on a pre-commit read to the order quantity ($label)', async ({ onHand }) => {
    const fixture = await seedCheckoutHold({ onHand: [onHand], quantity: 2 })
    const aboutToReserve = pauseBefore('wms.inventory.reserve')
    const automation = runOrderConfirmedAutomation(fixture)
    await aboutToReserve.reached

    expect((await commit(fixture)).status).toBe('committed')
    aboutToReserve.release()
    await expect(automation).resolves.toBeUndefined()

    expect(await readHoldState(fixture)).toEqual({ orderHeld: 2, checkoutHeld: 0, quantityReserved: 2, holdStatus: 'committed' })
  }, CASE_TIMEOUT_MS)

  it('makes the automation reserve wait on the demand lock commit holds, then answer reservation_demand_already_covered', async () => {
    const fixture = await seedCheckoutHold({ onHand: [5, 5], quantity: 3, holdWarehouses: [0] })
    const rowLock = await holdRowLock('wms_inventory_reservations', fixture.checkoutRowIds[0])
    let committed = false
    let automationSettled = false
    const commitCall = commit(fixture).finally(() => {
      committed = true
    })
    try {
      await waitUntil(async () => (await countBlockedBy(rowLock.holderPid)) >= 1, () => committed, 'commit parked on the checkout row')
      expect(committed).toBe(false)

      const automation = automationReserve(fixture, { warehouseId: fixture.warehouseIds[1], quantity: 3 })
        .then(
          (value) => ({ ok: true as const, value }),
          (error: unknown) => ({ ok: false as const, error }),
        )
        .finally(() => {
          automationSettled = true
        })
      await waitUntil(async () => (await countAdvisoryWaiters()) >= 1, () => automationSettled, 'the automation waiting on the demand lock')
      expect(automationSettled).toBe(false)

      await rowLock.release()
      expect((await commitCall).status).toBe('committed')
      const outcome = await automation
      expect(outcome.ok).toBe(false)
      if (!outcome.ok) expect(outcome.error).toMatchObject({ status: 409, body: { error: 'reservation_demand_already_covered' } })
    } finally {
      await rowLock.release()
    }
    expect(await readHoldState(fixture)).toEqual({ orderHeld: 3, checkoutHeld: 0, quantityReserved: 3, holdStatus: 'committed' })
    const orderRows = await activeOrm().em.fork().find(InventoryReservation, { ...fixture.scope, sourceType: 'order', status: 'active' })
    expect(orderRows.every((row) => warehouseIdOf(row) === fixture.warehouseIds[0])).toBe(true)
  }, CASE_TIMEOUT_MS)

  it('suffixes the converted key with |converted|<id> when another active row already owns it', async () => {
    const fixture = await seedCheckoutHold({ onHand: [6], quantity: 2 })
    const occupant = await activeOrm().em.fork().transactional((trx) =>
      wmsService.reserveInTransaction(
        trx as EntityManager,
        automationCtx(fixture.scope),
        {
          ...fixture.scope,
          warehouseId: fixture.warehouseIds[0],
          catalogVariantId: fixture.catalogVariantId,
          quantity: 2,
          sourceType: 'order',
          sourceId: fixture.orderId,
        },
        { holdId: fixture.holdId },
      ),
    )
    await activeOrm().em.fork().nativeUpdate(
      InventoryReservation,
      { id: occupant.reservationId },
      { metadata: { convertedFromCheckout: true } },
    )

    expect((await commit(fixture)).status).toBe('committed')

    const em = activeOrm().em.fork()
    const occupantRow = await em.findOneOrFail(InventoryReservation, { id: occupant.reservationId })
    const converted = await em.findOneOrFail(InventoryReservation, { id: fixture.checkoutRowIds[0] })
    expect(converted).toMatchObject({ status: 'active', sourceType: 'order', sourceId: fixture.orderId })
    expect(converted.idempotencyKey).toBe(`${occupantRow.idempotencyKey}|converted|${converted.id}`)
  }, CASE_TIMEOUT_MS)

  it.each([
    { label: 'partial stock', onHand: 3 },
    { label: 'stock for both', onHand: 4 },
  ])('always ends holding exactly the order quantity when commit and the automation run unpinned ($label)', async ({ onHand }) => {
    for (let round = 0; round < 10; round += 1) {
      const fixture = await seedCheckoutHold({ onHand: [onHand], quantity: 2 })
      const [committed] = await Promise.all([commit(fixture), runOrderConfirmedAutomation(fixture)])
      expect(committed.status).toBe('committed')
      expect(await readHoldState(fixture)).toEqual({ orderHeld: 2, checkoutHeld: 0, quantityReserved: 2, holdStatus: 'committed' })
    }
  }, CASE_TIMEOUT_MS * 2)

  it('replays the winning row for two identical reserves that both pass the idempotency pre-check', async () => {
    const fixture = await seedCheckoutHold({ onHand: [6], quantity: 2 })
    const [balance] = await activeOrm().em.fork().find(InventoryBalance, { ...fixture.scope, catalogVariantId: fixture.catalogVariantId })
    const balanceLock = await holdRowLock('wms_inventory_balances', balance.id)
    let settled = 0
    const reserves = [0, 1].map(() =>
      registeredCommand<{ reservationId: string }>('wms.inventory.reserve')
        .execute(
          {
            ...fixture.scope,
            warehouseId: fixture.warehouseIds[0],
            catalogVariantId: fixture.catalogVariantId,
            quantity: 2,
            sourceType: 'order',
            sourceId: fixture.orderId,
          },
          automationCtx(fixture.scope),
        )
        .finally(() => {
          settled += 1
        }),
    )
    try {
      await waitUntil(async () => (await countLockWaiters()) >= 2, () => settled > 0, 'two reserves parked on the balance')
      expect(settled).toBe(0)
    } finally {
      await balanceLock.release()
    }

    const [first, second] = await Promise.all(reserves)
    expect(second.reservationId).toBe(first.reservationId)
    expect(await readHoldState(fixture)).toEqual({ orderHeld: 2, checkoutHeld: 2, quantityReserved: 4, holdStatus: 'active' })
  }, CASE_TIMEOUT_MS)
})
