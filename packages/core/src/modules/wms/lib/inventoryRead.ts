import type { EntityManager } from '@mikro-orm/postgresql'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { InventoryBalance, InventoryReservation, Warehouse } from '../data/entities'

type Scope = { organizationId: string; tenantId: string }
export type WarehouseInventoryBalance = Readonly<Pick<InventoryBalance,
  'catalogVariantId' | 'quantityOnHand' | 'quantityReserved' | 'quantityAllocated' | 'warehouse' | 'location' | 'lot'
>>
export type WarehouseInventoryReservation = Readonly<Pick<InventoryReservation,
  'id' | 'catalogVariantId' | 'quantity' | 'warehouse' | 'sourceId' | 'status' | 'metadata'
>>

export type InboundSummary = {
  openAsnCount: number
  nextExpectedAt: string | null
}

export async function loadInboundSummary(em: EntityManager, scope: Scope): Promise<InboundSummary> {
  // Aggregate only — never load all open ASN rows (backlog can blow the enricher timeout).
  const rows = await em.getConnection().execute<
    Array<{ open_asn_count: string | number; next_expected_at: Date | string | null }>
  >(
    `select count(*)::int as open_asn_count,
            min(expected_at) as next_expected_at
     from wms_asns
     where organization_id = ?
       and tenant_id = ?
       and deleted_at is null
       and status in ('draft', 'in_transit')`,
    [scope.organizationId, scope.tenantId],
  )
  const row = rows[0]
  const openAsnCount = Number(row?.open_asn_count ?? 0)
  const nextExpected = row?.next_expected_at
  return {
    openAsnCount: Number.isFinite(openAsnCount) ? openAsnCount : 0,
    nextExpectedAt: nextExpected
      ? (nextExpected instanceof Date ? nextExpected : new Date(nextExpected)).toISOString()
      : null,
  }
}

export async function loadWarehousesByIds(
  em: EntityManager,
  warehouseIds: string[],
  scope: Scope,
): Promise<ReadonlyArray<Pick<Warehouse, 'id' | 'name'>>> {
  if (warehouseIds.length === 0) return []
  return findWithDecryption(
    em,
    Warehouse,
    {
      id: { $in: warehouseIds },
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
    },
    undefined,
    scope,
  )
}

export async function loadInventoryReservations(
  em: EntityManager,
  sourceType: InventoryReservation['sourceType'],
  sourceIds: string | string[],
  scope: Scope,
  status?: InventoryReservation['status'],
): Promise<WarehouseInventoryReservation[]> {
  if (sourceIds.length === 0) return []
  return findWithDecryption(
    em,
    InventoryReservation,
    {
      sourceType,
      sourceId: typeof sourceIds === 'string' ? sourceIds : { $in: sourceIds },
      ...(status ? { status } : {}),
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
    },
    { orderBy: { createdAt: 'asc' } },
    scope,
  )
}

export async function loadInventoryBalances(
  em: EntityManager,
  variantIds: string[],
  scope: Scope,
): Promise<WarehouseInventoryBalance[]> {
  if (variantIds.length === 0) return []
  return findWithDecryption(
    em,
    InventoryBalance,
    {
      catalogVariantId: { $in: variantIds },
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
    },
    // Populate location and lot so Available can exclude staging/dock and ineligible lots.
    { populate: ['location', 'lot'] },
    scope,
  )
}
