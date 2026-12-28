/** @jest-environment node */
import { randomUUID } from 'node:crypto'
import { MikroORM } from '@mikro-orm/core'
import { PostgreSqlDriver, type EntityManager } from '@mikro-orm/postgresql'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import type { StartedTestContainer } from 'testcontainers'
import { applyInventoryMoveInTransaction } from '../../commands/inventory-actions'
import { findExactBalanceForUpdate, lockCatalogVariantForStockWrite, requireWarehouse } from '../../commands/shared'
import '../../commands/configuration'
import '../../commands/putaway'
import * as wmsEntities from '../../data/entities'
import { InventoryBalance, InventoryReservation, PutawayTask, Warehouse, WarehouseLocation } from '../../data/entities'
import { inventoryMoveSchema, inventoryReservationCreateSchema, inventoryReservationReleaseSchema } from '../../data/validators'
import { buildReservationIdempotencyKey } from '../inventoryIdempotency'
import { WmsReservationService } from '../wmsReservationService'
import { assertNoStockForCatalogDeletion } from '../../commands/interceptors'

jest.mock('@open-mercato/shared/lib/commands/helpers', () => ({
  emitCrudSideEffects: jest.fn(async () => undefined),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    locale: 'en',
    dict: {},
    t: (key: string) => key,
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn((em: { find: (...args: unknown[]) => unknown }, ...args: unknown[]) => em.find(...args.slice(0, 3))),
  findOneWithDecryption: jest.fn((em: { findOne: (...args: unknown[]) => unknown }, ...args: unknown[]) => em.findOne(...args.slice(0, 3))),
}))

jest.mock('../../events', () => ({
  emitWmsEvent: jest.fn(async () => undefined),
}))

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const DATABASE_NAME = 'wms_reservation_service_test'
const DATABASE_USER = 'wms_reservation_service'
const DATABASE_PASSWORD = 'wms_reservation_service'
const LOCK_WAIT_TIMEOUT_MS = 15_000
const LOCK_POLL_INTERVAL_MS = 20

type TestOrm = MikroORM<PostgreSqlDriver, EntityManager<PostgreSqlDriver>>

type Fixture = {
  tenantId: string
  organizationId: string
  warehouseId: string
  balanceId: string
  locationId: string
  catalogVariantId: string
}

class CallerRollback extends Error {}

const entityClasses = Object.values(wmsEntities).filter(
  (value): value is new (...args: never[]) => object => typeof value === 'function',
)

function buildContext(fixture: Fixture): CommandRuntimeContext {
  return {
    container: {
      resolve: (name: string) => {
        throw new Error(`[internal] unexpected resolve: ${name}`)
      },
    },
    auth: { sub: randomUUID(), tenantId: fixture.tenantId, orgId: fixture.organizationId },
    organizationScope: null,
    selectedOrganizationId: fixture.organizationId,
    organizationIds: [fixture.organizationId],
  } as unknown as CommandRuntimeContext
}

function buildMultiOrganizationContext(fixture: Fixture, organizationIds: string[]): CommandRuntimeContext {
  return {
    ...buildContext(fixture),
    organizationScope: {
      selectedId: fixture.organizationId,
      filterIds: organizationIds,
      allowedIds: organizationIds,
      tenantId: fixture.tenantId,
    },
    organizationIds,
  } as unknown as CommandRuntimeContext
}

// Models an admin with a PARENT org selected (`parentOrganizationId`) acting on
// a reservation that actually lives under the fixture's org, a descendant of
// that selection — `filterIds` carries the descendant-expanded read scope the
// directory module's `resolveOrganizationScope` would have resolved for that
// selection (M1 regression).
function buildParentOrgSelectedContext(fixture: Fixture, parentOrganizationId: string): CommandRuntimeContext {
  return {
    ...buildContext(fixture),
    auth: { sub: randomUUID(), tenantId: fixture.tenantId, orgId: parentOrganizationId },
    organizationScope: {
      selectedId: parentOrganizationId,
      filterIds: [parentOrganizationId, fixture.organizationId],
      allowedIds: [parentOrganizationId, fixture.organizationId],
      tenantId: fixture.tenantId,
    },
    selectedOrganizationId: parentOrganizationId,
    organizationIds: [parentOrganizationId, fixture.organizationId],
  } as unknown as CommandRuntimeContext
}

function buildReserveInput(
  fixture: Fixture,
  quantity: number,
  organizationId = fixture.organizationId,
  sourceId: string = randomUUID(),
) {
  return inventoryReservationCreateSchema.parse({
    tenantId: fixture.tenantId,
    organizationId,
    warehouseId: fixture.warehouseId,
    catalogVariantId: fixture.catalogVariantId,
    quantity,
    sourceType: 'order',
    sourceId,
  })
}

function buildReleaseInput(fixture: Fixture, reservationId: string, reason: string) {
  return inventoryReservationReleaseSchema.parse({
    tenantId: fixture.tenantId,
    organizationId: fixture.organizationId,
    reservationId,
    reason,
  })
}

async function rollbackAfter(orm: TestOrm, work: (trx: EntityManager) => Promise<unknown>): Promise<void> {
  await expect(
    orm.em.fork().transactional(async (trx) => {
      await work(trx as EntityManager)
      throw new CallerRollback('caller rolls back')
    }),
  ).rejects.toBeInstanceOf(CallerRollback)
}

describeWithPostgres('wmsReservationService inside a caller transaction (PostgreSQL)', () => {
  let postgres: StartedTestContainer | undefined
  let orm: TestOrm | undefined
  const service = new WmsReservationService()

  function activeOrm(): TestOrm {
    if (!orm) throw new Error('[internal] PostgreSQL test ORM unavailable')
    return orm
  }

  async function seedFixture(quantityOnHand: string): Promise<Fixture> {
    const em = activeOrm().em.fork()
    const tenantId = randomUUID()
    const organizationId = randomUUID()
    const catalogVariantId = randomUUID()
    const warehouse = em.create(Warehouse, { tenantId, organizationId, name: 'Main', code: `WH-${randomUUID()}` })
    const location = em.create(WarehouseLocation, { tenantId, organizationId, warehouse, code: 'BIN-1', type: 'bin' })
    const balance = em.create(InventoryBalance, {
      tenantId,
      organizationId,
      warehouse,
      location,
      catalogVariantId,
      quantityOnHand,
      quantityReserved: '0',
      quantityAllocated: '0',
    })
    await em.flush()
    await em.execute(
      'insert into catalog_product_variants (id, tenant_id, organization_id) values (?, ?, ?)',
      [catalogVariantId, tenantId, organizationId],
    )
    return {
      tenantId,
      organizationId,
      warehouseId: warehouse.id,
      balanceId: balance.id,
      locationId: location.id,
      catalogVariantId,
    }
  }

  async function readState(fixture: Fixture) {
    const em = activeOrm().em.fork()
    const balance = await em.findOneOrFail(InventoryBalance, { id: fixture.balanceId })
    const reservations = await em.find(InventoryReservation, { tenantId: fixture.tenantId })
    return { quantityReserved: Number(balance.quantityReserved), reservations }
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
    await orm.em.execute(
      'create table catalog_product_variants (id uuid primary key, product_id uuid, organization_id uuid not null, tenant_id uuid not null, deleted_at timestamptz)',
    )
  }, 120_000)

  afterAll(async () => {
    await orm?.close(true)
    await postgres?.stop()
  }, 30_000)

  it('waits for the stock transaction before checking whether a locked catalog variant can be deleted', async () => {
    const fixture = await seedFixture('0')
    const scope = { tenantId: fixture.tenantId, organizationId: fixture.organizationId }
    const writer = activeOrm().em.fork()
    await writer.begin()
    try {
      expect(await lockCatalogVariantForStockWrite(writer, scope, fixture.catalogVariantId)).toBe(true)
      const balance = await writer.findOneOrFail(InventoryBalance, { id: fixture.balanceId })
      balance.quantityOnHand = '4'
      await writer.flush()

      let settled = false
      const stockCheck = activeOrm().em.fork().transactional(async (deleter) => {
        await deleter.execute(
          'select id from catalog_product_variants where id = ? for update',
          [fixture.catalogVariantId],
        )
        await assertNoStockForCatalogDeletion(deleter, 'variant', scope, [fixture.catalogVariantId])
      }).catch((error: unknown) => error).finally(() => { settled = true })
      await waitUntilSomeSessionIsBlocked(() => settled)
      expect(settled).toBe(false)

      await writer.commit()
      expect(await stockCheck).toMatchObject({ status: 409, body: { code: 'variant_has_stock' } })
    } finally {
      if (writer.isInTransaction()) await writer.rollback()
    }
  })

  it('does not admit new stock when the catalog variant is removed by a transaction holding its row lock', async () => {
    const { tenantId, organizationId, catalogVariantId } = await seedFixture('0')
    const deleter = activeOrm().em.fork()
    await deleter.begin()
    try {
      await deleter.execute('delete from catalog_product_variants where id = ?', [catalogVariantId])
      let settled = false
      const admission = activeOrm().em.fork().transactional((writer) =>
        lockCatalogVariantForStockWrite(writer, { tenantId, organizationId }, catalogVariantId),
      ).finally(() => { settled = true })
      await waitUntilSomeSessionIsBlocked(() => settled)
      expect(settled).toBe(false)
      await deleter.commit()
      await expect(admission).resolves.toBe(false)
    } finally {
      if (deleter.isInTransaction()) await deleter.rollback()
    }
  })

  it('locks a balance for its owning tenant and organization only', async () => {
    const fixture = await seedFixture('10')
    const otherScope = await seedFixture('4')
    const bucket = {
      warehouseId: fixture.warehouseId,
      locationId: fixture.locationId,
      catalogVariantId: fixture.catalogVariantId,
    }

    await activeOrm().em.fork().transactional(async (transaction) => {
      const owner = { tenantId: fixture.tenantId, organizationId: fixture.organizationId }
      await expect(findExactBalanceForUpdate(transaction, owner, bucket))
        .resolves.toMatchObject({ id: fixture.balanceId })
      await expect(findExactBalanceForUpdate(transaction, { ...owner, organizationId: otherScope.organizationId }, bucket))
        .resolves.toBeNull()
      await expect(findExactBalanceForUpdate(transaction, { ...owner, tenantId: otherScope.tenantId }, bucket))
        .resolves.toBeNull()
    })
  })

  it('moves existing stock without a live catalog variant into an empty location', async () => {
    const fixture = await seedFixture('10')
    const em = activeOrm().em.fork()
    await em.execute('delete from catalog_product_variants where id = ?', [fixture.catalogVariantId])
    const destination = em.create(WarehouseLocation, {
      tenantId: fixture.tenantId,
      organizationId: fixture.organizationId,
      warehouse: em.getReference(Warehouse, fixture.warehouseId),
      code: 'BIN-2',
      type: 'bin',
    })
    await em.flush()
    const input = inventoryMoveSchema.parse({
      tenantId: fixture.tenantId,
      organizationId: fixture.organizationId,
      warehouseId: fixture.warehouseId,
      catalogVariantId: fixture.catalogVariantId,
      fromLocationId: fixture.locationId,
      toLocationId: destination.id,
      quantity: 4,
      reason: 'Relocate existing stock',
      referenceId: randomUUID(),
      performedBy: randomUUID(),
    })

    await em.transactional((transaction) => applyInventoryMoveInTransaction(transaction, buildContext(fixture), input))

    const balances = await activeOrm().em.fork().find(InventoryBalance, {
      tenantId: fixture.tenantId,
      organizationId: fixture.organizationId,
      warehouse: fixture.warehouseId,
      catalogVariantId: fixture.catalogVariantId,
    })
    expect(balances).toHaveLength(2)
    expect(Number(balances.find((balance) => balance.id === fixture.balanceId)?.quantityOnHand)).toBe(6)
    expect(Number(balances.find((balance) => balance.id !== fixture.balanceId)?.quantityOnHand)).toBe(4)
  })

  it('keeps the reservation and the balance change when the caller transaction commits', async () => {
    const fixture = await seedFixture('10')

    await activeOrm().em.fork().transactional(async (trx) => {
      await service.reserveInTransaction(trx as EntityManager, buildContext(fixture), buildReserveInput(fixture, 4))
    })

    const state = await readState(fixture)
    expect(state.quantityReserved).toBe(4)
    expect(state.reservations).toHaveLength(1)
    expect(state.reservations[0].status).toBe('active')
  })

  it('reserves only from live locations when older stock sits in an archived location', async () => {
    const fixture = await seedFixture('10')
    const em = activeOrm().em.fork()
    const archivedLocation = await em.findOneOrFail(WarehouseLocation, { id: fixture.locationId })
    archivedLocation.deletedAt = new Date()
    const liveLocation = em.create(WarehouseLocation, {
      tenantId: fixture.tenantId,
      organizationId: fixture.organizationId,
      warehouse: em.getReference(Warehouse, fixture.warehouseId),
      code: 'BIN-2',
      type: 'bin',
    })
    const liveBalance = em.create(InventoryBalance, {
      tenantId: fixture.tenantId,
      organizationId: fixture.organizationId,
      warehouse: em.getReference(Warehouse, fixture.warehouseId),
      location: liveLocation,
      catalogVariantId: fixture.catalogVariantId,
      quantityOnHand: '3',
      quantityReserved: '0',
      quantityAllocated: '0',
      createdAt: new Date(Date.now() + 60_000),
    })
    await em.flush()

    await activeOrm().em.fork().transactional(async (trx) => {
      await service.reserveInTransaction(trx as EntityManager, buildContext(fixture), buildReserveInput(fixture, 3))
    })
    await expect(
      activeOrm().em.fork().transactional(async (trx) => {
        await service.reserveInTransaction(trx as EntityManager, buildContext(fixture), buildReserveInput(fixture, 1))
      }),
    ).rejects.toMatchObject({ status: 409, body: { error: 'insufficient_stock' } })

    const readEm = activeOrm().em.fork()
    const archivedBalance = await readEm.findOneOrFail(InventoryBalance, { id: fixture.balanceId })
    const reservedLiveBalance = await readEm.findOneOrFail(InventoryBalance, { id: liveBalance.id })
    expect(Number(archivedBalance.quantityReserved)).toBe(0)
    expect(Number(reservedLiveBalance.quantityReserved)).toBe(3)
  })

  it('writes no reservation and no balance change when the caller transaction of a reserve rolls back', async () => {
    const fixture = await seedFixture('10')

    await rollbackAfter(activeOrm(), async (trx) => {
      const result = await service.reserveInTransaction(trx, buildContext(fixture), buildReserveInput(fixture, 4))
      expect(result.idempotentReplay).toBe(false)
    })

    const state = await readState(fixture)
    expect(state.quantityReserved).toBe(0)
    expect(state.reservations).toHaveLength(0)
  })

  it('leaves the reservation active and the balance reserved when the caller transaction of a release rolls back', async () => {
    const fixture = await seedFixture('10')
    const reserved = await service.reserveInTransaction(
      activeOrm().em.fork() as EntityManager,
      buildContext(fixture),
      buildReserveInput(fixture, 6),
    )

    await rollbackAfter(activeOrm(), async (trx) => {
      await service.releaseInTransaction(
        trx,
        buildContext(fixture),
        inventoryReservationReleaseSchema.parse({
          tenantId: fixture.tenantId,
          organizationId: fixture.organizationId,
          reservationId: reserved.reservationId,
          reason: 'caller rollback',
        }),
      )
    })

    const state = await readState(fixture)
    expect(state.quantityReserved).toBe(6)
    expect(state.reservations).toHaveLength(1)
    expect(state.reservations[0].status).toBe('active')
  })

  it('refuses a direct reserve whose input organization does not own the warehouse and writes nothing', async () => {
    const fixture = await seedFixture('10')
    const otherOrganizationId = randomUUID()
    const ctx = buildMultiOrganizationContext(fixture, [fixture.organizationId, otherOrganizationId])

    await expect(
      activeOrm().em.fork().transactional(async (trx) => {
        await service.reserveInTransaction(
          trx as EntityManager,
          ctx,
          buildReserveInput(fixture, 4, otherOrganizationId),
        )
      }),
    ).rejects.toMatchObject({ status: 404 })

    const state = await readState(fixture)
    expect(state.quantityReserved).toBe(0)
    expect(state.reservations).toHaveLength(0)
  })

  it('refuses a direct release whose input organization does not own the reservation and leaves it active', async () => {
    const fixture = await seedFixture('10')
    const otherOrganizationId = randomUUID()
    const reserved = await service.reserveInTransaction(
      activeOrm().em.fork() as EntityManager,
      buildContext(fixture),
      buildReserveInput(fixture, 6),
    )
    const ctx = buildMultiOrganizationContext(fixture, [fixture.organizationId, otherOrganizationId])

    await expect(
      activeOrm().em.fork().transactional(async (trx) => {
        await service.releaseInTransaction(
          trx as EntityManager,
          ctx,
          inventoryReservationReleaseSchema.parse({
            tenantId: fixture.tenantId,
            organizationId: otherOrganizationId,
            reservationId: reserved.reservationId,
            reason: 'cross-organization release',
          }),
        )
      }),
    ).rejects.toMatchObject({ status: 404 })

    const state = await readState(fixture)
    expect(state.quantityReserved).toBe(6)
    expect(state.reservations).toHaveLength(1)
    expect(state.reservations[0].status).toBe('active')
    expect(state.reservations[0].organizationId).toBe(fixture.organizationId)
  })

  it('releases a reservation owned by a descendant org when the actor has the parent org selected', async () => {
    const fixture = await seedFixture('10')
    const parentOrganizationId = randomUUID()
    const reserved = await service.reserveInTransaction(
      activeOrm().em.fork() as EntityManager,
      buildContext(fixture),
      buildReserveInput(fixture, 6),
    )
    const ctx = buildParentOrgSelectedContext(fixture, parentOrganizationId)

    await activeOrm().em.fork().transactional(async (trx) => {
      await service.releaseInTransaction(
        trx as EntityManager,
        ctx,
        inventoryReservationReleaseSchema.parse({
          tenantId: fixture.tenantId,
          organizationId: parentOrganizationId,
          reservationId: reserved.reservationId,
          reason: 'descendant-org release under parent selection',
        }),
      )
    })

    const state = await readState(fixture)
    expect(state.quantityReserved).toBe(0)
    expect(state.reservations).toHaveLength(1)
    expect(state.reservations[0].status).toBe('released')
    expect(state.reservations[0].organizationId).toBe(fixture.organizationId)
  })

  async function seedLegacyParentOrganizationReservation(fixture: Fixture, parentOrganizationId: string, quantity: number) {
    const em = activeOrm().em.fork()
    const balance = await em.findOneOrFail(InventoryBalance, { id: fixture.balanceId })
    balance.quantityReserved = String(quantity)
    const reservation = em.create(InventoryReservation, {
      tenantId: fixture.tenantId,
      organizationId: parentOrganizationId,
      warehouse: em.getReference(Warehouse, fixture.warehouseId),
      catalogVariantId: fixture.catalogVariantId,
      quantity: String(quantity),
      sourceType: 'order',
      sourceId: randomUUID(),
      status: 'active',
      metadata: {
        allocatedBuckets: [
          { balanceId: fixture.balanceId, locationId: fixture.locationId, lotId: null, serialNumber: null, quantity },
        ],
        allocationState: 'reserved',
      },
    })
    await em.flush()
    return reservation.id
  }

  it('releases a legacy reservation stored under the parent org and decrements the descendant org balance it charged', async () => {
    const fixture = await seedFixture('10')
    const parentOrganizationId = randomUUID()
    const reservationId = await seedLegacyParentOrganizationReservation(fixture, parentOrganizationId, 6)

    await activeOrm().em.fork().transactional(async (trx) => {
      await service.releaseInTransaction(
        trx as EntityManager,
        buildParentOrgSelectedContext(fixture, parentOrganizationId),
        inventoryReservationReleaseSchema.parse({
          tenantId: fixture.tenantId,
          organizationId: parentOrganizationId,
          reservationId,
          reason: 'legacy parent-org reservation',
        }),
      )
    })

    const state = await readState(fixture)
    expect(state.quantityReserved).toBe(0)
    expect(state.reservations).toHaveLength(1)
    expect(state.reservations[0].status).toBe('released')
    expect(state.reservations[0].organizationId).toBe(parentOrganizationId)
  })

  it('refuses to release a legacy reservation whose balance is outside the actor scope and changes nothing', async () => {
    const fixture = await seedFixture('10')
    const parentOrganizationId = randomUUID()
    const reservationId = await seedLegacyParentOrganizationReservation(fixture, parentOrganizationId, 6)
    const parentOnlyFixture = { ...fixture, organizationId: parentOrganizationId }

    await expect(
      activeOrm().em.fork().transactional(async (trx) => {
        await service.releaseInTransaction(
          trx as EntityManager,
          buildMultiOrganizationContext(parentOnlyFixture, [parentOrganizationId]),
          inventoryReservationReleaseSchema.parse({
            tenantId: fixture.tenantId,
            organizationId: parentOrganizationId,
            reservationId,
            reason: 'legacy reservation, balance out of scope',
          }),
        )
      }),
    ).rejects.toMatchObject({ status: 409, body: { error: 'invalid_tracking_state' } })

    const state = await readState(fixture)
    expect(state.quantityReserved).toBe(6)
    expect(state.reservations[0].status).toBe('active')
  })

  it('refuses a direct reserve for an organization outside the actor scope before any lookup', async () => {
    const fixture = await seedFixture('10')
    const otherOrganizationId = randomUUID()

    await expect(
      service.reserveInTransaction(
        activeOrm().em.fork() as EntityManager,
        buildContext(fixture),
        buildReserveInput(fixture, 4, otherOrganizationId),
      ),
    ).rejects.toMatchObject({ status: 403 })

    const state = await readState(fixture)
    expect(state.quantityReserved).toBe(0)
    expect(state.reservations).toHaveLength(0)
  })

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

  it('creates one row and reserves the balance once for two concurrent reserves with the same derived key', async () => {
    const fixture = await seedFixture('10')
    const sourceId = randomUUID()
    const reserveOnce = () =>
      activeOrm().em.fork().transactional((trx) =>
        service.reserveInTransaction(
          trx as EntityManager,
          buildContext(fixture),
          buildReserveInput(fixture, 4, fixture.organizationId, sourceId),
        ),
      )

    const [first, second] = await Promise.all([reserveOnce(), reserveOnce()])

    expect(second.reservationId).toBe(first.reservationId)
    expect([first.idempotentReplay, second.idempotentReplay].sort()).toEqual([false, true])
    const state = await readState(fixture)
    expect(state.quantityReserved).toBe(4)
    expect(state.reservations).toHaveLength(1)
    expect(state.reservations[0].status).toBe('active')
  }, 30_000)

  it('preserves replay and release after warehouse deactivation while refusing a new reservation', async () => {
    const fixture = await seedFixture('10')
    const input = buildReserveInput(fixture, 4)
    const ctx = buildContext(fixture)
    const reserve = (reservationInput: typeof input) => activeOrm().em.fork().transactional((trx) =>
      service.reserveInTransaction(trx as EntityManager, ctx, reservationInput),
    )
    const existing = await reserve(input)

    const em = activeOrm().em.fork()
    const warehouse = await em.findOneOrFail(Warehouse, { id: fixture.warehouseId })
    warehouse.isActive = false
    await em.flush()

    await expect(reserve(input)).resolves.toMatchObject({
      reservationId: existing.reservationId,
      idempotentReplay: true,
      touchedBalances: [],
    })
    await expect(reserve(buildReserveInput(fixture, 3)))
      .rejects.toMatchObject({ status: 409, body: { error: 'insufficient_stock' } })
    const beforeRelease = await readState(fixture)
    expect(beforeRelease.quantityReserved).toBe(4)
    expect(beforeRelease.reservations.map(({ id, status }) => ({ id, status })))
      .toEqual([{ id: existing.reservationId, status: 'active' }])

    await em.transactional((trx) => service.releaseInTransaction(
      trx as EntityManager, ctx, buildReleaseInput(fixture, existing.reservationId, 'manual release'),
    ))
    const afterRelease = await readState(fixture)
    expect(afterRelease.quantityReserved).toBe(0)
    expect(afterRelease.reservations.map(({ id, status }) => ({ id, status })))
      .toEqual([{ id: existing.reservationId, status: 'released' }])
  })

  it('replays the winning row from the savepoint when a row rewritten to the same active key commits after the pre-check, leaving no balance change behind', async () => {
    const fixture = await seedFixture('10')
    const input = buildReserveInput(fixture, 4)
    const idempotencyKey = buildReservationIdempotencyKey({
      sourceType: input.sourceType,
      sourceId: input.sourceId,
      catalogVariantId: input.catalogVariantId,
      warehouseId: input.warehouseId,
      quantity: input.quantity,
    })
    const seedEm = activeOrm().em.fork()
    const winner = seedEm.create(InventoryReservation, {
      tenantId: fixture.tenantId,
      organizationId: fixture.organizationId,
      warehouse: seedEm.getReference(Warehouse, fixture.warehouseId),
      catalogVariantId: fixture.catalogVariantId,
      quantity: '4',
      sourceType: 'manual',
      sourceId: randomUUID(),
      status: 'active',
      idempotencyKey: `seed-${randomUUID()}`,
      metadata: {
        allocatedBuckets: [
          { balanceId: fixture.balanceId, locationId: fixture.locationId, lotId: null, serialNumber: null, quantity: 4 },
        ],
        allocationState: 'reserved',
      },
    })
    const seededBalance = await seedEm.findOneOrFail(InventoryBalance, { id: fixture.balanceId })
    seededBalance.quantityReserved = '4'
    await seedEm.flush()

    let signalLocked: () => void = () => undefined
    let signalCommitWinner: () => void = () => undefined
    const locked = new Promise<void>((resolve) => {
      signalLocked = resolve
    })
    const commitWinner = new Promise<void>((resolve) => {
      signalCommitWinner = resolve
    })
    const rewrite = activeOrm().em.fork().transactional(async (trx) => {
      await trx.execute('select id from wms_inventory_balances where id = ? for update', [fixture.balanceId])
      signalLocked()
      await commitWinner
      await trx.execute(
        'update wms_inventory_reservations set idempotency_key = ?, source_type = ?, source_id = ? where id = ?',
        [idempotencyKey, input.sourceType, input.sourceId, winner.id],
      )
    })
    await locked

    let settled = false
    const loser = activeOrm()
      .em.fork()
      .transactional((trx) => service.reserveInTransaction(trx as EntityManager, buildContext(fixture), input))
      .finally(() => {
        settled = true
      })
    await waitUntilSomeSessionIsBlocked(() => settled)
    expect(settled).toBe(false)

    signalCommitWinner()
    await rewrite
    const result = await loser

    expect(result).toMatchObject({ idempotentReplay: true, reservationId: winner.id, touchedBalances: [] })
    const state = await readState(fixture)
    expect(state.quantityReserved).toBe(4)
    expect(state.reservations).toHaveLength(1)
    expect(state.reservations[0].id).toBe(winner.id)
    expect(state.reservations[0].status).toBe('active')
  }, 30_000)

  it('returns alreadyReleased and changes no balance when the service releases an already released row', async () => {
    const fixture = await seedFixture('10')
    const reserved = await activeOrm().em.fork().transactional((trx) =>
      service.reserveInTransaction(trx as EntityManager, buildContext(fixture), buildReserveInput(fixture, 6)),
    )
    const firstRelease = await activeOrm().em.fork().transactional((trx) =>
      service.releaseInTransaction(
        trx as EntityManager,
        buildContext(fixture),
        buildReleaseInput(fixture, reserved.reservationId, 'first release'),
      ),
    )
    expect(firstRelease.alreadyReleased).toBe(false)
    const afterFirst = await readState(fixture)
    expect(afterFirst.quantityReserved).toBe(0)

    const repeat = await activeOrm().em.fork().transactional((trx) =>
      service.releaseInTransaction(
        trx as EntityManager,
        buildContext(fixture),
        buildReleaseInput(fixture, reserved.reservationId, 'second release'),
      ),
    )

    expect(repeat).toMatchObject({
      reservationId: reserved.reservationId,
      alreadyReleased: true,
      touchedBalances: [],
    })
    const state = await readState(fixture)
    expect(state.quantityReserved).toBe(0)
    expect(state.reservations).toHaveLength(1)
    expect(state.reservations[0].status).toBe('released')
    expect(state.reservations[0].metadata).toEqual(afterFirst.reservations[0].metadata)
    expect((state.reservations[0].metadata as Record<string, unknown>).releasedReason).toBe('first release')
  })

  async function seedReverseOrderedBalancesFixture(): Promise<Fixture & { catalogProductId: string }> {
    const em = activeOrm().em.fork()
    const tenantId = randomUUID()
    const organizationId = randomUUID()
    const catalogVariantId = randomUUID()
    const catalogProductId = randomUUID()
    const [smallerId, largerId] = [randomUUID(), randomUUID()].sort()
    const createdEarlier = new Date(Date.now() - 60_000)
    const createdLater = new Date()
    const warehouse = em.create(Warehouse, { tenantId, organizationId, name: 'Main', code: `WH-${randomUUID()}` })
    const firstLocation = em.create(WarehouseLocation, { tenantId, organizationId, warehouse, code: 'BIN-1', type: 'bin' })
    const secondLocation = em.create(WarehouseLocation, { tenantId, organizationId, warehouse, code: 'BIN-2', type: 'bin' })
    const earlierBalance = em.create(InventoryBalance, {
      id: largerId,
      tenantId,
      organizationId,
      warehouse,
      location: firstLocation,
      catalogVariantId,
      quantityOnHand: '2',
      quantityReserved: '0',
      quantityAllocated: '0',
      createdAt: createdEarlier,
    })
    em.create(InventoryBalance, {
      id: smallerId,
      tenantId,
      organizationId,
      warehouse,
      location: secondLocation,
      catalogVariantId,
      quantityOnHand: '3',
      quantityReserved: '0',
      quantityAllocated: '0',
      createdAt: createdLater,
    })
    await em.flush()
    await em.execute(
      'insert into catalog_product_variants (id, product_id, tenant_id, organization_id) values (?, ?, ?, ?)',
      [catalogVariantId, catalogProductId, tenantId, organizationId],
    )
    return {
      tenantId,
      organizationId,
      warehouseId: warehouse.id,
      balanceId: earlierBalance.id,
      locationId: firstLocation.id,
      catalogVariantId,
      catalogProductId,
    }
  }

  function isDeadlock(reason: unknown): boolean {
    if (!reason || typeof reason !== 'object') return false
    const code = (reason as { code?: unknown }).code
    const message = (reason as { message?: unknown }).message
    return code === '40P01' || (typeof message === 'string' && message.includes('deadlock detected'))
  }

  it('serializes the checkout gate against a concurrent direct reserve without a deadlock or an oversell', async () => {
    for (let iteration = 0; iteration < 6; iteration += 1) {
      const fixture = await seedReverseOrderedBalancesFixture()
      const balanceRows = await activeOrm().em.fork().find(InventoryBalance, { tenantId: fixture.tenantId })
      const sortedById = [...balanceRows].sort((left, right) => (left.id < right.id ? -1 : 1))
      const sortedByCreatedAt = [...balanceRows].sort((left, right) => left.createdAt.getTime() - right.createdAt.getTime())
      expect(sortedById.map((row) => row.id)).toEqual(sortedByCreatedAt.map((row) => row.id).reverse())

      const runGate = () =>
        activeOrm().em.fork().transactional((trx) =>
          service.reserveLinesForCheckout(trx as EntityManager, buildContext(fixture), {
            scope: { tenantId: fixture.tenantId, organizationId: fixture.organizationId },
            lines: [
              {
                key: 'line-1',
                catalogProductId: fixture.catalogProductId,
                catalogVariantId: fixture.catalogVariantId,
                quantity: 3,
                mode: 'exact',
              },
            ],
            sourceType: 'checkout',
            sourceId: randomUUID(),
            holdId: randomUUID(),
            expiresAt: new Date(Date.now() + 15 * 60_000),
            warehouseIds: null,
          }),
        )
      const runDirectReserve = () =>
        activeOrm().em.fork().transactional((trx) =>
          service.reserveInTransaction(trx as EntityManager, buildContext(fixture), buildReserveInput(fixture, 3)),
        )
      const gateStartsFirst = iteration % 2 === 0
      const directFirst = gateStartsFirst ? null : runDirectReserve()
      const gatePromise = runGate()
      const directPromise = directFirst ?? runDirectReserve()
      const [gateOutcome, directOutcome] = await Promise.allSettled([gatePromise, directPromise])

      for (const outcome of [gateOutcome, directOutcome]) {
        if (outcome.status === 'rejected') expect(isDeadlock(outcome.reason)).toBe(false)
      }
      if (gateOutcome.status === 'rejected') throw gateOutcome.reason
      const gateWon = gateOutcome.value.ok
      if (!gateOutcome.value.ok) {
        expect(gateOutcome.value.lines).toEqual([{ key: 'line-1', requested: 3, sellable: 2 }])
      }
      const directWon = directOutcome.status === 'fulfilled'
      if (directOutcome.status === 'rejected') {
        expect(directOutcome.reason).toMatchObject({ status: 409, body: { error: 'insufficient_stock' } })
      }
      expect([gateWon, directWon].filter(Boolean)).toHaveLength(1)

      const em = activeOrm().em.fork()
      const balances = await em.find(InventoryBalance, { tenantId: fixture.tenantId })
      const activeReservations = await em.find(InventoryReservation, { tenantId: fixture.tenantId, status: 'active' })
      const reservedTotal = balances.reduce((sum, balance) => sum + Number(balance.quantityReserved), 0)
      for (const balance of balances) {
        expect(Number(balance.quantityReserved)).toBeLessThanOrEqual(Number(balance.quantityOnHand))
      }
      expect(reservedTotal).toBe(3)
      expect(activeReservations.reduce((sum, reservation) => sum + Number(reservation.quantity), 0)).toBe(reservedTotal)
      expect(activeReservations.every((reservation) => reservation.sourceType === (gateWon ? 'checkout' : 'order'))).toBe(true)
    }
  }, 60_000)

  it('decrements the balance once and reports alreadyReleased for the loser of two concurrent releases', async () => {
    const fixture = await seedFixture('10')
    const reserved = await activeOrm().em.fork().transactional((trx) =>
      service.reserveInTransaction(trx as EntityManager, buildContext(fixture), buildReserveInput(fixture, 4)),
    )
    expect((await readState(fixture)).quantityReserved).toBe(4)
    const releaseOnce = () =>
      activeOrm().em.fork().transactional((trx) =>
        service.releaseInTransaction(
          trx as EntityManager,
          buildContext(fixture),
          buildReleaseInput(fixture, reserved.reservationId, 'race'),
        ),
      )

    const [first, second] = await Promise.all([releaseOnce(), releaseOnce()])

    expect([Boolean(first.alreadyReleased), Boolean(second.alreadyReleased)].sort()).toEqual([false, true])
    const loser = first.alreadyReleased ? first : second
    expect(loser.touchedBalances).toEqual([])
    const state = await readState(fixture)
    expect(state.quantityReserved).toBe(0)
    expect(state.reservations).toHaveLength(1)
    expect(state.reservations[0].status).toBe('released')
  }, 30_000)

  async function seedTwoWarehouseConversionFixture() {
    const em = activeOrm().em.fork()
    const tenantId = randomUUID()
    const organizationId = randomUUID()
    const catalogVariantId = randomUUID()
    const catalogProductId = randomUUID()
    const [smallerWarehouseId, largerWarehouseId] = [randomUUID(), randomUUID()].sort()
    const [smallerBalanceId, largerBalanceId] = [randomUUID(), randomUUID()].sort()
    const createdEarlier = new Date(Date.now() - 60_000)
    const createdLater = new Date()
    const warehouseA = em.create(Warehouse, {
      id: largerWarehouseId,
      tenantId,
      organizationId,
      name: 'A',
      code: `WH-A-${randomUUID()}`,
      isPrimary: true,
      createdAt: createdEarlier,
    })
    const warehouseB = em.create(Warehouse, {
      id: smallerWarehouseId,
      tenantId,
      organizationId,
      name: 'B',
      code: `WH-B-${randomUUID()}`,
      createdAt: createdLater,
    })
    const locationA = em.create(WarehouseLocation, { tenantId, organizationId, warehouse: warehouseA, code: 'BIN-A', type: 'bin' })
    const locationB = em.create(WarehouseLocation, { tenantId, organizationId, warehouse: warehouseB, code: 'BIN-B', type: 'bin' })
    em.create(InventoryBalance, {
      id: largerBalanceId,
      tenantId,
      organizationId,
      warehouse: warehouseA,
      location: locationA,
      catalogVariantId,
      quantityOnHand: '5',
      quantityReserved: '0',
      quantityAllocated: '0',
      createdAt: createdEarlier,
    })
    em.create(InventoryBalance, {
      id: smallerBalanceId,
      tenantId,
      organizationId,
      warehouse: warehouseB,
      location: locationB,
      catalogVariantId,
      quantityOnHand: '5',
      quantityReserved: '0',
      quantityAllocated: '0',
      createdAt: createdLater,
    })
    await em.flush()
    await em.execute(
      'insert into catalog_product_variants (id, product_id, tenant_id, organization_id) values (?, ?, ?, ?)',
      [catalogVariantId, catalogProductId, tenantId, organizationId],
    )
    const fixture: Fixture & { catalogProductId: string; warehouseBId: string } = {
      tenantId,
      organizationId,
      warehouseId: warehouseA.id,
      warehouseBId: warehouseB.id,
      balanceId: largerBalanceId,
      locationId: locationA.id,
      catalogVariantId,
      catalogProductId,
    }
    return fixture
  }

  it('plans checkout reservations using stock at active warehouses', async () => {
    const fixture = await seedTwoWarehouseConversionFixture()
    const em = activeOrm().em.fork()
    const warehouse = await em.findOneOrFail(Warehouse, { id: fixture.warehouseId })
    warehouse.isActive = false
    warehouse.isPrimary = false
    await em.flush()

    const scope = { tenantId: fixture.tenantId, organizationId: fixture.organizationId }
    const result = await em.transactional((trx) => service.reserveLinesForCheckout(trx as EntityManager, buildContext(fixture), {
      scope,
      lines: [{ key: 'line-1', catalogProductId: fixture.catalogProductId, catalogVariantId: fixture.catalogVariantId, quantity: 3, mode: 'exact' }],
      sourceType: 'checkout',
      sourceId: randomUUID(),
      holdId: randomUUID(),
    }))

    expect(result).toMatchObject({
      ok: true,
      lines: [{ key: 'line-1', sellable: 5, heldQuantity: 3 }],
    })
    const state = await readState(fixture)
    expect(state.quantityReserved).toBe(0)
    expect(state.reservations.map((reservation) => reservation.warehouse.id)).toEqual([fixture.warehouseBId])
  })

  it('never holds more than the order needs when a standalone conversion races the order reserve across two warehouses', async () => {
    for (let iteration = 0; iteration < 6; iteration += 1) {
      const fixture = await seedTwoWarehouseConversionFixture()
      const scope = { tenantId: fixture.tenantId, organizationId: fixture.organizationId }
      const sessionId = randomUUID()
      const holdId = randomUUID()
      const orderId = randomUUID()
      const gate = await activeOrm().em.fork().transactional((trx) =>
        service.reserveLinesForCheckout(trx as EntityManager, buildContext(fixture), {
          scope,
          lines: [{ key: 'line-1', catalogProductId: fixture.catalogProductId, catalogVariantId: fixture.catalogVariantId, quantity: 3, mode: 'exact' }],
          sourceType: 'checkout',
          sourceId: sessionId,
          holdId,
          expiresAt: new Date(Date.now() + 15 * 60_000),
          warehouseIds: [fixture.warehouseId],
        }),
      )
      if (!gate.ok) throw new Error('[internal] checkout gate refused the fixture')
      const [checkoutRowId] = gate.lines[0].reservationIds

      const runConversion = () =>
        activeOrm().em.fork().transactional((trx) =>
          service.convertInTransaction(trx as EntityManager, buildContext(fixture), {
            ...scope,
            reservationId: checkoutRowId,
            sourceType: 'order',
            sourceId: orderId,
            expectedSourceId: sessionId,
            holdId,
          }),
        )
      const runOrderReserve = () =>
        activeOrm().em.fork().transactional((trx) =>
          service.reserveIfNeededInTransaction(
            trx as EntityManager,
            buildContext(fixture),
            inventoryReservationCreateSchema.parse({
              ...scope,
              warehouseId: fixture.warehouseBId,
              catalogVariantId: fixture.catalogVariantId,
              quantity: 3,
              sourceType: 'order',
              sourceId: orderId,
              priorReservationCount: 0,
              requiredQuantity: 3,
            }),
          ),
        )
      const conversionFirst = iteration % 2 === 0
      const first = conversionFirst ? runConversion() : runOrderReserve()
      const second = conversionFirst ? runOrderReserve() : runConversion()
      const outcomes = await Promise.allSettled([first, second])
      for (const outcome of outcomes) {
        if (outcome.status === 'rejected') {
          expect(isDeadlock(outcome.reason)).toBe(false)
          throw outcome.reason
        }
      }

      const em = activeOrm().em.fork()
      const active = await em.find(InventoryReservation, { tenantId: fixture.tenantId, status: 'active' })
      const balances = await em.find(InventoryBalance, { tenantId: fixture.tenantId })
      expect(active.every((row) => row.sourceType === 'order' && row.sourceId === orderId)).toBe(true)
      expect(active.reduce((sum, row) => sum + Number(row.quantity), 0)).toBe(3)
      expect(balances.reduce((sum, balance) => sum + Number(balance.quantityReserved), 0)).toBe(3)
    }
  }, 90_000)

  function buildCommandContext(fixture: Pick<Fixture, 'tenantId' | 'organizationId'>): CommandRuntimeContext {
    return {
      container: {
        resolve: (name: string) => {
          if (name === 'em') return activeOrm().em
          if (name === 'rbacService') return { userHasAllFeatures: async () => true }
          if (name === 'dataEngine') {
            return {
              setCustomFields: jest.fn(async () => undefined),
              markOrmEntityChange: jest.fn(),
              flushOrmEntityChanges: jest.fn(async () => undefined),
            }
          }
          throw new Error(`[internal] unexpected resolve: ${name}`)
        },
      },
      auth: { sub: randomUUID(), tenantId: fixture.tenantId, orgId: fixture.organizationId },
      organizationScope: null,
      selectedOrganizationId: fixture.organizationId,
      organizationIds: [fixture.organizationId],
    } as unknown as CommandRuntimeContext
  }

  it('allows concurrent stock writes in the same warehouse under PESSIMISTIC_READ without blocking each other', async () => {
    const fixture = await seedFixture('10')
    const em = activeOrm().em.fork()
    const secondVariantId = randomUUID()
    const secondLocation = em.create(WarehouseLocation, {
      tenantId: fixture.tenantId,
      organizationId: fixture.organizationId,
      warehouse: em.getReference(Warehouse, fixture.warehouseId),
      code: 'BIN-CONCURRENT',
      type: 'bin',
    })
    em.create(InventoryBalance, {
      tenantId: fixture.tenantId,
      organizationId: fixture.organizationId,
      warehouse: em.getReference(Warehouse, fixture.warehouseId),
      location: secondLocation,
      catalogVariantId: secondVariantId,
      quantityOnHand: '10',
      quantityReserved: '0',
      quantityAllocated: '0',
    })
    await em.flush()
    await em.execute(
      'insert into catalog_product_variants (id, tenant_id, organization_id) values (?, ?, ?)',
      [secondVariantId, fixture.tenantId, fixture.organizationId],
    )

    const scope = { tenantId: fixture.tenantId, organizationId: fixture.organizationId }
    const holder = activeOrm().em.fork()
    await holder.begin()
    try {
      await requireWarehouse(holder, buildContext(fixture), fixture.warehouseId, scope)
      // While holder keeps FOR SHARE open on the warehouse, a reservation on a
      // different variant in the same warehouse must acquire FOR SHARE and commit.
      const reserved = await activeOrm().em.fork().transactional((trx) =>
        service.reserveInTransaction(
          trx as EntityManager,
          buildContext(fixture),
          inventoryReservationCreateSchema.parse({
            ...scope,
            warehouseId: fixture.warehouseId,
            catalogVariantId: secondVariantId,
            quantity: 3,
            sourceType: 'order',
            sourceId: randomUUID(),
          }),
        ),
      )
      expect(reserved.idempotentReplay).toBe(false)
      await holder.commit()
    } finally {
      if (holder.isInTransaction()) await holder.rollback()
    }
  }, 30_000)

  it('executes concurrent opposite-direction moves move(A -> B) and move(B -> A) with zero PostgreSQL deadlocks', async () => {
    for (let iteration = 0; iteration < 6; iteration += 1) {
      const em = activeOrm().em.fork()
      const tenantId = randomUUID()
      const organizationId = randomUUID()
      const catalogVariantId = randomUUID()
      const warehouse = em.create(Warehouse, { tenantId, organizationId, name: 'Main', code: `WH-${randomUUID()}` })
      const locationA = em.create(WarehouseLocation, { tenantId, organizationId, warehouse, code: 'BIN-A', type: 'bin' })
      const locationB = em.create(WarehouseLocation, { tenantId, organizationId, warehouse, code: 'BIN-B', type: 'bin' })
      const createdEarlier = new Date(Date.now() - 60_000)
      const createdLater = new Date()
      const balanceA = em.create(InventoryBalance, {
        tenantId,
        organizationId,
        warehouse,
        location: locationA,
        catalogVariantId,
        quantityOnHand: '10',
        quantityReserved: '0',
        quantityAllocated: '0',
        createdAt: createdEarlier,
      })
      const balanceB = em.create(InventoryBalance, {
        tenantId,
        organizationId,
        warehouse,
        location: locationB,
        catalogVariantId,
        quantityOnHand: '10',
        quantityReserved: '0',
        quantityAllocated: '0',
        createdAt: createdLater,
      })
      await em.flush()
      await em.execute(
        'insert into catalog_product_variants (id, tenant_id, organization_id) values (?, ?, ?)',
        [catalogVariantId, tenantId, organizationId],
      )

      const fixture: Fixture = {
        tenantId,
        organizationId,
        warehouseId: warehouse.id,
        balanceId: balanceA.id,
        locationId: locationA.id,
        catalogVariantId,
      }
      const moveAToB = () =>
        activeOrm().em.fork().transactional((trx) =>
          applyInventoryMoveInTransaction(
            trx as EntityManager,
            buildContext(fixture),
            inventoryMoveSchema.parse({
              tenantId,
              organizationId,
              warehouseId: warehouse.id,
              fromLocationId: locationA.id,
              toLocationId: locationB.id,
              catalogVariantId,
              quantity: 2,
              reason: 'Move A to B',
              referenceId: randomUUID(),
              performedBy: randomUUID(),
            }),
          ),
        )
      const moveBToA = () =>
        activeOrm().em.fork().transactional((trx) =>
          applyInventoryMoveInTransaction(
            trx as EntityManager,
            buildContext(fixture),
            inventoryMoveSchema.parse({
              tenantId,
              organizationId,
              warehouseId: warehouse.id,
              fromLocationId: locationB.id,
              toLocationId: locationA.id,
              catalogVariantId,
              quantity: 3,
              reason: 'Move B to A',
              referenceId: randomUUID(),
              performedBy: randomUUID(),
            }),
          ),
        )

      const first = iteration % 2 === 0 ? moveAToB() : moveBToA()
      const second = iteration % 2 === 0 ? moveBToA() : moveAToB()
      const outcomes = await Promise.allSettled([first, second])
      for (const outcome of outcomes) {
        if (outcome.status === 'rejected') {
          expect(isDeadlock(outcome.reason)).toBe(false)
          throw outcome.reason
        }
      }

      const verifyEm = activeOrm().em.fork()
      const finalA = await verifyEm.findOneOrFail(InventoryBalance, { id: balanceA.id })
      const finalB = await verifyEm.findOneOrFail(InventoryBalance, { id: balanceB.id })
      expect(Number(finalA.quantityOnHand)).toBe(11)
      expect(Number(finalB.quantityOnHand)).toBe(9)
    }
  }, 60_000)

  it('executes concurrent putaway.complete (newer staging -> older bin) and reserve with zero PostgreSQL deadlocks', async () => {
    const completeCommand = commandRegistry.get('wms.putaway-tasks.complete')
    if (!completeCommand) throw new Error('[internal] wms.putaway-tasks.complete command missing')

    for (let iteration = 0; iteration < 6; iteration += 1) {
      const em = activeOrm().em.fork()
      const tenantId = randomUUID()
      const organizationId = randomUUID()
      const catalogVariantId = randomUUID()
      const warehouse = em.create(Warehouse, { tenantId, organizationId, name: 'Main', code: `WH-${randomUUID()}` })
      const binLocation = em.create(WarehouseLocation, { id: randomUUID(), tenantId, organizationId, warehouse, code: 'BIN-1', type: 'bin' })
      const stagingLocation = em.create(WarehouseLocation, { id: randomUUID(), tenantId, organizationId, warehouse, code: 'STG-1', type: 'staging' })
      const createdEarlier = new Date(Date.now() - 60_000)
      const createdLater = new Date()
      const binBalance = em.create(InventoryBalance, {
        tenantId,
        organizationId,
        warehouse,
        location: binLocation,
        catalogVariantId,
        quantityOnHand: '5',
        quantityReserved: '0',
        quantityAllocated: '0',
        createdAt: createdEarlier,
      })
      const stagingBalance = em.create(InventoryBalance, {
        tenantId,
        organizationId,
        warehouse,
        location: stagingLocation,
        catalogVariantId,
        quantityOnHand: '4',
        quantityReserved: '0',
        quantityAllocated: '0',
        createdAt: createdLater,
      })
      const putawayTask = em.create(PutawayTask, {
        tenantId,
        organizationId,
        warehouse,
        catalogVariantId,
        sourceLocationId: stagingLocation.id,
        targetLocationId: binLocation.id,
        quantity: '4',
        status: 'open',
      })
      await em.flush()
      await em.execute(
        'insert into catalog_product_variants (id, tenant_id, organization_id) values (?, ?, ?)',
        [catalogVariantId, tenantId, organizationId],
      )

      const fixture: Fixture = {
        tenantId,
        organizationId,
        warehouseId: warehouse.id,
        balanceId: binBalance.id,
        locationId: binLocation.id,
        catalogVariantId,
      }
      const runPutaway = () =>
        completeCommand.execute(
          {
            id: putawayTask.id,
            tenantId,
            organizationId,
            targetLocationId: binLocation.id,
            confirmedQuantity: 4,
            performedBy: randomUUID(),
          },
          buildCommandContext(fixture),
        )
      const runReserve = () =>
        activeOrm().em.fork().transactional((trx) =>
          service.reserveInTransaction(trx as EntityManager, buildContext(fixture), buildReserveInput(fixture, 3)),
        )

      const first = iteration % 2 === 0 ? runPutaway() : runReserve()
      const second = iteration % 2 === 0 ? runReserve() : runPutaway()
      const outcomes = await Promise.allSettled([first, second])
      for (const outcome of outcomes) {
        if (outcome.status === 'rejected') {
          expect(isDeadlock(outcome.reason)).toBe(false)
          throw outcome.reason
        }
      }

      const verifyEm = activeOrm().em.fork()
      const finalBin = await verifyEm.findOneOrFail(InventoryBalance, { id: binBalance.id })
      const finalStaging = await verifyEm.findOneOrFail(InventoryBalance, { id: stagingBalance.id })
      const finalTask = await verifyEm.findOneOrFail(PutawayTask, { id: putawayTask.id })
      expect(Number(finalBin.quantityOnHand)).toBe(9)
      expect(Number(finalBin.quantityReserved)).toBe(3)
      expect(Number(finalStaging.quantityOnHand)).toBe(0)
      expect(finalTask.status).toBe('done')
    }
  }, 60_000)

  it('strictly serializes deleteWarehouse against an active stock write holding PESSIMISTIC_READ', async () => {
    const deleteCommand = commandRegistry.get('wms.warehouses.delete')
    if (!deleteCommand) throw new Error('[internal] wms.warehouses.delete command missing')

    const fixture = await seedFixture('0')
    const scope = { tenantId: fixture.tenantId, organizationId: fixture.organizationId }
    const writer = activeOrm().em.fork()
    await writer.begin()
    try {
      await requireWarehouse(writer, buildContext(fixture), fixture.warehouseId, scope)
      const balance = await writer.findOneOrFail(InventoryBalance, { id: fixture.balanceId })
      balance.quantityOnHand = '4'
      await writer.flush()

      let settled = false
      const deleteAttempt = deleteCommand
        .execute({ id: fixture.warehouseId }, buildCommandContext(fixture))
        .catch((error: unknown) => error)
        .finally(() => { settled = true })

      await waitUntilSomeSessionIsBlocked(() => settled)
      expect(settled).toBe(false)

      await writer.commit()
      expect(await deleteAttempt).toMatchObject({ status: 409, body: { code: 'warehouse_has_stock' } })
      const persistedWarehouse = await activeOrm().em.fork().findOneOrFail(Warehouse, { id: fixture.warehouseId })
      expect(persistedWarehouse.deletedAt).toBeNull()
    } finally {
      if (writer.isInTransaction()) await writer.rollback()
    }
  }, 30_000)

  it('strictly serializes updateWarehouse(isActive: false) against concurrent reservation PESSIMISTIC_READ', async () => {
    const fixture = await seedFixture('10')
    const updater = activeOrm().em.fork()
    await updater.begin()
    try {
      // Mirrors updateWarehouseCommand's UPDATE acquiring FOR NO KEY UPDATE on wms_warehouses.
      await updater.execute(
        'update wms_warehouses set is_active = false, is_primary = false where id = ?',
        [fixture.warehouseId],
      )

      let settled = false
      const reserveAttempt = activeOrm().em.fork().transactional((trx) =>
        service.reserveInTransaction(trx as EntityManager, buildContext(fixture), buildReserveInput(fixture, 3)),
      ).catch((error: unknown) => error).finally(() => { settled = true })

      await waitUntilSomeSessionIsBlocked(() => settled)
      expect(settled).toBe(false)

      await updater.commit()
      expect(await reserveAttempt).toMatchObject({ status: 409, body: { error: 'insufficient_stock' } })
      const state = await readState(fixture)
      expect(state.quantityReserved).toBe(0)
      expect(state.reservations).toHaveLength(0)
    } finally {
      if (updater.isInTransaction()) await updater.rollback()
    }
  }, 30_000)
})
