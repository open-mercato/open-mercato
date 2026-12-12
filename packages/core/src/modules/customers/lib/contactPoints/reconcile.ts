import { randomUUID } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import { isEncryptedPayloadShape } from '@open-mercato/shared/lib/encryption/aes'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CustomerContactPoint, type CustomerEntity } from '../../data/entities'
import { buildContactPointIdentity, contactPointIdentityKey, projectionIdentityKey } from './canonical'
import { CONTACT_POINT_KINDS, type ContactPointKind, type ContactPointReconciliationState } from './constants'
import { contactPointUnreadable, reportContactPointUnreadable } from './errors'
import { planReconciliation } from './plan'
import { readProjection } from './projection'
import { applyTombstoneRetention } from './retention'
import { serializeContactPointItem } from './serialize'
import { snapshotContactPoint } from './snapshots'
import type { ContactPointRowChange, ContactPointTypeEntry, PrimaryEntry, ReconciliationPlan } from './types'
import { advanceParentVersion, nextVersion } from './versions'

type ReadNeed = 'identity' | 'full'
type ReadContext = Parameters<typeof reportContactPointUnreadable>[1]

export async function assertContactPointsReadable(
  rows: readonly CustomerContactPoint[], need: ReadNeed, context: ReadContext,
): Promise<void> {
  const unreadable = rows.find((row) =>
    isEncryptedPayloadShape(row.value) || isEncryptedPayloadShape(row.normalizedValue)
      || (need === 'full' && isEncryptedPayloadShape(row.deliverySource)),
  )
  if (!unreadable) return
  const error = await contactPointUnreadable()
  reportContactPointUnreadable(error, { ...context, contactPointId: unreadable.id })
  throw error
}

export async function assertContactProjectionReadable(parent: CustomerEntity, kind: ContactPointKind): Promise<void> {
  if (!isEncryptedPayloadShape(readProjection(parent, kind))) return
  const error = await contactPointUnreadable()
  reportContactPointUnreadable(error, { entityId: parent.id, tenantId: parent.tenantId, organizationId: parent.organizationId, kind })
  throw error
}

async function readRows(
  em: EntityManager, parent: CustomerEntity, kind: ContactPointKind,
  { includeDeleted, need = 'identity', ids }: { includeDeleted: boolean; need?: ReadNeed; ids?: readonly string[] },
): Promise<CustomerContactPoint[]> {
  const scope = { tenantId: parent.tenantId, organizationId: parent.organizationId }
  const context = { ...scope, kind, entityId: parent.id }
  const rows = await findWithDecryption(em, CustomerContactPoint, {
    ...scope, entity: parent.id, kind, ...(!includeDeleted && { deletedAt: null }),
    ...(ids && { id: { $in: [...ids] } }),
  }, {
    orderBy: { isPrimary: 'desc', createdAt: 'asc', id: 'asc' }, refresh: true,
    ...(need === 'identity' && { exclude: ['deliverySource'] }),
  }, scope)
  await assertContactPointsReadable(rows, need, context)
  return rows
}

export function loadKindRows(
  em: EntityManager, parent: CustomerEntity, kind: ContactPointKind,
  options: { includeDeleted: boolean; need?: ReadNeed },
): Promise<CustomerContactPoint[]> {
  return readRows(em, parent, kind, options)
}

export function loadLiveContactPoints(
  em: EntityManager, parent: CustomerEntity, kind: ContactPointKind, need: ReadNeed = 'identity',
): Promise<CustomerContactPoint[]> {
  return loadKindRows(em, parent, kind, { includeDeleted: false, need })
}

export function loadContactPointSnapshotsForWrite(
  em: EntityManager, parent: CustomerEntity, kind: ContactPointKind, ids: readonly string[],
): Promise<CustomerContactPoint[]> {
  if (!ids.length) return Promise.resolve([])
  return readRows(em, parent, kind, { includeDeleted: true, need: 'full', ids })
}

export function isKindReconciled(parent: CustomerEntity, kind: ContactPointKind, primary: CustomerContactPoint | null): boolean {
  const stored = primary ? contactPointIdentityKey(primary) : null
  return stored === projectionIdentityKey(kind, readProjection(parent, kind))
}

export function describeContactPointState(
  parent: CustomerEntity, kind: ContactPointKind, primary: CustomerContactPoint | null,
  typeEntry: ContactPointTypeEntry | null = null,
): { reconciliation: ContactPointReconciliationState; primary: PrimaryEntry | null } {
  if (isKindReconciled(parent, kind, primary)) {
    return { reconciliation: 'reconciled', primary: primary && { ...serializeContactPointItem(primary, { typeEntry }), pending: false } }
  }
  const value = readProjection(parent, kind)
  return {
    reconciliation: 'required',
    primary: value !== null && projectionIdentityKey(kind, value) !== null ? { id: null, kind, pending: true, value } : null,
  }
}

type KindReconciliation = { changes: ContactPointRowChange[]; actions: ReconciliationPlan['actions'] }

export async function reconcileKind(
  em: EntityManager, parent: CustomerEntity, kind: ContactPointKind,
): Promise<ContactPointRowChange[]> {
  return (await applyKindReconciliation(em, parent, kind)).changes
}

async function applyKindReconciliation(
  em: EntityManager, parent: CustomerEntity, kind: ContactPointKind,
): Promise<KindReconciliation> {
  await assertContactProjectionReadable(parent, kind)
  const rows = await loadLiveContactPoints(em, parent, kind)
  const { actions } = planReconciliation({ parent, rows }, [kind])
  if (!actions.length) return { changes: [], actions }
  const ids = actions.flatMap(({ id }) => id === null ? [] : [id])
  const changedRows = await loadContactPointSnapshotsForWrite(em, parent, kind, ids)
  const projection = readProjection(parent, kind)
  const identity = projection === null ? null : buildContactPointIdentity({ kind, value: projection, allowLegacyUnparsed: true })
  const promoted = changedRows.find((row) => !row.isPrimary)
  const changes: ContactPointRowChange[] = []
  for (const action of actions) {
    if (action.action === 'create') {
      if (!identity) throw new Error('[internal] Missing primary contact point identity')
      const now = nextVersion(null)
      const row = em.create(CustomerContactPoint, {
        ...identity, id: randomUUID(), entity: parent, tenantId: parent.tenantId, organizationId: parent.organizationId,
        kind, isPrimary: true, deliveryStatus: 'unknown', deliveryStatusAt: null, deliverySource: null,
        type: null, deletedAt: null, createdAt: now, updatedAt: now,
      })
      const after = snapshotContactPoint(row, parent.kind)
      await em.flush()
      changes.push({ before: null, after, change: 'created' })
      continue
    }
    const row = changedRows.find((candidate) => candidate.id === action.id)
    if (!row) throw new Error('[internal] Locked contact point disappeared')
    const before = snapshotContactPoint(row, parent.kind)
    row.updatedAt = nextVersion(row.updatedAt)
    if (action.action === 'delete') {
      row.deletedAt = row.updatedAt
    } else if (promoted) {
      row.isPrimary = row.id === promoted.id
    } else {
      if (!identity) throw new Error('[internal] Missing replacement contact point identity')
      Object.assign(row, identity, { deliveryStatus: 'unknown', deliveryStatusAt: null, deliverySource: null })
    }
    const after = snapshotContactPoint(row, parent.kind)
    await em.flush()
    if (action.action === 'delete') {
      const purged = await applyTombstoneRetention(em, parent, kind)
      changes.push({ before, after, change: 'deleted', ...(purged.includes(row.id) && { purged: true }) })
    } else {
      changes.push({ before, after, change: 'updated' })
    }
  }
  return { changes, actions }
}

/** Caller holds the parent write lock and emits the parent's update side effects after commit when rows changed. */
export async function ensureContactProjectionMaterialized(
  em: EntityManager, parent: CustomerEntity, kinds: readonly ContactPointKind[],
  { parentVersion = 'advance' }: { parentVersion?: 'advance' | 'caller' } = {},
): Promise<ContactPointRowChange[]> {
  return (await materializeContactProjection(em, parent, kinds, { parentVersion })).changes
}

export async function materializeContactProjection(
  em: EntityManager, parent: CustomerEntity, kinds: readonly ContactPointKind[],
  { parentVersion = 'advance' }: { parentVersion?: 'advance' | 'caller' } = {},
): Promise<{ changes: ContactPointRowChange[]; plan: ReconciliationPlan }> {
  const lockedVersion = parent.updatedAt
  const changes: ContactPointRowChange[] = []
  const actions: ReconciliationPlan['actions'] = []
  for (const kind of CONTACT_POINT_KINDS.filter((kind) => kinds.includes(kind))) {
    const applied = await applyKindReconciliation(em, parent, kind)
    changes.push(...applied.changes)
    actions.push(...applied.actions)
  }
  if (changes.length && parentVersion === 'advance') await advanceParentVersion(em, parent, lockedVersion)
  return { changes, plan: { op: 'reconcile', entityId: parent.id, actions } }
}
