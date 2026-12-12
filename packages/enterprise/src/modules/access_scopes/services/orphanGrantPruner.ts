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

function readRelationId(value: unknown): string | null {
  if (typeof value === 'string') return value
  if (value && typeof value === 'object') {
    const id = (value as { id?: unknown }).id
    return typeof id === 'string' ? id : null
  }
  return null
}

function pairKey(userId: string, roleId: string): string {
  return `${userId}:${roleId}`
}

export async function pruneOrphanGrants(em: EntityManager, input: OrphanGrantPruneInput): Promise<number> {
  const now = new Date()
  const tenantFilter = input.tenantId ? { tenantId: input.tenantId } : {}
  let pruned = 0
  if (input.userId) {
    pruned += await softDelete(em, { ...tenantFilter, subjectKind: 'user', subjectId: input.userId, deletedAt: null }, now)
    pruned += await softDelete(em, { ...tenantFilter, subjectKind: 'role_assignment', subjectId: input.userId, deletedAt: null }, now)
  }
  if (input.roleId) {
    pruned += await softDelete(em, { ...tenantFilter, subjectKind: 'role', subjectId: input.roleId, deletedAt: null }, now)
    pruned += await softDelete(em, { ...tenantFilter, subjectKind: 'role_assignment', roleId: input.roleId, deletedAt: null }, now)
  }
  if (!input.tenantId) return pruned
  const assignmentGrants = await em.find(
    AccessScopeGrant,
    { tenantId: input.tenantId, subjectKind: 'role_assignment', deletedAt: null },
    { fields: ['id', 'subjectId', 'roleId'] },
  )
  if (!assignmentGrants.length) return pruned
  const userIds = Array.from(new Set(assignmentGrants.map((grant) => grant.subjectId)))
  const liveLinks = await em.find(
    UserRole,
    { user: { $in: userIds }, deletedAt: null, role: { tenantId: input.tenantId, deletedAt: null } } as FilterQuery<UserRole>,
    { fields: ['id', 'user', 'role'] },
  )
  const live = new Set<string>()
  for (const link of liveLinks) {
    const userId = readRelationId(link.user)
    const roleId = readRelationId(link.role)
    if (userId && roleId) live.add(pairKey(userId, roleId))
  }
  const orphanIds = assignmentGrants
    .filter((grant) => !grant.roleId || !live.has(pairKey(grant.subjectId, grant.roleId)))
    .map((grant) => grant.id)
  if (!orphanIds.length) return pruned
  pruned += await softDelete(
    em,
    { tenantId: input.tenantId, subjectKind: 'role_assignment', id: { $in: orphanIds }, deletedAt: null },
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
