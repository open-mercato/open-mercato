import type { AwilixContainer } from 'awilix'
import type { Kysely } from 'kysely'
import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import {
  buildAccessSubject,
  createRecordReadGuard,
  type AccessSubject,
} from '@open-mercato/shared/lib/access'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveRegisteredEntityTableName } from '@open-mercato/shared/lib/query/engine'
import {
  AccessScopeRecordAssignment,
  type AccessScopeRecordAssignmentRelation,
} from '../data/entities'
import type { AccessScopeRecordAssignmentItem } from '../data/validators'
import type { AccessScopeRelationshipBinding } from '../lib/declarations'
import { defaultCreateWriteGuard } from '../lib/recordInterceptors'
import { crudCacheResourcesFor, invalidateRecordCrudCaches } from '../lib/crudCacheResources'
import { getAccessScopeEntityBindings } from '../lib/registry'
import { collectReadableRowIds, pageOf, type ReadableRecordFilter } from './readableListing'
import { compareCodeUnits } from '../lib/resolution'
import { bindingUsesAssignments } from '../lib/rowAccess'
import { invalidateGrantCaches } from './grantAdministration'
import { findLiveTenantUserIds } from './reportingLines'
import { ACCESS_SCOPE_REASSIGN_DENIED_CODE } from './ownerChange'
import { RECORD_ASSIGNMENTS_MANAGE_FEATURE, RECORD_ASSIGNMENTS_REASSIGN_FEATURE } from './recordAssignmentFeatures'
import { tableHasColumn } from '../lib/tableColumns'

export { crudCacheResourcesFor, RECORD_ASSIGNMENTS_MANAGE_FEATURE, RECORD_ASSIGNMENTS_REASSIGN_FEATURE }

export const ACCESS_SCOPE_ASSIGNMENT_ERROR_CODES = {
  unsupported: 'ACCESS_SCOPE_ASSIGNMENT_UNSUPPORTED',
  denied: 'ACCESS_SCOPE_ASSIGNMENT_DENIED',
  reassignDenied: ACCESS_SCOPE_REASSIGN_DENIED_CODE,
  writeDenied: 'ACCESS_SCOPE_WRITE_DENIED',
  ownerConflict: 'ACCESS_SCOPE_OWNER_CONFLICT',
} as const

export type AssignmentErrorCode = typeof ACCESS_SCOPE_ASSIGNMENT_ERROR_CODES[keyof typeof ACCESS_SCOPE_ASSIGNMENT_ERROR_CODES]

export type LiveAssignment = {
  id: string
  userId: string | null
  teamId: string | null
  relation: AccessScopeRecordAssignmentRelation
}

export type AssignmentPermissions = {
  callerUserId: string
  canWrite: boolean
  hasWriteFeature: boolean
  hasManage: boolean
  hasReassign: boolean
}

export type AssignmentDecision =
  | { ok: true; existing: LiveAssignment | null; displaced: LiveAssignment[] }
  | { ok: false; code: AssignmentErrorCode }

export function decideAssignment(
  input: {
    target: { userId: string | null; teamId: string | null }
    relation: AccessScopeRecordAssignmentRelation
    live: readonly LiveAssignment[]
    columnOwnerUserIds?: readonly string[]
  } & AssignmentPermissions,
): AssignmentDecision {
  const existing = input.live.find((row) => row.relation === input.relation
    && row.userId === input.target.userId && row.teamId === input.target.teamId) ?? null
  const self = input.target.userId !== null && input.target.userId === input.callerUserId
  if (!self && !input.hasManage) return { ok: false, code: ACCESS_SCOPE_ASSIGNMENT_ERROR_CODES.denied }
  if (existing) {
    if (!self && !input.canWrite) return { ok: false, code: ACCESS_SCOPE_ASSIGNMENT_ERROR_CODES.writeDenied }
    return { ok: true, existing, displaced: [] }
  }
  const displaced = input.relation === 'owner' ? input.live.filter((row) => row.relation === 'owner') : []
  const hasOtherColumnOwner = (input.columnOwnerUserIds ?? []).some((userId) => userId !== input.callerUserId)
  const takesFromOthers = displaced.some((row) => row.userId !== input.callerUserId)
    || (input.relation === 'owner' && hasOtherColumnOwner)
  if (takesFromOthers && !input.hasReassign) return { ok: false, code: ACCESS_SCOPE_ASSIGNMENT_ERROR_CODES.reassignDenied }
  if (!input.canWrite) {
    const claimsUnassigned = self && input.hasWriteFeature && !hasOtherColumnOwner && !input.live.some((row) => row.userId !== input.callerUserId)
    if (!claimsUnassigned) return { ok: false, code: ACCESS_SCOPE_ASSIGNMENT_ERROR_CODES.writeDenied }
  }
  return { ok: true, existing: null, displaced }
}

export function decideRevocation(
  input: { assignment: LiveAssignment } & AssignmentPermissions,
): { ok: true } | { ok: false; code: AssignmentErrorCode } {
  if (input.assignment.userId !== null && input.assignment.userId === input.callerUserId) return { ok: true }
  if (!input.hasManage) return { ok: false, code: ACCESS_SCOPE_ASSIGNMENT_ERROR_CODES.denied }
  if (input.assignment.relation === 'owner' && !input.hasReassign) {
    return { ok: false, code: ACCESS_SCOPE_ASSIGNMENT_ERROR_CODES.reassignDenied }
  }
  if (!input.canWrite) return { ok: false, code: ACCESS_SCOPE_ASSIGNMENT_ERROR_CODES.writeDenied }
  return { ok: true }
}

export function assignmentBindingOf(
  entityId: string,
  bindingsOf: typeof getAccessScopeEntityBindings = getAccessScopeEntityBindings,
): AccessScopeRelationshipBinding | null {
  const binding = bindingsOf(entityId)?.relationship ?? null
  return binding && bindingUsesAssignments(binding) ? binding : null
}

export type AssignmentRecord = { organizationId: string | null; columnOwnerUserIds?: string[] }

export type RecordAssignmentEnvironment = {
  resolveCallerUserId(): Promise<string | null>
  loadRecord(entityId: string, recordId: string, tenantId: string): Promise<AssignmentRecord | null>
  canRead(entityId: string, recordId: string, features: readonly string[]): Promise<boolean>
  canWrite(entityId: string, recordId: string, features: readonly string[]): Promise<boolean>
  /** `organizationId: null` asks for tenant-wide reach unless `anyOrganization` is set. */
  hasFeatures(features: readonly string[], organizationId: string | null, options?: { anyOrganization?: boolean }): Promise<boolean>
  hasBroadWrite(feature: string, organizationId: string | null): Promise<boolean>
  userExists(userId: string, tenantId: string): Promise<boolean>
  teamExists(teamId: string, tenantId: string): Promise<boolean>
}

type RelationshipRbac = {
  userHasAllFeatures?: (
    userId: string,
    features: string[],
    scope: { tenantId: string | null; organizationId: string | null; tenantWide?: boolean },
  ) => Promise<boolean>
  resolveRelationshipBroadScope?: (
    principalId: string,
    feature: string | null,
    input: { tenantId: string | null },
  ) => Promise<{ subjectId: string | null; organizations: readonly string[] | null }>
}

function principalSubject(auth: AuthContext | undefined, features: readonly string[]): AccessSubject | null {
  return buildAccessSubject({ auth, requiredFeatures: features, effectiveOrganizationId: null })
}

export function createRecordAssignmentEnvironment(
  container: AwilixContainer,
  auth: AuthContext | undefined,
): RecordAssignmentEnvironment {
  const principalId = auth?.sub ?? null
  const tenantId = auth?.tenantId ?? null
  const rbac = () => tryResolve<RelationshipRbac>(container, 'rbacService')
  const em = () => {
    const resolved = tryResolve<EntityManager>(container, 'em')
    if (!resolved) throw new Error('[internal] access_scopes record assignments require an EntityManager')
    return resolved
  }
  return {
    async resolveCallerUserId() {
      if (!principalId) return null
      const service = rbac()
      if (typeof service?.resolveRelationshipBroadScope !== 'function') return principalId
      return (await service.resolveRelationshipBroadScope(principalId, null, { tenantId })).subjectId
    },
    async loadRecord(entityId, recordId, recordTenantId) {
      const manager = em()
      const table = resolveRegisteredEntityTableName(manager, entityId)
      if (!table) return null
      const database = manager.getKysely() as unknown as Kysely<Record<string, Record<string, unknown>>>
      const withOrganization = tableHasColumn(manager, table, 'organization_id')
      const binding = assignmentBindingOf(entityId)
      const ownerColumns = Array.from(new Set([...(binding?.owner ?? []), ...(binding?.assignee ?? [])]))
        .filter((column) => tableHasColumn(manager, table, column))
      const selectColumns = [
        'id',
        ...(withOrganization ? ['organization_id'] : []),
        ...ownerColumns,
      ]
      let builder = database.selectFrom(table).select(selectColumns)
        .where('id', '=', recordId)
        .where('tenant_id', '=', recordTenantId)
      if (tableHasColumn(manager, table, 'deleted_at')) builder = builder.where('deleted_at', 'is', null)
      const row = await builder.limit(1).executeTakeFirst()
      if (!row) return null
      const organizationId = withOrganization ? row.organization_id : null
      const columnOwnerUserIds = Array.from(new Set(
        ownerColumns
          .map((column) => row[column])
          .filter((value): value is string => typeof value === 'string' && value.length > 0),
      ))
      return {
        organizationId: typeof organizationId === 'string' ? organizationId : null,
        columnOwnerUserIds,
      }
    },
    async canRead(entityId, recordId, features) {
      const guard = createRecordReadGuard(container, principalSubject(auth, features))
      return !guard.isActive || guard.canRead(entityId, recordId)
    },
    async canWrite(entityId, recordId, features) {
      const guard = defaultCreateWriteGuard(container, principalSubject(auth, features))
      return !guard.isActive || guard.canRead(entityId, recordId)
    },
    async hasFeatures(features, organizationId, options) {
      if (!principalId) return false
      if (features.length === 0) return true
      const service = rbac()
      if (typeof service?.userHasAllFeatures !== 'function') return false
      const tenantWide = organizationId === null && options?.anyOrganization !== true
      return service.userHasAllFeatures(principalId, [...features], { tenantId, organizationId, ...(tenantWide ? { tenantWide } : {}) })
    },
    async hasBroadWrite(feature, organizationId) {
      const service = rbac()
      if (!principalId || typeof service?.resolveRelationshipBroadScope !== 'function') return false
      const broad = await service.resolveRelationshipBroadScope(principalId, feature, { tenantId })
      if (broad.organizations === null) return true
      return organizationId !== null && broad.organizations.includes(organizationId)
    },
    async userExists(userId, userTenantId) {
      return (await findLiveTenantUserIds(em(), userTenantId, [userId])).has(userId)
    },
    async teamExists(teamId, teamTenantId) {
      return liveTenantTeamExists(em().fork(), teamTenantId, teamId)
    },
  }
}

const STAFF_TEAM_ENTITY_ID = 'staff:staff_team'

export async function liveTenantTeamExists(manager: EntityManager, tenantId: string, teamId: string): Promise<boolean> {
  const table = resolveRegisteredEntityTableName(manager, STAFF_TEAM_ENTITY_ID)
  if (!table) return false
  const database = manager.getKysely() as unknown as Kysely<Record<string, Record<string, unknown>>>
  let builder = database.selectFrom(table).select('id')
    .where('id', '=', teamId)
    .where('tenant_id', '=', tenantId)
  if (tableHasColumn(manager, table, 'deleted_at')) builder = builder.where('deleted_at', 'is', null)
  return (await builder.limit(1).executeTakeFirst()) !== undefined
}

export async function resolveAssignmentPermissions(
  env: RecordAssignmentEnvironment,
  input: {
    entityId: string
    recordId: string
    binding: AccessScopeRelationshipBinding
    record: AssignmentRecord
    callerUserId: string
  },
): Promise<AssignmentPermissions> {
  const writeFeature = input.binding.recordFeatures?.write
  const organizationId = input.record.organizationId
  const hasManage = await env.hasFeatures(
    writeFeature ? [RECORD_ASSIGNMENTS_MANAGE_FEATURE, writeFeature] : [RECORD_ASSIGNMENTS_MANAGE_FEATURE],
    organizationId,
  )
  const broadWrite = input.binding.broadGrant?.write
  const hasReassign = await env.hasFeatures([RECORD_ASSIGNMENTS_REASSIGN_FEATURE], organizationId)
    || (broadWrite ? await env.hasBroadWrite(broadWrite, organizationId) : false)
  const hasWriteFeature = writeFeature ? await env.hasFeatures([writeFeature], organizationId) : false
  const canWrite = (!writeFeature || hasWriteFeature)
    && await env.canWrite(input.entityId, input.recordId, writeFeature ? [writeFeature] : [])
  return { callerUserId: input.callerUserId, canWrite, hasWriteFeature, hasManage, hasReassign }
}

export function toLiveAssignment(row: AccessScopeRecordAssignment): LiveAssignment {
  return { id: row.id, userId: row.userId, teamId: row.teamId, relation: row.relation }
}

export async function findLiveRecordAssignments(
  em: EntityManager,
  tenantId: string,
  entityId: string,
  recordId: string,
): Promise<AccessScopeRecordAssignment[]> {
  return findWithDecryption(
    em,
    AccessScopeRecordAssignment,
    { tenantId, entityId, recordId, deletedAt: null } as FilterQuery<AccessScopeRecordAssignment>,
    { orderBy: { createdAt: 'asc' } },
    { tenantId, organizationId: null },
  )
}

export function serializeRecordAssignment(row: AccessScopeRecordAssignment): AccessScopeRecordAssignmentItem {
  return {
    id: row.id,
    entityId: row.entityId,
    recordId: row.recordId,
    organizationId: row.organizationId,
    userId: row.userId,
    teamId: row.teamId,
    relation: row.relation,
    assignedByUserId: row.assignedByUserId,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  }
}

export async function listRecordAssignments(
  em: EntityManager,
  tenantId: string,
  query: {
    entityId?: string
    recordId?: string
    userId?: string
    relation?: AccessScopeRecordAssignmentRelation
    allowedOrganizationIds?: readonly string[] | null
    page: number
    pageSize: number
  },
  filterReadable?: ReadableRecordFilter,
): Promise<{ items: AccessScopeRecordAssignmentItem[]; total: number }> {
  if (Array.isArray(query.allowedOrganizationIds) && query.allowedOrganizationIds.length === 0) {
    return { items: [], total: 0 }
  }
  const where = {
    tenantId,
    deletedAt: null,
    ...(query.entityId ? { entityId: query.entityId } : {}),
    ...(query.recordId ? { recordId: query.recordId } : {}),
    ...(query.userId ? { userId: query.userId } : {}),
    ...(query.relation ? { relation: query.relation } : {}),
    ...(Array.isArray(query.allowedOrganizationIds) ? { organizationId: { $in: [...query.allowedOrganizationIds] } } : {}),
  } as FilterQuery<AccessScopeRecordAssignment>
  const orderBy = { createdAt: 'asc', id: 'asc' } as const
  if (!filterReadable) {
    const total = await em.count(AccessScopeRecordAssignment, where)
    const rows = await findWithDecryption(
      em,
      AccessScopeRecordAssignment,
      where,
      { orderBy, limit: query.pageSize, offset: (query.page - 1) * query.pageSize },
      { tenantId, organizationId: null },
    )
    return { items: rows.map(serializeRecordAssignment), total }
  }
  const readableIds = await collectReadableRowIds(
    async (offset, limit) => {
      const keys = await findWithDecryption(
        em,
        AccessScopeRecordAssignment,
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
  const pageIds = pageOf(readableIds, query)
  if (pageIds.length === 0) return { items: [], total: readableIds.length }
  const rows = await findWithDecryption(
    em,
    AccessScopeRecordAssignment,
    { $and: [where, { id: { $in: pageIds } }] } as FilterQuery<AccessScopeRecordAssignment>,
    { orderBy },
    { tenantId, organizationId: null },
  )
  return { items: rows.map(serializeRecordAssignment), total: readableIds.length }
}

export async function invalidateRecordAssignmentCaches(
  container: AwilixContainer,
  input: { tenantId: string; organizationId: string | null; entityId: string; recordId: string; userIds: readonly (string | null)[] },
): Promise<void> {
  const userIds = Array.from(new Set(input.userIds.filter((id): id is string => !!id))).sort(compareCodeUnits)
  for (const userId of userIds) {
    await invalidateGrantCaches(container, { tenantId: input.tenantId, userId })
  }
  await invalidateRecordCrudCaches(container, input, 'access_scopes.record_assignment')
}
