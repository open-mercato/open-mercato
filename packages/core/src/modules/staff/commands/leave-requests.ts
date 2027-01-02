import { randomUUID } from 'crypto'
import type {
  CommandHandler,
  CommandReplayOperation,
  CommandRuntimeContext,
  CommandUndoLogEntry,
} from '@open-mercato/shared/lib/commands'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import { LockMode } from '@mikro-orm/core'
import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import { CrudHttpError, forbidden } from '@open-mercato/shared/lib/crud/errors'
import { enforceCommandOptimisticLockWithGuards } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { emitCrudSideEffects, emitCrudUndoSideEffects, buildChanges } from '@open-mercato/shared/lib/commands/helpers'
import { makeCreateRedo } from '@open-mercato/shared/lib/commands/redo'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import type { CrudIndexerConfig } from '@open-mercato/shared/lib/crud/types'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import { resolveFeatureScopedOrganizationIds } from '@open-mercato/core/modules/directory/utils/organizationScope'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import { invalidateCrudCache } from '@open-mercato/shared/lib/crud/cache'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { PlannerAvailabilityRule } from '@open-mercato/core/modules/planner/data/entities'
import { zonedDayBounds } from '@open-mercato/core/modules/planner/lib/availabilityTimezone'
import { StaffLeaveRequest, StaffTeamMember, type StaffLeaveRequestStatus } from '../data/entities'
import {
  exceedsStaffLeaveRequestMaxDays,
  staffLeaveRequestCreateSchema,
  staffLeaveRequestDecisionSchema,
  staffLeaveRequestUpdateSchema,
  type StaffLeaveRequestCreateInput,
  type StaffLeaveRequestDecisionInput,
  type StaffLeaveRequestUpdateInput,
} from '../data/validators'
import {
  applyScopeToWhere,
  commandActorScope,
  commandInputScope,
  ensureOrganizationScope,
  ensureTenantScope,
  explicitStaffCommandScope,
  extractUndoPayload,
  hasStaffReplayFeature,
  isStaffReplaySystemActor,
  normalizeStaffReplayId,
  requireTeamMember,
  resolveStaffReplayEm,
  resolveConsistentStaffReplayId,
  resolveStaffReplayInputRecord,
  resolveStaffReplayScope,
  scopeForDecryption,
  scopedStaffSnapshotWhere,
  staffSnapshotDecryptionScope,
  staffSnapshotScopeFromContext,
  staffSnapshotScopeFromSnapshot,
  throwStaffReplayForbidden,
  type StaffSnapshotScope,
} from './shared'
import { getOwnStaffMemberIds } from '../lib/staffMemberResolver'
import { E } from '#generated/entities.ids.generated'
import { resolveNotificationService } from '../../notifications/lib/notificationService'
import { buildFeatureNotificationFromType, buildNotificationFromType } from '../../notifications/lib/notificationBuilder'
import { notificationTypes } from '../notifications'
import { staffLeaveRequestCrudEvents } from '../lib/crud'
import { plannerAvailabilityRuleCrudEvents } from '../../planner/lib/crud'
import { isStaffOptionalPeerEnabled } from '../lib/optionalModules'

const leaveRequestCrudIndexer: CrudIndexerConfig<StaffLeaveRequest> = {
  entityType: E.staff.staff_leave_request,
}

function availabilityRuleCrudIndexer(): CrudIndexerConfig<PlannerAvailabilityRule> {
  return {
    entityType: E.planner.planner_availability_rule,
    cacheAliases: ['planner.availability'],
  }
}

type LeaveRequestSnapshot = {
  id: string
  tenantId: string
  organizationId: string
  memberId: string
  startDate: string
  endDate: string
  timezone: string
  status: StaffLeaveRequestStatus
  unavailabilityReasonEntryId: string | null
  unavailabilityReasonValue: string | null
  note: string | null
  decisionComment: string | null
  submittedByUserId: string | null
  decidedByUserId: string | null
  decidedAt: string | null
  deletedAt: string | null
  createdAt: string | null
  updatedAt: string | null
}

type LeaveRequestUndoPayload = {
  before?: LeaveRequestSnapshot | null
  after?: LeaveRequestSnapshot | null
  availabilityRuleIds?: string[]
}

function parseUuidCandidate(value: string | null | undefined): string | null {
  if (!value) return null
  const uuidRegex = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-5][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$/
  return uuidRegex.test(value) ? value : null
}

function resolveAuthUserId(ctx: { auth?: { sub?: string | null; isApiKey?: boolean } | null }): string | null {
  if (!ctx.auth || ctx.auth.isApiKey) return null
  return parseUuidCandidate(ctx.auth.sub ?? null)
}

type LeaveDecisionScope = {
  permittedOrganizationIds: readonly string[] | null
}

function resolveLeaveDecisionTargetScope(ctx: CommandRuntimeContext): {
  tenantId: string | null
  singleOrganizationId: string | null
  visibleOrganizationIds: readonly string[] | null
  isExplicitlyEmpty: boolean
} {
  const tenantId = ctx.organizationScope?.tenantId ?? ctx.auth?.tenantId ?? null
  if (
    isExplicitlyEmptyOrganizationScope(ctx.organizationScope)
    || (Array.isArray(ctx.organizationIds) && ctx.organizationIds.length === 0)
  ) {
    return { tenantId, singleOrganizationId: null, visibleOrganizationIds: [], isExplicitlyEmpty: true }
  }
  const visibleOrganizationIds = Array.isArray(ctx.organizationScope?.filterIds)
    ? ctx.organizationScope.filterIds
    : Array.isArray(ctx.organizationIds)
      ? ctx.organizationIds
      : null
  if (visibleOrganizationIds && visibleOrganizationIds.length === 0) {
    return { tenantId, singleOrganizationId: null, visibleOrganizationIds: [], isExplicitlyEmpty: true }
  }
  if (visibleOrganizationIds && visibleOrganizationIds.length > 1) {
    return { tenantId, singleOrganizationId: null, visibleOrganizationIds, isExplicitlyEmpty: false }
  }
  const singleOrganizationId =
    ctx.selectedOrganizationId
    ?? ctx.organizationScope?.selectedId
    ?? (visibleOrganizationIds?.length === 1 ? visibleOrganizationIds[0] : null)
    ?? (!ctx.organizationScope && !ctx.organizationIds ? ctx.auth?.orgId ?? null : null)
  return {
    tenantId,
    singleOrganizationId,
    visibleOrganizationIds: singleOrganizationId ? [singleOrganizationId] : visibleOrganizationIds,
    isExplicitlyEmpty: false,
  }
}

function buildLeaveDecisionLookupScope(
  ctx: CommandRuntimeContext,
  decisionScope: LeaveDecisionScope,
): ReturnType<typeof explicitStaffCommandScope> {
  const actorScope = commandActorScope(ctx)
  const permitted = decisionScope.permittedOrganizationIds
  return {
    tenantId: actorScope.tenantId,
    organizationId: permitted && permitted.length === 1 ? permitted[0] : null,
    requireTenant: actorScope.requireTenant,
    requireOrganization: permitted !== null,
  }
}

async function requireLeaveDecisionPermission(
  ctx: CommandRuntimeContext,
): Promise<LeaveDecisionScope> {
  const auth = ctx.auth
  const { tenantId, singleOrganizationId, visibleOrganizationIds, isExplicitlyEmpty } =
    resolveLeaveDecisionTargetScope(ctx)
  if (!isExplicitlyEmpty && auth?.sub && tenantId) {
    const rbac = ctx.container.resolve<RbacService | null>('rbacService')
    if (rbac) {
      if (singleOrganizationId) {
        if (await rbac.userHasAllFeatures(auth.sub, ['staff.leave_requests.manage'], { tenantId, organizationId: singleOrganizationId })) {
          return { permittedOrganizationIds: [singleOrganizationId] }
        }
      } else if (typeof rbac.resolveFeatureOrganizationAccess === 'function') {
        const em = ctx.container.resolve<EntityManager | null>('em')
        if (em) {
          const featureOrganizationIds = await resolveFeatureScopedOrganizationIds({
            em: em.fork(),
            rbac,
            subject: auth.sub,
            tenantId,
            organizationIds: visibleOrganizationIds ? [...visibleOrganizationIds] : null,
            requiredFeatures: ['staff.leave_requests.manage'],
          })
          if (featureOrganizationIds === null) {
            if (visibleOrganizationIds === null || visibleOrganizationIds.length > 0) {
              return { permittedOrganizationIds: visibleOrganizationIds }
            }
          } else if (featureOrganizationIds.length > 0) {
            return { permittedOrganizationIds: featureOrganizationIds }
          }
        }
      }
    }
  }
  const { translate } = await resolveTranslations()
  throw forbidden(translate('staff.leaveRequests.errors.forbidden', 'Forbidden'))
}

async function verifyLeaveDecisionPermissionForOrganization(
  ctx: CommandRuntimeContext,
  organizationId: string,
  decisionScope: LeaveDecisionScope,
): Promise<void> {
  if (
    decisionScope.permittedOrganizationIds !== null
    && !decisionScope.permittedOrganizationIds.includes(organizationId)
  ) {
    const { translate } = await resolveTranslations()
    throw forbidden(translate('staff.leaveRequests.errors.forbidden', 'Forbidden'))
  }
  const auth = ctx.auth
  const tenantId = ctx.organizationScope?.tenantId ?? auth?.tenantId ?? null
  const rbac = ctx.container.resolve<RbacService | null>('rbacService')
  if (
    !auth?.sub
    || !tenantId
    || !rbac
    || !(await rbac.userHasAllFeatures(auth.sub, ['staff.leave_requests.manage'], { tenantId, organizationId }))
  ) {
    const { translate } = await resolveTranslations()
    throw forbidden(translate('staff.leaveRequests.errors.forbidden', 'Forbidden'))
  }
}

function formatDateKey(value: Date): string {
  const year = value.getUTCFullYear()
  const month = String(value.getUTCMonth() + 1).padStart(2, '0')
  const day = String(value.getUTCDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

function listDateKeysInRange(start: Date, end: Date): string[] {
  const dates: string[] = []
  const current = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate()))
  const last = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate()))
  while (current <= last) {
    dates.push(formatDateKey(current))
    current.setUTCDate(current.getUTCDate() + 1)
  }
  return dates
}

function formatDuration(minutes: number): string {
  const clamped = Math.max(1, minutes)
  const hours = Math.floor(clamped / 60)
  const mins = clamped % 60
  if (hours > 0 && mins > 0) return `PT${hours}H${mins}M`
  if (hours > 0) return `PT${hours}H`
  return `PT${mins}M`
}

function buildAvailabilityRrule(start: Date, end: Date): string {
  const dtStart = start.toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z'
  const durationMinutes = Math.max(1, Math.round((end.getTime() - start.getTime()) / 60000))
  const duration = formatDuration(durationMinutes)
  return `DTSTART:${dtStart}\nDURATION:${duration}\nRRULE:FREQ=DAILY;COUNT=1`
}

function buildFullDayRrule(date: string, timeZone: string): string | null {
  const bounds = zonedDayBounds(date, timeZone)
  if (!bounds) return null
  return buildAvailabilityRrule(bounds.start, bounds.end)
}

async function loadLeaveRequestSnapshot(em: EntityManager, id: string, scope?: StaffSnapshotScope | null): Promise<LeaveRequestSnapshot | null> {
  const request = await findOneWithDecryption(
    em,
    StaffLeaveRequest,
    scopedStaffSnapshotWhere(id, scope),
    undefined,
    staffSnapshotDecryptionScope(scope),
  )
  if (!request) return null
  const memberId = typeof request.member === 'string' ? request.member : request.member.id
  return {
    id: request.id,
    tenantId: request.tenantId,
    organizationId: request.organizationId,
    memberId,
    startDate: request.startDate.toISOString(),
    endDate: request.endDate.toISOString(),
    timezone: request.timezone,
    status: request.status,
    unavailabilityReasonEntryId: request.unavailabilityReasonEntryId ?? null,
    unavailabilityReasonValue: request.unavailabilityReasonValue ?? null,
    note: request.note ?? null,
    decisionComment: request.decisionComment ?? null,
    submittedByUserId: request.submittedByUserId ?? null,
    decidedByUserId: request.decidedByUserId ?? null,
    decidedAt: request.decidedAt ? request.decidedAt.toISOString() : null,
    deletedAt: request.deletedAt ? request.deletedAt.toISOString() : null,
    createdAt: request.createdAt ? request.createdAt.toISOString() : null,
    updatedAt: request.updatedAt ? request.updatedAt.toISOString() : null,
  }
}

function leaveRequestSeedFromSnapshot(snapshot: LeaveRequestSnapshot): Record<string, unknown> {
  return {
    id: snapshot.id,
    tenantId: snapshot.tenantId,
    organizationId: snapshot.organizationId,
    member: snapshot.memberId,
    startDate: new Date(snapshot.startDate),
    endDate: new Date(snapshot.endDate),
    timezone: snapshot.timezone,
    status: snapshot.status,
    unavailabilityReasonEntryId: snapshot.unavailabilityReasonEntryId ?? null,
    unavailabilityReasonValue: snapshot.unavailabilityReasonValue ?? null,
    note: snapshot.note ?? null,
    decisionComment: snapshot.decisionComment ?? null,
    submittedByUserId: snapshot.submittedByUserId ?? null,
    decidedByUserId: snapshot.decidedByUserId ?? null,
    decidedAt: snapshot.decidedAt ? new Date(snapshot.decidedAt) : null,
    createdAt: snapshot.createdAt ? new Date(snapshot.createdAt) : new Date(),
    updatedAt: new Date(),
    deletedAt: null,
  }
}

const LEAVE_REQUEST_WRITE_LOCK = { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true } as const

function nextUpdatedAt(previous?: Date | null, now = new Date()): Date {
  const prevMs = previous instanceof Date ? previous.getTime() : NaN
  if (Number.isFinite(prevMs) && now.getTime() <= prevMs) {
    return new Date(prevMs + 1)
  }
  return now
}

function resolveLeaveRequestMutationLookup(ctx: CommandRuntimeContext): {
  scope: ReturnType<typeof explicitStaffCommandScope>
  multiOrgFilterIds: readonly string[] | null
} {
  if (ctx.auth?.isSuperAdmin === true || ctx.systemActor === true) {
    return { scope: commandActorScope(ctx), multiOrgFilterIds: null }
  }
  const { tenantId, singleOrganizationId, visibleOrganizationIds, isExplicitlyEmpty } =
    resolveLeaveDecisionTargetScope(ctx)
  if (isExplicitlyEmpty) {
    return {
      scope: { tenantId, organizationId: null, requireTenant: true, requireOrganization: true },
      multiOrgFilterIds: [],
    }
  }
  if (singleOrganizationId) {
    return {
      scope: { tenantId, organizationId: singleOrganizationId, requireTenant: true, requireOrganization: true },
      multiOrgFilterIds: null,
    }
  }
  if (visibleOrganizationIds && visibleOrganizationIds.length > 0) {
    return {
      scope: { tenantId, organizationId: null, requireTenant: true, requireOrganization: true },
      multiOrgFilterIds: visibleOrganizationIds,
    }
  }
  const organizationUnrestricted = tenantId !== null && ctx.organizationScope?.allowedIds === null
  return {
    scope: {
      tenantId,
      organizationId: null,
      requireTenant: true,
      requireOrganization: !organizationUnrestricted,
    },
    multiOrgFilterIds: null,
  }
}

async function requireLeaveRequest(
  em: EntityManager,
  id: string,
  scope: ReturnType<typeof explicitStaffCommandScope>,
  multiOrgFilterIds: readonly string[] | null = null,
  options?: { lockMode?: LockMode; refresh?: boolean },
): Promise<StaffLeaveRequest> {
  if (multiOrgFilterIds && multiOrgFilterIds.length === 0) {
    const { translate } = await resolveTranslations()
    throw new CrudHttpError(404, {
      error: translate('staff.leaveRequests.errors.notFound', 'Leave request not found.'),
    })
  }
  const where = applyScopeToWhere<StaffLeaveRequest>({ id, deletedAt: null }, scope) as Record<string, unknown>
  if (scope.organizationId === null && multiOrgFilterIds && multiOrgFilterIds.length > 0) {
    where.organizationId = multiOrgFilterIds.length === 1 ? multiOrgFilterIds[0] : { $in: [...multiOrgFilterIds] }
  }
  const request = await findOneWithDecryption(
    em,
    StaffLeaveRequest,
    where as FilterQuery<StaffLeaveRequest>,
    options,
    scopeForDecryption(scope),
  )
  if (request) return request
  const { translate } = await resolveTranslations()
  throw new CrudHttpError(404, {
    error: translate('staff.leaveRequests.errors.notFound', 'Leave request not found.'),
  })
}

async function ensurePendingStatus(request: StaffLeaveRequest): Promise<void> {
  if (request.status === 'pending') return
  const { translate } = await resolveTranslations()
  throw new CrudHttpError(400, {
    error: translate('staff.leaveRequests.errors.alreadyFinalized', 'Leave request is already finalized.'),
  })
}

async function throwDateRangeError(key: string, fallback: string): Promise<never> {
  const { translate } = await resolveTranslations()
  const message = translate(key, fallback)
  throw new CrudHttpError(400, {
    error: message,
    fieldErrors: { endDate: message },
    details: [{ path: ['endDate'], message, code: 'custom', origin: 'validation' }],
  })
}

async function ensureDateRangeWithinMaximum(request: StaffLeaveRequest): Promise<void> {
  if (!exceedsStaffLeaveRequestMaxDays(request.startDate, request.endDate)) return
  await throwDateRangeError('staff.leaveRequests.errors.dateRangeTooLong', 'Leave request cannot span more than 366 days.')
}

async function ensureValidDateRange(request: StaffLeaveRequest): Promise<void> {
  if (request.endDate.getTime() < request.startDate.getTime()) {
    await throwDateRangeError('staff.leaveRequests.errors.invalidDateRange', 'End date must be after start date.')
  }
  await ensureDateRangeWithinMaximum(request)
}

async function ensureUndoablePending(request: StaffLeaveRequest): Promise<void> {
  if (request.status === 'pending') return
  const { translate } = await resolveTranslations()
  throw new CrudHttpError(409, {
    error: translate(
      'staff.leaveRequests.errors.undoAfterDecision',
      'This leave request has already been approved or rejected and can no longer be undone. Undo the decision first.',
    ),
  })
}

async function requireUndoMember(em: EntityManager, snapshot: LeaveRequestSnapshot): Promise<StaffTeamMember> {
  const scope = explicitStaffCommandScope(snapshot.tenantId, snapshot.organizationId)
  const member = await findOneWithDecryption(
    em,
    StaffTeamMember,
    applyScopeToWhere<StaffTeamMember>({ id: snapshot.memberId, deletedAt: null }, scope),
    undefined,
    scopeForDecryption(scope),
  )
  if (member) return member
  const { translate } = await resolveTranslations()
  throw new CrudHttpError(409, {
    error: translate(
      'staff.leaveRequests.errors.undoMemberMissing',
      'The original team member of this leave request no longer exists, so the change cannot be undone.',
    ),
  })
}

async function createUnavailabilityRules(params: {
  em: EntityManager
  tenantId: string
  organizationId: string
  memberId: string
  timezone: string
  dates: string[]
  note: string | null
  reasonEntryId: string | null
  reasonValue: string | null
}): Promise<string[]> {
  const now = new Date()
  const createdIds: string[] = []
  params.dates.forEach((date) => {
    const rrule = buildFullDayRrule(date, params.timezone)
    if (!rrule) return
    const ruleId = randomUUID()
    const rule = params.em.create(PlannerAvailabilityRule, {
      id: ruleId,
      tenantId: params.tenantId,
      organizationId: params.organizationId,
      subjectType: 'member',
      subjectId: params.memberId,
      timezone: params.timezone,
      rrule,
      exdates: [],
      kind: 'unavailability',
      note: params.note,
      unavailabilityReasonEntryId: params.reasonEntryId,
      unavailabilityReasonValue: params.reasonValue,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    })
    params.em.persist(rule)
    createdIds.push(ruleId)
  })
  return createdIds
}

async function invalidateAvailabilityCache(params: {
  container: CommandRuntimeContext['container']
  tenantId: string | null
  organizationId: string | null
  ruleIds: string[]
}) {
  if (!params.ruleIds.length) return
  const resource = 'planner.availability'
  const fallbackTenant = params.tenantId ?? null
  for (const ruleId of params.ruleIds) {
    await invalidateCrudCache(
      params.container,
      resource,
      { id: ruleId, organizationId: params.organizationId, tenantId: params.tenantId },
      fallbackTenant,
      'updated',
    )
  }
}

function isLeaveRequestSnapshot(value: unknown): value is LeaveRequestSnapshot {
  if (!value || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  return (
    typeof record.id === 'string'
    && typeof record.tenantId === 'string'
    && typeof record.organizationId === 'string'
    && typeof record.memberId === 'string'
  )
}

async function evaluateLeaveRequestReplayAccess(params: {
  operation: CommandReplayOperation
  input?: unknown
  ctx: CommandRuntimeContext
  logEntry: CommandUndoLogEntry
  em?: unknown
}): Promise<boolean> {
  const { operation, input, ctx, logEntry, em } = params
  if (isStaffReplaySystemActor(ctx)) return true
  const userId = normalizeStaffReplayId(ctx.auth?.sub)
  if (!userId) return false

  const payload = extractUndoPayload<LeaveRequestUndoPayload>(logEntry)
  const before = payload?.before
    ?? (isLeaveRequestSnapshot(logEntry.snapshotBefore) ? logEntry.snapshotBefore : null)
  const after = payload?.after
    ?? (isLeaveRequestSnapshot(logEntry.snapshotAfter) ? logEntry.snapshotAfter : null)
  const inputRecord = resolveStaffReplayInputRecord(logEntry, input)

  const scope = resolveStaffReplayScope(
    ctx,
    before?.tenantId ?? after?.tenantId ?? logEntry.tenantId ?? inputRecord?.tenantId ?? ctx.auth?.tenantId,
    before?.organizationId ?? after?.organizationId ?? logEntry.organizationId ?? inputRecord?.organizationId,
  )
  if (!scope) return false

  if (ctx.auth?.isApiKey === true) return false
  const replayEm = resolveStaffReplayEm(ctx, em)
  if (await hasStaffReplayFeature(ctx, 'staff.leave_requests.manage', scope, replayEm)) {
    return true
  }

  const canSend =
    (await hasStaffReplayFeature(ctx, 'staff.leave_requests.send', scope, replayEm))
    || (await hasStaffReplayFeature(ctx, 'staff.my_leave_requests.send', scope, replayEm))
  if (!canSend) return false

  const ownMemberIds = await getOwnStaffMemberIds(replayEm, userId, scope.tenantId, scope.organizationId)
  if (ownMemberIds.length === 0) return false

  const requestIdResult = resolveConsistentStaffReplayId({
    operation,
    inputId: inputRecord?.id,
    canonicalIds: [before?.id, after?.id, logEntry.resourceId],
  })
  if (!requestIdResult.ok) return false
  const requestId = requestIdResult.id
  const liveRequest = requestId
    ? await findOneWithDecryption(
        replayEm,
        StaffLeaveRequest,
        { id: requestId, tenantId: scope.tenantId, organizationId: scope.organizationId },
        undefined,
        scope,
      )
    : null

  const memberIds = new Set<string>()
  const liveMemberId = liveRequest
    ? (typeof liveRequest.member === 'string' ? liveRequest.member : liveRequest.member?.id ?? null)
    : null
  if (liveMemberId) memberIds.add(liveMemberId)
  if (before?.memberId) memberIds.add(before.memberId)
  if (after?.memberId) memberIds.add(after.memberId)
  if (operation === 'redo') {
    const inputMemberId = normalizeStaffReplayId(inputRecord?.memberId)
    if (inputMemberId) memberIds.add(inputMemberId)
  }

  if (memberIds.size === 0) return false
  for (const memberId of memberIds) {
    if (!ownMemberIds.includes(memberId)) return false
  }
  return true
}


const leaveRequestReplayAuthorization = {
  features: [
    ['staff.leave_requests.manage'],
    ['staff.leave_requests.send'],
    ['staff.my_leave_requests.send'],
  ] as const,
}

const authorizeLeaveRequestReplay = async (params: {
  operation: CommandReplayOperation
  input?: unknown
  ctx: CommandRuntimeContext
  logEntry: CommandUndoLogEntry
}): Promise<void> => {
  const allowed = await evaluateLeaveRequestReplayAccess(params)
  if (!allowed) await throwStaffReplayForbidden('staff.leaveRequests.errors.forbidden', 'Forbidden')
}

const createLeaveRequestCommand: CommandHandler<StaffLeaveRequestCreateInput, { requestId: string }> = {
  id: 'staff.leave-requests.create',
  replayAuthorization: leaveRequestReplayAuthorization,
  authorizeReplay: authorizeLeaveRequestReplay,
  async execute(rawInput, ctx) {
    const parsed = staffLeaveRequestCreateSchema.parse(rawInput)
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)
    const scope = commandInputScope(ctx, parsed.tenantId, parsed.organizationId)

    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const member = await requireTeamMember(em, parsed.memberId, scope)
    ensureTenantScope(ctx, member.tenantId)
    ensureOrganizationScope(ctx, member.organizationId)

    const submittedByUserId = resolveAuthUserId(ctx)
    const now = new Date()
    const request = em.create(StaffLeaveRequest, {
      tenantId: parsed.tenantId,
      organizationId: parsed.organizationId,
      member,
      startDate: parsed.startDate,
      endDate: parsed.endDate,
      timezone: parsed.timezone,
      status: 'pending',
      unavailabilityReasonEntryId: parsed.unavailabilityReasonEntryId ?? null,
      unavailabilityReasonValue: parsed.unavailabilityReasonValue ?? null,
      note: parsed.note ?? null,
      decisionComment: null,
      submittedByUserId,
      decidedByUserId: null,
      decidedAt: null,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    })
    em.persist(request)
    await em.flush()

    const de = (ctx.container.resolve('dataEngine') as DataEngine)
    await emitCrudSideEffects({
      dataEngine: de,
      action: 'created',
      entity: request,
      identifiers: {
        id: request.id,
        organizationId: request.organizationId,
        tenantId: request.tenantId,
      },
      events: staffLeaveRequestCrudEvents,
      indexer: leaveRequestCrudIndexer,
    })

    // Create notification for users who can approve/reject leave requests
    try {
      const notificationService = resolveNotificationService(ctx.container)
      const typeDef = notificationTypes.find((type) => type.type === 'staff.leave_request.pending')
      if (typeDef) {
        const memberName = member.displayName || 'Team member'
        const startDateStr = request.startDate.toLocaleDateString()
        const endDateStr = request.endDate.toLocaleDateString()

        const notificationInput = buildFeatureNotificationFromType(typeDef, {
          requiredFeature: 'staff.leave_requests.manage',
          bodyVariables: {
            memberName,
            startDate: startDateStr,
            endDate: endDateStr,
          },
          sourceEntityType: 'staff:leave_request',
          sourceEntityId: request.id,
          linkHref: `/backend/staff/leave-requests/${request.id}`,
        })

        await notificationService.createForFeature(notificationInput, {
          tenantId: request.tenantId,
          organizationId: request.organizationId,
        })
      }
    } catch {
      // Notification creation is non-critical, don't fail the command
    }

    return { requestId: request.id }
  },
  captureAfter: async (_input, result, ctx) => {
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    return await loadLeaveRequestSnapshot(em, result.requestId, staffSnapshotScopeFromContext(ctx))
  },
  buildLog: async ({ result, ctx }) => {
    const { translate } = await resolveTranslations()
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const snapshot = await loadLeaveRequestSnapshot(em, result.requestId, staffSnapshotScopeFromContext(ctx))
    return {
      actionLabel: translate('staff.audit.leaveRequests.create', 'Create leave request'),
      resourceKind: 'staff.leave_request',
      resourceId: result.requestId,
      parentResourceKind: 'staff.teamMember',
      parentResourceId: snapshot?.memberId ?? null,
      tenantId: snapshot?.tenantId ?? null,
      organizationId: snapshot?.organizationId ?? null,
      snapshotAfter: snapshot ?? null,
      payload: {
        undo: {
          after: snapshot ?? null,
        } satisfies LeaveRequestUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<LeaveRequestUndoPayload>(logEntry)
    const after = payload?.after
    if (!after) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const request = await em.findOne(StaffLeaveRequest, scopedStaffSnapshotWhere(after.id, staffSnapshotScopeFromSnapshot(after)))
    if (!request || request.deletedAt) return
    await ensureUndoablePending(request)
    request.deletedAt = new Date()
    request.updatedAt = new Date()
    await em.flush()

    const de = (ctx.container.resolve('dataEngine') as DataEngine)
    await emitCrudUndoSideEffects({
      dataEngine: de,
      action: 'deleted',
      entity: request,
      identifiers: {
        id: request.id,
        organizationId: request.organizationId,
        tenantId: request.tenantId,
      },
      events: staffLeaveRequestCrudEvents,
      indexer: leaveRequestCrudIndexer,
    })
  },
  redo: makeCreateRedo<StaffLeaveRequest, LeaveRequestSnapshot, StaffLeaveRequestCreateInput, { requestId: string }>({
    entityClass: StaffLeaveRequest,
    getSnapshotId: (snapshot) => snapshot.id,
    seedFromSnapshot: leaveRequestSeedFromSnapshot,
    findRow: ({ em, id, snapshot }) =>
      findOneWithDecryption(
        em,
        StaffLeaveRequest,
        scopedStaffSnapshotWhere(id, staffSnapshotScopeFromSnapshot(snapshot)),
        undefined,
        { tenantId: snapshot.tenantId, organizationId: snapshot.organizationId },
      ),
    buildResult: (entity) => ({ requestId: entity.id }),
    events: staffLeaveRequestCrudEvents,
    indexer: leaveRequestCrudIndexer,
  }),
}

const updateLeaveRequestCommand: CommandHandler<StaffLeaveRequestUpdateInput, { requestId: string }> = {
  id: 'staff.leave-requests.update',
  replayAuthorization: leaveRequestReplayAuthorization,
  authorizeReplay: authorizeLeaveRequestReplay,
  async prepare(rawInput, ctx) {
    const parsed = staffLeaveRequestUpdateSchema.parse(rawInput)
    const em = (ctx.container.resolve('em') as EntityManager)
    const snapshot = await loadLeaveRequestSnapshot(em, parsed.id, staffSnapshotScopeFromContext(ctx))
    return snapshot ? { before: snapshot } : {}
  },
  async execute(rawInput, ctx) {
    const parsed = staffLeaveRequestUpdateSchema.parse(rawInput)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const { scope, multiOrgFilterIds } = resolveLeaveRequestMutationLookup(ctx)

    const request = await em.transactional(async (trx) => {
      const lockedRequest = await requireLeaveRequest(trx, parsed.id, scope, multiOrgFilterIds, LEAVE_REQUEST_WRITE_LOCK)
      ensureTenantScope(ctx, lockedRequest.tenantId)
      ensureOrganizationScope(ctx, lockedRequest.organizationId)
      await enforceCommandOptimisticLockWithGuards(ctx.container, {
        resourceKind: 'staff.leave_request',
        resourceId: lockedRequest.id,
        current: lockedRequest.updatedAt,
        request: ctx.request,
      })
      await ensurePendingStatus(lockedRequest)

      if (parsed.memberId !== undefined) {
        const member = await requireTeamMember(
          trx,
          parsed.memberId,
          explicitStaffCommandScope(lockedRequest.tenantId, lockedRequest.organizationId),
        )
        ensureTenantScope(ctx, member.tenantId)
        ensureOrganizationScope(ctx, member.organizationId)
        lockedRequest.member = member
      }
      if (parsed.startDate !== undefined) lockedRequest.startDate = parsed.startDate
      if (parsed.endDate !== undefined) lockedRequest.endDate = parsed.endDate
      if (parsed.startDate !== undefined || parsed.endDate !== undefined) await ensureValidDateRange(lockedRequest)
      if (parsed.timezone !== undefined) lockedRequest.timezone = parsed.timezone
      if (parsed.unavailabilityReasonEntryId !== undefined) lockedRequest.unavailabilityReasonEntryId = parsed.unavailabilityReasonEntryId ?? null
      if (parsed.unavailabilityReasonValue !== undefined) lockedRequest.unavailabilityReasonValue = parsed.unavailabilityReasonValue ?? null
      if (parsed.note !== undefined) lockedRequest.note = parsed.note ?? null
      lockedRequest.updatedAt = nextUpdatedAt(lockedRequest.updatedAt)
      await trx.flush()
      return lockedRequest
    })

    const de = (ctx.container.resolve('dataEngine') as DataEngine)
    await emitCrudSideEffects({
      dataEngine: de,
      action: 'updated',
      entity: request,
      identifiers: {
        id: request.id,
        organizationId: request.organizationId,
        tenantId: request.tenantId,
      },
      events: staffLeaveRequestCrudEvents,
      indexer: leaveRequestCrudIndexer,
    })

    return { requestId: request.id }
  },
  buildLog: async ({ snapshots, ctx }) => {
    const { translate } = await resolveTranslations()
    const before = snapshots.before as LeaveRequestSnapshot | undefined
    if (!before) return null
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const after = await loadLeaveRequestSnapshot(em, before.id, staffSnapshotScopeFromSnapshot(before))
    const changes = after
      ? buildChanges(before as unknown as Record<string, unknown>, after as unknown as Record<string, unknown>, [
          'memberId',
          'startDate',
          'endDate',
          'timezone',
          'unavailabilityReasonEntryId',
          'unavailabilityReasonValue',
          'note',
        ])
      : {}
    return {
      actionLabel: translate('staff.audit.leaveRequests.update', 'Update leave request'),
      resourceKind: 'staff.leave_request',
      resourceId: before.id,
      parentResourceKind: 'staff.teamMember',
      parentResourceId: before.memberId ?? null,
      tenantId: before.tenantId,
      organizationId: before.organizationId,
      snapshotBefore: before,
      snapshotAfter: after ?? null,
      changes,
      payload: {
        undo: {
          before,
          after: after ?? null,
        } satisfies LeaveRequestUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<LeaveRequestUndoPayload>(logEntry)
    const before = payload?.before
    const after = payload?.after
    if (!before || !after) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const request = await em.findOne(StaffLeaveRequest, scopedStaffSnapshotWhere(after.id, staffSnapshotScopeFromSnapshot(after)))
    if (!request || request.deletedAt) return
    await ensureUndoablePending(request)
    const currentMemberId = typeof request.member === 'string' ? request.member : request.member.id
    if (before.memberId !== currentMemberId) {
      request.member = await requireUndoMember(em, before)
    }
    request.startDate = new Date(before.startDate)
    request.endDate = new Date(before.endDate)
    request.timezone = before.timezone
    request.unavailabilityReasonEntryId = before.unavailabilityReasonEntryId
    request.unavailabilityReasonValue = before.unavailabilityReasonValue
    request.note = before.note
    request.updatedAt = new Date()
    await em.flush()

    const de = (ctx.container.resolve('dataEngine') as DataEngine)
    await emitCrudUndoSideEffects({
      dataEngine: de,
      action: 'updated',
      entity: request,
      identifiers: {
        id: request.id,
        organizationId: request.organizationId,
        tenantId: request.tenantId,
      },
      events: staffLeaveRequestCrudEvents,
      indexer: leaveRequestCrudIndexer,
    })
  },
}

const deleteLeaveRequestCommand: CommandHandler<{ id: string }, { requestId: string }> = {
  id: 'staff.leave-requests.delete',
  replayAuthorization: leaveRequestReplayAuthorization,
  authorizeReplay: authorizeLeaveRequestReplay,
  async execute(rawInput, ctx) {
    const parsed = staffLeaveRequestDecisionSchema.pick({ id: true }).parse(rawInput)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const { scope, multiOrgFilterIds } = resolveLeaveRequestMutationLookup(ctx)

    const request = await em.transactional(async (trx) => {
      const lockedRequest = await requireLeaveRequest(trx, parsed.id, scope, multiOrgFilterIds, LEAVE_REQUEST_WRITE_LOCK)
      ensureTenantScope(ctx, lockedRequest.tenantId)
      ensureOrganizationScope(ctx, lockedRequest.organizationId)
      await enforceCommandOptimisticLockWithGuards(ctx.container, {
        resourceKind: 'staff.leave_request',
        resourceId: lockedRequest.id,
        current: lockedRequest.updatedAt,
        request: ctx.request,
      })
      await ensurePendingStatus(lockedRequest)

      const now = new Date()
      lockedRequest.deletedAt = now
      lockedRequest.updatedAt = nextUpdatedAt(lockedRequest.updatedAt, now)
      await trx.flush()
      return lockedRequest
    })

    const de = (ctx.container.resolve('dataEngine') as DataEngine)
    await emitCrudSideEffects({
      dataEngine: de,
      action: 'deleted',
      entity: request,
      identifiers: {
        id: request.id,
        organizationId: request.organizationId,
        tenantId: request.tenantId,
      },
      events: staffLeaveRequestCrudEvents,
      indexer: leaveRequestCrudIndexer,
    })

    return { requestId: request.id }
  },
  captureAfter: async (_input, result, ctx) => {
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    return await loadLeaveRequestSnapshot(em, result.requestId, staffSnapshotScopeFromContext(ctx))
  },
  buildLog: async ({ result, ctx }) => {
    const { translate } = await resolveTranslations()
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const snapshot = await loadLeaveRequestSnapshot(em, result.requestId, staffSnapshotScopeFromContext(ctx))
    return {
      actionLabel: translate('staff.audit.leaveRequests.delete', 'Delete leave request'),
      resourceKind: 'staff.leave_request',
      resourceId: result.requestId,
      parentResourceKind: 'staff.teamMember',
      parentResourceId: snapshot?.memberId ?? null,
      tenantId: snapshot?.tenantId ?? null,
      organizationId: snapshot?.organizationId ?? null,
      snapshotAfter: snapshot ?? null,
      payload: {
        undo: {
          after: snapshot ?? null,
        } satisfies LeaveRequestUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<LeaveRequestUndoPayload>(logEntry)
    const after = payload?.after
    if (!after) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const request = await em.findOne(StaffLeaveRequest, scopedStaffSnapshotWhere(after.id, staffSnapshotScopeFromSnapshot(after)))
    if (!request) return
    request.deletedAt = null
    request.updatedAt = new Date()
    await em.flush()

    const de = (ctx.container.resolve('dataEngine') as DataEngine)
    await emitCrudUndoSideEffects({
      dataEngine: de,
      action: 'created',
      entity: request,
      identifiers: {
        id: request.id,
        organizationId: request.organizationId,
        tenantId: request.tenantId,
      },
      events: staffLeaveRequestCrudEvents,
      indexer: leaveRequestCrudIndexer,
    })
  },
}

const acceptLeaveRequestCommand: CommandHandler<StaffLeaveRequestDecisionInput, { requestId: string; ruleIds: string[] }> = {
  id: 'staff.leave-requests.accept',
  replayAuthorization: { features: ['staff.leave_requests.manage'] },
  async execute(rawInput, ctx) {
    const decisionScope = await requireLeaveDecisionPermission(ctx)
    const parsed = staffLeaveRequestDecisionSchema.parse(rawInput)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const lookupScope = buildLeaveDecisionLookupScope(ctx, decisionScope)
    const decidedByUserId = resolveAuthUserId(ctx)
    const plannerEnabled = isStaffOptionalPeerEnabled('planner')

    const { request, createdRuleIds } = await em.transactional(async (trx) => {
      const lockedRequest = await requireLeaveRequest(
        trx,
        parsed.id,
        lookupScope,
        decisionScope.permittedOrganizationIds,
        LEAVE_REQUEST_WRITE_LOCK,
      )
      ensureTenantScope(ctx, lockedRequest.tenantId)
      ensureOrganizationScope(ctx, lockedRequest.organizationId)
      await verifyLeaveDecisionPermissionForOrganization(ctx, lockedRequest.organizationId, decisionScope)
      await enforceCommandOptimisticLockWithGuards(ctx.container, {
        resourceKind: 'staff.leave_request',
        resourceId: lockedRequest.id,
        current: lockedRequest.updatedAt,
        request: ctx.request,
      })
      await ensurePendingStatus(lockedRequest)
      await ensureDateRangeWithinMaximum(lockedRequest)

      const memberId = typeof lockedRequest.member === 'string' ? lockedRequest.member : lockedRequest.member.id
      const now = new Date()
      const dates = listDateKeysInRange(lockedRequest.startDate, lockedRequest.endDate)

      lockedRequest.status = 'approved'
      lockedRequest.decisionComment = parsed.decisionComment ?? null
      lockedRequest.decidedByUserId = decidedByUserId
      lockedRequest.decidedAt = now
      lockedRequest.updatedAt = nextUpdatedAt(lockedRequest.updatedAt, now)
      trx.persist(lockedRequest)

      let ruleIds: string[] = []
      if (plannerEnabled) {
        ruleIds = await createUnavailabilityRules({
          em: trx,
          tenantId: lockedRequest.tenantId,
          organizationId: lockedRequest.organizationId,
          memberId,
          timezone: lockedRequest.timezone,
          dates,
          note: lockedRequest.note ?? null,
          reasonEntryId: lockedRequest.unavailabilityReasonEntryId ?? null,
          reasonValue: lockedRequest.unavailabilityReasonValue ?? null,
        })
      }
      await trx.flush()
      return { request: lockedRequest, createdRuleIds: ruleIds }
    })

    const de = (ctx.container.resolve('dataEngine') as DataEngine)
    await emitCrudSideEffects({
      dataEngine: de,
      action: 'updated',
      entity: request,
      identifiers: {
        id: request.id,
        organizationId: request.organizationId,
        tenantId: request.tenantId,
      },
      events: staffLeaveRequestCrudEvents,
      indexer: leaveRequestCrudIndexer,
    })
    if (createdRuleIds.length) {
      const rules = await em.find(PlannerAvailabilityRule, { id: { $in: createdRuleIds } })
      for (const rule of rules) {
        await emitCrudSideEffects({
          dataEngine: de,
          action: 'created',
          entity: rule,
          identifiers: {
            id: rule.id,
            organizationId: rule.organizationId,
            tenantId: rule.tenantId,
          },
          events: plannerAvailabilityRuleCrudEvents,
          indexer: availabilityRuleCrudIndexer(),
        })
      }
    }
    await invalidateAvailabilityCache({
      container: ctx.container,
      tenantId: request.tenantId,
      organizationId: request.organizationId,
      ruleIds: createdRuleIds,
    })

    // Send notification to the requester
    if (request.submittedByUserId) {
      try {
        const notificationService = resolveNotificationService(ctx.container)
        const typeDef = notificationTypes.find((type) => type.type === 'staff.leave_request.approved')
        if (typeDef) {
          const startDateStr = request.startDate.toLocaleDateString()
          const endDateStr = request.endDate.toLocaleDateString()

          const notificationInput = buildNotificationFromType(typeDef, {
            recipientUserId: request.submittedByUserId,
            bodyVariables: {
              startDate: startDateStr,
              endDate: endDateStr,
            },
            sourceEntityType: 'staff:leave_request',
            sourceEntityId: request.id,
            linkHref: `/backend/staff/leave-requests/${request.id}`,
          })

          await notificationService.create(notificationInput, {
            tenantId: request.tenantId,
            organizationId: request.organizationId,
          })
        }
      } catch {
        // Notification creation is non-critical, don't fail the command
      }
    }

    return { requestId: request.id, ruleIds: createdRuleIds }
  },
  buildLog: async ({ result, ctx, snapshots }) => {
    const { translate } = await resolveTranslations()
    const before = snapshots.before as LeaveRequestSnapshot | undefined
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const after = await loadLeaveRequestSnapshot(
      em,
      result.requestId,
      staffSnapshotScopeFromSnapshot(before) ?? staffSnapshotScopeFromContext(ctx),
    )
    return {
      actionLabel: translate('staff.audit.leaveRequests.accept', 'Approve leave request'),
      resourceKind: 'staff.leave_request',
      resourceId: result.requestId,
      parentResourceKind: 'staff.teamMember',
      parentResourceId: after?.memberId ?? before?.memberId ?? null,
      tenantId: after?.tenantId ?? before?.tenantId ?? null,
      organizationId: after?.organizationId ?? before?.organizationId ?? null,
      snapshotBefore: before ?? null,
      snapshotAfter: after ?? null,
      payload: {
        undo: {
          before: before ?? null,
          after: after ?? null,
          availabilityRuleIds: result.ruleIds,
        } satisfies LeaveRequestUndoPayload,
      },
    }
  },
  async prepare(rawInput, ctx) {
    const parsed = staffLeaveRequestDecisionSchema.parse(rawInput)
    const em = (ctx.container.resolve('em') as EntityManager)
    const snapshot = await loadLeaveRequestSnapshot(em, parsed.id, staffSnapshotScopeFromContext(ctx))
    return snapshot ? { before: snapshot } : {}
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<LeaveRequestUndoPayload>(logEntry)
    const before = payload?.before
    const availabilityRuleIds = isStaffOptionalPeerEnabled('planner') ? payload?.availabilityRuleIds ?? [] : []
    if (!before) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const request = await em.findOne(StaffLeaveRequest, scopedStaffSnapshotWhere(before.id, staffSnapshotScopeFromSnapshot(before)))
    if (!request) return

    // Fetch rules before mutating so the query cannot reset unit-of-work tracking
    // between the request scalar mutations and the flush (SPEC-018 Problem 1).
    const rules = availabilityRuleIds.length
      ? await em.find(PlannerAvailabilityRule, { id: { $in: availabilityRuleIds } })
      : []

    await withAtomicFlush(em, [
      () => {
        request.status = before.status
        request.decisionComment = before.decisionComment
        request.decidedByUserId = before.decidedByUserId
        request.decidedAt = before.decidedAt ? new Date(before.decidedAt) : null
        request.updatedAt = new Date()

        if (rules.length) {
          const now = new Date()
          rules.forEach((rule) => {
            rule.deletedAt = now
            rule.updatedAt = now
          })
        }
      },
    ], { transaction: true })

    const de = (ctx.container.resolve('dataEngine') as DataEngine)
    await emitCrudUndoSideEffects({
      dataEngine: de,
      action: 'updated',
      entity: request,
      identifiers: {
        id: request.id,
        organizationId: request.organizationId,
        tenantId: request.tenantId,
      },
      events: staffLeaveRequestCrudEvents,
      indexer: leaveRequestCrudIndexer,
    })

    for (const rule of rules) {
      await emitCrudUndoSideEffects({
        dataEngine: de,
        action: 'deleted',
        entity: rule,
        identifiers: {
          id: rule.id,
          organizationId: rule.organizationId,
          tenantId: rule.tenantId,
        },
        events: plannerAvailabilityRuleCrudEvents,
        indexer: availabilityRuleCrudIndexer(),
      })
    }
    await invalidateAvailabilityCache({
      container: ctx.container,
      tenantId: before.tenantId,
      organizationId: before.organizationId,
      ruleIds: availabilityRuleIds,
    })
  },
}

const rejectLeaveRequestCommand: CommandHandler<StaffLeaveRequestDecisionInput, { requestId: string }> = {
  id: 'staff.leave-requests.reject',
  replayAuthorization: { features: ['staff.leave_requests.manage'] },
  async execute(rawInput, ctx) {
    const decisionScope = await requireLeaveDecisionPermission(ctx)
    const parsed = staffLeaveRequestDecisionSchema.parse(rawInput)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const lookupScope = buildLeaveDecisionLookupScope(ctx, decisionScope)
    const decidedByUserId = resolveAuthUserId(ctx)

    const request = await em.transactional(async (trx) => {
      const lockedRequest = await requireLeaveRequest(
        trx,
        parsed.id,
        lookupScope,
        decisionScope.permittedOrganizationIds,
        LEAVE_REQUEST_WRITE_LOCK,
      )
      ensureTenantScope(ctx, lockedRequest.tenantId)
      ensureOrganizationScope(ctx, lockedRequest.organizationId)
      await verifyLeaveDecisionPermissionForOrganization(ctx, lockedRequest.organizationId, decisionScope)
      await enforceCommandOptimisticLockWithGuards(ctx.container, {
        resourceKind: 'staff.leave_request',
        resourceId: lockedRequest.id,
        current: lockedRequest.updatedAt,
        request: ctx.request,
      })
      await ensurePendingStatus(lockedRequest)

      const now = new Date()
      lockedRequest.status = 'rejected'
      lockedRequest.decisionComment = parsed.decisionComment ?? null
      lockedRequest.decidedByUserId = decidedByUserId
      lockedRequest.decidedAt = now
      lockedRequest.updatedAt = nextUpdatedAt(lockedRequest.updatedAt, now)
      await trx.flush()
      return lockedRequest
    })

    const de = (ctx.container.resolve('dataEngine') as DataEngine)
    await emitCrudSideEffects({
      dataEngine: de,
      action: 'updated',
      entity: request,
      identifiers: {
        id: request.id,
        organizationId: request.organizationId,
        tenantId: request.tenantId,
      },
      events: staffLeaveRequestCrudEvents,
      indexer: leaveRequestCrudIndexer,
    })

    // Send notification to the requester
    if (request.submittedByUserId) {
      try {
        const notificationService = resolveNotificationService(ctx.container)
        const typeDef = notificationTypes.find((type) => type.type === 'staff.leave_request.rejected')
        if (typeDef) {
          const startDateStr = request.startDate.toLocaleDateString()
          const endDateStr = request.endDate.toLocaleDateString()

          const notificationInput = buildNotificationFromType(typeDef, {
            recipientUserId: request.submittedByUserId,
            bodyVariables: {
              startDate: startDateStr,
              endDate: endDateStr,
              reason: request.decisionComment ?? '',
            },
            sourceEntityType: 'staff:leave_request',
            sourceEntityId: request.id,
            linkHref: `/backend/staff/leave-requests/${request.id}`,
          })

          await notificationService.create(notificationInput, {
            tenantId: request.tenantId,
            organizationId: request.organizationId,
          })
        }
      } catch {
        // Notification creation is non-critical, don't fail the command
      }
    }

    return { requestId: request.id }
  },
  async prepare(rawInput, ctx) {
    const parsed = staffLeaveRequestDecisionSchema.parse(rawInput)
    const em = (ctx.container.resolve('em') as EntityManager)
    const snapshot = await loadLeaveRequestSnapshot(em, parsed.id, staffSnapshotScopeFromContext(ctx))
    return snapshot ? { before: snapshot } : {}
  },
  buildLog: async ({ result, ctx, snapshots }) => {
    const { translate } = await resolveTranslations()
    const before = snapshots.before as LeaveRequestSnapshot | undefined
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const after = await loadLeaveRequestSnapshot(
      em,
      result.requestId,
      staffSnapshotScopeFromSnapshot(before) ?? staffSnapshotScopeFromContext(ctx),
    )
    return {
      actionLabel: translate('staff.audit.leaveRequests.reject', 'Reject leave request'),
      resourceKind: 'staff.leave_request',
      resourceId: result.requestId,
      parentResourceKind: 'staff.teamMember',
      parentResourceId: after?.memberId ?? before?.memberId ?? null,
      tenantId: after?.tenantId ?? before?.tenantId ?? null,
      organizationId: after?.organizationId ?? before?.organizationId ?? null,
      snapshotBefore: before ?? null,
      snapshotAfter: after ?? null,
      payload: {
        undo: {
          before: before ?? null,
          after: after ?? null,
        } satisfies LeaveRequestUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<LeaveRequestUndoPayload>(logEntry)
    const before = payload?.before
    if (!before) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const request = await em.findOne(StaffLeaveRequest, scopedStaffSnapshotWhere(before.id, staffSnapshotScopeFromSnapshot(before)))
    if (!request) return
    request.status = before.status
    request.decisionComment = before.decisionComment
    request.decidedByUserId = before.decidedByUserId
    request.decidedAt = before.decidedAt ? new Date(before.decidedAt) : null
    request.updatedAt = new Date()
    await em.flush()

    const de = (ctx.container.resolve('dataEngine') as DataEngine)
    await emitCrudUndoSideEffects({
      dataEngine: de,
      action: 'updated',
      entity: request,
      identifiers: {
        id: request.id,
        organizationId: request.organizationId,
        tenantId: request.tenantId,
      },
      events: staffLeaveRequestCrudEvents,
      indexer: leaveRequestCrudIndexer,
    })
  },
}

registerCommand(createLeaveRequestCommand)
registerCommand(updateLeaveRequestCommand)
registerCommand(deleteLeaveRequestCommand)
registerCommand(acceptLeaveRequestCommand)
registerCommand(rejectLeaveRequestCommand)
