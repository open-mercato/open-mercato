/** @jest-environment node */
import { LockMode } from '@mikro-orm/core'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { WmsReservationService, type ReserveLinesForCheckoutInput } from '../wmsReservationService'
import {
  InventoryBalance,
  InventoryReservation,
  ProductInventoryProfile,
  Warehouse,
} from '../../data/entities'

const emitWmsEvent = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock('../../events', () => ({
  emitWmsEvent: (...args: unknown[]) => emitWmsEvent(...args),
}))

const emitLowStockEventSafely = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock('../../commands/shared', () => ({
  ...jest.requireActual('../../commands/shared'),
  emitLowStockEventSafely: (...args: unknown[]) => emitLowStockEventSafely(...args),
}))

const reportError = jest.fn()
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: (...args: unknown[]) => reportError(...args) }),
}))

const findOneWithDecryption = jest.fn()
const findWithDecryption = jest.fn()
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryption(...args),
  findWithDecryption: (...args: unknown[]) => findWithDecryption(...args),
}))

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const WAREHOUSE_A = '55555555-5555-4555-8555-555555555551'
const WAREHOUSE_B = '55555555-5555-4555-8555-555555555552'
const LOCATION_A = '66666666-6666-4666-8666-666666666661'
const LOCATION_B = '66666666-6666-4666-8666-666666666662'
const PRODUCT_ID = '88888888-8888-4888-8888-888888888888'
const VARIANT_ID = '77777777-7777-4777-8777-777777777777'
const VARIANT_TWO = '77777777-7777-4777-8777-777777777778'
const HOLD_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
const SESSION_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const BALANCE_ID_A = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1'
const BALANCE_ID_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2'

type Row = Record<string, unknown>

function createEm(options: { activeVariants?: Row[]; warehouseRows?: Row[] } = {}) {
  const activeVariants = options.activeVariants ?? [{ id: VARIANT_ID, product_id: PRODUCT_ID }]
  const execute = jest.fn(async (sql: string, params: unknown[] = []) => {
    if (sql.includes('catalog_product_variants')) {
      if (!sql.includes('for key share')) return activeVariants
      const organizationId = params.at(-2)
      const tenantId = params.at(-1)
      if (organizationId !== ORG || tenantId !== TENANT) return []
      const variantIds = params.slice(0, -2)
      return activeVariants.filter((variant) => variantIds.includes(variant.id))
    }
    if (sql.includes('wms_inventory_balances')) return options.warehouseRows ?? [{ warehouse_id: WAREHOUSE_A }]
    return []
  })
  const em: Row = {
    findOne: jest.fn(),
    count: jest.fn(async () => 0),
    create: jest.fn((_entity: unknown, payload: Row) => ({ id: `generated-${String(payload.warehouse && (payload.warehouse as Row).id)}`, ...payload })),
    persist: jest.fn(),
    flush: jest.fn(async () => undefined),
    getReference: jest.fn((_entity: unknown, id: string) => ({ id })),
    execute,
  }
  em.fork = jest.fn(() => em)
  em.transactional = jest.fn(async (cb: (trx: unknown) => Promise<unknown>) => cb(em))
  return em
}

function createCtx(em: Row, extra: Record<string, unknown> = {}) {
  return {
    container: {
      resolve: (name: string) => {
        if (name === 'em') return em
        if (name in extra) return extra[name]
        throw new Error(`Unexpected resolve: ${name}`)
      },
    },
    auth: { sub: 'user-1', tenantId: TENANT, orgId: ORG },
    organizationScope: null,
    selectedOrganizationId: ORG,
    organizationIds: [ORG],
  } as unknown as CommandRuntimeContext
}

function makeBalance(overrides: Row = {}): Row {
  return {
    id: BALANCE_ID_A,
    tenantId: TENANT,
    organizationId: ORG,
    warehouse: { id: WAREHOUSE_A },
    location: { id: LOCATION_A, type: 'bin' },
    catalogVariantId: VARIANT_ID,
    lot: null,
    serialNumber: null,
    quantityOnHand: '5',
    quantityReserved: '0',
    quantityAllocated: '0',
    createdAt: new Date('2024-01-01'),
    ...overrides,
  }
}

function makeInput(lines: ReserveLinesForCheckoutInput['lines'], overrides: Partial<ReserveLinesForCheckoutInput> = {}): ReserveLinesForCheckoutInput {
  return {
    scope: { tenantId: TENANT, organizationId: ORG },
    sourceType: 'checkout',
    sourceId: SESSION_ID,
    holdId: HOLD_ID,
    expiresAt: new Date('2030-01-01T00:00:00.000Z'),
    lines,
    ...overrides,
  }
}

function mockStore(options: { balances: Row[]; poolSafetyStock?: string; variantSafetyStock?: Record<string, string>; primaryWarehouseId?: string }) {
  findWithDecryption.mockImplementation((_em: unknown, entity: unknown, where: Row) => {
    if (entity === Warehouse) {
      const ids = ((where.id as { $in: string[] }).$in ?? []) as string[]
      return ids.map((id) => ({ id, tenantId: TENANT, organizationId: ORG, isActive: true }))
    }
    if (entity === ProductInventoryProfile) {
      if (where.catalogVariantId === null) {
        return options.poolSafetyStock === undefined
          ? []
          : [{ catalogProductId: PRODUCT_ID, catalogVariantId: null, safetyStock: options.poolSafetyStock, reorderPoint: '0' }]
      }
      return Object.entries(options.variantSafetyStock ?? {}).map(([variantId, safetyStock]) => ({
        catalogProductId: PRODUCT_ID,
        catalogVariantId: variantId,
        safetyStock,
        reorderPoint: '0',
      }))
    }
    if (entity === InventoryBalance) {
      if (typeof where.warehouse === 'string') {
        return options.balances.filter(
          (balance) => (balance.warehouse as Row).id === where.warehouse && balance.catalogVariantId === where.catalogVariantId,
        )
      }
      return options.balances
    }
    return []
  })
  findOneWithDecryption.mockImplementation((_em: unknown, entity: unknown, where: Row) => {
    if (entity === Warehouse) {
      if (where.isPrimary) return options.primaryWarehouseId ? { id: options.primaryWarehouseId } : null
      return { id: where.id, tenantId: TENANT, organizationId: ORG }
    }
    if (entity === InventoryBalance) {
      return (
        options.balances.find(
          (balance) =>
            (balance.warehouse as Row).id === where.warehouse &&
            (balance.location as Row).id === where.location &&
            balance.catalogVariantId === where.catalogVariantId,
        ) ?? null
      )
    }
    return null
  })
}

describe('WmsReservationService.reserveLinesForCheckout', () => {
  beforeEach(() => {
    findOneWithDecryption.mockReset()
    findWithDecryption.mockReset()
    emitWmsEvent.mockClear()
    emitLowStockEventSafely.mockClear()
    reportError.mockClear()
  })

  it('locks the candidate warehouses ordered by id before the balances, and the balances by variant, created_at, id', async () => {
    const service = new WmsReservationService()
    const em = createEm({ warehouseRows: [{ warehouse_id: WAREHOUSE_B }, { warehouse_id: WAREHOUSE_A }] })
    mockStore({ balances: [makeBalance()] })

    await service.reserveLinesForCheckout(em as never, createCtx(em), makeInput([
      { key: 'a', catalogProductId: PRODUCT_ID, catalogVariantId: VARIANT_ID, quantity: 1, mode: 'exact' },
    ]))

    const lockCalls = findWithDecryption.mock.calls.filter(([, entity]) => entity === Warehouse || entity === InventoryBalance)
    expect(lockCalls[0][1]).toBe(Warehouse)
    expect(lockCalls[0][2]).toMatchObject({ id: { $in: [WAREHOUSE_A, WAREHOUSE_B] }, tenantId: TENANT, organizationId: ORG, deletedAt: null })
    expect(lockCalls[0][3]).toEqual({ lockMode: LockMode.PESSIMISTIC_WRITE, orderBy: { id: 'asc' }, refresh: true })
    expect(lockCalls[1][1]).toBe(InventoryBalance)
    expect(lockCalls[1][2]).toMatchObject({
      tenantId: TENANT,
      organizationId: ORG,
      catalogVariantId: { $in: [VARIANT_ID] },
      warehouse: { $in: [WAREHOUSE_A, WAREHOUSE_B] },
      deletedAt: null,
    })
    expect(lockCalls[1][3]).toMatchObject({
      lockMode: LockMode.PESSIMISTIC_WRITE,
      orderBy: { catalogVariantId: 'asc', createdAt: 'asc', id: 'asc' },
    })
    const firstSql = (em.execute as jest.Mock).mock.calls.find(([sql]) => String(sql).includes('wms_inventory_balances'))
    expect(firstSql?.[1]).toEqual([TENANT, ORG, VARIANT_ID])
  })

  it.each(['exact', 'up_to_sellable'] as const)(
    'refuses a missing or deleted catalog variant with a shortfall line even when a balance remains (%s)',
    async (mode) => {
      const service = new WmsReservationService()
      const em = createEm({ activeVariants: [] })
      mockStore({ balances: [makeBalance()] })

      const result = await service.reserveLinesForCheckout(em as never, createCtx(em), makeInput([
        { key: 'a', catalogProductId: PRODUCT_ID, catalogVariantId: VARIANT_ID, quantity: 1, mode },
      ]))

      expect(result).toEqual({ ok: false, lines: [{ key: 'a', requested: 1, sellable: 0 }] })
      expect(em.persist).not.toHaveBeenCalled()
    },
  )

  it('locks each line variant after the balances and names only the deleted line in the shortfall', async () => {
    const service = new WmsReservationService()
    const em = createEm({ activeVariants: [{ id: VARIANT_ID, product_id: PRODUCT_ID }] })
    mockStore({ balances: [makeBalance(), makeBalance({ id: BALANCE_ID_B, catalogVariantId: VARIANT_TWO })] })

    const result = await service.reserveLinesForCheckout(em as never, createCtx(em), makeInput([
      { key: 'two', catalogProductId: PRODUCT_ID, catalogVariantId: VARIANT_TWO, quantity: 2, mode: 'exact' },
      { key: 'one', catalogProductId: PRODUCT_ID, catalogVariantId: VARIANT_ID, quantity: 1, mode: 'exact' },
    ]))

    expect(result).toEqual({ ok: false, lines: [{ key: 'two', requested: 2, sellable: 0 }] })
    expect(em.persist).not.toHaveBeenCalled()
    const execute = em.execute as jest.Mock
    const variantLocks = execute.mock.calls
      .map(([sql, params], index) => ({ sql: String(sql), params: params as unknown[], order: execute.mock.invocationCallOrder[index] }))
      .filter((call) => call.sql.includes('for key share'))
    expect(variantLocks).toHaveLength(1)
    expect(variantLocks[0].params).toEqual([VARIANT_ID, VARIANT_TWO, ORG, TENANT])
    expect(variantLocks[0].sql).toContain('order by id for key share')
    expect(variantLocks[0].sql).toContain('deleted_at is null')
    const balanceLockIndex = findWithDecryption.mock.calls.findIndex(([, entity]) => entity === InventoryBalance)
    expect(variantLocks[0].order).toBeGreaterThan(findWithDecryption.mock.invocationCallOrder[balanceLockIndex])
  })

  it('narrows the candidate warehouses to warehouseIds', async () => {
    const service = new WmsReservationService()
    const em = createEm()
    mockStore({ balances: [makeBalance()] })

    await service.reserveLinesForCheckout(em as never, createCtx(em), makeInput(
      [{ key: 'a', catalogProductId: PRODUCT_ID, catalogVariantId: VARIANT_ID, quantity: 1, mode: 'exact' }],
      { warehouseIds: [WAREHOUSE_A] },
    ))

    const warehouseSql = (em.execute as jest.Mock).mock.calls.find(([sql]) => String(sql).includes('wms_inventory_balances'))
    expect(String(warehouseSql?.[0])).toContain('warehouse_id')
    expect(warehouseSql?.[1]).toEqual([TENANT, ORG, VARIANT_ID, WAREHOUSE_A])
  })

  it('allocates primary warehouse first through reserveInTransaction and returns the reservation ids ordered by warehouse id', async () => {
    const service = new WmsReservationService()
    const em = createEm({ warehouseRows: [{ warehouse_id: WAREHOUSE_A }, { warehouse_id: WAREHOUSE_B }] })
    const balanceA = makeBalance({ id: BALANCE_ID_A, quantityOnHand: '10' })
    const balanceB = makeBalance({ id: BALANCE_ID_B, warehouse: { id: WAREHOUSE_B }, location: { id: LOCATION_B, type: 'bin' }, quantityOnHand: '2' })
    mockStore({ balances: [balanceA, balanceB], primaryWarehouseId: WAREHOUSE_B })

    const result = await service.reserveLinesForCheckout(em as never, createCtx(em), makeInput([
      { key: 'a', catalogProductId: PRODUCT_ID, catalogVariantId: VARIANT_ID, quantity: 5, mode: 'exact' },
    ]))

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.lines).toEqual([
      { key: 'a', sellable: 12, heldQuantity: 5, reservationIds: [`generated-${WAREHOUSE_A}`, `generated-${WAREHOUSE_B}`] },
    ])
    expect(balanceB.quantityReserved).toBe('2')
    expect(balanceA.quantityReserved).toBe('3')
    const reservedWarehouses = (em.create as jest.Mock).mock.calls
      .filter(([entity]) => entity === InventoryReservation)
      .map(([, payload]) => ((payload as Row).warehouse as Row).id)
    expect(reservedWarehouses).toEqual([WAREHOUSE_B, WAREHOUSE_A])
    expect(result.sideEffects.reservations?.map((entry) => entry.action)).toEqual(['created', 'created'])
    expect(result.sideEffects.balances).toHaveLength(2)
    const created = (em.create as jest.Mock).mock.calls.filter(([entity]) => entity === InventoryReservation)
    expect(created.map(([, payload]) => (payload as Row).sourceType)).toEqual(['checkout', 'checkout'])
    expect(created.map(([, payload]) => (payload as Row).sourceId)).toEqual([SESSION_ID, SESSION_ID])
    expect(created.map(([, payload]) => (payload as Row).idempotencyKey)).toEqual([
      `reservation|checkout|${SESSION_ID}|${VARIANT_ID}|${WAREHOUSE_B}|2|hold:${HOLD_ID}`,
      `reservation|checkout|${SESSION_ID}|${VARIANT_ID}|${WAREHOUSE_A}|3|hold:${HOLD_ID}`,
    ])
    expect(created.map(([, payload]) => (payload as Row).expiresAt)).toEqual([
      new Date('2030-01-01T00:00:00.000Z'),
      new Date('2030-01-01T00:00:00.000Z'),
    ])
  })

  it('refuses an exact line above sellable after variant safety stock and writes nothing', async () => {
    const service = new WmsReservationService()
    const em = createEm()
    mockStore({ balances: [makeBalance({ quantityOnHand: '5' })], variantSafetyStock: { [VARIANT_ID]: '2' } })

    const result = await service.reserveLinesForCheckout(em as never, createCtx(em), makeInput([
      { key: 'a', catalogProductId: PRODUCT_ID, catalogVariantId: VARIANT_ID, quantity: 4, mode: 'exact' },
    ]))

    expect(result).toEqual({ ok: false, lines: [{ key: 'a', requested: 4, sellable: 3 }] })
    expect(em.persist).not.toHaveBeenCalled()
  })

  it('does not count staging stock or stock in a soft-deleted, held or expired lot', async () => {
    const service = new WmsReservationService()
    const em = createEm()
    mockStore({
      balances: [
        makeBalance({ id: 'b1', quantityOnHand: '1' }),
        makeBalance({ id: 'b2', location: { id: 'loc-staging', type: 'staging' }, quantityOnHand: '10' }),
        makeBalance({ id: 'b3', lot: { id: 'lot-deleted', status: 'available', expiresAt: null, deletedAt: new Date('2024-01-01') }, quantityOnHand: '10' }),
        makeBalance({ id: 'b4', lot: { id: 'lot-hold', status: 'hold', expiresAt: null }, quantityOnHand: '10' }),
        makeBalance({ id: 'b5', lot: { id: 'lot-expired', status: 'available', expiresAt: new Date('2000-01-01') }, quantityOnHand: '10' }),
      ],
    })

    const result = await service.reserveLinesForCheckout(em as never, createCtx(em), makeInput([
      { key: 'a', catalogProductId: PRODUCT_ID, catalogVariantId: VARIANT_ID, quantity: 2, mode: 'exact' },
    ]))

    expect(result).toEqual({ ok: false, lines: [{ key: 'a', requested: 2, sellable: 1 }] })
  })

  it('does not count stock in an archived location', async () => {
    const service = new WmsReservationService()
    const em = createEm()
    mockStore({
      balances: [
        makeBalance({ id: 'b1', quantityOnHand: '1' }),
        makeBalance({ id: 'b2', location: { id: 'loc-archived', type: 'bin', deletedAt: new Date('2024-01-01') }, quantityOnHand: '10' }),
      ],
    })

    const result = await service.reserveLinesForCheckout(em as never, createCtx(em), makeInput([
      { key: 'a', catalogProductId: PRODUCT_ID, catalogVariantId: VARIANT_ID, quantity: 2, mode: 'exact' },
    ]))

    expect(result).toEqual({ ok: false, lines: [{ key: 'a', requested: 2, sellable: 1 }] })
  })

  it('holds min(quantity, sellable) for an up_to_sellable line and nothing when sellable is zero', async () => {
    const service = new WmsReservationService()
    const em = createEm({ activeVariants: [{ id: VARIANT_ID, product_id: PRODUCT_ID }, { id: VARIANT_TWO, product_id: PRODUCT_ID }] })
    mockStore({ balances: [makeBalance({ quantityOnHand: '2' })] })

    const result = await service.reserveLinesForCheckout(em as never, createCtx(em), makeInput([
      { key: 'a', catalogProductId: PRODUCT_ID, catalogVariantId: VARIANT_ID, quantity: 5, mode: 'up_to_sellable' },
      { key: 'b', catalogProductId: PRODUCT_ID, catalogVariantId: VARIANT_TWO, quantity: 1, mode: 'up_to_sellable' },
    ]))

    expect(result).toEqual({
      ok: true,
      lines: [
        { key: 'a', sellable: 2, heldQuantity: 2, reservationIds: [`generated-${WAREHOUSE_A}`] },
        { key: 'b', sellable: 0, heldQuantity: 0, reservationIds: [] },
      ],
      sideEffects: expect.objectContaining({ reservations: [expect.objectContaining({ action: 'created' })] }),
    })
  })

  it('locks every active variant of a pooled product and enforces the shared budget across variants', async () => {
    const service = new WmsReservationService()
    const em = createEm({
      activeVariants: [
        { id: VARIANT_ID, product_id: PRODUCT_ID },
        { id: VARIANT_TWO, product_id: PRODUCT_ID },
      ],
    })
    mockStore({
      poolSafetyStock: '4',
      balances: [
        makeBalance({ id: BALANCE_ID_A, catalogVariantId: VARIANT_ID, quantityOnHand: '5' }),
        makeBalance({ id: BALANCE_ID_B, catalogVariantId: VARIANT_TWO, quantityOnHand: '5' }),
      ],
    })

    const result = await service.reserveLinesForCheckout(em as never, createCtx(em), makeInput([
      { key: 'a', catalogProductId: PRODUCT_ID, catalogVariantId: VARIANT_ID, quantity: 4, mode: 'exact' },
      { key: 'b', catalogProductId: PRODUCT_ID, catalogVariantId: VARIANT_TWO, quantity: 4, mode: 'exact' },
    ]))

    expect(result).toEqual({ ok: false, lines: [{ key: 'b', requested: 4, sellable: 2 }] })
  })

  it('budgets the exact lines of a pooled product before its up_to_sellable lines, whatever the input order', async () => {
    const service = new WmsReservationService()
    const em = createEm({
      activeVariants: [
        { id: VARIANT_ID, product_id: PRODUCT_ID },
        { id: VARIANT_TWO, product_id: PRODUCT_ID },
      ],
    })
    mockStore({
      poolSafetyStock: '4',
      balances: [
        makeBalance({ id: BALANCE_ID_A, catalogVariantId: VARIANT_ID, quantityOnHand: '5' }),
        makeBalance({ id: BALANCE_ID_B, catalogVariantId: VARIANT_TWO, quantityOnHand: '5' }),
      ],
    })

    const result = await service.reserveLinesForCheckout(em as never, createCtx(em), makeInput([
      { key: 'backorder', catalogProductId: PRODUCT_ID, catalogVariantId: VARIANT_ID, quantity: 5, mode: 'up_to_sellable' },
      { key: 'exact', catalogProductId: PRODUCT_ID, catalogVariantId: VARIANT_TWO, quantity: 3, mode: 'exact' },
    ]))

    expect(result.ok).toBe(true)
    if (!result.ok) return
    const byKey = new Map(result.lines.map((line) => [line.key, line]))
    expect(byKey.get('exact')).toMatchObject({ heldQuantity: 3, sellable: 5 })
    expect(byKey.get('backorder')).toMatchObject({ heldQuantity: 3, sellable: 3 })
  })

  it('locks sibling variants of a pooled product that are not part of the request', async () => {
    const service = new WmsReservationService()
    const em = createEm({
      activeVariants: [
        { id: VARIANT_ID, product_id: PRODUCT_ID },
        { id: VARIANT_TWO, product_id: PRODUCT_ID },
      ],
    })
    mockStore({
      poolSafetyStock: '4',
      balances: [
        makeBalance({ id: BALANCE_ID_A, catalogVariantId: VARIANT_ID, quantityOnHand: '5' }),
        makeBalance({ id: BALANCE_ID_B, catalogVariantId: VARIANT_TWO, quantityOnHand: '1' }),
      ],
    })

    const result = await service.reserveLinesForCheckout(em as never, createCtx(em), makeInput([
      { key: 'a', catalogProductId: PRODUCT_ID, catalogVariantId: VARIANT_ID, quantity: 5, mode: 'exact' },
    ]))

    const balanceLock = findWithDecryption.mock.calls.find(([, entity]) => entity === InventoryBalance)
    expect(balanceLock?.[2].catalogVariantId.$in).toEqual([VARIANT_ID, VARIANT_TWO])
    expect(balanceLock?.[3]).toMatchObject({
      lockMode: LockMode.PESSIMISTIC_WRITE,
      orderBy: { catalogVariantId: 'asc', createdAt: 'asc', id: 'asc' },
    })
    expect(result).toEqual({ ok: false, lines: [{ key: 'a', requested: 5, sellable: 2 }] })
  })

  it('rejects a scope the actor may not access before any lock', async () => {
    const service = new WmsReservationService()
    const em = createEm()
    mockStore({ balances: [] })

    await expect(
      service.reserveLinesForCheckout(em as never, createCtx(em), makeInput(
        [{ key: 'a', catalogProductId: PRODUCT_ID, catalogVariantId: VARIANT_ID, quantity: 1, mode: 'exact' }],
        { scope: { tenantId: TENANT, organizationId: '33333333-3333-4333-8333-333333333333' } },
      )),
    ).rejects.toMatchObject({ status: 403 })
    expect(findWithDecryption).not.toHaveBeenCalled()
  })
})

describe('WmsReservationService.emitSideEffects', () => {
  beforeEach(() => {
    emitWmsEvent.mockClear()
    emitLowStockEventSafely.mockClear()
    reportError.mockClear()
  })

  function makeReservationEntity(id: string, catalogVariantId: string): Row {
    return {
      id,
      tenantId: TENANT,
      organizationId: ORG,
      warehouse: { id: WAREHOUSE_A },
      catalogVariantId,
      quantity: '2',
    }
  }

  it('marks CRUD side effects, emits reserved and released events and runs one low-stock check per variant', async () => {
    const service = new WmsReservationService()
    const em = createEm()
    const dataEngine = { markOrmEntityChange: jest.fn(), flushOrmEntityChanges: jest.fn(async () => undefined) }
    const ctx = createCtx(em, { dataEngine })
    const first = makeReservationEntity('r1', VARIANT_ID)
    const second = makeReservationEntity('r2', VARIANT_ID)
    const balance = makeBalance()

    await service.emitSideEffects(ctx, {
      reservations: [
        { entity: first as never, action: 'created' },
        { entity: second as never, action: 'created' },
      ],
      balances: [{ entity: balance as never, action: 'updated' }],
      released: [{ reservationId: 'r9', warehouseId: WAREHOUSE_A, catalogVariantId: VARIANT_TWO, quantity: '3' }],
    })

    expect(dataEngine.markOrmEntityChange).toHaveBeenCalledTimes(3)
    expect(dataEngine.flushOrmEntityChanges).toHaveBeenCalledTimes(1)
    const eventIds = emitWmsEvent.mock.calls.map(([id]) => id)
    expect(eventIds).toEqual(['wms.inventory.reserved', 'wms.inventory.reserved', 'wms.inventory.released'])
    expect(emitWmsEvent.mock.calls[0][1]).toEqual({
      id: 'r1',
      reservationId: 'r1',
      warehouseId: WAREHOUSE_A,
      catalogVariantId: VARIANT_ID,
      quantity: '2',
      tenantId: TENANT,
      organizationId: ORG,
    })
    expect(emitWmsEvent.mock.calls[2][1]).toMatchObject({ reservationId: 'r9', quantity: '3', tenantId: TENANT, organizationId: ORG })
    expect(emitLowStockEventSafely.mock.calls.map((call) => call[3])).toEqual([VARIANT_ID, VARIANT_TWO])
  })

  it('reports a failed event and keeps going, never throwing', async () => {
    const service = new WmsReservationService()
    const em = createEm()
    emitWmsEvent.mockImplementationOnce(async () => {
      throw new Error('bus down')
    })

    await expect(
      service.emitSideEffects(createCtx(em), {
        reservations: [{ entity: makeReservationEntity('r1', VARIANT_ID) as never, action: 'created' }],
      }),
    ).resolves.toBeUndefined()

    expect(reportError).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({ code: 'wms.reservation_side_effects_failed' }))
    expect(emitLowStockEventSafely).toHaveBeenCalledTimes(1)
  })
})
