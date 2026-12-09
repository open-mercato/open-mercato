import type { CustomerContactPoint, CustomerEntityKind } from '../../data/entities'
import type { ContactPointAuditSummary, ContactPointPlan, ContactPointSnapshot } from './types'
import { nextVersion } from './versions'

function iso(value: Date | string): string {
  return typeof value === 'string' ? value : value.toISOString()
}

export function auditContactPointSummary(row: CustomerContactPoint | ContactPointSnapshot): ContactPointAuditSummary {
  return {
    id: row.id,
    kind: row.kind,
    type: row.type ?? null,
    isPrimary: row.isPrimary,
    normalizationState: row.normalizationState,
    deliveryStatus: row.deliveryStatus,
    deliveryStatusAt: row.deliveryStatusAt ? iso(row.deliveryStatusAt) : null,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
    deletedAt: row.deletedAt ? iso(row.deletedAt) : null,
  }
}

export function snapshotContactPoint(row: CustomerContactPoint, parentKind: CustomerEntityKind): ContactPointSnapshot {
  return {
    ...auditContactPointSummary(row),
    entityId: row.entity.id,
    tenantId: row.tenantId,
    organizationId: row.organizationId,
    parentKind,
    value: row.value,
    normalizedValue: row.normalizedValue,
    deliverySource: row.deliverySource ?? null,
  }
}

export function restoreContactPoint(
  row: CustomerContactPoint, snapshot: ContactPointSnapshot,
  { exact = false, previous }: { exact?: boolean; previous?: Date | null } = {},
): void {
  if (row.entity.id !== snapshot.entityId) throw new Error('[internal] Contact point snapshot belongs to another parent')
  row.id = snapshot.id
  row.organizationId = snapshot.organizationId
  row.tenantId = snapshot.tenantId
  row.kind = snapshot.kind
  row.type = snapshot.type
  row.value = snapshot.value
  row.normalizedValue = snapshot.normalizedValue
  row.normalizationState = snapshot.normalizationState
  row.isPrimary = snapshot.isPrimary
  row.deliveryStatus = snapshot.deliveryStatus
  row.deliverySource = snapshot.deliverySource
  row.deliveryStatusAt = snapshot.deliveryStatusAt ? new Date(snapshot.deliveryStatusAt) : null
  row.createdAt = new Date(snapshot.createdAt)
  row.updatedAt = exact ? new Date(snapshot.updatedAt) : nextVersion(previous ?? row.updatedAt ?? new Date(snapshot.updatedAt))
  row.deletedAt = snapshot.deletedAt ? new Date(snapshot.deletedAt) : null
}

export function contentEqualsSnapshot(row: CustomerContactPoint | ContactPointSnapshot, expected: ContactPointSnapshot): boolean {
  const snapshot = 'parentKind' in row ? row : snapshotContactPoint(row, expected.parentKind)
  const keys = Object.keys(expected) as Array<keyof ContactPointSnapshot>
  return keys.every((key) => key === 'updatedAt' || snapshot[key] === expected[key])
}

export function buildContactPointLogSnapshots(input: {
  before: readonly ContactPointSnapshot[]
  after: readonly ContactPointSnapshot[]
  projection?: ContactPointPlan['projection']
}) {
  const { projection } = input
  const snapshotBefore = { contactPoints: input.before.map(auditContactPointSummary) }
  const snapshotAfter = { contactPoints: input.after.map(auditContactPointSummary) }
  if (!projection || projection.before === projection.after) return { snapshotBefore, snapshotAfter }
  const field = projection.kind === 'email' ? 'primaryEmail' : 'primaryPhone'
  return {
    snapshotBefore: { ...snapshotBefore, [field]: projection.before },
    snapshotAfter: { ...snapshotAfter, [field]: projection.after },
  }
}
