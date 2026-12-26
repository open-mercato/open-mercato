import type { EntityManager } from '@mikro-orm/postgresql'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import type { CommandRuntimeContext, CommandUndoLogEntry } from '@open-mercato/shared/lib/commands'
import { extractUndoPayload, type UndoDateRevivalOptions } from '@open-mercato/shared/lib/commands/undo'
import { getUniqueViolationConstraint } from '@open-mercato/shared/lib/db/pg-errors'
import { CustomerContactPoint, CustomerEntity } from '../../data/entities'
import { assertContactPointOrganizationScope, parentKindFeatures } from './access'
import type { ParentContactLog } from './bridge'
import type { ContactPointGuards } from './cascadeGuards'
import { CONTACT_POINT_KINDS } from './constants'
import {
  contactPointNotFound, contactPointPrimaryInvariant, contactPointReplayConflict,
  contactPointVersionConflict, reportContactPointAuthorizationFailure, reportContactPointPrimaryInvariant,
} from './errors'
import { readProjection } from './projection'
import { assertContactProjectionReadable, loadKindRows } from './reconcile'
import { contentEqualsSnapshot, restoreContactPoint, snapshotContactPoint } from './snapshots'
import type { ContactPointRowChange, ContactPointSnapshot } from './types'

type ParentIdentity = Pick<CustomerEntity, 'id' | 'kind' | 'tenantId' | 'organizationId'>

type ParentRestorePayload = { before?: unknown; after?: unknown; contactPoints?: ParentContactLog }

function restoreRows(contacts: ParentContactLog | undefined, field: 'before' | 'after') {
  if (!contacts) return undefined
  if (field === 'before' && 'rows' in contacts) return contacts.rows
  if (field === 'after' && 'created' in contacts) return contacts.created
  return undefined
}

export function encodeParentRestore<Payload extends ParentRestorePayload>(undo: Payload) {
  const field = undo.before ? 'before' : 'after'
  const rows = restoreRows(undo.contactPoints, field)
  if (!rows?.length) return undo
  return { ...undo, [field]: { contactPointsVersion: 1, count: rows.length, snapshot: undo[field] } }
}

export async function readParentRestore<Payload extends ParentRestorePayload>(
  logEntry: CommandUndoLogEntry, options?: UndoDateRevivalOptions,
): Promise<Payload | null> {
  const undo = extractUndoPayload<ParentRestorePayload>(logEntry)
  if (!undo) return null
  const field = undo.before ? 'before' : 'after'
  const stored = undo[field]
  if (!stored || typeof stored !== 'object' || !('contactPointsVersion' in stored)) {
    return extractUndoPayload<Payload>(logEntry, options)
  }
  const rows = restoreRows(undo.contactPoints, field)
  if (stored.contactPointsVersion !== 1 || !('snapshot' in stored) || !stored.snapshot ||
      !('count' in stored) || !Array.isArray(rows) || !rows.length || rows.length !== stored.count) {
    throw await contactPointReplayConflict()
  }
  return extractUndoPayload<Payload>({ commandPayload: { undo: { ...undo, [field]: stored.snapshot } } }, options)
}

function belongsToParent(row: ContactPointSnapshot, parent: ParentIdentity) {
  return row.entityId === parent.id && row.parentKind === parent.kind
    && row.tenantId === parent.tenantId && row.organizationId === parent.organizationId
}

export async function snapshotParentContactPoints(em: EntityManager, parent: CustomerEntity): Promise<ContactPointSnapshot[]> {
  const snapshots: ContactPointSnapshot[] = []
  for (const kind of CONTACT_POINT_KINDS) {
    const rows = await loadKindRows(em, parent, kind, { includeDeleted: true, need: 'full' })
    snapshots.push(...rows.map(row => snapshotContactPoint(row, parent.kind)))
  }
  return snapshots
}

export async function removeParentContactPoints(
  em: EntityManager, parent: ParentIdentity, rows: readonly ContactPointSnapshot[], guards: ContactPointGuards,
): Promise<ContactPointRowChange[]> {
  if (!rows.length) return []
  if (!rows.every(row => belongsToParent(row, parent))) throw await contactPointNotFound()
  for (const row of rows) await guards.child({ operation: 'delete', id: row.id })
  const deleted = await em.nativeDelete(CustomerContactPoint, {
    entity: parent.id, tenantId: parent.tenantId, organizationId: parent.organizationId, id: { $in: rows.map(row => row.id) },
  })
  if (deleted !== rows.length) throw await contactPointReplayConflict()
  return rows.map(before => ({ before, after: null, change: 'deleted' }))
}

export async function authorizeAbsentParentRestore(
  em: EntityManager, ctx: CommandRuntimeContext,
  target: Pick<ContactPointSnapshot, 'parentKind' | 'tenantId' | 'organizationId'> & { hasContactRows: boolean },
): Promise<void> {
  if (!target.hasContactRows) return
  await assertContactPointOrganizationScope(ctx, target)
  if (!ctx.auth && ctx.systemActor === true) return
  if (!ctx.auth?.sub) throw await contactPointNotFound()
  const { view, manage } = parentKindFeatures(target.parentKind)
  try {
    const rbac = ctx.container.resolve<RbacService>('rbacService', { allowUnregistered: true })
    if (await rbac?.userHasAllFeaturesWithEntityManager(em, ctx.auth.sub, [view, manage], {
      tenantId: target.tenantId, organizationId: target.organizationId,
    })) return
  } catch (error) {
    reportContactPointAuthorizationFailure(error, { tenantId: target.tenantId, organizationId: target.organizationId })
    throw await contactPointNotFound()
  }
  throw await contactPointNotFound()
}

export async function assertParentRestorable(
  existing: Pick<CustomerEntity, 'deletedAt'> | null, snapshots: readonly ContactPointSnapshot[],
): Promise<void> {
  if (existing && !existing.deletedAt && snapshots.length) throw await contactPointReplayConflict()
}

export async function rethrowParentContactRestoreError(error: unknown, snapshots: readonly ContactPointSnapshot[]): Promise<never> {
  const constraint = getUniqueViolationConstraint(error)
  if (constraint === 'customer_entities_pkey' || constraint === 'customer_contact_points_pkey') {
    throw await contactPointReplayConflict()
  }
  if (constraint === 'customer_contact_points_primary_uniq' && snapshots.length) {
    const { entityId, tenantId, organizationId } = snapshots[0]
    reportContactPointPrimaryInvariant(error, { entityId, tenantId, organizationId })
    throw await contactPointPrimaryInvariant()
  }
  throw error
}

export async function restoreAbsentParentContactPoints(
  em: EntityManager, snapshots: readonly ContactPointSnapshot[], expectedParent: ParentIdentity | undefined, guards: ContactPointGuards,
): Promise<ContactPointRowChange[]> {
  const first = snapshots[0]
  const parent = expectedParent ?? (first
    ? { id: first.entityId, kind: first.parentKind, tenantId: first.tenantId, organizationId: first.organizationId }
    : null)
  if (!parent) return []
  if (!snapshots.every(row => belongsToParent(row, parent))) throw await contactPointNotFound()
  const existing = await em.count(CustomerContactPoint, {
    entity: parent.id, tenantId: parent.tenantId, organizationId: parent.organizationId,
  })
  if (existing > 0) throw await contactPointReplayConflict()
  if (!snapshots.length) return []
  for (const snapshot of snapshots) await guards.restore(snapshot.id, snapshot, false)
  try {
    for (const snapshot of snapshots) {
      const row = new CustomerContactPoint()
      row.entity = em.getReference(CustomerEntity, snapshot.entityId)
      restoreContactPoint(row, snapshot, { exact: true })
      em.persist(row)
    }
    await em.flush()
  } catch (error) {
    return rethrowParentContactRestoreError(error, snapshots)
  }
  return snapshots.map(after => ({ before: null, after, change: after.deletedAt ? 'deleted' : 'created' }))
}

async function matchLoggedContactRows(em: EntityManager, parent: CustomerEntity, snapshots: readonly ContactPointSnapshot[]) {
  const rows = await snapshotParentContactPoints(em, parent)
  if (rows.length !== snapshots.length) throw await contactPointReplayConflict()
  const loggedById = new Map(snapshots.map(row => [row.id, row]))
  const matches: Array<{ current: ContactPointSnapshot; expected: ContactPointSnapshot }> = []
  for (const current of rows) {
    const expected = loggedById.get(current.id)
    if (!expected || !belongsToParent(expected, parent)) throw await contactPointReplayConflict()
    matches.push({ current, expected })
  }
  return matches
}

export async function assertCreateUndoSafe(
  em: EntityManager, parent: CustomerEntity, createdSnapshots: readonly ContactPointSnapshot[],
): Promise<void> {
  const matches = await matchLoggedContactRows(em, parent, createdSnapshots)
  for (const { current, expected } of matches) {
    if (current.updatedAt !== expected.updatedAt) throw contactPointVersionConflict(current.updatedAt, expected.updatedAt)
    if (current.deletedAt !== expected.deletedAt) throw await contactPointReplayConflict()
  }
}

export async function assertDeleteRedoSafe(
  em: EntityManager, parent: CustomerEntity,
  expected: { rows: readonly ContactPointSnapshot[]; projection: { email: string | null; phone: string | null } },
): Promise<ContactPointSnapshot[]> {
  const matches = await matchLoggedContactRows(em, parent, expected.rows)
  for (const kind of ['email', 'phone'] as const) {
    await assertContactProjectionReadable(parent, kind)
    if (readProjection(parent, kind) !== expected.projection[kind]) throw await contactPointReplayConflict()
  }
  if (matches.some(({ current, expected: logged }) => !contentEqualsSnapshot(current, logged))) throw await contactPointReplayConflict()
  return matches.map(({ current }) => current)
}
