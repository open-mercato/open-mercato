import type { AwilixContainer } from 'awilix'
import type { Kysely } from 'kysely'
import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import type { CacheStrategy } from '@open-mercato/cache'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveRegisteredEntityTableName } from '@open-mercato/shared/lib/query/engine'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import {
  AccessScopeRecordShare,
  type AccessScopeRecordShareAccess,
  type AccessScopeRecordShareGranteeKind,
} from '../data/entities'
import type { AccessScopeRecordShareItem } from '../data/validators'
import type { AccessScopeRelationshipBinding } from '../lib/declarations'
import { getAccessScopeEntityBindings } from '../lib/registry'
import { compareCodeUnits, type OrganizationScope } from '../lib/resolution'
import { bindingUsesAssignments, STAFF_TEAM_MEMBER_ENTITY_ID, USER_ROLE_ENTITY_ID } from '../lib/rowAccess'
import { createOwnerChangeEnvironment } from './ownerChange'
import {
  createRecordAssignmentEnvironment,
  findLiveRecordAssignments,
  type RecordAssignmentEnvironment,
} from './recordAssignments'
import { createGranteeDirectoryDeps, listShareGrantees } from './recordShareGrantees'
import { serializeRecordShare, type RecordShareGrantee } from './recordShareStore'
import { createVisibilityPolicyLoader } from './visibilityPolicies'

import {
  ACCESS_SCOPE_SHARE_ERROR_CODES,
  RECORD_SHARES_MANAGE_FEATURE,
  type ShareErrorCode,
} from '../lib/recordShareContract'
import { collectReadableRowIds, pageOf, type ReadableRecordFilter } from './readableListing'

export {
  ACCESS_SCOPE_SHARE_ERROR_CODES,
  RECORD_SHARES_MANAGE_FEATURE,
  RECORD_SHARES_SHARE_FEATURE,
  RECORD_SHARES_VIEW_FEATURE,
  type ShareErrorCode,
} from '../lib/recordShareContract'


export type SharePermissions = {
  callerUserId: string
  isOwner: boolean
  hasManage: boolean
  hasBroadWrite: boolean
  canRead: boolean
  canWrite: boolean
}

export type ShareDecision = { ok: true } | { ok: false; code: ShareErrorCode }

export function canAdministerShares(permissions: SharePermissions): boolean {
  return permissions.isOwner || permissions.hasManage || permissions.hasBroadWrite
}

export function decideShare(input: { access: AccessScopeRecordShareAccess } & SharePermissions): ShareDecision {
  if (!canAdministerShares(input)) return { ok: false, code: ACCESS_SCOPE_SHARE_ERROR_CODES.denied }
  if (!input.canRead) return { ok: false, code: ACCESS_SCOPE_SHARE_ERROR_CODES.escalation }
  if (input.access === 'edit' && !input.canWrite) return { ok: false, code: ACCESS_SCOPE_SHARE_ERROR_CODES.escalation }
  return { ok: true }
}

export function decideShareRevocation(
  input: { share: { granteeKind: AccessScopeRecordShareGranteeKind; granteeId: string; sharedByUserId: string | null } } & SharePermissions,
): ShareDecision {
  if (input.share.granteeKind === 'user' && input.share.granteeId === input.callerUserId) return { ok: true }
  if (input.share.sharedByUserId !== null && input.share.sharedByUserId === input.callerUserId) return { ok: true }
  if (canAdministerShares(input)) return { ok: true }
  return { ok: false, code: ACCESS_SCOPE_SHARE_ERROR_CODES.denied }
}

export function sharingBindingOf(
  entityId: string,
  bindingsOf: typeof getAccessScopeEntityBindings = getAccessScopeEntityBindings,
): AccessScopeRelationshipBinding | null {
  const binding = bindingsOf(entityId)?.relationship ?? null
  return binding?.sharing === true ? binding : null
}

export type RecordShareEnvironment = RecordAssignmentEnvironment & {
  isRecordOwner(entityId: string, recordId: string, binding: AccessScopeRelationshipBinding, userId: string, tenantId: string): Promise<boolean>
  granteeExists(grantee: RecordShareGrantee, tenantId: string): Promise<boolean>
  isReadRestricted(tenantId: string, entityId: string): Promise<boolean>
  callerGrantees(userId: string, tenantId: string): Promise<RecordShareGrantee[]>
}

type SqlDatabase = Kysely<Record<string, Record<string, unknown>>>

function readIdColumn(rows: ReadonlyArray<Record<string, unknown>>, column: string): string[] {
  return rows.map((row) => row[column]).filter((value): value is string => typeof value === 'string')
}

type DirectoryScopeRbac = {
  resolveFeatureOrganizationScope?: (
    principalId: string,
    features: readonly string[],
    input: { tenantId: string | null },
  ) => Promise<{ organizations: OrganizationScope }>
}

async function resolveGranteeDirectoryOrganizations(
  container: AwilixContainer,
  auth: AuthContext | undefined,
  tenantId: string,
  request?: Request,
): Promise<{ rejected: boolean; organizationIds: readonly string[] | null }> {
  if (!auth) return { rejected: false, organizationIds: null }
  if (request) {
    const scope = await resolveOrganizationScopeForRequest({ container, auth, request, tenantId })
    if (scope.selectionRejected) return { rejected: true, organizationIds: [] }
    return { rejected: false, organizationIds: Array.isArray(scope.filterIds) ? scope.filterIds : null }
  }
  const rbac = tryResolve<DirectoryScopeRbac>(container, 'rbacService')
  if (typeof rbac?.resolveFeatureOrganizationScope === 'function') {
    const resolved = await rbac.resolveFeatureOrganizationScope(auth.sub, [], { tenantId })
    return { rejected: false, organizationIds: resolved.organizations }
  }
  return { rejected: false, organizationIds: null }
}

export function createRecordShareEnvironment(
  container: AwilixContainer,
  auth: AuthContext | undefined,
  request?: Request,
): RecordShareEnvironment {
  const base = createRecordAssignmentEnvironment(container, auth)
  const em = () => {
    const resolved = tryResolve<EntityManager>(container, 'em')
    if (!resolved) throw new Error('[internal] access_scopes record shares require an EntityManager')
    return resolved
  }
  const loadPolicy = createVisibilityPolicyLoader({
    resolveEm: () => tryResolve<EntityManager>(container, 'em'),
    resolveCache: () => tryResolve<CacheStrategy>(container, 'cache'),
  })
  const database = (manager: EntityManager) => manager.getKysely() as unknown as SqlDatabase
  return {
    ...base,
    async isRecordOwner(entityId, recordId, binding, userId, tenantId) {
      const ownerColumns = binding.owner ?? []
      if (ownerColumns.length > 0) {
        const stored = await createOwnerChangeEnvironment(container).loadStored(entityId, recordId, ownerColumns, tenantId)
        if (stored && Object.values(stored.values).includes(userId)) return true
      }
      if (!bindingUsesAssignments(binding)) return false
      const assignments = await findLiveRecordAssignments(em().fork(), tenantId, entityId, recordId)
      return assignments.some((row) => row.relation === 'owner' && row.userId === userId)
    },
    async granteeExists(grantee, tenantId) {
      const directoryScope = await resolveGranteeDirectoryOrganizations(container, auth, tenantId, request)
      if (directoryScope.rejected) return false
      const matches = await listShareGrantees(
        createGranteeDirectoryDeps(container),
        { tenantId, organizationIds: directoryScope.organizationIds },
        { kind: grantee.granteeKind, ids: [grantee.granteeId], pageSize: 1 },
      )
      return matches.some((entry) => entry.id === grantee.granteeId)
    },
    async isReadRestricted(tenantId, entityId) {
      const policy = await loadPolicy(tenantId, entityId)
      return policy?.read.restricted === true
    },
    async callerGrantees(userId, tenantId) {
      const manager = em().fork()
      const grantees: RecordShareGrantee[] = [{ granteeKind: 'user', granteeId: userId }]
      const staffTable = resolveRegisteredEntityTableName(manager, STAFF_TEAM_MEMBER_ENTITY_ID)
      if (staffTable) {
        const rows = await database(manager).selectFrom(staffTable).select('team_id')
          .where('user_id', '=', userId)
          .where('tenant_id', '=', tenantId)
          .where('deleted_at', 'is', null)
          .where('is_active', '=', true)
          .where('team_id', 'is not', null)
          .execute()
        for (const teamId of readIdColumn(rows, 'team_id')) grantees.push({ granteeKind: 'team', granteeId: teamId })
      }
      const userRoleTable = resolveRegisteredEntityTableName(manager, USER_ROLE_ENTITY_ID)
      if (userRoleTable) {
        const rows = await database(manager).selectFrom(userRoleTable).select('role_id')
          .where('user_id', '=', userId)
          .where('deleted_at', 'is', null)
          .execute()
        for (const roleId of readIdColumn(rows, 'role_id')) grantees.push({ granteeKind: 'role', granteeId: roleId })
      }
      return grantees
    },
  }
}

export async function resolveSharePermissions(
  env: RecordShareEnvironment,
  input: {
    entityId: string
    recordId: string
    binding: AccessScopeRelationshipBinding
    organizationId: string | null
    callerUserId: string
    tenantId: string
  },
): Promise<SharePermissions> {
  const writeFeature = input.binding.recordFeatures?.write
  const broadWrite = input.binding.broadGrant?.write
  const hasManage = await env.hasFeatures([RECORD_SHARES_MANAGE_FEATURE], input.organizationId)
  const hasBroadWrite = broadWrite ? await env.hasBroadWrite(broadWrite, input.organizationId) : false
  const isOwner = await env.isRecordOwner(input.entityId, input.recordId, input.binding, input.callerUserId, input.tenantId)
  const hasWriteFeature = !writeFeature || await env.hasFeatures([writeFeature], input.organizationId)
  const canWrite = hasWriteFeature && await env.canWrite(input.entityId, input.recordId, writeFeature ? [writeFeature] : [])
  return { callerUserId: input.callerUserId, isOwner, hasManage, hasBroadWrite, canRead: true, canWrite }
}

export type RecordShareListFilter =
  | { kind: 'record'; entityId: string; recordId: string }
  | { kind: 'grantees'; grantees: readonly RecordShareGrantee[]; entityId?: string; allowedOrganizationIds?: readonly string[] | null }

export async function listRecordShares(
  em: EntityManager,
  tenantId: string,
  filter: RecordShareListFilter,
  page: { page: number; pageSize: number },
  filterReadable?: ReadableRecordFilter,
): Promise<{ items: AccessScopeRecordShareItem[]; total: number }> {
  const base = { tenantId, deletedAt: null } as const
  let where: FilterQuery<AccessScopeRecordShare>
  if (filter.kind === 'record') {
    where = { ...base, entityId: filter.entityId, recordId: filter.recordId } as FilterQuery<AccessScopeRecordShare>
  } else {
    if (filter.grantees.length === 0) return { items: [], total: 0 }
    if (Array.isArray(filter.allowedOrganizationIds) && filter.allowedOrganizationIds.length === 0) {
      return { items: [], total: 0 }
    }
    const sorted = [...filter.grantees].sort((left, right) => (
      compareCodeUnits(left.granteeKind, right.granteeKind) || compareCodeUnits(left.granteeId, right.granteeId)
    ))
    where = {
      ...base,
      ...(filter.entityId ? { entityId: filter.entityId } : {}),
      ...(Array.isArray(filter.allowedOrganizationIds) ? { organizationId: { $in: [...filter.allowedOrganizationIds] } } : {}),
      $or: sorted.map((grantee) => ({ granteeKind: grantee.granteeKind, granteeId: grantee.granteeId })),
    } as FilterQuery<AccessScopeRecordShare>
  }
  const orderBy = { createdAt: 'asc', id: 'asc' } as const
  if (!filterReadable) {
    const total = await em.count(AccessScopeRecordShare, where)
    const rows = await findWithDecryption(
      em,
      AccessScopeRecordShare,
      where,
      { orderBy, limit: page.pageSize, offset: (page.page - 1) * page.pageSize },
      { tenantId, organizationId: null },
    )
    return { items: rows.map(serializeRecordShare), total }
  }
  const readableIds = await collectReadableRowIds(
    async (offset, limit) => {
      const keys = await findWithDecryption(
        em,
        AccessScopeRecordShare,
        where,
        { fields: ['id', 'entityId', 'recordId', 'organizationId'], orderBy, limit, offset },
        { tenantId, organizationId: null },
      )
      return keys.map((row) => ({
        id: row.id,
        entityId: row.entityId,
        recordId: row.recordId,
        organizationId: row.organizationId ?? null,
      }))
    },
    filterReadable,
  )
  const pageIds = pageOf(readableIds, page)
  if (pageIds.length === 0) return { items: [], total: readableIds.length }
  const rows = await findWithDecryption(
    em,
    AccessScopeRecordShare,
    { $and: [where, { id: { $in: pageIds } }] } as FilterQuery<AccessScopeRecordShare>,
    { orderBy },
    { tenantId, organizationId: null },
  )
  return { items: rows.map(serializeRecordShare), total: readableIds.length }
}
