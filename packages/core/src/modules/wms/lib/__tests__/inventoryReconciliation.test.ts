/** @jest-environment node */

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
  findWithDecryption: jest.fn(),
}))

import type { EntityManager } from '@mikro-orm/postgresql'
import { LockMode } from '@mikro-orm/core'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { recomputeBalanceFromMovements, repairBalanceDrift, type BalanceDriftRow } from '../inventoryReconciliation'
import type { InventoryBalance, InventoryMovement } from '../../data/entities'

const scope = { tenantId: 'tenant-1', organizationId: 'org-1' }

function makeDriftRow(overrides: Partial<BalanceDriftRow> = {}): BalanceDriftRow {
  return {
    balanceId: 'balance-1',
    bucket: {
      warehouseId: 'warehouse-1',
      locationId: 'location-1',
      catalogVariantId: 'variant-1',
      lotId: null,
      serialNumber: null,
    },
    storedOnHand: 8,
    expectedOnHand: 10,
    storedReserved: 0,
    expectedReserved: 0,
    storedAllocated: 0,
    expectedAllocated: 0,
    ...overrides,
  }
}

function makeBalance(quantityOnHand: string): InventoryBalance {
  return {
    id: 'balance-1',
    quantityOnHand,
    quantityReserved: '0',
    quantityAllocated: '0',
  } as InventoryBalance
}

function makeEm(): EntityManager {
  const em = {
    flush: jest.fn(async () => undefined),
    transactional: jest.fn(async (work: (trx: EntityManager) => Promise<unknown>) => work(em as unknown as EntityManager)),
  }
  return em as unknown as EntityManager
}

function makeMovement(input: {
  warehouseId: string
  locationFromId?: string | null
  locationToId?: string | null
  catalogVariantId: string
  quantity: string
  lotId?: string | null
  serialNumber?: string | null
}): InventoryMovement {
  return {
    warehouse: input.warehouseId,
    locationFrom: input.locationFromId ?? null,
    locationTo: input.locationToId ?? null,
    catalogVariantId: input.catalogVariantId,
    lot: input.lotId ?? null,
    serialNumber: input.serialNumber ?? null,
    quantity: input.quantity,
  } as InventoryMovement
}

describe('inventoryReconciliation', () => {
  beforeEach(() => {
    jest.mocked(findOneWithDecryption).mockReset()
  })

  it('recomputes on-hand quantities from signed movement locations', () => {
    const movements = [
      makeMovement({
        warehouseId: 'warehouse-1',
        locationToId: 'location-1',
        catalogVariantId: 'variant-1',
        quantity: '10',
      }),
      makeMovement({
        warehouseId: 'warehouse-1',
        locationFromId: 'location-1',
        locationToId: 'location-2',
        catalogVariantId: 'variant-1',
        quantity: '3',
      }),
      makeMovement({
        warehouseId: 'warehouse-1',
        locationToId: 'location-1',
        catalogVariantId: 'variant-1',
        quantity: '-2',
      }),
    ]

    const onHandByBucket = recomputeBalanceFromMovements(movements)
    expect(onHandByBucket.get('warehouse-1::location-1::variant-1::::')).toBe(5)
    expect(onHandByBucket.get('warehouse-1::location-2::variant-1::::')).toBe(3)
  })

  it('does not overwrite a balance that changed after the drift scan', async () => {
    const liveBalance = makeBalance('50')
    jest.mocked(findOneWithDecryption).mockResolvedValue(liveBalance)

    const repaired = await repairBalanceDrift(makeEm(), scope, [makeDriftRow()])

    expect(liveBalance.quantityOnHand).toBe('50')
    expect(repaired).toBe(0)
  })

  it('repairs an unchanged balance under a row lock', async () => {
    const liveBalance = makeBalance('8')
    jest.mocked(findOneWithDecryption).mockResolvedValue(liveBalance)

    const repaired = await repairBalanceDrift(makeEm(), scope, [makeDriftRow()])

    expect(liveBalance.quantityOnHand).toBe('10')
    expect(repaired).toBe(1)
    expect(jest.mocked(findOneWithDecryption).mock.calls[0]?.[3]).toEqual({ lockMode: LockMode.PESSIMISTIC_WRITE })
  })
})
