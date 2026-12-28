/** @jest-environment node */

import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { InventoryBalance, InventoryLot, InventoryMovement, ProductInventoryProfile, Warehouse, WarehouseLocation } from '../../data/entities'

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
const LOCATION_ID = '66666666-6666-4666-8666-666666666666'
const VARIANT_ID = '77777777-7777-4777-8777-777777777777'
const USER_ID = '99999999-9999-4999-8999-999999999999'
const REFERENCE_ID = '88888888-8888-4888-8888-888888888888'
const LOT_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'

type TrackingProfile = { trackLot: boolean; trackSerial: boolean } | null

function createEm(activeSerial = false) {
  const executeSql = jest.fn(async (sql: string, _params?: unknown[]) => {
    if (sql.includes('catalog_product_variants')) return [{ product_id: 'product-1' }]
    if (activeSerial && sql.includes('quantity_on_hand > 0')) return [{ id: 'existing-unit' }]
    return []
  })
  const em = {
    create: jest.fn((_entity: unknown, payload: Record<string, unknown>) => ({ id: 'generated-id', ...payload })),
    persist: jest.fn(),
    flush: jest.fn(async () => undefined),
    execute: executeSql,
    getConnection: jest.fn(() => ({ execute: executeSql })),
    getTransactionContext: jest.fn(() => undefined),
    getReference: jest.fn((_entity: unknown, id: string) => ({ id })),
    fork: jest.fn(),
    transactional: jest.fn(),
  }
  em.fork.mockReturnValue(em)
  em.transactional.mockImplementation(async (cb: (trx: typeof em) => Promise<unknown>) => cb(em))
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

function untrackedBucket(quantityOnHand: string) {
  return {
    id: 'balance-untracked',
    tenantId: TENANT,
    organizationId: ORG,
    warehouse: { id: WAREHOUSE_ID },
    location: { id: LOCATION_ID },
    catalogVariantId: VARIANT_ID,
    lot: null,
    serialNumber: null,
    quantityOnHand,
    quantityReserved: '0',
    quantityAllocated: '0',
  }
}

type Bucket = ReturnType<typeof untrackedBucket> | null

function mockLookups(profile: TrackingProfile, existingBucket: Bucket, bucketAfterLock: Bucket = existingBucket) {
  let balanceLookups = 0
  findWithDecryption.mockImplementation(async (_em, entity, where) => {
    if (entity !== InventoryBalance || !where.location) return []
    const balance = balanceLookups++ === 0 ? existingBucket : bucketAfterLock
    return balance ? [balance] : []
  })
  findOneWithDecryption.mockImplementation(async (_em, entity) => {
    if (entity === Warehouse) return { id: WAREHOUSE_ID, tenantId: TENANT, organizationId: ORG }
    if (entity === WarehouseLocation) {
      return { id: LOCATION_ID, tenantId: TENANT, organizationId: ORG, warehouse: { id: WAREHOUSE_ID }, isActive: true }
    }
    if (entity === ProductInventoryProfile && profile) {
      return { id: 'profile-1', tenantId: TENANT, organizationId: ORG, catalogVariantId: VARIANT_ID, ...profile }
    }
    if (entity === InventoryLot) {
      return { id: LOT_ID, tenantId: TENANT, organizationId: ORG, catalogVariantId: VARIANT_ID, deletedAt: null }
    }
    return null
  })
}

const baseInput = {
  organizationId: ORG,
  tenantId: TENANT,
  warehouseId: WAREHOUSE_ID,
  locationId: LOCATION_ID,
  catalogVariantId: VARIANT_ID,
  referenceId: REFERENCE_ID,
  performedBy: USER_ID,
}
const adjust = { command: 'wms.inventory.adjust', input: { ...baseInput, delta: 20, reason: 'correction', referenceType: 'manual' } }
const cycleCount = {
  command: 'wms.inventory.cycleCount',
  input: { ...baseInput, countedQuantity: 20, autoAdjust: true, reason: 'cycle count' },
}
const lotTracked = { trackLot: true, trackSerial: false }
const serialTracked = { trackLot: false, trackSerial: true }
const receive = { command: 'wms.inventory.receive', input: { ...baseInput, quantity: 1, referenceType: 'manual' } }

async function run(target: typeof adjust | typeof cycleCount | typeof receive, overrides: Record<string, unknown>, em: ReturnType<typeof createEm>) {
  return commandRegistry.get(target.command)!.execute({ ...target.input, ...overrides }, createCtx(em) as never)
}

function createdBalances(em: ReturnType<typeof createEm>) {
  return em.create.mock.calls.filter(([entity]) => entity === InventoryBalance)
}

describe('wms inventory adjust / cycle-count lot and serial tracking', () => {
  beforeAll(async () => {
    await import('../inventory-actions')
  })

  beforeEach(() => {
    findOneWithDecryption.mockReset()
    findWithDecryption.mockReset().mockResolvedValue([])
  })

  it.each([
    [receive, 'quantity'],
    [adjust, 'delta'],
    [cycleCount, 'countedQuantity'],
  ] as const)('locks and validates the serial before increasing stock through %s', async (target, field) => {
    const em = createEm(true)
    mockLookups(serialTracked, null)
    await expect(run(target, { [field]: 1, serialNumber: ' SN-001 ' }, em)).rejects.toMatchObject({
      status: 422, body: { error: 'duplicate_serial' },
    })
    const serialLocks = em.execute.mock.calls.filter(([sql]) => sql.includes('order by lock_key'))
    expect(serialLocks).toHaveLength(1)
    expect(serialLocks[0][1]).toEqual([`wms:active-serial:${ORG}:${TENANT}:${VARIANT_ID}:SN-001`])
    expect(em.execute).toHaveBeenCalledWith(
      expect.stringContaining('quantity_on_hand > 0'),
      [ORG, TENANT, VARIANT_ID, 'SN-001'],
    )
    expect(em.create.mock.calls.filter(([entity]) => entity === InventoryMovement)).toHaveLength(0)
  })

  it.each([
    [receive, { quantity: 2 }],
    [receive, { quantity: 0.5 }],
    [adjust, { delta: 2 }],
    [cycleCount, { countedQuantity: 2 }],
  ] as const)('refuses to create multiple or fractional units per serial through %s', async (target, overrides) => {
    const em = createEm()
    mockLookups(serialTracked, null)
    await expect(run(target, { ...overrides, serialNumber: 'SN-001' }, em)).rejects.toMatchObject({
      status: 422, body: { error: 'invalid_serial_quantity' },
    })
    expect(em.create.mock.calls.filter(([entity]) => entity === InventoryMovement)).toHaveLength(0)
  })

  it.each([
    ['adjust', 'lot_required', adjust, lotTracked, {}],
    ['adjust', 'serial_required', adjust, serialTracked, {}],
    ['adjust with only a lot', 'serial_required', adjust, { trackLot: true, trackSerial: true }, { lotId: LOT_ID }],
    ['cycle count', 'lot_required', cycleCount, lotTracked, {}],
    ['cycle count of zero', 'lot_required', cycleCount, lotTracked, { countedQuantity: 0 }],
  ])('%s refuses with %s instead of creating an untracked bucket', async (_label, error, target, profile, overrides) => {
    const em = createEm()
    mockLookups(profile, null)

    await expect(run(target, overrides, em)).rejects.toMatchObject({ status: 422, body: { error } })
    expect(createdBalances(em)).toHaveLength(0)
    expect(em.flush).not.toHaveBeenCalled()
  })

  it.each([
    ['a lot-tracked variant gets its lot', lotTracked, { lotId: LOT_ID }],
    ['the variant has no tracking', null, {}],
  ])('adjust creates the bucket when %s', async (_label, profile, overrides) => {
    const em = createEm()
    mockLookups(profile, null)

    await run(adjust, overrides, em)
    expect(createdBalances(em)).toHaveLength(1)
  })

  it.each([
    ['adjust', adjust, { delta: -3 }],
    ['cycle count', cycleCount, { countedQuantity: 2 }],
  ])('%s still corrects an untracked bucket that already exists for a lot-tracked variant', async (_label, target, overrides) => {
    const em = createEm()
    const existing = untrackedBucket('5')
    mockLookups(lotTracked, existing)

    await run(target, overrides, em)
    expect(existing.quantityOnHand).toBe('2')
    expect(createdBalances(em)).toHaveLength(0)
  })

  it('adjust skips the create-time check when the bucket is created concurrently before the lock is taken, but still refuses the increase', async () => {
    const em = createEm()
    const concurrent = untrackedBucket('5')
    mockLookups(lotTracked, null, concurrent)

    await expect(run(adjust, {}, em)).rejects.toMatchObject({ status: 422, body: { error: 'lot_required' } })
    expect(concurrent.quantityOnHand).toBe('5')
    expect(createdBalances(em)).toHaveLength(0)
  })

  it.each([
    ['adjust', adjust, { delta: 3 }],
    ['cycle count', cycleCount, { countedQuantity: 8 }],
  ])('%s refuses to increase an untracked bucket that already exists for a lot-tracked variant', async (_label, target, overrides) => {
    const em = createEm()
    const existing = untrackedBucket('5')
    mockLookups(lotTracked, existing)

    await expect(run(target, overrides, em)).rejects.toMatchObject({ status: 422, body: { error: 'lot_required' } })
    expect(existing.quantityOnHand).toBe('5')
    expect(createdBalances(em)).toHaveLength(0)
  })

  it.each([
    ['adjust', adjust],
    ['cycle count', cycleCount],
  ])('%s enforces a product-level tracking profile when no variant-level profile exists', async (_label, target) => {
    const em = createEm()
    findOneWithDecryption.mockImplementation(async (_em, entity, where: Record<string, unknown>) => {
      if (entity === Warehouse) return { id: WAREHOUSE_ID, tenantId: TENANT, organizationId: ORG }
      if (entity === WarehouseLocation) {
        return { id: LOCATION_ID, tenantId: TENANT, organizationId: ORG, warehouse: { id: WAREHOUSE_ID }, isActive: true }
      }
      if (entity === ProductInventoryProfile) {
        if (where.catalogProductId === 'product-1' && where.catalogVariantId === null) {
          return { id: 'product-profile-1', tenantId: TENANT, organizationId: ORG, catalogProductId: 'product-1', catalogVariantId: null, ...lotTracked }
        }
        return null
      }
      return null
    })

    await expect(run(target, {}, em)).rejects.toMatchObject({ status: 422, body: { error: 'lot_required' } })
    expect(createdBalances(em)).toHaveLength(0)
  })
})
