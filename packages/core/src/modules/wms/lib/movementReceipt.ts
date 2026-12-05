import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { InventoryBalance, InventoryMovement } from '../data/entities'

type Scope = { tenantId: string; organizationId: string }

export async function resolveReceivedAtForBalance(
  em: EntityManager,
  balance: InventoryBalance | null,
  scope: Scope,
  fallback: Date,
): Promise<Date> {
  if (!balance) return fallback
  const warehouseId = typeof balance.warehouse === 'string' ? balance.warehouse : balance.warehouse?.id
  const locationId = typeof balance.location === 'string' ? balance.location : balance.location?.id
  if (!warehouseId || !locationId) return fallback
  const lotIdRaw = balance.lot ?? null
  const lotId = typeof lotIdRaw === 'string' ? lotIdRaw : lotIdRaw?.id ?? null
  const movement = await findOneWithDecryption(
    em,
    InventoryMovement,
    {
      warehouse: warehouseId,
      catalogVariantId: balance.catalogVariantId,
      lot: lotId,
      serialNumber: balance.serialNumber ?? null,
      deletedAt: null,
      $or: [
        { locationFrom: locationId },
        { locationTo: locationId },
      ],
    },
    { orderBy: { receivedAt: 'asc' } },
    scope,
  )
  return movement?.receivedAt ?? fallback
}
