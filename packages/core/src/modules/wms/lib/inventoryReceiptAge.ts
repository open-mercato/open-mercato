import type { EntityManager } from '@mikro-orm/postgresql'
import { toDecimal } from '@open-mercato/shared/lib/decimal'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { Scope } from '../commands/shared'
import { InventoryMovement, type InventoryBalance } from '../data/entities'
import { buildBucketKey } from './inventoryPolicy'

function relationId(relation: { id: string } | string) {
  return typeof relation === 'string' ? relation : relation.id
}

function balanceKey(balance: InventoryBalance) {
  return buildBucketKey({
    warehouseId: relationId(balance.warehouse),
    locationId: relationId(balance.location),
    catalogVariantId: balance.catalogVariantId,
    lotId: balance.lot ? relationId(balance.lot) : null,
    serialNumber: balance.serialNumber,
  })
}

export async function loadReceivedAtByBucket(
  em: EntityManager,
  balances: InventoryBalance[],
  scope: Scope,
  strategy: 'fifo' | 'lifo',
): Promise<Map<string, Date>> {
  const dates = new Map<string, Date>()
  const stocked = balances.filter((balance) => Number(balance.quantityOnHand) > 0)
  if (stocked.length === 0) return dates
  const warehouseId = relationId(stocked[0].warehouse)
  const catalogVariantId = stocked[0].catalogVariantId
  const locationIds = Array.from(new Set(stocked.map((balance) => relationId(balance.location))))
  const remaining = new Map(stocked.map((balance) => [balanceKey(balance), toDecimal(balance.quantityOnHand)]))
  const limit = 100
  for (let offset = 0; remaining.size > 0; offset += limit) {
    const receipts = await findWithDecryption(em, InventoryMovement, {
      ...scope,
      warehouse: warehouseId,
      catalogVariantId,
      locationTo: { $in: locationIds },
      quantity: { $gt: '0' },
      deletedAt: null,
    }, { orderBy: { createdAt: 'desc', id: 'desc' }, limit, offset }, scope)
    for (const receipt of receipts) {
      if (!receipt.locationTo) continue
      const key = buildBucketKey({
        warehouseId,
        locationId: relationId(receipt.locationTo),
        catalogVariantId,
        lotId: receipt.lot ? relationId(receipt.lot) : null,
        serialNumber: receipt.serialNumber,
      })
      const outstanding = remaining.get(key)
      if (!outstanding) continue
      const current = dates.get(key)
      if (!current || (strategy === 'fifo' ? receipt.receivedAt < current : receipt.receivedAt > current)) {
        dates.set(key, receipt.receivedAt)
      }
      const uncovered = outstanding.minus(receipt.quantity)
      if (uncovered.lte(0)) remaining.delete(key)
      else remaining.set(key, uncovered)
    }
    if (receipts.length < limit) break
  }
  return dates
}

export async function resolveReceivedAtForBalance(
  em: EntityManager,
  balance: InventoryBalance,
  scope: Scope,
  fallback: Date,
): Promise<Date> {
  const dates = await loadReceivedAtByBucket(em, [balance], scope, 'fifo')
  return dates.get(balanceKey(balance)) ?? fallback
}
