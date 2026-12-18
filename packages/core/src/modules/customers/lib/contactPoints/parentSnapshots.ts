import type { EntityManager } from '@mikro-orm/postgresql'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { getUniqueViolationConstraint } from '@open-mercato/shared/lib/db/pg-errors'
import { CustomerContactPoint, CustomerEntity } from '../../data/entities'
import { assertContactPointOrganizationScope, parentKindFeatures } from './access'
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
  em: EntityManager, parent: ParentIdentity, rows: readonly ContactPointSnapshot[],
): Promise<ContactPointRowChange[]> {
  if (!rows.length) return []
  if (!rows.every(row => belongsToParent(row, parent))) throw await contactPointNotFound()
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
  em: EntityManager, snapshots: readonly ContactPointSnapshot[], expectedParent?: ParentIdentity,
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
