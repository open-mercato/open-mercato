import type { CustomerContactPoint } from '../../data/entities'
import { auditContactPointSummary } from './snapshots'
import type { ChangedPoint, ContactPointItem, ContactPointSnapshot, ContactPointTypeEntry } from './types'

export function serializeContactPointItem(
  row: CustomerContactPoint | ContactPointSnapshot,
  { typeEntry = null, isPrimaryOverride }: { typeEntry?: ContactPointTypeEntry | null; isPrimaryOverride?: boolean } = {},
): ContactPointItem {
  return {
    ...auditContactPointSummary(row),
    entityId: 'entityId' in row ? row.entityId : row.entity.id,
    typeEntry: typeEntry && { label: typeEntry.label, icon: typeEntry.icon ?? null, color: typeEntry.color ?? null },
    value: row.value,
    normalizedValue: row.normalizedValue,
    isPrimary: isPrimaryOverride ?? row.isPrimary,
  }
}

export function serializeChangedPoint(
  row: CustomerContactPoint | ContactPointSnapshot,
  change: ChangedPoint['change'],
  typeEntry: ContactPointTypeEntry | null = null,
): ChangedPoint {
  return { ...serializeContactPointItem(row, { typeEntry }), change }
}
