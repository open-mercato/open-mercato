/** @jest-environment node */
import { randomUUID } from 'node:crypto'
import { MikroORM } from '@mikro-orm/core'
import { PostgreSqlDriver, type EntityManager } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import { commandRegistry, type CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { availabilityProviderRegistry } from '@open-mercato/shared/lib/availability'
import { registerTelemetryRuntime, type TelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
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
import { expireAvailabilityReservations, reconcileAvailabilityReservations } from '../reservationSweep'
import { CATALOG_VARIANTS_TABLE_SQL, seedCatalogVariant } from './reservationCatalogFixture'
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

jest.mock('@open-mercato/shared/lib/commands/helpers', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/commands/helpers'),
  emitCrudSideEffects: jest.fn(async () => undefined),
}))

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

const DATABASE_NAME = 'availability_sweep_test'
const DATABASE_USER = 'availability_sweep'
const DATABASE_PASSWORD = 'availability_sweep'
const CASE_TIMEOUT_MS = 90_000
const TWO_HOURS_MS = 2 * 3600 * 1000

type TestOrm = MikroORM<PostgreSqlDriver, EntityManager<PostgreSqlDriver>>

type Scope = { tenantId: string; organizationId: string }

type HoldFixture = {
  scope: Scope
  catalogProductId: string
  catalogVariantId: string
  warehouseIds: string[]
  orderId: string
  idempotencyKey: string
  holdId: string
  sourceId: string
  wmsRowIds: string[]
}

type RowState = { orderHeld: number; checkoutHeld: number; quantityReserved: number }

const ZERO_DRIFT = { releasedHolds: 0, orphanWmsReleased: 0, convertedHolds: 0, reportedCommittedHolds: 0, failedRepairs: 0 }

const entityClasses = [...Object.values(wmsEntities), AvailabilityPolicy, AvailabilityReservation]

function registeredCommand<TResult>(commandId: string) {
  const handler = commandRegistry.get<unknown, TResult>(commandId)
  if (!handler) throw new Error(`[internal] command ${commandId} is not registered`)
  return handler
}

function eventsNamed(eventId: string): RecordedEvent[] {
  return mockRecordedEvents.filter((event) => event.eventId === eventId)
}

function later(): Date {
  return new Date(Date.now() + TWO_HOURS_MS)
}

describeWithPostgres('availability expiry and drift jobs on real PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let orm: TestOrm | undefined
  let unregisterTelemetry: (() => void) | undefined
  const wmsService = new WmsReservationService()
  const salesOrders = new Map<string, { scope: Scope; variantId: string; quantity: number }>()
  const reportError = jest.fn()
  let resolver: { resolve: <T>(name: string, options?: { allowUnregistered?: boolean }) => T }

  function activeOrm(): TestOrm {
    if (!orm) throw new Error('[internal] PostgreSQL test ORM unavailable')
    return orm
  }

  const commandBus = {
    async execute(commandId: string, args: { input: Record<string, unknown>; ctx: CommandRuntimeContext }) {
      const result = await registeredCommand<unknown>(commandId).execute(args.input, args.ctx)
      return { result }
    },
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

  function jobContainer() {
    return resolver as never
  }

  async function seedHold(input: { onHand: number[]; quantity: number; scope?: Scope }): Promise<HoldFixture> {
    const scope = input.scope ?? { tenantId: randomUUID(), organizationId: randomUUID() }
    const catalogProductId = randomUUID()
    const catalogVariantId = randomUUID()
    const em = activeOrm().em.fork()
    const warehouseIds: string[] = []
    for (const [index, onHand] of input.onHand.entries()) {
      const suffix = randomUUID().slice(0, 8)
      const warehouse = em.create(Warehouse, {
        ...scope,
        name: `Sweep ${index} ${suffix}`,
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

    const idempotencyKey = `sweep-${randomUUID()}`
    const sourceId = randomUUID()
    const reserved = await registeredCommand<ReserveAvailabilityResult>('availability.reserve').execute(
      {
        ...scope,
        items: [{ catalogProductId, catalogVariantId, quantity: input.quantity }],
        sourceType: 'checkout',
        sourceId,
        idempotencyKey,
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
      sourceId,
      wmsRowIds: hold.wmsReservationIds,
    }
  }

  function commit(fixture: HoldFixture): Promise<CommitAvailabilityResult> {
    return registeredCommand<CommitAvailabilityResult>('availability.commit').execute(
      { ...fixture.scope, idempotencyKey: fixture.idempotencyKey, orderId: fixture.orderId },
      callerCtx(fixture.scope),
    )
  }

  function runOrderConfirmedAutomation(fixture: HoldFixture): Promise<void> {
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

  async function setHold(fixture: HoldFixture, data: Record<string, unknown>): Promise<void> {
    await activeOrm().em.fork().nativeUpdate(AvailabilityReservation, { id: fixture.holdId }, { ...data, updatedAt: new Date() })
  }

  async function releaseRow(fixture: HoldFixture, reservationId: string, reason: string): Promise<void> {
    await activeOrm().em.fork().transactional(async (trx) => {
      await wmsService.releaseInTransaction(trx as EntityManager, callerCtx(fixture.scope), { ...fixture.scope, reservationId, reason })
    })
  }

  async function readHold(fixture: HoldFixture): Promise<AvailabilityReservation> {
    return activeOrm().em.fork().findOneOrFail(AvailabilityReservation, { id: fixture.holdId })
  }

  async function readRow(id: string): Promise<InventoryReservation> {
    return activeOrm().em.fork().findOneOrFail(InventoryReservation, { id })
  }

  async function readRowState(fixture: HoldFixture): Promise<RowState> {
    const em = activeOrm().em.fork()
    const active = await em.find(InventoryReservation, { ...fixture.scope, catalogVariantId: fixture.catalogVariantId, status: 'active' })
    const sum = (list: InventoryReservation[]) => list.reduce((total, row) => total + Number(row.quantity), 0)
    const balances = await em.find(InventoryBalance, { ...fixture.scope, catalogVariantId: fixture.catalogVariantId })
    return {
      orderHeld: sum(active.filter((row) => row.sourceType === 'order' && row.sourceId === fixture.orderId)),
      checkoutHeld: sum(active.filter((row) => row.sourceType === 'checkout')),
      quantityReserved: balances.reduce((total, balance) => total + Number(balance.quantityReserved), 0),
    }
  }

  function reportedCodes(): string[] {
    return reportError.mock.calls.map((call) => (call[1] as { code: string }).code)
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
    const runtime: TelemetryRuntime = {
      canUseGlobalTracePropagation: () => false,
      captureTraceContext: () => ({}),
      continueTrace: (_carrier, _name, fn) => fn(),
      recordHttpDuration: () => undefined,
      reportError,
      shutdown: async () => undefined,
    }
    unregisterTelemetry = registerTelemetryRuntime(runtime)
  }, 180_000)

  beforeEach(() => {
    mockRecordedEvents.length = 0
    reportError.mockClear()
  })

  afterAll(async () => {
    unregisterTelemetry?.()
    availabilityProviderRegistry.reset()
    await orm?.close(true)
    await postgres?.stop()
  }, 60_000)

  describe('expiry', () => {
    it('expires an overdue hold, frees its rows and balances, emits .expired once, and a second run changes nothing', async () => {
      const fixture = await seedHold({ onHand: [4], quantity: 2 })
      const now = later()

      const first = await expireAvailabilityReservations(jobContainer(), { tenantId: fixture.scope.tenantId }, now)

      expect(first).toEqual({ expiredCount: 1, failedCount: 0 })
      expect(await readHold(fixture)).toMatchObject({ status: 'expired', statusReason: 'ttl' })
      for (const id of fixture.wmsRowIds) expect((await readRow(id)).status).toBe('released')
      expect(await readRowState(fixture)).toEqual({ orderHeld: 0, checkoutHeld: 0, quantityReserved: 0 })
      const expired = eventsNamed('availability.reservation.expired')
      expect(expired).toHaveLength(1)
      expect(expired[0].payload).toMatchObject({ ...fixture.scope, reservationId: fixture.holdId, sourceId: fixture.sourceId, reason: 'ttl' })
      expect(eventsNamed('wms.inventory.reservation_shortfall')).toHaveLength(0)

      mockRecordedEvents.length = 0
      const second = await expireAvailabilityReservations(jobContainer(), { tenantId: fixture.scope.tenantId }, now)
      expect(second).toEqual({ expiredCount: 0, failedCount: 0 })
      expect(mockRecordedEvents).toHaveLength(0)
      expect(reportError).not.toHaveBeenCalled()
    }, CASE_TIMEOUT_MS)

    it('lets exactly one of a real expiry and a real commit win on an overdue hold', async () => {
      const outcomes = new Set<string>()
      for (let round = 0; round < 6; round += 1) {
        const fixture = await seedHold({ onHand: [4], quantity: 2 })
        mockRecordedEvents.length = 0

        const [committed, expired] = await Promise.all([
          commit(fixture),
          expireAvailabilityReservations(jobContainer(), { tenantId: fixture.scope.tenantId }, later()),
        ])

        outcomes.add(committed.status)
        expect(['committed', 'recovered']).toContain(committed.status)
        expect(committed.status === 'recovered').toBe(expired.expiredCount === 1)
        expect(eventsNamed('availability.reservation.expired')).toHaveLength(expired.expiredCount)
        expect(await readHold(fixture)).toMatchObject({ status: 'committed', orderId: fixture.orderId })
        expect(await readRowState(fixture)).toEqual({ orderHeld: 2, checkoutHeld: 0, quantityReserved: 2 })
      }
      expect(outcomes.size).toBeGreaterThan(0)
    }, CASE_TIMEOUT_MS * 2)

    it('touches only the tenant of the tick', async () => {
      const mine = await seedHold({ onHand: [4], quantity: 2 })
      const theirs = await seedHold({ onHand: [4], quantity: 2 })

      await expireAvailabilityReservations(jobContainer(), { tenantId: mine.scope.tenantId }, later())

      expect((await readHold(mine)).status).toBe('expired')
      expect((await readHold(theirs)).status).toBe('active')
      expect(await readRowState(theirs)).toEqual({ orderHeld: 0, checkoutHeld: 2, quantityReserved: 2 })
    }, CASE_TIMEOUT_MS)
  })

  describe('drift check', () => {
    it('finds nothing on a consistent tenant, including a confirmed-first commit whose checkout row was fully covered', async () => {
      const active = await seedHold({ onHand: [4], quantity: 2 })
      const covered = await seedHold({ onHand: [4], quantity: 2, scope: active.scope })
      await runOrderConfirmedAutomation(covered)
      expect((await commit(covered)).status).toBe('committed')
      expect((await readRow(covered.wmsRowIds[0])).status).toBe('released')
      mockRecordedEvents.length = 0

      const result = await reconcileAvailabilityReservations(jobContainer(), { tenantId: active.scope.tenantId }, later())

      expect(result).toEqual(ZERO_DRIFT)
      expect(reportError).not.toHaveBeenCalled()
      expect(mockRecordedEvents).toHaveLength(0)
      expect(await readRowState(active)).toEqual({ orderHeld: 0, checkoutHeld: 2, quantityReserved: 2 })
    }, CASE_TIMEOUT_MS)

    it('(a) releases an active hold that lost a row, then its intact rows, and a second run changes nothing', async () => {
      const fixture = await seedHold({ onHand: [1, 1], quantity: 2 })
      expect(fixture.wmsRowIds).toHaveLength(2)
      await releaseRow(fixture, fixture.wmsRowIds[0], 'manual')
      mockRecordedEvents.length = 0

      const result = await reconcileAvailabilityReservations(jobContainer(), { tenantId: fixture.scope.tenantId }, later())

      expect(result).toEqual({ ...ZERO_DRIFT, releasedHolds: 1 })
      expect(await readHold(fixture)).toMatchObject({ status: 'released', statusReason: 'reconciled' })
      expect((await readRow(fixture.wmsRowIds[1])).status).toBe('released')
      expect(await readRowState(fixture)).toEqual({ orderHeld: 0, checkoutHeld: 0, quantityReserved: 0 })
      expect(eventsNamed('availability.reservation.released').map((event) => event.payload)).toEqual([
        expect.objectContaining({ ...fixture.scope, reservationId: fixture.holdId, reason: 'reconciled' }),
      ])
      expect(reportedCodes()).toEqual(['availability.drift.active_wms_missing'])

      reportError.mockClear()
      mockRecordedEvents.length = 0
      expect(await reconcileAvailabilityReservations(jobContainer(), { tenantId: fixture.scope.tenantId }, later())).toEqual(ZERO_DRIFT)
      expect(mockRecordedEvents).toHaveLength(0)
    }, CASE_TIMEOUT_MS)

    it('(b) releases the leftover rows of a stock_lost hold and of a hold that no longer lists them, and keeps an active hold\'s rows', async () => {
      const kept = await seedHold({ onHand: [4], quantity: 2 })
      const stockLost = await seedHold({ onHand: [4], quantity: 1, scope: kept.scope })
      const abandoned = await seedHold({ onHand: [4], quantity: 1, scope: kept.scope })
      await setHold(stockLost, { status: 'stock_lost', statusReason: 'stock_lost', orderId: stockLost.orderId })
      await setHold(abandoned, { status: 'released', statusReason: 'released' })

      const result = await reconcileAvailabilityReservations(jobContainer(), { tenantId: kept.scope.tenantId }, later())

      expect(result).toEqual({ ...ZERO_DRIFT, orphanWmsReleased: 2 })
      expect((await readRow(stockLost.wmsRowIds[0])).status).toBe('released')
      expect((await readRow(abandoned.wmsRowIds[0])).status).toBe('released')
      expect((await readRow(kept.wmsRowIds[0])).status).toBe('active')
      expect((await readHold(stockLost)).status).toBe('stock_lost')
      expect(reportedCodes()).toEqual(['availability.drift.orphan_checkout_row', 'availability.drift.orphan_checkout_row'])

      reportError.mockClear()
      expect(await reconcileAvailabilityReservations(jobContainer(), { tenantId: kept.scope.tenantId }, later())).toEqual(ZERO_DRIFT)
    }, CASE_TIMEOUT_MS)

    it('(b) leaves a checkout row younger than the maximum TTL alone', async () => {
      const fixture = await seedHold({ onHand: [4], quantity: 1 })
      await setHold(fixture, { status: 'released', statusReason: 'released' })

      const result = await reconcileAvailabilityReservations(jobContainer(), { tenantId: fixture.scope.tenantId }, new Date())

      expect(result).toEqual(ZERO_DRIFT)
      expect((await readRow(fixture.wmsRowIds[0])).status).toBe('active')
    }, CASE_TIMEOUT_MS)

    it('(c) converts the still-checkout rows of a committed hold to the order, once', async () => {
      const fixture = await seedHold({ onHand: [4], quantity: 2 })
      await setHold(fixture, { status: 'committed', orderId: fixture.orderId })

      const result = await reconcileAvailabilityReservations(jobContainer(), { tenantId: fixture.scope.tenantId }, later())

      expect(result).toEqual({ ...ZERO_DRIFT, convertedHolds: 1 })
      expect(await readRow(fixture.wmsRowIds[0])).toMatchObject({ status: 'active', sourceType: 'order', sourceId: fixture.orderId })
      expect(await readRowState(fixture)).toEqual({ orderHeld: 2, checkoutHeld: 0, quantityReserved: 2 })
      expect(reportedCodes()).toEqual(['availability.drift.committed_still_checkout'])

      reportError.mockClear()
      expect(await reconcileAvailabilityReservations(jobContainer(), { tenantId: fixture.scope.tenantId }, later())).toEqual(ZERO_DRIFT)
      expect(reportError).not.toHaveBeenCalled()
    }, CASE_TIMEOUT_MS)

    it('(c) racing the confirmed-order reserve across two warehouses never deadlocks and never holds more than the line', async () => {
      for (let round = 0; round < 5; round += 1) {
        const fixture = await seedHold({ onHand: [2, 2], quantity: 3 })
        await setHold(fixture, { status: 'committed', orderId: fixture.orderId })
        reportError.mockClear()

        const [result] = await Promise.all([
          reconcileAvailabilityReservations(jobContainer(), { tenantId: fixture.scope.tenantId }, later()),
          runOrderConfirmedAutomation(fixture),
        ])

        expect(result.failedRepairs).toBe(0)
        expect(reportedCodes()).not.toContain('availability.drift.repair_failed')
        const state = await readRowState(fixture)
        expect(state.checkoutHeld).toBe(0)
        expect(state.orderHeld).toBeLessThanOrEqual(3)
        expect(state.quantityReserved).toBe(state.orderHeld)
      }
    }, CASE_TIMEOUT_MS * 2)

    it('(d) reports a committed hold whose checkout row was released and one whose row is missing, and repairs neither', async () => {
      const released = await seedHold({ onHand: [4], quantity: 2 })
      const missing = await seedHold({ onHand: [4], quantity: 2, scope: released.scope })
      expect((await commit(released)).status).toBe('committed')
      expect((await commit(missing)).status).toBe('committed')
      await activeOrm().em.fork().transactional(async (trx) => {
        await trx.nativeUpdate(
          InventoryReservation,
          { id: released.wmsRowIds[0] },
          { sourceType: 'checkout', sourceId: released.sourceId },
        )
      })
      await releaseRow(released, released.wmsRowIds[0], 'manual')
      await setHold(missing, { wmsReservationIds: [randomUUID()] })

      const result = await reconcileAvailabilityReservations(jobContainer(), { tenantId: released.scope.tenantId }, later())

      expect(result).toEqual({ ...ZERO_DRIFT, reportedCommittedHolds: 2 })
      expect(reportedCodes()).toEqual(['availability.drift.committed_wms_released', 'availability.drift.committed_wms_released'])
      expect((await readRow(released.wmsRowIds[0])).status).toBe('released')
      expect((await readHold(released)).status).toBe('committed')
    }, CASE_TIMEOUT_MS)

    it('(d) ignores a cancelled order\'s released order row and a hold committed more than 7 days ago', async () => {
      const cancelled = await seedHold({ onHand: [4], quantity: 2 })
      const old = await seedHold({ onHand: [4], quantity: 2, scope: cancelled.scope })
      expect((await commit(cancelled)).status).toBe('committed')
      expect((await commit(old)).status).toBe('committed')
      await releaseRow(cancelled, cancelled.wmsRowIds[0], 'sales.order.cancelled')
      await setHold(old, { wmsReservationIds: [randomUUID()] })
      await activeOrm().em.fork().nativeUpdate(AvailabilityReservation, { id: old.holdId }, { updatedAt: new Date(Date.now() - 8 * 24 * 3600 * 1000) })

      const result = await reconcileAvailabilityReservations(jobContainer(), { tenantId: cancelled.scope.tenantId }, new Date())

      expect(result).toEqual(ZERO_DRIFT)
      expect(reportError).not.toHaveBeenCalled()
    }, CASE_TIMEOUT_MS)

    it('touches only the tenant of the tick', async () => {
      const mine = await seedHold({ onHand: [1, 1], quantity: 2 })
      const theirs = await seedHold({ onHand: [1, 1], quantity: 2 })
      await releaseRow(theirs, theirs.wmsRowIds[0], 'manual')
      await setHold(mine, { status: 'released', statusReason: 'released' })

      await reconcileAvailabilityReservations(jobContainer(), { tenantId: mine.scope.tenantId }, later())

      expect((await readHold(theirs)).status).toBe('active')
      expect((await readRow(theirs.wmsRowIds[1])).status).toBe('active')
      for (const id of mine.wmsRowIds) expect((await readRow(id)).status).toBe('released')
    }, CASE_TIMEOUT_MS)
  })
})
