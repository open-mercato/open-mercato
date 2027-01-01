import type { CommandHandler } from '@open-mercato/shared/lib/commands'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { EntityManager } from '@mikro-orm/postgresql'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { buildChanges, emitCrudSideEffects, emitCrudUndoSideEffects, parseWithCustomFields, setCustomFieldsIfAny } from '@open-mercato/shared/lib/commands/helpers'
import { buildCustomFieldResetMap, diffCustomFieldChanges, loadCustomFieldSnapshot, type CustomFieldSnapshot } from '@open-mercato/shared/lib/commands/customFieldSnapshots'
import { makeCreateRedo } from '@open-mercato/shared/lib/commands/redo'
import { runCrudCommandWrite } from '@open-mercato/shared/lib/commands/runCrudCommandWrite'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import type { CrudIndexerConfig } from '@open-mercato/shared/lib/crud/types'
import { StaffTeam, StaffTeamMember, StaffTeamRole } from '../data/entities'
import {
  staffTeamCreateSchema,
  staffTeamUpdateSchema,
  type StaffTeamCreateInput,
  type StaffTeamUpdateInput,
} from '../data/validators'
import { staffTeamCrudEvents } from '../lib/crud'
import {
  applyScopeToWhere,
  resolveCommandActorScope,
  commandInputScope,
  ensureOrganizationScope,
  ensureTenantScope,
  extractUndoPayload,
  scopeForDecryption,
  scopedStaffSnapshotWhere,
  staffSnapshotDecryptionScope,
  staffSnapshotScopeFromContext,
  staffSnapshotScopeFromSnapshot,
  type StaffSnapshotScope,
} from './shared'
import { E } from '#generated/entities.ids.generated'

const teamCrudIndexer: CrudIndexerConfig<StaffTeam> = {
  entityType: E.staff.staff_team,
}

type TeamSnapshot = {
  id: string
  tenantId: string
  organizationId: string
  name: string
  description: string | null
  isActive: boolean
  deletedAt: string | null
}

type TeamUndoPayload = {
  before?: TeamSnapshot | null
  after?: TeamSnapshot | null
  customBefore?: CustomFieldSnapshot | null
  customAfter?: CustomFieldSnapshot | null
}

async function loadTeamSnapshot(em: EntityManager, id: string, scope?: StaffSnapshotScope | null): Promise<TeamSnapshot | null> {
  const team = await findOneWithDecryption(
    em,
    StaffTeam,
    scopedStaffSnapshotWhere(id, scope),
    undefined,
    staffSnapshotDecryptionScope(scope),
  )
  if (!team) return null
  return {
    id: team.id,
    tenantId: team.tenantId,
    organizationId: team.organizationId,
    name: team.name,
    description: team.description ?? null,
    isActive: team.isActive ?? true,
    deletedAt: team.deletedAt ? team.deletedAt.toISOString() : null,
  }
}

async function loadTeamCustomSnapshot(em: EntityManager, snapshot: TeamSnapshot): Promise<CustomFieldSnapshot> {
  return loadCustomFieldSnapshot(em, {
    entityId: E.staff.staff_team,
    recordId: snapshot.id,
    tenantId: snapshot.tenantId,
    organizationId: snapshot.organizationId,
  })
}

const redoTeamCreate = makeCreateRedo<StaffTeam, TeamSnapshot, StaffTeamCreateInput, { teamId: string }>({
  entityClass: StaffTeam,
  buildResult: (entity) => ({ teamId: entity.id }),
  events: staffTeamCrudEvents,
  indexer: teamCrudIndexer,
})

const createTeamCommand: CommandHandler<StaffTeamCreateInput, { teamId: string }> = {
  id: 'staff.teams.create',
  replayAuthorization: { features: ['staff.manage_team'] },
  async execute(rawInput, ctx) {
    const { parsed, custom } = parseWithCustomFields(staffTeamCreateSchema, rawInput)
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)
    commandInputScope(ctx, parsed.tenantId, parsed.organizationId)

    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const now = new Date()
    const team = em.create(StaffTeam, {
      tenantId: parsed.tenantId,
      organizationId: parsed.organizationId,
      name: parsed.name,
      description: parsed.description ?? null,
      isActive: parsed.isActive ?? true,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    })
    await runCrudCommandWrite({
      ctx,
      em,
      entityId: E.staff.staff_team,
      action: 'created',
      scope: { tenantId: team.tenantId, organizationId: team.organizationId },
      phases: [() => { em.persist(team) }],
      customFields: custom,
      atomicCustomFields: true,
      events: staffTeamCrudEvents,
      indexer: teamCrudIndexer,
      sideEffect: () => ({
        entity: team,
        identifiers: { id: team.id, organizationId: team.organizationId, tenantId: team.tenantId },
      }),
    })

    return { teamId: team.id }
  },
  captureAfter: async (_input, result, ctx) => {
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const snapshot = await loadTeamSnapshot(em, result.teamId, staffSnapshotScopeFromContext(ctx))
    if (!snapshot) return null
    const custom = await loadTeamCustomSnapshot(em, snapshot)
    return { snapshot, custom }
  },
  buildLog: async ({ result, ctx }) => {
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const snapshot = await loadTeamSnapshot(em, result.teamId, staffSnapshotScopeFromContext(ctx))
    if (!snapshot) return null
    const custom = await loadTeamCustomSnapshot(em, snapshot)
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('staff.audit.teams.create', 'Create team'),
      resourceKind: 'staff.team',
      resourceId: snapshot.id,
      tenantId: snapshot.tenantId,
      organizationId: snapshot.organizationId,
      snapshotAfter: snapshot,
      payload: {
        undo: {
          after: snapshot,
          customAfter: custom,
        } satisfies TeamUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<TeamUndoPayload>(logEntry)
    const after = payload?.after
    if (!after) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const team = await em.findOne(StaffTeam, scopedStaffSnapshotWhere(after.id, staffSnapshotScopeFromSnapshot(after)))
    if (team) {
      team.deletedAt = new Date()
      await em.flush()

      const de = (ctx.container.resolve('dataEngine') as DataEngine)
      await emitCrudUndoSideEffects({
        dataEngine: de,
        action: 'deleted',
        entity: team,
        identifiers: {
          id: team.id,
          organizationId: team.organizationId,
          tenantId: team.tenantId,
        },
        events: staffTeamCrudEvents,
        indexer: teamCrudIndexer,
      })
    }
  },
  redo: async ({ logEntry, ctx }) => {
    const result = await redoTeamCreate({ input: undefined as unknown as StaffTeamCreateInput, ctx, logEntry })
    const payload = extractUndoPayload<TeamUndoPayload>(logEntry)
    const customAfter = payload?.customAfter
    if (customAfter && Object.keys(customAfter).length) {
      await setCustomFieldsIfAny({
        dataEngine: ctx.container.resolve('dataEngine') as DataEngine,
        entityId: E.staff.staff_team,
        recordId: result.teamId,
        tenantId: payload?.after?.tenantId ?? '',
        organizationId: payload?.after?.organizationId ?? '',
        values: customAfter,
      })
    }
    return result
  },
}

const updateTeamCommand: CommandHandler<StaffTeamUpdateInput, { teamId: string; updatedAt: string }> = {
  id: 'staff.teams.update',
  replayAuthorization: { features: ['staff.manage_team'] },
  async prepare(rawInput, ctx) {
    const { parsed } = parseWithCustomFields(staffTeamUpdateSchema, rawInput)
    const em = (ctx.container.resolve('em') as EntityManager)
    const snapshot = await loadTeamSnapshot(em, parsed.id, staffSnapshotScopeFromContext(ctx))
    if (!snapshot) return {}
    const custom = await loadTeamCustomSnapshot(em, snapshot)
    return { before: snapshot, customBefore: custom }
  },
  async execute(rawInput, ctx) {
    const { parsed, custom } = parseWithCustomFields(staffTeamUpdateSchema, rawInput)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const scope = await resolveCommandActorScope(ctx)
    const team = await findOneWithDecryption(
      em,
      StaffTeam,
      applyScopeToWhere<StaffTeam>({ id: parsed.id, deletedAt: null }, scope),
      undefined,
      scopeForDecryption(scope),
    )
    if (!team) throw new CrudHttpError(404, { error: 'Team not found.' })
    ensureTenantScope(ctx, team.tenantId)
    ensureOrganizationScope(ctx, team.organizationId)

    await runCrudCommandWrite({
      ctx,
      em,
      entityId: E.staff.staff_team,
      action: 'updated',
      scope: { tenantId: team.tenantId, organizationId: team.organizationId },
      phases: [() => {
        if (parsed.name !== undefined) team.name = parsed.name
        if (parsed.description !== undefined) team.description = parsed.description ?? null
        if (parsed.isActive !== undefined) team.isActive = parsed.isActive
        team.updatedAt = new Date()
      }],
      customFields: custom,
      atomicCustomFields: true,
      events: staffTeamCrudEvents,
      indexer: teamCrudIndexer,
      sideEffect: () => ({
        entity: team,
        identifiers: { id: team.id, organizationId: team.organizationId, tenantId: team.tenantId },
      }),
    })

    return { teamId: team.id, updatedAt: team.updatedAt.toISOString() }
  },
  buildLog: async ({ snapshots, ctx }) => {
    const before = snapshots.before as TeamSnapshot | undefined
    if (!before) return null
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const after = await loadTeamSnapshot(em, before.id, staffSnapshotScopeFromSnapshot(before))
    if (!after) return null
    const customBefore = (snapshots as { customBefore?: CustomFieldSnapshot | null }).customBefore ?? undefined
    const customAfter = await loadTeamCustomSnapshot(em, after)
    const changes = buildChanges(before as unknown as Record<string, unknown>, after as unknown as Record<string, unknown>, [
      'name',
      'description',
      'isActive',
      'deletedAt',
    ])
    const customChanges = diffCustomFieldChanges(customBefore, customAfter)
    if (Object.keys(customChanges).length) {
      changes.customFields = { from: customBefore ?? null, to: customAfter ?? null }
    }
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('staff.audit.teams.update', 'Update team'),
      resourceKind: 'staff.team',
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
        } satisfies TeamUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<TeamUndoPayload>(logEntry)
    const before = payload?.before
    if (!before) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const team = await em.findOne(StaffTeam, scopedStaffSnapshotWhere(before.id, staffSnapshotScopeFromSnapshot(before)))
    if (!team) return
    team.name = before.name
    team.description = before.description ?? null
    team.isActive = before.isActive
    team.deletedAt = before.deletedAt ? new Date(before.deletedAt) : null
    team.updatedAt = new Date()
    await em.flush()

    const de = (ctx.container.resolve('dataEngine') as DataEngine)
    if (payload.customBefore || payload.customAfter) {
      const reset = buildCustomFieldResetMap(payload.customBefore ?? undefined, payload.customAfter ?? undefined)
      await setCustomFieldsIfAny({
        dataEngine: de,
        entityId: E.staff.staff_team,
        recordId: team.id,
        tenantId: team.tenantId,
        organizationId: team.organizationId,
        values: reset,
      })
    }

    await emitCrudUndoSideEffects({
      dataEngine: de,
      action: 'updated',
      entity: team,
      identifiers: {
        id: team.id,
        organizationId: team.organizationId,
        tenantId: team.tenantId,
      },
      events: staffTeamCrudEvents,
      indexer: teamCrudIndexer,
    })
  },
}

const deleteTeamCommand: CommandHandler<{ id?: string }, { teamId: string }> = {
  id: 'staff.teams.delete',
  replayAuthorization: { features: ['staff.manage_team'] },
  async prepare(input, ctx) {
    const id = input?.id
    if (!id) throw new CrudHttpError(400, { error: 'Team id is required.' })
    const em = (ctx.container.resolve('em') as EntityManager)
    const snapshot = await loadTeamSnapshot(em, id, staffSnapshotScopeFromContext(ctx))
    if (!snapshot) return {}
    const custom = await loadTeamCustomSnapshot(em, snapshot)
    return { before: snapshot, customBefore: custom }
  },
  async execute(input, ctx) {
    const id = input?.id
    if (!id) throw new CrudHttpError(400, { error: 'Team id is required.' })
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const scope = await resolveCommandActorScope(ctx)
    const team = await findOneWithDecryption(
      em,
      StaffTeam,
      applyScopeToWhere<StaffTeam>({ id, deletedAt: null }, scope),
      undefined,
      scopeForDecryption(scope),
    )
    if (!team) throw new CrudHttpError(404, { error: 'Team not found.' })
    ensureTenantScope(ctx, team.tenantId)
    ensureOrganizationScope(ctx, team.organizationId)

    const assignedMemberCount = await em.count(StaffTeamMember, {
      tenantId: team.tenantId,
      organizationId: team.organizationId,
      teamId: team.id,
      deletedAt: null,
    })
    if (assignedMemberCount > 0) {
      const { t } = await resolveTranslations()
      throw new CrudHttpError(409, {
        error: t('staff.teams.errors.deleteAssigned', 'Team has assigned members and cannot be deleted.'),
      })
    }
    const assignedRoles = await em.count(StaffTeamRole, {
      tenantId: team.tenantId,
      organizationId: team.organizationId,
      teamId: team.id,
      deletedAt: null,
    })
    if (assignedRoles > 0) {
      const { translate } = await resolveTranslations()
      throw new CrudHttpError(409, {
        error: translate('staff.teams.errors.deleteRoles', 'Move or remove the team roles before deleting this team.'),
      })
    }

    team.deletedAt = new Date()
    team.updatedAt = new Date()
    await em.flush()

    const de = (ctx.container.resolve('dataEngine') as DataEngine)
    await emitCrudSideEffects({
      dataEngine: de,
      action: 'deleted',
      entity: team,
      identifiers: {
        id: team.id,
        organizationId: team.organizationId,
        tenantId: team.tenantId,
      },
      events: staffTeamCrudEvents,
      indexer: teamCrudIndexer,
    })
    return { teamId: team.id }
  },
  buildLog: async ({ snapshots }) => {
    const before = snapshots.before as TeamSnapshot | undefined
    if (!before) return null
    const customBefore = (snapshots as { customBefore?: CustomFieldSnapshot | null }).customBefore ?? undefined
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('staff.audit.teams.delete', 'Delete team'),
      resourceKind: 'staff.team',
      resourceId: before.id,
      tenantId: before.tenantId,
      organizationId: before.organizationId,
      snapshotBefore: before,
      payload: {
        undo: {
          before,
          customBefore: customBefore ?? null,
        } satisfies TeamUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<TeamUndoPayload>(logEntry)
    const before = payload?.before
    if (!before) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    let team = await em.findOne(StaffTeam, scopedStaffSnapshotWhere(before.id, staffSnapshotScopeFromSnapshot(before)))
    if (!team) {
      team = em.create(StaffTeam, {
        id: before.id,
        tenantId: before.tenantId,
        organizationId: before.organizationId,
        name: before.name,
        description: before.description ?? null,
        isActive: before.isActive,
        deletedAt: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      em.persist(team)
    } else {
      team.name = before.name
      team.description = before.description ?? null
      team.isActive = before.isActive
      team.deletedAt = null
      team.updatedAt = new Date()
    }
    await em.flush()

    const de = (ctx.container.resolve('dataEngine') as DataEngine)
    if (payload.customBefore) {
      const reset = buildCustomFieldResetMap(payload.customBefore, undefined)
      await setCustomFieldsIfAny({
        dataEngine: de,
        entityId: E.staff.staff_team,
        recordId: team.id,
        tenantId: team.tenantId,
        organizationId: team.organizationId,
        values: reset,
      })
    }

    await emitCrudUndoSideEffects({
      dataEngine: de,
      action: 'created',
      entity: team,
      identifiers: {
        id: team.id,
        organizationId: team.organizationId,
        tenantId: team.tenantId,
      },
      events: staffTeamCrudEvents,
      indexer: teamCrudIndexer,
    })
  },
}

registerCommand(createTeamCommand)
registerCommand(updateTeamCommand)
registerCommand(deleteTeamCommand)
