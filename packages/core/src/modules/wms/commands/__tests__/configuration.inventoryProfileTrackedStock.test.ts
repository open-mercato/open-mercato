/** @jest-environment node */

import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { InventoryBalance, ProductInventoryProfile } from '../../data/entities'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback?: string) => fallback ?? _key }),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (emInstance: { findOne: (...args: unknown[]) => unknown }, ...args: unknown[]) =>
    emInstance.findOne(...args.slice(0, 2)),
  findWithDecryption: (emInstance: { find: (...args: unknown[]) => unknown }, ...args: unknown[]) =>
    emInstance.find(...args.slice(0, 2)),
}))

jest.mock('../../events', () => ({
  emitWmsEvent: jest.fn().mockResolvedValue(undefined),
}))

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const PRODUCT_ID = '33333333-3333-4333-8333-333333333333'
const VARIANT_ID = '44444444-4444-4444-8444-444444444444'
const OTHER_VARIANT_ID = '44444444-4444-4444-8444-555555555555'
const PROFILE_ID = '55555555-5555-4555-8555-555555555555'
const PRODUCT_PROFILE_ID = '66666666-6666-4666-8666-666666666666'
const LOT = { id: '77777777-7777-4777-8777-777777777777' }

const BASE_PROFILE = {
  id: PROFILE_ID,
  organizationId: ORG,
  tenantId: TENANT,
  catalogProductId: PRODUCT_ID,
  catalogVariantId: VARIANT_ID as string | null,
  defaultUom: 'pcs',
  trackLot: true,
  trackSerial: false,
  trackExpiration: false,
  defaultStrategy: 'fifo',
  reorderPoint: '0',
  safetyStock: '0',
  metadata: null,
  deletedAt: null as Date | null,
  createdAt: new Date('2026-04-15T00:00:00.000Z'),
  updatedAt: new Date('2026-04-15T00:00:00.000Z'),
}

const VARIANT_PROFILE_INPUT = {
  tenantId: TENANT,
  organizationId: ORG,
  catalogProductId: PRODUCT_ID,
  catalogVariantId: VARIANT_ID,
  defaultUom: 'pcs',
  defaultStrategy: 'fifo',
  trackLot: false,
}

const BASE_BALANCE = {
  id: '88888888-8888-4888-8888-888888888888',
  catalogVariantId: VARIANT_ID,
  tenantId: TENANT,
  organizationId: ORG,
  deletedAt: null as Date | null,
  lot: LOT as { id: string } | null,
  serialNumber: null as string | null,
  quantityOnHand: '5',
  quantityReserved: '0',
  quantityAllocated: '0',
}

type Profile = typeof BASE_PROFILE
type Balance = typeof BASE_BALANCE
type Filter = Record<string, unknown>

const buildProfile = (overrides: Partial<Profile> = {}): Profile => ({ ...BASE_PROFILE, ...overrides })
const buildBalance = (overrides: Partial<Balance> = {}): Balance => ({ ...BASE_BALANCE, ...overrides })

function matches(record: object, filter: Filter): boolean {
  return Object.entries(filter).every(([field, condition]) => {
    if (field === '$or') return (condition as Filter[]).some((inner) => matches(record, inner))
    if (field === '$and') return (condition as Filter[]).every((inner) => matches(record, inner))
    const value = Reflect.get(record, field) ?? null
    if (condition && typeof condition === 'object' && '$ne' in condition) return value !== Reflect.get(condition, '$ne')
    if (condition && typeof condition === 'object' && '$in' in condition) {
      return (Reflect.get(condition, '$in') as unknown[]).includes(value)
    }
    return value === condition
  })
}

function createStore(profiles: Profile[], balances: Balance[], productVariantIds: string[] = [VARIANT_ID]) {
  const flush = jest.fn(async () => undefined)
  const em = {
    findOne: jest.fn(async (entity: unknown, filter: Filter) => {
      if (entity === ProductInventoryProfile) return profiles.find((profile) => matches(profile, filter)) ?? null
      if (entity === InventoryBalance) return balances.find((balance) => matches(balance, filter)) ?? null
      throw new Error('unexpected entity')
    }),
    find: jest.fn(async (entity: unknown, filter: Filter) => {
      if (entity === ProductInventoryProfile) return profiles.filter((profile) => matches(profile, filter))
      throw new Error('unexpected entity')
    }),
    execute: jest.fn(async (_sql: string, _params: unknown[]) => productVariantIds.map((id) => ({ id }))),
    getConnection: () => ({
      execute: jest.fn(async () => [{ id: PRODUCT_ID, product_id: PRODUCT_ID }]),
    }),
    flush,
    persist: jest.fn(() => ({ flush })),
    create: jest.fn((_entity: unknown, data: object) => ({ id: PROFILE_ID, ...data })),
  }
  const ctx = {
    auth: { sub: '99999999-9999-4999-8999-999999999999', tenantId: TENANT, orgId: ORG },
    selectedOrganizationId: ORG,
    container: {
      resolve: (name: string) => (name === 'em' ? { fork: () => em } : { userHasAllFeatures: async () => true }),
    },
  }
  return { em, ctx }
}

type Store = ReturnType<typeof createStore>
type ProfileHandler = {
  execute: (input: Record<string, unknown>, ctx: Store['ctx']) => Promise<{ profileId: string }>
  undo: (params: { logEntry: { commandPayload: { undo: Record<string, unknown> } }; ctx: Store['ctx'] }) => Promise<void>
}

const handler = (id: string) => commandRegistry.get(id) as unknown as ProfileHandler

const run = (id: string, input: Record<string, unknown>, store: Store) =>
  handler(id).execute(input, store.ctx).catch((error: unknown) => error)

function expectTrackedStockConflict(failure: unknown) {
  expect(failure).toBeInstanceOf(CrudHttpError)
  expect((failure as CrudHttpError).status).toBe(409)
  expect((failure as CrudHttpError).body).toMatchObject({ code: 'inventory_profile_has_tracked_stock' })
}

describe('wms inventory profile tracked-stock guard', () => {
  beforeAll(async () => {
    commandRegistry.clear?.()
    await import('../configuration')
  })

  it('refuses to delete a lot-tracked profile while its variant holds stock in a lot', async () => {
    const profile = buildProfile()
    const store = createStore([profile], [buildBalance()])

    expectTrackedStockConflict(await run('wms.inventoryProfiles.delete', { id: PROFILE_ID }, store))
    expect(profile.deletedAt).toBeNull()
    expect(store.em.flush).not.toHaveBeenCalled()
  })

  it('refuses to turn off lot tracking while its variant holds stock in a lot', async () => {
    const profile = buildProfile()
    const store = createStore([profile], [buildBalance()])

    expectTrackedStockConflict(await run('wms.inventoryProfiles.update', { id: PROFILE_ID, trackLot: false }, store))
    expect(profile.trackLot).toBe(true)
    expect(store.em.flush).not.toHaveBeenCalled()
  })

  it('refuses to turn off serial tracking while its variant holds serialized stock', async () => {
    const profile = buildProfile({ trackLot: false, trackSerial: true })
    const store = createStore([profile], [buildBalance({ lot: null, serialNumber: 'SN-1' })])

    expectTrackedStockConflict(await run('wms.inventoryProfiles.update', { id: PROFILE_ID, trackSerial: false }, store))
    expect(profile.trackSerial).toBe(true)
  })

  it('still lets other profile fields change while tracked stock exists', async () => {
    const profile = buildProfile()
    const store = createStore([profile], [buildBalance()])

    expect(await run('wms.inventoryProfiles.update', { id: PROFILE_ID, reorderPoint: 4, trackLot: true }, store)).toEqual({ profileId: PROFILE_ID })
    expect(profile.reorderPoint).toBe('4')
  })

  it.each([
    ['only zero-quantity lot balances', buildBalance({ quantityOnHand: '0' })],
    ['only untracked stock', buildBalance({ lot: null })],
    ['lot stock of another variant', buildBalance({ catalogVariantId: OTHER_VARIANT_ID })],
    ['lot stock of another organization', buildBalance({ organizationId: '22222222-2222-4222-8222-999999999999' })],
  ])('deletes the profile with %s', async (_label, balance) => {
    const profile = buildProfile()
    const store = createStore([profile], [balance])

    expect(await run('wms.inventoryProfiles.delete', { id: PROFILE_ID }, store)).toEqual({ profileId: PROFILE_ID })
    expect(profile.deletedAt).toBeInstanceOf(Date)
  })

  it('deletes a variant profile when the product-level profile keeps tracking lots', async () => {
    const profile = buildProfile()
    const productProfile = buildProfile({ id: PRODUCT_PROFILE_ID, catalogVariantId: null })
    const store = createStore([profile, productProfile], [buildBalance()])

    expect(await run('wms.inventoryProfiles.delete', { id: PROFILE_ID }, store)).toEqual({ profileId: PROFILE_ID })
  })

  it('guards a product-level profile against lot stock of variants it covers', async () => {
    const productProfile = buildProfile({ id: PRODUCT_PROFILE_ID, catalogVariantId: null })
    const store = createStore([productProfile], [buildBalance()], [OTHER_VARIANT_ID, VARIANT_ID])

    expectTrackedStockConflict(await run('wms.inventoryProfiles.delete', { id: PRODUCT_PROFILE_ID }, store))
    expect(productProfile.deletedAt).toBeNull()
    expect(store.em.execute).toHaveBeenCalledWith(expect.stringContaining('catalog_product_variants'), [PRODUCT_ID, ORG, TENANT])
  })

  it('ignores lot stock of variants that have their own profile when deleting a product-level profile', async () => {
    const productProfile = buildProfile({ id: PRODUCT_PROFILE_ID, catalogVariantId: null })
    const variantProfile = buildProfile()
    const store = createStore([productProfile, variantProfile], [buildBalance()])

    expect(await run('wms.inventoryProfiles.delete', { id: PRODUCT_PROFILE_ID }, store)).toEqual({ profileId: PRODUCT_PROFILE_ID })
  })

  it('refuses to create a variant profile without lot tracking over a lot-tracking product-level profile while the variant holds stock in a lot', async () => {
    const productProfile = buildProfile({ id: PRODUCT_PROFILE_ID, catalogVariantId: null })
    const store = createStore([productProfile], [buildBalance()])

    expectTrackedStockConflict(await run('wms.inventoryProfiles.create', VARIANT_PROFILE_INPUT, store))
    expect(store.em.create).not.toHaveBeenCalled()
  })

  it.each([
    ['the variant holds only untracked stock', buildProfile({ id: PRODUCT_PROFILE_ID, catalogVariantId: null }), buildBalance({ lot: null })],
    ['the product-level profile does not track lots', buildProfile({ id: PRODUCT_PROFILE_ID, catalogVariantId: null, trackLot: false }), buildBalance()],
  ])('creates a variant profile without lot tracking when %s', async (_label, productProfile, balance) => {
    const store = createStore([productProfile], [balance])

    expect(await run('wms.inventoryProfiles.create', VARIANT_PROFILE_INPUT, store)).toEqual({ profileId: PROFILE_ID })
    expect(store.em.flush).toHaveBeenCalled()
  })

  it('refuses to undo deleting a variant profile without lot tracking over a lot-tracking product-level profile while the variant holds stock in a lot', async () => {
    const productProfile = buildProfile({ id: PRODUCT_PROFILE_ID, catalogVariantId: null })
    const deletedProfile = buildProfile({ trackLot: false, deletedAt: new Date('2026-04-16T00:00:00.000Z') })
    const store = createStore([productProfile, deletedProfile], [buildBalance()])

    const failure = await handler('wms.inventoryProfiles.delete')
      .undo({ logEntry: { commandPayload: { undo: { before: { ...deletedProfile, deletedAt: null } } } }, ctx: store.ctx })
      .catch((error: unknown) => error)

    expectTrackedStockConflict(failure)
    expect(deletedProfile.deletedAt).toBeInstanceOf(Date)
  })

  it.each([
    ['wms.inventoryProfiles.create', { after: { ...BASE_PROFILE } }],
    ['wms.inventoryProfiles.update', { before: { ...BASE_PROFILE, trackLot: false } }],
  ])('still undoes %s while the variant holds only untracked stock', async (id, undo) => {
    const profile = buildProfile()
    const store = createStore([profile], [buildBalance({ lot: null })])

    await handler(id).undo({ logEntry: { commandPayload: { undo } }, ctx: store.ctx })
    expect(store.em.flush).toHaveBeenCalled()
  })

  it('refuses to undo a profile creation while its variant holds stock in a lot', async () => {
    const profile = buildProfile()
    const store = createStore([profile], [buildBalance()])

    const failure = await handler('wms.inventoryProfiles.create')
      .undo({ logEntry: { commandPayload: { undo: { after: { ...profile } } } }, ctx: store.ctx })
      .catch((error: unknown) => error)

    expectTrackedStockConflict(failure)
    expect(profile.deletedAt).toBeNull()
  })

  it('refuses to undo turning lot tracking on while its variant holds stock in a lot', async () => {
    const profile = buildProfile()
    const store = createStore([profile], [buildBalance()])

    const failure = await handler('wms.inventoryProfiles.update')
      .undo({ logEntry: { commandPayload: { undo: { before: { ...profile, trackLot: false } } } }, ctx: store.ctx })
      .catch((error: unknown) => error)

    expectTrackedStockConflict(failure)
    expect(profile.trackLot).toBe(true)
  })
})
