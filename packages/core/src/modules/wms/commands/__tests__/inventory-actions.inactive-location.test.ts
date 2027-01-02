/** @jest-environment node */

import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import {
  InventoryBalance,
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
const ACTIVE_LOCATION_ID = '66666666-6666-4666-8666-666666666666'
const INACTIVE_LOCATION_ID = '67676767-6767-4767-8767-676767676767'
const OTHER_ACTIVE_LOCATION_ID = '68686868-6868-4868-8868-686868686868'
const VARIANT_ID = '77777777-7777-4777-8777-777777777777'
const USER_ID = '99999999-9999-4999-8999-999999999999'
const REFERENCE_ID = '88888888-8888-4888-8888-888888888888'
const MOVEMENT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

const INACTIVE_LOCATION_ERROR = { status: 422, body: { error: 'inactive_location' } }
const INACTIVE_WAREHOUSE_ERROR = { status: 422, body: { error: 'inactive_warehouse' } }

function createEm() {
  const em = {
    findOne: jest.fn(),
    create: jest.fn((_entity: unknown, payload: Record<string, unknown>) => ({ id: 'generated-id', ...payload })),
    persist: jest.fn(),
    flush: jest.fn(async () => undefined),
    execute: jest.fn(async () => [{ id: VARIANT_ID }]),
    getReference: jest.fn((_entity: unknown, id: string) => ({ id })),
    getConnection: jest.fn(() => ({ execute: jest.fn(async () => []) })),
    getTransactionContext: jest.fn(() => undefined),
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
        if (name === 'queryEngine') return { query: async () => ({ items: [{ id: VARIANT_ID, sku: 'SKU-1' }] }) }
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

function mockLookups(options: { existingMovement: boolean; warehouseActive?: boolean }) {
  const balance = {
    id: 'balance-1',
    tenantId: TENANT,
    organizationId: ORG,
    warehouse: { id: WAREHOUSE_ID },
    location: { id: INACTIVE_LOCATION_ID },
    catalogVariantId: VARIANT_ID,
    lot: null,
    serialNumber: null,
    quantityOnHand: '5',
    quantityReserved: '0',
    quantityAllocated: '0',
  }
  findOneWithDecryption.mockImplementation(async (_em: unknown, entity: unknown, where: { id?: string }) => {
    if (entity === Warehouse) {
      return { id: WAREHOUSE_ID, tenantId: TENANT, organizationId: ORG, deletedAt: null, isActive: options.warehouseActive ?? true }
    }
    if (entity === WarehouseLocation) {
      return {
        id: where.id,
        tenantId: TENANT,
        organizationId: ORG,
        warehouse: { id: WAREHOUSE_ID },
        deletedAt: null,
        isActive: where.id !== INACTIVE_LOCATION_ID,
      }
    }
    if (entity === InventoryMovement) {
      return options.existingMovement
        ? { id: MOVEMENT_ID, tenantId: TENANT, organizationId: ORG, lot: null, quantity: '1' }
        : null
    }
    return null
  })
  const balances = [balance, { ...balance, id: 'balance-active', location: { id: ACTIVE_LOCATION_ID } }]
  findWithDecryption.mockImplementation(async (_em, entity, where) => {
    if (entity !== InventoryBalance) return []
    const location = where.location as string | { $in?: string[] } | undefined
    const locations = typeof location === 'string' ? [location] : location?.$in
    return balances.filter((row) => !locations || locations.includes(row.location.id))
  })
  return balance
}

const baseInput = {
  organizationId: ORG,
  tenantId: TENANT,
  warehouseId: WAREHOUSE_ID,
  catalogVariantId: VARIANT_ID,
  referenceType: 'manual',
  referenceId: REFERENCE_ID,
  performedBy: USER_ID,
}

async function run(commandId: string, input: Record<string, unknown>, em = createEm()) {
  return commandRegistry.get(commandId)!.execute({ ...baseInput, ...input }, createCtx(em) as never)
}

const intoInactive = { locationId: INACTIVE_LOCATION_ID }
const moveInto = { fromLocationId: ACTIVE_LOCATION_ID, toLocationId: INACTIVE_LOCATION_ID, quantity: 1, reason: 'relocate' }
const moveOut = { fromLocationId: INACTIVE_LOCATION_ID, toLocationId: ACTIVE_LOCATION_ID, quantity: 1, reason: 'relocate' }
const count = { ...intoInactive, autoAdjust: true, reason: 'cycle_count' }

describe('wms inventory writes into an inactive location', () => {
  beforeAll(async () => {
    await import('../inventory-actions')
  })

  beforeEach(() => {
    findOneWithDecryption.mockReset()
    findWithDecryption.mockReset().mockResolvedValue([])
  })

  it('records a legacy same-bin transfer once without changing on-hand or bypassing availability', async () => {
    mockLookups({ existingMovement: false })
    const em = createEm()
    const move = { ...moveInto, toLocationId: ACTIVE_LOCATION_ID, quantity: '1.23456' }
    await expect(run('wms.inventory.move', move, em)).resolves.toMatchObject({ movementId: 'generated-id' })
    expect(em.create).toHaveBeenCalledWith(InventoryMovement, expect.objectContaining({
      locationFrom: { id: ACTIVE_LOCATION_ID }, locationTo: { id: ACTIVE_LOCATION_ID }, quantity: '1.2346',
    }))
    const rows = await findWithDecryption.mock.results[0].value
    expect(rows[0].quantityOnHand).toBe('5')
    await expect(run('wms.inventory.move', { ...move, quantity: 6 })).rejects.toMatchObject({ status: 409 })
    await expect(run('wms.inventory.move', { ...move, requireDistinctLocations: true })).rejects.toThrow()
  })

  it('applies rounded quantities to the movement and both balances', async () => {
    const balance = mockLookups({ existingMovement: false })
    const em = createEm()
    await run('wms.inventory.move', { ...moveOut, quantity: '1.23455' }, em)
    expect(em.create).toHaveBeenCalledWith(InventoryMovement, expect.objectContaining({ quantity: '1.2346' }))
    expect(balance.quantityOnHand).toBe('3.7654')
    const rows = await findWithDecryption.mock.results[0].value
    expect(rows[1].quantityOnHand).toBe('6.2346')
  })

  it.each([
    ['rejects receiving into an inactive location', 'wms.inventory.receive', { ...intoInactive, quantity: 1 }],
    ['rejects moving stock into an inactive location', 'wms.inventory.move', moveInto],
    ['rejects a positive adjustment on an inactive location', 'wms.inventory.adjust', { ...intoInactive, delta: 2, reason: 'found' }],
    ['rejects a cycle count that raises stock on an inactive location', 'wms.inventory.cycleCount', { ...count, countedQuantity: 8 }],
  ])('%s', async (_title, commandId, input) => {
    const balance = mockLookups({ existingMovement: false })
    const em = createEm()
    await expect(run(commandId, input, em)).rejects.toMatchObject(INACTIVE_LOCATION_ERROR)
    expect(em.create).not.toHaveBeenCalledWith(InventoryMovement, expect.anything())
    expect(balance.quantityOnHand).toBe('5')
  })

  it.each([
    ['still moves stock out of an inactive location', 'wms.inventory.move', moveOut, false],
    ['still allows a negative adjustment on an inactive location', 'wms.inventory.adjust', { ...intoInactive, delta: -2, reason: 'drain' }, false],
    ['still posts a cycle count that lowers stock on an inactive location', 'wms.inventory.cycleCount', { ...count, countedQuantity: 3 }, false],
    ['still replays a receipt posted before the location was deactivated', 'wms.inventory.receive', { ...intoInactive, quantity: 1 }, true],
    ['still replays a move posted before the location was deactivated', 'wms.inventory.move', moveInto, true],
    ['still replays an adjustment posted before the location was deactivated', 'wms.inventory.adjust', { ...intoInactive, delta: 2, reason: 'found' }, true],
    ['still replays a cycle count posted before the location was deactivated', 'wms.inventory.cycleCount', { ...count, countedQuantity: 8 }, true],
  ])('%s', async (_title, commandId, input, existingMovement) => {
    mockLookups({ existingMovement })
    await expect(run(commandId, input)).resolves.toMatchObject({ movementId: existingMovement ? MOVEMENT_ID : 'generated-id' })
  })
})

describe('wms inventory writes into a deactivated warehouse', () => {
  const atActive = { locationId: ACTIVE_LOCATION_ID }
  const countActive = { ...atActive, autoAdjust: true, reason: 'cycle_count' }

  beforeAll(async () => {
    await import('../inventory-actions')
  })

  beforeEach(() => {
    findOneWithDecryption.mockReset()
    findWithDecryption.mockReset()
  })

  it.each([
    ['rejects receiving into a deactivated warehouse', 'wms.inventory.receive', { ...atActive, quantity: 1 }],
    ['rejects a positive adjustment in a deactivated warehouse', 'wms.inventory.adjust', { ...atActive, delta: 2, reason: 'found' }],
    ['rejects a cycle count that raises stock in a deactivated warehouse', 'wms.inventory.cycleCount', { ...countActive, countedQuantity: 8 }],
  ])('%s', async (_title, commandId, input) => {
    const balance = mockLookups({ existingMovement: false, warehouseActive: false })
    const em = createEm()
    await expect(run(commandId, input, em)).rejects.toMatchObject(INACTIVE_WAREHOUSE_ERROR)
    expect(em.create).not.toHaveBeenCalledWith(InventoryMovement, expect.anything())
    expect(balance.quantityOnHand).toBe('5')
  })

  it.each([
    ['still allows a negative adjustment in a deactivated warehouse', 'wms.inventory.adjust', { ...atActive, delta: -2, reason: 'drain' }, false],
    ['still posts a cycle count that lowers stock in a deactivated warehouse', 'wms.inventory.cycleCount', { ...countActive, countedQuantity: 3 }, false],
    ['still moves stock between locations of a deactivated warehouse', 'wms.inventory.move', { ...moveOut, fromLocationId: ACTIVE_LOCATION_ID, toLocationId: OTHER_ACTIVE_LOCATION_ID }, false],
    ['still replays a receipt posted before the warehouse was deactivated', 'wms.inventory.receive', { ...atActive, quantity: 1 }, true],
    ['still replays an adjustment posted before the warehouse was deactivated', 'wms.inventory.adjust', { ...atActive, delta: 2, reason: 'found' }, true],
    ['still replays a cycle count posted before the warehouse was deactivated', 'wms.inventory.cycleCount', { ...countActive, countedQuantity: 8 }, true],
  ])('%s', async (_title, commandId, input, existingMovement) => {
    mockLookups({ existingMovement, warehouseActive: false })
    await expect(run(commandId, input)).resolves.toMatchObject({ movementId: existingMovement ? MOVEMENT_ID : 'generated-id' })
  })
})
