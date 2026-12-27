/** @jest-environment node */
import { randomUUID } from 'node:crypto'
import { MikroORM } from '@mikro-orm/core'
import { PostgreSqlDriver, type EntityManager } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import * as wmsEntities from '../../data/entities'
import {
  InventoryBalance,
  InventoryLot,
  InventoryMovement,
  type InventoryMovementType,
  InventoryReservation,
  Warehouse,
  WarehouseLocation,
} from '../../data/entities'
import { loadOperationalDashboard, type OperationalDashboardPayload } from '../loadOperationalDashboard'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn((em: { find: (...args: unknown[]) => unknown }, ...args: unknown[]) =>
    em.find(...args.slice(0, 3)),
  ),
  findOneWithDecryption: jest.fn((em: { findOne: (...args: unknown[]) => unknown }, ...args: unknown[]) =>
    em.findOne(...args.slice(0, 3)),
  ),
}))

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const DATABASE_NAME = 'wms_operational_dashboard_tz_test'
const DATABASE_USER = 'wms_dashboard_tz'
const DATABASE_PASSWORD = 'wms_dashboard_tz'
const CASE_TIMEOUT_MS = 30_000

type TestOrm = MikroORM<PostgreSqlDriver, EntityManager<PostgreSqlDriver>>

const entityClasses = Object.values(wmsEntities).filter(
  (value): value is new (...args: never[]) => object => typeof value === 'function',
)

const TEST_TIMEZONES = ['UTC', 'Europe/Warsaw', 'America/Los_Angeles'] as const

const DO_NOT_FAKE_TIMERS = [
  'nextTick',
  'setImmediate',
  'clearImmediate',
  'setTimeout',
  'clearTimeout',
  'setInterval',
  'clearInterval',
  'queueMicrotask',
  'hrtime',
  'performance',
] as const

describeWithPostgres('loadOperationalDashboard UTC bucketing across PostgreSQL session time zones', () => {
  let postgres: StartedTestContainer | undefined
  const ormsByTz = new Map<string, TestOrm>()

  function getOrm(timezone: string): TestOrm {
    const orm = ormsByTz.get(timezone)
    if (!orm) throw new Error(`[internal] ORM unavailable for timezone ${timezone}`)
    return orm
  }

  async function initOrmForTimezone(host: string, port: number, timezone: string): Promise<TestOrm> {
    const orm = (await MikroORM.init({
      driver: PostgreSqlDriver,
      entities: entityClasses,
      host,
      port,
      dbName: DATABASE_NAME,
      user: DATABASE_USER,
      password: DATABASE_PASSWORD,
      debug: false,
      pool: { min: 1, max: 4 },
      driverOptions: {
        options: `-c timezone=${timezone}`,
      },
    })) as TestOrm
    const rows = await orm.em.getConnection().execute<Array<{ tz: string }>>(
      "select current_setting('TimeZone') as tz",
    )
    if (rows[0]?.tz !== timezone) {
      await orm.close(true)
      throw new Error(`[internal] expected session timezone ${timezone}, got ${rows[0]?.tz}`)
    }
    return orm
  }

<<<<<<< HEAD
  async function loadAt(
    timezone: string,
    scope: { organizationId: string; tenantId: string; warehouseId: string },
    now: Date,
  ): Promise<OperationalDashboardPayload> {
=======
  async function withFrozenClock<Result>(now: Date, read: () => Result | Promise<Result>): Promise<Result> {
>>>>>>> 839a6eb8a5 (fix(wms): preserve stock counts, serial identity and sales order reservations (#14378) (#14380))
    jest.useFakeTimers({
      now,
      doNotFake: [...DO_NOT_FAKE_TIMERS],
    })
    try {
      return await read()
    } finally {
      jest.useRealTimers()
    }
  }

  function loadAt(
    timezone: string,
    scope: { organizationId: string; tenantId: string; warehouseId?: string | null },
    now: Date,
  ): Promise<OperationalDashboardPayload> {
    return withFrozenClock(now, () => loadOperationalDashboard(getOrm(timezone).em.fork(), scope))
  }

  async function seedWarehouseContext() {
    const em = getOrm('UTC').em.fork()
    const tenantId = randomUUID()
    const organizationId = randomUUID()
    const catalogVariantId = randomUUID()
    const userId = randomUUID()
    const warehouse = em.create(Warehouse, {
      tenantId,
      organizationId,
      name: 'TZ Test Warehouse',
      code: `WH-${randomUUID().slice(0, 8)}`,
      isActive: true,
    })
    const location = em.create(WarehouseLocation, {
      tenantId,
      organizationId,
      warehouse,
      code: 'BIN-A1',
      type: 'bin',
    })
    await em.flush()
    return {
      tenantId,
      organizationId,
      warehouseId: warehouse.id,
      locationId: location.id,
      catalogVariantId,
      userId,
    }
  }

  async function seedMovement(
    ctx: Awaited<ReturnType<typeof seedWarehouseContext>>,
    params: { type: InventoryMovementType; quantity: string; performedAt: string },
  ) {
    const em = getOrm('UTC').em.fork()
    const timestamp = new Date(params.performedAt)
    em.create(InventoryMovement, {
      tenantId: ctx.tenantId,
      organizationId: ctx.organizationId,
      warehouse: em.getReference(Warehouse, ctx.warehouseId),
      locationTo: em.getReference(WarehouseLocation, ctx.locationId),
      catalogVariantId: ctx.catalogVariantId,
      type: params.type,
      quantity: params.quantity,
      referenceType: 'manual',
      referenceId: randomUUID(),
      performedBy: ctx.userId,
      performedAt: timestamp,
      receivedAt: timestamp,
    })
    await em.flush()
  }

  async function seedLotWithStock(
    ctx: Awaited<ReturnType<typeof seedWarehouseContext>>,
    params: { lotNumber: string; expiresAt: string; quantityOnHand?: string },
  ) {
    const em = getOrm('UTC').em.fork()
    const lot = em.create(InventoryLot, {
      tenantId: ctx.tenantId,
      organizationId: ctx.organizationId,
      catalogVariantId: ctx.catalogVariantId,
      lotNumber: params.lotNumber,
      sku: 'SKU-TZ',
      status: 'available',
      expiresAt: new Date(params.expiresAt),
    })
    em.create(InventoryBalance, {
      tenantId: ctx.tenantId,
      organizationId: ctx.organizationId,
      warehouse: em.getReference(Warehouse, ctx.warehouseId),
      location: em.getReference(WarehouseLocation, ctx.locationId),
      lot,
      catalogVariantId: ctx.catalogVariantId,
      quantityOnHand: params.quantityOnHand ?? '10',
      quantityReserved: '0',
      quantityAllocated: '0',
    })
    await em.flush()
  }

  async function seedReservation(
    ctx: Awaited<ReturnType<typeof seedWarehouseContext>>,
    params: { createdAt: string },
  ) {
    const em = getOrm('UTC').em.fork()
    const reservation = em.create(InventoryReservation, {
      tenantId: ctx.tenantId,
      organizationId: ctx.organizationId,
      warehouse: em.getReference(Warehouse, ctx.warehouseId),
      catalogVariantId: ctx.catalogVariantId,
      quantity: '1',
      sourceType: 'order',
      sourceId: randomUUID(),
      status: 'active',
    })
    await em.flush()
    await em.execute('update wms_inventory_reservations set created_at = ? where id = ?', [
      new Date(params.createdAt),
      reservation.id,
    ])
  }

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16-alpine')
      .withEnvironment({
        POSTGRES_DB: DATABASE_NAME,
        POSTGRES_USER: DATABASE_USER,
        POSTGRES_PASSWORD: DATABASE_PASSWORD,
      })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .start()

    const host = postgres.getHost()
    const port = postgres.getMappedPort(5432)

    const utcOrm = await initOrmForTimezone(host, port, 'UTC')
    await utcOrm.schema.create()
    await utcOrm.em.getConnection().execute(`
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
    ormsByTz.set('UTC', utcOrm)

    for (const tz of TEST_TIMEZONES) {
      if (tz === 'UTC') continue
      ormsByTz.set(tz, await initOrmForTimezone(host, port, tz))
    }
  }, 120_000)

  afterAll(async () => {
    for (const orm of ormsByTz.values()) {
      await orm.close(true)
    }
    ormsByTz.clear()
    await postgres?.stop()
  }, 30_000)

  it('produces identical monthly trends and movement daily sparklines across UTC, Europe/Warsaw, and America/Los_Angeles', async () => {
    const ctx = await seedWarehouseContext()
    const now = new Date('2026-12-14T12:00:00.000Z')
    const scope = {
      organizationId: ctx.organizationId,
      tenantId: ctx.tenantId,
      warehouseId: ctx.warehouseId,
    }

    // Monthly boundary and mid-month movements across Jul–Dec 2026:
    // - 2026-07-01T00:15:00Z is Jun 30 in America/Los_Angeles (drops out of 6m window if session-TZ truncated)
    // - 2026-08-31T23:30:00Z is Sep 1 in Europe/Warsaw
    // - 2026-09-01T00:30:00Z is Aug 31 in America/Los_Angeles
    // - 2026-10-31T23:30:00Z is Nov 1 in Europe/Warsaw
    // - 2026-12-14T00:15:00Z / 2026-12-13T23:30:00Z test both monthly and daily sparkline edges
    const movements: Array<{ type: InventoryMovementType; quantity: string; performedAt: string }> = [
      { type: 'receipt', quantity: '5', performedAt: '2026-07-01T00:15:00.000Z' },
      { type: 'return_receive', quantity: '2', performedAt: '2026-07-20T12:00:00.000Z' },
      { type: 'pick', quantity: '1', performedAt: '2026-08-31T23:30:00.000Z' },
      { type: 'pack', quantity: '1', performedAt: '2026-09-01T00:30:00.000Z' },
      { type: 'receipt', quantity: '3', performedAt: '2026-10-15T10:00:00.000Z' },
      { type: 'receipt', quantity: '4', performedAt: '2026-10-31T23:30:00.000Z' },
      { type: 'pick', quantity: '2', performedAt: '2026-10-31T23:45:00.000Z' },
      // Daily sparkline window for now=2026-12-14 is Dec 08..Dec 14:
      { type: 'receipt', quantity: '1', performedAt: '2026-12-08T00:15:00.000Z' },
      { type: 'adjust', quantity: '-2', performedAt: '2026-12-10T23:30:00.000Z' },
      { type: 'adjust', quantity: '-1', performedAt: '2026-12-13T00:10:00.000Z' },
      { type: 'pick', quantity: '1', performedAt: '2026-12-13T23:30:00.000Z' },
      { type: 'pack', quantity: '1', performedAt: '2026-12-14T00:15:00.000Z' },
      { type: 'receipt', quantity: '2', performedAt: '2026-12-14T11:30:00.000Z' },
    ]
    for (const movement of movements) {
      await seedMovement(ctx, movement)
    }

    const utcPayload = await loadAt('UTC', scope, now)
    const warsawPayload = await loadAt('Europe/Warsaw', scope, now)
    const laPayload = await loadAt('America/Los_Angeles', scope, now)

    expect(utcPayload.monthlyTrends).toEqual([
      { month: 'Jul', monthStart: '2026-07-01T00:00:00.000Z', receive: 2, allocate: 0 },
      { month: 'Aug', monthStart: '2026-08-01T00:00:00.000Z', receive: 0, allocate: 1 },
      { month: 'Sep', monthStart: '2026-09-01T00:00:00.000Z', receive: 0, allocate: 1 },
      { month: 'Oct', monthStart: '2026-10-01T00:00:00.000Z', receive: 2, allocate: 1 },
      { month: 'Nov', monthStart: '2026-11-01T00:00:00.000Z', receive: 0, allocate: 0 },
      { month: 'Dec', monthStart: '2026-12-01T00:00:00.000Z', receive: 2, allocate: 2 },
    ])
    expect(warsawPayload.monthlyTrends).toEqual(utcPayload.monthlyTrends)
    expect(laPayload.monthlyTrends).toEqual(utcPayload.monthlyTrends)

    const kpiById = (payload: OperationalDashboardPayload, id: string) =>
      payload.kpis.find((kpi) => kpi.id === id)

    // Dec 08..Dec 14 counts:
    // Dec 08: 1 (receipt)
    // Dec 09: 0
    // Dec 10: 1 (adjust -2)
    // Dec 11: 0
    // Dec 12: 0
    // Dec 13: 2 (adjust -1, pick)
    // Dec 14: 2 (pack, receipt)
    expect(kpiById(utcPayload, 'todaysMoves')).toEqual({
      id: 'todaysMoves',
      count: 2,
      deltaSinceYesterday: 0,
      sparkline: [1, 0, 1, 0, 0, 2, 2],
    })
    expect(kpiById(utcPayload, 'lowStock')?.sparkline).toEqual([0, 0, 1, 0, 0, 1, 0])
    expect(kpiById(utcPayload, 'reorderCritical')?.sparkline).toEqual([0, 0, 1, 0, 0, 1, 0])

    expect(warsawPayload.kpis).toEqual(utcPayload.kpis)
    expect(laPayload.kpis).toEqual(utcPayload.kpis)
  }, CASE_TIMEOUT_MS)

  it('produces identical daily sparklines across DST fall-back and spring-forward weeks in non-UTC sessions', async () => {
    const ctx = await seedWarehouseContext()
    const scope = {
      organizationId: ctx.organizationId,
      tenantId: ctx.tenantId,
      warehouseId: ctx.warehouseId,
    }

    // Europe/Warsaw falls back on 2026-10-25 (03:00+02 -> 02:00+01) and springs forward on 2026-03-29.
    // America/Los_Angeles falls back on 2026-11-01 and springs forward on 2026-03-08.
    await seedLotWithStock(ctx, { lotNumber: 'LOT-FALLBACK-EXP', expiresAt: '2026-11-27T00:00:00.000Z' })
    await seedLotWithStock(ctx, { lotNumber: 'LOT-FALLBACK-PAST', expiresAt: '2026-10-26T00:30:00.000Z' })
    await seedReservation(ctx, { createdAt: '2026-10-21T00:00:00.000Z' })

    await seedLotWithStock(ctx, { lotNumber: 'LOT-SPRING-EXP', expiresAt: '2026-05-01T00:00:00.000Z' })
    await seedLotWithStock(ctx, { lotNumber: 'LOT-SPRING-PAST', expiresAt: '2026-03-30T00:30:00.000Z' })
    await seedReservation(ctx, { createdAt: '2026-03-25T00:00:00.000Z' })

    const dstDates = [
      new Date('2026-10-28T12:00:00.000Z'), // crosses Europe/Warsaw fall-back (Oct 25)
      new Date('2026-04-01T12:00:00.000Z'), // crosses Europe/Warsaw spring-forward (Mar 29)
      new Date('2026-11-04T12:00:00.000Z'), // crosses America/Los_Angeles fall-back (Nov 1)
      new Date('2026-03-11T12:00:00.000Z'), // crosses America/Los_Angeles spring-forward (Mar 8)
    ]

    for (const now of dstDates) {
      const utcPayload = await loadAt('UTC', scope, now)
      const warsawPayload = await loadAt('Europe/Warsaw', scope, now)
      const laPayload = await loadAt('America/Los_Angeles', scope, now)

      expect(warsawPayload.kpis).toEqual(utcPayload.kpis)
      expect(laPayload.kpis).toEqual(utcPayload.kpis)
    }
  }, CASE_TIMEOUT_MS)
<<<<<<< HEAD
=======

  it('matches pure helpers identically for low stock, expiry cards, and aging reservations in org-wide and warehouse scopes without hydrating full tables', async () => {
    const em = getOrm('UTC').em.fork()
    const tenantId = randomUUID()
    const organizationId = randomUUID()
    const otherTenantId = randomUUID()
    const otherOrganizationId = randomUUID()
    const now = new Date('2026-06-10T12:00:00.000Z')
    const todayStart = startOfUtcDay(now)
    const expiringCutoff = addUtcDays(todayStart, 30)
    const agingCutoff = addUtcDays(todayStart, -7)

    const warehouseA = em.create(Warehouse, {
      tenantId,
      organizationId,
      name: 'Warehouse A',
      code: `WHA-${randomUUID().slice(0, 6)}`,
      isActive: true,
    })
    const warehouseB = em.create(Warehouse, {
      tenantId,
      organizationId,
      name: 'Warehouse B',
      code: `WHB-${randomUUID().slice(0, 6)}`,
      isActive: true,
    })
    const otherTenantWh = em.create(Warehouse, {
      tenantId: otherTenantId,
      organizationId: otherOrganizationId,
      name: 'Other Tenant WH',
      code: `WHO-${randomUUID().slice(0, 6)}`,
      isActive: true,
    })

    const binA1 = em.create(WarehouseLocation, {
      tenantId,
      organizationId,
      warehouse: warehouseA,
      code: 'A-BIN-1',
      type: 'bin',
    })
    const binA2 = em.create(WarehouseLocation, {
      tenantId,
      organizationId,
      warehouse: warehouseA,
      code: 'A-BIN-2',
      type: 'bin',
    })
    const dockA = em.create(WarehouseLocation, {
      tenantId,
      organizationId,
      warehouse: warehouseA,
      code: 'A-DOCK',
      type: 'dock',
    })
    const stagingA = em.create(WarehouseLocation, {
      tenantId,
      organizationId,
      warehouse: warehouseA,
      code: 'A-STAGE',
      type: 'staging',
    })
    const binB = em.create(WarehouseLocation, {
      tenantId,
      organizationId,
      warehouse: warehouseB,
      code: 'B-BIN-1',
      type: 'bin',
    })
    const otherBin = em.create(WarehouseLocation, {
      tenantId: otherTenantId,
      organizationId: otherOrganizationId,
      warehouse: otherTenantWh,
      code: 'O-BIN-1',
      type: 'bin',
    })

    // Variants & products for low-stock parity:
    const productFallback = randomUUID()
    const variantFallbackActive = randomUUID()
    const variantFallbackInactive = randomUUID()
    const variantFallbackDeleted = randomUUID()
    const variantFallbackOverriddenZero = randomUUID()
    const variantDirectLow = randomUUID()
    const variantDirectDockOnly = randomUUID()
    const variantDirectSafetyAboveReorder = randomUUID()
    const variantDirectZeroReorderPositiveSafety = randomUUID()

    await em.flush()
    await em.getConnection().execute(
      `insert into catalog_product_variants (id, organization_id, tenant_id, product_id, sku, is_active, deleted_at)
       values
         (?, ?, ?, ?, 'SKU-FB-ACT', true, null),
         (?, ?, ?, ?, 'SKU-FB-INACT', false, null),
         (?, ?, ?, ?, 'SKU-FB-DEL', true, now()),
         (?, ?, ?, ?, 'SKU-FB-OVR', true, null)`,
      [
        variantFallbackActive, organizationId, tenantId, productFallback,
        variantFallbackInactive, organizationId, tenantId, productFallback,
        variantFallbackDeleted, organizationId, tenantId, productFallback,
        variantFallbackOverriddenZero, organizationId, tenantId, productFallback,
      ],
    )

    // Profiles:
    em.create(ProductInventoryProfile, {
      tenantId,
      organizationId,
      catalogProductId: productFallback,
      catalogVariantId: null,
      defaultUom: 'ea',
      defaultStrategy: 'fifo',
      reorderPoint: '10',
      safetyStock: '5',
    })
    // Variant-level override with 0/0 must suppress the product-level fallback:
    em.create(ProductInventoryProfile, {
      tenantId,
      organizationId,
      catalogProductId: productFallback,
      catalogVariantId: variantFallbackOverriddenZero,
      defaultUom: 'ea',
      defaultStrategy: 'fifo',
      reorderPoint: '0',
      safetyStock: '0',
    })
    em.create(ProductInventoryProfile, {
      tenantId,
      organizationId,
      catalogProductId: randomUUID(),
      catalogVariantId: variantDirectLow,
      defaultUom: 'ea',
      defaultStrategy: 'fifo',
      reorderPoint: '5',
      safetyStock: '2',
    })
    em.create(ProductInventoryProfile, {
      tenantId,
      organizationId,
      catalogProductId: randomUUID(),
      catalogVariantId: variantDirectDockOnly,
      defaultUom: 'ea',
      defaultStrategy: 'fifo',
      reorderPoint: '5',
      safetyStock: '1',
    })
    em.create(ProductInventoryProfile, {
      tenantId,
      organizationId,
      catalogProductId: randomUUID(),
      catalogVariantId: variantDirectSafetyAboveReorder,
      defaultUom: 'ea',
      defaultStrategy: 'fifo',
      reorderPoint: '2',
      safetyStock: '5',
    })
    em.create(ProductInventoryProfile, {
      tenantId,
      organizationId,
      catalogProductId: randomUUID(),
      catalogVariantId: variantDirectZeroReorderPositiveSafety,
      defaultUom: 'ea',
      defaultStrategy: 'fifo',
      reorderPoint: '0',
      safetyStock: '4',
    })

    // Balances for low stock:
    // variantFallbackActive: WH-A bin=2 + dock=30 + staging=20 => available=2 (low + critical); WH-B bin=8 => available=8 (low, not critical)
    em.create(InventoryBalance, {
      tenantId, organizationId, warehouse: warehouseA, location: binA1,
      catalogVariantId: variantFallbackActive, quantityOnHand: '2', quantityReserved: '0', quantityAllocated: '0',
    })
    em.create(InventoryBalance, {
      tenantId, organizationId, warehouse: warehouseA, location: dockA,
      catalogVariantId: variantFallbackActive, quantityOnHand: '30', quantityReserved: '0', quantityAllocated: '0',
    })
    em.create(InventoryBalance, {
      tenantId, organizationId, warehouse: warehouseA, location: stagingA,
      catalogVariantId: variantFallbackActive, quantityOnHand: '20', quantityReserved: '0', quantityAllocated: '0',
    })
    em.create(InventoryBalance, {
      tenantId, organizationId, warehouse: warehouseB, location: binB,
      catalogVariantId: variantFallbackActive, quantityOnHand: '8', quantityReserved: '0', quantityAllocated: '0',
    })
    // Inactive / deleted / overridden-to-zero variants must NOT count:
    em.create(InventoryBalance, {
      tenantId, organizationId, warehouse: warehouseA, location: binA1,
      catalogVariantId: variantFallbackInactive, quantityOnHand: '1', quantityReserved: '0', quantityAllocated: '0',
    })
    em.create(InventoryBalance, {
      tenantId, organizationId, warehouse: warehouseA, location: binA1,
      catalogVariantId: variantFallbackDeleted, quantityOnHand: '1', quantityReserved: '0', quantityAllocated: '0',
    })
    em.create(InventoryBalance, {
      tenantId, organizationId, warehouse: warehouseA, location: binA1,
      catalogVariantId: variantFallbackOverriddenZero, quantityOnHand: '0', quantityReserved: '0', quantityAllocated: '0',
    })
    // Direct variant low stock in WH-A (available = 5 - 2 - 2 = 1 => low + critical), healthy in WH-B (available = 12):
    em.create(InventoryBalance, {
      tenantId, organizationId, warehouse: warehouseA, location: binA1,
      catalogVariantId: variantDirectLow, quantityOnHand: '5', quantityReserved: '2', quantityAllocated: '2',
    })
    em.create(InventoryBalance, {
      tenantId, organizationId, warehouse: warehouseB, location: binB,
      catalogVariantId: variantDirectLow, quantityOnHand: '12', quantityReserved: '0', quantityAllocated: '0',
    })
    // Dock-only variant in WH-A => available = 0 => low + critical:
    em.create(InventoryBalance, {
      tenantId, organizationId, warehouse: warehouseA, location: dockA,
      catalogVariantId: variantDirectDockOnly, quantityOnHand: '50', quantityReserved: '0', quantityAllocated: '0',
    })
    // Safety stock above reorder point (reorder=2, safety=5): WH-A avail=3 => critical only; WH-B avail=6 => neither
    em.create(InventoryBalance, {
      tenantId, organizationId, warehouse: warehouseA, location: binA1,
      catalogVariantId: variantDirectSafetyAboveReorder, quantityOnHand: '3', quantityReserved: '0', quantityAllocated: '0',
    })
    em.create(InventoryBalance, {
      tenantId, organizationId, warehouse: warehouseB, location: binB,
      catalogVariantId: variantDirectSafetyAboveReorder, quantityOnHand: '6', quantityReserved: '0', quantityAllocated: '0',
    })
    // Reorder=0, safety=4: WH-A avail=0 => both low & critical; WH-B avail=2 => critical only
    em.create(InventoryBalance, {
      tenantId, organizationId, warehouse: warehouseA, location: binA1,
      catalogVariantId: variantDirectZeroReorderPositiveSafety, quantityOnHand: '0', quantityReserved: '0', quantityAllocated: '0',
    })
    em.create(InventoryBalance, {
      tenantId, organizationId, warehouse: warehouseB, location: binB,
      catalogVariantId: variantDirectZeroReorderPositiveSafety, quantityOnHand: '2', quantityReserved: '0', quantityAllocated: '0',
    })
    // Cross-tenant noise:
    em.create(ProductInventoryProfile, {
      tenantId: otherTenantId,
      organizationId: otherOrganizationId,
      catalogProductId: randomUUID(),
      catalogVariantId: variantDirectLow,
      defaultUom: 'ea',
      defaultStrategy: 'fifo',
      reorderPoint: '999',
      safetyStock: '999',
    })
    em.create(InventoryBalance, {
      tenantId: otherTenantId, organizationId: otherOrganizationId, warehouse: otherTenantWh, location: otherBin,
      catalogVariantId: variantDirectLow, quantityOnHand: '0', quantityReserved: '0', quantityAllocated: '0',
    })

    // Expiry lots: >5 expiringSoon with tie-breaking + multi-bin negative balance clamping + pastDue + excluded statuses
    const sameExpiryDate = new Date('2026-06-15T00:00:00.000Z')
    const soonLots: InventoryLot[] = []
    for (let i = 0; i < 6; i += 1) {
      const lot = em.create(InventoryLot, {
        tenantId,
        organizationId,
        catalogVariantId: variantDirectLow,
        lotNumber: `LOT-SOON-${i}`,
        sku: 'SKU-EXP',
        status: 'available',
        expiresAt: i < 3 ? sameExpiryDate : new Date(`2026-06-${16 + i}T00:00:00.000Z`),
      })
      soonLots.push(lot)
      em.create(InventoryBalance, {
        tenantId, organizationId, warehouse: warehouseA, location: binA1, lot,
        catalogVariantId: variantDirectLow, quantityOnHand: String(i + 2), quantityReserved: '1', quantityAllocated: '0',
      })
    }
    // Add an over-reserved bin (avail = -1, must be ignored via greatest(0, ...)) + second warehouse stock on soonLots[0]:
    em.create(InventoryBalance, {
      tenantId, organizationId, warehouse: warehouseA, location: binA2, lot: soonLots[0],
      catalogVariantId: variantDirectLow, quantityOnHand: '2', quantityReserved: '3', quantityAllocated: '0',
    })
    em.create(InventoryBalance, {
      tenantId, organizationId, warehouse: warehouseB, location: binB, lot: soonLots[0],
      catalogVariantId: variantDirectLow, quantityOnHand: '6', quantityReserved: '0', quantityAllocated: '0',
    })
    // Boundary lot at exact expiringCutoff + lot 1s past cutoff (excluded) + hold/deleted/zero-stock lots (excluded):
    const boundaryLot = em.create(InventoryLot, {
      tenantId, organizationId, catalogVariantId: variantDirectLow,
      lotNumber: 'LOT-BOUNDARY', sku: 'SKU-EXP', status: 'available', expiresAt: expiringCutoff,
    })
    em.create(InventoryBalance, {
      tenantId, organizationId, warehouse: warehouseB, location: binB, lot: boundaryLot,
      catalogVariantId: variantDirectLow, quantityOnHand: '3', quantityReserved: '0', quantityAllocated: '0',
    })
    const pastWindowLot = em.create(InventoryLot, {
      tenantId, organizationId, catalogVariantId: variantDirectLow,
      lotNumber: 'LOT-AFTER-WINDOW', sku: 'SKU-EXP', status: 'available',
      expiresAt: new Date(expiringCutoff.getTime() + 1000),
    })
    em.create(InventoryBalance, {
      tenantId, organizationId, warehouse: warehouseA, location: binA1, lot: pastWindowLot,
      catalogVariantId: variantDirectLow, quantityOnHand: '10', quantityReserved: '0', quantityAllocated: '0',
    })
    const holdLot = em.create(InventoryLot, {
      tenantId, organizationId, catalogVariantId: variantDirectLow,
      lotNumber: 'LOT-HOLD', sku: 'SKU-EXP', status: 'hold', expiresAt: todayStart,
    })
    em.create(InventoryBalance, {
      tenantId, organizationId, warehouse: warehouseA, location: binA1, lot: holdLot,
      catalogVariantId: variantDirectLow, quantityOnHand: '10', quantityReserved: '0', quantityAllocated: '0',
    })
    const zeroStockLot = em.create(InventoryLot, {
      tenantId, organizationId, catalogVariantId: variantDirectLow,
      lotNumber: 'LOT-ZERO', sku: 'SKU-EXP', status: 'available', expiresAt: todayStart,
    })
    em.create(InventoryBalance, {
      tenantId, organizationId, warehouse: warehouseA, location: binA1, lot: zeroStockLot,
      catalogVariantId: variantDirectLow, quantityOnHand: '5', quantityReserved: '5', quantityAllocated: '0',
    })
    // Past-due lots (6 total across WH-A and WH-B):
    for (let i = 0; i < 6; i += 1) {
      const lot = em.create(InventoryLot, {
        tenantId,
        organizationId,
        catalogVariantId: variantDirectLow,
        lotNumber: `LOT-PAST-${i}`,
        sku: 'SKU-PAST',
        status: 'available',
        expiresAt: i < 2 ? new Date('2026-05-10T00:00:00.000Z') : new Date(`2026-05-${11 + i}T00:00:00.000Z`),
      })
      em.create(InventoryBalance, {
        tenantId,
        organizationId,
        warehouse: i % 2 === 0 ? warehouseA : warehouseB,
        location: i % 2 === 0 ? binA1 : binB,
        lot,
        catalogVariantId: variantDirectLow,
        quantityOnHand: String(i + 1),
        quantityReserved: '0',
        quantityAllocated: '0',
      })
    }

    // Reservations (aging vs fresh vs released vs cross-tenant):
    const resAgingA1 = em.create(InventoryReservation, {
      tenantId, organizationId, warehouse: warehouseA, catalogVariantId: variantDirectLow,
      quantity: '1', sourceType: 'order', sourceId: randomUUID(), status: 'active',
    })
    const resAgingA2 = em.create(InventoryReservation, {
      tenantId, organizationId, warehouse: warehouseA, catalogVariantId: variantDirectLow,
      quantity: '1', sourceType: 'order', sourceId: randomUUID(), status: 'active',
    })
    const resAgingB = em.create(InventoryReservation, {
      tenantId, organizationId, warehouse: warehouseB, catalogVariantId: variantDirectLow,
      quantity: '1', sourceType: 'order', sourceId: randomUUID(), status: 'active',
    })
    const resFreshA = em.create(InventoryReservation, {
      tenantId, organizationId, warehouse: warehouseA, catalogVariantId: variantDirectLow,
      quantity: '1', sourceType: 'order', sourceId: randomUUID(), status: 'active',
    })
    const resReleasedAgingA = em.create(InventoryReservation, {
      tenantId, organizationId, warehouse: warehouseA, catalogVariantId: variantDirectLow,
      quantity: '1', sourceType: 'order', sourceId: randomUUID(), status: 'released',
    })
    const resOtherTenant = em.create(InventoryReservation, {
      tenantId: otherTenantId, organizationId: otherOrganizationId, warehouse: otherTenantWh,
      catalogVariantId: variantDirectLow, quantity: '1', sourceType: 'order', sourceId: randomUUID(), status: 'active',
    })
    await em.flush()

    await em.execute('update wms_inventory_reservations set created_at = ? where id in (?, ?, ?)', [
      new Date(agingCutoff.getTime() - 24 * 60 * 60 * 1000),
      resAgingA1.id,
      resAgingB.id,
      resReleasedAgingA.id,
    ])
    await em.execute('update wms_inventory_reservations set created_at = ? where id = ?', [
      agingCutoff,
      resAgingA2.id,
    ])
    await em.execute('update wms_inventory_reservations set created_at = ? where id = ?', [
      new Date(agingCutoff.getTime() + 1000),
      resFreshA.id,
    ])
    await em.execute('update wms_inventory_reservations set created_at = ? where id = ?', [
      new Date(agingCutoff.getTime() - 48 * 60 * 60 * 1000),
      resOtherTenant.id,
    ])

    // Compute ground truth via pure helpers for each scope (org-wide, WH-A, WH-B):
    const findWithDecryptionMock = jest.mocked(findWithDecryption)
    const scopes: Array<{ organizationId: string; tenantId: string; warehouseId?: string | null }> = [
      { organizationId, tenantId, warehouseId: null },
      { organizationId, tenantId, warehouseId: warehouseA.id },
      { organizationId, tenantId, warehouseId: warehouseB.id },
    ]

    for (const scope of scopes) {
      const checkEm = getOrm('UTC').em.fork()
      const baseWhere = { organizationId, tenantId, deletedAt: null }
      const whWhere = scope.warehouseId ? { warehouse: scope.warehouseId } : {}
      const profiles = await checkEm.find(ProductInventoryProfile, baseWhere)
      const balances = await checkEm.find(
        InventoryBalance,
        { ...baseWhere, ...whWhere },
        { populate: ['warehouse', 'location', 'lot'] },
      )
      const activeVariants = await checkEm.getConnection().execute<Array<{ id: string; product_id: string }>>(
        `select id, product_id from catalog_product_variants
         where organization_id = ? and tenant_id = ? and is_active = true and deleted_at is null`,
        [organizationId, tenantId],
      )
      const variantIdsByProduct = new Map<string, string[]>()
      for (const row of activeVariants) {
        const list = variantIdsByProduct.get(row.product_id) ?? []
        list.push(row.id)
        variantIdsByProduct.set(row.product_id, list)
      }

      const expectedLowStock = await withFrozenClock(now, () =>
        computeLowStockCounts(profiles, balances, scope.warehouseId, variantIdsByProduct),
      )

      const lotsById = new Map<string, InventoryLot>()
      for (const balance of balances) {
        if (balance.lot && balance.lot.organizationId === organizationId && balance.lot.tenantId === tenantId) {
          lotsById.set(balance.lot.id, balance.lot)
        }
      }
      const eligibleLots = Array.from(lotsById.values())
        .filter((lot) => !lot.deletedAt && lot.status === 'available' && lot.expiresAt)
        .sort((left, right) => {
          const diff = left.expiresAt!.getTime() - right.expiresAt!.getTime()
          if (diff !== 0) return diff
          return left.id < right.id ? -1 : left.id > right.id ? 1 : 0
        })
      const expectedExpiringSoonLots = eligibleLots.filter(
        (lot) => lot.expiresAt!.getTime() >= todayStart.getTime() && lot.expiresAt!.getTime() <= expiringCutoff.getTime(),
      )
      const expectedPastDueLots = eligibleLots.filter(
        (lot) => lot.expiresAt!.getTime() < todayStart.getTime(),
      )
      const expectedExpiryRows = buildExpiryLotRows(
        expectedExpiringSoonLots,
        expectedPastDueLots,
        balances,
        scope.warehouseId,
      )
      const expectedAgingReservations = await checkEm.count(InventoryReservation, {
        ...baseWhere,
        ...whWhere,
        status: 'active',
        createdAt: { $lte: agingCutoff },
      })

      findWithDecryptionMock.mockClear()
      const payload = await loadAt('UTC', scope, now)

      const kpiCount = (id: string) => payload.kpis.find((kpi) => kpi.id === id)?.count
      expect(kpiCount('lowStock')).toBe(expectedLowStock.lowStockCount)
      expect(kpiCount('reorderCritical')).toBe(expectedLowStock.reorderCriticalCount)
      expect(kpiCount('agingReservations')).toBe(expectedAgingReservations)
      expect(payload.expiryLots).toEqual(expectedExpiryRows)

      const hydratedEntities = findWithDecryptionMock.mock.calls.map((call) => call[1])
      expect(hydratedEntities).not.toContain(ProductInventoryProfile)
      expect(hydratedEntities).not.toContain(InventoryBalance)
      expect(hydratedEntities).not.toContain(InventoryReservation)
    }
  }, CASE_TIMEOUT_MS)
>>>>>>> 839a6eb8a5 (fix(wms): preserve stock counts, serial identity and sales order reservations (#14378) (#14380))
})
