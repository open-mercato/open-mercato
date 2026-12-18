/** @jest-environment node */

import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { MikroORM } from '@mikro-orm/core'
import { PostgreSqlDriver, type EntityManager } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import {
  InventoryBalance,
  InventoryLot,
  InventoryMovement,
  InventoryReservation,
  ProductInventoryProfile,
  Warehouse,
  WarehouseLocation,
  WarehouseZone,
} from '../../data/entities'
import { WmsReservationService } from '../../lib/wmsReservationService'
import '../inventory-actions'

jest.mock('@open-mercato/shared/lib/commands/helpers', () => ({
  emitCrudSideEffects: jest.fn(async () => undefined),
}))

jest.mock('../../events', () => ({
  emitWmsEvent: jest.fn(async () => undefined),
}))

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

// Mirrors reservationDemandLockKey() in inventory-actions.ts — the test holds
// this exact key open to prove the two reserve calls actually serialize on it,
// rather than happening to land in the right order on their own.
const LOCK_SQL = 'select pg_advisory_xact_lock(hashtextextended(?, 0))'

function reservationDemandLockKey(
  scope: { organizationId: string },
  input: { sourceType: string; sourceId: string; catalogVariantId: string },
): string {
  return [
    'wms:inventory-reservation-demand',
    scope.organizationId.toLowerCase(),
    input.sourceType,
    input.sourceId.toLowerCase(),
    input.catalogVariantId.toLowerCase(),
  ].join(':')
}

async function waitForLockWaiters(em: EntityManager, expected: number): Promise<number> {
  const deadline = Date.now() + 5000
  let waiters = 0
  while (Date.now() < deadline) {
    const rows = await em.execute<Array<{ count: number }>>(
      "select count(*)::int as count from pg_locks where locktype = 'advisory' and not granted",
    )
    waiters = rows[0]?.count ?? 0
    if (waiters === expected) break
    await delay(25)
  }
  return waiters
}

describeWithPostgres('wms inventory reserve demand race against real PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM<PostgreSqlDriver, EntityManager<PostgreSqlDriver>>

  beforeAll(async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'no'
    const { GenericContainer, Wait } = await import('testcontainers')
    const password = randomUUID()
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({ POSTGRES_DB: 'wms_reservation_race_test', POSTGRES_PASSWORD: password })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()
    orm = await MikroORM.init({
      driver: PostgreSqlDriver,
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'wms_reservation_race_test',
      user: 'postgres',
      password,
      entities: [
        Warehouse,
        WarehouseZone,
        WarehouseLocation,
        InventoryLot,
        InventoryBalance,
        InventoryReservation,
        InventoryMovement,
        ProductInventoryProfile,
      ],
      pool: { min: 0, max: 8 },
    })
    await orm.schema.create()
    await orm.em.execute(`
      create table if not exists catalog_product_variants (
        id uuid primary key,
        product_id uuid,
        organization_id uuid not null,
        tenant_id uuid not null,
        deleted_at timestamptz null
      )
    `)
  }, 120_000)

  afterAll(async () => {
    try {
      await orm?.close(true)
    } finally {
      await postgres?.stop()
    }
  }, 30_000)

  it('caps total reserved quantity to the order demand when two warehouse top-ups race for the same order and variant', async () => {
    const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
    const orderId = randomUUID()
    const variantId = randomUUID()

    const em = orm.em.fork()
    await em.execute(
      'insert into catalog_product_variants (id, organization_id, tenant_id, deleted_at) values (?, ?, ?, null)',
      [variantId, scope.organizationId, scope.tenantId],
    )
    const warehouseA = em.create(Warehouse, { ...scope, name: 'Warehouse A', code: 'WH-A' })
    const warehouseB = em.create(Warehouse, { ...scope, name: 'Warehouse B', code: 'WH-B' })
    const locationA = em.create(WarehouseLocation, { ...scope, warehouse: warehouseA, code: 'BIN-A', type: 'bin' })
    const locationB = em.create(WarehouseLocation, { ...scope, warehouse: warehouseB, code: 'BIN-B', type: 'bin' })
    em.create(InventoryBalance, {
      ...scope,
      warehouse: warehouseA,
      location: locationA,
      catalogVariantId: variantId,
      quantityOnHand: '10',
    })
    em.create(InventoryBalance, {
      ...scope,
      warehouse: warehouseB,
      location: locationB,
      catalogVariantId: variantId,
      quantityOnHand: '10',
    })
    await em.flush()

    const command = commandRegistry.get('wms.inventory.reserve')
    if (!command) throw new Error('[internal] Reserve command is missing')
    const wmsReservationService = new WmsReservationService()
    // auth: null mirrors the trusted system dispatch the sales-order automation
    // uses (buildCommandContext in salesOrderInventoryAutomation.ts) — this is
    // the actual caller whose race the review flagged.
    const ctx: CommandRuntimeContext = {
      container: {
        resolve: (token: string) => {
          if (token === 'em') return orm.em
          if (token === 'wmsReservationService') return wmsReservationService
          throw new Error(`Unexpected resolve: ${token}`)
        },
      } as CommandRuntimeContext['container'],
      auth: null,
      organizationScope: null,
      selectedOrganizationId: scope.organizationId,
      organizationIds: [scope.organizationId],
    }

    const buildInput = (warehouseId: string) => ({
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      warehouseId,
      catalogVariantId: variantId,
      quantity: 5,
      requiredQuantity: 8,
      sourceType: 'order' as const,
      sourceId: orderId,
    })

    const blocker = orm.em.fork()
    await blocker.begin()
    await blocker.execute(LOCK_SQL, [
      reservationDemandLockKey(scope, { sourceType: 'order', sourceId: orderId, catalogVariantId: variantId }),
    ])

    const completed = Promise.allSettled([
      command.execute(buildInput(warehouseA.id), ctx),
      command.execute(buildInput(warehouseB.id), ctx),
    ])

    let waiters = 0
    try {
      waiters = await waitForLockWaiters(em, 2)
    } finally {
      await blocker.rollback()
    }

    const outcomes = await completed
    expect(waiters).toBe(2)
    expect(outcomes).toEqual([
      expect.objectContaining({ status: 'fulfilled' }),
      expect.objectContaining({ status: 'fulfilled' }),
    ])

    const reservations = await orm.em.fork().find(InventoryReservation, {
      organizationId: scope.organizationId,
      sourceType: 'order',
      sourceId: orderId,
      catalogVariantId: variantId,
      status: 'active',
    })
    const totalReserved = reservations.reduce((sum, row) => sum + Number(row.quantity), 0)
    // Without the advisory lock + demand recheck, both calls would each reserve
    // the full 5 units they independently computed (10 total) because they pick
    // different warehouses and therefore different idempotency keys.
    expect(totalReserved).toBe(8)
    expect(reservations).toHaveLength(2)
  }, 30_000)
})
