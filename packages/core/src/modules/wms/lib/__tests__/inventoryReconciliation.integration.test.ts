/** @jest-environment node */
import { randomUUID } from 'node:crypto'
import { MikroORM } from '@mikro-orm/core'
import { PostgreSqlDriver, type EntityManager } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import { findExactBalanceForUpdate } from '../../commands/shared'
import * as wmsEntities from '../../data/entities'
import { InventoryBalance, InventoryMovement, Warehouse, WarehouseLocation } from '../../data/entities'
import { findBalanceDiscrepancies, repairBalanceDrift, verifyBalances } from '../inventoryReconciliation'

const mockScanHooks: { beforeBalanceRead: (() => Promise<void>) | null; movementsRead: () => void } = {
  beforeBalanceRead: null,
  movementsRead: () => undefined,
}

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(async (em: { find: (...args: unknown[]) => unknown }, entity: { name?: string }, ...args: unknown[]) => {
    if (entity.name === 'InventoryBalance' && mockScanHooks.beforeBalanceRead) await mockScanHooks.beforeBalanceRead()
    const rows = await em.find(entity, ...args.slice(0, 2))
    if (entity.name === 'InventoryMovement') mockScanHooks.movementsRead()
    return rows
  }),
  findOneWithDecryption: jest.fn((em: { findOne: (...args: unknown[]) => unknown }, ...args: unknown[]) => em.findOne(...args.slice(0, 3))),
}))

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const DATABASE_NAME = 'wms_reconciliation_test'
const DATABASE_USER = 'wms_reconciliation'
const DATABASE_PASSWORD = 'wms_reconciliation'
const LOCK_WAIT_TIMEOUT_MS = 15_000
const LOCK_POLL_INTERVAL_MS = 20

type TestOrm = MikroORM<PostgreSqlDriver, EntityManager<PostgreSqlDriver>>

type Fixture = {
  scope: { tenantId: string; organizationId: string }
  warehouseId: string
  locationId: string
  catalogVariantId: string
}

const entityClasses = Object.values(wmsEntities).filter(
  (value): value is new (...args: never[]) => object => typeof value === 'function',
)

describeWithPostgres('wms verify-balances repair on PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let orm: TestOrm | undefined

  function activeOrm(): TestOrm {
    if (!orm) throw new Error('[internal] PostgreSQL test ORM unavailable')
    return orm
  }

  function recordMovement(em: EntityManager, fixture: Fixture, quantity: string): void {
    em.create(InventoryMovement, {
      ...fixture.scope,
      warehouse: em.getReference(Warehouse, fixture.warehouseId),
      locationTo: em.getReference(WarehouseLocation, fixture.locationId),
      catalogVariantId: fixture.catalogVariantId,
      quantity,
      type: 'adjust',
      referenceType: 'manual',
      referenceId: randomUUID(),
      performedBy: randomUUID(),
      performedAt: new Date(),
      receivedAt: new Date(),
    })
  }

  async function seedFixture(balanceOnHand: string | null, ledgerOnHand: string): Promise<Fixture> {
    const em = activeOrm().em.fork()
    const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
    const warehouse = em.create(Warehouse, { ...scope, name: 'Main', code: `WH-${randomUUID()}` })
    const location = em.create(WarehouseLocation, { ...scope, warehouse, code: 'BIN-1', type: 'bin' })
    const catalogVariantId = randomUUID()
    if (balanceOnHand !== null) {
      em.create(InventoryBalance, {
        ...scope,
        warehouse,
        location,
        catalogVariantId,
        quantityOnHand: balanceOnHand,
        quantityReserved: '0',
        quantityAllocated: '0',
      })
    }
    await em.flush()
    const fixture = { scope, warehouseId: warehouse.id, locationId: location.id, catalogVariantId }
    recordMovement(em, fixture, ledgerOnHand)
    await em.flush()
    return fixture
  }

  async function readOnHand(fixture: Fixture): Promise<number[]> {
    const balances = await activeOrm().em.fork().find(InventoryBalance, {
      ...fixture.scope,
      catalogVariantId: fixture.catalogVariantId,
      deletedAt: null,
    })
    return balances.map((balance) => Number(balance.quantityOnHand))
  }

  async function waitUntilSomeSessionIsBlocked(unlessSettled: () => boolean): Promise<void> {
    const deadline = Date.now() + LOCK_WAIT_TIMEOUT_MS
    while (Date.now() < deadline) {
      if (unlessSettled()) return
      const rows = await activeOrm().em.fork().execute<Array<{ waiting: number }>>(
        'select count(*)::int as waiting from pg_stat_activity where datname = current_database() and cardinality(pg_blocking_pids(pid)) > 0',
      )
      if ((rows[0]?.waiting ?? 0) >= 1) return
      await new Promise((resolve) => setTimeout(resolve, LOCK_POLL_INTERVAL_MS))
    }
    throw new Error('[internal] timed out waiting for a session blocked on a lock')
  }

  async function beginWriterAddingFive(fixture: Fixture): Promise<EntityManager> {
    const writer = activeOrm().em.fork()
    await writer.begin()
    const balance = await findExactBalanceForUpdate(writer, fixture.scope, {
      warehouseId: fixture.warehouseId,
      locationId: fixture.locationId,
      catalogVariantId: fixture.catalogVariantId,
    })
    if (!balance) throw new Error('[internal] seeded balance missing')
    balance.quantityOnHand = String(Number(balance.quantityOnHand) + 5)
    recordMovement(writer, fixture, '5')
    await writer.flush()
    return writer
  }

  async function raceRepairAgainstWriter(fixture: Fixture, writerOutcome: 'commit' | 'rollback') {
    const em = activeOrm().em.fork()
    const driftRows = await verifyBalances(em, fixture.scope)
    expect(driftRows).toHaveLength(1)
    const writer = await beginWriterAddingFive(fixture)
    let repair: Promise<number> | null = null
    try {
      let settled = false
      repair = repairBalanceDrift(em, fixture.scope, driftRows).finally(() => {
        settled = true
      })
      await waitUntilSomeSessionIsBlocked(() => settled)
      expect(settled).toBe(false)

      if (writerOutcome === 'commit') await writer.commit()
      else await writer.rollback()
      return await repair
    } finally {
      if (writer.isInTransaction()) await writer.rollback()
      await repair?.catch(() => undefined)
    }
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
  }, 120_000)

  afterAll(async () => {
    await orm?.close(true)
    await postgres?.stop()
  }, 30_000)

  it('keeps a stock change committed while the repair waits, then repairs it on the next scan', async () => {
    const fixture = await seedFixture('8', '10')

    await expect(raceRepairAgainstWriter(fixture, 'commit')).resolves.toBe(0)
    expect(await readOnHand(fixture)).toEqual([13])

    const rescanned = await verifyBalances(activeOrm().em.fork(), fixture.scope)
    expect(rescanned).toMatchObject([{ storedOnHand: 13, expectedOnHand: 15 }])
    await expect(repairBalanceDrift(activeOrm().em.fork(), fixture.scope, rescanned)).resolves.toBe(1)
    expect(await readOnHand(fixture)).toEqual([15])
    await expect(verifyBalances(activeOrm().em.fork(), fixture.scope)).resolves.toEqual([])
  })

  it('repairs the scanned row when the competing writer rolls back', async () => {
    const fixture = await seedFixture('8', '10')

    await expect(raceRepairAgainstWriter(fixture, 'rollback')).resolves.toBe(1)
    expect(await readOnHand(fixture)).toEqual([10])
    await expect(verifyBalances(activeOrm().em.fork(), fixture.scope)).resolves.toEqual([])
  })

  it.each([
    ['', (em: EntityManager, scope: Fixture['scope']) => verifyBalances(em, scope)],
    [' inside an outer transaction', (em: EntityManager, scope: Fixture['scope']) => em.transactional((trx) => verifyBalances(trx, scope))],
  ])('reads one snapshot%s, so a change committed mid-scan is not reported as drift and overwritten', async (_case, scan) => {
    const fixture = await seedFixture('10', '10')
    const writer = await beginWriterAddingFive(fixture)
    const movementsRead = new Promise<void>((resolve) => {
      mockScanHooks.movementsRead = resolve
    })
    mockScanHooks.beforeBalanceRead = async () => {
      await movementsRead
      await writer.commit()
    }
    try {
      const driftRows = await scan(activeOrm().em.fork(), fixture.scope)
      await repairBalanceDrift(activeOrm().em.fork(), fixture.scope, driftRows)
    } finally {
      mockScanHooks.beforeBalanceRead = null
      mockScanHooks.movementsRead = () => undefined
      if (writer.isInTransaction()) await writer.rollback()
    }

    expect(await readOnHand(fixture)).toEqual([15])
    await expect(verifyBalances(activeOrm().em.fork(), fixture.scope)).resolves.toEqual([])
  })

  it('leaves pending changes of an outer transaction untouched while scanning inside it', async () => {
    const fixture = await seedFixture('8', '10')
    const outer = activeOrm().em.fork()
    await outer.transactional(async (trx) => {
      const balance = await findExactBalanceForUpdate(trx, fixture.scope, {
        warehouseId: fixture.warehouseId,
        locationId: fixture.locationId,
        catalogVariantId: fixture.catalogVariantId,
      })
      if (!balance) throw new Error('[internal] seeded balance missing')
      balance.quantityOnHand = '10'

      await expect(verifyBalances(trx, fixture.scope)).resolves.toMatchObject([{ storedOnHand: 8, expectedOnHand: 10 }])
      expect(balance.quantityOnHand).toBe('10')
    })

    expect(await readOnHand(fixture)).toEqual([10])
  })

  it('keeps rows repaired before a failed row, releases its lock, and finishes on the next run', async () => {
    const fixture = await seedFixture('8', '10')
    const second = { ...fixture, catalogVariantId: randomUUID() }
    const seedEm = activeOrm().em.fork()
    seedEm.create(InventoryBalance, {
      ...second.scope,
      warehouse: seedEm.getReference(Warehouse, second.warehouseId),
      location: seedEm.getReference(WarehouseLocation, second.locationId),
      catalogVariantId: second.catalogVariantId,
      quantityOnHand: '3',
      quantityReserved: '0',
      quantityAllocated: '0',
    })
    recordMovement(seedEm, second, '4')
    await seedEm.flush()

    const scanned = await verifyBalances(activeOrm().em.fork(), fixture.scope)
    const firstRow = scanned.find((row) => row.bucket.catalogVariantId === fixture.catalogVariantId)
    const failingRow = scanned.find((row) => row.bucket.catalogVariantId === second.catalogVariantId)
    if (!firstRow || !failingRow?.balanceId) throw new Error('[internal] expected two drifted balance rows')
    const failingBalanceId = failingRow.balanceId
    const admin = activeOrm().em.fork()
    try {
      await admin.execute(
        `create function wms_test_fail_balance_update() returns trigger language plpgsql as $$ begin if new.id = '${failingBalanceId}' then raise exception 'injected balance update failure'; end if; return new; end $$`,
      )
      await admin.execute(
        'create trigger wms_test_fail_balance_update before update on wms_inventory_balances for each row execute function wms_test_fail_balance_update()',
      )
      await expect(repairBalanceDrift(activeOrm().em.fork(), fixture.scope, [firstRow, failingRow])).rejects.toThrow(
        'injected balance update failure',
      )
    } finally {
      await admin.execute('drop trigger if exists wms_test_fail_balance_update on wms_inventory_balances')
      await admin.execute('drop function if exists wms_test_fail_balance_update()')
    }

    expect(await readOnHand(fixture)).toEqual([10])
    expect(await readOnHand(second)).toEqual([3])
    const probe = activeOrm().em.fork()
    await probe.begin()
    try {
      await expect(
        probe.execute('select id from wms_inventory_balances where id = ? for update nowait', [failingBalanceId]),
      ).resolves.toHaveLength(1)
    } finally {
      await probe.rollback()
    }

    const rescanned = await verifyBalances(activeOrm().em.fork(), fixture.scope)
    expect(rescanned).toMatchObject([{ balanceId: failingBalanceId, storedOnHand: 3, expectedOnHand: 4 }])
    await expect(repairBalanceDrift(activeOrm().em.fork(), fixture.scope, rescanned)).resolves.toBe(1)
    expect(await readOnHand(second)).toEqual([4])
    await expect(verifyBalances(activeOrm().em.fork(), fixture.scope)).resolves.toEqual([])
  })

  it('reports ledger stock whose bucket has no balance row apart from drift rows', async () => {
    const fixture = await seedFixture(null, '7')

    const { driftRows, missingRows } = await findBalanceDiscrepancies(activeOrm().em.fork(), fixture.scope)
    expect(driftRows).toEqual([])
    expect(missingRows).toEqual([
      expect.objectContaining({
        balanceId: null,
        bucket: {
          warehouseId: fixture.warehouseId,
          locationId: fixture.locationId,
          catalogVariantId: fixture.catalogVariantId,
          lotId: null,
          serialNumber: null,
        },
        storedOnHand: 0,
        expectedOnHand: 7,
      }),
    ])
    await expect(verifyBalances(activeOrm().em.fork(), fixture.scope)).resolves.toEqual([])
    expect(await readOnHand(fixture)).toEqual([])
  })
})
