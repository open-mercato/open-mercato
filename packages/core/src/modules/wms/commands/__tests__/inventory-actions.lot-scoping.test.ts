/** @jest-environment node */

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
const OTHER_TENANT = '11111111-1111-4111-8111-999999999999'
const ORG = '22222222-2222-4222-8222-222222222222'
const OTHER_ORG = '22222222-2222-4222-8222-999999999999'
const WAREHOUSE_ID = '55555555-5555-4555-8555-555555555555'
const LOCATION_A_ID = '66666666-6666-4666-8666-666666666666'
const LOCATION_B_ID = '66666666-6666-4666-8666-777777777777'
const VARIANT_ID = '77777777-7777-4777-8777-777777777777'
const USER_ID = '99999999-9999-4999-8999-999999999999'
const REFERENCE_ID = '88888888-8888-4888-8888-888888888888'

const OWN_LOT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-000000000001'
const FOREIGN_ORG_LOT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-000000000002'
const FOREIGN_TENANT_LOT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-000000000003'
const DELETED_LOT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-000000000004'

type LotRecord = {
  id: string
  tenantId: string
  organizationId: string
  deletedAt: Date | null
}

const LOTS: LotRecord[] = [
  { id: OWN_LOT_ID, tenantId: TENANT, organizationId: ORG, deletedAt: null },
  { id: FOREIGN_ORG_LOT_ID, tenantId: TENANT, organizationId: OTHER_ORG, deletedAt: null },
  { id: FOREIGN_TENANT_LOT_ID, tenantId: OTHER_TENANT, organizationId: OTHER_ORG, deletedAt: null },
  { id: DELETED_LOT_ID, tenantId: TENANT, organizationId: ORG, deletedAt: new Date('2026-01-01T00:00:00.000Z') },
]

function createEm() {
  const balances: Array<Record<string, unknown>> = [
    {
      id: 'balance-src',
      tenantId: TENANT,
      organizationId: ORG,
      warehouse: { id: WAREHOUSE_ID },
      location: { id: LOCATION_A_ID },
      catalogVariantId: VARIANT_ID,
      lot: { id: OWN_LOT_ID },
      serialNumber: null,
      quantityOnHand: '10',
      quantityReserved: '0',
      quantityAllocated: '0',
    },
  ]
  const movements: Array<Record<string, unknown>> = []
  const persisted: Array<Record<string, unknown>> = []

  const em = {
    findOne: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
      if (entity === InventoryBalance) {
        const locId = typeof where.location === 'string' ? where.location : (where.location as { id?: string } | undefined)?.id
        const lotId = typeof where.lot === 'string' ? where.lot : (where.lot as { id?: string } | null | undefined)?.id ?? null
        return (
          balances.find(
            (b) =>
              b.tenantId === where.tenantId &&
              b.organizationId === where.organizationId &&
              (b.location as { id: string }).id === locId &&
              ((b.lot as { id: string } | null)?.id ?? null) === lotId,
          ) ?? null
        )
      }
      if (entity === InventoryMovement) {
        return null
      }
      return null
    }),
    create: jest.fn((entity: unknown, payload: Record<string, unknown>) => {
      const record = { id: `created-${persisted.length + 1}`, __entity: entity, ...payload }
      return record
    }),
    persist: jest.fn((record: Record<string, unknown>) => {
      persisted.push(record)
      if (record.__entity === InventoryMovement) movements.push(record)
      if (record.__entity === InventoryBalance) balances.push(record)
    }),
    flush: jest.fn(async () => undefined),
    execute: jest.fn(async () => [{ pg_advisory_xact_lock: '' }]),
    getReference: jest.fn((_entity: unknown, id: string) => ({ id })),
    getConnection: jest.fn(() => ({
      execute: jest.fn(async () => []),
    })),
    getTransactionContext: jest.fn(() => undefined),
    fork: jest.fn(),
    transactional: jest.fn(),
  }
  em.fork.mockReturnValue(em)
  em.transactional.mockImplementation(async (cb: (trx: typeof em) => Promise<unknown>) => cb(em))
  return { em, balances, movements, persisted }
}

function createCtx(em: ReturnType<typeof createEm>['em']) {
  return {
    container: {
      resolve: (name: string) => {
        if (name === 'em') return em
        if (name === 'dataEngine') return {}
        if (name === 'queryEngine') {
          return {
            query: async () => ({ items: [{ id: VARIANT_ID, sku: 'SKU-1' }] }),
          }
        }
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

function setupLookups() {
  findOneWithDecryption.mockImplementation(async (_em: unknown, entity: unknown, where: Record<string, unknown>) => {
    if (entity === Warehouse) {
      return { id: WAREHOUSE_ID, tenantId: TENANT, organizationId: ORG }
    }
    if (entity === WarehouseLocation) {
      return { id: where.id, warehouse: { id: WAREHOUSE_ID }, tenantId: TENANT, organizationId: ORG, isActive: true }
    }
    if (entity === InventoryLot) {
      return (
        LOTS.find(
          (lot) =>
            lot.id === where.id &&
            lot.tenantId === where.tenantId &&
            lot.organizationId === where.organizationId &&
            (where.deletedAt === null ? lot.deletedAt === null : true),
        ) ?? null
      )
    }
    if (entity === InventoryBalance) {
      const locId = typeof where.location === 'string' ? where.location : (where.location as { id?: string } | undefined)?.id
      const lotId = typeof where.lot === 'string' ? where.lot : (where.lot as { id?: string } | null | undefined)?.id ?? null
      if (locId === LOCATION_A_ID && lotId === OWN_LOT_ID) {
        return {
          id: 'balance-src',
          tenantId: TENANT,
          organizationId: ORG,
          warehouse: { id: WAREHOUSE_ID },
          location: { id: LOCATION_A_ID },
          catalogVariantId: VARIANT_ID,
          lot: { id: OWN_LOT_ID },
          serialNumber: null,
          quantityOnHand: '10',
          quantityReserved: '0',
          quantityAllocated: '0',
        }
      }
      return null
    }
    return null
  })
  findWithDecryption.mockImplementation(async (_em: unknown, entity: unknown, where: Record<string, unknown>) => {
    if (entity === InventoryBalance) {
      const locIn = (where.location as { $in?: string[] } | undefined)?.$in ?? []
      const lotId = typeof where.lot === 'string' ? where.lot : (where.lot as { id?: string } | null | undefined)?.id ?? null
      if (locIn.includes(LOCATION_A_ID) && lotId === OWN_LOT_ID) {
        return [{
          id: 'balance-src',
          tenantId: TENANT,
          organizationId: ORG,
          warehouse: { id: WAREHOUSE_ID },
          location: { id: LOCATION_A_ID },
          catalogVariantId: VARIANT_ID,
          lot: { id: OWN_LOT_ID },
          serialNumber: null,
          quantityOnHand: '10',
          quantityReserved: '0',
          quantityAllocated: '0',
        }]
      }
    }
    return []
  })
}

describe('wms inventory mutation explicit lot-ID scoping', () => {
  beforeAll(async () => {
    await import('../inventory-actions')
  })

  beforeEach(() => {
    findOneWithDecryption.mockReset()
    findWithDecryption.mockReset()
    setupLookups()
  })

  const buildCommandInputs = (lotId: string) => [
    {
      commandId: 'wms.inventory.receive',
      input: {
        tenantId: TENANT,
        organizationId: ORG,
        warehouseId: WAREHOUSE_ID,
        locationId: LOCATION_A_ID,
        catalogVariantId: VARIANT_ID,
        lotId,
        quantity: 5,
        referenceType: 'manual',
        referenceId: REFERENCE_ID,
        performedBy: USER_ID,
      },
    },
    {
      commandId: 'wms.inventory.adjust',
      input: {
        tenantId: TENANT,
        organizationId: ORG,
        warehouseId: WAREHOUSE_ID,
        locationId: LOCATION_A_ID,
        catalogVariantId: VARIANT_ID,
        lotId,
        delta: 2,
        reason: 'Scoped adjust',
        referenceType: 'manual',
        referenceId: REFERENCE_ID,
        performedBy: USER_ID,
      },
    },
    {
      commandId: 'wms.inventory.move',
      input: {
        tenantId: TENANT,
        organizationId: ORG,
        warehouseId: WAREHOUSE_ID,
        fromLocationId: LOCATION_A_ID,
        toLocationId: LOCATION_B_ID,
        catalogVariantId: VARIANT_ID,
        lotId,
        quantity: 3,
        reason: 'Scoped move',
        referenceType: 'manual',
        referenceId: REFERENCE_ID,
        performedBy: USER_ID,
      },
    },
    {
      commandId: 'wms.inventory.cycleCount',
      input: {
        tenantId: TENANT,
        organizationId: ORG,
        warehouseId: WAREHOUSE_ID,
        locationId: LOCATION_A_ID,
        catalogVariantId: VARIANT_ID,
        lotId,
        countedQuantity: 8,
        autoAdjust: true,
        reason: 'Scoped cycle count',
        referenceId: REFERENCE_ID,
        performedBy: USER_ID,
      },
    },
  ]

  it('succeeds across receive, adjust, move, and cycleCount with an owned lot', async () => {
    for (const { commandId, input } of buildCommandInputs(OWN_LOT_ID)) {
      const { em, movements } = createEm()
      const handler = commandRegistry.get(commandId)
      expect(handler).toBeDefined()
      await expect(handler!.execute(input, createCtx(em) as never)).resolves.toBeTruthy()
      expect(movements.length).toBeGreaterThan(0)
    }
  })

  it.each([
    ['foreign-organization', FOREIGN_ORG_LOT_ID],
    ['foreign-tenant', FOREIGN_TENANT_LOT_ID],
    ['deleted', DELETED_LOT_ID],
  ] as const)(
    'rejects %s lotId with 404 across receive, adjust, move, and cycleCount without changing balances or movements',
    async (_caseName, lotId) => {
      for (const { commandId, input } of buildCommandInputs(lotId)) {
        const { em, balances, movements, persisted } = createEm()
        const initialBalanceOnHand = balances[0].quantityOnHand
        const handler = commandRegistry.get(commandId)
        expect(handler).toBeDefined()

        await expect(handler!.execute(input, createCtx(em) as never)).rejects.toMatchObject({
          status: 404,
        })
        expect(balances).toHaveLength(1)
        expect(balances[0].quantityOnHand).toBe(initialBalanceOnHand)
        expect(movements).toHaveLength(0)
        expect(persisted).toHaveLength(0)
      }
    },
  )
})
