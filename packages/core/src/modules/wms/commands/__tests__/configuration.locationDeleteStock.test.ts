/** @jest-environment node */

import { LockMode } from '@mikro-orm/core'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { InventoryBalance, Warehouse, WarehouseLocation } from '../../data/entities'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback?: string) => fallback ?? _key }),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (emInstance: { findOne: (...args: unknown[]) => unknown }, ...args: unknown[]) =>
    emInstance.findOne(...args.slice(0, 3)),
}))

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const WAREHOUSE_ID = '33333333-3333-4333-8333-333333333333'
const LOCATION_ID = '44444444-4444-4444-8444-444444444444'
const STOCKED_BALANCE = { id: '66666666-6666-4666-8666-666666666666' }

function buildLocation() {
  return { id: LOCATION_ID, organizationId: ORG, tenantId: TENANT, warehouse: WAREHOUSE_ID, deletedAt: null as Date | null }
}

function createStore(stockedBalance: { id: string } | null, movedToWarehouseId?: string) {
  const location = buildLocation()
  const reads: string[] = []
  const balanceQueries: Array<Record<string, unknown>> = []
  const em = {
    findOne: jest.fn(async (entity: unknown, filters: Record<string, unknown>, options?: { lockMode?: LockMode; refresh?: boolean }) => {
      const lock = `${options?.lockMode === LockMode.PESSIMISTIC_WRITE ? ':lock' : ''}${options?.refresh ? ':refresh' : ''}`
      if (entity === WarehouseLocation) {
        reads.push(`location${lock}`)
        if (lock && movedToWarehouseId) location.warehouse = movedToWarehouseId
        return filters.id === location.id && location.deletedAt === null ? location : null
      }
      if (entity === Warehouse) {
        reads.push(`warehouse:${JSON.stringify(filters)}${lock}`)
        return { id: WAREHOUSE_ID }
      }
      if (entity === InventoryBalance) {
        balanceQueries.push(filters)
        return stockedBalance
      }
      throw new Error('unexpected entity')
    }),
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
        return { userHasAllFeatures: async () => true }
      },
    },
  }
  return { em, ctx, location, reads, balanceQueries }
}

type LocationHandler = {
  execute: (input: { id: string }, ctx: ReturnType<typeof createStore>['ctx']) => Promise<{ locationId: string }>
  undo: (params: { logEntry: { commandPayload: { undo: { after: ReturnType<typeof buildLocation> } } }; ctx: ReturnType<typeof createStore>['ctx'] }) => Promise<void>
}

const handler = (id: 'wms.locations.delete' | 'wms.locations.create') => commandRegistry.get(id) as unknown as LocationHandler
const deleteLocation = (store: ReturnType<typeof createStore>) =>
  handler('wms.locations.delete').execute({ id: LOCATION_ID }, store.ctx).catch((error: unknown) => error)
const undoCreate = (store: ReturnType<typeof createStore>) =>
  handler('wms.locations.create').undo({ logEntry: { commandPayload: { undo: { after: buildLocation() } } }, ctx: store.ctx }).catch((error: unknown) => error)

function expectRefused(store: ReturnType<typeof createStore>, failure: unknown, code: string) {
  expect(failure).toBeInstanceOf(CrudHttpError)
  expect((failure as CrudHttpError).status).toBe(409)
  expect((failure as CrudHttpError).body).toMatchObject({ code })
  expect(store.location.deletedAt).toBeNull()
  expect(store.em.flush).not.toHaveBeenCalled()
  expect(store.em.rollback).toHaveBeenCalled()
}

describe('wms.locations.delete stock guard', () => {
  beforeAll(async () => {
    commandRegistry.clear?.()
    await import('../configuration')
  })

  it('locks the warehouse, then the location, and checks live non-zero balances of the location before archiving it', async () => {
    const store = createStore(null)

    expect(await deleteLocation(store)).toEqual({ locationId: LOCATION_ID })

    expect(store.reads).toEqual([
      'location',
      `warehouse:${JSON.stringify({ id: WAREHOUSE_ID, tenantId: TENANT, organizationId: ORG })}:lock`,
      'location:lock:refresh',
      'location',
    ])
    expect(store.balanceQueries).toEqual([
      {
        location: LOCATION_ID,
        tenantId: TENANT,
        deletedAt: null,
        $or: [{ quantityOnHand: { $ne: '0' } }, { quantityReserved: { $ne: '0' } }, { quantityAllocated: { $ne: '0' } }],
      },
    ])
    expect(store.em.findOne).toHaveBeenCalledWith(
      InventoryBalance,
      expect.not.objectContaining({ organizationId: expect.anything() }),
      { fields: ['id'] },
    )
    expect(store.location.deletedAt).toBeInstanceOf(Date)
  })

  it('refuses with 409 and leaves the location live when it still holds stock', async () => {
    const store = createStore(STOCKED_BALANCE)
    expectRefused(store, await deleteLocation(store), 'location_has_stock')
  })

  it('refuses with 409 when the location moved to another warehouse before its row lock was taken', async () => {
    const store = createStore(null, '77777777-7777-4777-8777-777777777777')
    expectRefused(store, await deleteLocation(store), 'location_moved')
    expect(store.balanceQueries).toEqual([])
  })

  it('refuses to undo the creation of a location that has received stock since', async () => {
    const store = createStore(STOCKED_BALANCE)
    expectRefused(store, await undoCreate(store), 'location_has_stock')
    expect(store.reads).toContain('location:lock:refresh')
  })
})
