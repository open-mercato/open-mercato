import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import { UserRole } from '@open-mercato/core/modules/auth/data/entities'
import { AccessScopeGrant } from '../data/entities'
import { invalidateGrantCaches } from './grantAdministration'

export type OrphanGrantPruneInput = {
  tenantId: string | null
  userId?: string | null
  roleId?: string | null
}

async function softDelete(em: EntityManager, filter: FilterQuery<AccessScopeGrant>, now: Date): Promise<number> {
  return em.nativeUpdate(AccessScopeGrant, filter, { deletedAt: now, updatedAt: now })
}

export async function pruneOrphanGrants(em: EntityManager, input: OrphanGrantPruneInput): Promise<number> {
  const now = new Date()
  const tenantFilter = input.tenantId ? { tenantId: input.tenantId } : {}
  let pruned = 0
  if (input.userId) {
    pruned += await softDelete(em, { ...tenantFilter, subjectKind: 'user', subjectId: input.userId, deletedAt: null }, now)
  }
  if (input.roleId) {
    pruned += await softDelete(em, { ...tenantFilter, subjectKind: 'role', subjectId: input.roleId, deletedAt: null }, now)
  }
  if (!input.tenantId) return pruned
  const assignmentGrants = await em.find(
    AccessScopeGrant,
    { tenantId: input.tenantId, subjectKind: 'role_assignment', deletedAt: null },
    { fields: ['id', 'subjectId'] },
  )
  const assignmentIds = Array.from(new Set(assignmentGrants.map((grant) => grant.subjectId)))
  if (!assignmentIds.length) return pruned
  const liveLinks = await em.find(
    UserRole,
    { id: { $in: assignmentIds }, deletedAt: null } as FilterQuery<UserRole>,
    { fields: ['id'] },
  )
  const live = new Set(liveLinks.map((link) => String(link.id)))
  const orphanIds = assignmentIds.filter((id) => !live.has(id))
  if (!orphanIds.length) return pruned
  pruned += await softDelete(
    em,
    { tenantId: input.tenantId, subjectKind: 'role_assignment', subjectId: { $in: orphanIds }, deletedAt: null },
    now,
  )
  return pruned
}


export type SubjectDeletedPayload = {
  id?: unknown
  tenantId?: unknown
}

export type SubjectDeletedContext = {
  resolve: <T = unknown>(name: string) => T
}

function readId(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

export async function handleSubjectDeleted(
  kind: 'user' | 'role',
  payload: SubjectDeletedPayload | null | undefined,
  ctx: SubjectDeletedContext,
): Promise<number> {
  const subjectId = readId(payload?.id)
  if (!subjectId) return 0
  const tenantId = readId(payload?.tenantId)
  const em = ctx.resolve<EntityManager>('em').fork()
  const pruned = await pruneOrphanGrants(em, {
    tenantId,
    userId: kind === 'user' ? subjectId : null,
    roleId: kind === 'role' ? subjectId : null,
  })
  if (pruned > 0) {
    await invalidateGrantCaches(ctx, { tenantId, userId: kind === 'user' && !tenantId ? subjectId : null })
  }
  return pruned
}
