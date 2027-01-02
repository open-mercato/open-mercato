/** @jest-environment node */

import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { InventoryBalance, InventoryLot, InventoryMovement, InventoryReservation } from '../../data/entities'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string, fallback?: string) => fallback ?? key }),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (emInstance: { findOne: (...args: unknown[]) => unknown }, ...args: unknown[]) =>
    emInstance.findOne(...args.slice(0, 3)),
}))

jest.mock('../../events', () => ({
  ...jest.requireActual('../../events'),
  emitWmsEvent: jest.fn().mockResolvedValue(undefined),
}))

const TENANT = '1a1a1a1a-1a1a-4a1a-8a1a-1a1a1a1a1a1a'
const ORG = '2b2b2b2b-2b2b-4b2b-8b2b-2b2b2b2b2b2b'
const LOT_ID = '3c3c3c3c-3c3c-4c3c-8c3c-3c3c3c3c3c3c'
const VARIANT_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const VARIANT_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const REFERENCE = { id: '6d6d6d6d-6d6d-4d6d-8d6d-6d6d6d6d6d6d' }

type ReferenceEntity = typeof InventoryBalance | typeof InventoryReservation | typeof InventoryMovement

function createStore(referencedBy: ReferenceEntity | null) {
  const lot = {
    id: LOT_ID,
    organizationId: ORG,
    tenantId: TENANT,
    catalogVariantId: VARIANT_A,
    sku: 'SKU-1',
    lotNumber: 'LOT-1',
    batchNumber: null,
    manufacturedAt: null,
    bestBeforeAt: null,
    expiresAt: null,
    status: 'available',
    metadata: null,
    deletedAt: null,
    createdAt: new Date('2026-04-15T00:00:00.000Z'),
    updatedAt: new Date('2026-04-16T00:00:00.000Z'),
  }
  const referenceQueries: Array<{ entity: unknown; filters: Record<string, unknown> }> = []
  const em = {
    findOne: jest.fn(async (entity: unknown, filters: Record<string, unknown>) => {
      if (entity === InventoryLot) {
        if (filters.id === LOT_ID) return lot
        return null
      }
      if (entity === InventoryBalance || entity === InventoryReservation || entity === InventoryMovement) {
        referenceQueries.push({ entity, filters })
        return entity === referencedBy ? REFERENCE : null
      }
      throw new Error('[internal] unexpected entity')
    }),
    flush: jest.fn(async () => undefined),
    isInTransaction: () => false,
    begin: jest.fn(async () => undefined),
    commit: jest.fn(async () => undefined),
    rollback: jest.fn(async () => undefined),
  }
  const ctx = {
    auth: { sub: '9e9e9e9e-9e9e-4e9e-8e9e-9e9e9e9e9e9e', tenantId: TENANT, orgId: ORG },
    selectedOrganizationId: ORG,
    container: {
      resolve: (name: string) => (name === 'em' ? { fork: () => em } : { userHasAllFeatures: async () => true }),
    },
  }
  return { em, ctx, lot, referenceQueries }
}

type Store = ReturnType<typeof createStore>

type LotUpdateHandler = {
  execute: (input: Record<string, unknown>, ctx: Store['ctx']) => Promise<{ lotId: string }>
  undo: (params: { logEntry: { commandPayload: { undo: { before: Record<string, unknown> } } }; ctx: Store['ctx'] }) => Promise<void>
}

const handler = () => commandRegistry.get('wms.lots.update') as unknown as LotUpdateHandler

const updateLot = (store: Store, input: Record<string, unknown>) =>
  handler().execute({ id: LOT_ID, ...input }, store.ctx).catch((error: unknown) => error)

const expectVariantInUse = (failure: unknown) => {
  expect(failure).toBeInstanceOf(CrudHttpError)
  expect((failure as CrudHttpError).status).toBe(409)
  expect((failure as CrudHttpError).body).toMatchObject({ code: 'lot_variant_in_use' })
}

describe('wms.lots.update variant reassignment guard', () => {
  beforeAll(async () => {
    commandRegistry.clear?.()
    await import('../configuration')
  })

  it.each([
    ['an inventory balance', InventoryBalance],
    ['a reservation', InventoryReservation],
    ['a movement', InventoryMovement],
  ])('refuses to move the lot to another variant while %s references it', async (_label, entity) => {
    const store = createStore(entity)

    expectVariantInUse(await updateLot(store, { catalogVariantId: VARIANT_B }))

    expect(store.lot.catalogVariantId).toBe(VARIANT_A)
    expect(store.em.flush).not.toHaveBeenCalled()
  })

  it('moves an unused lot to another variant after checking scoped references', async () => {
    const store = createStore(null)

    expect(await updateLot(store, { catalogVariantId: VARIANT_B })).toEqual({ lotId: LOT_ID })

    expect(store.lot.catalogVariantId).toBe(VARIANT_B)
    expect(store.referenceQueries.map((query) => query.entity)).toEqual(
      expect.arrayContaining([InventoryBalance, InventoryReservation, InventoryMovement]),
    )
    for (const query of store.referenceQueries) {
      expect(query.filters).toEqual({ lot: LOT_ID, tenantId: TENANT, organizationId: ORG, deletedAt: null })
    }
  })

  it('keeps other edits and an unchanged variant in any letter case open on a lot that holds stock', async () => {
    const store = createStore(InventoryBalance)

    expect(await updateLot(store, { catalogVariantId: VARIANT_A.toUpperCase(), status: 'hold', lotNumber: 'LOT-2' })).toEqual({
      lotId: LOT_ID,
    })

    expect(store.lot.status).toBe('hold')
    expect(store.lot.lotNumber).toBe('LOT-2')
    expect(store.referenceQueries).toEqual([])
  })

  const undoVariantChange = (store: Store) => {
    store.lot.catalogVariantId = VARIANT_B
    const before = {
      ...store.lot,
      catalogVariantId: VARIANT_A,
      createdAt: store.lot.createdAt.toISOString(),
      updatedAt: store.lot.updatedAt.toISOString(),
    }
    return handler()
      .undo({ logEntry: { commandPayload: { undo: { before } } }, ctx: store.ctx })
      .catch((error: unknown) => error)
  }

  it('refuses to undo a variant change once stock has been recorded against the lot', async () => {
    const store = createStore(InventoryBalance)

    expectVariantInUse(await undoVariantChange(store))
    expect(store.lot.catalogVariantId).toBe(VARIANT_B)
    expect(store.em.flush).not.toHaveBeenCalled()
  })

  it('undoes a variant change on a lot nothing references yet', async () => {
    const store = createStore(null)

    expect(await undoVariantChange(store)).toBeUndefined()
    expect(store.lot.catalogVariantId).toBe(VARIANT_A)
    expect(store.em.flush).toHaveBeenCalledTimes(1)
  })

  it('undoes other edits on a lot that holds stock when the snapshot names its variant in another letter case', async () => {
    const store = createStore(InventoryBalance)
    const before = {
      ...store.lot,
      catalogVariantId: VARIANT_A.toUpperCase(),
      status: 'hold',
      createdAt: store.lot.createdAt.toISOString(),
      updatedAt: store.lot.updatedAt.toISOString(),
    }

    expect(
      await handler()
        .undo({ logEntry: { commandPayload: { undo: { before } } }, ctx: store.ctx })
        .catch((error: unknown) => error),
    ).toBeUndefined()
    expect(store.lot.status).toBe('hold')
    expect(store.referenceQueries).toEqual([])
    expect(store.em.flush).toHaveBeenCalledTimes(1)
  })
})
