import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import type {
  CommandInterceptor,
  CommandInterceptorContext,
  CommandInterceptorUndoContext,
} from '@open-mercato/shared/lib/commands/command-interceptor'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { tryResolve, type SoftResolver } from '@open-mercato/shared/lib/di/tryResolve'
import { Role, User, UserRole } from '@open-mercato/core/modules/auth/data/entities'
import { AccessScopeGrant, AccessScopeReportingLine } from '../data/entities'
import { invalidateHierarchyCrudCaches } from '../lib/crudCacheResources'
import { invalidateGrantCaches } from './grantAdministration'
import {
  applyReportingClosureChange,
  lockTenantReportingHierarchy,
  readReportingCaps,
  type ReportingCapsConfigService,
} from './reportingLines'

export const USER_DELETE_GRANT_IDS_LOG_KEY = 'accessScopeUserGrantIds'
export const USER_DELETE_REPORTING_LINE_IDS_LOG_KEY = 'accessScopeUserReportingLineIds'
export const ROLE_DELETE_GRANT_IDS_LOG_KEY = 'accessScopeRoleGrantIds'

const ORPHAN_IN_CHUNK_SIZE = 500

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
    // Guard against a persistent-queue race where `auth.users.delete` was already undone
    // and the User row recreated before this `auth.user.deleted` event ran.
    const liveUser = typeof em.findOne === 'function'
      ? await em.findOne(User, { id: input.userId, ...tenantFilter, deletedAt: null } as FilterQuery<User>, { fields: ['id'] })
      : null
    if (!liveUser) {
      pruned += await softDelete(em, { ...tenantFilter, subjectKind: 'user', subjectId: input.userId, deletedAt: null }, now)
      pruned += await softDelete(em, { ...tenantFilter, subjectKind: 'role_assignment', subjectId: input.userId, deletedAt: null }, now)
    }
  }
  if (input.roleId) {
    // Guard against a persistent-queue race where `auth.roles.delete` was already undone
    // and the Role row recreated before this `auth.role.deleted` event ran.
    const liveRole = typeof em.findOne === 'function'
      ? await em.findOne(Role, { id: input.roleId, ...tenantFilter, deletedAt: null } as FilterQuery<Role>, { fields: ['id'] })
      : null
    if (!liveRole) {
      pruned += await softDelete(em, { ...tenantFilter, subjectKind: 'role', subjectId: input.roleId, deletedAt: null }, now)
      pruned += await softDelete(em, { ...tenantFilter, subjectKind: 'role_assignment', roleId: input.roleId, deletedAt: null }, now)
    }
  }
  if (!input.tenantId) return pruned
  if (typeof em.getConnection === 'function') {
    const updated = await em.getConnection().execute<Array<{ id: string }>>(
      `update "access_scope_grants" as g
       set "deleted_at" = ?, "updated_at" = ?
       where g."tenant_id" = ?
         and g."subject_kind" = 'role_assignment'
         and g."deleted_at" is null
         and (
           g."role_id" is null
           or not exists (
             select 1
             from "user_roles" ur
             inner join "roles" r on r."id" = ur."role_id"
             where ur."user_id" = g."subject_id"
               and ur."role_id" = g."role_id"
               and ur."deleted_at" is null
               and r."tenant_id" = g."tenant_id"
               and r."deleted_at" is null
           )
         )
       returning g."id"`,
      [now, now, input.tenantId],
    )
    pruned += Array.isArray(updated) ? updated.length : 0
    return pruned
  }
  const assignmentGrants = await em.find(
    AccessScopeGrant,
    { tenantId: input.tenantId, subjectKind: 'role_assignment', deletedAt: null },
    { fields: ['id', 'subjectId', 'roleId'] },
  )
  if (!assignmentGrants.length) return pruned
  const userIds = Array.from(new Set(assignmentGrants.map((grant) => grant.subjectId)))
  const live = new Set<string>()
  for (let offset = 0; offset < userIds.length; offset += ORPHAN_IN_CHUNK_SIZE) {
    const chunk = userIds.slice(offset, offset + ORPHAN_IN_CHUNK_SIZE)
    const liveLinks = await em.find(
      UserRole,
      { user: { $in: chunk }, deletedAt: null, role: { tenantId: input.tenantId, deletedAt: null } } as FilterQuery<UserRole>,
      { fields: ['id', 'user', 'role'] },
    )
    for (const link of liveLinks) {
      const userId = readRelationId(link.user)
      const roleId = readRelationId(link.role)
      if (userId && roleId) live.add(pairKey(userId, roleId))
    }
  }
  const orphanIds = assignmentGrants
    .filter((grant) => !grant.roleId || !live.has(pairKey(grant.subjectId, grant.roleId)))
    .map((grant) => grant.id)
  if (!orphanIds.length) return pruned
  for (let offset = 0; offset < orphanIds.length; offset += ORPHAN_IN_CHUNK_SIZE) {
    const chunk = orphanIds.slice(offset, offset + ORPHAN_IN_CHUNK_SIZE)
    pruned += await softDelete(
      em,
      { tenantId: input.tenantId, subjectKind: 'role_assignment', id: { $in: chunk }, deletedAt: null },
      now,
    )
  }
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

function resolveReportingConfig(container: SoftResolver): ReportingCapsConfigService | null {
  return tryResolve<ReportingCapsConfigService>(container, 'moduleConfigService') ?? null
}

export async function pruneOrphanReportingLines(
  em: EntityManager,
  input: { tenantId: string | null; userId: string },
  configService: ReportingCapsConfigService | null = null,
): Promise<{ pruned: number; affectedByTenant: Map<string, Set<string>> }> {
  const affectedByTenant = new Map<string, Set<string>>()
  const tenantIds: string[] = []
  if (input.tenantId) {
    tenantIds.push(input.tenantId)
  } else {
    const discovered = await em.find(
      AccessScopeReportingLine,
      { deletedAt: null, $or: [{ userId: input.userId }, { managerUserId: input.userId }] } as FilterQuery<AccessScopeReportingLine>,
      { fields: ['tenantId'] },
    )
    for (const line of discovered) {
      if (line.tenantId && !tenantIds.includes(line.tenantId)) tenantIds.push(line.tenantId)
    }
  }
  if (!tenantIds.length) return { pruned: 0, affectedByTenant }
  let pruned = 0
  for (const tenantId of tenantIds) {
    const caps = await readReportingCaps(configService, tenantId)
    const affected = new Set<string>()
    let tenantLines: AccessScopeReportingLine[] = []
    let skippedLiveUser = false
    await withAtomicFlush(em, [
      async () => {
        await lockTenantReportingHierarchy(em, tenantId)
        const liveUser = typeof em.findOne === 'function'
          ? await em.findOne(User, { id: input.userId, tenantId, deletedAt: null } as FilterQuery<User>, { fields: ['id'] })
          : null
        if (liveUser) {
          skippedLiveUser = true
          return
        }
        tenantLines = await em.find(
          AccessScopeReportingLine,
          { tenantId, deletedAt: null, $or: [{ userId: input.userId }, { managerUserId: input.userId }] } as FilterQuery<AccessScopeReportingLine>,
          { refresh: true },
        )
        for (const line of tenantLines) {
          const change = await applyReportingClosureChange(em, {
            tenantId,
            userId: line.userId,
            managerUserId: null,
            caps,
          })
          for (const ancestorId of change.affectedAncestorIds) affected.add(ancestorId)
        }
      },
      async () => {
        if (skippedLiveUser || tenantLines.length === 0) return
        const deletedAt = new Date()
        for (const line of tenantLines) {
          line.deletedAt = deletedAt
          pruned += 1
        }
      },
    ], { transaction: true, label: 'access_scopes.reporting_lines.prune_deleted_user' })
    if (!skippedLiveUser && tenantLines.length > 0) affectedByTenant.set(tenantId, affected)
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
    const reporting = await pruneOrphanReportingLines(em, { tenantId, userId: subjectId }, resolveReportingConfig(ctx))
    for (const [reportingTenantId, ancestorIds] of reporting.affectedByTenant) {
      for (const ancestorId of ancestorIds) {
        await invalidateGrantCaches(ctx, { tenantId: reportingTenantId, userId: ancestorId })
      }
      await invalidateHierarchyCrudCaches(ctx, reportingTenantId)
    }
    return pruned + reporting.pruned
  }
  return pruned
}

function readRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

function readDeleteTargetId(input: unknown, logEntry?: unknown): string | null {
  const record = readRecord(input)
  const body = readRecord(record?.body)
  const query = readRecord(record?.query)
  const fromInput = readId(record?.id)
    ?? readId(record?.recordId)
    ?? readId(body?.id)
    ?? readId(query?.id)
  if (fromInput) return fromInput
  const log = readRecord(logEntry)
  return readId(log?.resourceId)
}

function readUndoTenantId(context: CommandInterceptorContext, logEntry?: unknown): string | null {
  const log = readRecord(logEntry)
  return readId(log?.tenantId) ?? readId(context.auth?.tenantId) ?? readId(context.organizationScope?.tenantId)
}

async function resolveSubjectDeleteTenantId(
  em: EntityManager,
  entity: typeof User | typeof Role,
  subjectId: string,
  context: CommandInterceptorContext,
): Promise<string | null> {
  if (typeof em.findOne === 'function') {
    const row = entity === User
      ? await em.findOne(User, { id: subjectId } as FilterQuery<User>, { fields: ['id', 'tenantId'] })
      : await em.findOne(Role, { id: subjectId } as FilterQuery<Role>, { fields: ['id', 'tenantId'] })
    const rowTenantId = readId((row as { tenantId?: unknown } | null)?.tenantId)
    if (rowTenantId) return rowTenantId
  }
  return readId(context.auth?.tenantId) ?? readId(context.organizationScope?.tenantId)
}

function readStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return Array.from(new Set(value.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0)))
}

async function restoreUserReportingLines(
  em: EntityManager,
  input: { tenantId: string; userId: string; reportingLineIds: readonly string[] },
  configService: ReportingCapsConfigService | null,
): Promise<{ restored: number; affectedAncestorIds: Set<string> }> {
  const affectedAncestorIds = new Set<string>()
  let restored = 0
  if (input.reportingLineIds.length === 0) return { restored, affectedAncestorIds }
  const caps = await readReportingCaps(configService, input.tenantId)
  await withAtomicFlush(em, [
    async () => {
      await lockTenantReportingHierarchy(em, input.tenantId)
      const candidates = await em.find(
        AccessScopeReportingLine,
        {
          tenantId: input.tenantId,
          id: { $in: [...input.reportingLineIds] },
          deletedAt: { $ne: null },
          $or: [{ userId: input.userId }, { managerUserId: input.userId }],
        } as FilterQuery<AccessScopeReportingLine>,
        { refresh: true },
      )
      if (candidates.length === 0) return
      const candidateUserIds = Array.from(new Set(candidates.map((line) => line.userId)))
      const liveLines = await em.find(
        AccessScopeReportingLine,
        { tenantId: input.tenantId, userId: { $in: candidateUserIds }, deletedAt: null } as FilterQuery<AccessScopeReportingLine>,
        { fields: ['userId'] },
      )
      const alreadyManagedUsers = new Set(liveLines.map((line) => line.userId))
      for (const line of candidates) {
        if (alreadyManagedUsers.has(line.userId)) continue
        try {
          const change = await applyReportingClosureChange(em, {
            tenantId: input.tenantId,
            userId: line.userId,
            managerUserId: line.managerUserId,
            caps,
          })
          line.deletedAt = null
          alreadyManagedUsers.add(line.userId)
          restored += 1
          for (const ancestorId of change.affectedAncestorIds) affectedAncestorIds.add(ancestorId)
        } catch (error) {
          if (isCrudHttpError(error) && error.status === 422) continue
          throw error
        }
      }
    },
  ], { transaction: true, label: 'access_scopes.reporting_lines.restore_deleted_user' })
  return { restored, affectedAncestorIds }
}

/**
 * Preserves a deleted user's live `user` and `role_assignment` grants and reporting lines in
 * `ActionLog.contextJson` and restores them when `auth.users.delete` is undone so restored
 * roles never return wider than before deletion and reporting hierarchy stays intact.
 */
export function createUserDeleteGrantRestoreInterceptor(): CommandInterceptor {
  return {
    id: 'access_scopes.auth-user-delete.grant-restore',
    targetCommand: 'auth.users.delete',
    priority: 10,
    async beforeExecute(input: unknown, context: CommandInterceptorContext) {
      const userId = readDeleteTargetId(input)
      if (!userId) return
      const baseEm = tryResolve<EntityManager>(context.container, 'em')
      if (!baseEm) return
      const em = baseEm.fork()
      const tenantId = await resolveSubjectDeleteTenantId(em, User, userId, context)
      if (!tenantId) return
      const [grants, reportingLines] = await Promise.all([
        em.find(
          AccessScopeGrant,
          {
            tenantId,
            subjectKind: { $in: ['user', 'role_assignment'] },
            subjectId: userId,
            deletedAt: null,
          } as FilterQuery<AccessScopeGrant>,
          { fields: ['id'] },
        ),
        em.find(
          AccessScopeReportingLine,
          {
            tenantId,
            deletedAt: null,
            $or: [{ userId }, { managerUserId: userId }],
          } as FilterQuery<AccessScopeReportingLine>,
          { fields: ['id'] },
        ),
      ])
      const grantIds = grants.map((grant) => grant.id)
      const reportingLineIds = reportingLines.map((line) => line.id)
      if (grantIds.length === 0 && reportingLineIds.length === 0) return
      const logContext: Record<string, string[]> = {}
      if (grantIds.length > 0) logContext[USER_DELETE_GRANT_IDS_LOG_KEY] = grantIds
      if (reportingLineIds.length > 0) logContext[USER_DELETE_REPORTING_LINE_IDS_LOG_KEY] = reportingLineIds
      return {
        ok: true,
        metadata: {
          logContext,
        },
      }
    },
    async afterUndo(undoContext: CommandInterceptorUndoContext, context: CommandInterceptorContext) {
      const log = readRecord(undoContext.logEntry)
      const logContext = readRecord(log?.contextJson)
      const grantIds = readStringArray(logContext?.[USER_DELETE_GRANT_IDS_LOG_KEY])
      const reportingLineIds = readStringArray(logContext?.[USER_DELETE_REPORTING_LINE_IDS_LOG_KEY])
      if (grantIds.length === 0 && reportingLineIds.length === 0) return
      const userId = readDeleteTargetId(undoContext.input, undoContext.logEntry)
      const tenantId = readUndoTenantId(context, undoContext.logEntry)
      if (!userId || !tenantId) return
      const baseEm = tryResolve<EntityManager>(context.container, 'em')
      if (!baseEm) return
      const em = baseEm.fork()
      if (grantIds.length > 0) {
        const restored = await em.nativeUpdate(
          AccessScopeGrant,
          {
            tenantId,
            id: { $in: grantIds },
            subjectKind: { $in: ['user', 'role_assignment'] },
            subjectId: userId,
            deletedAt: { $ne: null },
          } as FilterQuery<AccessScopeGrant>,
          { deletedAt: null, updatedAt: new Date() },
        )
        if (restored > 0) {
          await invalidateGrantCaches(context.container, { tenantId, userId })
        }
      }
      if (reportingLineIds.length > 0) {
        const reporting = await restoreUserReportingLines(em, { tenantId, userId, reportingLineIds }, resolveReportingConfig(context.container))
        if (reporting.restored > 0) {
          const usersToInvalidate = new Set([userId, ...reporting.affectedAncestorIds])
          for (const targetUserId of usersToInvalidate) {
            await invalidateGrantCaches(context.container, { tenantId, userId: targetUserId })
          }
          await invalidateHierarchyCrudCaches(context.container, tenantId)
        }
      }
    },
  }
}

/**
 * Preserves a deleted role's live `role` and `role_assignment` grants in `ActionLog.contextJson`
 * and restores them when `auth.roles.delete` is undone so restored `RoleAcl` rows never return
 * wider than before deletion.
 */
export function createRoleDeleteGrantRestoreInterceptor(): CommandInterceptor {
  return {
    id: 'access_scopes.auth-role-delete.grant-restore',
    targetCommand: 'auth.roles.delete',
    priority: 10,
    async beforeExecute(input: unknown, context: CommandInterceptorContext) {
      const roleId = readDeleteTargetId(input)
      if (!roleId) return
      const baseEm = tryResolve<EntityManager>(context.container, 'em')
      if (!baseEm) return
      const em = baseEm.fork()
      const tenantId = await resolveSubjectDeleteTenantId(em, Role, roleId, context)
      if (!tenantId) return
      const grants = await em.find(
        AccessScopeGrant,
        {
          tenantId,
          deletedAt: null,
          $or: [
            { subjectKind: 'role', subjectId: roleId },
            { subjectKind: 'role_assignment', roleId },
          ],
        } as FilterQuery<AccessScopeGrant>,
        { fields: ['id'] },
      )
      const ids = grants.map((grant) => grant.id)
      if (ids.length === 0) return
      return {
        ok: true,
        metadata: {
          logContext: {
            [ROLE_DELETE_GRANT_IDS_LOG_KEY]: ids,
          },
        },
      }
    },
    async afterUndo(undoContext: CommandInterceptorUndoContext, context: CommandInterceptorContext) {
      const log = readRecord(undoContext.logEntry)
      const logContext = readRecord(log?.contextJson)
      const grantIds = readStringArray(logContext?.[ROLE_DELETE_GRANT_IDS_LOG_KEY])
      if (grantIds.length === 0) return
      const roleId = readDeleteTargetId(undoContext.input, undoContext.logEntry)
      const tenantId = readUndoTenantId(context, undoContext.logEntry)
      if (!roleId || !tenantId) return
      const baseEm = tryResolve<EntityManager>(context.container, 'em')
      if (!baseEm) return
      const em = baseEm.fork()
      const restored = await em.nativeUpdate(
        AccessScopeGrant,
        {
          tenantId,
          id: { $in: grantIds },
          deletedAt: { $ne: null },
          $or: [
            { subjectKind: 'role', subjectId: roleId },
            { subjectKind: 'role_assignment', roleId },
          ],
        } as FilterQuery<AccessScopeGrant>,
        { deletedAt: null, updatedAt: new Date() },
      )
      if (restored > 0) {
        await invalidateGrantCaches(context.container, { tenantId, userId: null })
      }
    },
  }
}
