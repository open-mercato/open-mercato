/** @jest-environment node */

import {
  InventoryBalance,
  InventoryLot,
  InventoryMovement,
  ProductInventoryProfile,
  Warehouse,
  WarehouseLocation,
} from '../../data/entities'
import { inventoryAdjustSchema } from '../../data/validators'
import {
  applyInventoryImport,
  validateInventoryImport,
} from '../inventoryImportService'

const findOneWithDecryption = jest.fn()
const findWithDecryption = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryption(...args),
  findWithDecryption: (...args: unknown[]) => findWithDecryption(...args),
}))

jest.mock('@open-mercato/shared/lib/db/advisoryLock', () => ({
  withAdvisoryXactLock: (em: unknown, _key: string, work: (em: unknown) => Promise<unknown>) => work(em),
}))

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const WAREHOUSE_ID = '55555555-5555-4555-8555-555555555555'
const LOCATION_ID = '66666666-6666-4666-8666-666666666666'
const VARIANT_ID = '77777777-7777-4777-8777-777777777777'
const USER_ID = '99999999-9999-4999-8999-999999999999'

const queryEngine = {
  query: jest.fn(),
}

function createEm(legacyMovementRows: Array<{ id: string; row_number: string }> = [], lookupError?: Error) {
  return {
    resetTransactionContext: jest.fn(),
    execute: jest.fn(async (_sql: string, _parameters: string[]) => {
      if (lookupError) throw lookupError
      return legacyMovementRows
    }),
  }
}

function createCtx(em = createEm()) {
  return {
    container: {
      resolve: (name: string) => {
        if (name === 'em') return em
        if (name === 'queryEngine') return queryEngine
        if (name === 'commandBus') {
          return {
            execute: jest.fn(async () => ({ result: { movementId: 'movement-1' } })),
          }
        }
        throw new Error(`Unexpected resolve: ${name}`)
      },
    },
    auth: { sub: USER_ID, tenantId: TENANT, orgId: ORG },
    organizationScope: null,
    selectedOrganizationId: ORG,
    organizationIds: [ORG],
  }
}

function mockWarehouseLocationVariant(currentOnHand = 0, options?: { locationActive?: boolean; warehouseActive?: boolean }) {
  findOneWithDecryption.mockImplementation(async (_em, entity) => {
    if (entity === Warehouse) {
      return {
        id: WAREHOUSE_ID,
        code: 'WH-MAIN',
        ...(options?.warehouseActive !== undefined ? { isActive: options.warehouseActive } : {}),
      }
    }
    if (entity === WarehouseLocation) {
      return {
        id: LOCATION_ID,
        code: 'BIN-1',
        warehouse: WAREHOUSE_ID,
        ...(options?.locationActive !== undefined ? { isActive: options.locationActive } : {}),
      }
    }
    if (entity === InventoryLot) return null
    return null
  })
  findWithDecryption.mockResolvedValue(currentOnHand > 0 ? [{ quantityOnHand: String(currentOnHand) }] : [])
  queryEngine.query.mockResolvedValue({
    items: [{ id: VARIANT_ID, sku: 'SKU-001' }],
  })
}

function mockTrackingProfile(profile: { trackLot: boolean; trackSerial: boolean }) {
  const lookup = findOneWithDecryption.getMockImplementation()
  findOneWithDecryption.mockImplementation(async (em: unknown, entity: unknown, ...rest: unknown[]) =>
    entity === ProductInventoryProfile ? profile : lookup?.(em, entity, ...rest),
  )
}

describe('validateInventoryImport', () => {
  beforeEach(() => {
    findOneWithDecryption.mockReset()
    findWithDecryption.mockReset()
    queryEngine.query.mockReset()
  })

  it('flags ambiguous stock as a row error without suggesting an adjustment', async () => {
    mockWarehouseLocationVariant()
    findWithDecryption.mockResolvedValue([{ quantityOnHand: '2' }, { quantityOnHand: '3' }])
    const result = await validateInventoryImport(createCtx(), {
      tenantId: TENANT,
      organizationId: ORG,
      mode: 'reconcile',
      rows: [{ warehouseCode: 'WH-MAIN', locationCode: 'BIN-1', sku: 'SKU-001', quantity: '5' }],
    })
    expect(result.rows[0]).toMatchObject({ status: 'error', errors: ['duplicate_balance'] })
    expect(result.rows[0].resolved).toBeUndefined()
  })

  it('marks duplicate rows as errors by default', async () => {
    mockWarehouseLocationVariant(0)
    const ctx = createCtx()
    const result = await validateInventoryImport(ctx, {
      tenantId: TENANT,
      organizationId: ORG,
      rows: [
        {
          warehouseCode: 'WH-MAIN',
          locationCode: 'BIN-1',
          sku: 'SKU-001',
          quantity: '10',
        },
        {
          warehouseCode: 'WH-MAIN',
          locationCode: 'BIN-1',
          sku: 'SKU-001',
          quantity: '20',
        },
      ],
    })

    expect(result.summary.errorRows).toBe(1)
    expect(result.rows[1]?.status).toBe('error')
    expect(result.rows[1]?.errors).toContain('duplicate_row')
  })

  it('skips duplicate rows when skipDuplicates is enabled', async () => {
    mockWarehouseLocationVariant(0)
    const ctx = createCtx()
    const result = await validateInventoryImport(ctx, {
      tenantId: TENANT,
      organizationId: ORG,
      skipDuplicates: true,
      rows: [
        {
          warehouseCode: 'WH-MAIN',
          locationCode: 'BIN-1',
          sku: 'SKU-001',
          quantity: '10',
        },
        {
          warehouseCode: 'WH-MAIN',
          locationCode: 'BIN-1',
          sku: 'SKU-001',
          quantity: '20',
        },
      ],
    })

    expect(result.summary.errorRows).toBe(0)
    expect(result.summary.skipRows).toBe(1)
    expect(result.rows[1]?.status).toBe('skip')
    expect(result.rows[1]?.warnings).toContain('duplicate_row')
  })

  it('reports sku_not_found when catalog lookup is empty', async () => {
    mockWarehouseLocationVariant(0)
    queryEngine.query.mockResolvedValue({ items: [] })
    const ctx = createCtx()
    const result = await validateInventoryImport(ctx, {
      tenantId: TENANT,
      organizationId: ORG,
      rows: [
        {
          warehouseCode: 'WH-MAIN',
          locationCode: 'BIN-1',
          sku: 'MISSING-SKU',
          quantity: '5',
        },
      ],
    })

    expect(result.rows[0]?.status).toBe('error')
    expect(result.rows[0]?.errors).toContain('sku_not_found')
  })

  it('treats quantity as additive: delta equals quantity regardless of current on-hand balance', async () => {
    mockWarehouseLocationVariant(4)
    const ctx = createCtx()
    const result = await validateInventoryImport(ctx, {
      tenantId: TENANT,
      organizationId: ORG,
      rows: [
        {
          warehouseCode: 'WH-MAIN',
          locationCode: 'BIN-1',
          sku: 'SKU-001',
          quantity: '10',
        },
      ],
    })

    expect(result.rows[0]?.resolved?.currentOnHand).toBe(4)
    expect(result.rows[0]?.resolved?.delta).toBe(10)
  })

  // Regression test for #4105: importing a quantity smaller than the current
  // on-hand balance must add to stock, not reconcile down to the CSV value.
  it('adds the imported quantity on top of existing stock instead of reconciling down to it (#4105)', async () => {
    mockWarehouseLocationVariant(8)
    const ctx = createCtx()
    const result = await validateInventoryImport(ctx, {
      tenantId: TENANT,
      organizationId: ORG,
      rows: [
        {
          warehouseCode: 'WH-MAIN',
          locationCode: 'BIN-1',
          sku: 'SKU-001',
          quantity: '5',
        },
      ],
    })

    expect(result.rows[0]?.status).toBe('valid')
    expect(result.rows[0]?.warnings).toHaveLength(0)
    expect(result.rows[0]?.resolved?.currentOnHand).toBe(8)
    expect(result.rows[0]?.resolved?.delta).toBe(5)
  })

  it('skips a row with quantity 0 as a no-op instead of reconciling stock down to zero', async () => {
    mockWarehouseLocationVariant(3)
    const ctx = createCtx()
    const result = await validateInventoryImport(ctx, {
      tenantId: TENANT,
      organizationId: ORG,
      rows: [
        {
          warehouseCode: 'WH-MAIN',
          locationCode: 'BIN-1',
          sku: 'SKU-001',
          quantity: '0',
        },
      ],
    })

    expect(result.rows[0]?.status).toBe('skip')
    expect(result.rows[0]?.resolved?.delta).toBe(0)
  })

  it('reconciles quantity against current on-hand and warns when mode is reconcile', async () => {
    mockWarehouseLocationVariant(8)
    const ctx = createCtx()
    const result = await validateInventoryImport(ctx, {
      tenantId: TENANT,
      organizationId: ORG,
      mode: 'reconcile',
      rows: [
        {
          warehouseCode: 'WH-MAIN',
          locationCode: 'BIN-1',
          sku: 'SKU-001',
          quantity: '5',
        },
      ],
    })

    expect(result.rows[0]?.status).toBe('warning')
    expect(result.rows[0]?.warnings).toContain('overwriting_existing_balance')
    expect(result.rows[0]?.resolved?.currentOnHand).toBe(8)
    expect(result.rows[0]?.resolved?.delta).toBe(-3)
  })

  it('scopes warehouses, locations, lots and live balances to both tenant and organization', async () => {
    mockWarehouseLocationVariant(8)
    const baseLookup = findOneWithDecryption.getMockImplementation()!
    findOneWithDecryption.mockImplementation(async (em: unknown, entity: unknown, where: Record<string, unknown>) => {
      if (entity === InventoryLot) return { id: 'lot-1', lotNumber: 'LOT-1', catalogVariantId: VARIANT_ID }
      return baseLookup(em, entity, where)
    })
    const ctx = createCtx()
    await validateInventoryImport(ctx, {
      tenantId: TENANT,
      organizationId: ORG,
      mode: 'reconcile',
      rows: [
        {
          warehouseCode: 'WH-MAIN',
          locationCode: 'BIN-1',
          sku: 'SKU-001',
          lotNumber: 'LOT-1',
          quantity: '5',
        },
        {
          warehouseId: WAREHOUSE_ID,
          locationId: LOCATION_ID,
          sku: 'SKU-001',
          lotId: 'lot-1',
          quantity: '6',
        },
      ],
    })

    const warehouseLookups = findOneWithDecryption.mock.calls.filter((call) => call[1] === Warehouse)
    expect(warehouseLookups).toHaveLength(2)
    for (const call of warehouseLookups) {
      expect(call[2]).toEqual(expect.objectContaining({ organizationId: ORG, tenantId: TENANT }))
    }
    const locationLookups = findOneWithDecryption.mock.calls.filter((call) => call[1] === WarehouseLocation)
    expect(locationLookups).toHaveLength(2)
    for (const call of locationLookups) {
      expect(call[2]).toEqual(expect.objectContaining({ organizationId: ORG, tenantId: TENANT }))
    }
    const lotLookups = findOneWithDecryption.mock.calls.filter((call) => call[1] === InventoryLot)
    expect(lotLookups).toHaveLength(2)
    for (const call of lotLookups) {
      expect(call[2]).toEqual(expect.objectContaining({ organizationId: ORG, tenantId: TENANT }))
    }
    const balanceLookups = findWithDecryption.mock.calls.filter((call) => call[1] === InventoryBalance)
    expect(balanceLookups.length).toBeGreaterThan(0)
    for (const call of balanceLookups) {
      expect(call[2]).toEqual(expect.objectContaining({ tenantId: TENANT, organizationId: ORG }))
    }
  })

  it('does not warn about overwriting when reconcile mode target matches an empty bucket', async () => {
    mockWarehouseLocationVariant(0)
    const ctx = createCtx()
    const result = await validateInventoryImport(ctx, {
      tenantId: TENANT,
      organizationId: ORG,
      mode: 'reconcile',
      rows: [
        {
          warehouseCode: 'WH-MAIN',
          locationCode: 'BIN-1',
          sku: 'SKU-001',
          quantity: '10',
        },
      ],
    })

    expect(result.rows[0]?.status).toBe('valid')
    expect(result.rows[0]?.warnings).toHaveLength(0)
    expect(result.rows[0]?.resolved?.delta).toBe(10)
  })

  it.each([
    ['additive', '1,000'],
    ['additive', 'abc'],
    ['reconcile', '1,000'],
    ['reconcile', 'abc'],
    ['reconcile', '1,5'],
    ['reconcile', 'Infinity'],
  ] as const)('rejects an unparseable quantity in %s mode instead of treating %s as zero', async (mode, quantity) => {
    mockWarehouseLocationVariant(42)
    const ctx = createCtx()
    const result = await validateInventoryImport(ctx, {
      tenantId: TENANT,
      organizationId: ORG,
      mode,
      rows: [
        {
          warehouseCode: 'WH-MAIN',
          locationCode: 'BIN-1',
          sku: 'SKU-001',
          quantity,
        },
      ],
    })

    expect(result.rows[0]?.status).toBe('error')
    expect(result.rows[0]?.errors).toEqual(['quantity_invalid'])
    expect(result.rows[0]?.resolved).toBeUndefined()
    expect(result.ok).toBe(false)
  })

  it.each([['2.5', 2.5], ['1.00145', 1.0015]] as const)('previews the posted quantity for %s', async (quantity, posted) => {
    mockWarehouseLocationVariant(0)
    const ctx = createCtx()
    const result = await validateInventoryImport(ctx, {
      tenantId: TENANT,
      organizationId: ORG,
      rows: [
        {
          warehouseCode: 'WH-MAIN',
          locationCode: 'BIN-1',
          sku: 'SKU-001',
          quantity,
        },
      ],
    })

    expect(result.rows[0]?.status).toBe('valid')
    expect(result.rows[0]?.errors).toHaveLength(0)
    expect(result.rows[0]?.resolved?.delta).toBe(posted)
  })

  it.each([
    ['lot_required', { trackLot: true, trackSerial: false }],
    ['serial_required', { trackLot: false, trackSerial: true }],
  ] as const)('flags %s when the row would create an untracked bucket for a tracked variant', async (error, profile) => {
    mockWarehouseLocationVariant(0)
    mockTrackingProfile(profile)
    const result = await validateInventoryImport(createCtx(), {
      tenantId: TENANT,
      organizationId: ORG,
      rows: [{ warehouseCode: 'WH-MAIN', locationCode: 'BIN-1', sku: 'SKU-001', quantity: '3' }],
    })

    expect(result.rows[0]?.status).toBe('error')
    expect(result.rows[0]?.errors).toEqual([error])
    expect(result.ok).toBe(false)
  })

  it('flags lot_required when increasing an untracked bucket that already exists for a tracked variant', async () => {
    mockWarehouseLocationVariant(4)
    mockTrackingProfile({ trackLot: true, trackSerial: false })
    const result = await validateInventoryImport(createCtx(), {
      tenantId: TENANT,
      organizationId: ORG,
      rows: [{ warehouseCode: 'WH-MAIN', locationCode: 'BIN-1', sku: 'SKU-001', quantity: '3' }],
    })

    expect(result.rows[0]?.status).toBe('error')
    expect(result.rows[0]?.errors).toEqual(['lot_required'])
  })

  it('still accepts a reconcile-mode row that corrects an untracked bucket down for a tracked variant', async () => {
    mockWarehouseLocationVariant(4)
    mockTrackingProfile({ trackLot: true, trackSerial: false })
    const result = await validateInventoryImport(createCtx(), {
      tenantId: TENANT,
      organizationId: ORG,
      mode: 'reconcile',
      rows: [{ warehouseCode: 'WH-MAIN', locationCode: 'BIN-1', sku: 'SKU-001', quantity: '1' }],
    })

    expect(result.rows[0]?.status).toBe('warning')
    expect(result.rows[0]?.errors).toHaveLength(0)
    expect(result.rows[0]?.resolved?.delta).toBe(-3)
  })

  it('rejects duplicate, active and multi-unit serials in one batched import preview', async () => {
    mockWarehouseLocationVariant()
    mockTrackingProfile({ trackLot: false, trackSerial: true })
    const lookup = findOneWithDecryption.getMockImplementation()
    findOneWithDecryption.mockImplementation(async (manager, entity, where, ...rest) => {
      if (entity === WarehouseLocation && where.code === 'BIN-2') {
        return { id: 'second-bin', code: 'BIN-2', warehouse: WAREHOUSE_ID }
      }
      return lookup?.(manager, entity, where, ...rest)
    })
    const em = createEm([{ id: 'live-balance', row_number: '2' }])
    const stock = { warehouseCode: 'WH-MAIN', locationCode: 'BIN-1', sku: 'SKU-001', quantity: '1' }
    const result = await validateInventoryImport(createCtx(em), {
      tenantId: TENANT,
      organizationId: ORG,
      rows: [
        { ...stock, serialNumber: 'A' },
        { ...stock, serialNumber: 'B' },
        { ...stock, serialNumber: ' A ', locationCode: 'BIN-2' },
        { ...stock, serialNumber: 'C', quantity: '2' },
      ],
    })
    expect(result.summary).toMatchObject({ errorRows: 3, validRows: 1 })
    expect(result.rows.map((row) => row.errors)).toEqual([
      [], ['duplicate_serial'], ['duplicate_serial'], ['invalid_serial_quantity'],
    ])
    expect(em.execute).toHaveBeenCalledTimes(1)
    expect(em.execute).toHaveBeenCalledWith(expect.stringContaining('quantity_on_hand > 0'), [
      JSON.stringify([
        { row_number: 1, catalog_variant_id: VARIANT_ID, serial_number: 'A' },
        { row_number: 2, catalog_variant_id: VARIANT_ID, serial_number: 'B' },
      ]),
      ORG, TENANT,
    ])
  })

  it('does not flag the current serial as a duplicate when reconciling unchanged stock', async () => {
    mockWarehouseLocationVariant(1)
    const em = createEm()
    const result = await validateInventoryImport(createCtx(em), {
      tenantId: TENANT,
      organizationId: ORG,
      mode: 'reconcile',
      rows: [{ warehouseCode: 'WH-MAIN', locationCode: 'BIN-1', sku: 'SKU-001', quantity: '1', serialNumber: 'A' }],
    })
    expect(result.rows[0]).toMatchObject({ status: 'skip', errors: [] })
    expect(em.execute).not.toHaveBeenCalled()
  })

  it('reads the tracking profile once per distinct variant instead of once per row', async () => {
    mockWarehouseLocationVariant(0)
    mockTrackingProfile({ trackLot: true, trackSerial: false })
    const result = await validateInventoryImport(createCtx(), {
      tenantId: TENANT,
      organizationId: ORG,
      rows: [
        { warehouseCode: 'WH-MAIN', locationCode: 'BIN-1', sku: 'SKU-001', quantity: '3', serialNumber: 'A' },
        { warehouseCode: 'WH-MAIN', locationCode: 'BIN-1', sku: 'SKU-001', quantity: '3', serialNumber: 'B' },
      ],
    })

    expect(result.rows[0]?.errors).toEqual(['lot_required'])
    expect(result.rows[1]?.errors).toEqual(['lot_required'])
    const profileLookups = findOneWithDecryption.mock.calls.filter(([, entity]) => entity === ProductInventoryProfile)
    expect(profileLookups).toHaveLength(1)
  })

  it('falls back to a product-level tracking profile when no variant-level profile exists', async () => {
    mockWarehouseLocationVariant(0)
    queryEngine.query.mockResolvedValue({
      items: [{ id: VARIANT_ID, sku: 'SKU-001', product_id: 'product-1' }],
    })
    const lookup = findOneWithDecryption.getMockImplementation()
    findOneWithDecryption.mockImplementation(async (em: unknown, entity: unknown, where: Record<string, unknown>, ...rest: unknown[]) => {
      if (entity === ProductInventoryProfile) {
        if (where.catalogProductId === 'product-1' && where.catalogVariantId === null) {
          return { trackLot: true, trackSerial: false }
        }
        return null
      }
      return lookup?.(em, entity, where, ...rest)
    })

    const result = await validateInventoryImport(createCtx(), {
      tenantId: TENANT,
      organizationId: ORG,
      rows: [{ warehouseCode: 'WH-MAIN', locationCode: 'BIN-1', sku: 'SKU-001', quantity: '3' }],
    })

    expect(result.ok).toBe(false)
    expect(result.rows[0]?.status).toBe('error')
    expect(result.rows[0]?.errors).toEqual(['lot_required'])
  })

  it('flags additive rows that would add stock to an inactive location (#12067)', async () => {
    mockWarehouseLocationVariant(0, { locationActive: false })
    const ctx = createCtx()
    const result = await validateInventoryImport(ctx, {
      tenantId: TENANT,
      organizationId: ORG,
      rows: [
        {
          warehouseCode: 'WH-MAIN',
          locationCode: 'BIN-1',
          sku: 'SKU-001',
          quantity: '5',
        },
      ],
    })

    expect(result.ok).toBe(false)
    expect(result.summary.errorRows).toBe(1)
    expect(result.rows[0]?.status).toBe('error')
    expect(result.rows[0]?.errors).toContain('inactive_location')
    expect(result.rows[0]?.resolved).toBeUndefined()
  })

  it.each([
    ['additive', '5', 0, 'error'],
    ['reconcile', '5', 3, 'error'],
    ['reconcile', '1', 3, 'ok'],
  ] as const)('flags %s rows that would add stock to a deactivated warehouse (quantity %s, on hand %s)', async (mode, quantity, onHand, expected) => {
    mockWarehouseLocationVariant(onHand, { warehouseActive: false })
    const result = await validateInventoryImport(createCtx(), {
      tenantId: TENANT,
      organizationId: ORG,
      mode,
      rows: [{ warehouseCode: 'WH-MAIN', locationCode: 'BIN-1', sku: 'SKU-001', quantity }],
    })

    if (expected === 'error') {
      expect(result.rows[0]?.status).toBe('error')
      expect(result.rows[0]?.errors).toEqual(['inactive_warehouse'])
    } else {
      expect(result.rows[0]?.errors).toHaveLength(0)
      expect(result.rows[0]?.resolved?.delta).toBe(-2)
    }
  })

  it('skips zero-quantity additive rows on an inactive location instead of failing (#12067)', async () => {
    mockWarehouseLocationVariant(3, { locationActive: false })
    const ctx = createCtx()
    const result = await validateInventoryImport(ctx, {
      tenantId: TENANT,
      organizationId: ORG,
      rows: [
        {
          warehouseCode: 'WH-MAIN',
          locationCode: 'BIN-1',
          sku: 'SKU-001',
          quantity: '0',
        },
      ],
    })

    expect(result.ok).toBe(true)
    expect(result.rows[0]?.status).toBe('skip')
    expect(result.rows[0]?.errors).toHaveLength(0)
  })

  it('flags reconcile rows that raise stock in an inactive location while still allowing stock reductions (#12067)', async () => {
    mockWarehouseLocationVariant(8, { locationActive: false })
    const ctx = createCtx()

    const raising = await validateInventoryImport(ctx, {
      tenantId: TENANT,
      organizationId: ORG,
      mode: 'reconcile',
      rows: [
        {
          warehouseCode: 'WH-MAIN',
          locationCode: 'BIN-1',
          sku: 'SKU-001',
          quantity: '12',
        },
      ],
    })
    expect(raising.ok).toBe(false)
    expect(raising.rows[0]?.status).toBe('error')
    expect(raising.rows[0]?.errors).toContain('inactive_location')

    const draining = await validateInventoryImport(ctx, {
      tenantId: TENANT,
      organizationId: ORG,
      mode: 'reconcile',
      rows: [
        {
          warehouseCode: 'WH-MAIN',
          locationCode: 'BIN-1',
          sku: 'SKU-001',
          quantity: '5',
        },
      ],
    })
    expect(draining.ok).toBe(true)
    expect(draining.rows[0]?.status).toBe('warning')
    expect(draining.rows[0]?.errors).toHaveLength(0)
    expect(draining.rows[0]?.resolved?.delta).toBe(-3)
  })
})

describe('applyInventoryImport', () => {
  beforeEach(() => {
    findOneWithDecryption.mockReset()
    findWithDecryption.mockReset()
    queryEngine.query.mockReset()
  })

  it('rejects tampered delta values before applying', async () => {
    mockWarehouseLocationVariant(0)
    const ctx = createCtx()

    await expect(
      applyInventoryImport(ctx, {
        tenantId: TENANT,
        organizationId: ORG,
        importBatchId: '88888888-8888-4888-8888-888888888888',
        performedBy: USER_ID,
        rows: [
          {
            rowNumber: 1,
            warehouseId: WAREHOUSE_ID,
            locationId: LOCATION_ID,
            catalogVariantId: VARIANT_ID,
            quantity: 10,
            delta: 999,
          },
        ],
      }),
    ).rejects.toMatchObject({
      status: 400,
      body: { error: 'import_delta_tampering', rowNumber: 1 },
    })
  })

  // Regression test for #4105: the apply phase must post the row's quantity as an
  // additive delta, not reconcile against whatever the current balance happens to be.
  it('posts the imported quantity as an additive delta via wms.inventory.adjust (#4105)', async () => {
    mockWarehouseLocationVariant(0)
    const executeMock = jest.fn(async () => ({ result: { movementId: 'movement-1' } }))
    const ctx = {
      container: {
        resolve: (name: string) => {
          if (name === 'em') return createEm()
          if (name === 'commandBus') return { execute: executeMock }
          throw new Error(`Unexpected resolve: ${name}`)
        },
      },
      auth: { sub: USER_ID, tenantId: TENANT, orgId: ORG },
      organizationScope: null,
      selectedOrganizationId: ORG,
      organizationIds: [ORG],
    }

    const result = await applyInventoryImport(ctx, {
      tenantId: TENANT,
      organizationId: ORG,
      importBatchId: '88888888-8888-4888-8888-888888888888',
      performedBy: USER_ID,
      rows: [
        {
          rowNumber: 1,
          warehouseId: WAREHOUSE_ID,
          locationId: LOCATION_ID,
          catalogVariantId: VARIANT_ID,
          quantity: 5,
          delta: 5,
        },
      ],
    })

    expect(executeMock).toHaveBeenCalledWith(
      'wms.inventory.adjust',
      expect.objectContaining({ input: expect.objectContaining({ delta: 5 }) }),
    )
    expect(result.summary.applied).toBe(1)
  })

  it('passes the row lock transaction and its lifetime to wms.inventory.adjust', async () => {
    mockWarehouseLocationVariant(0)
    const em = createEm()
    const executeMock = jest.fn(async () => ({ result: { movementId: 'movement-1' } }))
    const ctx = {
      container: {
        resolve: (name: string) => {
          if (name === 'em') return em
          if (name === 'commandBus') return { execute: executeMock }
          throw new Error(`Unexpected resolve: ${name}`)
        },
      },
      auth: { sub: USER_ID, tenantId: TENANT, orgId: ORG },
      organizationScope: null,
      selectedOrganizationId: ORG,
      organizationIds: [ORG],
    }

    await applyInventoryImport(ctx, {
      tenantId: TENANT,
      organizationId: ORG,
      importBatchId: '88888888-8888-4888-8888-888888888888',
      performedBy: USER_ID,
      rows: [
        {
          rowNumber: 1,
          warehouseId: WAREHOUSE_ID,
          locationId: LOCATION_ID,
          catalogVariantId: VARIANT_ID,
          quantity: 5,
          delta: 5,
        },
      ],
    })

    expect(executeMock).toHaveBeenCalledWith(
      'wms.inventory.adjust',
      expect.objectContaining({
        ctx: expect.objectContaining({ transactionalEm: em, transactionLifetime: expect.any(Object) }),
      }),
    )
  })

  it('reports the branded error code of a CrudHttpError thrown from another bundle', async () => {
    mockWarehouseLocationVariant(0)
    const foreignError = Object.assign(new Error('insufficient'), {
      [Symbol.for('@open-mercato/CrudHttpError')]: true,
      status: 409,
      body: { error: 'insufficient_stock' },
    })
    const ctx = {
      container: {
        resolve: (name: string) => {
          if (name === 'em') return createEm()
          if (name === 'queryEngine') return queryEngine
          if (name === 'commandBus') return { execute: jest.fn(async () => { throw foreignError }) }
          throw new Error(`Unexpected resolve: ${name}`)
        },
      },
      auth: { sub: USER_ID, tenantId: TENANT, orgId: ORG },
      organizationScope: null,
      selectedOrganizationId: ORG,
      organizationIds: [ORG],
    }

    const result = await applyInventoryImport(ctx, {
      tenantId: TENANT,
      organizationId: ORG,
      importBatchId: '88888888-8888-4888-8888-888888888888',
      performedBy: USER_ID,
      continueOnError: true,
      rows: [
        {
          rowNumber: 1,
          warehouseId: WAREHOUSE_ID,
          locationId: LOCATION_ID,
          catalogVariantId: VARIANT_ID,
          quantity: 5,
          delta: 5,
        },
      ],
    })

    expect(result.rows[0]).toMatchObject({ status: 'failed', error: 'insufficient_stock' })
  })

  // Reconcile mode restores the pre-#4105 opening-balance semantics, but only when the
  // caller explicitly opts in via mode: 'reconcile'; the delta is recalculated server-side
  // against the live balance rather than trusting the client-submitted value.
  it('recalculates the delta against the live balance when mode is reconcile', async () => {
    mockWarehouseLocationVariant(8)
    const executeMock = jest.fn(async () => ({ result: { movementId: 'movement-1' } }))
    const ctx = {
      container: {
        resolve: (name: string) => {
          if (name === 'em') return createEm()
          if (name === 'commandBus') return { execute: executeMock }
          throw new Error(`Unexpected resolve: ${name}`)
        },
      },
      auth: { sub: USER_ID, tenantId: TENANT, orgId: ORG },
      organizationScope: null,
      selectedOrganizationId: ORG,
      organizationIds: [ORG],
    }

    const result = await applyInventoryImport(ctx, {
      tenantId: TENANT,
      organizationId: ORG,
      importBatchId: '88888888-8888-4888-8888-888888888888',
      performedBy: USER_ID,
      mode: 'reconcile',
      rows: [
        {
          rowNumber: 1,
          warehouseId: WAREHOUSE_ID,
          locationId: LOCATION_ID,
          catalogVariantId: VARIANT_ID,
          quantity: 5,
          delta: -3,
        },
      ],
    })

    expect(executeMock).toHaveBeenCalledWith(
      'wms.inventory.adjust',
      expect.objectContaining({
        input: expect.objectContaining({
          delta: -3,
          metadata: expect.objectContaining({ targetQuantity: 5 }),
        }),
      }),
    )
    expect(result.summary.applied).toBe(1)
  })

  it('rejects reconcile-mode rows whose submitted delta no longer matches the live balance', async () => {
    mockWarehouseLocationVariant(8)
    const ctx = {
      container: {
        resolve: (name: string) => {
          if (name === 'em') return createEm()
          if (name === 'commandBus') return { execute: jest.fn() }
          throw new Error(`Unexpected resolve: ${name}`)
        },
      },
      auth: { sub: USER_ID, tenantId: TENANT, orgId: ORG },
      organizationScope: null,
      selectedOrganizationId: ORG,
      organizationIds: [ORG],
    }

    await expect(
      applyInventoryImport(ctx, {
        tenantId: TENANT,
        organizationId: ORG,
        importBatchId: '88888888-8888-4888-8888-888888888888',
        performedBy: USER_ID,
        mode: 'reconcile',
        rows: [
          {
            rowNumber: 1,
            warehouseId: WAREHOUSE_ID,
            locationId: LOCATION_ID,
            catalogVariantId: VARIANT_ID,
            quantity: 5,
            delta: 5,
          },
        ],
      }),
    ).rejects.toMatchObject({
      status: 400,
      body: { error: 'import_delta_tampering', rowNumber: 1, expectedDelta: -3 },
    })
  })

  describe('retry idempotency', () => {
    async function captureReferenceIds(importBatchId: string, rowNumbers: number[]): Promise<string[]> {
      const executeMock = jest.fn(
        async (_commandId: string, _payload: { input: { referenceId: string } }) => ({
          result: { movementId: 'movement-1' },
        }),
      )
      const ctx = {
        container: {
          resolve: (name: string) => {
            if (name === 'em') return createEm()
            if (name === 'commandBus') return { execute: executeMock }
            throw new Error(`Unexpected resolve: ${name}`)
          },
        },
        auth: { sub: USER_ID, tenantId: TENANT, orgId: ORG },
        organizationScope: null,
        selectedOrganizationId: ORG,
        organizationIds: [ORG],
      }
      await applyInventoryImport(ctx, {
        tenantId: TENANT,
        organizationId: ORG,
        importBatchId,
        performedBy: USER_ID,
        rows: rowNumbers.map((rowNumber) => ({
          rowNumber,
          warehouseId: WAREHOUSE_ID,
          locationId: LOCATION_ID,
          catalogVariantId: VARIANT_ID,
          quantity: 5,
          delta: 5,
        })),
      })
      return executeMock.mock.calls.map(([, payload]) => payload.input.referenceId)
    }

    it('reuses the same movement referenceId when the same import batch is applied again', async () => {
      mockWarehouseLocationVariant(0)
      const first = await captureReferenceIds('88888888-8888-4888-8888-888888888888', [1])
      const retry = await captureReferenceIds('88888888-8888-4888-8888-888888888888', [1])
      const upperCaseRetry = await captureReferenceIds('AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA', [1])
      const lowerCaseRetry = await captureReferenceIds('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', [1])

      expect(retry[0]).toBe(first[0])
      expect(upperCaseRetry[0]).toBe(lowerCaseRetry[0])
    })

    it('produces referenceIds that wms.inventory.adjust accepts as UUIDs', async () => {
      mockWarehouseLocationVariant(0)
      const rowNumbers = Array.from({ length: 200 }, (_, index) => index + 1)
      const referenceIds = await captureReferenceIds('88888888-8888-4888-8888-888888888888', rowNumbers)

      const rejected = referenceIds.filter(
        (referenceId) => !inventoryAdjustSchema.shape.referenceId.safeParse(referenceId).success,
      )
      expect(referenceIds).toHaveLength(200)
      expect(rejected).toEqual([])
    })

    it('keeps referenceIds distinct across rows and across import batches', async () => {
      mockWarehouseLocationVariant(0)
      const [rowOne, rowTwo] = await captureReferenceIds('88888888-8888-4888-8888-888888888888', [1, 2])
      const [otherBatchRowOne] = await captureReferenceIds('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', [1])

      expect(rowTwo).not.toBe(rowOne)
      expect(otherBatchRowOne).not.toBe(rowOne)
    })

    it('treats a row applied before this fix (random referenceId) as already applied instead of posting it again', async () => {
      const LEGACY_MOVEMENT_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
      findOneWithDecryption.mockImplementation(async (_em, entity, where) => {
        if (entity === InventoryMovement && where.id === LEGACY_MOVEMENT_ID) {
          return {
            id: LEGACY_MOVEMENT_ID,
            warehouse: { id: WAREHOUSE_ID },
            locationTo: { id: LOCATION_ID },
            catalogVariantId: VARIANT_ID,
            lot: null,
            serialNumber: null,
            quantity: '5',
          }
        }
        return null
      })
      const em = createEm([{ id: LEGACY_MOVEMENT_ID, row_number: '1' }])
      const executeMock = jest.fn(async () => ({ result: { movementId: 'movement-1' } }))
      const ctx = {
        container: {
          resolve: (name: string) => {
            if (name === 'em') return em
            if (name === 'commandBus') return { execute: executeMock }
            throw new Error(`Unexpected resolve: ${name}`)
          },
        },
        auth: { sub: USER_ID, tenantId: TENANT, orgId: ORG },
        organizationScope: null,
        selectedOrganizationId: ORG,
        organizationIds: [ORG],
      }

      const result = await applyInventoryImport(ctx, {
        tenantId: TENANT,
        organizationId: ORG,
        importBatchId: 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA',
        performedBy: USER_ID,
        rows: [
          {
            rowNumber: 1,
            warehouseId: WAREHOUSE_ID,
            locationId: LOCATION_ID,
            catalogVariantId: VARIANT_ID,
            quantity: 5,
            delta: 5,
          },
          {
            rowNumber: 2,
            warehouseId: WAREHOUSE_ID,
            locationId: LOCATION_ID,
            catalogVariantId: VARIANT_ID,
            quantity: 3,
            delta: 3,
          },
        ],
      })

      expect(em.execute).toHaveBeenCalledTimes(1)
      expect(em.execute).toHaveBeenCalledWith(expect.stringContaining("lower(metadata->>'importBatchId')"), [
        ORG,
        TENANT,
        'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      ])
      expect(executeMock).toHaveBeenCalledTimes(1)
      expect(result.summary.applied).toBe(2)
      expect(result.rows[0]).toMatchObject({
        rowNumber: 1,
        status: 'applied',
        movementId: LEGACY_MOVEMENT_ID,
      })
    })

    it('reports a row conflict instead of replaying when the retried row no longer matches the recorded movement', async () => {
      const LEGACY_MOVEMENT_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
      findOneWithDecryption.mockImplementation(async (_em, entity, where) => {
        if (entity === InventoryMovement && where.id === LEGACY_MOVEMENT_ID) {
          return {
            id: LEGACY_MOVEMENT_ID,
            warehouse: { id: WAREHOUSE_ID },
            locationTo: { id: LOCATION_ID },
            catalogVariantId: VARIANT_ID,
            lot: null,
            serialNumber: null,
            // Recorded movement posted 5; the retried CSV now asks for 7.
            quantity: '5',
          }
        }
        return null
      })
      const executeMock = jest.fn(async () => ({ result: { movementId: 'movement-1' } }))
      const ctx = {
        container: {
          resolve: (name: string) => {
            if (name === 'em') return createEm([{ id: LEGACY_MOVEMENT_ID, row_number: '1' }])
            if (name === 'commandBus') return { execute: executeMock }
            throw new Error(`Unexpected resolve: ${name}`)
          },
        },
        auth: { sub: USER_ID, tenantId: TENANT, orgId: ORG },
        organizationScope: null,
        selectedOrganizationId: ORG,
        organizationIds: [ORG],
      }

      const result = await applyInventoryImport(ctx, {
        tenantId: TENANT,
        organizationId: ORG,
        importBatchId: '88888888-8888-4888-8888-888888888888',
        performedBy: USER_ID,
        continueOnError: true,
        rows: [
          {
            rowNumber: 1,
            warehouseId: WAREHOUSE_ID,
            locationId: LOCATION_ID,
            catalogVariantId: VARIANT_ID,
            quantity: 7,
            delta: 7,
          },
        ],
      })

      expect(executeMock).not.toHaveBeenCalled()
      expect(result.summary).toMatchObject({ applied: 0, failed: 1 })
      expect(result.rows[0]).toMatchObject({
        rowNumber: 1,
        status: 'failed',
        error: 'import_row_replay_mismatch',
      })
    })

    it('counts a replay lookup failure into the row result instead of letting it propagate out of applyInventoryImport', async () => {
      mockWarehouseLocationVariant(0)
      const executeMock = jest.fn(async () => ({ result: { movementId: 'movement-2' } }))
      const lookupError = new Error('connection reset')
      const ctx = {
        container: {
          resolve: (name: string) => {
            if (name === 'em') return createEm([], lookupError)
            if (name === 'commandBus') return { execute: executeMock }
            throw new Error(`Unexpected resolve: ${name}`)
          },
        },
        auth: { sub: USER_ID, tenantId: TENANT, orgId: ORG },
        organizationScope: null,
        selectedOrganizationId: ORG,
        organizationIds: [ORG],
      }

      const result = await applyInventoryImport(ctx, {
        tenantId: TENANT,
        organizationId: ORG,
        importBatchId: '88888888-8888-4888-8888-888888888888',
        performedBy: USER_ID,
        continueOnError: true,
        rows: [
          {
            rowNumber: 1,
            warehouseId: WAREHOUSE_ID,
            locationId: LOCATION_ID,
            catalogVariantId: VARIANT_ID,
            quantity: 5,
            delta: 5,
          },
          {
            rowNumber: 2,
            warehouseId: WAREHOUSE_ID,
            locationId: LOCATION_ID,
            catalogVariantId: VARIANT_ID,
            quantity: 5,
            delta: 5,
          },
        ],
      })

      // The adjustment command must never run when the replay lookup itself failed.
      expect(executeMock).not.toHaveBeenCalled()
      expect(result.summary).toMatchObject({ applied: 0, failed: 2 })
      expect(result.rows).toEqual([
        { rowNumber: 1, status: 'failed', error: 'apply_failed' },
        { rowNumber: 2, status: 'failed', error: 'apply_failed' },
      ])
    })
  })
})
