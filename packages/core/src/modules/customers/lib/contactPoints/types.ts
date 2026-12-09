import type {
  CustomerContactPointDeliveryStatus,
  CustomerContactPointNormalizationState,
  CustomerEntityKind,
} from '../../data/entities'
import type { ContactPointKind, ContactPointReconciliationState } from './constants'

export type ContactPointPlan = {
  op: 'create' | 'update' | 'delete'
  entityId: string
  kind: ContactPointKind
  targetId: string | null
  affected: Array<{ id: string; action: 'update' | 'delete' }>
  projection: { kind: ContactPointKind; before: string | null; after: string | null } | null
}

export type ReconciliationPlan = {
  op: 'reconcile'
  entityId: string
  actions: Array<{ kind: ContactPointKind; id: string | null; action: 'create' | 'update' | 'delete' }>
}

export type ContactPointTypeEntry = { label: string; color: string | null; icon: string | null }

export type ContactPointAuditSummary = {
  id: string
  kind: ContactPointKind
  type: string | null
  isPrimary: boolean
  normalizationState: CustomerContactPointNormalizationState
  deliveryStatus: CustomerContactPointDeliveryStatus
  deliveryStatusAt: string | null
  createdAt: string
  updatedAt: string
  deletedAt: string | null
}

export type ContactPointItem = ContactPointAuditSummary & {
  entityId: string
  typeEntry: ContactPointTypeEntry | null
  value: string
  normalizedValue: string | null
}
export type ChangedPoint = ContactPointItem & { change: 'created' | 'updated' | 'deleted' }
export type PrimaryEntry =
  | (ContactPointItem & { pending: false })
  | { id: null; kind: ContactPointKind; value: string; pending: true }

export type ContactPointSnapshot = Omit<ContactPointItem, 'typeEntry'> & {
  parentKind: CustomerEntityKind
  organizationId: string
  tenantId: string
  deliverySource: string | null
}

export type ContactPointRowChange = {
  before: ContactPointSnapshot | null
  after: ContactPointSnapshot | null
  change: ChangedPoint['change']
  purged?: boolean
}

export type ContactPointReconcileResult = {
  changedPoints: ChangedPoint[]
  entityUpdatedAt: string
  previousEntityUpdatedAt: string
  projection: Record<ContactPointKind, string | null>
  reconciliation: Record<ContactPointKind, ContactPointReconciliationState>
}
