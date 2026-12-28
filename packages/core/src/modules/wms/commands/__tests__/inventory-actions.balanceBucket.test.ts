/** @jest-environment node */

import { LockMode } from '@mikro-orm/core'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import {
  InventoryBalance,
  InventoryLot,
  InventoryMovement,
  Warehouse,
  WarehouseLocation,
} from '../../data/entities'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    locale: 'en',
    dict: {},
    t: (key: string) => key,
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

jest.mock('@open-mercato/shared/lib/commands/helpers', () => ({
  emitCrudSideEffects: jest.fn(async () => undefined),
}))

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
const WAREHOUSE_ID = '55555555-5555-4555-8555-555555555555'
const LOCATION_ID = 'aaaaaaaa-6666-4666-8666-66666666abcd'
const TARGET_LOCATION_ID = 'cccccccc-6767-4767-8767-67676767abcd'
const VARIANT_ID = 'bbbbbbbb-7777-4777-8777-77777777abcd'
const USER_ID = '99999999-9999-4999-8999-999999999999'
const REFERENCE_ID = '88888888-8888-4888-8888-888888888888'

const LOCK_SQL = 'select pg_advisory_xact_lock(hashtextextended(?, 0))'

type BalanceRow = {
  id: string
  tenantId: string
  organizationId: string
  warehouse: { id: string }
  location: { id: string }
  catalogVariantId: string
  lot: null
  serialNumber: null
  quantityOnHand: string
  quantityReserved: string
  quantityAllocated: string
}

function buildBalance(id: string, locationId: string, onHand: string): BalanceRow {
  return {
    id,
    tenantId: TENANT,
    organizationId: ORG,
    warehouse: { id: WAREHOUSE_ID },
    location: { id: locationId },
    catalogVariantId: VARIANT_ID,
    lot: null,
    serialNumber: null,
    quantityOnHand: onHand,
    quantityReserved: '0',
    quantityAllocated: '0',
  }
}

function bucketKey(locationId: string): string {
  return ['wms:inventory-balance-bucket', TENANT, ORG, WAREHOUSE_ID, locationId, VARIANT_ID, '', ''].join(':')
}

function createTrx(calls: string[]) {
  const query = jest.fn(async (_sql: string, _params: unknown[]) => [{ product_id: 'catalog-product' }])
  return {
    create: jest.fn((entity: unknown, payload: Record<string, unknown>) => {
      if (entity === InventoryBalance) calls.push('create-balance')
      return { id: entity === InventoryBalance ? 'new-balance' : 'new-movement', ...payload }
    }),
    persist: jest.fn(),
    flush: jest.fn(async () => undefined),
    execute: jest.fn(async (sql: string, params: unknown[]) => {
      if (sql !== LOCK_SQL) return query(sql, params)
      calls.push(`lock:${String(params[0])}`)
      return [{ pg_advisory_xact_lock: '' }]
    }),
    getReference: jest.fn((_entity: unknown, id: string) => ({ id })),
    getConnection: jest.fn(() => ({ execute: jest.fn(async () => []) })),
    getTransactionContext: jest.fn(() => undefined),
    query,
  }
}

function createEm(calls: string[]) {
  const trx = createTrx(calls)
  const em = {
    trx,
    execute: jest.fn(async (sql: string) => {
      if (sql === LOCK_SQL) throw new Error('advisory lock must run on the transactional EntityManager')
      return []
    }),
    getConnection: jest.fn(() => ({ execute: jest.fn(async () => []) })),
    getTransactionContext: jest.fn(() => undefined),
    fork: jest.fn(),
    transactional: jest.fn(),
  }
  em.fork.mockReturnValue(em)
  em.transactional.mockImplementation(async (cb: (tx: typeof trx) => Promise<unknown>) => cb(trx))
  return em
}

function createCtx(em: ReturnType<typeof createEm>) {
  return {
    container: {
      resolve: (name: string) => {
        if (name === 'em') return em
        if (name === 'dataEngine') return {}
        if (name === 'rbacService') return { userHasAllFeatures: async () => true }
        throw new Error(`Unexpected resolve: ${name}`)
      },
    },
    auth: { sub: USER_ID, tenantId: TENANT, orgId: ORG },
    organizationScope: null,
    selectedOrganizationId: ORG,
    organizationIds: [ORG],
  }
}

function mockLookups(calls: string[], balanceLookups: Array<BalanceRow | null>) {
  const queue = [...balanceLookups]
  findOneWithDecryption.mockImplementation(async (_em: unknown, entity: unknown, where: Record<string, unknown>) => {
    if (entity === Warehouse) return { id: WAREHOUSE_ID, tenantId: TENANT, organizationId: ORG }
    if (entity === WarehouseLocation) {
      return { id: where.id, tenantId: TENANT, organizationId: ORG, warehouse: { id: WAREHOUSE_ID }, isActive: true }
    }
    if (entity === InventoryMovement) return null
    return null
  })
  findWithDecryption.mockImplementation(async (_em, entity, where) => {
    if (entity !== InventoryBalance || !where.location) return []
    calls.push(`find-balance:${String(where.location)}`)
    const balance = queue.shift()
    return balance ? [balance] : []
  })
}

function receiveInput(quantity: number) {
  return {
    organizationId: ORG,
    tenantId: TENANT,
    warehouseId: WAREHOUSE_ID,
    locationId: LOCATION_ID,
    catalogVariantId: VARIANT_ID,
    quantity,
    reason: 'Receipt',
    referenceType: 'manual' as const,
    referenceId: REFERENCE_ID,
    performedBy: USER_ID,
  }
}

function moveInput(quantity: number) {
  return {
    organizationId: ORG,
    tenantId: TENANT,
    warehouseId: WAREHOUSE_ID,
    fromLocationId: LOCATION_ID,
    toLocationId: TARGET_LOCATION_ID,
    catalogVariantId: VARIANT_ID,
    quantity,
    reason: 'Move',
    referenceType: 'manual' as const,
    referenceId: REFERENCE_ID,
    performedBy: USER_ID,
  }
}

describe('wms inventory balance bucket creation', () => {
  beforeAll(async () => {
    await import('../inventory-actions')
  })

  beforeEach(() => {
    findOneWithDecryption.mockReset()
    findWithDecryption.mockReset()
    findWithDecryption.mockResolvedValue([])
  })

  it('takes a bucket-scoped transaction lock and re-reads before creating a new bucket', async () => {
    const calls: string[] = []
    const em = createEm(calls)
    mockLookups(calls, [null, null])

    await commandRegistry.get('wms.inventory.receive')!.execute!(receiveInput(5), createCtx(em) as never)

    expect(calls).toEqual([
      `find-balance:${LOCATION_ID}`,
      `lock:${bucketKey(LOCATION_ID)}`,
      `find-balance:${LOCATION_ID}`,
      'create-balance',
    ])
    expect(em.execute).not.toHaveBeenCalledWith(LOCK_SQL, expect.anything())
    expect(em.trx.execute).toHaveBeenCalledWith(LOCK_SQL, [bucketKey(LOCATION_ID)])
    const balanceReads = findWithDecryption.mock.calls.filter(([, entity, where]) => entity === InventoryBalance && where.location)
    expect(balanceReads).toEqual(Array(2).fill([
      em.trx,
      InventoryBalance,
      expect.objectContaining({ tenantId: TENANT, organizationId: ORG }),
      { limit: 2, lockMode: LockMode.PESSIMISTIC_WRITE },
      { tenantId: TENANT, organizationId: ORG },
    ]))
  })

  it('requires a catalog variant in the stock scope before creating a bucket', async () => {
    const calls: string[] = []
    const em = createEm(calls)
    mockLookups(calls, [null, null])
    em.trx.query.mockResolvedValue([])

    await expect(
      commandRegistry.get('wms.inventory.receive')!.execute!(receiveInput(5), createCtx(em) as never),
    ).rejects.toMatchObject({ status: 422 })

    expect(em.trx.query).toHaveBeenCalledWith(
      expect.stringContaining('where id = ? and organization_id = ? and tenant_id = ? and deleted_at is null'),
      [VARIANT_ID, ORG, TENANT],
    )
    expect(em.trx.create).not.toHaveBeenCalled()
  })

  it('rejects a foreign or unscoped lotId before creating a new bucket', async () => {
    const calls: string[] = []
    const em = createEm(calls)
    mockLookups(calls, [null, null])

    await expect(
      commandRegistry.get('wms.inventory.receive')!.execute!(
        { ...receiveInput(5), lotId: 'cccccccc-8888-4888-8888-888888888888' },
        createCtx(em) as never,
      ),
    ).rejects.toMatchObject({ status: 404, body: { error: 'wms.backend.lot.errors.notFound' } })

    expect(em.trx.create).not.toHaveBeenCalled()
  })

  it('derives the same lock key regardless of uuid letter case', async () => {
    const calls: string[] = []
    const em = createEm(calls)
    mockLookups(calls, [null, null])
    const input = {
      ...receiveInput(5),
      locationId: LOCATION_ID.toUpperCase(),
      catalogVariantId: VARIANT_ID.toUpperCase(),
    }

    await commandRegistry.get('wms.inventory.receive')!.execute!(input, createCtx(em) as never)

    expect(em.trx.execute).toHaveBeenCalledWith(LOCK_SQL, [bucketKey(LOCATION_ID)])
  })

  it('adds to the bucket another transaction created while this one waited for the lock', async () => {
    const calls: string[] = []
    const em = createEm(calls)
    const committedByOther = buildBalance('balance-other', LOCATION_ID, '5')
    mockLookups(calls, [null, committedByOther])

    await commandRegistry.get('wms.inventory.receive')!.execute!(receiveInput(3), createCtx(em) as never)

    expect(calls).not.toContain('create-balance')
    expect(committedByOther.quantityOnHand).toBe('8')
  })

  it('locks the variant without taking the bucket creation lock when a bucket already exists', async () => {
    const calls: string[] = []
    const em = createEm(calls)
    const existing = buildBalance('balance-existing', LOCATION_ID, '2')
    mockLookups(calls, [existing])

    await commandRegistry.get('wms.inventory.receive')!.execute!(receiveInput(4), createCtx(em) as never)

    expect(em.trx.execute).toHaveBeenCalledTimes(1)
    expect(em.trx.execute).toHaveBeenCalledWith(
      expect.stringContaining('for key share'),
      [VARIANT_ID, ORG, TENANT],
    )
    expect(calls).toEqual([`find-balance:${LOCATION_ID}`])
    expect(existing.quantityOnHand).toBe('6')
  })

  it('rejects a move from a bucket that does not exist without creating it', async () => {
    const calls: string[] = []
    const em = createEm(calls)
    mockLookups(calls, [])
    findWithDecryption.mockImplementation(async (_em: unknown, entity: unknown, where: Record<string, unknown>) => {
      if (entity === InventoryBalance) {
        const locations = (where.location as { $in?: string[] } | undefined)?.$in ?? []
        calls.push(`find-balances:${locations.join(',')}`)
        return []
      }
      return []
    })

    await expect(
      commandRegistry.get('wms.inventory.move')!.execute!(moveInput(1), createCtx(em) as never),
    ).rejects.toMatchObject({ status: 409, body: { error: 'insufficient_stock' } })

    expect(em.trx.execute).not.toHaveBeenCalledWith(LOCK_SQL, expect.anything())
    expect(em.trx.create).not.toHaveBeenCalledWith(InventoryBalance, expect.anything())
    expect(calls).toEqual([`find-balances:${LOCATION_ID},${TARGET_LOCATION_ID}`])
  })

  it('locks source and existing target balances in canonical createdAt/id order and reuses the existing target bucket', async () => {
    const calls: string[] = []
    const em = createEm(calls)
    const source = { ...buildBalance('balance-source', LOCATION_ID, '10'), serialNumber: ' ' }
    const target = buildBalance('balance-target', TARGET_LOCATION_ID, '3')
    const fromLocationId = LOCATION_ID.toUpperCase()
    mockLookups(calls, [])
    // Target precedes source in canonical order (older target, newer source)
    findWithDecryption.mockImplementation(async (_em: unknown, entity: unknown, where: Record<string, unknown>) => {
      if (entity === InventoryBalance) {
        const locations = (where.location as { $in?: string[] } | undefined)?.$in ?? []
        calls.push(`find-balances:${locations.join(',')}`)
        return [target, source]
      }
      return []
    })

    await commandRegistry.get('wms.inventory.move')!.execute!({ ...moveInput(4), fromLocationId }, createCtx(em) as never)

    const warehouseCall = findOneWithDecryption.mock.calls.find(([, entity]) => entity === Warehouse)
    expect(warehouseCall?.[3]).toEqual({ lockMode: LockMode.PESSIMISTIC_READ })

    expect(em.trx.query).toHaveBeenCalledTimes(1)
    expect(em.trx.query).toHaveBeenCalledWith(
      expect.stringContaining('for key share'),
      [VARIANT_ID, ORG, TENANT],
    )
    const balanceLockCalls = findWithDecryption.mock.calls.filter(([, entity]) => entity === InventoryBalance)
    expect(balanceLockCalls).toHaveLength(1)
    expect(balanceLockCalls[0]).toEqual([
      em.trx,
      InventoryBalance,
      {
        tenantId: TENANT,
        organizationId: ORG,
        warehouse: WAREHOUSE_ID,
        location: { $in: [fromLocationId, TARGET_LOCATION_ID] },
        catalogVariantId: VARIANT_ID,
        lot: null,
        $or: [{ serialNumber: null }, { serialNumber: { $re: '^[[:space:]]*$' } }],
        deletedAt: null,
      },
      { lockMode: LockMode.PESSIMISTIC_WRITE, orderBy: { createdAt: 'asc', id: 'asc' } },
      { tenantId: TENANT, organizationId: ORG },
    ])
    const variantLockOrder = em.trx.query.mock.invocationCallOrder[0]
    const balanceLockOrder = findWithDecryption.mock.invocationCallOrder[0]
    expect(variantLockOrder).toBeLessThan(balanceLockOrder)

    expect(calls).toEqual([`find-balances:${fromLocationId},${TARGET_LOCATION_ID}`])
    expect(em.trx.execute).not.toHaveBeenCalledWith(LOCK_SQL, expect.anything())
    expect(em.trx.create).not.toHaveBeenCalledWith(InventoryBalance, expect.anything())
    expect(source.quantityOnHand).toBe('6')
    expect(target.quantityOnHand).toBe('7')
  })

  it.each([LOCATION_ID, TARGET_LOCATION_ID])('rejects duplicate move buckets at %s before writing', async (locationId) => {
    const calls: string[] = []
    const em = createEm(calls)
    const source = buildBalance('balance-source', LOCATION_ID, '10')
    const target = buildBalance('balance-target', TARGET_LOCATION_ID, '3')
    const duplicate = buildBalance('balance-duplicate', locationId, '5')
    mockLookups(calls, [])
    findWithDecryption.mockResolvedValue([target, source, duplicate])

    await expect(
      commandRegistry.get('wms.inventory.move')!.execute!(moveInput(4), createCtx(em) as never),
    ).rejects.toMatchObject({ status: 409, body: { error: 'duplicate_balance' } })

    expect(source.quantityOnHand).toBe('10')
    expect(target.quantityOnHand).toBe('3')
    expect(em.trx.create).not.toHaveBeenCalled()
  })

  it('moves existing stock into an empty location after its catalog variant is removed', async () => {
    const calls: string[] = []
    const em = createEm(calls)
    const source = buildBalance('balance-source', LOCATION_ID, '10')
    mockLookups(calls, [null, null])
    const findSingleBucket = findWithDecryption.getMockImplementation()!
    findWithDecryption.mockImplementation(async (manager, entity, where) => {
      const locations = (where.location as { $in?: string[] } | undefined)?.$in
      if (entity === InventoryBalance && locations?.includes(LOCATION_ID)) {
        calls.push(`find-balances:${locations.join(',')}`)
        return [source]
      }
      return findSingleBucket(manager, entity, where)
    })
    em.trx.query.mockResolvedValue([])

    await commandRegistry.get('wms.inventory.move')!.execute!(moveInput(4), createCtx(em) as never)

    expect(calls).toEqual([
      `find-balances:${LOCATION_ID},${TARGET_LOCATION_ID}`,
      `find-balance:${TARGET_LOCATION_ID}`,
      `lock:${bucketKey(TARGET_LOCATION_ID)}`,
      `find-balance:${TARGET_LOCATION_ID}`,
      'create-balance',
    ])
    expect(findWithDecryption).toHaveBeenCalledWith(
      em.trx,
      InventoryBalance,
      expect.objectContaining({
        warehouse: WAREHOUSE_ID,
        location: { $in: [LOCATION_ID, TARGET_LOCATION_ID] },
      }),
      { lockMode: LockMode.PESSIMISTIC_WRITE, orderBy: { createdAt: 'asc', id: 'asc' } },
      { tenantId: TENANT, organizationId: ORG },
    )
    expect(em.trx.query).toHaveBeenCalledTimes(1)
    expect(em.trx.query).toHaveBeenCalledWith(
      expect.stringContaining('for key share'),
      [VARIANT_ID, ORG, TENANT],
    )
    expect(source.quantityOnHand).toBe('6')
  })

  it('rejects a receipt for a missing variant without mutating its existing balance', async () => {
    const calls: string[] = []
    const em = createEm(calls)
    const existing = buildBalance('balance-existing', LOCATION_ID, '0')
    mockLookups(calls, [existing])
    em.trx.query.mockResolvedValue([])

    await expect(
      commandRegistry.get('wms.inventory.receive')!.execute!(receiveInput(4), createCtx(em) as never),
    ).rejects.toMatchObject({ status: 422 })

    expect(existing.quantityOnHand).toBe('0')
    expect(em.trx.create).not.toHaveBeenCalled()
  })

  it('moves a serial unit into a destination bucket that keeps that serial', async () => {
    const calls: string[] = []
    const em = createEm(calls)
    const source = { ...buildBalance('balance-serial', LOCATION_ID, '1'), serialNumber: 'S1' }
    findOneWithDecryption.mockImplementation(async (_em: unknown, entity: unknown, where: Record<string, unknown>) => {
      if (entity === Warehouse) return { id: WAREHOUSE_ID, tenantId: TENANT, organizationId: ORG }
      if (entity === WarehouseLocation) {
        return { id: where.id, tenantId: TENANT, organizationId: ORG, warehouse: { id: WAREHOUSE_ID }, isActive: true }
      }
      if (entity === InventoryMovement) return null
      return null
    })
    findWithDecryption.mockImplementation(async (_em, entity, where) => {
      if (entity !== InventoryBalance || !where.location) return []
      const locations = (where.location as { $in?: string[] }).$in
      if (locations) {
        calls.push(`find-balances:${locations.join(',')}:${String(where.serialNumber)}`)
        return locations.includes(LOCATION_ID) && where.serialNumber === 'S1' ? [source] : []
      }
      calls.push(`find-balance:${String(where.location)}:${String(where.serialNumber)}`)
      return where.location === LOCATION_ID && where.serialNumber === 'S1' ? [source] : []
    })

    await commandRegistry.get('wms.inventory.move')!.execute!(
      { ...moveInput(1), serialNumber: 'S1' },
      createCtx(em) as never,
    )

    expect(calls[0]).toBe(`find-balances:${LOCATION_ID},${TARGET_LOCATION_ID}:S1`)
    expect(calls).not.toContain(`find-balances:${LOCATION_ID},${TARGET_LOCATION_ID}:null`)
    const created = em.trx.create.mock.calls.find((call) => call[0] === InventoryBalance)
    expect(created?.[1]).toEqual(expect.objectContaining({ serialNumber: 'S1' }))
    expect(source.quantityOnHand).toBe('0')
  })
  it('scopes the lot-number lookup to the command tenant and organization', async () => {
    const calls: string[] = []
    const em = createEm(calls)
    mockLookups(calls, [null, null])
    const baseLookup = findOneWithDecryption.getMockImplementation()!
    findOneWithDecryption.mockImplementation(async (emArg: unknown, entity: unknown, where: Record<string, unknown>) => {
      if (entity === InventoryLot) return { id: 'lot-1', tenantId: TENANT, organizationId: ORG }
      return baseLookup(emArg, entity, where)
    })

    await commandRegistry.get('wms.inventory.receive')!.execute!(
      { ...receiveInput(5), lotNumber: 'LOT-1' },
      createCtx(em) as never,
    )

    const lotLookup = findOneWithDecryption.mock.calls.find((call) => call[1] === InventoryLot)
    expect(lotLookup?.[2]).toEqual(
      expect.objectContaining({ organizationId: ORG, tenantId: TENANT, catalogVariantId: VARIANT_ID, lotNumber: 'LOT-1' }),
    )
  })

  it('rejects a supplied lot outside the balance scope or catalog variant', async () => {
    const calls: string[] = []
    const em = createEm(calls)
    const lotId = 'c0d0f0b0-8888-4888-8888-888888888888'
    mockLookups(calls, [null, null])

    await expect(commandRegistry.get('wms.inventory.receive')!.execute!(
      { ...receiveInput(5), lotId },
      createCtx(em) as never,
    )).rejects.toMatchObject({ status: 404 })

    expect(findOneWithDecryption).toHaveBeenCalledWith(
      em.trx,
      InventoryLot,
      { id: lotId, catalogVariantId: VARIANT_ID, tenantId: TENANT, organizationId: ORG, deletedAt: null },
      { lockMode: LockMode.PESSIMISTIC_READ, refresh: true },
      { tenantId: TENANT, organizationId: ORG },
    )
    expect(em.trx.create).not.toHaveBeenCalled()
  })

  it('scopes the received-at movement lookup to the balance tenant and organization', async () => {
    const calls: string[] = []
    const em = createEm(calls)
    const source = buildBalance('balance-source', LOCATION_ID, '10')
    mockLookups(calls, [null, null])
    const findSingleBucket = findWithDecryption.getMockImplementation()!
    findWithDecryption.mockImplementation(async (manager, entity, where) => {
      const locations = (where.location as { $in?: string[] } | undefined)?.$in
      if (entity === InventoryBalance && locations?.includes(LOCATION_ID)) return [source]
      return findSingleBucket(manager, entity, where)
    })

    await commandRegistry.get('wms.inventory.move')!.execute!(moveInput(4), createCtx(em) as never)

    const movementLookups = findWithDecryption.mock.calls.filter((call) => call[1] === InventoryMovement)
    expect(movementLookups.length).toBeGreaterThan(0)
    for (const call of movementLookups) {
      expect(call[2]).toEqual(expect.objectContaining({ tenantId: TENANT, organizationId: ORG }))
    }
  })

  describe('exact bucket lookup', () => {
    const PARENT_ORG = '33333333-3333-4333-8333-333333333333'
    const FOREIGN_TENANT = '44444444-4444-4444-8444-444444444444'

    function mockStoredBalances(calls: string[], rows: BalanceRow[]) {
      findOneWithDecryption.mockImplementation(async (_em: unknown, entity: unknown, where: Record<string, unknown>) => {
        if (entity === Warehouse) return { id: WAREHOUSE_ID, tenantId: TENANT, organizationId: ORG }
        if (entity === WarehouseLocation) {
          return { id: where.id, tenantId: TENANT, organizationId: ORG, warehouse: { id: WAREHOUSE_ID }, isActive: true }
        }
        return null
      })
      findWithDecryption.mockImplementation(async (_em, entity, where) => {
        if (entity !== InventoryBalance || !where.location) return []
        calls.push(`find-balance:${String(where.location)}`)
        return rows.filter(
          (row) =>
            (where.tenantId === undefined || where.tenantId === row.tenantId) &&
            (where.organizationId === undefined || where.organizationId === row.organizationId) &&
            where.location === row.location.id &&
            where.catalogVariantId === row.catalogVariantId,
        )
      })
    }

    it('filters the bucket, warehouse, and location by both tenant and organization', async () => {
      const calls: string[] = []
      const em = createEm(calls)
      mockLookups(calls, [null, null])

      await commandRegistry.get('wms.inventory.receive')!.execute!(receiveInput(5), createCtx(em) as never)

      const warehouseLookups = findOneWithDecryption.mock.calls.filter((call) => call[1] === Warehouse)
      const locationLookups = findOneWithDecryption.mock.calls.filter((call) => call[1] === WarehouseLocation)
      const bucketLookups = findWithDecryption.mock.calls.filter(([, entity, where]) => entity === InventoryBalance && where.location)
      expect(warehouseLookups).toHaveLength(1)
      expect(warehouseLookups[0][2]).toEqual(expect.objectContaining({ id: WAREHOUSE_ID, tenantId: TENANT, organizationId: ORG, deletedAt: null }))
      expect(locationLookups).toHaveLength(1)
      expect(locationLookups[0][2]).toEqual(expect.objectContaining({ id: LOCATION_ID, tenantId: TENANT, organizationId: ORG, deletedAt: null }))
      expect(bucketLookups).toHaveLength(2)
      for (const call of bucketLookups) {
        expect(call[2]).toEqual(
          expect.objectContaining({
            tenantId: TENANT, organizationId: ORG, warehouse: WAREHOUSE_ID, location: LOCATION_ID, lot: null,
            $or: [{ serialNumber: null }, { serialNumber: { $re: '^[[:space:]]*$' } }],
          }),
        )
      }
    })

    it('does not reuse a bucket stamped with another organization of the same tenant (GHSA-vcgm-vwq6-v4ff)', async () => {
      const calls: string[] = []
      const em = createEm(calls)
      const parentStamped = { ...buildBalance('balance-parent-org', LOCATION_ID, '6'), organizationId: PARENT_ORG }
      mockStoredBalances(calls, [parentStamped])

      await commandRegistry.get('wms.inventory.receive')!.execute!(receiveInput(4), createCtx(em) as never)

      expect(calls).toContain('create-balance')
      expect(parentStamped.quantityOnHand).toBe('6')
      const created = em.trx.create.mock.calls.find((call) => call[0] === InventoryBalance)
      expect(created?.[1]).toEqual(expect.objectContaining({ tenantId: TENANT, organizationId: ORG }))
    })

    it('does not reuse a bucket of another tenant', async () => {
      const calls: string[] = []
      const em = createEm(calls)
      const foreign = { ...buildBalance('balance-foreign', LOCATION_ID, '6'), tenantId: FOREIGN_TENANT }
      mockStoredBalances(calls, [foreign])

      await commandRegistry.get('wms.inventory.receive')!.execute!(receiveInput(4), createCtx(em) as never)

      expect(calls).toContain('create-balance')
      expect(foreign.quantityOnHand).toBe('6')
      const created = em.trx.create.mock.calls.find((call) => call[0] === InventoryBalance)
      expect(created?.[1]).toEqual(expect.objectContaining({ tenantId: TENANT, organizationId: ORG }))
    })
  })
})
