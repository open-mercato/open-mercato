import { LockMode } from '@mikro-orm/core'
import { E } from '#generated/entities.ids.generated'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { EntityManager } from '@mikro-orm/postgresql'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { emitCrudSideEffects, emitCrudUndoSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import { StaffTeamMember } from '../data/entities'
import {
  staffTeamMemberTagAssignmentSchema,
  type StaffTeamMemberTagAssignmentInput,
} from '../data/validators'
import { staffTeamMemberCrudEvents } from '../lib/crud'
import {
  applyScopeToWhere,
  commandInputScope,
  ensureOrganizationScope,
  ensureTenantScope,
  extractUndoPayload,
  scopeForDecryption,
} from './shared'

type TeamMemberTagAssignmentSnapshot = {
  tag: string
  memberId: string
  tenantId: string
  organizationId: string
}

type TeamMemberTagAssignmentUndoPayload = {
  before?: TeamMemberTagAssignmentSnapshot | null
}

function normalizeTagList(values: Array<string | null | undefined>): string[] {
  const set = new Set<string>()
  values.forEach((value) => {
    if (typeof value !== 'string') return
    const trimmed = value.trim()
    if (trimmed.length > 0) set.add(trimmed)
  })
  return Array.from(set)
}

async function changeTag(
  ctx: CommandRuntimeContext,
  input: StaffTeamMemberTagAssignmentInput,
  assign: boolean,
  mode: 'execute' | 'undo' | 'redo',
) {
  const { tag, memberId, tenantId, organizationId } = staffTeamMemberTagAssignmentSchema.parse(input)
  const scope = commandInputScope(ctx, tenantId, organizationId)
  const em = ctx.container.resolve<EntityManager>('em').fork()
  const member = await em.transactional(async (trx) => {
    const record = await findOneWithDecryption(
      trx,
      StaffTeamMember,
      applyScopeToWhere<StaffTeamMember>({ id: memberId, deletedAt: null }, scope),
      { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
      scopeForDecryption(scope),
    )
    if (!record) {
      if (mode === 'undo') return null
      throw new CrudHttpError(404, { error: 'Team member not found.' })
    }
    ensureTenantScope(ctx, record.tenantId)
    ensureOrganizationScope(ctx, record.organizationId)
    const tags = normalizeTagList(Array.isArray(record.tags) ? record.tags : [])
    if (tags.includes(tag) === assign) {
      if (mode !== 'execute') return null
      if (assign) throw new CrudHttpError(409, { error: 'Tag already assigned.' })
      throw new CrudHttpError(404, { error: 'Tag assignment not found.' })
    }
    record.tags = assign ? [...tags, tag] : tags.filter((value) => value !== tag)
    record.updatedAt = new Date()
    await trx.flush()
    return record
  })
  if (member) {
    const emit = mode === 'undo' ? emitCrudUndoSideEffects : emitCrudSideEffects
    await emit({
      dataEngine: ctx.container.resolve<DataEngine>('dataEngine'),
      action: 'updated',
      entity: member,
      identifiers: { id: member.id, tenantId, organizationId },
      events: staffTeamMemberCrudEvents,
      indexer: { entityType: E.staff.staff_team_member },
    })
  }
  return { memberId }
}

const assignTeamMemberTagCommand: CommandHandler<StaffTeamMemberTagAssignmentInput, { memberId: string }> = {
  id: 'staff.team-members.tags.assign',
  replayAuthorization: { features: ['staff.manage_team'] },
  execute: (input, ctx) => changeTag(ctx, input, true, 'execute'),
  buildLog: async ({ input }) => {
    const { translate } = await resolveTranslations()
    const parsed = staffTeamMemberTagAssignmentSchema.parse(input)
    return {
      actionLabel: translate('staff.audit.teamMembers.tags.assign', 'Assign team member tag'),
      resourceKind: 'staff.teamMemberTagAssignment',
      resourceId: parsed.memberId,
      parentResourceKind: 'staff.teamMember',
      parentResourceId: parsed.memberId,
      tenantId: parsed.tenantId,
      organizationId: parsed.organizationId,
      payload: {
        undo: {
          before: {
            tag: parsed.tag.trim(),
            memberId: parsed.memberId,
            tenantId: parsed.tenantId,
            organizationId: parsed.organizationId,
          } satisfies TeamMemberTagAssignmentSnapshot,
        } satisfies TeamMemberTagAssignmentUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const before = extractUndoPayload<TeamMemberTagAssignmentUndoPayload>(logEntry)?.before
    if (before) await changeTag(ctx, before, false, 'undo')
  },
  redo: async ({ logEntry, ctx }) => {
    const before = extractUndoPayload<TeamMemberTagAssignmentUndoPayload>(logEntry)?.before
    if (!before) return { memberId: logEntry.resourceId ?? '' }
    return changeTag(ctx, before, true, 'redo')
  },
}

const unassignTeamMemberTagCommand: CommandHandler<StaffTeamMemberTagAssignmentInput, { memberId: string }> = {
  id: 'staff.team-members.tags.unassign',
  replayAuthorization: { features: ['staff.manage_team'] },
  execute: (input, ctx) => changeTag(ctx, input, false, 'execute'),
  buildLog: async ({ input }) => {
    const { translate } = await resolveTranslations()
    const parsed = staffTeamMemberTagAssignmentSchema.parse(input)
    return {
      actionLabel: translate('staff.audit.teamMembers.tags.unassign', 'Unassign team member tag'),
      resourceKind: 'staff.teamMemberTagAssignment',
      resourceId: parsed.memberId,
      parentResourceKind: 'staff.teamMember',
      parentResourceId: parsed.memberId,
      tenantId: parsed.tenantId,
      organizationId: parsed.organizationId,
      payload: {
        undo: {
          before: {
            tag: parsed.tag.trim(),
            memberId: parsed.memberId,
            tenantId: parsed.tenantId,
            organizationId: parsed.organizationId,
          } satisfies TeamMemberTagAssignmentSnapshot,
        } satisfies TeamMemberTagAssignmentUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const before = extractUndoPayload<TeamMemberTagAssignmentUndoPayload>(logEntry)?.before
    if (before) await changeTag(ctx, before, true, 'undo')
  },
}

registerCommand(assignTeamMemberTagCommand)
registerCommand(unassignTeamMemberTagCommand)
