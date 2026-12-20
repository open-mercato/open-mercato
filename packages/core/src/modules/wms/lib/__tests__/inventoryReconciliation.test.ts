/** @jest-environment node */

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
  findWithDecryption: jest.fn(),
}))

import type { EntityManager } from '@mikro-orm/postgresql'
import { IsolationLevel, LockMode } from '@mikro-orm/core'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  recomputeBalanceFromMovements,
  repairBalanceDrift,
  verifyBalances,
  type BalanceDriftRow,
} from '../inventoryReconciliation'
import { InventoryBalance, InventoryMovement } from '../../data/entities'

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
    fork: jest.fn(() => em),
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
    jest.mocked(findWithDecryption).mockReset()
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

  it.each([
    ['was removed', null],
    ['changed its reserved quantity', { ...makeBalance('8'), quantityReserved: '2' } as InventoryBalance],
  ])('skips a balance that %s after the drift scan', async (_case, liveBalance) => {
    jest.mocked(findOneWithDecryption).mockResolvedValue(liveBalance)

    const em = makeEm()
    const repaired = await repairBalanceDrift(em, scope, [makeDriftRow()])

    expect(repaired).toBe(0)
    expect(em.flush).not.toHaveBeenCalled()
    if (liveBalance) expect(liveBalance.quantityOnHand).toBe('8')
  })

  it('repairs an unchanged balance under a row lock', async () => {
    const liveBalance = makeBalance('8')
    jest.mocked(findOneWithDecryption).mockResolvedValue(liveBalance)

    const em = makeEm()
    const repaired = await repairBalanceDrift(em, scope, [makeDriftRow()])

    expect(liveBalance.quantityOnHand).toBe('10')
    expect(repaired).toBe(1)
    expect(jest.mocked(findOneWithDecryption).mock.calls[0]?.[3]).toEqual({ lockMode: LockMode.PESSIMISTIC_WRITE })
    expect(jest.mocked(em.transactional).mock.calls[0]?.[1]).toEqual({ clear: true })
    expect(em.fork).toHaveBeenCalledWith({ clear: true, disableTransactions: false, keepTransactionContext: true })
  })

  it('reports drift for ledger stock whose bucket has no balance row', async () => {
    const movement = makeMovement({
      warehouseId: 'warehouse-1',
      locationToId: 'location-1',
      catalogVariantId: 'variant-1',
      quantity: '7',
      lotId: 'lot-1',
      serialNumber: 'SN::1',
    })
    jest.mocked(findWithDecryption).mockImplementation(async (_em, entity) =>
      entity === InventoryMovement ? [movement] : [],
    )

    const em = makeEm()
    const rows = await verifyBalances(em, scope)

    expect(jest.mocked(em.transactional).mock.calls[0]?.[1]).toEqual({
      isolationLevel: IsolationLevel.REPEATABLE_READ,
      readOnly: true,
    })
    expect(em.fork).toHaveBeenCalledWith({ clear: true, disableTransactions: false })
    expect(rows).toEqual([
      {
        balanceId: null,
        bucket: {
          warehouseId: 'warehouse-1',
          locationId: 'location-1',
          catalogVariantId: 'variant-1',
          lotId: 'lot-1',
          serialNumber: 'SN::1',
        },
        storedOnHand: 0,
        expectedOnHand: 7,
        storedReserved: 0,
        expectedReserved: 0,
        storedAllocated: 0,
        expectedAllocated: 0,
      },
    ])
  })

  it('ignores a ledger bucket without a balance row when its stock nets to zero', async () => {
    const movements = [
      makeMovement({ warehouseId: 'warehouse-1', locationToId: 'location-1', catalogVariantId: 'variant-1', quantity: '4' }),
      makeMovement({ warehouseId: 'warehouse-1', locationFromId: 'location-1', catalogVariantId: 'variant-1', quantity: '4' }),
    ]
    jest.mocked(findWithDecryption).mockImplementation(async (_em, entity) =>
      entity === InventoryMovement ? movements : [],
    )

    await expect(verifyBalances(makeEm(), scope)).resolves.toEqual([])
  })

  it('leaves a bucket without a balance row for manual review when repairing', async () => {
    const repaired = await repairBalanceDrift(makeEm(), scope, [makeDriftRow({ balanceId: null, storedOnHand: 0, expectedOnHand: 7 })])

    expect(repaired).toBe(0)
    expect(findOneWithDecryption).not.toHaveBeenCalled()
  })
})
