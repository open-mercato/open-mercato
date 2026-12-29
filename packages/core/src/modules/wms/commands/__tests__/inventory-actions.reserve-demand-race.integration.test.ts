/** @jest-environment node */

import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { MikroORM } from '@mikro-orm/core'
import { PostgreSqlDriver, type EntityManager } from '@mikro-orm/postgresql'
import { asValue, createContainer } from 'awilix'
import type { StartedTestContainer } from 'testcontainers'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { CommandBus, type CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import {
  Asn,
  InventoryBalance,
  InventoryLot,
  InventoryMovement,
  InventoryReservation,
  ProductInventoryProfile,
  PutawayTask,
  ReceivingLine,
  Warehouse,
  WarehouseLocation,
  WarehouseZone,
} from '../../data/entities'
import { WmsReservationService } from '../../lib/wmsReservationService'
import { applyInventoryImport, validateInventoryImport } from '../../lib/inventoryImportService'
import { WMS_OPERATOR_FEATURES, WMS_SUPERVISOR_FEATURES } from '../../lib/roleFeatures'
import '../asn'
import '../configuration'
import '../inventory-actions'
import '../putaway'

jest.mock('@open-mercato/shared/lib/commands/helpers', () => ({
  emitCrudSideEffects: jest.fn(async () => undefined),
}))

jest.mock('../../events', () => ({
  emitWmsEvent: jest.fn(async () => undefined),
}))

jest.mock('../shared', () => ({
  ...jest.requireActual('../shared'),
  emitLowStockEventSafely: jest.fn(async () => undefined),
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

async function waitForLockWaiters(em: EntityManager, expected: number, advisory = true): Promise<number> {
  const deadline = Date.now() + 5000
  let waiters = 0
  while (Date.now() < deadline) {
    const rows = await em.execute<Array<{ count: number }>>(
      "select count(*)::int as count from pg_locks where (not ? or locktype = 'advisory') and not granted",
      [advisory],
    )
    waiters = rows[0]?.count ?? 0
    if (waiters === expected) break
    await delay(25)
  }
  return waiters
}

describeWithPostgres('wms inventory races against real PostgreSQL', () => {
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
        PutawayTask,
        Asn,
        ReceivingLine,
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

  async function stockFixture(serialized: boolean) {
    const em = orm.em.fork()
    const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
    const performedBy = randomUUID()
    const catalogVariantId = randomUUID()
    const catalogProductId = randomUUID()
    await em.execute(
      'insert into catalog_product_variants (id, organization_id, tenant_id, product_id) values (?, ?, ?, ?)',
      [catalogVariantId, scope.organizationId, scope.tenantId, catalogProductId],
    )
    if (serialized) {
      em.create(ProductInventoryProfile, {
        ...scope, catalogProductId, catalogVariantId, defaultUom: 'ea', defaultStrategy: 'fifo', trackSerial: true,
      })
    }
    const warehouse = em.create(Warehouse, { ...scope, name: 'Receiving', code: 'WH-R' })
    const source = em.create(WarehouseLocation, { ...scope, warehouse, code: 'STG', type: 'staging' })
    const target = em.create(WarehouseLocation, { ...scope, warehouse, code: 'A', type: 'bin' })
    await em.flush()
    const context = (features: readonly string[] = WMS_SUPERVISOR_FEATURES): CommandRuntimeContext => ({
      container: createContainer().register({
        em: asValue(orm.em.fork()),
        commandBus: asValue(new CommandBus()),
        dataEngine: asValue({
          createCommandTransactionScope: () => ({ dataEngine: {}, complete: async () => undefined }),
        }),
        queryEngine: asValue({ query: async () => ({ items: [{ id: catalogVariantId, sku: 'Serial' }] }) }),
        rbacService: asValue({
          userHasAllFeatures: async (_user: string, required: string[]) =>
            required.every((feature) => features.includes(feature)),
        }),
      }),
      auth: { sub: performedBy, tenantId: scope.tenantId, orgId: scope.organizationId },
      organizationScope: null,
      selectedOrganizationId: scope.organizationId,
      organizationIds: [scope.organizationId],
    })
    return { em, context, scope, performedBy, catalogVariantId, warehouse, source, target }
  }

  it('serializes competing receipts in different warehouses and preserves transfers, replays and reuse after depletion', async () => {
    const { em, context, scope, performedBy, catalogVariantId, warehouse, source, target } = await stockFixture(true)
    const other = em.create(Warehouse, { ...scope, name: 'Second', code: 'WH-S' })
    const otherBin = em.create(WarehouseLocation, { ...scope, warehouse: other, code: 'B', type: 'bin' })
    await em.flush()
    const serialNumber = 'SN-1'
    const stock = { catalogVariantId, serialNumber, quantity: 1 }
    const receipt = { ...scope, ...stock, performedBy, referenceType: 'manual' }
    const inputs = [
      { ...receipt, warehouseId: warehouse.id, locationId: source.id, referenceId: randomUUID() },
      { ...receipt, warehouseId: other.id, locationId: otherBin.id, referenceId: randomUUID() },
    ]
    const receive = commandRegistry.get('wms.inventory.receive')!
    const blocker = orm.em.fork()
    await blocker.begin()
    await blocker.execute(LOCK_SQL, [
      `wms:active-serial:${scope.organizationId}:${scope.tenantId}:${catalogVariantId}:${serialNumber}`,
    ])
    const completed = Promise.allSettled(inputs.map((input) => receive.execute(input, context())))
    let waiters = 0
    try {
      waiters = await waitForLockWaiters(em, 2)
    } finally {
      await blocker.rollback()
    }
    const outcomes = await completed
    expect(waiters).toBe(2)
    expect(outcomes.filter(({ status }) => status === 'fulfilled')).toHaveLength(1)
    expect(outcomes).toContainEqual(expect.objectContaining({
      status: 'rejected', reason: expect.objectContaining({ body: { error: 'duplicate_serial' } }),
    }))
    const winner = outcomes.findIndex(({ status }) => status === 'fulfilled')
    const accepted = inputs[winner]
    const rejected = inputs[1 - winner]
    const replay = await receive.execute(accepted, context())
    expect(outcomes[winner]).toEqual({ status: 'fulfilled', value: replay })
    const identity = { ...scope, catalogVariantId, serialNumber, deletedAt: null }
    expect(await em.count(InventoryMovement, identity)).toBe(1)
    expect(await em.count(InventoryBalance, identity)).toBe(1)

    const row = { ...stock, warehouseId: rejected.warehouseId, locationId: rejected.locationId }
    const preview = await validateInventoryImport(context(), { ...scope, rows: [{ ...row, quantity: '1' }] })
    expect(preview.rows[0].errors).toEqual(['duplicate_serial'])
    const imported = await applyInventoryImport(context(), {
      ...scope, importBatchId: randomUUID(), reason: 'Opening stock', performedBy, continueOnError: true,
      rows: [{ ...row, rowNumber: 1, delta: 1 }],
    })
    expect(imported.rows).toEqual([{ rowNumber: 1, status: 'failed', error: 'duplicate_serial' }])

    const destination = em.create(WarehouseLocation, {
      ...scope, warehouse: other, code: 'C', type: 'bin',
    })
    await em.flush()
    const toLocationId = winner === 0 ? target.id : destination.id
    const move = commandRegistry.get('wms.inventory.move')!
    const transfer = {
      ...accepted, fromLocationId: accepted.locationId, toLocationId, referenceId: randomUUID(), reason: 'Storage',
    }
    await expect(move.execute({ ...transfer, quantity: 0.5 }, context())).rejects.toMatchObject({
      body: { error: 'invalid_serial_quantity' },
    })
    const moved = await move.execute(transfer, context())
    expect(await move.execute(transfer, context())).toEqual(moved)
    expect(await receive.execute(accepted, context())).toEqual(replay)
    const active = { ...identity, quantityOnHand: { $gt: '0' } }
    expect(await em.count(InventoryBalance, active)).toBe(1)
    expect(await em.count(InventoryBalance, { ...active, location: toLocationId })).toBe(1)

    const count = commandRegistry.get('wms.inventory.cycleCount')!
    const counted = { ...accepted, locationId: toLocationId, referenceId: randomUUID(), reason: 'Depleted', countedQuantity: 0 }
    await expect(count.execute({ ...counted, countedQuantity: 0.5 }, context())).rejects.toMatchObject({
      body: { error: 'invalid_serial_quantity' },
    })
    const adjust = commandRegistry.get('wms.inventory.adjust')!
    await expect(adjust.execute({ ...counted, delta: -0.5 }, context())).rejects.toMatchObject({
      body: { error: 'invalid_serial_quantity' },
    })
    const depletion = await count.execute(counted, context())
    expect(await count.execute(counted, context())).toEqual(depletion)
    expect(await em.count(InventoryBalance, active)).toBe(0)
    await receive.execute(rejected, context())
    expect(await em.count(InventoryBalance, { ...active, location: rejected.locationId })).toBe(1)
    expect(await em.count(InventoryMovement, identity)).toBe(4)
  }, 30_000)

  it('shares serial identity between a multi-unit ASN batch and ordinary receipts without replaying stock', async () => {
    const { em, context, scope, performedBy, catalogVariantId, warehouse, source, target } = await stockFixture(true)
    const asn = em.create(Asn, { ...scope, warehouse, expectedAt: new Date(), status: 'in_transit' })
    const line = em.create(ReceivingLine, { ...scope, asn, catalogVariantId, expectedQty: '2' })
    await em.flush()
    const handler = commandRegistry.get('wms.asns.receive-line')!
    const input = {
      ...scope, performedBy, asnId: asn.id, lineId: line.id, idempotencyKey: randomUUID(),
      targetStagingLocationId: source.id, receivedQty: 2, targetReceivedQty: 2,
      qcStatus: 'passed', serialNumbers: ['SN-2', 'SN-1'],
    }
    await expect(handler.execute(input, context())).resolves.toMatchObject({ appliedQty: 2 })
    await expect(handler.execute(input, context())).resolves.toMatchObject({ appliedQty: 0, attemptReplayed: true })
    await expect(commandRegistry.get('wms.inventory.receive')!.execute({
      ...scope, performedBy, warehouseId: warehouse.id, locationId: target.id, catalogVariantId, quantity: 1,
      referenceType: 'manual', referenceId: randomUUID(), serialNumber: 'SN-2',
    }, context())).rejects.toMatchObject({ body: { error: 'duplicate_serial' } })
    const identity = { ...scope, warehouse, catalogVariantId }
    expect(await em.count(InventoryMovement, { ...identity, quantity: '1' })).toBe(2)
    expect(await em.count(InventoryBalance, { ...identity, quantityOnHand: '1', location: source })).toBe(2)
    expect(await em.count(PutawayTask, { ...identity, sourceLocationId: source.id, quantity: '1' })).toBe(2)
  })

  it.each([3, 4])('serializes a capacity edit to %i with partial putaway by the assigned operator', async (capacityUnits) => {
    const { em, context, scope, performedBy, catalogVariantId, warehouse, source, target } = await stockFixture(false)
    const identity = { ...scope, warehouse, catalogVariantId }
    em.create(InventoryBalance, { ...identity, location: source, quantityOnHand: '5' })
    const task = em.create(PutawayTask, {
      ...identity, sourceLocationId: source.id, quantity: '5', status: 'in_progress', assignedTo: performedBy,
    })
    await em.flush()
    const update = commandRegistry.get('wms.locations.update')!
    const complete = commandRegistry.get('wms.putaway-tasks.complete')!
    const input = { ...scope, id: task.id, performedBy, targetLocationId: target.id, confirmedQuantity: 4 }
    const finish = () => complete.execute(input, context(WMS_OPERATOR_FEATURES))
    const blocker = orm.em.fork()
    await blocker.begin()
    await blocker.execute('select id from wms_warehouses where id = ? for update', [warehouse.id])
    const updating = Promise.allSettled([update.execute({ ...scope, id: target.id, capacityUnits }, context())])
    let completing
    let waiters = 0
    try {
      await waitForLockWaiters(em, 1, false)
      completing = Promise.allSettled([finish()])
      waiters = await waitForLockWaiters(em, 2, false)
    } finally {
      await blocker.rollback()
    }
    const [edited, finished] = await Promise.all([updating, completing])
    expect(waiters).toBe(2)
    expect(edited[0]).toMatchObject({ status: 'fulfilled' })
    const residual = { ...identity, putawayKey: `wms:putaway-residual:${task.id}` }
    if (capacityUnits < input.confirmedQuantity) {
      expect(finished[0]).toMatchObject({ status: 'rejected', reason: { body: { error: 'location_capacity_exceeded' } } })
      expect(await em.count(InventoryMovement, identity)).toBe(0)
      expect(await em.count(PutawayTask, residual)).toBe(0)
      expect(await em.count(InventoryBalance, { ...identity, location: source, quantityOnHand: '5' })).toBe(1)
    } else {
      expect(finished[0]).toMatchObject({ status: 'fulfilled' })
      expect(finished[0]).toEqual({ status: 'fulfilled', value: await finish() })
      expect(await em.count(InventoryMovement, { ...identity, quantity: '4', type: 'putaway' })).toBe(1)
      expect(await em.count(InventoryBalance, { ...identity, location: target, quantityOnHand: '4' })).toBe(1)
      expect(await em.count(InventoryBalance, { ...identity, location: source, quantityOnHand: '1' })).toBe(1)
      expect(await em.count(PutawayTask, {
        ...residual, sourceLocationId: source.id, status: 'open', quantity: '1', assignedTo: performedBy,
      })).toBe(1)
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
