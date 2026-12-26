/** @jest-environment node */

import { LockMode } from '@mikro-orm/core'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import {
  InventoryBalance,
  InventoryLot,
  InventoryMovement,
  InventoryReservation,
  ProductInventoryProfile,
  Warehouse,
  WarehouseLocation,
} from '../../data/entities'
import { WmsReservationService } from '../../lib/wmsReservationService'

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
const FOREIGN_ORG = '22222222-2222-4222-8222-222222222223'
const WAREHOUSE_ID = '55555555-5555-4555-8555-555555555555'
const LOCATION_A = '66666666-6666-4666-8666-666666666661'
const LOCATION_B = '66666666-6666-4666-8666-666666666662'
const VARIANT_ID = '77777777-7777-4777-8777-777777777777'
const USER_ID = '99999999-9999-4999-8999-999999999999'
const ORDER_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const RESERVATION_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const BALANCE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const CHECKOUT_SESSION_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const LOT_A = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const LOT_B = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
const LEGACY_KEY = `reservation|order|${ORDER_ID}|${VARIANT_ID}|${WAREHOUSE_ID}|5`

function createEm() {
  const em = {
    findOne: jest.fn(),
    create: jest.fn((_entity: unknown, payload: Record<string, unknown>) => ({
      id: 'generated-id',
      ...payload,
    })),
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
  em.transactional.mockImplementation(
    async (cb: (trx: typeof em) => Promise<unknown>) => cb(em),
  )
  return em
}

const wmsReservationService = new WmsReservationService()

function createCtx(em: ReturnType<typeof createEm>) {
  return {
    container: {
      resolve: (name: string) => {
        if (name === 'em') return em
        if (name === 'dataEngine') return {}
        if (name === 'wmsReservationService') return wmsReservationService
        if (name === 'rbacService') return { userHasAllFeatures: async () => true }
        throw new Error(`Unexpected resolve: ${name}`)
      },
    } as unknown as CommandRuntimeContext['container'],
    auth: { sub: USER_ID, tenantId: TENANT, orgId: ORG },
    organizationScope: null,
    selectedOrganizationId: ORG,
    organizationIds: [ORG],
  }
}

function makeBalance(overrides: Record<string, unknown> = {}) {
  return {
    id: BALANCE_ID,
    tenantId: TENANT,
    organizationId: ORG,
    warehouse: { id: WAREHOUSE_ID },
    location: { id: LOCATION_A },
    catalogVariantId: VARIANT_ID,
    lot: null,
    serialNumber: null,
    quantityOnHand: '10',
    quantityReserved: '0',
    quantityAllocated: '0',
    createdAt: new Date('2024-01-01'),
    ...overrides,
  }
}

function makeReservation(overrides: Record<string, unknown> = {}) {
  return {
    id: RESERVATION_ID,
    tenantId: TENANT,
    organizationId: ORG,
    warehouse: { id: WAREHOUSE_ID },
    catalogVariantId: VARIANT_ID,
    lot: null,
    serialNumber: null,
    quantity: '5',
    sourceType: 'order',
    sourceId: ORDER_ID,
    status: 'active',
    metadata: {
      allocatedBuckets: [
        { balanceId: BALANCE_ID, locationId: LOCATION_A, lotId: null, serialNumber: null, quantity: 5 },
      ],
      allocationState: 'reserved',
    },
    ...overrides,
  }
}

function makeReserveInput(overrides: Record<string, unknown> = {}) {
  return {
    organizationId: ORG,
    tenantId: TENANT,
    warehouseId: WAREHOUSE_ID,
    catalogVariantId: VARIANT_ID,
    quantity: 5,
    sourceType: 'order',
    sourceId: ORDER_ID,
    performedBy: USER_ID,
    ...overrides,
  }
}

describe('wms inventory reserve command', () => {
  beforeAll(async () => {
    await import('../inventory-actions')
  })

  beforeEach(() => {
    findOneWithDecryption.mockReset()
    findWithDecryption.mockReset()
  })

  it('reserves stock and returns a reservation id', async () => {
    const em = createEm()
    const balance = makeBalance()

    findOneWithDecryption.mockImplementation((_em: unknown, entity: unknown, where: Record<string, unknown>) => {
      if (entity === Warehouse) return { id: WAREHOUSE_ID, tenantId: TENANT, organizationId: ORG }
      if (entity === InventoryReservation) return null
      if (entity === ProductInventoryProfile) return null
      if (entity === InventoryBalance) {
        if (where?.id === BALANCE_ID || where?.location === LOCATION_A) return balance
      }
      return null
    })

    findWithDecryption.mockImplementation((_em: unknown, entity: unknown) => {
      if (entity === InventoryBalance) return [balance]
      if (entity === InventoryMovement) return []
      return []
    })

    const handler = commandRegistry.get('wms.inventory.reserve')
    const result = await handler!.execute!(makeReserveInput(), createCtx(em))

    expect(result).toMatchObject({ reservationId: expect.any(String) })
    expect(em.persist).toHaveBeenCalled()
    expect(em.flush).toHaveBeenCalled()
  })

  it('throws insufficient_stock when no available quantity exists', async () => {
    const em = createEm()
    const balance = makeBalance({ quantityOnHand: '5', quantityReserved: '5' })

    findOneWithDecryption.mockImplementation((_em: unknown, entity: unknown) => {
      if (entity === Warehouse) return { id: WAREHOUSE_ID, tenantId: TENANT, organizationId: ORG }
      if (entity === InventoryReservation) return null
      if (entity === ProductInventoryProfile) return null
      return null
    })

    findWithDecryption.mockImplementation((_em: unknown, entity: unknown) => {
      if (entity === InventoryBalance) return [balance]
      if (entity === InventoryMovement) return []
      return []
    })

    const handler = commandRegistry.get('wms.inventory.reserve')
    await expect(
      handler!.execute!(makeReserveInput({ quantity: 3 }), createCtx(em)),
    ).rejects.toMatchObject({
      status: 409,
      body: { error: 'insufficient_stock' },
    } satisfies Partial<CrudHttpError>)
  })

  it('skips balances whose lot is on hold and uses only eligible lots', async () => {
    const em = createEm()

    const holdBalance = makeBalance({
      id: 'balance-hold',
      location: { id: LOCATION_A },
      lot: { id: 'lot-hold', status: 'hold', expiresAt: null } as unknown as InventoryLot,
      quantityOnHand: '20',
      quantityReserved: '0',
    })
    const eligibleBalance = makeBalance({
      id: 'balance-eligible',
      location: { id: LOCATION_B },
      lot: null,
      quantityOnHand: '10',
      quantityReserved: '0',
    })

    findOneWithDecryption.mockImplementation((_em: unknown, entity: unknown, where: Record<string, unknown>) => {
      if (entity === Warehouse) return { id: WAREHOUSE_ID, tenantId: TENANT, organizationId: ORG }
      if (entity === InventoryReservation) return null
      if (entity === ProductInventoryProfile) return null
      if (entity === InventoryBalance) {
        if (where?.location === LOCATION_B) return eligibleBalance
        if (where?.location === LOCATION_A) return holdBalance
      }
      return null
    })

    findWithDecryption.mockImplementation((_em: unknown, entity: unknown) => {
      if (entity === InventoryBalance) return [holdBalance, eligibleBalance]
      if (entity === InventoryMovement) return []
      return []
    })

    const handler = commandRegistry.get('wms.inventory.reserve')
    const result = await handler!.execute!(makeReserveInput({ quantity: 5 }), createCtx(em))

    expect(result).toMatchObject({ reservationId: expect.any(String) })
    expect(holdBalance.quantityReserved).toBe('0')
    expect(Number(eligibleBalance.quantityReserved)).toBe(5)
  })

  it('skips balances whose lot is expired and throws when no eligible stock remains', async () => {
    const em = createEm()
    const expiredBalance = makeBalance({
      lot: {
        id: 'lot-expired',
        status: 'available',
        expiresAt: new Date('2020-01-01'),
      } as unknown as InventoryLot,
      quantityOnHand: '20',
      quantityReserved: '0',
    })

    findOneWithDecryption.mockImplementation((_em: unknown, entity: unknown) => {
      if (entity === Warehouse) return { id: WAREHOUSE_ID, tenantId: TENANT, organizationId: ORG }
      if (entity === InventoryReservation) return null
      if (entity === ProductInventoryProfile) return null
      return null
    })

    findWithDecryption.mockImplementation((_em: unknown, entity: unknown) => {
      if (entity === InventoryBalance) return [expiredBalance]
      if (entity === InventoryMovement) return []
      return []
    })

    const handler = commandRegistry.get('wms.inventory.reserve')
    await expect(
      handler!.execute!(makeReserveInput({ quantity: 5 }), createCtx(em)),
    ).rejects.toMatchObject({
      status: 409,
      body: { error: 'insufficient_stock' },
    } satisfies Partial<CrudHttpError>)

    expect(expiredBalance.quantityReserved).toBe('0')
  })

  it('skips staging and dock balances so inbound stock cannot be reserved before putaway', async () => {
    const em = createEm()

    const stagingBalance = makeBalance({
      id: 'balance-staging',
      location: { id: LOCATION_A, type: 'staging' },
      quantityOnHand: '20',
      quantityReserved: '0',
    })
    const dockBalance = makeBalance({
      id: 'balance-dock',
      location: { id: LOCATION_B, type: 'dock' },
      quantityOnHand: '20',
      quantityReserved: '0',
    })

    findOneWithDecryption.mockImplementation((_em: unknown, entity: unknown) => {
      if (entity === Warehouse) return { id: WAREHOUSE_ID, tenantId: TENANT, organizationId: ORG }
      if (entity === InventoryReservation) return null
      if (entity === ProductInventoryProfile) return null
      return null
    })

    findWithDecryption.mockImplementation((_em: unknown, entity: unknown) => {
      if (entity === InventoryBalance) return [stagingBalance, dockBalance]
      if (entity === InventoryMovement) return []
      return []
    })

    const handler = commandRegistry.get('wms.inventory.reserve')
    await expect(
      handler!.execute!(makeReserveInput({ quantity: 5 }), createCtx(em)),
    ).rejects.toMatchObject({
      status: 409,
      body: { error: 'insufficient_stock' },
    } satisfies Partial<CrudHttpError>)

    expect(stagingBalance.quantityReserved).toBe('0')
    expect(dockBalance.quantityReserved).toBe('0')
  })

  it('reserves from storage after skipping staging peers for the same variant', async () => {
    const em = createEm()

    const stagingBalance = makeBalance({
      id: 'balance-staging',
      location: { id: LOCATION_A, type: 'staging' },
      quantityOnHand: '20',
      quantityReserved: '0',
    })
    const binBalance = makeBalance({
      id: 'balance-bin',
      location: { id: LOCATION_B, type: 'bin' },
      quantityOnHand: '10',
      quantityReserved: '0',
    })

    findOneWithDecryption.mockImplementation((_em: unknown, entity: unknown, where: Record<string, unknown>) => {
      if (entity === Warehouse) return { id: WAREHOUSE_ID, tenantId: TENANT, organizationId: ORG }
      if (entity === InventoryReservation) return null
      if (entity === ProductInventoryProfile) return null
      if (entity === InventoryBalance) {
        if (where?.location === LOCATION_B) return binBalance
        if (where?.location === LOCATION_A) return stagingBalance
      }
      return null
    })

    findWithDecryption.mockImplementation((_em: unknown, entity: unknown) => {
      if (entity === InventoryBalance) return [stagingBalance, binBalance]
      if (entity === InventoryMovement) return []
      return []
    })

    const handler = commandRegistry.get('wms.inventory.reserve')
    const result = await handler!.execute!(makeReserveInput({ quantity: 5 }), createCtx(em))

    expect(result).toMatchObject({ reservationId: expect.any(String) })
    expect(stagingBalance.quantityReserved).toBe('0')
    expect(Number(binBalance.quantityReserved)).toBe(5)
  })

  it('returns the existing reservation without mutating balances on idempotent replay', async () => {
    const em = createEm()
    const existingReservation = makeReservation()

    findOneWithDecryption.mockImplementation((_em: unknown, entity: unknown) => {
      if (entity === Warehouse) return { id: WAREHOUSE_ID, tenantId: TENANT, organizationId: ORG }
      if (entity === InventoryReservation) return existingReservation
      return null
    })

    findWithDecryption.mockReturnValue([])

    const handler = commandRegistry.get('wms.inventory.reserve')
    const result = await handler!.execute!(makeReserveInput(), createCtx(em))

    expect(result).toMatchObject({ reservationId: RESERVATION_ID })
    expect(em.persist).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('creates a new reservation for a same-size top-up when the source already holds stock', async () => {
    const em = createEm()
    const existingReservation = makeReservation({ quantity: '2' })
    const balance = makeBalance({ quantityOnHand: '4', quantityReserved: '0' })
    const handler = commandRegistry.get('wms.inventory.reserve')
    const lookedUpKeys: unknown[] = []
    let firstRequestKey: unknown = null

    findOneWithDecryption.mockImplementation((_em: unknown, entity: unknown, where: Record<string, unknown>) => {
      if (entity === Warehouse) return { id: WAREHOUSE_ID, tenantId: TENANT, organizationId: ORG }
      if (entity === InventoryReservation) {
        lookedUpKeys.push(where?.idempotencyKey)
        return firstRequestKey !== null && where?.idempotencyKey === firstRequestKey ? existingReservation : null
      }
      if (entity === InventoryBalance) return balance
      return null
    })
    findWithDecryption.mockImplementation((_em: unknown, entity: unknown) => {
      if (entity === InventoryBalance) return [balance]
      return []
    })

    await handler!.execute!(makeReserveInput({ quantity: 2, priorReservationCount: 0 }), createCtx(createEm()))
    firstRequestKey = lookedUpKeys[0]
    expect(Number(balance.quantityReserved)).toBe(2)

    const result = await handler!.execute!(
      makeReserveInput({ quantity: 2, priorReservationCount: 1 }),
      createCtx(em),
    )

    expect(result).toMatchObject({ reservationId: 'generated-id' })
    expect(em.persist).toHaveBeenCalledTimes(1)
    expect(Number(balance.quantityReserved)).toBe(4)
  })

  it('caps the reservation to the remaining required quantity when a concurrent reservation already covered part of the demand', async () => {
    const em = createEm()
    const balance = makeBalance({ quantityOnHand: '10', quantityReserved: '0' })
    const concurrentReservation = makeReservation({ id: 'other-reservation', quantity: '5' })

    findOneWithDecryption.mockImplementation((_em: unknown, entity: unknown) => {
      if (entity === Warehouse) return { id: WAREHOUSE_ID, tenantId: TENANT, organizationId: ORG }
      if (entity === InventoryReservation) return null
      if (entity === ProductInventoryProfile) return null
      if (entity === InventoryBalance) return balance
      return null
    })
    findWithDecryption.mockImplementation((_em: unknown, entity: unknown) => {
      if (entity === InventoryBalance) return [balance]
      if (entity === InventoryReservation) return [concurrentReservation]
      return []
    })

    const handler = commandRegistry.get('wms.inventory.reserve')
    const result = await handler!.execute!(
      makeReserveInput({ quantity: 5, requiredQuantity: 8 }),
      createCtx(em),
    )

    expect(result).toMatchObject({ reservationId: expect.any(String) })
    expect(em.create).toHaveBeenCalledWith(
      InventoryReservation,
      expect.objectContaining({ quantity: '3' }),
    )
    expect(Number(balance.quantityReserved)).toBe(3)
  })

  it('returns a conflict instead of a successful null ID when other holds already cover demand', async () => {
    const em = createEm()
    const balance = makeBalance({ quantityOnHand: '10', quantityReserved: '0' })
    const concurrentReservation = makeReservation({ id: 'other-reservation', quantity: '8' })

    findOneWithDecryption.mockImplementation((_em: unknown, entity: unknown) => {
      if (entity === Warehouse) return { id: WAREHOUSE_ID, tenantId: TENANT, organizationId: ORG }
      if (entity === InventoryReservation) return null
      if (entity === ProductInventoryProfile) return null
      return null
    })
    findWithDecryption.mockImplementation((_em: unknown, entity: unknown) => {
      if (entity === InventoryReservation) return [concurrentReservation]
      if (entity === InventoryBalance) return [balance]
      return []
    })

    const handler = commandRegistry.get('wms.inventory.reserve')
    await expect(
      handler!.execute!(makeReserveInput({ quantity: 5, requiredQuantity: 8 }), createCtx(em)),
    ).rejects.toMatchObject({
      status: 409,
      body: { error: 'reservation_demand_already_covered' },
    })
    expect(em.create).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
    expect(Number(balance.quantityReserved)).toBe(0)
  })

  it('rejects sourceType "checkout" with 400 and writes nothing (A16)', async () => {
    const em = createEm()
    const reserveSpy = jest.spyOn(wmsReservationService, 'reserveInTransaction')
    const { emitWmsEvent } = jest.requireMock('../../events') as { emitWmsEvent: jest.Mock }
    const { emitCrudSideEffects } = jest.requireMock('@open-mercato/shared/lib/commands/helpers') as {
      emitCrudSideEffects: jest.Mock
    }
    emitWmsEvent.mockClear()
    emitCrudSideEffects.mockClear()

    const handler = commandRegistry.get('wms.inventory.reserve')
    try {
      await expect(
        handler!.execute!(makeReserveInput({ sourceType: 'checkout', sourceId: CHECKOUT_SESSION_ID }), createCtx(em)),
      ).rejects.toMatchObject({
        status: 400,
        body: { error: 'checkout_reservation_is_system_only' },
      } satisfies Partial<CrudHttpError>)

      expect(reserveSpy).not.toHaveBeenCalled()
      expect(findOneWithDecryption).not.toHaveBeenCalled()
      expect(findWithDecryption).not.toHaveBeenCalled()
      expect(em.persist).not.toHaveBeenCalled()
      expect(em.flush).not.toHaveBeenCalled()
      expect(emitWmsEvent).not.toHaveBeenCalled()
      expect(emitCrudSideEffects).not.toHaveBeenCalled()
    } finally {
      reserveSpy.mockRestore()
    }
  })

  it.each([
    { case: 'different lots', first: { lotId: LOT_A }, second: { lotId: LOT_B }, quantity: 5 },
    { case: 'different serials', first: { serialNumber: 'unit|1' }, second: { serialNumber: 'unit|2' }, quantity: 1 },
    { case: 'untargeted and explicit requests for a lot', first: {}, second: { lotId: LOT_A }, quantity: 5, sharedBalance: true },
  ])('reserves $case separately and replays identical requests', async ({ first, second, quantity, sharedBalance }) => {
    const em = createEm()
    const reservations: ReturnType<typeof makeReservation>[] = []
    const targets = sharedBalance ? [second] : [first, second]
    const quantityOnHand = sharedBalance ? 2 * quantity : quantity
    const balances = targets.map(({ lotId, serialNumber }, index) => ({
      ...makeBalance({ id: `balance-${index}`, quantityOnHand: String(quantityOnHand) }),
      lot: lotId ? { id: lotId, status: 'available' } : null,
      serialNumber: serialNumber ?? null,
    }))
    em.create.mockImplementation((_entity, payload) => makeReservation({
      ...payload,
      id: `reservation-${reservations.length}`,
    }))
    em.persist.mockImplementation((reservation: ReturnType<typeof makeReservation>) => {
      reservations.push(reservation)
    })
    findOneWithDecryption.mockImplementation((_em: unknown, entity: unknown, where: Record<string, unknown>) => {
      if (entity === Warehouse) return { id: WAREHOUSE_ID, tenantId: TENANT, organizationId: ORG }
      if (entity === InventoryReservation) {
        return reservations.find((reservation) => Object.entries(where).every(
          ([field, value]) => (Reflect.get(reservation, field) ?? null) === value,
        )) ?? null
      }
      if (entity === InventoryBalance) {
        return balances.find((balance) =>
          (balance.lot?.id ?? null) === where.lot && balance.serialNumber === where.serialNumber,
        ) ?? null
      }
      return null
    })
    findWithDecryption.mockImplementation((_em: unknown, entity: unknown, where: Record<string, unknown>) => {
      if (entity !== InventoryBalance) return []
      return balances.filter((balance) =>
        (!where.lot || balance.lot?.id === where.lot) &&
        (!where.serialNumber || balance.serialNumber === where.serialNumber),
      )
    })

    const handler = commandRegistry.get('wms.inventory.reserve')
    const firstInput = makeReserveInput({ quantity, ...first })
    const secondInput = makeReserveInput({ quantity, ...second })
    const firstResult = await handler!.execute!(firstInput, createCtx(em))
    const secondResult = await handler!.execute!(secondInput, createCtx(em))

    expect(firstResult).toMatchObject({ reservationId: 'reservation-0' })
    expect(secondResult).toMatchObject({ reservationId: 'reservation-1' })
    await expect(handler!.execute!(firstInput, createCtx(em))).resolves.toEqual(firstResult)
    await expect(handler!.execute!(secondInput, createCtx(em))).resolves.toEqual(secondResult)
    expect(reservations).toHaveLength(2)
    expect(balances.map((balance) => balance.quantityReserved)).toEqual(targets.map(() => String(quantityOnHand)))
    expect(em.flush).toHaveBeenCalledTimes(2)
    expect(findWithDecryption).toHaveBeenCalledWith(
      em,
      InventoryBalance,
      expect.objectContaining({ organizationId: ORG, tenantId: TENANT }),
      expect.anything(),
      expect.anything(),
    )
    expect(findOneWithDecryption).toHaveBeenCalledWith(
      em,
      InventoryBalance,
      expect.objectContaining({ organizationId: ORG, tenantId: TENANT }),
      expect.anything(),
      expect.anything(),
    )
  })

  it('rejects a warehouse outside the operation scope for a multi-organization actor', async () => {
    const em = createEm()
    const ctx = createCtx(em)
    const foreignWarehouse = { id: WAREHOUSE_ID, tenantId: TENANT, organizationId: FOREIGN_ORG }
    findOneWithDecryption.mockImplementation((_em: unknown, entity: unknown, where: Record<string, unknown>) => {
      if (entity === Warehouse && where.organizationId !== ORG) return foreignWarehouse
      return null
    })
    const handler = commandRegistry.get('wms.inventory.reserve')

    await expect(handler!.execute!(makeReserveInput({ lotId: LOT_A }), {
      ...ctx,
      auth: { ...ctx.auth, isSuperAdmin: true },
    })).rejects.toMatchObject({ status: 404 })
    expect(findOneWithDecryption).toHaveBeenCalledWith(
      em,
      Warehouse,
      { id: WAREHOUSE_ID, organizationId: ORG, tenantId: TENANT, deletedAt: null },
      { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
      { organizationId: ORG, tenantId: TENANT },
    )
    expect(findWithDecryption).not.toHaveBeenCalled()
    expect(em.persist).not.toHaveBeenCalled()
  })

  it('replays a matching legacy reservation that appears while locking candidate stock', async () => {
    const em = createEm()
    const legacyReservation = makeReservation({
      metadata: {
        allocatedBuckets: [{ balanceId: BALANCE_ID, locationId: LOCATION_A, lotId: LOT_A, serialNumber: null, quantity: 5 }],
      },
    })
    let lockedCandidates = false
    findOneWithDecryption.mockImplementation((_em: unknown, entity: unknown, where: Record<string, unknown>) => {
      if (entity === Warehouse) return { id: WAREHOUSE_ID, tenantId: TENANT, organizationId: ORG }
      if (entity === InventoryReservation && where.idempotencyKey === LEGACY_KEY && lockedCandidates) {
        return legacyReservation
      }
      return null
    })
    findWithDecryption.mockImplementation((_em: unknown, entity: unknown) => {
      if (entity === InventoryBalance) lockedCandidates = true
      return []
    })

    const handler = commandRegistry.get('wms.inventory.reserve')
    await expect(handler!.execute!(makeReserveInput({ lotId: LOT_A }), createCtx(em))).resolves.toMatchObject({
      reservationId: RESERVATION_ID,
    })
    expect(lockedCandidates).toBe(true)
    expect(em.persist).not.toHaveBeenCalled()
  })

  it.each([
    { name: 'matching lot', input: { lotId: LOT_A }, replay: true },
    { name: 'matching serial', input: { serialNumber: 'unit-1' }, replay: true },
    { name: 'both matching targets', input: { lotId: LOT_A, serialNumber: 'unit-1' }, replay: true },
    { name: 'different lot', input: { lotId: LOT_B }, replay: false },
    { name: 'different serial on the same lot', input: { lotId: LOT_A, serialNumber: 'unit-2' }, replay: false },
    { name: 'only one matching bucket', input: { lotId: LOT_A }, mixed: true, replay: false },
  ])('checks the original buckets for a legacy reservation with $name', async ({ input, mixed, replay }) => {
    const em = createEm()
    const oldBucket = { balanceId: BALANCE_ID, locationId: LOCATION_A, lotId: LOT_A, serialNumber: 'unit-1', quantity: 5 }
    const legacyReservation = makeReservation({
      metadata: {
        allocatedBuckets: mixed
          ? [{ ...oldBucket, quantity: 3 }, { ...oldBucket, locationId: LOCATION_B, lotId: LOT_B, quantity: 2 }]
          : [oldBucket],
      },
    })
    findOneWithDecryption.mockImplementation((_em: unknown, entity: unknown, where: Record<string, unknown>) => {
      if (entity === Warehouse) return { id: WAREHOUSE_ID, tenantId: TENANT, organizationId: ORG }
      if (entity === InventoryReservation && where.idempotencyKey === LEGACY_KEY) return legacyReservation
      return null
    })
    findWithDecryption.mockReturnValue([])
    const handler = commandRegistry.get('wms.inventory.reserve')
    const result = handler!.execute!(makeReserveInput(input), createCtx(em))

    if (replay) {
      await expect(result).resolves.toMatchObject({ reservationId: RESERVATION_ID })
      expect(findWithDecryption).not.toHaveBeenCalled()
    } else {
      await expect(result).rejects.toMatchObject({ status: 409, body: { error: 'insufficient_stock' } })
    }
    expect(em.persist).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('normalizes legacy bucket lotId case and whitespace-padded serialNumber on replay', async () => {
    const em = createEm()
    const legacyReservation = makeReservation({
      metadata: {
        allocatedBuckets: [
          { balanceId: BALANCE_ID, locationId: LOCATION_A, lotId: LOT_A.toUpperCase(), serialNumber: ' unit-1 ', quantity: 5 },
        ],
      },
    })
    findOneWithDecryption.mockImplementation((_em: unknown, entity: unknown, where: Record<string, unknown>) => {
      if (entity === Warehouse) return { id: WAREHOUSE_ID, tenantId: TENANT, organizationId: ORG }
      if (entity === InventoryReservation && where.idempotencyKey === LEGACY_KEY) return legacyReservation
      return null
    })
    findWithDecryption.mockReturnValue([])
    const handler = commandRegistry.get('wms.inventory.reserve')

    await expect(
      handler!.execute!(makeReserveInput({ lotId: LOT_A, serialNumber: ' unit-1 ' }), createCtx(em)),
    ).resolves.toMatchObject({ reservationId: RESERVATION_ID })
    expect(findWithDecryption).not.toHaveBeenCalled()
    expect(em.persist).not.toHaveBeenCalled()
  })
})

describe('wms inventory allocate command', () => {
  beforeAll(async () => {
    await import('../inventory-actions')
  })

  beforeEach(() => {
    findOneWithDecryption.mockReset()
    findWithDecryption.mockReset()
  })

  it('throws invalid_tracking_state when quantityReserved is less than the bucket quantity', async () => {
    const em = createEm()
    const reservation = makeReservation()
    const driftedBalance = makeBalance({ quantityReserved: '2' })
    findWithDecryption.mockResolvedValue([{ id: LOCATION_A, type: 'bin' }])

    findOneWithDecryption.mockImplementation((_em: unknown, entity: unknown, where: Record<string, unknown>) => {
      if (entity === InventoryReservation) return reservation
      if (entity === InventoryBalance) {
        if (where?.id === BALANCE_ID || where?.location === LOCATION_A) return driftedBalance
      }
      return null
    })

    const handler = commandRegistry.get('wms.inventory.allocate')
    await expect(
      handler!.execute!(
        {
          organizationId: ORG,
          tenantId: TENANT,
          reservationId: RESERVATION_ID,
          performedBy: USER_ID,
        },
        createCtx(em),
      ),
    ).rejects.toMatchObject({
      status: 409,
      body: { error: 'invalid_tracking_state' },
    } satisfies Partial<CrudHttpError>)

    expect(driftedBalance.quantityReserved).toBe('2')
  })

  it.each([
    { status: 'quarantine' },
    { status: 'hold' },
    { status: 'available', expiresAt: new Date('2020-01-01') },
  ])('does not allocate any bucket when one lot is unavailable (%j)', async (unavailable) => {
    const em = createEm()
    const first = makeBalance({ lot: { id: LOT_A }, quantityReserved: '3' })
    const last = makeBalance({ id: 'later', lot: { id: LOT_B }, quantityReserved: '2' })
    const reservation = makeReservation({
      metadata: {
        allocatedBuckets: [
          { balanceId: first.id, locationId: LOCATION_A, lotId: LOT_A, quantity: 3 },
          { balanceId: last.id, locationId: LOCATION_A, lotId: LOT_B, quantity: 2 },
        ],
        allocationState: 'reserved',
      },
    })
    findWithDecryption.mockImplementation((_em: unknown, entity: unknown) => {
      if (entity === WarehouseLocation) return [{ id: LOCATION_A, type: 'bin' }]
      if (entity === InventoryLot) return [{ id: LOT_A, status: 'available' }, { id: LOT_B, ...unavailable }]
      return []
    })
    findOneWithDecryption.mockImplementation((_em: unknown, entity: unknown, where: { id: string }) => {
      if (entity === InventoryReservation) return reservation
      if (entity === InventoryBalance) return where.id === first.id ? first : last
      return null
    })
    const input = { organizationId: ORG, tenantId: TENANT, reservationId: RESERVATION_ID }
    await expect(commandRegistry.get('wms.inventory.allocate')!.execute(input, createCtx(em)))
      .rejects.toMatchObject({ status: 409, body: { error: 'invalid_tracking_state' } })
    expect(findWithDecryption).toHaveBeenCalledWith(
      em,
      InventoryLot,
      expect.objectContaining({ tenantId: TENANT, organizationId: ORG, catalogVariantId: VARIANT_ID }),
      expect.objectContaining({ lockMode: LockMode.PESSIMISTIC_READ, refresh: true }),
      { tenantId: TENANT, organizationId: ORG },
    )
    expect(first).toMatchObject({ quantityReserved: '3', quantityAllocated: '0' })
    expect(last).toMatchObject({ quantityReserved: '2', quantityAllocated: '0' })
    expect(reservation.metadata).toMatchObject({ allocationState: 'reserved' })
    await commandRegistry.get('wms.inventory.release')!.execute({ ...input, reason: 'replace' }, createCtx(em))
    expect(reservation.status).toBe('released')
  })

  it('rejects a location that became staging after reservation', async () => {
    const em = createEm()
    const reservation = makeReservation()
    findOneWithDecryption.mockResolvedValue(reservation)
    findWithDecryption.mockResolvedValue([{ id: LOCATION_A, type: 'staging' }])
    const input = { organizationId: ORG, tenantId: TENANT, reservationId: RESERVATION_ID }
    await expect(commandRegistry.get('wms.inventory.allocate')!.execute(input, createCtx(em)))
      .rejects.toMatchObject({ status: 409, body: { error: 'invalid_tracking_state' } })
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('throws invalid_reservation_state when the reservation was already released and previously allocated', async () => {
    const em = createEm()
    const balance = makeBalance({ quantityReserved: '5', quantityAllocated: '0' })
    const reservation = makeReservation({
      status: 'released',
      metadata: {
        allocatedBuckets: [
          { balanceId: BALANCE_ID, locationId: LOCATION_A, lotId: null, serialNumber: null, quantity: 5 },
        ],
        allocationState: 'allocated',
        allocatedAt: '2024-01-01T00:00:00.000Z',
      },
    })

    findOneWithDecryption.mockImplementation((_em: unknown, entity: unknown, where: Record<string, unknown>) => {
      if (entity === InventoryReservation) return reservation
      if (entity === InventoryBalance) {
        if (where?.id === BALANCE_ID || where?.location === LOCATION_A) return balance
      }
      return null
    })

    const handler = commandRegistry.get('wms.inventory.allocate')
    await expect(
      handler!.execute!(
        {
          organizationId: ORG,
          tenantId: TENANT,
          reservationId: RESERVATION_ID,
          performedBy: USER_ID,
        },
        createCtx(em),
      ),
    ).rejects.toMatchObject({
      status: 409,
      body: { error: 'invalid_reservation_state' },
    } satisfies Partial<CrudHttpError>)

    expect(balance.quantityReserved).toBe('5')
    expect(balance.quantityAllocated).toBe('0')
    expect(reservation.metadata).toMatchObject({ allocationState: 'allocated' })
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('throws invalid_reservation_state when the reservation was released without ever being allocated', async () => {
    const em = createEm()
    const reservation = makeReservation({
      status: 'released',
      metadata: {
        allocatedBuckets: [],
        allocationState: 'reserved',
        releasedAt: '2024-01-01T00:00:00.000Z',
      },
    })

    findOneWithDecryption.mockImplementation((_em: unknown, entity: unknown) => {
      if (entity === InventoryReservation) return reservation
      return null
    })

    const handler = commandRegistry.get('wms.inventory.allocate')
    await expect(
      handler!.execute!(
        {
          organizationId: ORG,
          tenantId: TENANT,
          reservationId: RESERVATION_ID,
          performedBy: USER_ID,
        },
        createCtx(em),
      ),
    ).rejects.toMatchObject({
      status: 409,
      body: { error: 'invalid_reservation_state' },
    } satisfies Partial<CrudHttpError>)

    expect(reservation.metadata).toMatchObject({ allocationState: 'reserved' })
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('rejects allocating a "checkout"-sourced reservation with 400 and leaves the balance and the row unchanged', async () => {
    const em = createEm()
    const reservation = makeReservation({ sourceType: 'checkout', sourceId: 'checkout-session-1' })
    const originalMetadata = JSON.parse(JSON.stringify(reservation.metadata))
    const balance = makeBalance({ quantityReserved: '5', quantityAllocated: '0' })

    findOneWithDecryption.mockImplementation((_em: unknown, entity: unknown, where: Record<string, unknown>) => {
      if (entity === InventoryReservation) return reservation
      if (entity === InventoryBalance) {
        if (where?.id === BALANCE_ID || where?.location === LOCATION_A) return balance
      }
      return null
    })

    const handler = commandRegistry.get('wms.inventory.allocate')
    await expect(
      handler!.execute!(
        {
          organizationId: ORG,
          tenantId: TENANT,
          reservationId: RESERVATION_ID,
          performedBy: USER_ID,
        },
        createCtx(em),
      ),
    ).rejects.toMatchObject({
      status: 400,
      body: { error: 'checkout_reservation_is_system_only' },
    } satisfies Partial<CrudHttpError>)

    expect(reservation.status).toBe('active')
    expect(reservation.metadata).toEqual(originalMetadata)
    expect(balance.quantityReserved).toBe('5')
    expect(balance.quantityAllocated).toBe('0')
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('answers 400, not 409, when allocating a released "checkout"-sourced reservation', async () => {
    const em = createEm()
    const reservation = makeReservation({ sourceType: 'checkout', sourceId: 'checkout-session-1', status: 'released' })

    findOneWithDecryption.mockImplementation((_em: unknown, entity: unknown) => {
      if (entity === InventoryReservation) return reservation
      return null
    })

    const handler = commandRegistry.get('wms.inventory.allocate')
    await expect(
      handler!.execute!(
        {
          organizationId: ORG,
          tenantId: TENANT,
          reservationId: RESERVATION_ID,
          performedBy: USER_ID,
        },
        createCtx(em),
      ),
    ).rejects.toMatchObject({
      status: 400,
      body: { error: 'checkout_reservation_is_system_only' },
    } satisfies Partial<CrudHttpError>)
    expect(em.flush).not.toHaveBeenCalled()
  })
})

describe('wms inventory release command', () => {
  beforeAll(async () => {
    await import('../inventory-actions')
  })

  beforeEach(() => {
    findOneWithDecryption.mockReset()
    findWithDecryption.mockReset()
  })

  it('decrements quantityReserved and marks the reservation as released', async () => {
    const em = createEm()
    const reservation = makeReservation()
    const balance = makeBalance({ quantityReserved: '5' })

    findOneWithDecryption.mockImplementation((_em: unknown, entity: unknown, where: Record<string, unknown>) => {
      if (entity === InventoryReservation) return reservation
      if (entity === InventoryBalance) {
        if (where?.id === BALANCE_ID || where?.location === LOCATION_A) return balance
      }
      return null
    })

    const handler = commandRegistry.get('wms.inventory.release')
    const result = await handler!.execute!(
      {
        organizationId: ORG,
        tenantId: TENANT,
        reservationId: RESERVATION_ID,
        reason: 'manual_release',
        reasonCode: 'manual_release',
        performedBy: USER_ID,
      },
      createCtx(em),
    )

    expect(result).toMatchObject({ reservationId: RESERVATION_ID })
    expect(Number(balance.quantityReserved)).toBe(0)
    expect(reservation.status).toBe('released')
    expect(em.flush).toHaveBeenCalled()
  })

  it('rejects releasing an already released reservation without changing the balance', async () => {
    const em = createEm()
    const reservation = makeReservation({ status: 'released' })
    const balance = makeBalance({ quantityReserved: '5' })

    findOneWithDecryption.mockImplementation((_em: unknown, entity: unknown, where: Record<string, unknown>) => {
      if (entity === InventoryReservation) return reservation
      if (entity === InventoryBalance) {
        if (where?.id === BALANCE_ID || where?.location === LOCATION_A) return balance
      }
      return null
    })

    const handler = commandRegistry.get('wms.inventory.release')
    await expect(
      handler!.execute!(
        {
          organizationId: ORG,
          tenantId: TENANT,
          reservationId: RESERVATION_ID,
          reason: 'manual_release',
          reasonCode: 'manual_release',
          performedBy: USER_ID,
        },
        createCtx(em),
      ),
    ).rejects.toMatchObject({
      status: 409,
      body: { error: 'invalid_reservation_state' },
    } satisfies Partial<CrudHttpError>)

    expect(balance.quantityReserved).toBe('5')
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('rejects releasing a "checkout"-sourced reservation with 400 and leaves it untouched', async () => {
    const em = createEm()
    const reservation = makeReservation({ sourceType: 'checkout', sourceId: 'checkout-session-1' })
    const balance = makeBalance({ quantityReserved: '5' })
    const { emitWmsEvent } = jest.requireMock('../../events') as { emitWmsEvent: jest.Mock }
    emitWmsEvent.mockClear()

    findOneWithDecryption.mockImplementation((_em: unknown, entity: unknown, where: Record<string, unknown>) => {
      if (entity === InventoryReservation) return reservation
      if (entity === InventoryBalance) {
        if (where?.id === BALANCE_ID || where?.location === LOCATION_A) return balance
      }
      return null
    })

    const handler = commandRegistry.get('wms.inventory.release')
    await expect(
      handler!.execute!(
        {
          organizationId: ORG,
          tenantId: TENANT,
          reservationId: RESERVATION_ID,
          reason: 'manual_release',
          performedBy: USER_ID,
        },
        createCtx(em),
      ),
    ).rejects.toMatchObject({
      status: 400,
      body: { error: 'checkout_reservation_is_system_only' },
    } satisfies Partial<CrudHttpError>)

    expect(reservation.status).toBe('active')
    expect(Number(balance.quantityReserved)).toBe(5)
    expect(em.flush).not.toHaveBeenCalled()
    expect(emitWmsEvent).not.toHaveBeenCalled()
  })

  it('answers 400, not 409, when releasing an already released "checkout"-sourced reservation', async () => {
    const em = createEm()
    const reservation = makeReservation({ sourceType: 'checkout', sourceId: 'checkout-session-1', status: 'released' })
    const balance = makeBalance({ quantityReserved: '0' })

    findOneWithDecryption.mockImplementation((_em: unknown, entity: unknown, where: Record<string, unknown>) => {
      if (entity === InventoryReservation) return reservation
      if (entity === InventoryBalance) {
        if (where?.id === BALANCE_ID || where?.location === LOCATION_A) return balance
      }
      return null
    })

    const handler = commandRegistry.get('wms.inventory.release')
    await expect(
      handler!.execute!(
        {
          organizationId: ORG,
          tenantId: TENANT,
          reservationId: RESERVATION_ID,
          reason: 'manual_release',
          performedBy: USER_ID,
        },
        createCtx(em),
      ),
    ).rejects.toMatchObject({
      status: 400,
      body: { error: 'checkout_reservation_is_system_only' },
    } satisfies Partial<CrudHttpError>)

    expect(reservation.status).toBe('released')
    expect(balance.quantityReserved).toBe('0')
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('throws balance_integrity_violation when quantityReserved is less than the bucket quantity (ledger drift)', async () => {
    const em = createEm()
    const reservation = makeReservation()
    const driftedBalance = makeBalance({ quantityReserved: '2' })

    findOneWithDecryption.mockImplementation((_em: unknown, entity: unknown, where: Record<string, unknown>) => {
      if (entity === InventoryReservation) return reservation
      if (entity === InventoryBalance) {
        if (where?.id === BALANCE_ID || where?.location === LOCATION_A) return driftedBalance
      }
      return null
    })

    const handler = commandRegistry.get('wms.inventory.release')
    await expect(
      handler!.execute!(
        {
          organizationId: ORG,
          tenantId: TENANT,
          reservationId: RESERVATION_ID,
          reason: 'manual_release',
          reasonCode: 'manual_release',
          performedBy: USER_ID,
        },
        createCtx(em),
      ),
    ).rejects.toMatchObject({
      status: 409,
      body: { error: 'balance_integrity_violation' },
    } satisfies Partial<CrudHttpError>)

    expect(driftedBalance.quantityReserved).toBe('2')
    expect(reservation.status).toBe('active')
  })

  it('emits balance_drift event before throwing when drift is detected', async () => {
    const em = createEm()
    const { emitWmsEvent } = jest.requireMock('../../events') as { emitWmsEvent: jest.Mock }
    emitWmsEvent.mockClear()

    const reservation = makeReservation()
    const driftedBalance = makeBalance({ quantityReserved: '1' })

    findOneWithDecryption.mockImplementation((_em: unknown, entity: unknown, where: Record<string, unknown>) => {
      if (entity === InventoryReservation) return reservation
      if (entity === InventoryBalance) {
        if (where?.id === BALANCE_ID || where?.location === LOCATION_A) return driftedBalance
      }
      return null
    })

    const handler = commandRegistry.get('wms.inventory.release')
    await expect(
      handler!.execute!(
        {
          organizationId: ORG,
          tenantId: TENANT,
          reservationId: RESERVATION_ID,
          reason: 'manual_release',
          reasonCode: 'manual_release',
          performedBy: USER_ID,
        },
        createCtx(em),
      ),
    ).rejects.toMatchObject({ status: 409, body: { error: 'balance_integrity_violation' } })

    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(emitWmsEvent).toHaveBeenCalledWith(
      'wms.inventory.balance_drift',
      expect.objectContaining({ balanceId: BALANCE_ID, field: 'quantityReserved' }),
      { tenantId: TENANT, organizationId: ORG },
    )
  })

  it('remembers each quantity release by operation and rejects changed retries', async () => {
    const em = createEm()
    const reservation = makeReservation()
    const balance = makeBalance({ quantityReserved: '5' })
    findOneWithDecryption.mockImplementation((_em: unknown, entity: unknown) => {
      if (entity === InventoryReservation) return reservation
      if (entity === InventoryBalance) return balance
      return null
    })
    const release = (idempotencyKey: string, quantity = 2) => commandRegistry.get('wms.inventory.release')!.execute({
      tenantId: TENANT,
      organizationId: ORG,
      reservationId: RESERVATION_ID,
      quantity,
      reason: 'sales.order.lines_changed',
      metadata: { idempotencyKey },
    }, createCtx(em))
    await release('trim-1')
    expect(Number(balance.quantityReserved)).toBe(3)
    await release('trim-1')
    expect(Number(balance.quantityReserved)).toBe(3)
    await expect(release('trim-1', 1)).rejects.toMatchObject({ status: 409 })
    await release('trim-2')
    await release('trim-1')
    expect(Number(balance.quantityReserved)).toBe(1)
    expect(Number(reservation.quantity)).toBe(1)
    expect(em.flush).toHaveBeenCalledTimes(2)
  })

  it('trims only the requested quantity off the newest bucket and keeps the reservation active', async () => {
    const em = createEm()
    const olderBalance = makeBalance({ id: 'balance-older', location: { id: LOCATION_A }, quantityReserved: '3' })
    const newerBalance = makeBalance({ id: 'balance-newer', location: { id: LOCATION_B }, quantityReserved: '2' })
    const reservation = makeReservation({
      quantity: '5',
      metadata: {
        allocatedBuckets: [
          { balanceId: 'balance-older', locationId: LOCATION_A, lotId: null, serialNumber: null, quantity: 3 },
          { balanceId: 'balance-newer', locationId: LOCATION_B, lotId: null, serialNumber: null, quantity: 2 },
        ],
        allocationState: 'reserved',
      },
    })

    findOneWithDecryption.mockImplementation((_em: unknown, entity: unknown, where: Record<string, unknown>) => {
      if (entity === InventoryReservation) return reservation
      if (entity === InventoryBalance) {
        if (where?.id === 'balance-older') return olderBalance
        if (where?.id === 'balance-newer') return newerBalance
      }
      return null
    })

    const handler = commandRegistry.get('wms.inventory.release')
    const result = await handler!.execute!(
      {
        organizationId: ORG,
        tenantId: TENANT,
        reservationId: RESERVATION_ID,
        reason: 'sales.order.lines_changed',
        quantity: 1,
        rejectIfAllocated: true,
        performedBy: USER_ID,
      },
      createCtx(em),
    )

    expect(result).toMatchObject({ reservationId: RESERVATION_ID })
    expect(reservation.status).toBe('active')
    expect(reservation.quantity).toBe('4')
    expect(Number(olderBalance.quantityReserved)).toBe(3)
    expect(Number(newerBalance.quantityReserved)).toBe(1)
    expect(reservation.metadata).toMatchObject({
      allocatedBuckets: [
        { balanceId: 'balance-older', locationId: LOCATION_A, lotId: null, serialNumber: null, quantity: 3 },
        { balanceId: 'balance-newer', locationId: LOCATION_B, lotId: null, serialNumber: null, quantity: 1 },
      ],
    })
    expect(em.flush).toHaveBeenCalled()
  })

  it('rejects trimming an allocated reservation when the caller asks to reject on allocation', async () => {
    const em = createEm()
    const balance = makeBalance({ quantityReserved: '0', quantityAllocated: '5' })
    const reservation = makeReservation({
      metadata: {
        allocatedBuckets: [
          { balanceId: BALANCE_ID, locationId: LOCATION_A, lotId: null, serialNumber: null, quantity: 5 },
        ],
        allocationState: 'allocated',
        allocatedAt: '2024-01-01T00:00:00.000Z',
      },
    })

    findOneWithDecryption.mockImplementation((_em: unknown, entity: unknown, where: Record<string, unknown>) => {
      if (entity === InventoryReservation) return reservation
      if (entity === InventoryBalance) {
        if (where?.id === BALANCE_ID || where?.location === LOCATION_A) return balance
      }
      return null
    })

    const handler = commandRegistry.get('wms.inventory.release')
    await expect(
      handler!.execute!(
        {
          organizationId: ORG,
          tenantId: TENANT,
          reservationId: RESERVATION_ID,
          reason: 'sales.order.lines_changed',
          quantity: 2,
          rejectIfAllocated: true,
          performedBy: USER_ID,
        },
        createCtx(em),
      ),
    ).rejects.toMatchObject({
      status: 409,
      body: { error: 'invalid_reservation_state' },
    } satisfies Partial<CrudHttpError>)

    expect(balance.quantityAllocated).toBe('5')
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('still allows releasing an allocated reservation when the caller does not ask to reject on allocation', async () => {
    const em = createEm()
    const balance = makeBalance({ quantityReserved: '0', quantityAllocated: '5' })
    const reservation = makeReservation({
      metadata: {
        allocatedBuckets: [
          { balanceId: BALANCE_ID, locationId: LOCATION_A, lotId: null, serialNumber: null, quantity: 5 },
        ],
        allocationState: 'allocated',
        allocatedAt: '2024-01-01T00:00:00.000Z',
      },
    })

    findOneWithDecryption.mockImplementation((_em: unknown, entity: unknown, where: Record<string, unknown>) => {
      if (entity === InventoryReservation) return reservation
      if (entity === InventoryBalance) {
        if (where?.id === BALANCE_ID || where?.location === LOCATION_A) return balance
      }
      return null
    })

    const handler = commandRegistry.get('wms.inventory.release')
    const result = await handler!.execute!(
      {
        organizationId: ORG,
        tenantId: TENANT,
        reservationId: RESERVATION_ID,
        reason: 'manual_release',
        performedBy: USER_ID,
      },
      createCtx(em),
    )

    expect(result).toMatchObject({ reservationId: RESERVATION_ID })
    expect(reservation.status).toBe('released')
    expect(Number(balance.quantityAllocated)).toBe(0)
  })

  it('rejects a release quantity greater than what the reservation holds', async () => {
    const em = createEm()
    const reservation = makeReservation({ quantity: '5' })
    const balance = makeBalance({ quantityReserved: '5' })

    findOneWithDecryption.mockImplementation((_em: unknown, entity: unknown, where: Record<string, unknown>) => {
      if (entity === InventoryReservation) return reservation
      if (entity === InventoryBalance) {
        if (where?.id === BALANCE_ID || where?.location === LOCATION_A) return balance
      }
      return null
    })

    const handler = commandRegistry.get('wms.inventory.release')
    await expect(
      handler!.execute!(
        {
          organizationId: ORG,
          tenantId: TENANT,
          reservationId: RESERVATION_ID,
          reason: 'sales.order.lines_changed',
          quantity: 9,
          performedBy: USER_ID,
        },
        createCtx(em),
      ),
    ).rejects.toMatchObject({
      status: 422,
      body: { error: 'invalid_release_quantity' },
    } satisfies Partial<CrudHttpError>)

    expect(balance.quantityReserved).toBe('5')
    expect(em.flush).not.toHaveBeenCalled()
  })
})
