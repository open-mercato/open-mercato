/** @jest-environment node */

import { LockMode } from '@mikro-orm/core'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { InventoryBalance, InventoryLot, InventoryMovement, InventoryReservation } from '../../data/entities'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback?: string) => fallback ?? _key }),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (emInstance: { findOne: (...args: unknown[]) => unknown }, ...args: unknown[]) =>
    emInstance.findOne(...args.slice(0, 3)),
}))

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const LOT_ID = '55555555-5555-4555-8555-555555555555'
const STOCKED_BALANCE = { id: '66666666-6666-4666-8666-666666666666' }

const VARIANT_ID = '77777777-7777-4777-8777-777777777777'
const OTHER_VARIANT_ID = '77777777-7777-4777-8777-777777777778'

function createStore(stockedBalance: { id: string } | null, activeHold = false) {
  const lot = { id: LOT_ID, catalogVariantId: VARIANT_ID, lotNumber: 'A', organizationId: ORG, tenantId: TENANT, deletedAt: null as Date | null }
  const reads: string[] = []
  const balanceQueries: Array<Record<string, unknown>> = []
  const em = {
    findOne: jest.fn(async (entity: unknown, filters: Record<string, unknown>, options?: { lockMode?: LockMode; refresh?: boolean }) => {
      if (entity === InventoryLot) {
        reads.push(`lot${options?.lockMode === LockMode.PESSIMISTIC_WRITE ? ':lock' : ''}`)
        return filters.id === lot.id && lot.deletedAt === null ? lot : null
      }
      if (entity === InventoryBalance) {
        balanceQueries.push(filters)
        return stockedBalance
      }
      if (entity === InventoryReservation) return activeHold ? { id: 'hold' } : null
      if (entity === InventoryMovement) return null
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
      resolve: (name: string) => (name === 'em' ? { fork: () => em } : { userHasAllFeatures: async () => true }),
    },
  }
  return { em, ctx, lot, reads, balanceQueries }
}

type LotHandler = {
  execute: (input: { id: string }, ctx: ReturnType<typeof createStore>['ctx']) => Promise<{ lotId: string }>
}

const deleteLot = (store: ReturnType<typeof createStore>) =>
  (commandRegistry.get('wms.lots.delete') as unknown as LotHandler)
    .execute({ id: LOT_ID }, store.ctx)
    .catch((error: unknown) => error)

function mutateLot(store: ReturnType<typeof createStore>, action: string) {
  const ctx = store.ctx as unknown as CommandRuntimeContext
  const before = { ...store.lot, catalogVariantId: OTHER_VARIANT_ID }
  if (action === 'delete') return commandRegistry.get('wms.lots.delete')!.execute({ id: LOT_ID }, ctx)
  if (action === 'update') {
    return commandRegistry.get('wms.lots.update')!.execute({ id: LOT_ID, catalogVariantId: OTHER_VARIANT_ID }, ctx)
  }
  const command = action === 'undo create' ? 'wms.lots.create' : 'wms.lots.update'
  return commandRegistry.get(command)!.undo!({
    input: {},
    logEntry: { commandPayload: { undo: { before, after: { ...store.lot } } } },
    ctx,
  })
}

describe('inventory lot stock guard', () => {
  beforeAll(async () => {
    commandRegistry.clear?.()
    await import('../configuration')
  })

  it('locks the lot and checks its live non-zero balances before deleting it', async () => {
    const store = createStore(null)

    expect(await deleteLot(store)).toEqual({ lotId: LOT_ID })

    expect(store.reads).toEqual(['lot', 'lot:lock'])
    expect(store.balanceQueries).toEqual([
      {
        lot: LOT_ID,
        tenantId: TENANT,
        deletedAt: null,
        $or: [{ quantityOnHand: { $ne: '0' } }, { quantityReserved: { $ne: '0' } }, { quantityAllocated: { $ne: '0' } }],
      },
    ])
    expect(store.lot.deletedAt).toBeInstanceOf(Date)
  })

  it('refuses with 409 and leaves the lot live while it still holds stock', async () => {
    const store = createStore(STOCKED_BALANCE)
    const failure = await deleteLot(store)
    expect(failure).toBeInstanceOf(CrudHttpError)
    expect((failure as CrudHttpError).status).toBe(409)
    expect((failure as CrudHttpError).body).toMatchObject({ code: 'lot_has_stock' })
    expect(store.lot.deletedAt).toBeNull()
    expect(store.em.flush).not.toHaveBeenCalled()
    expect(store.em.rollback).toHaveBeenCalled()
  })

  it.each(['delete', 'update', 'undo create', 'undo update'])('guards %s under the lot lock', async (action) => {
    const expectedCode = action === 'update' || action === 'undo update' ? 'lot_variant_in_use' : 'lot_has_stock'
    for (const store of [createStore(STOCKED_BALANCE), createStore(null, true)]) {
      await expect(mutateLot(store, action)).rejects.toMatchObject({ status: 409, body: { code: expectedCode } })
      expect(store.reads).toContain('lot:lock')
      expect(store.lot.deletedAt).toBeNull()
      expect(store.lot.catalogVariantId).toBe(VARIANT_ID)
      expect(store.em.rollback).toHaveBeenCalled()
    }

    const unused = createStore(null)
    await mutateLot(unused, action)
    if (action === 'delete' || action === 'undo create') expect(unused.lot.deletedAt).toBeInstanceOf(Date)
    else expect(unused.lot.catalogVariantId).toBe(OTHER_VARIANT_ID)
    expect(unused.em.commit).toHaveBeenCalled()
  })
})
