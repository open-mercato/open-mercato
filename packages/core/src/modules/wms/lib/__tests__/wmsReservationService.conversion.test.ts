/** @jest-environment node */
import { LockMode } from '@mikro-orm/core'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { WmsReservationService } from '../wmsReservationService'
import { InventoryReservation, ProductInventoryProfile, Warehouse } from '../../data/entities'

jest.mock('../../events', () => ({
  emitWmsEvent: jest.fn(async () => undefined),
}))

const findOneWithDecryption = jest.fn()
const findWithDecryption = jest.fn()
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryption(...args),
  findWithDecryption: (...args: unknown[]) => findWithDecryption(...args),
}))

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const OTHER_ORG = '22222222-2222-4222-8222-222222222223'
const WAREHOUSE_A = '55555555-5555-4555-8555-555555555551'
const WAREHOUSE_B = '55555555-5555-4555-8555-555555555552'
const PRODUCT_ID = '88888888-8888-4888-8888-888888888888'
const VARIANT_ID = '77777777-7777-4777-8777-777777777777'
const VARIANT_TWO = '77777777-7777-4777-8777-777777777778'
const ORDER_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const ROW_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'
const ROW_B = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2'

type Row = Record<string, unknown>

function createEm(options: { warehouseRows?: Row[] } = {}) {
  const execute = jest.fn(async (sql: string) => {
    if (sql.includes('catalog_product_variants')) return []
    if (sql.includes('wms_inventory_balances')) return options.warehouseRows ?? [{ warehouse_id: WAREHOUSE_A }]
    return []
  })
  const em: Row = {
    findOne: jest.fn(),
    count: jest.fn(async () => 0),
    create: jest.fn((_entity: unknown, payload: Row) => ({ ...payload })),
    persist: jest.fn(),
    flush: jest.fn(async () => undefined),
    getReference: jest.fn((_entity: unknown, id: string) => ({ id })),
    execute,
  }
  em.fork = jest.fn(() => em)
  em.transactional = jest.fn(async (cb: (trx: unknown) => Promise<unknown>) => cb(em))
  return em
}

function createCtx(em: Row) {
  return {
    container: {
      resolve: (name: string) => {
        if (name === 'em') return em
        throw new Error(`Unexpected resolve: ${name}`)
      },
    },
    auth: { sub: 'user-1', tenantId: TENANT, orgId: ORG },
    organizationScope: null,
    selectedOrganizationId: ORG,
    organizationIds: [ORG],
  } as unknown as CommandRuntimeContext
}

function demandLockKey(variantId: string): string {
  return `wms:inventory-reservation-demand:${ORG}:order:${ORDER_ID}:${variantId}`
}

describe('WmsReservationService.lockOrderDemandInTransaction', () => {
  beforeEach(() => {
    findOneWithDecryption.mockReset()
    findWithDecryption.mockReset()
  })

  function mockStore(held: Row[]) {
    findWithDecryption.mockImplementation((_em: unknown, entity: unknown, where: Row) => {
      if (entity === Warehouse) {
        const ids = ((where.id as { $in: string[] }).$in ?? []) as string[]
        return ids.map((id) => ({ id, tenantId: TENANT, organizationId: ORG }))
      }
      if (entity === ProductInventoryProfile) return []
      if (entity === InventoryReservation) return held.filter((row) => row.catalogVariantId === where.catalogVariantId)
      return []
    })
  }

  it('locks the candidate warehouses by id, then the demand locks in variant order, then reads the order quantity per variant', async () => {
    const service = new WmsReservationService()
    const em = createEm({ warehouseRows: [{ warehouse_id: WAREHOUSE_B }, { warehouse_id: WAREHOUSE_A }] })
    mockStore([
      { id: ROW_A, catalogVariantId: VARIANT_ID, quantity: '2' },
      { id: ROW_B, catalogVariantId: VARIANT_ID, quantity: '1.5' },
    ])

    const held = await service.lockOrderDemandInTransaction(em as never, createCtx(em), {
      scope: { tenantId: TENANT, organizationId: ORG },
      orderId: ORDER_ID,
      lines: [
        { catalogProductId: PRODUCT_ID, catalogVariantId: VARIANT_TWO },
        { catalogProductId: PRODUCT_ID, catalogVariantId: VARIANT_ID },
      ],
      warehouseIds: [WAREHOUSE_A, WAREHOUSE_B],
    })

    expect(held).toEqual(new Map([[VARIANT_ID, 3.5], [VARIANT_TWO, 0]]))
    const execute = em.execute as jest.Mock
    const lockCalls = execute.mock.calls.filter(([sql]) => String(sql).includes('pg_advisory_xact_lock'))
    expect(lockCalls.map(([, params]) => params)).toEqual([[demandLockKey(VARIANT_ID)], [demandLockKey(VARIANT_TWO)]])
    const warehouseCandidates = execute.mock.calls.find(([sql]) => String(sql).includes('wms_inventory_balances'))
    expect(warehouseCandidates?.[1]).toEqual(expect.arrayContaining([WAREHOUSE_A, WAREHOUSE_B]))

    const warehouseLockIndex = findWithDecryption.mock.calls.findIndex(([, entity]) => entity === Warehouse)
    expect(findWithDecryption.mock.calls[warehouseLockIndex][3]).toEqual({ lockMode: LockMode.PESSIMISTIC_WRITE, orderBy: { id: 'asc' }, refresh: true })
    const warehouseLockOrder = findWithDecryption.mock.invocationCallOrder[warehouseLockIndex]
    const firstDemandLockOrder = execute.mock.invocationCallOrder[execute.mock.calls.findIndex(([sql]) => String(sql).includes('pg_advisory_xact_lock'))]
    const firstHeldReadIndex = findWithDecryption.mock.calls.findIndex(([, entity]) => entity === InventoryReservation)
    expect(warehouseLockOrder).toBeLessThan(firstDemandLockOrder)
    expect(firstDemandLockOrder).toBeLessThan(findWithDecryption.mock.invocationCallOrder[firstHeldReadIndex])
    expect(findWithDecryption.mock.calls[firstHeldReadIndex][2]).toEqual(
      expect.objectContaining({ tenantId: TENANT, organizationId: ORG, sourceType: 'order', sourceId: ORDER_ID, status: 'active' }),
    )
  })

  it('takes no lock for a hold without stock-managed lines', async () => {
    const service = new WmsReservationService()
    const em = createEm()
    mockStore([])

    const held = await service.lockOrderDemandInTransaction(em as never, createCtx(em), {
      scope: { tenantId: TENANT, organizationId: ORG },
      orderId: ORDER_ID,
      lines: [],
    })

    expect(held.size).toBe(0)
    expect(em.execute).not.toHaveBeenCalled()
    expect(findWithDecryption).not.toHaveBeenCalled()
  })

  it('refuses a scope outside the caller context', async () => {
    const service = new WmsReservationService()
    const em = createEm()

    await expect(
      service.lockOrderDemandInTransaction(em as never, createCtx(em), {
        scope: { tenantId: TENANT, organizationId: OTHER_ORG },
        orderId: ORDER_ID,
        lines: [{ catalogProductId: PRODUCT_ID, catalogVariantId: VARIANT_ID }],
      }),
    ).rejects.toMatchObject({ status: 403 })
    expect(em.execute).not.toHaveBeenCalled()
  })
})

describe('WmsReservationService.findReservationsByIds', () => {
  beforeEach(() => {
    findWithDecryption.mockReset()
  })

  it('reads only the input scope and returns the rows in the order of the ids', async () => {
    const service = new WmsReservationService()
    const em = createEm()
    findWithDecryption.mockResolvedValue([{ id: ROW_B }, { id: ROW_A }])

    const rows = await service.findReservationsByIds(em as never, createCtx(em), {
      tenantId: TENANT,
      organizationId: ORG,
      ids: [ROW_A, ROW_B],
    })

    expect(rows.map((row) => row.id)).toEqual([ROW_A, ROW_B])
    expect(findWithDecryption).toHaveBeenCalledWith(
      em,
      InventoryReservation,
      { id: { $in: [ROW_A, ROW_B] }, tenantId: TENANT, organizationId: ORG, deletedAt: null },
      undefined,
      { tenantId: TENANT, organizationId: ORG },
    )
  })

  it('reads nothing for an empty id list and refuses another organization', async () => {
    const service = new WmsReservationService()
    const em = createEm()

    await expect(
      service.findReservationsByIds(em as never, createCtx(em), { tenantId: TENANT, organizationId: ORG, ids: [] }),
    ).resolves.toEqual([])
    await expect(
      service.findReservationsByIds(em as never, createCtx(em), { tenantId: TENANT, organizationId: OTHER_ORG, ids: [ROW_A] }),
    ).rejects.toMatchObject({ status: 403 })
    expect(findWithDecryption).not.toHaveBeenCalled()
  })
})

describe('WmsReservationService.convertInTransaction', () => {
  const HOLD_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
  const SESSION_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
  const COVER_ONE = 'ffffffff-ffff-4fff-8fff-fffffffffff1'
  const COVER_TWO = 'ffffffff-ffff-4fff-8fff-fffffffffff2'

  beforeEach(() => {
    findOneWithDecryption.mockReset()
    findWithDecryption.mockReset()
  })

  function checkoutRow(overrides: Row = {}): Row {
    return {
      id: ROW_A,
      tenantId: TENANT,
      organizationId: ORG,
      warehouse: { id: WAREHOUSE_A },
      catalogVariantId: VARIANT_ID,
      quantity: '3',
      sourceType: 'checkout',
      sourceId: SESSION_ID,
      status: 'active',
      expiresAt: new Date('2030-01-01T00:00:00.000Z'),
      idempotencyKey: `reservation|checkout|${SESSION_ID}|${VARIANT_ID}|${WAREHOUSE_A}|3|hold:${HOLD_ID}`,
      createdAt: new Date('2026-01-02T00:00:00.000Z'),
      metadata: { allocationState: 'reserved' },
      ...overrides,
    }
  }

  function orderRow(id: string, overrides: Row = {}): Row {
    return {
      id,
      tenantId: TENANT,
      organizationId: ORG,
      warehouse: { id: WAREHOUSE_B },
      catalogVariantId: VARIANT_ID,
      quantity: '2',
      sourceType: 'order',
      sourceId: ORDER_ID,
      status: 'active',
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      metadata: {},
      ...overrides,
    }
  }

  function createConvertEm(rows: Row[]) {
    const em = createEm()
    em.execute = jest.fn(async (sql: string, params: unknown[] = []) => {
      if (String(sql).includes('from wms_inventory_reservations')) {
        const row = rows.find((candidate) => candidate.id === params[0])
        return row ? [{ warehouse_id: (row.warehouse as Row).id, catalog_variant_id: row.catalogVariantId }] : []
      }
      return []
    })
    return em
  }

  function mockStore(rows: Row[], options: { keyOwner?: Row | null } = {}) {
    findOneWithDecryption.mockImplementation((_em: unknown, entity: unknown, where: Row) => {
      if (entity === Warehouse) return { id: where.id, tenantId: TENANT, organizationId: ORG }
      if (entity === InventoryReservation) {
        if (where.idempotencyKey) return options.keyOwner ?? null
        return rows.find((row) => row.id === where.id) ?? null
      }
      return null
    })
    findWithDecryption.mockImplementation((_em: unknown, entity: unknown, where: Row) => {
      if (entity !== InventoryReservation) return []
      const excluded = (where.id as { $ne: string }).$ne
      return rows.filter(
        (row) =>
          row.id !== excluded &&
          row.status === 'active' &&
          row.sourceType === where.sourceType &&
          row.sourceId === where.sourceId &&
          row.catalogVariantId === where.catalogVariantId,
      )
    })
  }

  function convertInput(overrides: Row = {}) {
    return {
      tenantId: TENANT,
      organizationId: ORG,
      reservationId: ROW_A,
      sourceType: 'order' as const,
      sourceId: ORDER_ID,
      expectedSourceId: SESSION_ID,
      holdId: HOLD_ID,
      ...overrides,
    }
  }

  function stubRelease(service: WmsReservationService, rows: Row[]) {
    return jest.spyOn(service, 'releaseInTransaction').mockImplementation(async (_trx, _ctx, input) => {
      const row = rows.find((candidate) => candidate.id === input.reservationId) as Row
      const quantity = input.quantity ?? Number(row.quantity)
      if (input.quantity !== undefined && input.quantity < Number(row.quantity)) {
        row.quantity = String(Number(row.quantity) - input.quantity)
      } else {
        row.status = 'released'
      }
      return {
        reservationId: row.id as string,
        warehouseId: (row.warehouse as Row).id as string,
        catalogVariantId: row.catalogVariantId as string,
        quantity: String(quantity),
        tenantId: TENANT,
        organizationId: ORG,
        reservationEntity: row as never,
        touchedBalances: [{ id: 'balance-1' } as never],
        alreadyReleased: false,
      }
    })
  }

  it('locks the warehouse, then the demand lock, then the row, then the covering rows', async () => {
    const service = new WmsReservationService()
    const rows = [checkoutRow()]
    const em = createConvertEm(rows)
    mockStore(rows)

    await service.convertInTransaction(em as never, createCtx(em), convertInput())

    const execute = em.execute as jest.Mock
    const rawReadIndex = execute.mock.calls.findIndex(([sql]) => String(sql).includes('from wms_inventory_reservations'))
    const demandIndex = execute.mock.calls.findIndex(([sql]) => String(sql).includes('pg_advisory_xact_lock'))
    expect(execute.mock.calls[demandIndex][1]).toEqual([demandLockKey(VARIANT_ID)])
    const warehouseIndex = findOneWithDecryption.mock.calls.findIndex(([, entity]) => entity === Warehouse)
    const rowLockIndex = findOneWithDecryption.mock.calls.findIndex(
      ([, entity, where]) => entity === InventoryReservation && !(where as Row).idempotencyKey,
    )
    const coveringIndex = findWithDecryption.mock.calls.findIndex(([, entity]) => entity === InventoryReservation)
    expect(findOneWithDecryption.mock.calls[warehouseIndex][3]).toEqual({ lockMode: LockMode.PESSIMISTIC_WRITE })
    expect(findOneWithDecryption.mock.calls[rowLockIndex][3]).toEqual({ lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true })
    expect(findWithDecryption.mock.calls[coveringIndex][3]).toMatchObject({
      lockMode: LockMode.PESSIMISTIC_WRITE,
      orderBy: { createdAt: 'asc', id: 'asc' },
    })
    expect(findWithDecryption.mock.calls[coveringIndex][2]).not.toHaveProperty('warehouse')
    const order = [
      execute.mock.invocationCallOrder[rawReadIndex],
      findOneWithDecryption.mock.invocationCallOrder[warehouseIndex],
      execute.mock.invocationCallOrder[demandIndex],
      findOneWithDecryption.mock.invocationCallOrder[rowLockIndex],
      findWithDecryption.mock.invocationCallOrder[coveringIndex],
    ]
    expect([...order].sort((left, right) => left - right)).toEqual(order)
  })

  it('rewrites the source, rebuilds the key with the hold id and clears the expiry', async () => {
    const service = new WmsReservationService()
    const row = checkoutRow()
    const em = createConvertEm([row])
    mockStore([row])
    const release = stubRelease(service, [row])

    const result = await service.convertInTransaction(em as never, createCtx(em), convertInput())

    expect(result).toMatchObject({ outcome: 'converted', reservationId: ROW_A, touchedBalances: [] })
    expect(result.releasedQuantity).toBeUndefined()
    expect(row).toMatchObject({
      sourceType: 'order',
      sourceId: ORDER_ID,
      expiresAt: null,
      idempotencyKey: `reservation|order|${ORDER_ID}|${VARIANT_ID}|${WAREHOUSE_A}|3|hold:${HOLD_ID}`,
      metadata: expect.objectContaining({ convertedFromCheckout: true }),
    })
    expect(release).not.toHaveBeenCalled()
    expect(em.flush).toHaveBeenCalled()
  })

  it('suffixes the key with |converted|<id> when another active row owns the rebuilt key', async () => {
    const service = new WmsReservationService()
    const row = checkoutRow()
    const em = createConvertEm([row])
    mockStore([row], { keyOwner: { id: COVER_ONE } })

    await service.convertInTransaction(em as never, createCtx(em), convertInput())

    expect(row.idempotencyKey).toBe(`reservation|order|${ORDER_ID}|${VARIANT_ID}|${WAREHOUSE_A}|3|hold:${HOLD_ID}|converted|${ROW_A}`)
  })

  it('returns already_converted for a row that already belongs to the order, and writes nothing', async () => {
    const service = new WmsReservationService()
    const row = checkoutRow({ sourceType: 'order', sourceId: ORDER_ID })
    const em = createConvertEm([row])
    mockStore([row])

    const result = await service.convertInTransaction(em as never, createCtx(em), convertInput())

    expect(result.outcome).toBe('already_converted')
    expect(em.flush).not.toHaveBeenCalled()
  })

  it.each([
    ['missing', [] as Row[], 'missing'],
    ['released', [{ status: 'released' }], 'not_active'],
    ['manual', [{ sourceType: 'manual' }], 'not_checkout'],
    ['another session', [{ sourceId: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd9' }], 'source_mismatch'],
  ])('reports a %s row as not_convertible and leaves it untouched', async (_label, overrides, reason) => {
    const service = new WmsReservationService()
    const rows = overrides.map((override) => checkoutRow(override))
    const em = createConvertEm(rows)
    mockStore(rows)
    const release = stubRelease(service, rows)

    const result = await service.convertInTransaction(em as never, createCtx(em), convertInput())

    expect(result).toMatchObject({ outcome: 'not_convertible', reason })
    expect(release).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
    for (const row of rows) expect(row.sourceType).not.toBe('order')
  })

  it('reports a row that disappears before its lock as missing', async () => {
    const service = new WmsReservationService()
    const row = checkoutRow()
    const em = createConvertEm([row])
    mockStore([])

    const result = await service.convertInTransaction(em as never, createCtx(em), convertInput())

    expect(result).toMatchObject({ outcome: 'not_convertible', reason: 'missing', reservationEntity: null })
  })

  it('releases a checkout row an order row in another warehouse fully covers', async () => {
    const service = new WmsReservationService()
    const row = checkoutRow({ quantity: '2' })
    const cover = orderRow(COVER_ONE, { quantity: '2' })
    const rows = [row, cover]
    const em = createConvertEm(rows)
    mockStore(rows)
    const release = stubRelease(service, rows)

    const result = await service.convertInTransaction(em as never, createCtx(em), convertInput())

    expect(result).toMatchObject({ outcome: 'covered_released', releasedQuantity: '2' })
    expect(release).toHaveBeenCalledWith(em, expect.anything(), {
      tenantId: TENANT,
      organizationId: ORG,
      reservationId: ROW_A,
      reason: 'covered_by_order_reservation',
    })
    expect(cover.metadata).toEqual({ coverageClaimedForOrderConversion: 2 })
    expect(row.sourceType).toBe('checkout')
  })

  it('shrinks a partly covered row through a partial release, then converts it with the shrunk quantity in its key', async () => {
    const service = new WmsReservationService()
    const row = checkoutRow({ quantity: '3' })
    const cover = orderRow(COVER_ONE, { quantity: '1' })
    const rows = [row, cover]
    const em = createConvertEm(rows)
    mockStore(rows)
    const release = stubRelease(service, rows)

    const result = await service.convertInTransaction(em as never, createCtx(em), convertInput())

    expect(release).toHaveBeenCalledWith(em, expect.anything(), expect.objectContaining({ reservationId: ROW_A, quantity: 1 }))
    expect(result).toMatchObject({ outcome: 'converted', releasedQuantity: '1', touchedBalances: [{ id: 'balance-1' }] })
    expect(row.idempotencyKey).toBe(`reservation|order|${ORDER_ID}|${VARIANT_ID}|${WAREHOUSE_A}|2|hold:${HOLD_ID}`)
  })

  it('claims a covering row once across two checkout rows of the same order', async () => {
    const service = new WmsReservationService()
    const first = checkoutRow({ id: ROW_A, quantity: '3' })
    const second = checkoutRow({ id: ROW_B, quantity: '3', warehouse: { id: WAREHOUSE_B } })
    const cover = orderRow(COVER_ONE, { quantity: '4' })
    const rows = [first, second, cover]
    const em = createConvertEm(rows)
    mockStore(rows)
    stubRelease(service, rows)

    const firstResult = await service.convertInTransaction(em as never, createCtx(em), convertInput({ reservationId: ROW_A }))
    const secondResult = await service.convertInTransaction(em as never, createCtx(em), convertInput({ reservationId: ROW_B }))

    expect(firstResult).toMatchObject({ outcome: 'covered_released', releasedQuantity: '3' })
    expect(secondResult).toMatchObject({ outcome: 'converted', releasedQuantity: '1' })
    expect(second.quantity).toBe('2')
    expect(cover.metadata).toEqual({ coverageClaimedForOrderConversion: 4 })
  })

  it('spends covering rows in created_at order and never counts a converted row as cover', async () => {
    const service = new WmsReservationService()
    const row = checkoutRow({ quantity: '3' })
    const converted = orderRow(COVER_ONE, { quantity: '5', createdAt: new Date('2025-01-01T00:00:00.000Z'), metadata: { convertedFromCheckout: true } })
    const later = orderRow(COVER_TWO, { quantity: '1', createdAt: new Date('2026-01-01T00:00:00.000Z') })
    const earlier = orderRow('ffffffff-ffff-4fff-8fff-fffffffffff3', { quantity: '1', createdAt: new Date('2025-06-01T00:00:00.000Z') })
    const rows = [row, later, converted, earlier]
    const em = createConvertEm(rows)
    mockStore(rows)
    stubRelease(service, rows)

    const result = await service.convertInTransaction(em as never, createCtx(em), convertInput())

    expect(result).toMatchObject({ outcome: 'converted', releasedQuantity: '2' })
    expect(converted.metadata).toEqual({ convertedFromCheckout: true })
    expect(earlier.metadata).toEqual({ coverageClaimedForOrderConversion: 1 })
    expect(later.metadata).toEqual({ coverageClaimedForOrderConversion: 1 })
  })

  it('builds a converted key that never equals the automation key of the same order, variant and warehouse', async () => {
    const { buildReservationIdempotencyKey } = await import('../inventoryIdempotency')
    const automationKey = buildReservationIdempotencyKey({
      sourceType: 'order',
      sourceId: ORDER_ID,
      catalogVariantId: VARIANT_ID,
      warehouseId: WAREHOUSE_A,
      quantity: 3,
      priorReservationCount: 0,
    })
    const service = new WmsReservationService()
    const row = checkoutRow()
    const em = createConvertEm([row])
    mockStore([row])

    await service.convertInTransaction(em as never, createCtx(em), convertInput())

    expect(row.idempotencyKey).not.toBe(automationKey)
    expect(String(row.idempotencyKey).startsWith(automationKey)).toBe(false)
  })
})
