/** @jest-environment node */

import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { Warehouse, WarehouseLocation } from '../../data/entities'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    locale: 'pl',
    dict: {},
    t: (key: string) => `translated:${key}`,
    translate: (key: string) => `translated:${key}`,
  }),
}))

jest.mock('../../events', () => ({
  emitWmsEvent: jest.fn().mockResolvedValue(undefined),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (
    emInstance: { findOne: (...args: unknown[]) => unknown },
    entity: unknown,
    filters: unknown,
    options?: unknown,
  ) => emInstance.findOne(entity, filters, options),
  findWithDecryption: (
    emInstance: { find: (...args: unknown[]) => unknown },
    entity: unknown,
    filters: unknown,
    options?: unknown,
  ) => emInstance.find(entity, filters, options),
}))

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const USER = '99999999-9999-4999-8999-999999999999'
const WH_MAIN = '33333333-3333-4333-8333-333333333333'
const WH_OTHER = '44444444-4444-4444-8444-444444444444'
const LOC_MAIN = '55555555-5555-4555-8555-555555555555'
const LOC_OTHER = '66666666-6666-4666-8666-666666666666'

type StoredWarehouse = { id: string; organizationId: string; tenantId: string; deletedAt: Date | null }

type StoredLocation = {
  id: string
  organizationId: string
  tenantId: string
  warehouse: StoredWarehouse
  parent: StoredLocation | null
  code: string
  type: string
  isActive: boolean
  capacityUnits: string | null
  capacityWeight: string | null
  constraints: Record<string, unknown> | null
  metadata: Record<string, unknown> | null
  createdAt: Date
  updatedAt: Date
  deletedAt: Date | null
}

function makeWarehouse(id: string): StoredWarehouse {
  return { id, organizationId: ORG, tenantId: TENANT, deletedAt: null }
}

function makeLocation(id: string, code: string, warehouse: StoredWarehouse): StoredLocation {
  return {
    id,
    organizationId: ORG,
    tenantId: TENANT,
    warehouse,
    parent: null,
    code,
    type: 'bin',
    isActive: true,
    capacityUnits: null,
    capacityWeight: null,
    constraints: null,
    metadata: null,
    createdAt: new Date('2026-04-15T00:00:00.000Z'),
    updatedAt: new Date('2026-04-16T00:00:00.000Z'),
    deletedAt: null,
  }
}

function createHarness() {
  const mainWarehouse = makeWarehouse(WH_MAIN)
  const otherWarehouse = makeWarehouse(WH_OTHER)
  const warehouses = new Map([mainWarehouse, otherWarehouse].map((warehouse) => [warehouse.id, warehouse]))
  const mainLocation = makeLocation(LOC_MAIN, 'BIN-MAIN', mainWarehouse)
  const otherLocation = makeLocation(LOC_OTHER, 'RACK-OTHER', otherWarehouse)
  const locations = new Map([mainLocation, otherLocation].map((location) => [location.id, location]))
  const em = {
    isInTransaction: () => false,
    begin: jest.fn(async () => undefined),
    commit: jest.fn(async () => undefined),
    rollback: jest.fn(async () => undefined),
    getConnection: () => ({ execute: jest.fn(async () => []) }),
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ id: 'created-location', ...data })),
    persist: jest.fn(() => em),
    flush: jest.fn(async () => undefined),
    find: jest.fn(async () => []),
    findOne: jest.fn(async (entity: unknown, filters: Record<string, unknown>) => {
      if (typeof filters.id !== 'string') return null
      if (entity === Warehouse) return warehouses.get(filters.id) ?? null
      if (entity === WarehouseLocation) return locations.get(filters.id) ?? null
      return null
    }),
  }
  const ctx = {
    auth: { sub: USER, tenantId: TENANT, orgId: ORG },
    selectedOrganizationId: ORG,
    container: {
      resolve: (name: string) => {
        if (name === 'em') return { fork: () => em }
        if (name === 'dataEngine') {
          return {
            setCustomFields: jest.fn(async () => undefined),
            markOrmEntityChange: jest.fn(),
            flushOrmEntityChanges: jest.fn(async () => undefined),
          }
        }
        if (name === 'rbacService') return { userHasAllFeatures: async () => true }
        throw new Error(`unexpected resolve: ${name}`)
      },
    },
  }
  return { em, ctx, mainLocation }
}

function expectParentWarehouseMismatch(error: unknown) {
  expect(error).toBeInstanceOf(CrudHttpError)
  expect((error as CrudHttpError).status).toBe(422)
  expect((error as CrudHttpError).body).toEqual({
    error: 'translated:wms.validation.location.parentWarehouseMismatch',
    code: 'location_parent_warehouse_mismatch',
  })
}

describe('wms location parent from another warehouse', () => {
  beforeAll(async () => {
    commandRegistry.clear?.()
    await import('../configuration')
  })

  it('refuses wms.locations.create with a translated error and a stable code', async () => {
    const harness = createHarness()

    const error = await commandRegistry
      .get('wms.locations.create')!
      .execute(
        {
          tenantId: TENANT,
          organizationId: ORG,
          warehouseId: WH_MAIN,
          parentId: LOC_OTHER,
          code: 'BIN-NEW',
          type: 'bin',
        } as never,
        harness.ctx as never,
      )
      .catch((caught: unknown) => caught)

    expectParentWarehouseMismatch(error)
    expect(harness.em.create).not.toHaveBeenCalled()
    expect(harness.em.flush).not.toHaveBeenCalled()
  })

  it('refuses wms.locations.update with a translated error and a stable code', async () => {
    const harness = createHarness()

    const error = await commandRegistry
      .get('wms.locations.update')!
      .execute({ id: LOC_MAIN, parentId: LOC_OTHER } as never, harness.ctx as never)
      .catch((caught: unknown) => caught)

    expectParentWarehouseMismatch(error)
    expect(harness.mainLocation.parent).toBeNull()
    expect(harness.em.create).not.toHaveBeenCalled()
    expect(harness.em.flush).not.toHaveBeenCalled()
  })
})
