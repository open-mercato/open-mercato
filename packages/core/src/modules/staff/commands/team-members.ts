import { LockMode, FlushMode } from '@mikro-orm/core'
import { hasEnabledModulesRegistry, isModuleEnabled } from '@open-mercato/shared/security/enabledModulesRegistry'
import type {
  CommandHandler,
  CommandReplayOperation,
  CommandRuntimeContext,
  CommandUndoLogEntry,
} from '@open-mercato/shared/lib/commands'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import { actionLogBelongsToAuth } from '@open-mercato/shared/lib/commands/actor-subject'
import type { EntityManager } from '@mikro-orm/postgresql'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { buildChanges, emitCrudSideEffects, emitCrudUndoSideEffects, parseWithCustomFields, setCustomFieldsIfAny } from '@open-mercato/shared/lib/commands/helpers'
import { buildCustomFieldResetMap, diffCustomFieldChanges, loadCustomFieldSnapshot, type CustomFieldSnapshot } from '@open-mercato/shared/lib/commands/customFieldSnapshots'
import { makeCreateRedo } from '@open-mercato/shared/lib/commands/redo'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import type { CrudIndexerConfig } from '@open-mercato/shared/lib/crud/types'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { PlannerAvailabilityRuleSet } from '@open-mercato/core/modules/planner/data/entities'
import { StaffTeam, StaffTeamMember, StaffTeamRole } from '../data/entities'
import {
  staffTeamMemberCreateSchema,
  staffTeamMemberUpdateSchema,
  type StaffTeamMemberCreateInput,
  type StaffTeamMemberCreateCommandInput,
  type StaffTeamMemberUpdateInput,
} from '../data/validators'
import { staffTeamMemberCrudEvents } from '../lib/crud'
import {
  applyScopeToWhere,
  resolveCommandActorScope,
  commandInputScope,
  ensureOrganizationScope,
  ensureTenantScope,
  extractUndoPayload,
  hasStaffReplayFeature,
  isStaffReplaySystemActor,
  normalizeStaffReplayId,
  resolveStaffReplayEm,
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
import { E } from '#generated/entities.ids.generated'

const teamMemberCrudIndexer: CrudIndexerConfig<StaffTeamMember> = {
  entityType: E.staff.staff_team_member,
}

type TeamMemberSnapshot = {
  id: string
  tenantId: string
  organizationId: string
  teamId: string | null
  displayName: string
  description: string | null
  userId: string | null
  roleIds: string[]
  tags: string[]
  availabilityRuleSetId?: string | null
  isActive: boolean
  deletedAt: string | null
}

type TeamMemberUndoPayload = {
  before?: TeamMemberSnapshot | null
  after?: TeamMemberSnapshot | null
  customBefore?: CustomFieldSnapshot | null
  customAfter?: CustomFieldSnapshot | null
}

function normalizeStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const set = new Set<string>()
  value.forEach((entry) => {
    if (typeof entry === 'string') {
      const trimmed = entry.trim()
      if (trimmed.length) set.add(trimmed)
    }
  })
  return Array.from(set)
}

async function loadTeamMemberSnapshot(em: EntityManager, id: string, scope?: StaffSnapshotScope | null): Promise<TeamMemberSnapshot | null> {
  const member = await findOneWithDecryption(
    em,
    StaffTeamMember,
    scopedStaffSnapshotWhere(id, scope),
    undefined,
    staffSnapshotDecryptionScope(scope),
  )
  if (!member) return null
  return {
    id: member.id,
    tenantId: member.tenantId,
    organizationId: member.organizationId,
    teamId: member.teamId ?? null,
    displayName: member.displayName,
    description: member.description ?? null,
    userId: member.userId ?? null,
    roleIds: Array.isArray(member.roleIds) ? member.roleIds : [],
    tags: Array.isArray(member.tags) ? member.tags : [],
    availabilityRuleSetId: member.availabilityRuleSetId ?? null,
    isActive: member.isActive ?? true,
    deletedAt: member.deletedAt ? member.deletedAt.toISOString() : null,
  }
}

async function loadTeamMemberCustomSnapshot(
  em: EntityManager,
  snapshot: TeamMemberSnapshot,
): Promise<CustomFieldSnapshot> {
  return loadCustomFieldSnapshot(em, {
    entityId: E.staff.staff_team_member,
    recordId: snapshot.id,
    tenantId: snapshot.tenantId,
    organizationId: snapshot.organizationId,
  })
}

function teamMemberSeedFromSnapshot(snapshot: TeamMemberSnapshot): Record<string, unknown> {
  return {
    id: snapshot.id,
    tenantId: snapshot.tenantId,
    organizationId: snapshot.organizationId,
    teamId: snapshot.teamId ?? null,
    displayName: snapshot.displayName,
    description: snapshot.description ?? null,
    userId: snapshot.userId ?? null,
    roleIds: Array.isArray(snapshot.roleIds) ? snapshot.roleIds : [],
    tags: Array.isArray(snapshot.tags) ? snapshot.tags : [],
    availabilityRuleSetId: snapshot.availabilityRuleSetId ?? null,
    isActive: snapshot.isActive,
    createdAt: new Date(),
    updatedAt: new Date(),
    deletedAt: null,
  }
}

const redoTeamMemberCreate = makeCreateRedo<StaffTeamMember, TeamMemberSnapshot, StaffTeamMemberCreateInput, { memberId: string }>({
  entityClass: StaffTeamMember,
  getSnapshotId: (snapshot) => snapshot.id,
  seedFromSnapshot: teamMemberSeedFromSnapshot,
  buildResult: (entity) => ({ memberId: entity.id }),
  events: staffTeamMemberCrudEvents,
  indexer: teamMemberCrudIndexer,
})

async function ensureRolesExist(em: EntityManager, roleIds: string[], tenantId: string, organizationId: string): Promise<void> {
  if (!roleIds.length) return
  const roles = await findWithDecryption(
    em,
    StaffTeamRole,
    { id: { $in: roleIds }, tenantId, organizationId, deletedAt: null },
    undefined,
    { tenantId, organizationId },
  )
  if (roles.length !== roleIds.length) {
    throw new CrudHttpError(400, { error: 'One or more team roles were not found.' })
  }
}

async function ensureUserExists(em: EntityManager, userId: string, tenantId: string, organizationId: string, self = false): Promise<void> {
  const user = await findOneWithDecryption(
    em,
    User,
    { id: userId, tenantId, deletedAt: null },
    self ? { lockMode: LockMode.PESSIMISTIC_WRITE, flushMode: FlushMode.COMMIT } : undefined,
    { tenantId, organizationId },
  )
  if (!user) throw new CrudHttpError(400, { error: 'User not found.' })
  if (user.tenantId && user.tenantId !== tenantId) {
    throw new CrudHttpError(400, { error: 'User does not belong to this tenant.' })
  }
  if (!self && user.organizationId && user.organizationId !== organizationId) {
    throw new CrudHttpError(400, { error: 'User does not belong to this organization.' })
  }
}

async function ensureTeamExists(em: EntityManager, teamId: string, tenantId: string, organizationId: string): Promise<void> {
  const team = await findOneWithDecryption(
    em,
    StaffTeam,
    { id: teamId, tenantId, organizationId, deletedAt: null },
    undefined,
    { tenantId, organizationId },
  )
  if (!team) throw new CrudHttpError(400, { error: 'Team not found.' })
}

async function ensureAvailabilityRuleSetExists(
  em: EntityManager,
  id: string | null | undefined,
  tenantId: string,
  organizationId: string,
): Promise<void> {
  if (!id) return
  const ruleSet = (!hasEnabledModulesRegistry() || isModuleEnabled('planner')) && await findOneWithDecryption(
    em,
    PlannerAvailabilityRuleSet,
    { id, tenantId, organizationId, deletedAt: null },
    { fields: ['id'] },
    { tenantId, organizationId },
  )
  if (!ruleSet) {
    const { translate } = await resolveTranslations()
    throw new CrudHttpError(400, {
      error: translate('planner.availabilityRuleSets.form.errors.notFound', 'Schedule not found.'),
    })
  }
}

function isTeamMemberSnapshot(value: unknown): value is TeamMemberSnapshot {
  if (!value || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  return typeof record.id === 'string' && typeof record.tenantId === 'string' && typeof record.organizationId === 'string'
}

function isSelfProfileSnapshotAllowed(snapshot: TeamMemberSnapshot, userId: string): boolean {
  return (
    snapshot.userId === userId
    && (snapshot.teamId ?? null) === null
    && (!Array.isArray(snapshot.roleIds) || snapshot.roleIds.length === 0)
    && (!Array.isArray(snapshot.tags) || snapshot.tags.length === 0)
    && snapshot.isActive === true
  )
}

function isSelfProfileEntityAllowed(member: StaffTeamMember, userId: string): boolean {
  return (
    (member.userId ?? null) === userId
    && (member.teamId ?? null) === null
    && (!Array.isArray(member.roleIds) || member.roleIds.length === 0)
    && (!Array.isArray(member.tags) || member.tags.length === 0)
    && (member.availabilityRuleSetId ?? null) === null
    && member.isActive !== false
  )
}

function isSelfProfileInputAllowed(input: unknown, userId: string): boolean {
  if (!input || typeof input !== 'object') return true
  const record = input as Partial<StaffTeamMemberCreateInput>
  if (record.userId !== undefined && record.userId !== userId) return false
  if (record.teamId !== undefined && record.teamId !== null) return false
  if (Array.isArray(record.roleIds) && record.roleIds.length > 0) return false
  if (Array.isArray(record.tags) && record.tags.length > 0) return false
  if (record.availabilityRuleSetId !== undefined && record.availabilityRuleSetId !== null) return false
  if (record.isActive === false) return false
  return true
}

async function evaluateTeamMemberCreateReplayAccess(params: {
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

  const payload = extractUndoPayload<TeamMemberUndoPayload>(logEntry)
  const afterSnapshot = payload?.after
    ?? (isTeamMemberSnapshot(logEntry.snapshotAfter) ? logEntry.snapshotAfter : null)
  const inputRecord = resolveStaffReplayInputRecord(logEntry, input) as Partial<StaffTeamMemberCreateInput> | null

  const scope = resolveStaffReplayScope(
    ctx,
    afterSnapshot?.tenantId ?? logEntry.tenantId ?? inputRecord?.tenantId ?? ctx.auth?.tenantId,
    afterSnapshot?.organizationId ?? logEntry.organizationId ?? inputRecord?.organizationId,
  )
  if (!scope) return false

  const replayEm = resolveStaffReplayEm(ctx, em)
  if (await hasStaffReplayFeature(ctx, 'staff.manage_team', scope, replayEm)) {
    return true
  }

  if (ctx.auth?.isApiKey === true) return false
  if (!ctx.auth || !actionLogBelongsToAuth(logEntry, ctx.auth)) return false
  if (!(await hasStaffReplayFeature(ctx, 'staff.leave_requests.send', scope, replayEm))) {
    return false
  }
  if (payload?.customAfter && Object.keys(payload.customAfter).length > 0) return false

  const targetId = afterSnapshot?.id ?? normalizeStaffReplayId(logEntry.resourceId)
  const liveMember = targetId
    ? await findOneWithDecryption(
        replayEm,
        StaffTeamMember,
        { id: targetId, tenantId: scope.tenantId, organizationId: scope.organizationId },
        undefined,
        scope,
      )
    : null

  if (!afterSnapshot && !liveMember) return false
  if (afterSnapshot && !isSelfProfileSnapshotAllowed(afterSnapshot, userId)) return false
  if (liveMember && !isSelfProfileEntityAllowed(liveMember, userId)) return false
  if (operation === 'redo' && !isSelfProfileInputAllowed(inputRecord ?? input, userId)) return false
  return true
}


const createTeamMemberCommand: CommandHandler<StaffTeamMemberCreateCommandInput, { memberId: string }> = {
  id: 'staff.team-members.create',
  replayAuthorization: {
    features: [['staff.manage_team'], ['staff.leave_requests.send']],
  },
  authorizeReplay: async ({ operation, input, ctx, logEntry }) => {
    const allowed = await evaluateTeamMemberCreateReplayAccess({ operation, input, ctx, logEntry })
    if (!allowed) await throwStaffReplayForbidden()
  },
  async execute(rawInput, ctx) {
    const { parsed, custom } = parseWithCustomFields(staffTeamMemberCreateSchema, rawInput)
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)
    commandInputScope(ctx, parsed.tenantId, parsed.organizationId)

    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const roleIds = normalizeStringList(parsed.roleIds)
    const tags = normalizeStringList(parsed.tags)
    const self = rawInput.selfServiceProfile === true && parsed.userId === ctx.auth?.sub && !ctx.auth?.isApiKey
    if (parsed.userId && !self) {
      await ensureUserExists(em, parsed.userId, parsed.tenantId, parsed.organizationId)
    }
    if (parsed.teamId) {
      await ensureTeamExists(em, parsed.teamId, parsed.tenantId, parsed.organizationId)
    }
    await ensureRolesExist(em, roleIds, parsed.tenantId, parsed.organizationId)
    await ensureAvailabilityRuleSetExists(em, parsed.availabilityRuleSetId, parsed.tenantId, parsed.organizationId)

    const now = new Date()
    const member = em.create(StaffTeamMember, {
      tenantId: parsed.tenantId,
      organizationId: parsed.organizationId,
      teamId: parsed.teamId ?? null,
      displayName: parsed.displayName,
      description: parsed.description ?? null,
      userId: parsed.userId ?? null,
      roleIds,
      tags,
      availabilityRuleSetId: parsed.availabilityRuleSetId ?? null,
      isActive: parsed.isActive ?? true,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    })
    if (self && parsed.userId) {
      const userId = parsed.userId
      const { tenantId, organizationId } = parsed
      // Serialize concurrent profile creation on the user row. The profile
      // itself cannot be locked until the first insert is committed.
      await withAtomicFlush(em, [
        async () => {
          await ensureUserExists(em, userId, tenantId, organizationId, true)
          const existing = await findOneWithDecryption(em, StaffTeamMember,
            { tenantId, organizationId, userId, deletedAt: null },
            { fields: ['id'], flushMode: FlushMode.COMMIT }, { tenantId, organizationId })
          if (existing) {
            const { translate } = await resolveTranslations()
            throw new CrudHttpError(409, { error: translate('staff.teamMembers.self.exists', 'Team member profile already exists.') })
          }
          em.persist(member)
        },
      ], { transaction: true })
    } else {
      em.persist(member)
      await em.flush()
    }

    const de = (ctx.container.resolve('dataEngine') as DataEngine)
    await setCustomFieldsIfAny({
      dataEngine: de,
      entityId: E.staff.staff_team_member,
      recordId: member.id,
      tenantId: member.tenantId,
      organizationId: member.organizationId,
      values: custom,
    })

    await emitCrudSideEffects({
      dataEngine: de,
      action: 'created',
      entity: member,
      identifiers: {
        id: member.id,
        organizationId: member.organizationId,
        tenantId: member.tenantId,
      },
      events: staffTeamMemberCrudEvents,
      indexer: teamMemberCrudIndexer,
    })

    return { memberId: member.id }
  },
  captureAfter: async (_input, result, ctx) => {
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const snapshot = await loadTeamMemberSnapshot(em, result.memberId, staffSnapshotScopeFromContext(ctx))
    if (!snapshot) return null
    const custom = await loadTeamMemberCustomSnapshot(em, snapshot)
    return { snapshot, custom }
  },
  buildLog: async ({ result, ctx }) => {
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const snapshot = await loadTeamMemberSnapshot(em, result.memberId, staffSnapshotScopeFromContext(ctx))
    if (!snapshot) return null
    const custom = await loadTeamMemberCustomSnapshot(em, snapshot)
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('staff.audit.teamMembers.create', 'Create team member'),
      resourceKind: 'staff.teamMember',
      resourceId: snapshot.id,
      tenantId: snapshot.tenantId,
      organizationId: snapshot.organizationId,
      snapshotAfter: snapshot,
      payload: {
        undo: {
          after: snapshot,
          customAfter: custom,
        } satisfies TeamMemberUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<TeamMemberUndoPayload>(logEntry)
    const after = payload?.after
    if (!after) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const member = await findOneWithDecryption(em, StaffTeamMember, scopedStaffSnapshotWhere(after.id, staffSnapshotScopeFromSnapshot(after) ?? staffSnapshotScopeFromContext(ctx)), undefined, staffSnapshotDecryptionScope(staffSnapshotScopeFromSnapshot(after) ?? staffSnapshotScopeFromContext(ctx)))
    if (member) {
      member.deletedAt = new Date()
      await em.flush()

      const de = (ctx.container.resolve('dataEngine') as DataEngine)
      await emitCrudUndoSideEffects({
        dataEngine: de,
        action: 'deleted',
        entity: member,
        identifiers: {
          id: member.id,
          organizationId: member.organizationId,
          tenantId: member.tenantId,
        },
        events: staffTeamMemberCrudEvents,
        indexer: teamMemberCrudIndexer,
      })
    }
  },
  redo: async ({ logEntry, ctx }) => {
    const result = await redoTeamMemberCreate({ input: undefined as unknown as StaffTeamMemberCreateInput, ctx, logEntry })
    const payload = extractUndoPayload<TeamMemberUndoPayload>(logEntry)
    const customAfter = payload?.customAfter
    if (customAfter && Object.keys(customAfter).length) {
      await setCustomFieldsIfAny({
        dataEngine: ctx.container.resolve('dataEngine') as DataEngine,
        entityId: E.staff.staff_team_member,
        recordId: result.memberId,
        tenantId: payload?.after?.tenantId ?? '',
        organizationId: payload?.after?.organizationId ?? '',
        values: customAfter,
      })
    }
    return result
  },
}

const updateTeamMemberCommand: CommandHandler<StaffTeamMemberUpdateInput, { memberId: string; updatedAt: string | null }> = {
  id: 'staff.team-members.update',
  replayAuthorization: { features: ['staff.manage_team'] },
  async prepare(rawInput, ctx) {
    const { parsed } = parseWithCustomFields(staffTeamMemberUpdateSchema, rawInput)
    const em = (ctx.container.resolve('em') as EntityManager)
    const snapshot = await loadTeamMemberSnapshot(em, parsed.id, staffSnapshotScopeFromContext(ctx))
    if (!snapshot) return {}
    const custom = await loadTeamMemberCustomSnapshot(em, snapshot)
    return { before: snapshot, customBefore: custom }
  },
  async execute(rawInput, ctx) {
    const { parsed, custom } = parseWithCustomFields(staffTeamMemberUpdateSchema, rawInput)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const scope = await resolveCommandActorScope(ctx)
    const member = await findOneWithDecryption(
      em,
      StaffTeamMember,
      applyScopeToWhere<StaffTeamMember>({ id: parsed.id, deletedAt: null }, scope),
      undefined,
      scopeForDecryption(scope),
    )
    if (!member) throw new CrudHttpError(404, { error: 'Team member not found.' })
    ensureTenantScope(ctx, member.tenantId)
    ensureOrganizationScope(ctx, member.organizationId)

    // Resolve validation queries BEFORE mutating scalars: `ensure*` runs `em.find`,
    // which would otherwise reset unit-of-work tracking between mutations and the
    // flush and silently drop earlier scalar changes (SPEC-018 Problem 1).
    if (parsed.userId !== undefined && parsed.userId) {
      await ensureUserExists(em, parsed.userId, member.tenantId, member.organizationId)
    }
    if (parsed.teamId !== undefined && parsed.teamId) {
      await ensureTeamExists(em, parsed.teamId, member.tenantId, member.organizationId)
    }
    let nextRoleIds: string[] | undefined
    if (parsed.roleIds !== undefined) {
      nextRoleIds = normalizeStringList(parsed.roleIds)
      await ensureRolesExist(em, nextRoleIds, member.tenantId, member.organizationId)
    }
    await ensureAvailabilityRuleSetExists(em, parsed.availabilityRuleSetId, member.tenantId, member.organizationId)

    await withAtomicFlush(em, [
      () => {
        if (parsed.userId !== undefined) member.userId = parsed.userId ?? null
        if (parsed.teamId !== undefined) member.teamId = parsed.teamId ?? null
        if (parsed.roleIds !== undefined) member.roleIds = nextRoleIds ?? []
        if (parsed.tags !== undefined) member.tags = normalizeStringList(parsed.tags)
        if (parsed.availabilityRuleSetId !== undefined) member.availabilityRuleSetId = parsed.availabilityRuleSetId ?? null
        if (parsed.displayName !== undefined) member.displayName = parsed.displayName
        if (parsed.description !== undefined) member.description = parsed.description ?? null
        if (parsed.isActive !== undefined) member.isActive = parsed.isActive
        member.updatedAt = new Date()
      },
    ], { transaction: true })

    const de = (ctx.container.resolve('dataEngine') as DataEngine)
    await setCustomFieldsIfAny({
      dataEngine: de,
      entityId: E.staff.staff_team_member,
      recordId: member.id,
      tenantId: member.tenantId,
      organizationId: member.organizationId,
      values: custom,
    })

    await emitCrudSideEffects({
      dataEngine: de,
      action: 'updated',
      entity: member,
      identifiers: {
        id: member.id,
        organizationId: member.organizationId,
        tenantId: member.tenantId,
      },
      events: staffTeamMemberCrudEvents,
      indexer: teamMemberCrudIndexer,
    })

    // Return the freshly-bumped updatedAt so non-CrudForm callers (e.g. the
    // availability schedule switcher) can refresh their optimistic-lock token
    // and not falsely 409 on the next sequential edit (#2848).
    return { memberId: member.id, updatedAt: member.updatedAt ? member.updatedAt.toISOString() : null }
  },
  buildLog: async ({ snapshots, ctx }) => {
    const before = snapshots.before as TeamMemberSnapshot | undefined
    if (!before) return null
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const after = await loadTeamMemberSnapshot(em, before.id, staffSnapshotScopeFromSnapshot(before))
    if (!after) return null
    const customBefore = (snapshots as { customBefore?: CustomFieldSnapshot | null }).customBefore ?? undefined
    const customAfter = await loadTeamMemberCustomSnapshot(em, after)
    const changes = buildChanges(before as unknown as Record<string, unknown>, after as unknown as Record<string, unknown>, [
      'teamId',
      'displayName',
      'description',
      'userId',
      'roleIds',
      'tags',
      'availabilityRuleSetId',
      'isActive',
      'deletedAt',
    ])
    const customChanges = diffCustomFieldChanges(customBefore, customAfter)
    if (Object.keys(customChanges).length) {
      changes.customFields = { from: customBefore ?? null, to: customAfter ?? null }
    }
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('staff.audit.teamMembers.update', 'Update team member'),
      resourceKind: 'staff.teamMember',
      resourceId: before.id,
      tenantId: before.tenantId,
      organizationId: before.organizationId,
      snapshotBefore: before,
      snapshotAfter: after,
      changes,
      payload: {
        undo: {
          before,
          after,
          customBefore: customBefore ?? null,
          customAfter,
        } satisfies TeamMemberUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<TeamMemberUndoPayload>(logEntry)
    const before = payload?.before
    if (!before) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const member = await findOneWithDecryption(em, StaffTeamMember, scopedStaffSnapshotWhere(before.id, staffSnapshotScopeFromSnapshot(before)), undefined, staffSnapshotDecryptionScope(staffSnapshotScopeFromSnapshot(before)))
    if (!member) return
    member.teamId = before.teamId ?? null
    member.displayName = before.displayName
    member.description = before.description ?? null
    member.userId = before.userId ?? null
    member.roleIds = Array.isArray(before.roleIds) ? before.roleIds : []
    member.tags = Array.isArray(before.tags) ? before.tags : []
    if (before.availabilityRuleSetId !== undefined) member.availabilityRuleSetId = before.availabilityRuleSetId
    member.isActive = before.isActive
    member.deletedAt = before.deletedAt ? new Date(before.deletedAt) : null
    member.updatedAt = new Date()
    await em.flush()

    const de = (ctx.container.resolve('dataEngine') as DataEngine)
    if (payload.customBefore || payload.customAfter) {
      const reset = buildCustomFieldResetMap(payload.customBefore ?? undefined, payload.customAfter ?? undefined)
      await setCustomFieldsIfAny({
        dataEngine: de,
        entityId: E.staff.staff_team_member,
        recordId: member.id,
        tenantId: member.tenantId,
        organizationId: member.organizationId,
        values: reset,
      })
    }

    await emitCrudUndoSideEffects({
      dataEngine: de,
      action: 'updated',
      entity: member,
      identifiers: {
        id: member.id,
        organizationId: member.organizationId,
        tenantId: member.tenantId,
      },
      events: staffTeamMemberCrudEvents,
      indexer: teamMemberCrudIndexer,
    })
  },
}

const deleteTeamMemberCommand: CommandHandler<{ id?: string }, { memberId: string }> = {
  id: 'staff.team-members.delete',
  replayAuthorization: { features: ['staff.manage_team'] },
  async prepare(input, ctx) {
    const id = input?.id
    if (!id) throw new CrudHttpError(400, { error: 'Member id is required.' })
    const em = (ctx.container.resolve('em') as EntityManager)
    const snapshot = await loadTeamMemberSnapshot(em, id, staffSnapshotScopeFromContext(ctx))
    if (!snapshot) return {}
    const custom = await loadTeamMemberCustomSnapshot(em, snapshot)
    return { before: snapshot, customBefore: custom }
  },
  async execute(input, ctx) {
    const id = input?.id
    if (!id) throw new CrudHttpError(400, { error: 'Member id is required.' })
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const scope = await resolveCommandActorScope(ctx)
    const member = await findOneWithDecryption(
      em,
      StaffTeamMember,
      applyScopeToWhere<StaffTeamMember>({ id, deletedAt: null }, scope),
      undefined,
      scopeForDecryption(scope),
    )
    if (!member) throw new CrudHttpError(404, { error: 'Team member not found.' })
    ensureTenantScope(ctx, member.tenantId)
    ensureOrganizationScope(ctx, member.organizationId)
    member.deletedAt = new Date()
    member.updatedAt = new Date()
    await em.flush()

    const de = (ctx.container.resolve('dataEngine') as DataEngine)
    await emitCrudSideEffects({
      dataEngine: de,
      action: 'deleted',
      entity: member,
      identifiers: {
        id: member.id,
        organizationId: member.organizationId,
        tenantId: member.tenantId,
      },
      events: staffTeamMemberCrudEvents,
      indexer: teamMemberCrudIndexer,
    })

    return { memberId: member.id }
  },
  buildLog: async ({ snapshots }) => {
    const before = snapshots.before as TeamMemberSnapshot | undefined
    if (!before) return null
    const customBefore = (snapshots as { customBefore?: CustomFieldSnapshot | null }).customBefore ?? undefined
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('staff.audit.teamMembers.delete', 'Delete team member'),
      resourceKind: 'staff.teamMember',
      resourceId: before.id,
      tenantId: before.tenantId,
      organizationId: before.organizationId,
      snapshotBefore: before,
      payload: {
        undo: {
          before,
          customBefore: customBefore ?? null,
        } satisfies TeamMemberUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<TeamMemberUndoPayload>(logEntry)
    const before = payload?.before
    if (!before) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    let member = await findOneWithDecryption(em, StaffTeamMember, scopedStaffSnapshotWhere(before.id, staffSnapshotScopeFromSnapshot(before)), undefined, staffSnapshotDecryptionScope(staffSnapshotScopeFromSnapshot(before)))
    if (!member) {
      member = em.create(StaffTeamMember, {
        id: before.id,
        tenantId: before.tenantId,
        organizationId: before.organizationId,
        teamId: before.teamId ?? null,
        displayName: before.displayName,
        description: before.description ?? null,
        userId: before.userId ?? null,
        roleIds: before.roleIds ?? [],
        tags: before.tags ?? [],
        availabilityRuleSetId: before.availabilityRuleSetId ?? null,
        isActive: before.isActive,
        deletedAt: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      em.persist(member)
    } else {
      member.teamId = before.teamId ?? null
      member.displayName = before.displayName
      member.description = before.description ?? null
      member.userId = before.userId ?? null
      member.roleIds = before.roleIds ?? []
      member.tags = before.tags ?? []
      if (before.availabilityRuleSetId !== undefined) member.availabilityRuleSetId = before.availabilityRuleSetId
      member.isActive = before.isActive
      member.deletedAt = null
      member.updatedAt = new Date()
    }
    await em.flush()

    const de = (ctx.container.resolve('dataEngine') as DataEngine)
    if (payload.customBefore) {
      const reset = buildCustomFieldResetMap(payload.customBefore, undefined)
      await setCustomFieldsIfAny({
        dataEngine: de,
        entityId: E.staff.staff_team_member,
        recordId: member.id,
        tenantId: member.tenantId,
        organizationId: member.organizationId,
        values: reset,
      })
    }

    await emitCrudUndoSideEffects({
      dataEngine: de,
      action: 'created',
      entity: member,
      identifiers: {
        id: member.id,
        organizationId: member.organizationId,
        tenantId: member.tenantId,
      },
      events: staffTeamMemberCrudEvents,
      indexer: teamMemberCrudIndexer,
    })
  },
}

registerCommand(createTeamMemberCommand)
registerCommand(updateTeamMemberCommand)
registerCommand(deleteTeamMemberCommand)
