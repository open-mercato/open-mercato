/** @jest-environment node */
import { randomUUID } from 'node:crypto'
import { MikroORM } from '@mikro-orm/core'
import { PostgreSqlDriver, type EntityManager } from '@mikro-orm/postgresql'
import type { AvailabilityItemResult, AvailabilityQuery } from '@open-mercato/shared/lib/availability'
import type { StartedTestContainer } from 'testcontainers'
import * as wmsEntities from '../../data/entities'
import {
  InventoryBalance,
  InventoryLot,
  type InventoryLotStatus,
  ProductInventoryProfile,
  Warehouse,
  WarehouseLocation,
  type WarehouseLocationType,
} from '../../data/entities'
import { computeAvailability, computeSellableQuantities, loadBalanceAggregates } from '../availabilityCalculation'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const DATABASE_NAME = 'wms_availability_calculation_test'
const DATABASE_USER = 'wms_availability_calculation'
const DATABASE_PASSWORD = 'wms_availability_calculation'
const CASE_TIMEOUT_MS = 30_000

type TestOrm = MikroORM<PostgreSqlDriver, EntityManager<PostgreSqlDriver>>

type Scope = { tenantId: string; organizationId: string }

type LocationRef = { id: string; warehouseId: string }

type Layout = Scope & {
  mainWarehouseId: string
  secondWarehouseId: string
  binA: LocationRef
  binB: LocationRef
  binC: LocationRef
  binD: LocationRef
  staging: LocationRef
  dock: LocationRef
}

type BalanceSeed = {
  location: LocationRef
  onHand: string
  reserved?: string
  allocated?: string
  lotId?: string
}

const entityClasses = Object.values(wmsEntities).filter(
  (value): value is new (...args: never[]) => object => typeof value === 'function',
)

function scopeOf(source: Scope): Scope {
  return { tenantId: source.tenantId, organizationId: source.organizationId }
}

const noPolicyService = {
  resolve: <T,>(name: string): T => {
    throw new Error(`[internal] not registered: ${name}`)
  },
}

describeWithPostgres('wms availability read path on a seeded multi-location warehouse (PostgreSQL)', () => {
  let postgres: StartedTestContainer | undefined
  let orm: TestOrm | undefined
  let layout: Layout

  function activeOrm(): TestOrm {
    if (!orm) throw new Error('[internal] PostgreSQL test ORM unavailable')
    return orm
  }

  function fork(): EntityManager {
    return activeOrm().em.fork() as EntityManager
  }

  async function seedLayout(scope: Scope): Promise<Layout> {
    const em = fork()
    const main = em.create(Warehouse, { ...scope, name: 'Main', code: `MAIN-${randomUUID()}` })
    const second = em.create(Warehouse, { ...scope, name: 'Second', code: `SECOND-${randomUUID()}` })
    const location = (warehouse: Warehouse, code: string, type: WarehouseLocationType) =>
      em.create(WarehouseLocation, { ...scope, warehouse, code, type })
    const seeded = {
      binA: location(main, 'BIN-A', 'bin'),
      binB: location(main, 'BIN-B', 'bin'),
      binC: location(main, 'BIN-C', 'bin'),
      staging: location(main, 'STAGING', 'staging'),
      dock: location(main, 'DOCK', 'dock'),
      binD: location(second, 'BIN-D', 'bin'),
    }
    await em.flush()
    const ref = (entity: WarehouseLocation): LocationRef => ({ id: entity.id, warehouseId: entity.warehouse.id })
    return {
      ...scope,
      mainWarehouseId: main.id,
      secondWarehouseId: second.id,
      binA: ref(seeded.binA),
      binB: ref(seeded.binB),
      binC: ref(seeded.binC),
      binD: ref(seeded.binD),
      staging: ref(seeded.staging),
      dock: ref(seeded.dock),
    }
  }

  async function seedProfile(
    scope: Scope,
    catalogProductId: string,
    catalogVariantId: string | null,
    safetyStock = '0',
  ): Promise<void> {
    const em = fork()
    em.create(ProductInventoryProfile, {
      ...scopeOf(scope),
      catalogProductId,
      catalogVariantId,
      defaultUom: 'pcs',
      defaultStrategy: 'fifo',
      safetyStock,
    })
    await em.flush()
  }

  async function seedVariant(
    scope: Scope,
    balances: BalanceSeed[],
    safetyStock = '0',
  ): Promise<{ catalogProductId: string; catalogVariantId: string }> {
    const catalogProductId = randomUUID()
    const catalogVariantId = randomUUID()
    await seedProfile(scope, catalogProductId, catalogVariantId, safetyStock)
    await seedBalances(scope, catalogVariantId, balances)
    return { catalogProductId, catalogVariantId }
  }

  async function seedBalances(scope: Scope, catalogVariantId: string, balances: BalanceSeed[]): Promise<void> {
    const em = fork()
    for (const balance of balances) {
      em.create(InventoryBalance, {
        ...scopeOf(scope),
        warehouse: em.getReference(Warehouse, balance.location.warehouseId),
        location: em.getReference(WarehouseLocation, balance.location.id),
        catalogVariantId,
        lot: balance.lotId ? em.getReference(InventoryLot, balance.lotId) : null,
        quantityOnHand: balance.onHand,
        quantityReserved: balance.reserved ?? '0',
        quantityAllocated: balance.allocated ?? '0',
      })
    }
    await em.flush()
  }

  async function seedLot(
    scope: Scope,
    catalogVariantId: string,
    status: InventoryLotStatus,
    expiresAt: Date | null,
    deletedAt: Date | null = null,
  ): Promise<string> {
    const em = fork()
    const lot = em.create(InventoryLot, {
      ...scopeOf(scope),
      catalogVariantId,
      sku: 'SKU-LOT',
      lotNumber: `LOT-${randomUUID()}`,
      status,
      expiresAt,
      deletedAt,
    })
    await em.flush()
    return lot.id
  }

  async function seedCatalogVariant(scope: Scope, productId: string, isActive: boolean): Promise<string> {
    const id = randomUUID()
    await fork().getConnection().execute(
      'insert into catalog_product_variants (id, organization_id, tenant_id, product_id, is_active) values (?, ?, ?, ?, ?)',
      [id, scope.organizationId, scope.tenantId, productId, isActive],
    )
    return id
  }

  async function check(
    scope: Scope,
    items: AvailabilityQuery['items'],
    filters: Pick<AvailabilityQuery, 'locationIds' | 'warehouseIds'> = {},
  ): Promise<Record<string, AvailabilityItemResult>> {
    const result = await computeAvailability(fork(), noPolicyService, { ...scopeOf(scope), items, ...filters })
    return result.byItem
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
    await orm.em.getConnection().execute(`
      create table if not exists catalog_product_variants (
        id uuid primary key,
        organization_id uuid not null,
        tenant_id uuid not null,
        product_id uuid not null,
        sku text,
        is_active boolean not null default true,
        deleted_at timestamptz
      )
    `)
    layout = await seedLayout({ tenantId: randomUUID(), organizationId: randomUUID() })
  }, 120_000)

  afterAll(async () => {
    await orm?.close(true)
    await postgres?.stop()
  }, 30_000)

  it('subtracts a variant safety stock once after aggregating 4 bin locations with asymmetric balances (R1)', async () => {
    const item = await seedVariant(layout, [
      { location: layout.binA, onHand: '2' },
      { location: layout.binB, onHand: '5' },
      { location: layout.binC, onHand: '6', reserved: '3' },
      { location: layout.binD, onHand: '12', allocated: '2' },
    ], '5')

    const exact = await check(layout, [{ ...item, quantity: 15 }])
    expect(exact[`${item.catalogProductId}:${item.catalogVariantId}`]).toMatchObject({
      state: 'in_stock',
      availableQuantity: 15,
      canFulfil: true,
    })
    const oneOver = await check(layout, [{ ...item, quantity: 16 }])
    expect(oneOver[`${item.catalogProductId}:${item.catalogVariantId}`]).toMatchObject({
      state: 'out_of_stock',
      availableQuantity: 15,
      canFulfil: false,
    })
  }, CASE_TIMEOUT_MS)

  it('does not count stock on staging or dock locations', async () => {
    const inboundOnly = await seedVariant(layout, [
      { location: layout.staging, onHand: '6' },
      { location: layout.dock, onHand: '4' },
    ])
    const mixed = await seedVariant(layout, [
      { location: layout.binA, onHand: '2' },
      { location: layout.staging, onHand: '6' },
    ])

    const byItem = await check(layout, [
      { ...inboundOnly, quantity: 1 },
      { ...mixed, quantity: 1 },
    ])
    expect(byItem[`${inboundOnly.catalogProductId}:${inboundOnly.catalogVariantId}`]).toMatchObject({
      state: 'out_of_stock',
      availableQuantity: 0,
      canFulfil: false,
    })
    expect(byItem[`${mixed.catalogProductId}:${mixed.catalogVariantId}`]).toMatchObject({
      state: 'in_stock',
      availableQuantity: 2,
    })
  }, CASE_TIMEOUT_MS)

  it('does not count stock on an archived location but keeps counting an inactive one', async () => {
    const em = fork()
    const main = em.getReference(Warehouse, layout.mainWarehouseId)
    const archived = em.create(WarehouseLocation, {
      ...scopeOf(layout),
      warehouse: main,
      code: `ARCHIVED-${randomUUID()}`,
      type: 'bin',
      deletedAt: new Date(),
    })
    const inactive = em.create(WarehouseLocation, {
      ...scopeOf(layout),
      warehouse: main,
      code: `INACTIVE-${randomUUID()}`,
      type: 'bin',
      isActive: false,
    })
    await em.flush()
    const item = await seedVariant(layout, [
      { location: layout.binA, onHand: '2' },
      { location: { id: archived.id, warehouseId: layout.mainWarehouseId }, onHand: '9' },
      { location: { id: inactive.id, warehouseId: layout.mainWarehouseId }, onHand: '3' },
    ])

    const byItem = await check(layout, [{ ...item, quantity: 6 }])
    expect(byItem[`${item.catalogProductId}:${item.catalogVariantId}`]).toMatchObject({
      state: 'out_of_stock',
      availableQuantity: 5,
      canFulfil: false,
    })
  }, CASE_TIMEOUT_MS)

  it('excludes quarantined, held, expired and soft-deleted lots and counts an available lot', async () => {
    const item = await seedVariant(layout, [{ location: layout.binC, onHand: '1' }])
    const past = new Date(Date.now() - 86_400_000)
    const future = new Date(Date.now() + 30 * 86_400_000)
    await seedBalances(layout, item.catalogVariantId, [
      { location: layout.binA, onHand: '4', lotId: await seedLot(layout, item.catalogVariantId, 'quarantine', null) },
      { location: layout.binA, onHand: '3', lotId: await seedLot(layout, item.catalogVariantId, 'hold', null) },
      { location: layout.binA, onHand: '2', lotId: await seedLot(layout, item.catalogVariantId, 'expired', null) },
      { location: layout.binB, onHand: '5', lotId: await seedLot(layout, item.catalogVariantId, 'available', past) },
      { location: layout.binB, onHand: '6', lotId: await seedLot(layout, item.catalogVariantId, 'available', future) },
      { location: layout.binC, onHand: '8', lotId: await seedLot(layout, item.catalogVariantId, 'available', null, past) },
    ])

    const byItem = await check(layout, [{ ...item, quantity: 1 }])
    expect(byItem[`${item.catalogProductId}:${item.catalogVariantId}`].availableQuantity).toBe(7)
  }, CASE_TIMEOUT_MS)

  it('filters by locationIds and warehouseIds, separately and combined (D-R5-31)', async () => {
    const item = await seedVariant(layout, [
      { location: layout.binA, onHand: '4' },
      { location: layout.binB, onHand: '6' },
      { location: layout.binD, onHand: '8' },
    ])
    const key = `${item.catalogProductId}:${item.catalogVariantId}`
    const sellable = async (filters: Pick<AvailabilityQuery, 'locationIds' | 'warehouseIds'>) =>
      (await check(layout, [{ ...item, quantity: 1 }], filters))[key].availableQuantity

    expect(await sellable({})).toBe(18)
    expect(await sellable({ warehouseIds: [], locationIds: [] })).toBe(18)
    expect(await sellable({ locationIds: [layout.binA.id] })).toBe(4)
    expect(await sellable({ warehouseIds: [layout.mainWarehouseId] })).toBe(10)
    expect(await sellable({ warehouseIds: [layout.secondWarehouseId] })).toBe(8)
    expect(await sellable({ warehouseIds: [layout.mainWarehouseId], locationIds: [layout.binA.id, layout.binD.id] })).toBe(4)
    expect(await sellable({ warehouseIds: [layout.secondWarehouseId], locationIds: [layout.binA.id] })).toBe(0)
  }, CASE_TIMEOUT_MS)

  it('subtracts a product-level pool once at rollup: 4 variants with 3 units each and a pool of 5 report 7 (§12)', async () => {
    const catalogProductId = randomUUID()
    await seedProfile(layout, catalogProductId, null, '5')
    const activeVariantIds: string[] = []
    for (const location of [layout.binA, layout.binB, layout.binC, layout.binD]) {
      const variantId = await seedCatalogVariant(layout, catalogProductId, true)
      await seedBalances(layout, variantId, [{ location, onHand: '3' }])
      activeVariantIds.push(variantId)
    }
    const inactiveVariantId = await seedCatalogVariant(layout, catalogProductId, false)
    await seedBalances(layout, inactiveVariantId, [{ location: layout.binA, onHand: '10' }])

    const rollup = await check(layout, [{ catalogProductId, catalogVariantId: null, quantity: 7 }])
    expect(rollup[`${catalogProductId}:`]).toMatchObject({ state: 'in_stock', availableQuantity: 7, canFulfil: true })
    const rollupOneOver = await check(layout, [{ catalogProductId, catalogVariantId: null, quantity: 8 }])
    expect(rollupOneOver[`${catalogProductId}:`]).toMatchObject({ state: 'out_of_stock', canFulfil: false })

    const variant = await check(layout, [{ catalogProductId, catalogVariantId: activeVariantIds[0], quantity: 3 }])
    expect(variant[`${catalogProductId}:${activeVariantIds[0]}`]).toMatchObject({ state: 'in_stock', availableQuantity: 3 })

    const balances = await loadBalanceAggregates(fork(), layout.tenantId, layout.organizationId, activeVariantIds)
    const shared = computeSellableQuantities(
      {
        balances,
        profiles: [{ catalog_product_id: catalogProductId, catalog_variant_id: null, safety_stock: '5', reorder_point: null }],
      },
      { variantIds: [], productRollups: [{ productId: catalogProductId, variantIds: activeVariantIds }] },
    )
    expect(shared.perProductRollup.get(catalogProductId)).toBe(7)
  }, CASE_TIMEOUT_MS)

  it('does not count a balance of another organization, nor a lot row of another organization', async () => {
    const item = await seedVariant(layout, [{ location: layout.binA, onHand: '3' }])
    const otherScope = { tenantId: layout.tenantId, organizationId: randomUUID() }
    const otherLayout = await seedLayout(otherScope)
    await seedProfile(otherScope, item.catalogProductId, item.catalogVariantId)
    await seedBalances(otherScope, item.catalogVariantId, [{ location: otherLayout.binA, onHand: '50' }])
    const foreignLotId = await seedLot(otherScope, item.catalogVariantId, 'available', null)
    await seedBalances(layout, item.catalogVariantId, [{ location: layout.binB, onHand: '9', lotId: foreignLotId }])

    const key = `${item.catalogProductId}:${item.catalogVariantId}`
    expect((await check(layout, [{ ...item, quantity: 1 }]))[key].availableQuantity).toBe(3)
    expect((await check(otherScope, [{ ...item, quantity: 1 }]))[key].availableQuantity).toBe(50)
  }, CASE_TIMEOUT_MS)
})
