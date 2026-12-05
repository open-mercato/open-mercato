/** @jest-environment node */

import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { Warehouse, WarehouseLocation } from '../../data/entities'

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
const WAREHOUSE_ID = '33333333-3333-4333-8333-333333333333'
const STAGING_ID = '44444444-4444-4444-8444-444444444444'
const BIN_ID = '55555555-5555-4555-8555-555555555555'
const OTHER_WAREHOUSE_LOCATION_ID = '66666666-6666-4666-8666-666666666666'
const INACTIVE_ID = '88888888-8888-4888-8888-888888888888'

type LocationRecord = {
  id: string
  tenantId: string
  organizationId: string
  warehouse: { id: string }
  type: string
  isActive: boolean
  deletedAt: Date | null
}

function location(id: string, overrides: Partial<LocationRecord> = {}): LocationRecord {
  return {
    id,
    tenantId: TENANT,
    organizationId: ORG,
    warehouse: { id: WAREHOUSE_ID },
    type: 'staging',
    isActive: true,
    deletedAt: null,
    ...overrides,
  }
}

function createStore() {
  const warehouse = {
    id: WAREHOUSE_ID,
    organizationId: ORG,
    tenantId: TENANT,
    name: 'Primary DC',
    code: 'PRIMARY',
    isActive: true,
    isPrimary: true,
    deletedAt: null,
    addressLine1: null,
    city: null,
    postalCode: null,
    country: null,
    timezone: null,
    packLocationId: null as string | null,
    metadata: null,
    createdAt: new Date('2026-04-15T00:00:00.000Z'),
    updatedAt: new Date('2026-04-15T00:00:00.000Z'),
  }
  const locations = new Map<string, LocationRecord>([
    [STAGING_ID, location(STAGING_ID)],
    [BIN_ID, location(BIN_ID, { type: 'bin' })],
    [OTHER_WAREHOUSE_LOCATION_ID, location(OTHER_WAREHOUSE_LOCATION_ID, { warehouse: { id: '77777777-7777-4777-8777-777777777777' } })],
    [INACTIVE_ID, location(INACTIVE_ID, { isActive: false })],
  ])

  const em = {
    findOne: jest.fn(async (entity: unknown, filters: { id?: string }) => {
      if (entity === WarehouseLocation) return locations.get(filters.id ?? '') ?? null
      if (entity === Warehouse && filters.id === warehouse.id) return warehouse
      return null
    }),
    find: jest.fn(async () => []),
    nativeUpdate: jest.fn(async () => undefined),
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => data),
    persist: jest.fn(() => em),
    flush: jest.fn(async () => undefined),
    begin: jest.fn(async () => undefined),
    commit: jest.fn(async () => undefined),
    rollback: jest.fn(async () => undefined),
  }

  return { em, warehouse }
}

function createCtx(em: ReturnType<typeof createStore>['em']) {
  return {
    auth: { sub: '99999999-9999-4999-8999-999999999999', tenantId: TENANT, orgId: ORG },
    selectedOrganizationId: ORG,
    container: {
      resolve: (name: string) => {
        if (name === 'em') return { fork: () => em }
        if (name === 'dataEngine') {
          return {
            setCustomFields: jest.fn().mockResolvedValue(undefined),
            markOrmEntityChange: jest.fn(),
            flushOrmEntityChanges: jest.fn().mockResolvedValue(undefined),
          }
        }
        if (name === 'rbacService') return { userHasAllFeatures: async () => true }
        throw new Error(`unexpected resolve: ${name}`)
      },
    },
  }
}

describe('WMS warehouse pack location', () => {
  beforeAll(async () => {
    commandRegistry.clear?.()
    await import('../configuration')
  })

  it('stores an active staging location in the same warehouse', async () => {
    const store = createStore()
    const handler = commandRegistry.get('wms.warehouses.update')!
    await handler.execute!(
      { id: WAREHOUSE_ID, packLocationId: STAGING_ID },
      createCtx(store.em) as never,
    )
    expect(store.warehouse.packLocationId).toBe(STAGING_ID)
  })

  it('clears the pack location when the form sends an empty value', async () => {
    const store = createStore()
    store.warehouse.packLocationId = STAGING_ID
    const handler = commandRegistry.get('wms.warehouses.update')!
    await handler.execute!(
      { id: WAREHOUSE_ID, packLocationId: '' },
      createCtx(store.em) as never,
    )
    expect(store.warehouse.packLocationId).toBeNull()
  })

  it.each([
    ['bin', BIN_ID],
    ['other warehouse', OTHER_WAREHOUSE_LOCATION_ID],
    ['inactive staging', INACTIVE_ID],
  ])('rejects a %s location', async (_label, packLocationId) => {
    const store = createStore()
    const handler = commandRegistry.get('wms.warehouses.update')!
    await expect(
      handler.execute!(
        { id: WAREHOUSE_ID, packLocationId },
        createCtx(store.em) as never,
      ),
    ).rejects.toMatchObject({ status: 422, body: { code: 'pack_location_invalid' } })
    expect(store.warehouse.packLocationId).toBeNull()
    expect(store.em.commit).not.toHaveBeenCalled()
  })

  it('rejects a pack location on create because the warehouse has no locations yet', async () => {
    const store = createStore()
    const handler = commandRegistry.get('wms.warehouses.create')!
    await expect(
      handler.execute!(
        {
          tenantId: TENANT,
          organizationId: ORG,
          name: 'New DC',
          code: 'NEW',
          packLocationId: STAGING_ID,
        },
        createCtx(store.em) as never,
      ),
    ).rejects.toMatchObject({ status: 422, body: { code: 'pack_location_invalid' } })
    expect(store.em.create).not.toHaveBeenCalled()
  })
})
