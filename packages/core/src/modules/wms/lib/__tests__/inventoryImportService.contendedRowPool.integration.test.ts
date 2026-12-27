/** @jest-environment node */

import { randomUUID } from 'node:crypto'
import { MikroORM } from '@mikro-orm/core'
import { PostgreSqlDriver, type EntityManager } from '@mikro-orm/postgresql'
import { SqlEntityManager } from '@mikro-orm/sql'
import { asValue, createContainer } from 'awilix'
import type { StartedTestContainer } from 'testcontainers'
import { CommandBus, type CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { registerCommandInterceptors } from '@open-mercato/shared/lib/commands/command-interceptor-store'
import type { TransactionOutcome } from '@open-mercato/shared/lib/commands/transaction-lifetime'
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
import { inventoryAdjustSchema, inventoryReceiveSchema, inventoryMoveSchema, type InventoryImportApplyRowInput } from '../../data/validators'
import { emitWmsEvent } from '../../events'
import { applyInventoryImport } from '../inventoryImportService'
import { applyInventoryReceiveInTransaction, applyInventoryMoveInTransaction } from '../../commands/inventory-actions'
import { verifyBalancesDetailed as verifyBalances, repairBalanceDrift } from '../inventoryReconciliation'
import { resolveLowStockVariantIds } from '../lowStockBalanceFilter'
import { computeLowStockCounts } from '../loadOperationalDashboard'
import { WmsReservationService } from '../wmsReservationService'

jest.mock('../../events', () => ({
  emitWmsEvent: jest.fn(async () => undefined),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (key: string, fallback?: string) => fallback ?? key,
  }),
}))

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip
const CONTENDERS = 3
const CASE_TIMEOUT_MS = 30_000
const TENANT = randomUUID()
const ORG = randomUUID()
const USER_ID = randomUUID()
const WAREHOUSE_ID = randomUUID()
const LOCATION_ID = randomUUID()

function createDeferred() {
  let resolve: () => void = () => undefined
  const promise = new Promise<void>((complete) => {
    resolve = complete
  })
  return { promise, resolve }
}

describeWithPostgres('inventory import with a constrained PostgreSQL pool', () => {
  let postgres: StartedTestContainer | null = null
  let orm: MikroORM<PostgreSqlDriver, EntityManager<PostgreSqlDriver>> | null = null
  const commandBus = new CommandBus()
  const publishCrudChanges = jest.fn()

  function entityManager(): EntityManager {
    if (!orm) throw new Error('[internal] ORM is not running')
    return orm.em.fork({ disableContextResolution: true })
  }

  async function createImportRow(rowNumber: number, quantity: number): Promise<InventoryImportApplyRowInput> {
    const catalogVariantId = randomUUID()
    await entityManager().execute(
      'insert into catalog_product_variants (id, organization_id, tenant_id, product_id) values (?, ?, ?, ?)',
      [catalogVariantId, ORG, TENANT, randomUUID()],
    )
    return { rowNumber, warehouseId: WAREHOUSE_ID, locationId: LOCATION_ID, catalogVariantId, quantity, delta: quantity }
  }

  function buildCtx(): CommandRuntimeContext {
    const container = createContainer().register({
      em: asValue(entityManager()),
      commandBus: asValue(commandBus),
      rbacService: asValue({ userHasAllFeatures: async () => true }),
      dataEngine: asValue({
        markOrmEntityChange: jest.fn(),
        flushOrmEntityChanges: async () => undefined,
        createCommandTransactionScope: (transactionalEm: EntityManager) => {
          const pending: unknown[] = []
          return {
            dataEngine: { markOrmEntityChange: (change: unknown) => pending.push(change) },
            async complete(outcome: TransactionOutcome) {
              if (outcome === 'committed') {
                await transactionalEm.execute('select 1')
                publishCrudChanges(pending)
              }
            },
          }
        },
      }),
    })
    return {
      container,
      auth: { sub: USER_ID, tenantId: TENANT, orgId: ORG },
      organizationScope: null,
      selectedOrganizationId: ORG,
      organizationIds: [ORG],
    }
  }

  function apply(importBatchId: string, rows: InventoryImportApplyRowInput[]) {
    return applyInventoryImport(buildCtx(), {
      organizationId: ORG,
      tenantId: TENANT,
      importBatchId,
      reason: 'Opening stock',
      mode: 'additive',
      performedBy: USER_ID,
      rows,
    })
  }

  async function onHand(catalogVariantId: string): Promise<number> {
    const balance = await entityManager().findOne(InventoryBalance, {
      location: LOCATION_ID,
      organizationId: ORG,
      tenantId: TENANT,
      catalogVariantId,
    })
    return Number(balance?.quantityOnHand ?? 0)
  }

  async function movementCount(importBatchId: string): Promise<number> {
    const [result] = await entityManager().execute<Array<{ count: number }>>(
      `select count(*)::int as count
       from wms_inventory_movements
       where organization_id = ? and tenant_id = ? and deleted_at is null
         and lower(metadata->>'importBatchId') = ?`,
      [ORG, TENANT, importBatchId.toLowerCase()],
    )
    return result.count
  }

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    class LoopbackPostgres extends GenericContainer {
      protected override async beforeContainerCreated(): Promise<void> {
        this.hostConfig.PortBindings = { '5432/tcp': [{ HostIp: '127.0.0.1', HostPort: '0' }] }
      }
    }
    const database = 'wms_import_row_pool_test'
    const username = 'wms_import_test'
    const password = randomUUID()
    postgres = await new LoopbackPostgres('postgres:16')
      .withEnvironment({ POSTGRES_DB: database, POSTGRES_USER: username, POSTGRES_PASSWORD: password })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()
    orm = await MikroORM.init<PostgreSqlDriver, EntityManager<PostgreSqlDriver>>({
      driver: PostgreSqlDriver,
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: database,
      user: username,
      password,
      entities: [Warehouse, WarehouseZone, WarehouseLocation, InventoryLot, InventoryBalance, InventoryMovement, InventoryReservation, ProductInventoryProfile],
      debug: false,
      pool: { min: 0, max: CONTENDERS },
      driverOptions: { connectionTimeoutMillis: 5000 },
    })
    await orm.schema.create()
    const em = entityManager()
    await em.execute(`
      create table catalog_product_variants (
        id uuid primary key,
        organization_id uuid not null,
        tenant_id uuid not null,
        product_id uuid not null,
        is_active boolean not null default true,
        deleted_at timestamptz
      )
    `)
    const warehouse = em.create(Warehouse, {
      id: WAREHOUSE_ID,
      organizationId: ORG,
      tenantId: TENANT,
      name: 'Import warehouse',
      code: 'WMS-IMPORT',
    })
    em.persist(warehouse)
    em.persist(em.create(WarehouseLocation, {
      id: LOCATION_ID,
      organizationId: ORG,
      tenantId: TENANT,
      warehouse,
      code: 'BIN-IMPORT',
      type: 'bin',
    }))
    await em.flush()
  }, 120_000)

  beforeEach(() => {
    jest.mocked(emitWmsEvent).mockClear()
    publishCrudChanges.mockClear()
  })

  afterEach(() => {
    registerCommandInterceptors([])
    jest.restoreAllMocks()
  })

  afterAll(async () => {
    try {
      await orm?.close(true)
    } finally {
      await postgres?.stop()
    }
  }, 30_000)

  const scope = { tenantId: TENANT, organizationId: ORG }

  function receive(row: InventoryImportApplyRowInput, referenceId = randomUUID() as string, receivedAt?: Date) {
    const input = inventoryReceiveSchema.parse({
      ...scope, ...row, performedBy: USER_ID, referenceType: 'manual', referenceId, receivedAt,
    })
    return entityManager().transactional((trx) => applyInventoryReceiveInTransaction(trx, buildCtx(), input))
  }

  async function createBin() {
    const em = entityManager()
    const location = em.create(WarehouseLocation, {
      ...scope, warehouse: em.getReference(Warehouse, WAREHOUSE_ID), type: 'bin', code: randomUUID(),
    })
    await em.flush()
    return location.id
  }

  function reconcile(importBatchId: string, rows: InventoryImportApplyRowInput[]) {
    return applyInventoryImport(buildCtx(), {
      ...scope, importBatchId, performedBy: USER_ID, mode: 'reconcile', rows, reason: 'Stocktake',
    })
  }

  it('rounds an additive CSV receipt once, preserves retry identity and keeps absolute counts strict', async () => {
    const row = await createImportRow(1, 1.00145)
    const batch = randomUUID()
    const original = await apply(batch, [row])
    expect(original.summary.applied).toBe(1)
    expect((await apply(batch, [row])).rows).toEqual(original.rows)
    await expect(onHand(row.catalogVariantId)).resolves.toBe(1.0015)
    await expect(movementCount(batch)).resolves.toBe(1)
    await expect(verifyBalances(entityManager(), scope, { catalogVariantId: row.catalogVariantId })).resolves.toEqual([])
    await expect(reconcile(randomUUID(), [row])).rejects.toMatchObject({ status: 400, body: { error: 'quantity_invalid' } })
  })

  it('serializes independent stocktakes, rejects stale deltas and replays revalidated counts', async () => {
    const row = await createImportRow(1, 5)
    await apply(randomUUID(), [row])
    const target = { ...row, quantity: 7, delta: 2 }
    const batches = [randomUUID(), randomUUID()]
    const bothReady = createDeferred()
    let arrivals = 0
    const original = SqlEntityManager.prototype.execute
    jest.spyOn(SqlEntityManager.prototype, 'execute').mockImplementation(async function (
      this: EntityManager, query: Parameters<typeof original>[0], ...args: unknown[]
    ) {
      const result = await (original as (...params: unknown[]) => Promise<unknown>).call(this, query, ...args)
      if (typeof query === 'string' && query.includes('pg_try_advisory_xact_lock')) {
        arrivals += 1
        if (arrivals === 2) bothReady.resolve()
        await bothReady.promise
      }
      return result
    } as never)
    const timeout = setTimeout(bothReady.resolve, 5000)
    try {
      const outcomes = await Promise.allSettled(batches.map((batch) => reconcile(batch, [target])))
      expect(arrivals).toBe(2)
      expect(outcomes.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
      const winner = outcomes.findIndex((result) => result.status === 'fulfilled')
      await expect(reconcile(batches[winner], [target])).rejects.toMatchObject({
        status: 400, body: { error: 'import_delta_tampering', expectedDelta: 0 },
      })
      const committed = await reconcile(batches[winner], [{ ...target, delta: 0 }])
      expect(committed.summary.applied).toBe(1)
      await expect(movementCount(batches[winner])).resolves.toBe(1)
      await expect(onHand(row.catalogVariantId)).resolves.toBe(7)
      await expect(reconcile(randomUUID(), [target, { ...target, rowNumber: 2 }].map((item) => ({ ...item, delta: 0 }))))
        .rejects.toMatchObject({ body: { error: 'duplicate_row' } })
    } finally {
      clearTimeout(timeout)
      bothReady.resolve()
    }
  }, CASE_TIMEOUT_MS)

  it('repairs from the current ledger and reports a missing row without recreating it', async () => {
    const row = await createImportRow(1, 10)
    await receive(row)
    const filter = { catalogVariantId: row.catalogVariantId }
    const reader = entityManager()
    await reader.nativeUpdate(InventoryBalance, { ...scope, ...filter }, { quantityOnHand: '9' })
    const stale = await verifyBalances(reader, scope, filter)
    expect(stale).toMatchObject([{ storedOnHand: 9, expectedOnHand: 10 }])
    await receive({ ...row, quantity: 3 })
    await expect(repairBalanceDrift(reader, scope, stale)).resolves.toBe(1)
    await expect(onHand(row.catalogVariantId)).resolves.toBe(13)
    await expect(verifyBalances(reader, scope, filter)).resolves.toEqual([])
    await reader.nativeUpdate(InventoryBalance, { ...scope, ...filter }, { deletedAt: new Date() })
    const missing = await verifyBalances(reader, scope, filter)
    expect(missing).toMatchObject([{ issue: 'missing_balance', balanceId: null, expectedOnHand: 13 }])
    await expect(repairBalanceDrift(reader, scope, missing)).resolves.toBe(0)
  })

  it('keeps a reservation acquired after verification and reports an orphaned hold', async () => {
    const row = await createImportRow(1, 5)
    await receive(row)
    const filter = { catalogVariantId: row.catalogVariantId }
    const reader = entityManager()
    await reader.nativeUpdate(InventoryBalance, { ...scope, ...filter }, { quantityOnHand: '6' })
    const stale = await verifyBalances(reader, scope, filter)
    await new WmsReservationService().reserveInTransaction(entityManager(), buildCtx(), {
      ...scope, ...filter, warehouseId: WAREHOUSE_ID, sourceType: 'manual', sourceId: randomUUID(), quantity: 3,
    })
    await expect(repairBalanceDrift(reader, scope, stale)).resolves.toBe(1)
    const current = await entityManager().findOneOrFail(InventoryBalance, { ...scope, ...filter })
    expect(Number(current.quantityOnHand)).toBe(5)
    expect(Number(current.quantityReserved)).toBe(3)
    await reader.nativeUpdate(InventoryBalance, { ...scope, ...filter }, { deletedAt: new Date() })
    await reader.nativeUpdate(InventoryMovement, { ...scope, ...filter }, { deletedAt: new Date() })
    await expect(verifyBalances(reader, scope, filter)).resolves.toMatchObject([
      { issue: 'missing_balance', balanceId: null, expectedOnHand: 0, expectedReserved: 3 },
    ])
  })

  it('normalizes blank serials and refuses to repair ambiguous legacy records', async () => {
    const row = await createImportRow(1, 2)
    await receive(row)
    await receive({ ...row, serialNumber: '', quantity: 3 })
    const em = entityManager()
    const filter = { catalogVariantId: row.catalogVariantId }
    await expect(onHand(row.catalogVariantId)).resolves.toBe(5)
    const balance = await em.findOneOrFail(InventoryBalance, { ...scope, ...filter })
    balance.quantityOnHand = '2'
    em.create(InventoryBalance, {
      ...scope, ...filter, warehouse: balance.warehouse, location: balance.location, quantityOnHand: '3', serialNumber: '',
    })
    await em.flush()
    const ambiguous = await verifyBalances(em, scope, filter)
    expect(ambiguous.map((item) => item.issue)).toEqual(['duplicate_balance', 'duplicate_balance'])
    await expect(repairBalanceDrift(em, scope, ambiguous)).resolves.toBe(0)
    await expect(receive(row)).rejects.toMatchObject({ status: 409, body: { error: 'duplicate_balance' } })
    await expect(reconcile(randomUUID(), [row])).rejects.toMatchObject({ status: 409, body: { error: 'duplicate_balance' } })
    expect(await em.count(InventoryMovement, { ...scope, ...filter })).toBe(2)
    const balances = await entityManager().find(InventoryBalance, { ...scope, ...filter })
    expect(balances.map((item) => Number(item.quantityOnHand)).sort((left, right) => left - right)).toEqual([2, 3])
  })

  it.each(['', '  '])('reuses a legacy blank serial (%j) for receipt replay and stocktakes', async (serialNumber) => {
    const row = await createImportRow(1, 2)
    const referenceId = randomUUID()
    const first = await receive(row, referenceId)
    const em = entityManager()
    const filter = { ...scope, catalogVariantId: row.catalogVariantId }
    const movement = await em.findOneOrFail(InventoryMovement, { ...filter, referenceId })
    await em.nativeUpdate(InventoryBalance, filter, { serialNumber })
    await em.nativeUpdate(InventoryMovement, { ...filter, referenceId }, {
      serialNumber,
      idempotencyKey: movement.idempotencyKey!.replace(referenceId, referenceId.toUpperCase()),
    })

    expect((await receive(row, referenceId)).movementId).toBe(first.movementId)
    expect(await em.count(InventoryMovement, filter)).toBe(1)
    expect(await em.count(InventoryBalance, filter)).toBe(1)
    await expect(onHand(row.catalogVariantId)).resolves.toBe(2)
    const stocktake = await reconcile(randomUUID(), [{ ...row, quantity: 3, delta: 1 }])
    expect(stocktake.summary.applied).toBe(1)
    expect(await em.count(InventoryBalance, filter)).toBe(1)
    await expect(onHand(row.catalogVariantId)).resolves.toBe(3)
    await expect(verifyBalances(entityManager(), scope, { catalogVariantId: row.catalogVariantId })).resolves.toEqual([])
  })

  it('replays a receipt across UUID spellings, including pre-normalization keys', async () => {
    const row = await createImportRow(1, 2)
    const referenceId = randomUUID()
    const first = await receive(row, referenceId.toUpperCase())
    const upperCaseRow = {
      ...row,
      warehouseId: row.warehouseId.toUpperCase(),
      locationId: row.locationId.toUpperCase(),
      catalogVariantId: row.catalogVariantId.toUpperCase(),
    }
    expect((await receive(upperCaseRow, referenceId)).movementId).toBe(first.movementId)
    const em = entityManager()
    const movement = await em.findOneOrFail(InventoryMovement, { ...scope, referenceId })
    expect(movement.idempotencyKey).toContain(referenceId)
    await em.nativeUpdate(InventoryMovement, { ...scope, referenceId }, {
      idempotencyKey: movement.idempotencyKey!.replace(referenceId, referenceId.toUpperCase()),
    })
    const replay = await receive(row, referenceId)
    expect(replay.movementId).toBe(first.movementId)
    await expect(onHand(row.catalogVariantId)).resolves.toBe(2)
    await expect(em.count(InventoryMovement, { ...scope, referenceId })).resolves.toBe(1)
  })

  it('conserves stock and replay identity for legacy direct transaction inputs', async () => {
    const row = await createImportRow(1, 1)
    await receive(row)
    const bin = await createBin()
    const move = (toLocationId: string, quantity: number, referenceId: string) => {
      const input = inventoryMoveSchema.parse({
        ...scope, ...row, fromLocationId: LOCATION_ID, toLocationId, quantity,
        performedBy: USER_ID, referenceId, reason: 'Legacy transfer',
      })
      return entityManager().transactional((trx) => applyInventoryMoveInTransaction(trx, buildCtx(), input))
    }
    const referenceId = randomUUID()
    const first = await move(bin, 0.00005, referenceId)
    await expect(onHand(row.catalogVariantId)).resolves.toBe(0.9999)
    await expect(move(bin, 0.0001, referenceId)).resolves.toMatchObject({ movementId: first.movementId, idempotentReplay: true })
    const sameBin = await move(LOCATION_ID.toUpperCase(), 0.5, randomUUID())
    expect(sameBin.balances).toEqual([])
    await expect(onHand(row.catalogVariantId)).resolves.toBe(0.9999)
    await expect(verifyBalances(entityManager(), scope, { catalogVariantId: row.catalogVariantId })).resolves.toEqual([])
  })

  it('uses the same scale for direct receipts, holds and partial releases', async () => {
    const row = await createImportRow(1, 2.00005)
    const receipt = await receive(row)
    expect(receipt.quantity).toBe(2.0001)
    const service = new WmsReservationService()
    const reservation = await service.reserveInTransaction(entityManager(), buildCtx(), {
      ...scope, warehouseId: WAREHOUSE_ID, catalogVariantId: row.catalogVariantId,
      quantity: 1.00005, sourceType: 'manual', sourceId: randomUUID(),
    })
    expect(reservation.quantity).toBe(1.0001)
    await service.releaseInTransaction(entityManager(), buildCtx(), {
      ...scope, reservationId: reservation.reservationId, quantity: 0.00005, reason: 'Reduce hold',
    })
    const balance = await entityManager().findOneOrFail(InventoryBalance, { ...scope, catalogVariantId: row.catalogVariantId })
    expect(Number(balance.quantityReserved)).toBe(1)
    await expect(verifyBalances(entityManager(), scope, { catalogVariantId: row.catalogVariantId })).resolves.toEqual([])
  })

  it('conserves the smallest stock unit in both directions', async () => {
    const row = await createImportRow(1, 1)
    await receive(row)
    const bin = await createBin()
    for (const [fromLocationId, toLocationId] of [[LOCATION_ID, bin], [bin, LOCATION_ID]]) {
      const input = inventoryMoveSchema.parse({
        ...scope, ...row, fromLocationId, toLocationId, quantity: '0.0001',
        performedBy: USER_ID, referenceId: randomUUID(), reason: 'Transfer',
      })
      await entityManager().transactional((trx) => applyInventoryMoveInTransaction(trx, buildCtx(), input))
      await expect(verifyBalances(entityManager(), scope, { catalogVariantId: row.catalogVariantId })).resolves.toEqual([])
    }
    await expect(onHand(row.catalogVariantId)).resolves.toBe(1)
  })

  it.each(['fifo', 'lifo'] as const)('rotates current receipts after a bin empties, refills and transfers (%s)', async (strategy) => {
    const row = await createImportRow(1, 2)
    const second = await createBin()
    const third = await createBin()
    await receive(row, randomUUID(), new Date('2026-01-01'))
    await reconcile(randomUUID(), [{ ...row, quantity: 0, delta: -2 }])
    await receive({ ...row, locationId: second }, randomUUID(), new Date('2026-02-01'))
    await receive(row, randomUUID(), new Date('2026-03-01'))
    const move = inventoryMoveSchema.parse({
      ...scope, ...row, fromLocationId: LOCATION_ID, toLocationId: third, quantity: 1,
      performedBy: USER_ID, referenceId: randomUUID(), reason: 'Transfer',
    })
    await entityManager().transactional((trx) => applyInventoryMoveInTransaction(trx, buildCtx(), move))
    const transfer = await entityManager().findOneOrFail(InventoryMovement, { ...scope, referenceId: move.referenceId })
    expect(transfer.receivedAt).toEqual(new Date('2026-03-01'))
    const result = await new WmsReservationService().reserveInTransaction(entityManager(), buildCtx(), {
      ...scope,
      warehouseId: WAREHOUSE_ID,
      catalogVariantId: row.catalogVariantId,
      sourceType: 'manual',
      sourceId: randomUUID(),
      strategy,
      quantity: 2,
    })
    const bins = result.allocatedBuckets.map((bucket) => bucket.locationId)
    expect(new Set(bins)).toEqual(new Set(strategy === 'fifo' ? [second] : [LOCATION_ID, third]))
  })

  it('does not resurrect a serial that has since been received in another bin', async () => {
    const row = { ...await createImportRow(1, 1), serialNumber: randomUUID() }
    const filter = { catalogVariantId: row.catalogVariantId }
    const em = entityManager()
    await receive(row)
    await em.nativeUpdate(InventoryBalance, { ...scope, ...filter }, { quantityOnHand: '0' })
    const stale = await verifyBalances(em, scope, filter)
    expect(stale).toMatchObject([{ storedOnHand: 0, expectedOnHand: 1 }])
    const locationId = await createBin()
    await receive({ ...row, locationId })
    await expect(repairBalanceDrift(em, scope, stale)).resolves.toBe(0)
    await expect(onHand(row.catalogVariantId)).resolves.toBe(0)
    const active = await entityManager().find(InventoryBalance, { ...scope, ...filter, quantityOnHand: { $gt: '0' } })
    expect(active).toHaveLength(1)
    expect(active[0].location.id).toBe(locationId)
    expect(Number(active[0].quantityOnHand)).toBe(1)
  })

  it.each(['transfer', 'adjust'])('consumes the oldest layer only once after mixing receipt dates (%s)', async (operation) => {
    const row = await createImportRow(1, 1)
    const mixed = await createBin()
    const first = await createBin()
    const second = await createBin()
    const january = new Date('2026-01-01')
    const march = new Date('2026-03-01')
    await receive(row, randomUUID(), january)
    await receive({ ...row, locationId: mixed, quantity: 2 }, randomUUID(), march)
    async function move(fromLocationId: string, toLocationId: string) {
      const input = inventoryMoveSchema.parse({
        ...scope, ...row, fromLocationId, toLocationId, performedBy: USER_ID, referenceId: randomUUID(), reason: 'Transfer',
      })
      await entityManager().transactional((trx) => applyInventoryMoveInTransaction(trx, buildCtx(), input))
      const posted = await entityManager().findOneOrFail(InventoryMovement, { ...scope, referenceId: input.referenceId })
      return posted.receivedAt
    }
    await expect(move(LOCATION_ID, mixed)).resolves.toEqual(january)
    if (operation === 'transfer') {
      await expect(move(mixed, first)).resolves.toEqual(january)
    } else {
      const result = await reconcile(randomUUID(), [{ ...row, locationId: mixed, quantity: 2, delta: -1 }])
      expect(result.summary.applied).toBe(1)
    }
    await expect(move(mixed, second)).resolves.toEqual(march)
  })

  it('excludes quarantined stock from both the dashboard and low stock filter', async () => {
    const row = await createImportRow(1, 1)
    const em = entityManager()
    const { catalogVariantId } = row
    const [{ product_id }] = await em.execute('select product_id from catalog_product_variants where id = ?', [catalogVariantId])
    const profile = em.create(ProductInventoryProfile, {
      ...scope, catalogProductId: product_id, catalogVariantId, defaultUom: 'pc', defaultStrategy: 'fifo', reorderPoint: '5',
    })
    const lot = em.create(InventoryLot, { ...scope, catalogVariantId, sku: 'Q', lotNumber: 'Held', status: 'quarantine' })
    await em.flush()
    await receive(row)
    await receive({ ...row, lotId: lot.id, quantity: 20 })
    const balances = await em.find(InventoryBalance, { ...scope, catalogVariantId }, { populate: ['warehouse', 'location', 'lot'] })
    expect(computeLowStockCounts([profile], balances, WAREHOUSE_ID).lowStockCount).toBe(1)
    await expect(resolveLowStockVariantIds(em, { ...scope, warehouseId: WAREHOUSE_ID }, 'belowReorder')).resolves.toContain(catalogVariantId)
  })

  it('lets overlapping requests retry the lock and publishes one committed adjustment', async () => {
    const batch = randomUUID()
    const row = await createImportRow(1, 5)
    const releaseWinner = createDeferred()
    const contention = createDeferred()
    let winnerHeld = false
    const originalExecute = SqlEntityManager.prototype.execute
    jest.spyOn(SqlEntityManager.prototype, 'execute').mockImplementation(async function (
      this: EntityManager,
      query: Parameters<typeof originalExecute>[0],
      ...parameters: unknown[]
    ) {
      const result = await (originalExecute as (...args: unknown[]) => Promise<unknown>).call(this, query, ...parameters)
      if (typeof query === 'string' && query.includes('pg_try_advisory_xact_lock')) {
        const [attempt] = result as Array<{ locked: boolean }>
        if (!attempt.locked) {
          contention.resolve()
        } else if (!winnerHeld) {
          winnerHeld = true
          await releaseWinner.promise
        }
      }
      return result
    } as never)

    const releaseDeadline = setTimeout(releaseWinner.resolve, 5000)
    const racing = Promise.all(Array.from({ length: CONTENDERS }, () => apply(batch, [row])))
    let winnerWasStillPending = false
    try {
      winnerWasStillPending = await Promise.race([contention.promise.then(() => true), racing.then(() => false)])
      expect(emitWmsEvent).not.toHaveBeenCalled()
      expect(publishCrudChanges).not.toHaveBeenCalled()
    } finally {
      clearTimeout(releaseDeadline)
      releaseWinner.resolve()
    }
    const results = await racing

    expect(winnerWasStillPending).toBe(true)
    const movementIds = new Set(results.map((result) => result.rows[0].movementId))
    expect(movementIds.size).toBe(1)
    expect(results.map((result) => result.summary)).toEqual(
      Array.from({ length: CONTENDERS }, () => ({ applied: 1, skipped: 0, failed: 0 })),
    )
    await expect(movementCount(batch)).resolves.toBe(1)
    await expect(onHand(row.catalogVariantId)).resolves.toBe(5)
    expect(publishCrudChanges).toHaveBeenCalledTimes(1)
    expect(publishCrudChanges.mock.calls[0][0]).toHaveLength(2)
    expect(emitWmsEvent).toHaveBeenCalledTimes(1)
    expect(emitWmsEvent).toHaveBeenCalledWith(
      'wms.inventory.adjusted',
      expect.objectContaining({ movementId: results[0].rows[0].movementId }),
      { tenantId: TENANT, organizationId: ORG },
    )
  }, CASE_TIMEOUT_MS)

  it('rolls back a failed row and resumes the remainder of the batch exactly once', async () => {
    const batch = randomUUID()
    const first = await createImportRow(1, 5)
    const second = await createImportRow(2, 7)
    const originalExecute = CommandBus.prototype.execute
    let completed = 0
    const commandSpy = jest.spyOn(CommandBus.prototype, 'execute').mockImplementation(async function (
      this: CommandBus,
      commandId: string,
      options: Parameters<typeof originalExecute>[1],
    ) {
      const result = await originalExecute.call(this, commandId, options)
      completed += 1
      if (completed === 2) throw new Error('[internal] Simulated failure before the second row commits')
      return result
    } as typeof originalExecute)

    await expect(apply(batch, [first, second])).rejects.toMatchObject({
      status: 409,
      body: { error: 'import_apply_partial_failure', summary: { applied: 1, skipped: 0, failed: 1 } },
    })
    await expect(movementCount(batch)).resolves.toBe(1)
    await expect(onHand(first.catalogVariantId)).resolves.toBe(5)
    await expect(onHand(second.catalogVariantId)).resolves.toBe(0)
    expect(publishCrudChanges).toHaveBeenCalledTimes(1)
    expect(emitWmsEvent).toHaveBeenCalledTimes(1)

    commandSpy.mockRestore()
    const retry = await apply(batch, [first, second])
    expect(retry.summary).toEqual({ applied: 2, skipped: 0, failed: 0 })
    expect(emitWmsEvent).toHaveBeenNthCalledWith(
      1, 'wms.inventory.adjusted', expect.objectContaining({ movementId: retry.rows[0].movementId }),
      { tenantId: TENANT, organizationId: ORG },
    )
    expect(emitWmsEvent).toHaveBeenCalledTimes(2)
    expect(publishCrudChanges).toHaveBeenCalledTimes(2)
    await expect(movementCount(batch)).resolves.toBe(2)
    await expect(onHand(first.catalogVariantId)).resolves.toBe(5)
    await expect(onHand(second.catalogVariantId)).resolves.toBe(7)
  }, CASE_TIMEOUT_MS)

  it('recognizes the legacy empty-serial fingerprint without conflating a real serial', async () => {
    const batch = randomUUID()
    const row = await createImportRow(1, 1)
    const original = await apply(batch, [{ ...row, serialNumber: '' }])
    expect((await apply(batch, [row])).rows).toEqual(original.rows)
    await expect(apply(batch, [{ ...row, serialNumber: 'SN-1' }])).rejects.toMatchObject({
      status: 409, body: { rows: [{ error: 'import_row_replay_mismatch' }] },
    })
    await expect(movementCount(batch)).resolves.toBe(1)
  })

  it('replays a pre-upgrade movement with a random reference and a differently cased batch id', async () => {
    const batch = randomUUID()
    const first = await createImportRow(1, 2)
    const second = await createImportRow(2, 4)
    const legacy = await commandBus.execute<unknown, { movementId: string }>('wms.inventory.adjust', {
      input: {
        organizationId: ORG,
        tenantId: TENANT,
        warehouseId: WAREHOUSE_ID,
        locationId: LOCATION_ID,
        catalogVariantId: first.catalogVariantId,
        performedBy: USER_ID,
        delta: first.delta,
        reason: 'Opening stock',
        referenceType: 'manual',
        referenceId: randomUUID(),
        metadata: {
          source: 'csv_import',
          importBatchId: batch.toUpperCase(),
          importRowNumber: first.rowNumber,
          csvImportSubmittedRowFingerprint: 'ignored on a normal adjustment',
        },
      },
      ctx: buildCtx(),
    })
    await entityManager().nativeUpdate(InventoryMovement, { ...scope, id: legacy.result.movementId }, { serialNumber: '' })
    const result = await apply(batch, [first, second])

    expect(result.summary).toEqual({ applied: 2, skipped: 0, failed: 0 })
    expect(result.rows[0].movementId).toBe(legacy.result.movementId)
    await expect(movementCount(batch)).resolves.toBe(2)
    await expect(onHand(first.catalogVariantId)).resolves.toBe(2)
    await expect(onHand(second.catalogVariantId)).resolves.toBe(4)
  }, CASE_TIMEOUT_MS)

  it('replays the submitted row after a command interceptor rewrites the adjustment', async () => {
    const batch = randomUUID()
    const row = await createImportRow(1, 5)
    const rewrittenReferenceId = randomUUID()
    const beforeExecute = jest.fn((input: unknown) => {
      const adjustment = inventoryAdjustSchema.parse(input)
      return {
        modifiedInput: {
          delta: adjustment.delta + 2,
          referenceType: 'po',
          referenceId: rewrittenReferenceId,
          metadata: {
            ...adjustment.metadata,
            importBatchId: rewrittenReferenceId,
            importRowNumber: 12,
            csvImportSubmittedRowFingerprint: 'rewritten',
            extraUnits: 2,
          },
        },
      }
    })
    registerCommandInterceptors([{
      moduleId: 'wms',
      interceptors: [{
        id: 'wms.test.adjust-import-quantity',
        targetCommand: 'wms.inventory.adjust',
        beforeExecute,
      }],
    }])

    const initial = await apply(batch, [row])
    expect(initial.summary).toEqual({ applied: 1, skipped: 0, failed: 0 })
    const movement = await entityManager().findOneOrFail(InventoryMovement, { id: initial.rows[0].movementId })
    expect(Number(movement.quantity)).toBe(7)
    expect(movement.referenceType).toBe('manual')
    expect(movement.referenceId).not.toBe(rewrittenReferenceId)
    expect(movement.metadata).toMatchObject({
      source: 'csv_import',
      importBatchId: batch,
      importRowNumber: 1,
      extraUnits: 2,
    })

    const retry = await apply(batch, [row])
    expect(retry.rows).toEqual(initial.rows)
    await expect(apply(batch, [{ ...row, quantity: 7, delta: 7 }])).rejects.toMatchObject({
      status: 409,
      body: { rows: [{ rowNumber: 1, status: 'failed', error: 'import_row_replay_mismatch' }] },
    })
    expect(beforeExecute).toHaveBeenCalledTimes(1)
    await expect(movementCount(batch)).resolves.toBe(1)
    await expect(onHand(row.catalogVariantId)).resolves.toBe(7)
    expect(publishCrudChanges).toHaveBeenCalledTimes(1)
    expect(emitWmsEvent).toHaveBeenCalledTimes(1)
  }, CASE_TIMEOUT_MS)
})
