const CANCELED_SHIPMENT_STATUSES = new Set(['canceled', 'cancelled'])
const UNDISPATCHED_SHIPMENT_STATUSES = new Set(['pending', 'packed'])

function normalizeShipmentStatus(status: unknown): string | null {
  if (typeof status !== 'string') return null
  const normalized = status.trim().toLowerCase()
  return normalized.length ? normalized : null
}

/**
 * Whether a shipment still reserves order-line quantity (remaining shippable
 * quantity and shipped-line edit freeze). Only canceled shipments release their
 * units; `pending`, `packed`, dispatched, `returned`, unset (`null`), and
 * custom statuses stay active.
 */
export function isActiveShipmentStatus(status: unknown): boolean {
  const normalized = normalizeShipmentStatus(status)
  return normalized === null || !CANCELED_SHIPMENT_STATUSES.has(normalized)
}

/**
 * Whether a shipment's units have left the warehouse and count toward
 * returnable and fulfilled quantities. Excludes `canceled`/`cancelled` and
 * undispatched (`pending`/`packed`) shipments while keeping `shipped`,
 * `in_transit`, `delivered`, `returned` (so line-level `returned_quantity` is
 * never double-subtracted), unset (`null` optional/legacy status), and custom
 * dictionary statuses.
 */
export function isDispatchedShipmentStatus(status: unknown): boolean {
  const normalized = normalizeShipmentStatus(status)
  if (normalized === null) return true
  return (
    !CANCELED_SHIPMENT_STATUSES.has(normalized) &&
    !UNDISPATCHED_SHIPMENT_STATUSES.has(normalized)
  )
}
