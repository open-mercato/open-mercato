/** @jest-environment node */

import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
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
const WAREHOUSE_ID = '33333333-3333-4333-8333-333333333333'
const LOC_ROOT = '44444444-4444-4444-8444-444444444444'
const LOC_CHILD = '55555555-5555-4555-8555-555555555555'
const LOC_GRANDCHILD = '66666666-6666-4666-8666-666666666666'
const LOC_OTHER = '77777777-7777-4777-8777-777777777777'
const LOC_LOOP = '88888888-8888-4888-8888-888888888888'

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

const warehouse: StoredWarehouse = { id: WAREHOUSE_ID, organizationId: ORG, tenantId: TENANT, deletedAt: null }

function makeLocation(id: string, code: string, parent: StoredLocation | null = null): StoredLocation {
  return {
    id,
    organizationId: ORG,
    tenantId: TENANT,
    warehouse,
    parent,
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

function createHarness(stored: StoredLocation[]) {
  const locations = new Map(stored.map((location) => [location.id, location]))
  const em = {
    isInTransaction: () => false,
    begin: jest.fn(async () => undefined),
    commit: jest.fn(async () => undefined),
    rollback: jest.fn(async () => undefined),
    getConnection: () => ({ execute: jest.fn(async () => []) }),
    persist: jest.fn(() => em),
    flush: jest.fn(async () => undefined),
    find: jest.fn(async () => []),
    findOne: jest.fn(async (entity: unknown, filters: Record<string, unknown>, _options?: { refresh?: boolean }) => {
      if (entity === Warehouse) return filters.id === WAREHOUSE_ID ? warehouse : null
      if (entity !== WarehouseLocation) return null
      if (typeof filters.id === 'string') {
        const location = locations.get(filters.id) ?? null
        if (!location) return null
        if (filters.deletedAt === null && location.deletedAt !== null) return null
        return location
      }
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
  return { em, ctx }
}

function buildHierarchy() {
  const root = makeLocation(LOC_ROOT, 'RACK-01')
  const child = makeLocation(LOC_CHILD, 'SHELF-01', root)
  const grandchild = makeLocation(LOC_GRANDCHILD, 'BIN-01', child)
  const other = makeLocation(LOC_OTHER, 'RACK-02')
  return { root, child, grandchild, other }
}

async function updateParent(ctx: unknown, id: string, parentId: string) {
  return commandRegistry
    .get('wms.locations.update')!
    .execute({ id, parentId } as never, ctx as never)
    .catch((error: unknown) => error)
}

describe('wms.locations.update parent cycle guard', () => {
  beforeAll(async () => {
    commandRegistry.clear?.()
    await import('../configuration')
  })

  it.each([
    ['itself', LOC_ROOT],
    ['its direct child', LOC_CHILD],
    ['a deeper descendant', LOC_GRANDCHILD],
  ])('rejects moving a location under %s', async (_label, parentId) => {
    const { root, child, grandchild, other } = buildHierarchy()
    const harness = createHarness([root, child, grandchild, other])

    const error = await updateParent(harness.ctx, LOC_ROOT, parentId)

    expect(error).toBeInstanceOf(CrudHttpError)
    expect((error as CrudHttpError).status).toBe(422)
    expect((error as CrudHttpError).body).toMatchObject({ code: 'location_parent_cycle' })
    expect(root.parent).toBeNull()
    expect(harness.em.flush).not.toHaveBeenCalled()
  })

  it('still allows moving a location under an unrelated location in the same warehouse', async () => {
    const { root, child, grandchild, other } = buildHierarchy()
    const harness = createHarness([root, child, grandchild, other])

    await commandRegistry
      .get('wms.locations.update')!
      .execute({ id: LOC_CHILD, parentId: LOC_OTHER } as never, harness.ctx as never)

    expect(child.parent).toBe(other)
    expect(grandchild.parent).toBe(child)
    expect(harness.em.flush).toHaveBeenCalledTimes(1)
    const walkFilters = harness.em.findOne.mock.calls
      .filter(([entity, , options]) => entity === WarehouseLocation && options?.refresh === true)
      .map(([, filters]) => filters)
    expect(walkFilters).toContainEqual({ id: LOC_OTHER, tenantId: TENANT, organizationId: ORG })
  })

  it('stops walking an existing parent loop that does not contain the location', async () => {
    const { root, child, other } = buildHierarchy()
    const loopPeer = makeLocation(LOC_LOOP, 'BIN-LOOP', other)
    other.parent = loopPeer
    const harness = createHarness([root, child, other, loopPeer])

    await commandRegistry
      .get('wms.locations.update')!
      .execute({ id: LOC_ROOT, parentId: LOC_OTHER } as never, harness.ctx as never)

    expect(root.parent).toBe(other)
    expect(harness.em.flush).toHaveBeenCalledTimes(1)
    const walkedIds = harness.em.findOne.mock.calls
      .filter(([entity, filters, options]) => entity === WarehouseLocation && options?.refresh === true && !('deletedAt' in filters))
      .map(([, filters]) => filters.id)
    expect(walkedIds).toEqual([LOC_OTHER, LOC_LOOP])
  })

  it('restores the location at the root on undo when its old parent now sits below it', async () => {
    const { root, child, grandchild, other } = buildHierarchy()
    child.parent = null
    root.parent = child
    const harness = createHarness([root, child, grandchild, other])

    await commandRegistry.get('wms.locations.update')!.undo!({
      input: {},
      ctx: harness.ctx as never,
      undoToken: 'undo-1',
      logEntry: {
        commandPayload: {
          undo: {
            before: {
              id: LOC_CHILD,
              organizationId: ORG,
              tenantId: TENANT,
              warehouseId: WAREHOUSE_ID,
              parentId: LOC_ROOT,
              code: 'SHELF-01',
              type: 'bin',
              isActive: true,
              capacityUnits: null,
              capacityWeight: null,
              constraints: null,
              metadata: null,
              createdAt: child.createdAt.toISOString(),
              updatedAt: child.updatedAt.toISOString(),
            },
          },
        },
      } as never,
    })

    expect(child.parent).toBeNull()
    expect(root.parent).toBe(child)
  })
})
