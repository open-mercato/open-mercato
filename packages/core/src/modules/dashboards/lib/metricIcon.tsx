import * as React from 'react'
import { Banknote, Clock, FileText, Handshake, Hash, ListOrdered, Package, ShoppingCart, Users, type LucideIcon } from 'lucide-react'

const ENTITY_ICON: Record<string, LucideIcon> = {
  'sales:orders': ShoppingCart,
  'sales:quotes': FileText,
  'sales:order_lines': ListOrdered,
  'customers:deals': Handshake,
  'customers:entities': Users,
  'catalog:products': Package,
  'staff:staff_time_entries': Clock,
}

const MONEY_FIELD = /amount|price|total|value/i

/** Icon for a metric tile: money for sums and averages of amounts, otherwise the icon of the records being counted. */
export function resolveMetricIcon(entityType: string | null | undefined, metricField?: string | null, aggregate?: string | null): LucideIcon {
  if (metricField && aggregate !== 'count' && MONEY_FIELD.test(metricField)) return Banknote
  return (entityType ? ENTITY_ICON[entityType] : undefined) ?? Hash
}

export function MetricIcon({ entityType, metricField, aggregate }: { entityType?: string | null; metricField?: string | null; aggregate?: string | null }) {
  const Icon = resolveMetricIcon(entityType, metricField, aggregate)
  return <Icon aria-hidden="true" />
}
