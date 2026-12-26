import type { EntityManager } from '@mikro-orm/postgresql'
import { canonicalizeUnitCode } from '@open-mercato/shared/lib/units/unitCodes'
import { loadInventoryUnitsByVariant, type WarehouseInventoryReservation } from '@open-mercato/core/modules/wms/lib/inventoryRead'

export type SalesOrderLineRow = {
  id?: string
  order_id?: string | null
  kind?: string | null
  product_variant_id?: string | null
  quantity?: string | number | null
  quantity_unit?: string | null
  normalized_quantity?: string | number | null
  normalized_unit?: string | null
  line_number?: number | null
}

export const demandFields = ['kind', 'product_variant_id', 'quantity', 'quantity_unit', 'normalized_quantity', 'normalized_unit']

export type OrderStockDemand = {
  requiredByVariant: Map<string, number>
  unresolvedUnitVariantIds: Set<string>
}

export type ReservationStatus = 'unreserved' | 'partially_reserved' | 'fully_reserved'

function stockUnit(value: string | null | undefined): string | null {
  const unit = canonicalizeUnitCode(value)
  return unit === 'pcs' ? 'pc' : unit
}

export function loadOrderStockUnits(
  em: EntityManager,
  scope: { tenantId: string; organizationId: string },
  lines: SalesOrderLineRow[],
) {
  const variantIds = new Set<string>()
  for (const line of lines) {
    if (line.product_variant_id && (line.quantity_unit || line.normalized_unit)) variantIds.add(line.product_variant_id)
  }
  return loadInventoryUnitsByVariant(em, Array.from(variantIds), scope)
}

export function buildOrderStockDemand(lines: SalesOrderLineRow[], units: Map<string, string>): OrderStockDemand {
  const requiredByVariant = new Map<string, number>()
  const unresolvedUnitVariantIds = new Set<string>()
  for (const line of lines) {
    const variantId = line.product_variant_id
    if (!variantId || (line.kind && line.kind !== 'product') || unresolvedUnitVariantIds.has(variantId)) continue
    const entered = Number(line.quantity)
    if (!Number.isFinite(entered) || entered <= 0) continue
    const enteredUnit = stockUnit(line.quantity_unit)
    const normalizedUnit = stockUnit(line.normalized_unit)
    const unit = stockUnit(units.get(variantId)) ?? normalizedUnit ?? enteredUnit
    let quantity = entered
    if ((enteredUnit || normalizedUnit) && enteredUnit !== unit) {
      quantity = normalizedUnit === unit ? Number(line.normalized_quantity) : 0
    }
    if (!Number.isFinite(quantity) || quantity <= 0 || Number(quantity.toFixed(4)) !== quantity) {
      unresolvedUnitVariantIds.add(variantId)
      requiredByVariant.delete(variantId)
      continue
    }
    requiredByVariant.set(variantId, Number(((requiredByVariant.get(variantId) ?? 0) + quantity).toFixed(4)))
  }
  return { requiredByVariant, unresolvedUnitVariantIds }
}

export function buildReservedQuantityByVariant(reservations: WarehouseInventoryReservation[]): Map<string, number> {
  const quantities = new Map<string, number>()
  for (const reservation of reservations) {
    const { catalogVariantId, quantity } = reservation
    quantities.set(catalogVariantId, Number(((quantities.get(catalogVariantId) ?? 0) + Number(quantity)).toFixed(4)))
  }
  return quantities
}

export function resolveReservationStatus(demand: OrderStockDemand, reservedByVariant: Map<string, number>): ReservationStatus {
  let hasCoverage = false
  let complete = demand.unresolvedUnitVariantIds.size === 0
  for (const [variantId, required] of demand.requiredByVariant) {
    const reserved = reservedByVariant.get(variantId) ?? 0
    if (reserved > 0) hasCoverage = true
    if (reserved < required) complete = false
  }
  if (!hasCoverage) return 'unreserved'
  return complete ? 'fully_reserved' : 'partially_reserved'
}
