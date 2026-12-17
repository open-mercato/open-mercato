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
import { AvailabilityPolicy, AvailabilityReservation } from '../../data/entities'
import { createPolicyResolutionService } from '../policyResolution'
import type { ReserveAvailabilityResult } from '../reservationCommands'
import '../../commands/reservations'

jest.mock('../../events', () => {
  const actual = jest.requireActual('../../events')
  return { ...actual, emitAvailabilityEvent: jest.fn(async () => undefined) }
})

jest.mock('@open-mercato/core/modules/wms/events', () => {
  const actual = jest.requireActual('@open-mercato/core/modules/wms/events')
  return { ...actual, emitWmsEvent: jest.fn(async () => undefined) }
})

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn().mockResolvedValue({ translate: (key: string, fallback?: string) => fallback ?? key }),
}))

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const DATABASE_NAME = 'availability_product_pool_test'
const DATABASE_USER = 'availability_product_pool'
const DATABASE_PASSWORD = 'availability_product_pool'
const MAX_PARALLEL = 24
const CASE_TIMEOUT_MS = 60_000

type TestOrm = MikroORM<PostgreSqlDriver, EntityManager<PostgreSqlDriver>>

type Scope = { tenantId: string; organizationId: string }

type PooledProduct = { productId: string; variantIds: string[] }

const entityClasses = [
  ...Object.values(wmsEntities),
  AvailabilityPolicy,
  AvailabilityReservation,
]

const CATALOG_VARIANTS_TABLE_SQL = `create table catalog_product_variants (
  id uuid primary key,
  organization_id uuid not null,
  tenant_id uuid not null,
  product_id uuid not null,
  is_active boolean not null default true,
  deleted_at timestamptz null
)`

function sumValues(values: Iterable<number>): number {
  return Array.from(values).reduce((total, value) => total + value, 0)
}

describeWithPostgres('availability.reserve across variants sharing one product-level safety-stock pool (PostgreSQL)', () => {
  let postgres: StartedTestContainer | undefined
  let orm: TestOrm | undefined
  let container: CommandRuntimeContext['container']
  const scope: Scope = { tenantId: randomUUID(), organizationId: randomUUID() }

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
    services.policyResolutionService = createPolicyResolutionService(
      resolver as unknown as { resolve: <T = unknown>(name: string) => T },
    )
    return resolver as unknown as CommandRuntimeContext['container']
  }

  function callerCtx(): CommandRuntimeContext {
    return {
      container,
      auth: { sub: randomUUID(), tenantId: scope.tenantId, orgId: scope.organizationId },
      organizationScope: null,
      selectedOrganizationId: scope.organizationId,
      organizationIds: [scope.organizationId],
    } as CommandRuntimeContext
  }

  async function seedPooledProduct(input: {
    variantCount: number
    onHandPerVariant: number
    poolSafetyStock: number
  }): Promise<PooledProduct> {
    const em = activeOrm().em.fork()
    const suffix = randomUUID().slice(0, 8)
    const productId = randomUUID()
    const variantIds = Array.from({ length: input.variantCount }, () => randomUUID())
    for (const variantId of variantIds) {
      await em.execute(
        'insert into catalog_product_variants (id, organization_id, tenant_id, product_id, is_active) values (?, ?, ?, ?, true)',
        [variantId, scope.organizationId, scope.tenantId, productId],
      )
    }
    const warehouse = em.create(Warehouse, { ...scope, name: `Pool ${suffix}`, code: `WH-${suffix}`, isActive: true })
    const location = em.create(WarehouseLocation, { ...scope, warehouse, code: `BIN-${suffix}`, type: 'bin', isActive: true })
    for (const variantId of variantIds) {
      em.create(InventoryBalance, {
        ...scope,
        warehouse,
        location,
        catalogVariantId: variantId,
        quantityOnHand: String(input.onHandPerVariant),
        quantityReserved: '0',
        quantityAllocated: '0',
      })
    }
    em.create(ProductInventoryProfile, {
      ...scope,
      catalogProductId: productId,
      catalogVariantId: null,
      defaultUom: 'unit',
      defaultStrategy: 'fifo',
      safetyStock: String(input.poolSafetyStock),
    })
    await em.flush()
    return { productId, variantIds }
  }

  async function reserveOne(product: PooledProduct, variantId: string): Promise<ReserveAvailabilityResult> {
    const reserve = commandRegistry.get<unknown, ReserveAvailabilityResult>('availability.reserve')
    if (!reserve) throw new Error('[internal] availability.reserve is not registered')
    return reserve.execute(
      {
        ...scope,
        items: [{ catalogProductId: product.productId, catalogVariantId: variantId, quantity: 1 }],
        sourceType: 'checkout',
        sourceId: randomUUID(),
        idempotencyKey: `pool-${randomUUID()}`,
      },
      callerCtx(),
    )
  }

  async function reservedByVariant(product: PooledProduct): Promise<Map<string, number>> {
    const balances = await activeOrm().em.fork().find(InventoryBalance, {
      ...scope,
      catalogVariantId: { $in: product.variantIds },
    })
    const totals = new Map<string, number>()
    for (const balance of balances) {
      totals.set(balance.catalogVariantId, (totals.get(balance.catalogVariantId) ?? 0) + Number(balance.quantityReserved))
    }
    return totals
  }

  async function activeWmsQuantity(product: PooledProduct): Promise<number> {
    const rows = await activeOrm().em.fork().find(InventoryReservation, {
      ...scope,
      catalogVariantId: { $in: product.variantIds },
      status: 'active',
      sourceType: 'checkout',
    })
    return sumValues(rows.map((row) => Number(row.quantity)))
  }

  async function activeHoldCount(results: ReserveAvailabilityResult[]): Promise<number> {
    const reservationIds = results.flatMap((result) => (result.reservationId ? [result.reservationId] : []))
    if (reservationIds.length === 0) return 0
    return activeOrm().em.fork().count(AvailabilityReservation, { ...scope, id: { $in: reservationIds }, status: 'active' })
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
      pool: { min: 0, max: MAX_PARALLEL * 2 + 4 },
    })) as TestOrm
    await orm.schema.create()
    await orm.em.fork().execute(CATALOG_VARIANTS_TABLE_SQL)
    availabilityProviderRegistry.register({ id: 'wms', getAvailability: async () => ({ byItem: {} }) })
    container = buildContainer()
  }, 180_000)

  afterAll(async () => {
    availabilityProviderRegistry.reset()
    await orm?.close(true)
    await postgres?.stop()
  }, 60_000)

  it('admits exactly the pool budget when every variant reserves once in parallel', async () => {
    const product = await seedPooledProduct({ variantCount: 8, onHandPerVariant: 2, poolSafetyStock: 13 })

    const results = await Promise.all(product.variantIds.map((variantId) => reserveOne(product, variantId)))

    const winners = results.filter((result) => result.reserved)
    const losers = results.filter((result) => !result.reserved)
    expect(winners).toHaveLength(3)
    expect(losers).toHaveLength(5)
    for (const loser of losers) {
      expect(loser.shortfall).toEqual([
        expect.objectContaining({ catalogProductId: product.productId, requested: 1, available: 0 }),
      ])
    }
    const reserved = await reservedByVariant(product)
    expect(sumValues(reserved.values())).toBe(3)
    for (const value of reserved.values()) expect(value).toBeLessThanOrEqual(1)
    expect(await activeWmsQuantity(product)).toBe(3)
    expect(await activeHoldCount(results)).toBe(3)
  }, CASE_TIMEOUT_MS)

  it(`keeps the pool budget and each variant's own sellable under ${MAX_PARALLEL} parallel reserves over 6 variants`, async () => {
    const product = await seedPooledProduct({ variantCount: 6, onHandPerVariant: 2, poolSafetyStock: 7 })

    const results = await Promise.all(
      Array.from({ length: MAX_PARALLEL }, (_unused, index) =>
        reserveOne(product, product.variantIds[index % product.variantIds.length]),
      ),
    )

    expect(results.filter((result) => result.reserved)).toHaveLength(5)
    for (const loser of results.filter((result) => !result.reserved)) {
      expect(loser.shortfall).toHaveLength(1)
      expect(loser.shortfall[0].available).toBe(0)
    }
    const reserved = await reservedByVariant(product)
    expect(sumValues(reserved.values())).toBe(5)
    for (const value of reserved.values()) expect(value).toBeLessThanOrEqual(2)
    expect(await activeWmsQuantity(product)).toBe(5)
    expect(await activeHoldCount(results)).toBe(5)
  }, CASE_TIMEOUT_MS)

  it('scopes the pool lock to its product, so another pooled product reserves in parallel', async () => {
    const first = await seedPooledProduct({ variantCount: 4, onHandPerVariant: 1, poolSafetyStock: 2 })
    const second = await seedPooledProduct({ variantCount: 4, onHandPerVariant: 1, poolSafetyStock: 2 })

    const results = await Promise.all([
      ...first.variantIds.map((variantId) => reserveOne(first, variantId)),
      ...second.variantIds.map((variantId) => reserveOne(second, variantId)),
    ])

    expect(results.slice(0, 4).filter((result) => result.reserved)).toHaveLength(2)
    expect(results.slice(4).filter((result) => result.reserved)).toHaveLength(2)
    expect(await activeWmsQuantity(first)).toBe(2)
    expect(await activeWmsQuantity(second)).toBe(2)
  }, CASE_TIMEOUT_MS)
})
