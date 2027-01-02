/** @jest-environment node */

import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    locale: 'en',
    dict: {},
    t: (key: string) => key,
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

jest.mock('../../events', () => ({
  emitWmsEvent: jest.fn().mockResolvedValue(undefined),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (emInstance: { findOne: (...args: unknown[]) => unknown }, entity: unknown, filters: unknown) =>
    emInstance.findOne(entity, filters),
  findWithDecryption: (emInstance: { find: (...args: unknown[]) => unknown }, entity: unknown, filters: unknown) =>
    emInstance.find(entity, filters),
}))

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const SOURCE_WAREHOUSE_ID = '33333333-3333-4333-8333-333333333333'
const TARGET_WAREHOUSE_ID = '44444444-4444-4444-8444-444444444444'
const LOCATION_ID = '55555555-5555-4555-8555-555555555555'
const STOCK_MESSAGE = 'This location still holds inventory. Release its reservations and allocations, then move or adjust its stock to zero before moving the location to another warehouse.'

type WarehouseRef = { id: string; organizationId: string; tenantId: string; deletedAt: null }
type Balance = { warehouseId: string; locationId: string; quantityOnHand: string; quantityReserved: string; quantityAllocated: string; deletedAt: Date | null }
type BalanceFilters = { location: string; warehouse?: { $ne?: string } }

function warehouseRef(id: string): WarehouseRef {
  return { id, organizationId: ORG, tenantId: TENANT, deletedAt: null }
}

function location(overrides: { warehouse?: WarehouseRef } = {}) {
  const timestamps = { createdAt: new Date('2026-04-15T00:00:00.000Z'), updatedAt: new Date('2026-04-16T00:00:00.000Z') }
  return { id: LOCATION_ID, organizationId: ORG, tenantId: TENANT, warehouse: warehouseRef(SOURCE_WAREHOUSE_ID), parent: null, code: 'BIN-01', deletedAt: null as Date | null, ...timestamps, ...overrides }
}

function balance(overrides: Partial<Balance> = {}): Balance {
  return { warehouseId: SOURCE_WAREHOUSE_ID, locationId: LOCATION_ID, quantityOnHand: '0', quantityReserved: '0', quantityAllocated: '0', deletedAt: null, ...overrides }
}

function isStockedOutside(entry: Balance, filters: BalanceFilters): boolean {
  const quantities = [entry.quantityOnHand, entry.quantityReserved, entry.quantityAllocated]
  const excludedWarehouse = filters.warehouse?.$ne
  return entry.locationId === filters.location && (excludedWarehouse === undefined || entry.warehouseId !== excludedWarehouse) && !entry.deletedAt && quantities.some((value) => value !== '0')
}

function createHarness(stored: ReturnType<typeof location>, balances: Balance[]) {
  const em = {
    findOne: jest.fn(async (_entity: unknown, filters: Record<string, unknown>) => {
      if (filters.location !== undefined) return balances.find((entry) => isStockedOutside(entry, filters as BalanceFilters)) ?? null
      if (filters.code !== undefined && filters.warehouse !== undefined) return null
      if (filters.id === SOURCE_WAREHOUSE_ID || filters.id === TARGET_WAREHOUSE_ID) return warehouseRef(filters.id)
      return filters.id === stored.id && !(filters.deletedAt === null && stored.deletedAt) ? stored : null
    }),
    find: jest.fn(async () => []),
    flush: jest.fn(async () => undefined),
    begin: jest.fn(async () => undefined),
    commit: jest.fn(async () => undefined),
    rollback: jest.fn(async () => undefined),
  }
  const ctx = {
    auth: { sub: '99999999-9999-4999-8999-999999999999', tenantId: TENANT, orgId: ORG },
    selectedOrganizationId: ORG,
    container: {
      resolve: (name: string) => {
        if (name === 'em') return { fork: () => em }
        if (name === 'dataEngine') return { markOrmEntityChange: jest.fn() }
        if (name === 'rbacService') return { userHasAllFeatures: async () => true }
        throw new Error(`unexpected resolve: ${name}`)
      },
    },
  }
  return { em, ctx }
}

function runUpdate(input: Record<string, unknown>, harness: ReturnType<typeof createHarness>) {
  return commandRegistry.get('wms.locations.update')!.execute(input as never, harness.ctx as never)
}

describe('WMS location update — moving a location that holds stock to another warehouse', () => {
  beforeAll(async () => {
    commandRegistry.clear?.()
    await import('../configuration')
  })

  it('refuses with 409 while the location has stock on hand', async () => {
    const record = location()
    const harness = createHarness(record, [balance({ quantityOnHand: '5' })])

    await expect(runUpdate({ id: LOCATION_ID, warehouseId: TARGET_WAREHOUSE_ID, code: 'BIN-09' }, harness)).rejects.toMatchObject({
      status: 409,
      body: { error: STOCK_MESSAGE, code: 'location_has_stock', fieldErrors: { warehouseId: STOCK_MESSAGE } },
    })
    expect(record.warehouse.id).toBe(SOURCE_WAREHOUSE_ID)
    expect(record.code).toBe('BIN-01')
    expect(harness.em.flush).not.toHaveBeenCalled()
    expect(harness.em.findOne).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        location: LOCATION_ID,
        warehouse: { $ne: TARGET_WAREHOUSE_ID },
        tenantId: TENANT,
        deletedAt: null,
        $or: [{ quantityOnHand: { $ne: '0' } }, { quantityReserved: { $ne: '0' } }, { quantityAllocated: { $ne: '0' } }],
      }),
    )
    expect(harness.em.findOne).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ location: LOCATION_ID, organizationId: expect.anything() }),
    )
  })

  it('refuses with 409 while the location only has reserved or allocated quantity', async () => {
    const record = location()
    const harness = createHarness(record, [balance({ quantityReserved: '2' }), balance({ quantityAllocated: '1' })])

    await expect(runUpdate({ id: LOCATION_ID, warehouseId: TARGET_WAREHOUSE_ID }, harness)).rejects.toMatchObject({
      status: 409,
      body: { code: 'location_has_stock' },
    })
    expect(record.warehouse.id).toBe(SOURCE_WAREHOUSE_ID)
  })

  it('moves a location whose balances are all zero or archived', async () => {
    const record = location()
    const harness = createHarness(record, [balance(), balance({ quantityOnHand: '3', deletedAt: new Date() })])

    await runUpdate({ id: LOCATION_ID, warehouseId: TARGET_WAREHOUSE_ID }, harness)

    expect(record.warehouse.id).toBe(TARGET_WAREHOUSE_ID)
    expect(harness.em.flush).toHaveBeenCalledTimes(1)
  })

  it('moves a location back into the warehouse its stock was left in', async () => {
    const record = location({ warehouse: warehouseRef(TARGET_WAREHOUSE_ID) })
    const harness = createHarness(record, [balance({ quantityOnHand: '5' })])

    await runUpdate({ id: LOCATION_ID, warehouseId: SOURCE_WAREHOUSE_ID }, harness)

    expect(record.warehouse.id).toBe(SOURCE_WAREHOUSE_ID)
  })

  it('still updates a stocked location when its warehouse is resent unchanged', async () => {
    const record = location()
    const harness = createHarness(record, [balance({ quantityOnHand: '5' })])

    await runUpdate({ id: LOCATION_ID, warehouseId: SOURCE_WAREHOUSE_ID, code: 'BIN-02' }, harness)

    expect(record.code).toBe('BIN-02')
    expect(harness.em.flush).toHaveBeenCalledTimes(1)
  })

  it('refuses with 409 to undo a move once stock was received at the location in the new warehouse', async () => {
    const record = location()
    const balances: Balance[] = []
    const harness = createHarness(record, balances)
    const handler = commandRegistry.get('wms.locations.update')!
    const input = { id: LOCATION_ID, warehouseId: TARGET_WAREHOUSE_ID }
    const snapshots = await handler.prepare!(input as never, harness.ctx as never)
    await handler.execute(input as never, harness.ctx as never)
    balances.push(balance({ warehouseId: TARGET_WAREHOUSE_ID, quantityOnHand: '4' }))

    await expect(
      handler.undo!({ input, ctx: harness.ctx, logEntry: { commandPayload: { undo: snapshots } } } as never),
    ).rejects.toMatchObject({ status: 409, body: { code: 'location_has_stock' } })
    expect(record.warehouse.id).toBe(TARGET_WAREHOUSE_ID)
    expect(harness.em.flush).toHaveBeenCalledTimes(1)
  })

  it('restores a deleted stocked location in its own warehouse without the stock check', async () => {
    const record = location()
    const balances: Balance[] = []
    const harness = createHarness(record, balances)
    const handler = commandRegistry.get('wms.locations.delete')!
    const input = { id: LOCATION_ID }
    const snapshots = await handler.prepare!(input as never, harness.ctx as never)
    await handler.execute(input as never, harness.ctx as never)
    harness.em.findOne.mockClear()
    balances.push(balance({ quantityOnHand: '5' }))

    await handler.undo!({ input, ctx: harness.ctx, logEntry: { commandPayload: { undo: snapshots } } } as never)

    expect(record.deletedAt).toBeNull()
    expect(harness.em.findOne).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ location: LOCATION_ID }))
  })
})
