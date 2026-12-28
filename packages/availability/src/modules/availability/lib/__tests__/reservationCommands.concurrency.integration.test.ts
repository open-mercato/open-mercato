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
import { availabilityProviderRegistry } from '@open-mercato/shared/lib/availability'
import * as wmsEntities from '@open-mercato/core/modules/wms/data/entities'
import {
  InventoryBalance,
  InventoryLot,
  InventoryReservation,
  ProductInventoryProfile,
  Warehouse,
  WarehouseLocation,
  type InventoryLotStatus,
  type WarehouseLocationType,
} from '@open-mercato/core/modules/wms/data/entities'
import { WmsReservationService } from '@open-mercato/core/modules/wms/lib/wmsReservationService'
import { AvailabilityPolicy, AvailabilityReservation } from '../../data/entities'
import { createPolicyResolutionService } from '../policyResolution'
import {
  commitAvailability,
  releaseAvailability,
  reserveAvailability,
  type CommitAvailabilityResult,
  type ReleaseAvailabilityResult,
  type ReserveAvailabilityResult,
} from '../reservationCommands'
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

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn().mockResolvedValue({ translate: (key: string, fallback?: string) => fallback ?? key }),
}))

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const DATABASE_NAME = 'availability_reservations_test'
const DATABASE_USER = 'availability_reservations'
const DATABASE_PASSWORD = 'availability_reservations'
const PARALLEL_CALLERS = 5
const CASE_TIMEOUT_MS = 60_000

type TestOrm = MikroORM<PostgreSqlDriver, EntityManager<PostgreSqlDriver>>

type Scope = { tenantId: string; organizationId: string }

type StockedVariant = {
  catalogProductId: string
  catalogVariantId: string
  warehouseId: string
  locationId: string
}

type ReserveItem = { catalogProductId: string; catalogVariantId: string | null; quantity: number }

type CommandOutcome<T> = { ok: true; value: T } | { ok: false; error: { status?: number } }

const entityClasses = [
  ...Object.values(wmsEntities),
  AvailabilityPolicy,
  AvailabilityReservation,
]

function newScope(): Scope {
  return { tenantId: randomUUID(), organizationId: randomUUID() }
}

function shortCode(prefix: string): string {
  return `${prefix}-${randomUUID().slice(0, 8)}`
}

function eventsNamed(eventId: string): RecordedEvent[] {
  return mockRecordedEvents.filter((event) => event.eventId === eventId)
}

function reservationEventIds(): string[] {
  return mockRecordedEvents
    .map((event) => event.eventId)
    .filter((eventId) => eventId.startsWith('availability.') || eventId.startsWith('wms.'))
}

async function settle<T>(pending: Promise<T> | T): Promise<CommandOutcome<T>> {
  try {
    return { ok: true, value: await pending }
  } catch (error) {
    return { ok: false, error: error as { status?: number } }
  }
}

function commandHandler<TResult>(commandId: string) {
  const handler = commandRegistry.get<unknown, TResult>(commandId)
  if (!handler) throw new Error(`[internal] command ${commandId} is not registered`)
  return handler
}

describeWithPostgres('availability.reserve and availability.release on real PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let orm: TestOrm | undefined
  let container: CommandRuntimeContext['container']

  function activeOrm(): TestOrm {
    if (!orm) throw new Error('[internal] PostgreSQL test ORM unavailable')
    return orm
  }

  function buildContainer(): CommandRuntimeContext['container'] {
    const services: Record<string, unknown> = {}
    const resolver = { resolve: (name: string) => services[name] }
    services.em = activeOrm().em
    services.wmsReservationService = new WmsReservationService()
    services.ProductInventoryProfile = ProductInventoryProfile
    services.moduleConfigService = { getValue: async () => 'auto' }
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

  function reserveInput(scope: Scope, items: ReserveItem[], overrides: Record<string, unknown> = {}) {
    return {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      items,
      sourceType: 'checkout',
      sourceId: randomUUID(),
      idempotencyKey: `checkout-${randomUUID()}`,
      ...overrides,
    }
  }

  function releaseInput(scope: Scope, idempotencyKey: string, reason = 'checkout_abandoned') {
    return { tenantId: scope.tenantId, organizationId: scope.organizationId, idempotencyKey, reason }
  }

  async function seedWarehouse(scope: Scope, options: { isPrimary?: boolean } = {}): Promise<string> {
    const em = activeOrm().em.fork()
    const warehouse = em.create(Warehouse, {
      ...scope,
      name: shortCode('Warehouse'),
      code: shortCode('WH'),
      isActive: true,
      isPrimary: options.isPrimary ?? false,
    })
    await em.flush()
    return warehouse.id
  }

  async function seedLocation(scope: Scope, warehouseId: string, type: WarehouseLocationType = 'bin'): Promise<string> {
    const em = activeOrm().em.fork()
    const location = em.create(WarehouseLocation, {
      ...scope,
      warehouse: em.getReference(Warehouse, warehouseId),
      code: shortCode(type.toUpperCase()),
      type,
      isActive: true,
    })
    await em.flush()
    return location.id
  }

  async function seedBalance(
    scope: Scope,
    input: { warehouseId: string; locationId: string; catalogVariantId: string; quantityOnHand: number; lotId?: string },
  ): Promise<string> {
    const em = activeOrm().em.fork()
    const balance = em.create(InventoryBalance, {
      ...scope,
      warehouse: em.getReference(Warehouse, input.warehouseId),
      location: em.getReference(WarehouseLocation, input.locationId),
      catalogVariantId: input.catalogVariantId,
      lot: input.lotId ? em.getReference(InventoryLot, input.lotId) : null,
      quantityOnHand: String(input.quantityOnHand),
      quantityReserved: '0',
      quantityAllocated: '0',
    })
    await em.flush()
    return balance.id
  }

  async function seedProfile(scope: Scope, catalogProductId: string, catalogVariantId: string, safetyStock = 0): Promise<void> {
    const em = activeOrm().em.fork()
    await seedCatalogVariant(em, scope, catalogProductId, catalogVariantId)
    em.create(ProductInventoryProfile, {
      ...scope,
      catalogProductId,
      catalogVariantId,
      defaultUom: 'unit',
      defaultStrategy: 'fifo',
      safetyStock: String(safetyStock),
    })
    await em.flush()
  }

  async function seedLot(
    scope: Scope,
    catalogVariantId: string,
    input: { status: InventoryLotStatus; expiresAt?: Date | null; deletedAt?: Date | null },
  ): Promise<string> {
    const em = activeOrm().em.fork()
    const lot = em.create(InventoryLot, {
      ...scope,
      catalogVariantId,
      sku: shortCode('SKU'),
      lotNumber: shortCode('LOT'),
      status: input.status,
      expiresAt: input.expiresAt ?? null,
      deletedAt: input.deletedAt ?? null,
    })
    await em.flush()
    return lot.id
  }

  async function seedStockedVariant(
    scope: Scope,
    options: { quantityOnHand: number; safetyStock?: number; isPrimary?: boolean },
  ): Promise<StockedVariant> {
    const catalogProductId = randomUUID()
    const catalogVariantId = randomUUID()
    const warehouseId = await seedWarehouse(scope, { isPrimary: options.isPrimary })
    const locationId = await seedLocation(scope, warehouseId)
    await seedBalance(scope, { warehouseId, locationId, catalogVariantId, quantityOnHand: options.quantityOnHand })
    await seedProfile(scope, catalogProductId, catalogVariantId, options.safetyStock ?? 0)
    return { catalogProductId, catalogVariantId, warehouseId, locationId }
  }

  async function seedPolicy(scope: Scope, values: Partial<AvailabilityPolicy>): Promise<void> {
    const em = activeOrm().em.fork()
    em.create(AvailabilityPolicy, { id: randomUUID(), ...scope, isActive: true, ...values })
    await em.flush()
  }

  function itemFor(variant: StockedVariant, quantity: number): ReserveItem {
    return { catalogProductId: variant.catalogProductId, catalogVariantId: variant.catalogVariantId, quantity }
  }

  async function reservedQuantity(scope: Scope, catalogVariantId: string): Promise<number> {
    const rows = await activeOrm().em.fork().execute<Array<{ reserved: string | null }>>(
      'select sum(quantity_reserved) as reserved from wms_inventory_balances where tenant_id = ? and organization_id = ? and catalog_variant_id = ?',
      [scope.tenantId, scope.organizationId, catalogVariantId],
    )
    return Number(rows[0]?.reserved ?? 0)
  }

  async function wmsRows(scope: Scope, filter: Record<string, unknown>): Promise<InventoryReservation[]> {
    return activeOrm().em.fork().find(
      InventoryReservation,
      { tenantId: scope.tenantId, organizationId: scope.organizationId, ...filter },
      { orderBy: { createdAt: 'asc' } },
    )
  }

  async function holdRows(scope: Scope, filter: Record<string, unknown> = {}): Promise<AvailabilityReservation[]> {
    return activeOrm().em.fork().find(AvailabilityReservation, {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      ...filter,
    })
  }

  function warehouseIdOf(row: InventoryReservation): string {
    return typeof row.warehouse === 'string' ? row.warehouse : row.warehouse.id
  }

  async function expireLikeTheSweep(scope: Scope, idempotencyKey: string): Promise<void> {
    await activeOrm().em.fork().transactional(async (trx) => {
      const affected = await trx.nativeUpdate(
        AvailabilityReservation,
        { tenantId: scope.tenantId, organizationId: scope.organizationId, idempotencyKey, status: 'active' },
        { status: 'expired', statusReason: 'ttl', updatedAt: new Date() },
      )
      if (affected === 0) throw new Error('[internal] the hold was not active')
      const [hold] = await trx.find(AvailabilityReservation, { tenantId: scope.tenantId, organizationId: scope.organizationId, idempotencyKey })
      const wmsService = new WmsReservationService()
      for (const reservationId of hold.wmsReservationIds) {
        await wmsService.releaseInTransaction(trx as EntityManager, callerCtx(scope), { ...scope, reservationId, reason: 'ttl' })
      }
    })
  }

  function commitInput(scope: Scope, idempotencyKey: string, orderId: string = randomUUID()) {
    return { tenantId: scope.tenantId, organizationId: scope.organizationId, idempotencyKey, orderId }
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
      pool: { min: 0, max: PARALLEL_CALLERS * 3 + 4 },
    })) as TestOrm
    await orm.schema.create()
    await orm.em.fork().execute(CATALOG_VARIANTS_TABLE_SQL)
    availabilityProviderRegistry.register({ id: 'wms', getAvailability: async () => ({ byItem: {} }) })
    container = buildContainer()
  }, 180_000)

  beforeEach(() => {
    mockRecordedEvents.length = 0
  })

  afterAll(async () => {
    availabilityProviderRegistry.reset()
    await orm?.close(true)
    await postgres?.stop()
  }, 60_000)

  it(`admits exactly one of ${PARALLEL_CALLERS} parallel last-unit reserves through the availability.reserve command`, async () => {
    const scope = newScope()
    const variant = await seedStockedVariant(scope, { quantityOnHand: 1 })
    const reserve = commandHandler<ReserveAvailabilityResult>('availability.reserve')

    const results = await Promise.all(
      Array.from({ length: PARALLEL_CALLERS }, () =>
        reserve.execute(reserveInput(scope, [itemFor(variant, 1)]), callerCtx(scope)),
      ),
    )

    const winners = results.filter((result) => result.reserved)
    const losers = results.filter((result) => !result.reserved)
    expect(winners).toHaveLength(1)
    expect(losers).toHaveLength(PARALLEL_CALLERS - 1)
    for (const loser of losers) {
      expect(loser.reservationId).toBeNull()
      expect(loser.shortfall).toEqual([
        { catalogProductId: variant.catalogProductId, catalogVariantId: variant.catalogVariantId, requested: 1, available: 0 },
      ])
      expect(loser.lines[0]).toMatchObject({ outcome: 'shortfall', heldQuantity: 0 })
    }
    expect(winners[0].lines[0]).toMatchObject({ outcome: 'held', heldQuantity: 1 })
    expect(await wmsRows(scope, { catalogVariantId: variant.catalogVariantId, status: 'active' })).toHaveLength(1)
    expect(await reservedQuantity(scope, variant.catalogVariantId)).toBe(1)
    const holds = await holdRows(scope)
    expect(holds).toHaveLength(1)
    expect(holds[0].id).toBe(winners[0].reservationId)
    expect(eventsNamed('availability.reservation.created')).toHaveLength(1)
    expect(eventsNamed('availability.shortfall.detected')).toHaveLength(PARALLEL_CALLERS - 1)
    expect(eventsNamed('wms.inventory.reserved')).toHaveLength(1)
  }, CASE_TIMEOUT_MS)

  it.each([3, 5])('holds %i units across two warehouses, filling the primary warehouse first', async (quantity) => {
    const scope = newScope()
    const catalogProductId = randomUUID()
    const catalogVariantId = randomUUID()
    const primaryWarehouseId = await seedWarehouse(scope, { isPrimary: true })
    const otherWarehouseId = await seedWarehouse(scope)
    await seedBalance(scope, {
      warehouseId: primaryWarehouseId,
      locationId: await seedLocation(scope, primaryWarehouseId),
      catalogVariantId,
      quantityOnHand: 2,
    })
    await seedBalance(scope, {
      warehouseId: otherWarehouseId,
      locationId: await seedLocation(scope, otherWarehouseId),
      catalogVariantId,
      quantityOnHand: 3,
    })
    await seedProfile(scope, catalogProductId, catalogVariantId)

    const tooMuch = await reserveAvailability(container, reserveInput(scope, [{ catalogProductId, catalogVariantId, quantity: 6 }]))
    expect(tooMuch.reserved).toBe(false)
    expect(tooMuch.shortfall).toEqual([{ catalogProductId, catalogVariantId, requested: 6, available: 5 }])

    const result = await reserveAvailability(container, reserveInput(scope, [{ catalogProductId, catalogVariantId, quantity }]))

    expect(result.reserved).toBe(true)
    expect(result.lines[0]).toMatchObject({ outcome: 'held', heldQuantity: quantity, available: 5 })
    const [hold] = await holdRows(scope, { id: result.reservationId })
    expect(hold.wmsReservationIds).toHaveLength(2)
    const rows = await wmsRows(scope, { catalogVariantId, status: 'active' })
    const rowByWarehouse = new Map(rows.map((row) => [warehouseIdOf(row), row]))
    expect(Number(rowByWarehouse.get(primaryWarehouseId)?.quantity)).toBe(2)
    expect(Number(rowByWarehouse.get(otherWarehouseId)?.quantity)).toBe(quantity - 2)
    const orderedRows = [...rows].sort((left, right) => warehouseIdOf(left).localeCompare(warehouseIdOf(right)))
    expect(hold.wmsReservationIds).toEqual(orderedRows.map((row) => row.id))
    expect(await reservedQuantity(scope, catalogVariantId)).toBe(quantity)
  }, CASE_TIMEOUT_MS)

  it('replays one hold for parallel reserves with the same idempotency key through the availability.reserve command', async () => {
    const scope = newScope()
    const variant = await seedStockedVariant(scope, { quantityOnHand: 10 })
    const reserve = commandHandler<ReserveAvailabilityResult>('availability.reserve')
    const sharedInput = reserveInput(scope, [itemFor(variant, 3)])

    const results = await Promise.all(
      Array.from({ length: PARALLEL_CALLERS }, () => reserve.execute({ ...sharedInput }, callerCtx(scope))),
    )

    const reservationIds = new Set(results.map((result) => result.reservationId))
    expect(results.every((result) => result.reserved)).toBe(true)
    expect(reservationIds.size).toBe(1)
    expect(results.every((result) => result.reservationId !== null)).toBe(true)
    expect(await holdRows(scope)).toHaveLength(1)
    expect(await wmsRows(scope, { catalogVariantId: variant.catalogVariantId, status: 'active' })).toHaveLength(1)
    expect(await reservedQuantity(scope, variant.catalogVariantId)).toBe(3)
    expect(eventsNamed('availability.shortfall.detected')).toHaveLength(0)
    expect(eventsNamed('availability.reservation.created')).toHaveLength(1)
  }, CASE_TIMEOUT_MS)

  it('never sells into the variant safety-stock buffer, alone or in parallel', async () => {
    const scope = newScope()
    const variant = await seedStockedVariant(scope, { quantityOnHand: 10, safetyStock: 8 })

    const refused = await reserveAvailability(container, reserveInput(scope, [itemFor(variant, 5)]))
    expect(refused.reserved).toBe(false)
    expect(refused.shortfall).toEqual([expect.objectContaining({ requested: 5, available: 2 })])

    const results = await Promise.all([
      reserveAvailability(container, reserveInput(scope, [itemFor(variant, 2)])),
      reserveAvailability(container, reserveInput(scope, [itemFor(variant, 2)])),
    ])

    expect(results.filter((result) => result.reserved)).toHaveLength(1)
    const loser = results.find((result) => !result.reserved)
    expect(loser?.shortfall).toEqual([expect.objectContaining({ requested: 2, available: 0 })])
    expect(await reservedQuantity(scope, variant.catalogVariantId)).toBe(2)
    expect(await holdRows(scope)).toHaveLength(1)
  }, CASE_TIMEOUT_MS)

  it('writes no hold and no wms row for a multi-line reserve when one line is short', async () => {
    const scope = newScope()
    const abundant = await seedStockedVariant(scope, { quantityOnHand: 10 })
    const scarce = await seedStockedVariant(scope, { quantityOnHand: 0 })
    const input = reserveInput(scope, [itemFor(abundant, 2), itemFor(scarce, 1)])

    const result = await reserveAvailability(container, input)

    expect(result.reserved).toBe(false)
    expect(result.reservationId).toBeNull()
    expect(result.shortfall).toEqual([
      { catalogProductId: scarce.catalogProductId, catalogVariantId: scarce.catalogVariantId, requested: 1, available: 0 },
    ])
    expect(result.lines.every((line) => line.heldQuantity === 0)).toBe(true)
    expect(await holdRows(scope)).toHaveLength(0)
    expect(await wmsRows(scope, { sourceId: input.sourceId })).toHaveLength(0)
    expect(await reservedQuantity(scope, abundant.catalogVariantId)).toBe(0)
    expect(eventsNamed('availability.shortfall.detected')).toHaveLength(1)
    expect(reservationEventIds()).toEqual(['availability.shortfall.detected'])
  }, CASE_TIMEOUT_MS)

  it.each<[string, { status: InventoryLotStatus; expiresAt?: Date; deletedAt?: Date }]>([
    ['a quarantined lot', { status: 'quarantine' }],
    ['a lot on hold', { status: 'hold' }],
    ['an expired lot', { status: 'available', expiresAt: new Date(Date.now() - 60_000) }],
    ['a soft-deleted lot', { status: 'available', deletedAt: new Date(Date.now() - 60_000) }],
  ])('refuses stock held in %s with a shortfall', async (_label, lot) => {
    const scope = newScope()
    const catalogProductId = randomUUID()
    const catalogVariantId = randomUUID()
    const warehouseId = await seedWarehouse(scope)
    const locationId = await seedLocation(scope, warehouseId)
    const lotId = await seedLot(scope, catalogVariantId, lot)
    await seedBalance(scope, { warehouseId, locationId, catalogVariantId, quantityOnHand: 5, lotId })
    await seedProfile(scope, catalogProductId, catalogVariantId)

    const result = await reserveAvailability(container, reserveInput(scope, [{ catalogProductId, catalogVariantId, quantity: 1 }]))

    expect(result.reserved).toBe(false)
    expect(result.shortfall).toEqual([{ catalogProductId, catalogVariantId, requested: 1, available: 0 }])
    expect(await reservedQuantity(scope, catalogVariantId)).toBe(0)
    expect(await holdRows(scope)).toHaveLength(0)
  }, CASE_TIMEOUT_MS)

  it('answers a structured shortfall, never a thrown 409, when only staging or dock stock would cover the request', async () => {
    const scope = newScope()
    const variant = await seedStockedVariant(scope, { quantityOnHand: 2 })
    for (const type of ['staging', 'dock'] as const) {
      await seedBalance(scope, {
        warehouseId: variant.warehouseId,
        locationId: await seedLocation(scope, variant.warehouseId, type),
        catalogVariantId: variant.catalogVariantId,
        quantityOnHand: 10,
      })
    }

    const outcome = await settle(reserveAvailability(container, reserveInput(scope, [itemFor(variant, 5)])))

    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return
    expect(outcome.value.reserved).toBe(false)
    expect(outcome.value.shortfall).toEqual([expect.objectContaining({ requested: 5, available: 2 })])
    expect(await reservedQuantity(scope, variant.catalogVariantId)).toBe(0)
    expect(await holdRows(scope)).toHaveLength(0)
  }, CASE_TIMEOUT_MS)

  it.each([
    ['without a backorder policy', false],
    ['under an allow_backorder policy', true],
  ])('answers a shortfall line, never a thrown 409, for a soft-deleted variant that still has stock (%s)', async (_label, allowBackorder) => {
    const scope = newScope()
    const live = await seedStockedVariant(scope, { quantityOnHand: 10 })
    const deleted = await seedStockedVariant(scope, { quantityOnHand: 10 })
    if (allowBackorder) await seedPolicy(scope, { productId: deleted.catalogProductId, allowBackorder: true })
    await softDeleteCatalogVariant(activeOrm().em.fork(), scope, deleted.catalogVariantId)
    const input = reserveInput(scope, [itemFor(live, 2), itemFor(deleted, 3)])

    const outcome = await settle(reserveAvailability(container, input))

    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return
    const shortfall = [{ catalogProductId: deleted.catalogProductId, catalogVariantId: deleted.catalogVariantId, requested: 3, available: 0 }]
    expect(outcome.value).toMatchObject({ reserved: false, reservationId: null, shortfall })
    expect(outcome.value.lines).toEqual([
      expect.objectContaining({ catalogVariantId: live.catalogVariantId, heldQuantity: 0 }),
      expect.objectContaining({ catalogVariantId: deleted.catalogVariantId, outcome: 'shortfall', heldQuantity: 0, available: 0 }),
    ])
    expect(await holdRows(scope)).toHaveLength(0)
    expect(await wmsRows(scope, { sourceId: input.sourceId })).toHaveLength(0)
    expect(await reservedQuantity(scope, live.catalogVariantId)).toBe(0)
    expect(await reservedQuantity(scope, deleted.catalogVariantId)).toBe(0)
    expect(reservationEventIds()).toEqual(['availability.shortfall.detected'])
    expect(eventsNamed('availability.shortfall.detected')[0].payload).toMatchObject({ reason: 'reserve', lines: shortfall })
  }, CASE_TIMEOUT_MS)

  it('holds what is sellable and backorders the rest under an allow_backorder policy', async () => {
    const scope = newScope()
    const variant = await seedStockedVariant(scope, { quantityOnHand: 3 })
    await seedPolicy(scope, { productId: variant.catalogProductId, allowBackorder: true })

    const result = await reserveAvailability(container, reserveInput(scope, [itemFor(variant, 5)]))

    expect(result.reserved).toBe(true)
    expect(result.lines).toEqual([
      expect.objectContaining({ outcome: 'backorder', requested: 5, heldQuantity: 3, backorderQuantity: 2, available: 3 }),
    ])
    expect(await reservedQuantity(scope, variant.catalogVariantId)).toBe(3)
    const [hold] = await holdRows(scope, { id: result.reservationId })
    expect(hold.items).toEqual([expect.objectContaining({ outcome: 'backorder', heldQuantity: 3, backorderQuantity: 2 })])
  }, CASE_TIMEOUT_MS)

  it('applies a store-level allow_backorder policy only when the call names its store', async () => {
    const scope = newScope()
    const storeId = randomUUID()
    const variant = await seedStockedVariant(scope, { quantityOnHand: 3 })
    await seedPolicy(scope, { storeId, allowBackorder: true })

    const withoutStore = await reserveAvailability(container, reserveInput(scope, [itemFor(variant, 5)]))
    expect(withoutStore.reserved).toBe(false)
    expect(withoutStore.shortfall).toEqual([expect.objectContaining({ requested: 5, available: 3 })])

    const withStore = await reserveAvailability(container, reserveInput(scope, [itemFor(variant, 5)], { storeId }))
    expect(withStore.reserved).toBe(true)
    expect(withStore.lines[0]).toMatchObject({ outcome: 'backorder', heldQuantity: 3, backorderQuantity: 2 })
    expect(await reservedQuantity(scope, variant.catalogVariantId)).toBe(3)
  }, CASE_TIMEOUT_MS)

  it('leaves no hold, no wms row and no event when the caller transaction rolls back', async () => {
    const scope = newScope()
    const variant = await seedStockedVariant(scope, { quantityOnHand: 4 })
    const input = reserveInput(scope, [itemFor(variant, 2)])
    const callerEm = activeOrm().em.fork() as EntityManager
    await callerEm.begin()
    const lifetime = beginTransactionLifetime(callerEm)

    const result = await reserveAvailability(container, input, callerCtx(scope, { transactionalEm: callerEm }))
    expect(result.reserved).toBe(true)
    expect(reservationEventIds()).toEqual([])

    await callerEm.rollback()
    await completeTransactionLifetime(callerEm, lifetime, 'rolled_back')

    expect(await holdRows(scope)).toHaveLength(0)
    expect(await wmsRows(scope, { sourceId: input.sourceId })).toHaveLength(0)
    expect(await reservedQuantity(scope, variant.catalogVariantId)).toBe(0)
    expect(reservationEventIds()).toEqual([])
  }, CASE_TIMEOUT_MS)

  it('releases the wms rows once and treats a repeated release and an unknown key as no-ops', async () => {
    const scope = newScope()
    const variant = await seedStockedVariant(scope, { quantityOnHand: 5 })
    const input = reserveInput(scope, [itemFor(variant, 2)])
    const reserved = await reserveAvailability(container, input)
    expect(reserved.reserved).toBe(true)
    expect(await reservedQuantity(scope, variant.catalogVariantId)).toBe(2)
    mockRecordedEvents.length = 0

    const released = await releaseAvailability(container, releaseInput(scope, input.idempotencyKey))

    expect(released).toEqual<ReleaseAvailabilityResult>({ reservationId: reserved.reservationId, status: 'released', released: true })
    expect(await reservedQuantity(scope, variant.catalogVariantId)).toBe(0)
    const rows = await wmsRows(scope, { sourceId: input.sourceId })
    expect(rows.map((row) => row.status)).toEqual(['released'])
    expect(reservationEventIds().sort()).toEqual(['availability.reservation.released', 'wms.inventory.released'])
    const [hold] = await holdRows(scope)
    expect(hold).toMatchObject({ status: 'released', statusReason: 'checkout_abandoned' })
    mockRecordedEvents.length = 0

    const repeated = await releaseAvailability(container, releaseInput(scope, input.idempotencyKey, 'second_release'))
    const unknown = await releaseAvailability(container, releaseInput(scope, `missing-${randomUUID()}`))

    expect(repeated).toEqual<ReleaseAvailabilityResult>({ reservationId: reserved.reservationId, status: 'released', released: false })
    expect(unknown).toEqual<ReleaseAvailabilityResult>({ reservationId: null, status: 'not_found', released: false })
    expect(await reservedQuantity(scope, variant.catalogVariantId)).toBe(0)
    expect(reservationEventIds()).toEqual([])
    const [holdAfter] = await holdRows(scope)
    expect(holdAfter.statusReason).toBe('checkout_abandoned')
  }, CASE_TIMEOUT_MS)

  it('recovers with a fresh order reserve when the sweep already expired the hold', async () => {
    const scope = newScope()
    const variant = await seedStockedVariant(scope, { quantityOnHand: 4 })
    const input = reserveInput(scope, [itemFor(variant, 2)])
    expect((await reserveAvailability(container, input)).reserved).toBe(true)
    await expireLikeTheSweep(scope, input.idempotencyKey)
    expect(await reservedQuantity(scope, variant.catalogVariantId)).toBe(0)
    const orderId = randomUUID()

    const result = await commitAvailability(container, commitInput(scope, input.idempotencyKey, orderId))

    expect(result).toEqual<CommitAvailabilityResult>({ reservationId: expect.any(String), status: 'recovered', shortfall: [] })
    expect(await reservedQuantity(scope, variant.catalogVariantId)).toBe(2)
    const orderRows = await wmsRows(scope, { sourceType: 'order', status: 'active' })
    expect(orderRows.map((row) => row.sourceId)).toEqual([orderId])
    expect(orderRows[0].expiresAt ?? null).toBeNull()
  }, CASE_TIMEOUT_MS)

  it('returns stock_lost and holds nothing new when the sweep won and the stock is gone', async () => {
    const scope = newScope()
    const variant = await seedStockedVariant(scope, { quantityOnHand: 2 })
    const input = reserveInput(scope, [itemFor(variant, 2)])
    expect((await reserveAvailability(container, input)).reserved).toBe(true)
    await expireLikeTheSweep(scope, input.idempotencyKey)
    await activeOrm().em.fork().nativeUpdate(
      InventoryBalance,
      { tenantId: scope.tenantId, organizationId: scope.organizationId, catalogVariantId: variant.catalogVariantId },
      { quantityOnHand: '0' },
    )
    const orderId = randomUUID()

    const result = await commitAvailability(container, commitInput(scope, input.idempotencyKey, orderId))

    expect(result.status).toBe('stock_lost')
    expect(result.shortfall).toEqual([
      { catalogProductId: variant.catalogProductId, catalogVariantId: variant.catalogVariantId, requested: 2, available: 0 },
    ])
    const [hold] = await holdRows(scope)
    expect(hold).toMatchObject({ status: 'stock_lost', orderId, statusReason: 'stock_lost_after_payment' })
    expect(await wmsRows(scope, { sourceType: 'order' })).toHaveLength(0)
    expect(eventsNamed('availability.shortfall.detected')).toHaveLength(1)
  }, CASE_TIMEOUT_MS)

  it('changes nothing when a committed hold is released', async () => {
    const scope = newScope()
    const variant = await seedStockedVariant(scope, { quantityOnHand: 5 })
    const input = reserveInput(scope, [itemFor(variant, 2)])
    expect((await reserveAvailability(container, input)).reserved).toBe(true)
    await commitAvailability(container, commitInput(scope, input.idempotencyKey))
    mockRecordedEvents.length = 0

    const released = await releaseAvailability(container, releaseInput(scope, input.idempotencyKey))

    expect(released).toMatchObject({ status: 'committed', released: false })
    expect(await reservedQuantity(scope, variant.catalogVariantId)).toBe(2)
    expect(reservationEventIds()).toEqual([])
  }, CASE_TIMEOUT_MS)

  it('gives two holds of one session with an identical allocation their own wms rows, so releasing one keeps the other (RL-36)', async () => {
    const scope = newScope()
    const variant = await seedStockedVariant(scope, { quantityOnHand: 5 })
    const sourceId = randomUUID()
    const firstInput = reserveInput(scope, [itemFor(variant, 2)], { sourceId })
    const secondInput = reserveInput(scope, [itemFor(variant, 2)], { sourceId })
    const thirdInput = reserveInput(scope, [itemFor(variant, 2)], { sourceId })

    const first = await reserveAvailability(container, firstInput)
    const second = await reserveAvailability(container, secondInput)
    const secondReplay = await reserveAvailability(container, { ...secondInput })
    const third = await reserveAvailability(container, thirdInput)

    expect(first.reserved).toBe(true)
    expect(second.reserved).toBe(true)
    expect(secondReplay.reservationId).toBe(second.reservationId)
    expect(third).toMatchObject({ reserved: false, reservationId: null })
    expect(third.shortfall).toEqual([expect.objectContaining({ catalogVariantId: variant.catalogVariantId, requested: 2, available: 1 })])
    const holds = new Map((await holdRows(scope)).map((hold) => [hold.id, hold]))
    expect(holds.size).toBe(2)
    const firstHold = holds.get(first.reservationId as string)
    const secondHold = holds.get(second.reservationId as string)
    expect(firstHold?.wmsReservationIds).toHaveLength(1)
    expect(secondHold?.wmsReservationIds).toHaveLength(1)
    expect(secondHold?.wmsReservationIds[0]).not.toBe(firstHold?.wmsReservationIds[0])
    const activeRows = await wmsRows(scope, { sourceId, status: 'active' })
    expect(activeRows.map((row) => row.id).sort()).toEqual(
      [firstHold?.wmsReservationIds[0], secondHold?.wmsReservationIds[0]].sort(),
    )
    expect(new Set(activeRows.map((row) => row.idempotencyKey)).size).toBe(2)
    expect(await reservedQuantity(scope, variant.catalogVariantId)).toBe(4)

    const released = await releaseAvailability(container, releaseInput(scope, firstInput.idempotencyKey))

    expect(released).toMatchObject({ reservationId: first.reservationId, status: 'released', released: true })
    const rowsAfter = new Map((await wmsRows(scope, { sourceId })).map((row) => [row.id, row]))
    expect(rowsAfter.get(firstHold?.wmsReservationIds[0] as string)?.status).toBe('released')
    expect(rowsAfter.get(secondHold?.wmsReservationIds[0] as string)?.status).toBe('active')
    expect(await reservedQuantity(scope, variant.catalogVariantId)).toBe(2)
    const [secondHoldAfter] = await holdRows(scope, { id: second.reservationId })
    expect(secondHoldAfter.status).toBe('active')
  }, CASE_TIMEOUT_MS)

  it('releases a hold whose wms row was already released elsewhere without freeing the stock twice', async () => {
    const scope = newScope()
    const variant = await seedStockedVariant(scope, { quantityOnHand: 5 })
    const input = reserveInput(scope, [itemFor(variant, 3)])
    const reserved = await reserveAvailability(container, input)
    expect(reserved.reserved).toBe(true)
    const [hold] = await holdRows(scope)
    const wmsService = new WmsReservationService()
    await activeOrm().em.fork().transactional((trx) =>
      wmsService.releaseInTransaction(trx as EntityManager, callerCtx(scope), {
        ...scope,
        reservationId: hold.wmsReservationIds[0],
        reason: 'released_by_warehouse',
      }),
    )
    expect(await reservedQuantity(scope, variant.catalogVariantId)).toBe(0)
    mockRecordedEvents.length = 0

    const released = await releaseAvailability(container, releaseInput(scope, input.idempotencyKey))

    expect(released).toEqual<ReleaseAvailabilityResult>({ reservationId: reserved.reservationId, status: 'released', released: true })
    expect(await reservedQuantity(scope, variant.catalogVariantId)).toBe(0)
    expect(eventsNamed('wms.inventory.released')).toHaveLength(0)
    expect(eventsNamed('availability.reservation.released')).toHaveLength(1)
  }, CASE_TIMEOUT_MS)

  it('answers 403 from every command when the caller scope differs from the input scope and changes nothing', async () => {
    const scope = newScope()
    const variant = await seedStockedVariant(scope, { quantityOnHand: 5 })
    const reserve = commandHandler<ReserveAvailabilityResult>('availability.reserve')
    const release = commandHandler<ReleaseAvailabilityResult>('availability.release')
    const commit = commandHandler<CommitAvailabilityResult>('availability.commit')
    const otherTenant = newScope()
    const otherOrganization = { tenantId: scope.tenantId, organizationId: randomUUID() }
    const input = reserveInput(scope, [itemFor(variant, 1)])

    for (const [outsider, expectedStatus] of [
      [otherTenant, 404],
      [otherOrganization, 403],
    ] as const) {
      const refusedReserve = await settle(reserve.execute(input, callerCtx(outsider)))
      expect(refusedReserve).toEqual({ ok: false, error: expect.objectContaining({ status: expectedStatus }) })
    }
    expect(await holdRows(scope)).toHaveLength(0)

    const reserved = await reserve.execute(input, callerCtx(scope))
    expect(reserved.reserved).toBe(true)
    for (const [outsider, expectedStatus] of [
      [otherTenant, 404],
      [otherOrganization, 403],
    ] as const) {
      const refusedRelease = await settle(release.execute(releaseInput(scope, input.idempotencyKey), callerCtx(outsider)))
      expect(refusedRelease).toEqual({ ok: false, error: expect.objectContaining({ status: expectedStatus }) })
      const refusedCommit = await settle(commit.execute(commitInput(scope, input.idempotencyKey), callerCtx(outsider)))
      expect(refusedCommit).toEqual({ ok: false, error: expect.objectContaining({ status: expectedStatus }) })
    }
    const [hold] = await holdRows(scope)
    expect(hold.status).toBe('active')
    expect(await reservedQuantity(scope, variant.catalogVariantId)).toBe(1)
  }, CASE_TIMEOUT_MS)

  it('keeps holds of two organizations apart even under the same idempotency key', async () => {
    const organizationA = newScope()
    const organizationB = { tenantId: organizationA.tenantId, organizationId: randomUUID() }
    const variantA = await seedStockedVariant(organizationA, { quantityOnHand: 5 })
    const variantB = await seedStockedVariant(organizationB, { quantityOnHand: 5 })
    const sharedKey = `shared-${randomUUID()}`
    const onlyAKey = `only-a-${randomUUID()}`

    const reservedA = await reserveAvailability(container, reserveInput(organizationA, [itemFor(variantA, 1)], { idempotencyKey: sharedKey }))
    const reservedB = await reserveAvailability(container, reserveInput(organizationB, [itemFor(variantB, 2)], { idempotencyKey: sharedKey }))
    const reservedOnlyA = await reserveAvailability(container, reserveInput(organizationA, [itemFor(variantA, 1)], { idempotencyKey: onlyAKey }))

    expect(reservedA.reserved).toBe(true)
    expect(reservedB.reserved).toBe(true)
    expect(reservedOnlyA.reserved).toBe(true)
    expect(reservedB.reservationId).not.toBe(reservedA.reservationId)
    expect(reservedB.lines[0]).toMatchObject({ heldQuantity: 2 })

    const releasedFromB = await releaseAvailability(container, releaseInput(organizationB, onlyAKey))

    expect(releasedFromB).toEqual<ReleaseAvailabilityResult>({ reservationId: null, status: 'not_found', released: false })
    await expect(commitAvailability(container, commitInput(organizationB, onlyAKey))).rejects.toMatchObject({
      status: 404,
      body: { error: 'reservation_not_found' },
    })
    expect((await holdRows(organizationA)).map((hold) => hold.status)).toEqual(['active', 'active'])
    expect(await reservedQuantity(organizationA, variantA.catalogVariantId)).toBe(2)
    expect(await reservedQuantity(organizationB, variantB.catalogVariantId)).toBe(2)
  }, CASE_TIMEOUT_MS)
})
