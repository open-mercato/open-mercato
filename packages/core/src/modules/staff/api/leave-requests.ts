import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import {
  loadFeatureOrganizationHierarchyCandidates,
  resolveFeatureScopedOrganizationIds,
  type FeatureOrganizationHierarchyCandidate,
} from '@open-mercato/core/modules/directory/utils/organizationScope'
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import { makeCrudRoute, type CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { resolveCrudRecordId, parseScopedCommandInput } from '@open-mercato/shared/lib/api/scoped'
import { escapeLikePattern } from '@open-mercato/shared/lib/db/escapeLikePattern'
import { findWithDecryption, findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { StaffLeaveRequest, StaffTeamMember } from '../data/entities'
import {
  staffLeaveRequestCreateSchema,
  staffLeaveRequestUpdateSchema,
  staffLeaveRequestDecisionSchema,
} from '../data/validators'
import { sanitizeSearchTerm } from './helpers'
import { E } from '#generated/entities.ids.generated'
import { createStaffCrudOpenApi, createPagedListResponseSchema, defaultOkResponseSchema } from './openapi'

const MANAGE_FEATURE = 'staff.leave_requests.manage'
const SEND_FEATURE = 'staff.leave_requests.send'
const MY_VIEW_FEATURE = 'staff.my_leave_requests.view'
const MY_SEND_FEATURE = 'staff.my_leave_requests.send'

const NIL_UUID = '00000000-0000-0000-0000-000000000000'

const routeMetadata = {
  GET: { requireAuth: true },
  POST: { requireAuth: true },
  PUT: { requireAuth: true },
  DELETE: { requireAuth: true },
}

export const metadata = routeMetadata

// Field constants for StaffLeaveRequest entity
const F = {
  id: 'id',
  tenant_id: 'tenant_id',
  organization_id: 'organization_id',
  member_id: 'member_id',
  start_date: 'start_date',
  end_date: 'end_date',
  timezone: 'timezone',
  status: 'status',
  unavailability_reason_entry_id: 'unavailability_reason_entry_id',
  unavailability_reason_value: 'unavailability_reason_value',
  note: 'note',
  decision_comment: 'decision_comment',
  submitted_by_user_id: 'submitted_by_user_id',
  decided_by_user_id: 'decided_by_user_id',
  decided_at: 'decided_at',
  created_at: 'created_at',
  updated_at: 'updated_at',
  deleted_at: 'deleted_at',
} as const

const rawBodySchema = z.object({}).passthrough()

const listSchema = z
  .object({
    page: z.coerce.number().min(1).default(1),
    pageSize: z.coerce.number().min(1).max(100).default(50),
    search: z.string().optional(),
    status: z.enum(['pending', 'approved', 'rejected']).optional(),
    memberId: z.string().uuid().optional(),
    mine: z.string().optional().describe('Limit results to the signed-in user’s leave requests when true.'),
    ids: z.string().optional(),
    sortField: z.string().optional(),
    sortDir: z.enum(['asc', 'desc']).optional(),
  })
  .passthrough()

type LeaveRequestAccess = {
  canManage: boolean
  canSend: boolean
  canView: boolean
  memberId: string | null
}

type MultiOrgLeaveRequestAccess = {
  /** `null` = unrestricted across all visible organizations; `string[]` = exact permitted org IDs. */
  manageOrgIds: string[] | null
  sendOrgIds: string[] | null
  viewOrgIds: string[] | null
}

const multiOrgAccessByRequest = new WeakMap<Request, Promise<MultiOrgLeaveRequestAccess>>()
const singleOrgAccessByRequest = new WeakMap<Request, Map<string, Promise<LeaveRequestAccess>>>()
const ownMembersByRequest = new WeakMap<Request, Map<string, Promise<Array<{ id: string; organizationId: string }>>>>()

const uuidRegex = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-5][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$/

function resolveActorUserId(ctx: { auth?: { sub?: string | null; isApiKey?: boolean } | null }): string | null {
  if (!ctx.auth || ctx.auth.isApiKey) return null
  const sub = ctx.auth.sub ?? null
  if (!sub || !uuidRegex.test(sub)) return null
  return sub
}

function resolveLeaveRequestTenantId(ctx: CrudCtx): string | null {
  return ctx.organizationScope?.tenantId ?? ctx.auth?.tenantId ?? null
}

function resolveSingleLeaveRequestOrganizationId(ctx: CrudCtx): string | null {
  if (isExplicitlyEmptyOrganizationScope(ctx.organizationScope)) return null
  const scopeFilterIds = Array.isArray(ctx.organizationIds)
    ? ctx.organizationIds
    : Array.isArray(ctx.organizationScope?.filterIds)
      ? ctx.organizationScope.filterIds
      : null
  if (scopeFilterIds && scopeFilterIds.length === 0) return null
  if (scopeFilterIds && scopeFilterIds.length > 1) return null
  const selected = ctx.selectedOrganizationId ?? ctx.organizationScope?.selectedId ?? null
  if (selected) return selected
  if (scopeFilterIds && scopeFilterIds.length === 1) return scopeFilterIds[0]
  if (!ctx.organizationScope && !ctx.organizationIds) {
    return ctx.auth?.orgId ?? null
  }
  return null
}

function resolveVisibleLeaveRequestOrganizationIds(ctx: CrudCtx): string[] | null {
  if (isExplicitlyEmptyOrganizationScope(ctx.organizationScope)) return []
  if (Array.isArray(ctx.organizationIds)) return ctx.organizationIds
  if (Array.isArray(ctx.organizationScope?.filterIds)) return ctx.organizationScope.filterIds
  if (ctx.selectedOrganizationId) return [ctx.selectedOrganizationId]
  if (ctx.organizationScope?.selectedId) return [ctx.organizationScope.selectedId]
  if (!ctx.organizationScope && !ctx.organizationIds && ctx.auth?.orgId) return [ctx.auth.orgId]
  return null
}

function unionScopedOrganizationIds(...lists: Array<string[] | null>): string[] | null {
  if (lists.some((list) => list === null)) return null
  const merged = new Set<string>()
  for (const list of lists) {
    if (!list) continue
    for (const id of list) merged.add(id)
  }
  return Array.from(merged).sort((left, right) => left.localeCompare(right))
}

function isPersonalLeaveRequest(request?: Request): boolean {
  return request ? parseBooleanToken(new URL(request.url).searchParams.get('mine')) === true : false
}

async function resolveLeaveRequestAccessForOrganization(
  ctx: CrudCtx,
  tenantId: string | null,
  organizationId: string | null,
): Promise<LeaveRequestAccess> {
  const auth = ctx.auth
  if (!auth || !auth.sub || auth.isApiKey || !tenantId || !organizationId) {
    return { canManage: false, canSend: false, canView: false, memberId: null }
  }
  const rbac = (ctx.container.resolve('rbacService') as RbacService)
  const [canManage, canSendLegacy, canSendSelf, canViewSelf] = await Promise.all([
    rbac.userHasAllFeatures(auth.sub, [MANAGE_FEATURE], { tenantId, organizationId }),
    rbac.userHasAllFeatures(auth.sub, [SEND_FEATURE], { tenantId, organizationId }),
    rbac.userHasAllFeatures(auth.sub, [MY_SEND_FEATURE], { tenantId, organizationId }),
    rbac.userHasAllFeatures(auth.sub, [MY_VIEW_FEATURE], { tenantId, organizationId }),
  ])
  const canSend = canSendLegacy || canSendSelf
  const canView = canManage || canSend || canViewSelf
  if (!canView) {
    return { canManage, canSend, canView, memberId: null }
  }
  const member = await findOneWithDecryption(
    ctx.container.resolve('em') as EntityManager,
    StaffTeamMember,
    { userId: auth.sub, tenantId, organizationId, deletedAt: null },
    undefined,
    { tenantId, organizationId },
  )
  return { canManage, canSend, canView, memberId: member?.id ?? null }
}

async function loadMultiOrgLeaveRequestAccess(ctx: CrudCtx): Promise<MultiOrgLeaveRequestAccess> {
  const auth = ctx.auth
  const tenantId = resolveLeaveRequestTenantId(ctx)
  if (!auth || !auth.sub || auth.isApiKey || !tenantId) {
    return { manageOrgIds: [], sendOrgIds: [], viewOrgIds: [] }
  }
  const visibleOrgIds = resolveVisibleLeaveRequestOrganizationIds(ctx)
  if (Array.isArray(visibleOrgIds) && visibleOrgIds.length === 0) {
    return { manageOrgIds: [], sendOrgIds: [], viewOrgIds: [] }
  }
  const rbac = ctx.container.resolve('rbacService') as RbacService | null
  const em = ctx.container.resolve('em') as EntityManager | null
  if (!rbac || !em || typeof rbac.resolveFeatureOrganizationAccess !== 'function') {
    return { manageOrgIds: [], sendOrgIds: [], viewOrgIds: [] }
  }
  let candidatesPromise: Promise<readonly FeatureOrganizationHierarchyCandidate[]> | null = null
  const loadOrganizations = () => {
    candidatesPromise ??= loadFeatureOrganizationHierarchyCandidates(em, tenantId, visibleOrgIds)
    return candidatesPromise
  }
  const [manageOrgIds, sendLegacyOrgIds, sendSelfOrgIds, viewSelfOrgIds] = await Promise.all([
    resolveFeatureScopedOrganizationIds({
      em,
      rbac,
      subject: auth.sub,
      tenantId,
      organizationIds: visibleOrgIds,
      requiredFeatures: [MANAGE_FEATURE],
      loadOrganizations,
    }),
    resolveFeatureScopedOrganizationIds({
      em,
      rbac,
      subject: auth.sub,
      tenantId,
      organizationIds: visibleOrgIds,
      requiredFeatures: [SEND_FEATURE],
      loadOrganizations,
    }),
    resolveFeatureScopedOrganizationIds({
      em,
      rbac,
      subject: auth.sub,
      tenantId,
      organizationIds: visibleOrgIds,
      requiredFeatures: [MY_SEND_FEATURE],
      loadOrganizations,
    }),
    resolveFeatureScopedOrganizationIds({
      em,
      rbac,
      subject: auth.sub,
      tenantId,
      organizationIds: visibleOrgIds,
      requiredFeatures: [MY_VIEW_FEATURE],
      loadOrganizations,
    }),
  ])
  const sendOrgIds = unionScopedOrganizationIds(sendLegacyOrgIds, sendSelfOrgIds)
  const viewOrgIds = unionScopedOrganizationIds(manageOrgIds, sendOrgIds, viewSelfOrgIds)
  return { manageOrgIds, sendOrgIds, viewOrgIds }
}

function resolveMultiOrgLeaveRequestAccess(ctx: CrudCtx): Promise<MultiOrgLeaveRequestAccess> {
  if (!ctx.request) return loadMultiOrgLeaveRequestAccess(ctx)
  const cached = multiOrgAccessByRequest.get(ctx.request)
  if (cached) return cached
  const pending = loadMultiOrgLeaveRequestAccess(ctx)
  multiOrgAccessByRequest.set(ctx.request, pending)
  return pending
}

function resolveMemoizedSingleOrgLeaveRequestAccess(
  ctx: CrudCtx,
  tenantId: string | null,
  organizationId: string | null,
): Promise<LeaveRequestAccess> {
  if (!ctx.request || !tenantId || !organizationId) {
    return resolveLeaveRequestAccessForOrganization(ctx, tenantId, organizationId)
  }
  let perOrg = singleOrgAccessByRequest.get(ctx.request)
  if (!perOrg) {
    perOrg = new Map<string, Promise<LeaveRequestAccess>>()
    singleOrgAccessByRequest.set(ctx.request, perOrg)
  }
  const cacheKey = `${tenantId}:${organizationId}`
  const cached = perOrg.get(cacheKey)
  if (cached) return cached
  const pending = resolveLeaveRequestAccessForOrganization(ctx, tenantId, organizationId)
  perOrg.set(cacheKey, pending)
  return pending
}

async function resolveLeaveRequestAccess(ctx: CrudCtx): Promise<LeaveRequestAccess> {
  const tenantId = resolveLeaveRequestTenantId(ctx)
  const singleOrgId = resolveSingleLeaveRequestOrganizationId(ctx)
  if (singleOrgId) {
    return resolveMemoizedSingleOrgLeaveRequestAccess(ctx, tenantId, singleOrgId)
  }
  const multiAccess = await resolveMultiOrgLeaveRequestAccess(ctx)
  const canManage = multiAccess.manageOrgIds === null || multiAccess.manageOrgIds.length > 0
  const canSend = multiAccess.sendOrgIds === null || multiAccess.sendOrgIds.length > 0
  const canView = multiAccess.viewOrgIds === null || multiAccess.viewOrgIds.length > 0
  return { canManage, canSend, canView, memberId: null }
}

async function resolveOwnLeaveRequestMembers(
  ctx: CrudCtx,
  tenantId: string,
  orgScope: string[] | null,
): Promise<Array<{ id: string; organizationId: string }>> {
  const userId = ctx.auth?.sub ?? null
  if (!userId || ctx.auth?.isApiKey) return []
  const key = orgScope ? [...orgScope].sort((left, right) => left.localeCompare(right)).join(',') : '*'
  const load = async () => {
    const em = ctx.container.resolve('em') as EntityManager
    const rows = await findWithDecryption(
      em,
      StaffTeamMember,
      {
        userId,
        tenantId,
        deletedAt: null,
        ...(orgScope ? { organizationId: { $in: orgScope } } : {}),
      },
      { fields: ['id', 'organizationId'] },
      { tenantId, organizationId: null },
    )
    return rows
      .filter((member): member is StaffTeamMember & { organizationId: string } => typeof member.organizationId === 'string')
      .map((member) => ({ id: member.id, organizationId: member.organizationId }))
  }
  if (!ctx.request) return load()
  let perScope = ownMembersByRequest.get(ctx.request)
  if (!perScope) {
    perScope = new Map()
    ownMembersByRequest.set(ctx.request, perScope)
  }
  const cached = perScope.get(key)
  if (cached) return cached
  const pending = load()
  perScope.set(key, pending)
  return pending
}

function serializeOrgScopeForCache(orgIds: string[] | null): string {
  if (orgIds === null) return 'all'
  if (orgIds.length === 0) return 'none'
  return [...orgIds].sort((left, right) => left.localeCompare(right)).join(',')
}

async function resolveLeaveRequestListCacheScope(
  query: z.infer<typeof listSchema>,
  ctx: CrudCtx,
): Promise<string> {
  const tenantId = resolveLeaveRequestTenantId(ctx)
  const singleOrgId = resolveSingleLeaveRequestOrganizationId(ctx)
  if (singleOrgId) {
    const access = await resolveMemoizedSingleOrgLeaveRequestAccess(ctx, tenantId, singleOrgId)
    return `single:${singleOrgId}|m:${Number(access.canManage)}|s:${Number(access.canSend)}|v:${Number(access.canView)}|mem:${access.memberId ?? 'none'}`
  }
  const multiAccess = await resolveMultiOrgLeaveRequestAccess(ctx)
  const mineOnly = parseBooleanToken(query.mine) === true
  const visibleOrgIds = resolveVisibleLeaveRequestOrganizationIds(ctx)
  let ownKey = 'skip'
  if (tenantId && ctx.auth?.sub && !ctx.auth.isApiKey) {
    if (mineOnly) {
      const targetOrgs = multiAccess.viewOrgIds ?? visibleOrgIds
      if (targetOrgs === null || targetOrgs.length > 0) {
        const members = await resolveOwnLeaveRequestMembers(ctx, tenantId, targetOrgs)
        ownKey = members
          .map((member) => `${member.organizationId}:${member.id}`)
          .sort((left, right) => left.localeCompare(right))
          .join(',') || 'none'
      } else {
        ownKey = 'none'
      }
    } else if (multiAccess.manageOrgIds !== null) {
      const manageSet = new Set(multiAccess.manageOrgIds)
      const selfOnlyOrgIds = multiAccess.viewOrgIds === null
        ? null
        : multiAccess.viewOrgIds.filter((id) => !manageSet.has(id))
      if (selfOnlyOrgIds === null || selfOnlyOrgIds.length > 0) {
        const members = await resolveOwnLeaveRequestMembers(ctx, tenantId, selfOnlyOrgIds ?? visibleOrgIds)
        ownKey = members
          .filter((member) => !manageSet.has(member.organizationId))
          .map((member) => `${member.organizationId}:${member.id}`)
          .sort((left, right) => left.localeCompare(right))
          .join(',') || 'none'
      } else {
        ownKey = 'none'
      }
    }
  }
  return [
    `manage:${serializeOrgScopeForCache(multiAccess.manageOrgIds)}`,
    `send:${serializeOrgScopeForCache(multiAccess.sendOrgIds)}`,
    `view:${serializeOrgScopeForCache(multiAccess.viewOrgIds)}`,
    `own:${ownKey}`,
  ].join('|')
}

async function assertOwnLeaveRequest(
  ctx: CrudCtx,
  id: string,
  memberId: string | null,
  error: string,
  organizationIdOverride?: string | null,
) {
  const tenantId = resolveLeaveRequestTenantId(ctx)
  const organizationId = organizationIdOverride ?? resolveSingleLeaveRequestOrganizationId(ctx)
  const request = memberId && tenantId && organizationId
    ? await findOneWithDecryption(
        ctx.container.resolve<EntityManager>('em'),
        StaffLeaveRequest,
        { id, member: memberId, tenantId, organizationId, deletedAt: null },
        { fields: ['id'] },
        { tenantId, organizationId },
      )
    : null
  if (!request) throw new CrudHttpError(403, { error })
}

function extractLeaveRequestMemberId(request: Pick<StaffLeaveRequest, 'member'>): string | null {
  if (typeof request.member === 'string') return request.member
  return request.member?.id ?? null
}

async function loadLeaveRequestForWrite(
  ctx: CrudCtx,
  id: string,
): Promise<Pick<StaffLeaveRequest, 'id' | 'organizationId' | 'member'> | null> {
  const tenantId = resolveLeaveRequestTenantId(ctx)
  if (!tenantId) return null
  const visibleOrgIds = resolveVisibleLeaveRequestOrganizationIds(ctx)
  if (Array.isArray(visibleOrgIds) && visibleOrgIds.length === 0) return null
  return findOneWithDecryption(
    ctx.container.resolve<EntityManager>('em'),
    StaffLeaveRequest,
    {
      id,
      tenantId,
      ...(visibleOrgIds ? { organizationId: { $in: visibleOrgIds } } : {}),
      deletedAt: null,
    },
    { fields: ['id', 'organizationId', 'member'] },
    { tenantId, organizationId: visibleOrgIds?.length === 1 ? visibleOrgIds[0] : null },
  )
}

export async function buildLeaveRequestFilters(
  query: z.infer<typeof listSchema>,
  ctx: CrudCtx,
) {
  const filters: Record<string, unknown> = {}
  const tenantId = resolveLeaveRequestTenantId(ctx)
  const singleOrgId = resolveSingleLeaveRequestOrganizationId(ctx)
  const visibleOrgIds = resolveVisibleLeaveRequestOrganizationIds(ctx)

  if (typeof query.ids === 'string' && query.ids.trim().length > 0) {
    const ids = query.ids
      .split(',')
      .map((value) => value.trim())
      .filter((value) => value.length > 0)
    if (ids.length > 0) {
      filters[F.id] = { $in: ids }
    }
  }
  if (query.status) {
    filters[F.status] = query.status
  }
  if (query.memberId) {
    filters[F.member_id] = query.memberId
  }
  const term = sanitizeSearchTerm(query.search)
  let searchMemberIds: string[] | undefined
  if (term) {
    const like = `%${escapeLikePattern(term)}%`
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const memberWhere: Record<string, unknown> = {
      displayName: { $ilike: like },
      deletedAt: null,
      ...(tenantId ? { tenantId } : {}),
      ...(singleOrgId
        ? { organizationId: singleOrgId }
        : visibleOrgIds
          ? { organizationId: { $in: visibleOrgIds } }
          : {}),
    }
    const members = await findWithDecryption(
      em,
      StaffTeamMember,
      memberWhere,
      { fields: ['id'] },
      { tenantId: ctx.auth?.tenantId ?? null, organizationId: singleOrgId },
    )
    const memberIds = members.map((member) => member.id)
    searchMemberIds = memberIds
    if (!memberIds.length) {
      filters[F.id] = NIL_UUID
    } else {
      filters[F.member_id] = { $in: memberIds }
    }
  }

  const mine = parseBooleanToken(query.mine) === true

  if (singleOrgId) {
    const access = await resolveMemoizedSingleOrgLeaveRequestAccess(ctx, tenantId, singleOrgId)
    if (mine || !access.canManage) {
      if (!access.canView || !access.memberId) {
        filters[F.id] = NIL_UUID
      } else {
        filters[F.member_id] = access.memberId
        if (mine && (
          (query.memberId && query.memberId.toLowerCase() !== access.memberId) ||
          (searchMemberIds && !searchMemberIds.includes(access.memberId))
        )) {
          filters[F.id] = NIL_UUID
        }
      }
    }
    return filters
  }

  const multiAccess = await resolveMultiOrgLeaveRequestAccess(ctx)
  const auth = ctx.auth
  if (!auth?.sub || auth.isApiKey || !tenantId) {
    filters[F.id] = NIL_UUID
    return filters
  }

  if (mine) {
    if (multiAccess.viewOrgIds !== null && multiAccess.viewOrgIds.length === 0) {
      filters[F.id] = NIL_UUID
      return filters
    }
    const ownMembers = await resolveOwnLeaveRequestMembers(ctx, tenantId, multiAccess.viewOrgIds ?? visibleOrgIds)
    let matchedMemberIds = ownMembers.map((member) => member.id)
    if (query.memberId) {
      const requestedMemberId = query.memberId.toLowerCase()
      matchedMemberIds = matchedMemberIds.filter((id) => id.toLowerCase() === requestedMemberId)
    }
    if (searchMemberIds) {
      const searchSet = new Set(searchMemberIds)
      matchedMemberIds = matchedMemberIds.filter((id) => searchSet.has(id))
    }
    if (!matchedMemberIds.length) {
      filters[F.id] = NIL_UUID
      return filters
    }
    filters[F.member_id] = matchedMemberIds.length === 1 ? matchedMemberIds[0] : { $in: matchedMemberIds }
    if (multiAccess.viewOrgIds) {
      filters[F.organization_id] = { $in: multiAccess.viewOrgIds }
    }
    return filters
  }

  if (multiAccess.manageOrgIds === null) {
    return filters
  }

  const manageSet = new Set(multiAccess.manageOrgIds)
  const selfOnlyOrgIds = multiAccess.viewOrgIds === null
    ? null
    : multiAccess.viewOrgIds.filter((id) => !manageSet.has(id))

  let ownMembersOutsideManage: Array<{ id: string; organizationId: string }> = []
  if (selfOnlyOrgIds === null || selfOnlyOrgIds.length > 0) {
    const ownMembers = await resolveOwnLeaveRequestMembers(ctx, tenantId, selfOnlyOrgIds ?? visibleOrgIds)
    ownMembersOutsideManage = ownMembers.filter((member) => !manageSet.has(member.organizationId))
  }

  if (multiAccess.manageOrgIds.length === 0 && ownMembersOutsideManage.length === 0) {
    filters[F.id] = NIL_UUID
    return filters
  }

  if (ownMembersOutsideManage.length === 0) {
    filters[F.organization_id] = { $in: multiAccess.manageOrgIds }
    return filters
  }

  if (multiAccess.manageOrgIds.length === 0) {
    let matchedMembers = ownMembersOutsideManage
    if (query.memberId) {
      const requestedMemberId = query.memberId.toLowerCase()
      matchedMembers = matchedMembers.filter((member) => member.id.toLowerCase() === requestedMemberId)
    }
    if (searchMemberIds) {
      const searchSet = new Set(searchMemberIds)
      matchedMembers = matchedMembers.filter((member) => searchSet.has(member.id))
    }
    if (!matchedMembers.length) {
      filters[F.id] = NIL_UUID
      return filters
    }
    const matchedIds = matchedMembers.map((member) => member.id)
    const matchedOrgs = Array.from(new Set(matchedMembers.map((member) => member.organizationId)))
    filters[F.member_id] = matchedIds.length === 1 ? matchedIds[0] : { $in: matchedIds }
    filters[F.organization_id] = { $in: matchedOrgs }
    return filters
  }

  const visibilityOr: Record<string, unknown>[] = [
    { [F.organization_id]: { $in: multiAccess.manageOrgIds } },
    ...ownMembersOutsideManage.map((member) => ({
      [F.organization_id]: member.organizationId,
      [F.member_id]: member.id,
    })),
  ]
  filters.$and = [...(Array.isArray(filters.$and) ? filters.$and : []), { $or: visibilityOr }]
  return filters
}

const crud = makeCrudRoute({
  metadata: routeMetadata,
  orm: {
    entity: StaffLeaveRequest,
    idField: 'id',
    orgField: 'organizationId',
    tenantField: 'tenantId',
    softDeleteField: 'deletedAt',
  },
  indexer: { entityType: E.staff.staff_leave_request },
  list: {
    schema: listSchema,
    entityId: E.staff.staff_leave_request,
    fields: [
      F.id,
      F.organization_id,
      F.tenant_id,
      F.member_id,
      F.start_date,
      F.end_date,
      F.timezone,
      F.status,
      F.unavailability_reason_entry_id,
      F.unavailability_reason_value,
      F.note,
      F.decision_comment,
      F.submitted_by_user_id,
      F.decided_by_user_id,
      F.decided_at,
      F.created_at,
      F.updated_at,
    ],
    sortFieldMap: {
      startDate: F.start_date,
      endDate: F.end_date,
      createdAt: F.created_at,
      updatedAt: F.updated_at,
      status: F.status,
      reason: F.unavailability_reason_value,
    },
    cacheScope: resolveLeaveRequestListCacheScope,
    buildFilters: buildLeaveRequestFilters,
  },
  hooks: {
    afterList: async (payload, ctx) => {
      const items: Array<Record<string, unknown>> = Array.isArray(payload?.items)
        ? (payload.items as Array<Record<string, unknown>>)
        : []
      if (!items.length) {
        payload.viewer = await resolveLeaveRequestAccess(ctx)
        return
      }
      const memberIds = new Set<string>()
      items.forEach((item) => {
        const memberId = typeof item.memberId === 'string'
          ? item.memberId
          : typeof item.member_id === 'string'
            ? item.member_id
            : null
        if (memberId) memberIds.add(memberId)
      })
      const em = (ctx.container.resolve('em') as EntityManager).fork()
      const tenantId = resolveLeaveRequestTenantId(ctx)
      const singleOrgId = resolveSingleLeaveRequestOrganizationId(ctx)
      const members = memberIds.size
        ? await findWithDecryption(
            em,
            StaffTeamMember,
            {
              id: { $in: Array.from(memberIds) },
              ...(tenantId ? { tenantId } : {}),
            },
            undefined,
            { tenantId: ctx.auth?.tenantId ?? null, organizationId: singleOrgId },
          )
        : []
      const memberById = new Map(members.map((member) => [member.id, member]))
      items.forEach((item) => {
        const memberId = typeof item.memberId === 'string'
          ? item.memberId
          : typeof item.member_id === 'string'
            ? item.member_id
            : null
        if (!memberId) return
        const member = memberById.get(memberId)
        if (!member) return
        item.member = {
          id: member.id,
          displayName: member.displayName,
          userId: member.userId ?? null,
        }
      })
      payload.viewer = await resolveLeaveRequestAccess(ctx)
    },
  },
  actions: {
    create: {
      commandId: 'staff.leave-requests.create',
      schema: rawBodySchema,
      mapInput: async ({ raw, ctx }) => {
        const { translate } = await resolveTranslations()
        const payload = raw && typeof raw === 'object' ? { ...(raw as Record<string, unknown>) } : {}
        const tenantId = resolveLeaveRequestTenantId(ctx)
        const singleOrgId = resolveSingleLeaveRequestOrganizationId(ctx)
        const visibleOrgIds = resolveVisibleLeaveRequestOrganizationIds(ctx)
        const rawCamelOrg = payload.organizationId
        const rawSnakeOrg = payload.organization_id
        const parsePayloadOrgId = (value: unknown): string | null => {
          if (value === undefined || value === null || value === '') return null
          if (typeof value !== 'string' || !uuidRegex.test(value.trim())) {
            throw new CrudHttpError(400, {
              error: translate('staff.leaveRequests.errors.invalidOrganization', 'Invalid organization.'),
            })
          }
          return value.trim()
        }
        const camelOrgId = parsePayloadOrgId(rawCamelOrg)
        const snakeOrgId = parsePayloadOrgId(rawSnakeOrg)
        if (camelOrgId && snakeOrgId && camelOrgId !== snakeOrgId) {
          throw new CrudHttpError(400, {
            error: translate('staff.leaveRequests.errors.invalidOrganization', 'Invalid organization.'),
          })
        }
        const payloadOrgId = camelOrgId ?? snakeOrgId
        const targetOrganizationId = payloadOrgId ?? singleOrgId

        if (!targetOrganizationId) {
          const multiAccess = await resolveMultiOrgLeaveRequestAccess(ctx)
          if (multiAccess.manageOrgIds?.length === 0 && multiAccess.sendOrgIds?.length === 0) {
            throw new CrudHttpError(403, { error: translate('staff.leaveRequests.errors.forbidden', 'Forbidden') })
          }
          return parseScopedCommandInput(staffLeaveRequestCreateSchema, payload, ctx, translate)
        }

        if (Array.isArray(visibleOrgIds) && !visibleOrgIds.includes(targetOrganizationId)) {
          throw new CrudHttpError(403, { error: translate('staff.leaveRequests.errors.forbidden', 'Forbidden') })
        }

        const access = await resolveLeaveRequestAccessForOrganization(ctx, tenantId, targetOrganizationId)
        if (!access.canManage && !access.canSend) {
          throw new CrudHttpError(403, { error: translate('staff.leaveRequests.errors.forbidden', 'Forbidden') })
        }
        const actorUserId = resolveActorUserId(ctx)
        if (actorUserId) payload.submittedByUserId = actorUserId
        if (!access.canManage) {
          if (!access.memberId) {
            throw new CrudHttpError(400, { error: translate('staff.leaveRequests.errors.profileRequired', 'Create your profile first.') })
          }
          payload.memberId = access.memberId
        }
        payload.organizationId = targetOrganizationId
        delete payload.organization_id
        return parseScopedCommandInput(staffLeaveRequestCreateSchema, payload, ctx, translate)
      },
      response: ({ result }) => ({ id: result?.requestId ?? null }),
      status: 201,
    },
    update: {
      commandId: 'staff.leave-requests.update',
      schema: rawBodySchema,
      mapInput: async ({ raw, ctx }) => {
        const { translate } = await resolveTranslations()
        const singleOrgId = resolveSingleLeaveRequestOrganizationId(ctx)
        const parsed = parseScopedCommandInput(
          staffLeaveRequestUpdateSchema,
          raw ?? {},
          ctx,
          translate,
          { requireOrganization: false },
        )
        const error = translate('staff.leaveRequests.errors.forbidden', 'Forbidden')
        const tenantId = resolveLeaveRequestTenantId(ctx)

        if (singleOrgId) {
          const access = await resolveLeaveRequestAccessForOrganization(ctx, tenantId, singleOrgId)
          if (!access.canManage && !access.canSend) {
            throw new CrudHttpError(403, { error })
          }
          if (!access.canManage || isPersonalLeaveRequest(ctx.request)) {
            if (parsed.memberId && parsed.memberId !== access.memberId) {
              throw new CrudHttpError(403, { error })
            }
            await assertOwnLeaveRequest(ctx, parsed.id, access.memberId, error, singleOrgId)
          }
          return parsed
        }

        const existing = await loadLeaveRequestForWrite(ctx, parsed.id)
        if (!existing) {
          const multiAccess = await resolveMultiOrgLeaveRequestAccess(ctx)
          if (multiAccess.manageOrgIds?.length === 0 && multiAccess.sendOrgIds?.length === 0) {
            throw new CrudHttpError(403, { error })
          }
          throw new CrudHttpError(404, {
            error: translate('staff.leaveRequests.errors.notFound', 'Leave request not found.'),
          })
        }

        const access = await resolveLeaveRequestAccessForOrganization(ctx, tenantId, existing.organizationId)
        if (!access.canManage && !access.canSend) {
          throw new CrudHttpError(403, { error })
        }
        if (!access.canManage || isPersonalLeaveRequest(ctx.request)) {
          const existingMemberId = extractLeaveRequestMemberId(existing)
          if (
            !access.memberId
            || existingMemberId !== access.memberId
            || (parsed.memberId && parsed.memberId !== access.memberId)
          ) {
            throw new CrudHttpError(403, { error })
          }
        }
        return parsed
      },
      response: () => ({ ok: true }),
    },
    delete: {
      commandId: 'staff.leave-requests.delete',
      schema: rawBodySchema,
      mapInput: async ({ parsed, ctx }) => {
        const { translate } = await resolveTranslations()
        const id = resolveCrudRecordId(parsed, ctx, translate)
        const error = translate('staff.leaveRequests.errors.forbidden', 'Forbidden')
        const tenantId = resolveLeaveRequestTenantId(ctx)
        const singleOrgId = resolveSingleLeaveRequestOrganizationId(ctx)

        if (singleOrgId) {
          const access = await resolveLeaveRequestAccessForOrganization(ctx, tenantId, singleOrgId)
          if (!access.canManage && !access.canSend) {
            throw new CrudHttpError(403, { error })
          }
          if (!access.canManage || isPersonalLeaveRequest(ctx.request)) {
            await assertOwnLeaveRequest(ctx, id, access.memberId, error, singleOrgId)
          }
          return { id }
        }

        const existing = await loadLeaveRequestForWrite(ctx, id)
        if (!existing) {
          const multiAccess = await resolveMultiOrgLeaveRequestAccess(ctx)
          if (multiAccess.manageOrgIds?.length === 0 && multiAccess.sendOrgIds?.length === 0) {
            throw new CrudHttpError(403, { error })
          }
          throw new CrudHttpError(404, {
            error: translate('staff.leaveRequests.errors.notFound', 'Leave request not found.'),
          })
        }

        const access = await resolveLeaveRequestAccessForOrganization(ctx, tenantId, existing.organizationId)
        if (!access.canManage && !access.canSend) {
          throw new CrudHttpError(403, { error })
        }
        if (!access.canManage || isPersonalLeaveRequest(ctx.request)) {
          const existingMemberId = extractLeaveRequestMemberId(existing)
          if (!access.memberId || existingMemberId !== access.memberId) {
            throw new CrudHttpError(403, { error })
          }
        }
        return { id }
      },
      response: () => ({ ok: true }),
    },
  },
})

export const GET = crud.GET
export const POST = crud.POST
export const PUT = crud.PUT
export const DELETE = crud.DELETE

const leaveRequestListItemSchema = z.object({
  id: z.string().uuid().nullable().optional(),
  organization_id: z.string().uuid().nullable().optional(),
  tenant_id: z.string().uuid().nullable().optional(),
  member_id: z.string().uuid().nullable().optional(),
  start_date: z.string().nullable().optional(),
  end_date: z.string().nullable().optional(),
  timezone: z.string().nullable().optional(),
  status: z.enum(['pending', 'approved', 'rejected']).nullable().optional(),
  unavailability_reason_entry_id: z.string().uuid().nullable().optional(),
  unavailability_reason_value: z.string().nullable().optional(),
  note: z.string().nullable().optional(),
  decision_comment: z.string().nullable().optional(),
  submitted_by_user_id: z.string().uuid().nullable().optional(),
  decided_by_user_id: z.string().uuid().nullable().optional(),
  decided_at: z.string().nullable().optional(),
  created_at: z.string().nullable().optional(),
  updated_at: z.string().nullable().optional(),
  member: z
    .object({
      id: z.string().uuid().nullable().optional(),
      displayName: z.string().nullable().optional(),
      userId: z.string().uuid().nullable().optional(),
    })
    .nullable()
    .optional(),
})

const leaveRequestListResponseSchema = createPagedListResponseSchema(leaveRequestListItemSchema).extend({
  viewer: z
    .object({
      canManage: z.boolean(),
      canSend: z.boolean(),
      canView: z.boolean(),
      memberId: z.string().uuid().nullable(),
    })
    .optional(),
})

export const openApi = createStaffCrudOpenApi({
  resourceName: 'Leave request',
  pluralName: 'Leave requests',
  querySchema: listSchema,
  listResponseSchema: leaveRequestListResponseSchema,
  create: {
    schema: staffLeaveRequestCreateSchema,
    description: 'Creates a leave request for a staff member.',
  },
  update: {
    schema: staffLeaveRequestUpdateSchema,
    responseSchema: defaultOkResponseSchema,
    description: 'Updates a leave request by id. With mine=true, the request must belong to the signed-in user.',
  },
  del: {
    schema: staffLeaveRequestDecisionSchema.pick({ id: true }),
    responseSchema: defaultOkResponseSchema,
    description: 'Deletes a leave request by id. With mine=true, the request must belong to the signed-in user.',
  },
})
