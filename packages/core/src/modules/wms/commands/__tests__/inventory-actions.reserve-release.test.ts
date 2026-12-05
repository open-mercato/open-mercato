/** @jest-environment node */

import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import {
  InventoryBalance,
  InventoryLot,
  InventoryMovement,
  InventoryReservation,
  ProductInventoryProfile,
  Warehouse,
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
const LOCATION_A = '66666666-6666-4666-8666-666666666661'
const LOCATION_B = '66666666-6666-4666-8666-666666666662'
const VARIANT_ID = '77777777-7777-4777-8777-777777777777'
const USER_ID = '99999999-9999-4999-8999-999999999999'
const ORDER_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const RESERVATION_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const BALANCE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

function createEm() {
  const em = {
    findOne: jest.fn(),
    create: jest.fn((_entity: unknown, payload: Record<string, unknown>) => ({
      id: 'generated-id',
      ...payload,
    })),
    persist: jest.fn(),
    flush: jest.fn(async () => undefined),
    getReference: jest.fn((_entity: unknown, id: string) => ({ id })),
    fork: jest.fn(),
    transactional: jest.fn(),
  }
  em.fork.mockReturnValue(em)
  em.transactional.mockImplementation(
    async (cb: (trx: typeof em) => Promise<unknown>) => cb(em),
  )
  return em
}

function createCtx(em: ReturnType<typeof createEm>) {
  return {
    container: {
      resolve: (name: string) => {
        if (name === 'em') return em
        if (name === 'dataEngine') return {}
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

  it('moves every still-reserved bucket onto allocated quantity', async () => {
    const em = createEm()
    const balance = makeBalance({ quantityReserved: '5', quantityAllocated: '0' })
    const reservation = makeReservation()
    findOneWithDecryption.mockImplementation((_em: unknown, entity: unknown, where: Record<string, unknown>) => {
      if (entity === InventoryReservation) return reservation
      if (entity === InventoryBalance && where?.id === BALANCE_ID) return balance
      return null
    })

    const result = await commandRegistry.get('wms.inventory.allocate')!.execute!(
      {
        organizationId: ORG,
        tenantId: TENANT,
        reservationId: RESERVATION_ID,
        performedBy: USER_ID,
      },
      createCtx(em),
    )

    expect(result).toMatchObject({ allocationState: 'allocated' })
    expect(Number(balance.quantityReserved)).toBe(0)
    expect(Number(balance.quantityAllocated)).toBe(5)
    expect(reservation.metadata).toMatchObject({
      allocationState: 'allocated',
      allocatedBuckets: [expect.objectContaining({ balanceId: BALANCE_ID, state: 'allocated' })],
    })
  })

  it('allocates only the requested buckets and leaves the reservation partial', async () => {
    const em = createEm()
    const balanceA = makeBalance({ id: BALANCE_ID, quantityReserved: '2', quantityAllocated: '0' })
    const balanceB = makeBalance({
      id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbc',
      quantityReserved: '3',
      quantityAllocated: '0',
      location: { id: LOCATION_B },
    })
    const reservation = makeReservation({
      metadata: {
        allocationState: 'reserved',
        allocatedBuckets: [
          { balanceId: BALANCE_ID, locationId: LOCATION_A, lotId: null, serialNumber: null, quantity: 2 },
          { balanceId: balanceB.id, locationId: LOCATION_B, lotId: null, serialNumber: null, quantity: 3 },
        ],
      },
    })
    findOneWithDecryption.mockImplementation((_em: unknown, entity: unknown, where: Record<string, unknown>) => {
      if (entity === InventoryReservation) return reservation
      if (entity === InventoryBalance && where?.id === BALANCE_ID) return balanceA
      if (entity === InventoryBalance && where?.id === balanceB.id) return balanceB
      return null
    })

    const result = await commandRegistry.get('wms.inventory.allocate')!.execute!(
      {
        organizationId: ORG,
        tenantId: TENANT,
        reservationId: RESERVATION_ID,
        performedBy: USER_ID,
        buckets: [{ balanceId: BALANCE_ID, quantity: 2 }],
      },
      createCtx(em),
    )

    expect(result).toMatchObject({ allocationState: 'partial' })
    expect(Number(balanceA.quantityAllocated)).toBe(2)
    expect(Number(balanceB.quantityReserved)).toBe(3)
    expect(Number(balanceB.quantityAllocated)).toBe(0)
  })
})

describe('wms inventory release command', () => {
  beforeAll(async () => {
    await import('../inventory-actions')
  })

  beforeEach(() => {
    findOneWithDecryption.mockReset()
    findWithDecryption.mockReset()
    findWithDecryption.mockResolvedValue([])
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
    )
  })

  it('releases a partial reservation from the column each bucket actually occupies', async () => {
    const em = createEm()
    const allocatedBalance = makeBalance({ id: BALANCE_ID, quantityReserved: '0', quantityAllocated: '2' })
    const reservedBalance = makeBalance({
      id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbc',
      quantityReserved: '3',
      quantityAllocated: '0',
      location: { id: LOCATION_B },
    })
    const reservation = makeReservation({
      metadata: {
        allocationState: 'partial',
        allocatedBuckets: [
          { balanceId: BALANCE_ID, locationId: LOCATION_A, lotId: null, serialNumber: null, quantity: 2, state: 'allocated' },
          { balanceId: reservedBalance.id, locationId: LOCATION_B, lotId: null, serialNumber: null, quantity: 3, state: 'reserved' },
        ],
      },
    })
    findOneWithDecryption.mockImplementation((_em: unknown, entity: unknown, where: Record<string, unknown>) => {
      if (entity === InventoryReservation) return reservation
      if (entity === InventoryBalance && where?.id === BALANCE_ID) return allocatedBalance
      if (entity === InventoryBalance && where?.id === reservedBalance.id) return reservedBalance
      return null
    })

    await commandRegistry.get('wms.inventory.release')!.execute!(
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

    expect(Number(allocatedBalance.quantityAllocated)).toBe(0)
    expect(Number(reservedBalance.quantityReserved)).toBe(0)
    expect(reservation.status).toBe('released')
  })

  it('returns release_blocked_by_wave and writes nothing when a non-cancelled pick exists', async () => {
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
    findWithDecryption.mockResolvedValue([{ id: 'pick-1', status: 'open' }])

    await expect(
      commandRegistry.get('wms.inventory.release')!.execute!(
        {
          organizationId: ORG,
          tenantId: TENANT,
          reservationId: RESERVATION_ID,
          reason: 'manual_release',
          performedBy: USER_ID,
        },
        createCtx(em),
      ),
    ).rejects.toMatchObject({ status: 409, body: { error: 'release_blocked_by_wave' } })

    expect(reservation.status).toBe('active')
    expect(Number(balance.quantityReserved)).toBe(5)
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('stamps orderCancelledAt when sales order cancellation releases a reservation with no live pick', async () => {
    const em = createEm()
    const reservation = makeReservation({ orderCancelledAt: null })
    const balance = makeBalance({ quantityReserved: '5' })
    findOneWithDecryption.mockImplementation((_em: unknown, entity: unknown, where: Record<string, unknown>) => {
      if (entity === InventoryReservation) return reservation
      if (entity === InventoryBalance) {
        if (where?.id === BALANCE_ID || where?.location === LOCATION_A) return balance
      }
      return null
    })

    await commandRegistry.get('wms.inventory.release')!.execute!(
      {
        organizationId: ORG,
        tenantId: TENANT,
        reservationId: RESERVATION_ID,
        reason: 'sales.order.cancelled',
        performedBy: USER_ID,
      },
      createCtx(em),
    )

    expect(reservation.status).toBe('released')
    expect(reservation.orderCancelledAt).toEqual(expect.any(Date))
    expect(Number(balance.quantityReserved)).toBe(0)
  })
})
