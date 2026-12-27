import type { EntityManager } from '@mikro-orm/postgresql'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { buildSqlInClause } from './sqlInClause'

type Scope = { organizationId: string; tenantId: string }

type InventoryTrackingProfile = {
  trackLot?: boolean | null
  trackSerial?: boolean | null
} | null

type InventoryTrackingInput = {
  lotId?: string | null
  serialNumber?: string | null
}

export function resolveInventoryTrackingError(
  profile: InventoryTrackingProfile,
  input: InventoryTrackingInput,
): 'lot_required' | 'serial_required' | null {
  if (profile?.trackLot && !input.lotId?.trim()) return 'lot_required'
  if (profile?.trackSerial && !input.serialNumber?.trim()) return 'serial_required'
  return null
}

export function enforceInventoryTrackingRequirements(
  profile: InventoryTrackingProfile,
  input: InventoryTrackingInput,
): void {
  const error = resolveInventoryTrackingError(profile, input)
  if (error) throw new CrudHttpError(422, { error })
}

export function assertSerialUnitQuantity(quantity: number): void {
  if (quantity !== 1) throw new CrudHttpError(422, { error: 'invalid_serial_quantity' })
}

export function isValidSerialStockChange(delta: number, currentOnHand: number): boolean {
  if (delta >= 0) return delta === 0 || delta === 1
  const remaining = Number((currentOnHand + delta).toFixed(4))
  return remaining <= 0 || Number.isInteger(remaining)
}

export async function lockInventorySerials(
  em: EntityManager,
  scope: Scope,
  catalogVariantId: string,
  serialNumbers: string[],
): Promise<void> {
  if (serialNumbers.length === 0) return
  const prefix = ['wms:active-serial', scope.organizationId, scope.tenantId, catalogVariantId].join(':').toLowerCase()
  const lockKeys = [...serialNumbers]
    .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
    .map((serialNumber) => `${prefix}:${serialNumber}`)
  const lockRows = lockKeys.map(() => '(?)').join(', ')
  await em.execute(
    `select pg_advisory_xact_lock(hashtextextended(lock_key, 0))
     from (values ${lockRows}) as lock_keys(lock_key)
     order by lock_key`,
    lockKeys,
  )
}

export async function assertNoActiveSerialBalance(
  em: EntityManager,
  scope: Scope,
  catalogVariantId: string,
  serialNumbers: string[],
): Promise<void> {
  if (serialNumbers.length === 0) return
  const serials = buildSqlInClause('serial_number', [...serialNumbers].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0)))
  const rows = await em.execute<Array<{ id: string }>>(
    `select id
     from wms_inventory_balances
     where organization_id = ?
       and tenant_id = ?
       and catalog_variant_id = ?
       and deleted_at is null
       and quantity_on_hand > 0
       and ${serials.sql}
     limit 1
     for update`,
    [scope.organizationId, scope.tenantId, catalogVariantId, ...serials.params],
  )
  if (rows.length > 0) {
    throw new CrudHttpError(422, { error: 'duplicate_serial' })
  }
}
