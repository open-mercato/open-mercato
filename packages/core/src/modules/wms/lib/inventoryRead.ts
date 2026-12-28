import type { EntityManager } from '@mikro-orm/postgresql'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { InventoryBalance, InventoryReservation, Warehouse } from '../data/entities'
import { buildSqlInClause } from './sqlInClause'

type Scope = { organizationId: string; tenantId: string }
export type WarehouseInventoryBalance = Readonly<Pick<InventoryBalance,
  'catalogVariantId' | 'quantityOnHand' | 'quantityReserved' | 'quantityAllocated' | 'warehouse' | 'location'
> & Partial<Pick<InventoryBalance, 'lot'>>>
export type WarehouseInventoryReservation = Readonly<Pick<InventoryReservation,
  'id' | 'catalogVariantId' | 'quantity' | 'warehouse' | 'sourceId' | 'status' | 'metadata'
>>

export type InboundSummary = {
  openAsnCount: number
  nextExpectedAt: string | null
}

/**
 * @deprecated Use `ResponseEnricher.presenceGuard` instead. earliest-removal=0.14.0
 */
export async function hasAnyWmsInventoryData(
  em: EntityManager,
  scope: Scope,
): Promise<boolean> {
  if (!scope.organizationId || !scope.tenantId) return true
  const rows = await em.getConnection().execute<
    Array<{ has_data: boolean | string | number | null }>
  >(
    `select (
       exists (
         select 1 from wms_product_inventory_profiles
         where organization_id = ? and tenant_id = ? and deleted_at is null
         limit 1
       )
       or exists (
         select 1 from wms_inventory_balances
         where organization_id = ? and tenant_id = ? and deleted_at is null
         limit 1
       )
     ) as has_data`,
    [scope.organizationId, scope.tenantId, scope.organizationId, scope.tenantId],
  )
  const raw = rows[0]?.has_data
  if (typeof raw === 'boolean') return raw
  if (typeof raw === 'number') return raw !== 0
  if (typeof raw === 'string') {
    const normalized = raw.trim().toLowerCase()
    if (normalized === 'false' || normalized === 'f' || normalized === '0') return false
    if (normalized === 'true' || normalized === 't' || normalized === '1') return true
  }
  return true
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
    { populate: ['location', 'warehouse', 'lot'] },
    scope,
  )
}

export async function loadInventoryUnitsByVariant(
  em: EntityManager,
  variantIds: string[],
  scope: Scope,
): Promise<Map<string, string>> {
  if (variantIds.length === 0) return new Map()
  const variants = buildSqlInClause('variant.id', variantIds)
  const rows = await em.execute<Array<{ id: string; default_uom: string | null }>>(
    `select variant.id, coalesce(specific.default_uom, fallback.default_uom) as default_uom
     from catalog_product_variants variant
     left join wms_product_inventory_profiles specific
       on specific.tenant_id = variant.tenant_id and specific.organization_id = variant.organization_id
      and specific.catalog_variant_id = variant.id and specific.deleted_at is null
     left join wms_product_inventory_profiles fallback
       on fallback.tenant_id = variant.tenant_id and fallback.organization_id = variant.organization_id
      and fallback.catalog_product_id = variant.product_id and fallback.catalog_variant_id is null
      and fallback.deleted_at is null
     where variant.tenant_id = ? and variant.organization_id = ? and variant.deleted_at is null and ${variants.sql}`,
    [scope.tenantId, scope.organizationId, ...variants.params],
  )
  const units = new Map<string, string>()
  for (const row of rows) {
    if (row.default_uom) units.set(row.id, row.default_uom)
  }
  return units
}
