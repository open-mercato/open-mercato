/**
 * Real-PostgreSQL race harness for the two `wms.inventory.release` findings
 * from the #10896 review:
 *  - a trim that releases only the excess off a reservation is serialized by
 *    the same pessimistic lock a full release takes, so a second trim
 *    attempt racing the first with a now-stale demand figure is rejected
 *    instead of over-releasing or double-counting;
 *  - a release that asks to reject on allocation is serialized against a
 *    concurrent allocate on the same reservation, so a picker who allocates
 *    the reservation first is never silently released out from under.
 *
 * OM_PG_INTEGRATION=1 provisions a disposable PostgreSQL container in the
 * core CI job. Ordinary unit runs skip this suite. For a manual run, supply
 * an empty throwaway loopback database named with a race/test segment via
 * OM_WMS_RACE_DATABASE_URL:
 *
 *   docker run -d --rm --name om-wms-race -e POSTGRES_PASSWORD=race -e POSTGRES_USER=race \
 *     -e POSTGRES_DB=race -p 55474:5432 postgres:16-alpine
 *   OM_WMS_RACE_DATABASE_URL=postgres://race:race@127.0.0.1:55474/race \
 *     yarn workspace @open-mercato/core jest inventory-actions.release-trim-race.integration
 */
import 'reflect-metadata'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { ReflectMetadataProvider } from '@mikro-orm/decorators/legacy'
import { MikroORM, type EntityManager } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import { emitCrudSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import {
  InventoryBalance, InventoryLot, InventoryMovement, InventoryReservation, ProductInventoryProfile, Warehouse, WarehouseLocation,
} from '../../data/entities'
import { emitWmsEvent } from '../../events'
import { applyInventoryReceiveInTransaction } from '../inventory-actions'
import '../configuration'
import { WmsReservationService } from '../../lib/wmsReservationService'

jest.mock('../../events', () => ({ emitWmsEvent: jest.fn(async () => undefined) }))
jest.mock('@open-mercato/shared/lib/commands/helpers', () => ({
  emitCrudSideEffects: jest.fn(async () => undefined),
}))

const MANUAL_DATABASE_URL = process.env.OM_WMS_RACE_DATABASE_URL ?? ''
const ROUNDS = Number(process.env.OM_WMS_RACE_ROUNDS ?? '20')
const TENANT_ID = '00000000-0000-4000-8000-0000000000bb'
const ORG_ID = '00000000-0000-4000-8000-0000000000cc'

const describeWithDatabase = process.env.OM_PG_INTEGRATION === '1' || MANUAL_DATABASE_URL ? describe : describe.skip

let orm: MikroORM
let postgres: StartedTestContainer | undefined

function validateManualDatabaseUrl(value: string): string {
  const url = new URL(value)
  const database = url.pathname.slice(1)
  if (
    !['postgres:', 'postgresql:'].includes(url.protocol)
    || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    || url.search
    || !/^[a-z][a-z0-9_-]*$/i.test(database)
    || !/(?:^|[_-])(?:race|test)(?:[_-]|$)/i.test(database)
  ) {
    throw new Error('[internal] race database must be an empty throwaway loopback PostgreSQL database with a race/test name and no URL query')
  }
  return value
}

function createCtx(em: EntityManager): CommandRuntimeContext {
  return {
    container: {
      resolve: <T,>(name: string): T => {
        if (name === 'em') return em as unknown as T
        if (name === 'dataEngine') return {} as T
        if (name === 'wmsReservationService') return new WmsReservationService() as unknown as T
        throw new Error(`[internal] unexpected resolve ${name}`)
      },
    },
    auth: null,
    organizationScope: null,
    selectedOrganizationId: ORG_ID,
    organizationIds: [ORG_ID],
  } as unknown as CommandRuntimeContext
}

async function release(input: Record<string, unknown>, key?: string) {
  const handler = commandRegistry.get('wms.inventory.release')!
  const ctx = createCtx(orm.em)
  if (key) ctx.request = new Request('http://localhost/api/wms/inventory/release', { headers: { 'Idempotency-Key': key } })
  return handler.execute!({ organizationId: ORG_ID, tenantId: TENANT_ID, ...input }, ctx)
}

async function allocate(input: Record<string, unknown>) {
  const handler = commandRegistry.get('wms.inventory.allocate')!
  return handler.execute!({ organizationId: ORG_ID, tenantId: TENANT_ID, ...input }, createCtx(orm.em))
}

async function seedWarehouseAndLocation() {
  const em = orm.em.fork()
  const warehouse = em.create(Warehouse, {
    organizationId: ORG_ID,
    tenantId: TENANT_ID,
    name: 'Race warehouse',
    code: `RACE-WH-${randomUUID()}`,
  })
  const location = em.create(WarehouseLocation, {
    organizationId: ORG_ID,
    tenantId: TENANT_ID,
    warehouse,
    code: `RACE-BIN-${randomUUID()}`,
    type: 'bin',
  })
  await em.persist([warehouse, location]).flush()
  return { warehouseId: warehouse.id, locationId: location.id }
}

async function seedReservation(warehouseId: string, locationId: string, quantity: number) {
  const em = orm.em.fork()
  const catalogVariantId = randomUUID()
  const balance = em.create(InventoryBalance, {
    organizationId: ORG_ID,
    tenantId: TENANT_ID,
    warehouse: em.getReference(Warehouse, warehouseId),
    location: em.getReference(WarehouseLocation, locationId),
    catalogVariantId,
    quantityOnHand: String(quantity),
    quantityReserved: String(quantity),
    quantityAllocated: '0',
  })
  await em.persist(balance).flush()
  const reservation = em.create(InventoryReservation, {
    organizationId: ORG_ID,
    tenantId: TENANT_ID,
    warehouse: em.getReference(Warehouse, warehouseId),
    catalogVariantId,
    quantity: String(quantity),
    sourceType: 'order',
    sourceId: randomUUID(),
    status: 'active',
    metadata: {
      allocatedBuckets: [
        { balanceId: balance.id, locationId, lotId: null, serialNumber: null, quantity },
      ],
      allocationState: 'reserved',
    },
  })
  await em.persist(reservation).flush()
  return { reservationId: reservation.id, balanceId: balance.id }
}

async function readBalance(balanceId: string): Promise<InventoryBalance> {
  return orm.em.fork().findOneOrFail(InventoryBalance, { id: balanceId })
}

async function readReservation(reservationId: string): Promise<InventoryReservation> {
  return orm.em.fork().findOneOrFail(InventoryReservation, { id: reservationId })
}

async function seedLot() {
  const em = orm.em.fork()
  const scope = { tenantId: TENANT_ID, organizationId: ORG_ID }
  const { warehouseId, locationId } = await seedWarehouseAndLocation()
  const catalogVariantId = randomUUID()
  await em.execute(
    'insert into catalog_product_variants (id, product_id, organization_id, tenant_id) values (?, ?, ?, ?)',
    [catalogVariantId, randomUUID(), ORG_ID, TENANT_ID],
  )
  const lot = em.create(InventoryLot, {
    ...scope, catalogVariantId, sku: randomUUID(), lotNumber: randomUUID(), status: 'available',
  })
  const other = em.create(WarehouseLocation, {
    ...scope, warehouse: em.getReference(Warehouse, warehouseId), code: 'OTHER', type: 'bin',
  })
  await em.flush()
  const ctx = createCtx(orm.em)
  const base = { ...scope, warehouseId, catalogVariantId }
  const receive = (by: 'id' | 'number', destination = locationId, receivedAt?: Date) => orm.em.fork().transactional(
    (trx) => applyInventoryReceiveInTransaction(trx, ctx, {
      ...base,
      locationId: destination,
      ...(by === 'id' ? { lotId: lot.id } : { lotNumber: lot.lotNumber }),
      referenceType: 'manual',
      referenceId: randomUUID(),
      performedBy: randomUUID(),
      receivedAt,
      quantity: 6,
    }),
  )
  const reserve = () => new WmsReservationService().reserveInTransaction(orm.em.fork(), ctx, {
    ...base, quantity: 5, sourceType: 'manual', sourceId: randomUUID(), strategy: 'fefo',
  })
  const remove = () => commandRegistry.get('wms.lots.delete')!.execute({ id: lot.id }, ctx)
  return { ctx, lot, base, locationId, other, receive, reserve, remove }
}

async function waitForBlockedTransactions(count: number) {
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    const [row] = await orm.em.execute<Array<{ waiting: number }>>(
      'select count(*)::int as waiting from pg_stat_activity where datname = current_database() and cardinality(pg_blocking_pids(pid)) > 0',
    )
    if (row.waiting >= count) return
    await delay(20)
  }
  throw new Error('[internal] Timed out waiting for the competing transactions to block')
}

describeWithDatabase('wms.inventory.release vs trim/allocate contenders (real Postgres)', () => {
  beforeAll(async () => {
    let clientUrl: string
    if (MANUAL_DATABASE_URL) {
      clientUrl = validateManualDatabaseUrl(MANUAL_DATABASE_URL)
    } else {
      const { GenericContainer, Wait } = await import('testcontainers')
      postgres = await new GenericContainer('postgres:16-alpine')
        .withEnvironment({ POSTGRES_DB: 'race', POSTGRES_USER: 'race', POSTGRES_PASSWORD: 'race' })
        .withExposedPorts(5432)
        .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
        .withStartupTimeout(60_000)
        .start()
      clientUrl = `postgresql://race:race@${postgres.getHost()}:${postgres.getMappedPort(5432)}/race`
    }
    orm = await MikroORM.init({
      clientUrl,
      entities: [Warehouse, WarehouseLocation, InventoryLot, InventoryBalance, InventoryMovement, InventoryReservation, ProductInventoryProfile],
      metadataProvider: ReflectMetadataProvider,
      allowGlobalContext: true,
      debug: false,
      pool: { min: 0, max: 10 },
    })
    await orm.schema.create()
    await orm.em.execute(
      'create table catalog_product_variants (id uuid primary key, product_id uuid, organization_id uuid not null, tenant_id uuid not null, deleted_at timestamptz)',
    )
  }, 120_000)

  afterAll(async () => {
    try {
      await orm?.close(true)
    } finally {
      await postgres?.stop({ timeout: 10_000 })
    }
  }, 30_000)

  it.each(['id', 'number'] as const)('serializes receipt by lot %s and deletion in both lock orders', async (by) => {
    for (const first of ['delete', 'receive']) {
      const { lot, receive, remove } = await seedLot()
      const blocker = orm.em.fork()
      const contenders: Array<Promise<unknown>> = []
      await blocker.begin()
      try {
        await blocker.execute('select id from wms_inventory_lots where id = ? for update', [lot.id])
        contenders.push(Promise.resolve(first === 'delete' ? remove() : receive(by)))
        await waitForBlockedTransactions(1)
        contenders.push(Promise.resolve(first === 'delete' ? receive(by) : remove()))
        await waitForBlockedTransactions(2)
      } finally {
        await blocker.rollback()
      }
      const [winner, loser] = await Promise.allSettled(contenders)
      expect(winner.status).toBe('fulfilled')
      const stored = await orm.em.fork().findOneOrFail(InventoryLot, lot.id)
      const balances = await orm.em.fork().find(InventoryBalance, { lot: lot.id })
      if (first === 'delete') {
        expect(loser).toMatchObject({ status: 'rejected', reason: { status: 404 } })
        expect(stored.deletedAt).toBeTruthy()
        expect(balances).toHaveLength(0)
      } else {
        expect(loser).toMatchObject({ status: 'rejected', reason: { status: 409, body: { code: 'lot_has_stock' } } })
        expect(stored.deletedAt).toBeNull()
        expect(Number(balances[0].quantityOnHand)).toBe(6)
      }
    }
  })

  it('keeps stocked lots movable after create undo and reassignment are refused', async () => {
    const { ctx, base, lot, locationId, other, receive } = await seedLot()
    await receive('id')
    const after = { ...base, id: lot.id }
    const blocked = { status: 409, body: { code: 'lot_has_stock' } }
    await expect(commandRegistry.get('wms.lots.create')!.undo!({ input: {}, ctx, logEntry: { snapshotAfter: after } }))
      .rejects.toMatchObject(blocked)
    await expect(commandRegistry.get('wms.lots.update')!.execute({ id: lot.id, catalogVariantId: randomUUID() }, ctx))
      .rejects.toMatchObject(blocked)
    await commandRegistry.get('wms.inventory.move')!.execute({
      ...base, lotId: lot.id, fromLocationId: locationId, toLocationId: other.id, quantity: 6,
      reason: 'relocate', referenceId: randomUUID(), performedBy: randomUUID(),
    }, ctx)
    const moved = await orm.em.fork().findOneOrFail(InventoryBalance, { lot: lot.id, location: other.id })
    expect(Number(moved.quantityOnHand)).toBe(6)
  })

  it('protects a lot referenced only by an active multi-lot reservation even when balances have drifted', async () => {
    const { lot, base, remove } = await seedLot()
    const em = orm.em.fork()
    const reservation = em.create(InventoryReservation, {
      tenantId: base.tenantId, organizationId: base.organizationId, catalogVariantId: base.catalogVariantId,
      warehouse: em.getReference(Warehouse, base.warehouseId), quantity: '5',
      sourceType: 'manual', sourceId: randomUUID(), status: 'active',
      metadata: { allocatedBuckets: [{ lotId: randomUUID(), quantity: 3 }, { lotId: lot.id, quantity: 2 }] },
    })
    await em.flush()
    await expect(remove()).rejects.toMatchObject({ status: 409, body: { code: 'lot_has_stock' } })
    reservation.status = 'released'
    await em.flush()
    await expect(remove()).resolves.toEqual({ lotId: lot.id })
  })

  it('uses receipt age when neither FEFO candidate has an expiry', async () => {
    const { locationId, other, receive, reserve } = await seedLot()
    await receive('id', locationId, new Date('2026-03-01'))
    await receive('id', other.id, new Date('2026-02-01'))
    await orm.em.fork().nativeUpdate(InventoryBalance, { location: locationId }, { createdAt: new Date('2026-01-01') })
    const result = await reserve()
    expect(result.allocatedBuckets[0].locationId).toBe(other.id)
    expect(result.reservationEntity.metadata).toMatchObject({ strategy: 'fefo' })
  })

  it('allocates existing stock in an inactive bin that remains reservable', async () => {
    const { locationId, receive, reserve } = await seedLot()
    const { balanceEntity } = await receive('id')
    await orm.em.fork().nativeUpdate(WarehouseLocation, { id: locationId }, { isActive: false })
    const { reservationId } = await reserve()
    await allocate({ reservationId })
    expect(Number((await readBalance(balanceEntity.id)).quantityAllocated)).toBe(5)
  })

  it('rejects a quarantined lot under lock and keeps its reservation releasable', async () => {
    const { ctx, lot, receive, reserve } = await seedLot()
    const { balanceEntity } = await receive('id')
    const { reservationId } = await reserve()
    await commandRegistry.get('wms.lots.update')!.execute({ id: lot.id, status: 'quarantine' }, ctx)
    await expect(allocate({ reservationId })).rejects.toMatchObject({ status: 409 })
    const balance = await readBalance(balanceEntity.id)
    expect(Number(balance.quantityAllocated)).toBe(0)
    expect(Number(balance.quantityReserved)).toBe(5)
    await release({ reservationId, reason: 'replace' })
    expect(Number((await readBalance(balance.id)).quantityReserved)).toBe(0)
  })

  it('deduplicates concurrent and delayed quantity releases by request key', async () => {
    const { warehouseId, locationId } = await seedWarehouseAndLocation()
    const { reservationId, balanceId } = await seedReservation(warehouseId, locationId, 5)
    const input = { reservationId, reason: 'trim', quantity: 2 }
    const key = randomUUID()
    await Promise.all([release(input, key), release(input, key)])
    expect(Number((await readBalance(balanceId)).quantityReserved)).toBe(3)
    await release(input, key)
    await expect(release({ reservationId, reason: 'trim' }, key)).rejects.toMatchObject({
      status: 409, body: { error: 'idempotency_key_conflict' },
    })
    expect(Number((await readBalance(balanceId)).quantityReserved)).toBe(3)
    await release(input, randomUUID())
    expect(Number((await readBalance(balanceId)).quantityReserved)).toBe(1)
    expect(jest.mocked(emitWmsEvent).mock.calls.filter(
      ([event, payload]) => event === 'wms.inventory.released' && payload.reservationId === reservationId,
    )).toHaveLength(2)
  })

  it('publishes a single allocation when duplicate commands race and replay', async () => {
    const { warehouseId, locationId } = await seedWarehouseAndLocation()
    const { reservationId, balanceId } = await seedReservation(warehouseId, locationId, 5)
    await Promise.all([allocate({ reservationId }), allocate({ reservationId })])
    await expect(allocate({ reservationId })).resolves.toEqual({ reservationId, allocationState: 'allocated' })
    expect(Number((await readBalance(balanceId)).quantityAllocated)).toBe(5)
    expect(jest.mocked(emitWmsEvent).mock.calls.filter(
      ([event, payload]) => event === 'wms.inventory.allocated' && payload.reservationId === reservationId,
    )).toHaveLength(1)
  })

  it.each(['publish', 'side effects'])('retries a committed allocation after failed %s without repeating stock changes', async (failure) => {
    const { warehouseId, locationId } = await seedWarehouseAndLocation()
    const { reservationId, balanceId } = await seedReservation(warehouseId, locationId, 5)
    const error = new Error('[internal] unavailable')
    if (failure === 'publish') jest.mocked(emitWmsEvent).mockRejectedValueOnce(error)
    else jest.mocked(emitCrudSideEffects).mockRejectedValueOnce(error)
    await expect(allocate({ reservationId })).rejects.toBe(error)
    const committed = await readReservation(reservationId)
    expect(committed.metadata).toMatchObject({
      allocationState: 'allocated',
      pendingAllocationEvent: { deliveryId: expect.any(String), leasedUntil: 0, quantity: committed.quantity },
    })
    expect(Number((await readBalance(balanceId)).quantityAllocated)).toBe(5)

    await Promise.all([allocate({ reservationId }), allocate({ reservationId })])
    await allocate({ reservationId })
    const attempts = jest.mocked(emitWmsEvent).mock.calls.filter(
      ([event, payload]) => event === 'wms.inventory.allocated' && payload.reservationId === reservationId,
    )
    expect(attempts).toHaveLength(failure === 'publish' ? 2 : 1)
    const deliveryId = attempts[0][1].deliveryId
    expect(committed.metadata).toMatchObject({ pendingAllocationEvent: { deliveryId } })
    for (const [, payload, options] of attempts) {
      expect(payload).toMatchObject({ deliveryId, quantity: committed.quantity, reservationId, warehouseId })
      expect(options).toMatchObject({
        tenantId: TENANT_ID, organizationId: ORG_ID, persistent: true, enqueue: { jobId: deliveryId },
      })
    }
    expect((await readReservation(reservationId)).metadata).not.toHaveProperty('pendingAllocationEvent')
    expect(Number((await readBalance(balanceId)).quantityAllocated)).toBe(5)
  })

  it('serializes two concurrent trims so the second, racing on a now-stale excess, is rejected instead of over-releasing', async () => {
    const { warehouseId, locationId } = await seedWarehouseAndLocation()
    const { reservationId, balanceId } = await seedReservation(warehouseId, locationId, 10)

    const results = await Promise.allSettled([
      release({ reservationId, reason: 'sales.order.lines_changed', quantity: 6, rejectIfAllocated: true }),
      release({ reservationId, reason: 'sales.order.lines_changed', quantity: 6, rejectIfAllocated: true }),
    ])

    // Both contenders read the same 10-unit reservation and independently
    // compute a 6-unit excess. Whichever acquires the lock first succeeds
    // (10 -> 4); by the time the second acquires it, the reservation only
    // holds 4, so its stale 6-unit request is rejected rather than driving
    // the balance negative or double-releasing the same stock.
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
    const rejection = results.find((result) => result.status === 'rejected') as PromiseRejectedResult
    expect(rejection.reason).toMatchObject({ status: 422, body: { error: 'invalid_release_quantity' } })

    const reservation = await readReservation(reservationId)
    const balance = await readBalance(balanceId)
    expect(reservation.status).toBe('active')
    expect(Number(reservation.quantity)).toBe(4)
    expect(Number(balance.quantityReserved)).toBe(4)
    expect(Number(balance.quantityAllocated)).toBe(0)
  })

  it('serializes a trim release against a concurrent allocate so a picker who allocates first is never released out from under', async () => {
    const outcomes: Array<'allocate-won' | 'trim-won'> = []
    const jitter = () => new Promise((resolve) => setTimeout(resolve, Math.floor(Math.random() * 8)))

    for (let round = 0; round < ROUNDS; round += 1) {
      const { warehouseId, locationId } = await seedWarehouseAndLocation()
      const { reservationId, balanceId } = await seedReservation(warehouseId, locationId, 10)

      const [allocateResult, releaseResult] = await Promise.allSettled([
        jitter().then(() => allocate({ reservationId })),
        jitter().then(() => release({ reservationId, reason: 'sales.order.lines_changed', quantity: 4, rejectIfAllocated: true })),
      ])

      const reservation = await readReservation(reservationId)
      const balance = await readBalance(balanceId)

      // Allocate succeeds whichever reservation quantity it lands on (the
      // full 10 if it wins the lock first, or the trimmed 6 if the release
      // committed first), so the release's own outcome is the only reliable
      // signal for who actually got there first.
      if (releaseResult.status === 'rejected') {
        outcomes.push('allocate-won')
        // The picker allocated the full 10 units first. The trim's release
        // must have found the reservation allocated under its own lock and
        // backed off completely rather than decrementing picked stock.
        expect(releaseResult.reason).toMatchObject({
          status: 409,
          body: { error: 'invalid_reservation_state' },
        })
        expect(allocateResult.status).toBe('fulfilled')
        expect(reservation.metadata).toMatchObject({ allocationState: 'allocated' })
        expect(Number(reservation.quantity)).toBe(10)
        expect(Number(balance.quantityAllocated)).toBe(10)
        expect(Number(balance.quantityReserved)).toBe(0)
      } else {
        outcomes.push('trim-won')
        // The trim released its 4-unit excess off the still-reserved stock
        // before the picker's allocate call landed; the picker then
        // legitimately allocated what remained.
        expect(allocateResult.status).toBe('fulfilled')
        expect(Number(reservation.quantity)).toBe(6)
        expect(Number(balance.quantityReserved)).toBe(0)
        expect(Number(balance.quantityAllocated)).toBe(6)
      }
    }

    // Every round above re-asserts the invariant for whichever side won;
    // this just surfaces the split for a human checking the test wasn't
    // accidentally exercising only one branch.
    process.stdout.write(`RACE_OUTCOMES ${JSON.stringify(
      outcomes.reduce<Record<string, number>>((acc, outcome) => {
        acc[outcome] = (acc[outcome] ?? 0) + 1
        return acc
      }, {}),
    )}\n`)
  }, 60_000)
})
