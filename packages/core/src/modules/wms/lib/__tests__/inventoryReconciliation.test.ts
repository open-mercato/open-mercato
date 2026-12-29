/** @jest-environment node */

import type { EntityManager } from '@mikro-orm/postgresql'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { recomputeBalanceFromMovements, verifyBalances, verifyBalancesDetailed, type BalanceDriftRow } from '../inventoryReconciliation'
import type { InventoryMovement } from '../../data/entities'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/encryption/find'),
  findWithDecryption: jest.fn(),
}))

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
    jest.mocked(findWithDecryption).mockReset()
  })

  it('keeps missing balance diagnostics out of the existing verifier return contract', async () => {
    const em = { isInTransaction: () => true } as unknown as EntityManager
    const scope = { tenantId: 'tenant-1', organizationId: 'organization-1' }
    const receipt = makeMovement({
      warehouseId: 'warehouse-1',
      locationToId: 'location-1',
      catalogVariantId: 'variant-1',
      quantity: '3',
    })
    jest.mocked(findWithDecryption)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([receipt])
      .mockResolvedValueOnce([])

    const rows: BalanceDriftRow[] = await verifyBalances(em, scope)

    expect(rows).toEqual([])
  })

  it('exposes missing balance diagnostics through the additive detailed verifier', async () => {
    const em = { isInTransaction: () => true } as unknown as EntityManager
    const scope = { tenantId: 'tenant-1', organizationId: 'organization-1' }
    const receipt = makeMovement({
      warehouseId: 'warehouse-1',
      locationToId: 'location-1',
      catalogVariantId: 'variant-1',
      quantity: '3',
    })
    jest.mocked(findWithDecryption)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([receipt])
      .mockResolvedValueOnce([])

    await expect(verifyBalancesDetailed(em, scope)).resolves.toMatchObject([
      { balanceId: null, issue: 'missing_balance', expectedOnHand: 3 },
    ])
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
})
