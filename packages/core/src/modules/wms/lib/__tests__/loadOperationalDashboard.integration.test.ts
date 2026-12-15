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

  async function loadAt(
    timezone: string,
    scope: { organizationId: string; tenantId: string; warehouseId: string },
    now: Date,
  ): Promise<OperationalDashboardPayload> {
    jest.useFakeTimers({
      now,
      doNotFake: [...DO_NOT_FAKE_TIMERS],
    })
    try {
      return await loadOperationalDashboard(getOrm(timezone).em.fork(), scope)
    } finally {
      jest.useRealTimers()
    }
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
})
