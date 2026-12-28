import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { UserRole } from '@open-mercato/core/modules/auth/data/entities'
import { AccessScopeGrant, AccessScopeReportingLine } from '../data/entities'
import { DEFAULT_REPORTING_DEPTH_CAP, DEFAULT_REPORTING_REACH_CAP } from '../lib/reportingHierarchy'
import { invalidateGrantCaches } from './grantAdministration'
import { applyReportingClosureChange, lockTenantReportingHierarchy } from './reportingLines'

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

export async function pruneOrphanReportingLines(
  em: EntityManager,
  input: { tenantId: string | null; userId: string },
): Promise<{ pruned: number; affectedByTenant: Map<string, Set<string>> }> {
  const affectedByTenant = new Map<string, Set<string>>()
  const tenantFilter = input.tenantId ? { tenantId: input.tenantId } : {}
  const lines = await em.find(
    AccessScopeReportingLine,
    { ...tenantFilter, deletedAt: null, $or: [{ userId: input.userId }, { managerUserId: input.userId }] } as FilterQuery<AccessScopeReportingLine>,
  )
  if (!lines.length) return { pruned: 0, affectedByTenant }
  const byTenant = new Map<string, AccessScopeReportingLine[]>()
  for (const line of lines) {
    const bucket = byTenant.get(line.tenantId) ?? []
    bucket.push(line)
    byTenant.set(line.tenantId, bucket)
  }
  const caps = { depth: DEFAULT_REPORTING_DEPTH_CAP, reach: DEFAULT_REPORTING_REACH_CAP }
  let pruned = 0
  for (const [tenantId, tenantLines] of byTenant) {
    const affected = affectedByTenant.get(tenantId) ?? new Set<string>()
    affectedByTenant.set(tenantId, affected)
    await withAtomicFlush(em, [
      async () => {
        await lockTenantReportingHierarchy(em, tenantId)
        for (const line of tenantLines) {
          const change = await applyReportingClosureChange(em, {
            tenantId,
            userId: line.userId,
            managerUserId: null,
            caps,
          })
          for (const ancestorId of change.affectedAncestorIds) affected.add(ancestorId)
          line.deletedAt = new Date()
          pruned += 1
        }
      },
    ], { transaction: true, label: 'access_scopes.reporting_lines.prune_deleted_user' })
  }
  return { pruned, affectedByTenant }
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
  if (kind === 'user') {
    const reporting = await pruneOrphanReportingLines(em, { tenantId, userId: subjectId })
    for (const [reportingTenantId, ancestorIds] of reporting.affectedByTenant) {
      for (const ancestorId of ancestorIds) {
        await invalidateGrantCaches(ctx, { tenantId: reportingTenantId, userId: ancestorId })
      }
    }
    return pruned + reporting.pruned
  }
  return pruned
}
