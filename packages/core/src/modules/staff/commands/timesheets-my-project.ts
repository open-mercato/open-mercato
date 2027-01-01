import type { EntityManager } from '@mikro-orm/postgresql'
import { LockMode } from '@mikro-orm/core'
import { z } from 'zod'
import { registerCommand, type CommandHandler, type CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { emitCrudSideEffects, emitCrudUndoSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { StaffTimeProjectMember } from '../data/entities'
import { staffMyProjectVisibilityUpdateSchema } from '../data/validators'
import { staffTimeProjectMemberCrudEvents } from '../lib/crud'
import { findCurrentTimesheetStaffMember } from '../lib/staffMemberResolver'
import {
  isWithinAssignmentWindow,
  normalizeAssignmentGraceDays,
  resolveAssignmentGraceDaysFromContainer,
  toDayIndex,
} from '../lib/time-tracking/projectAssignment'
import { ensureOrganizationScope, ensureTenantScope, extractUndoPayload } from './shared'

export const myProjectVisibilityCommandId = 'staff.timesheets.time_project_members.update_visibility'
const inputSchema = staffMyProjectVisibilityUpdateSchema.extend({
  projectId: z.string().uuid(),
  membershipId: z.string().uuid(),
})

export type MyProjectVisibilityInput = z.infer<typeof inputSchema>
export type MyProjectVisibilityResult = MyProjectVisibilityInput & {
  tenantId: string
  organizationId: string
  previous: boolean
}

// Resolve the guard target first, then recheck the same active assignment under
// the write lock. Both paths derive the staff member from the caller.
export async function requireMyGridMembership(
  em: EntityManager,
  ctx: CommandRuntimeContext,
  projectId: string,
  membershipId?: string,
): Promise<StaffTimeProjectMember> {
  const tenantId = ctx.auth?.tenantId ?? ctx.organizationScope?.tenantId
  const organizationId = ctx.selectedOrganizationId
  const { translate } = await resolveTranslations()
  if (!ctx.auth || !tenantId || !organizationId) {
    throw new CrudHttpError(400, { error: translate('staff.errors.missingScope', 'Missing tenant or organization scope.') })
  }
  ensureTenantScope(ctx, tenantId)
  ensureOrganizationScope(ctx, organizationId)
  const scope = { tenantId, organizationId }
  const staffMember = await findCurrentTimesheetStaffMember(em, ctx.auth, scope)
  if (!staffMember) {
    throw new CrudHttpError(403, {
      error: translate('staff.timesheets.errors.noStaffMember', 'No staff member linked to your account.'),
    })
  }
  const graceDays = normalizeAssignmentGraceDays(await resolveAssignmentGraceDaysFromContainer(ctx.container, tenantId))
  const membership = await findOneWithDecryption(
    em,
    StaffTimeProjectMember,
    {
      ...scope,
      ...(membershipId ? { id: membershipId } : {}),
      timeProjectId: projectId,
      staffMemberId: staffMember.id,
      deletedAt: null,
      status: 'active',
    },
    membershipId ? { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true } : {},
    scope,
  )
  if (!membership || !isWithinAssignmentWindow(membership, toDayIndex(new Date())!, graceDays)) {
    throw new CrudHttpError(404, {
      error: translate('staff.timesheets.errors.notAssigned', 'You are not assigned to this project.'),
    })
  }
  return membership
}

async function setVisibility(input: MyProjectVisibilityInput, ctx: CommandRuntimeContext, undo = false) {
  const { projectId, membershipId, showInGrid } = inputSchema.parse(input)
  const em = (ctx.container.resolve('em') as EntityManager).fork()
  const { membership, previous } = await em.transactional(async (tx) => {
    const membership = await requireMyGridMembership(tx, ctx, projectId, membershipId)
    const previous = membership.showInGrid ?? false
    if (previous !== showInGrid) {
      membership.showInGrid = showInGrid
      membership.updatedAt = new Date()
      await tx.flush()
    }
    return { membership, previous }
  })
  const { tenantId, organizationId } = membership
  if (previous !== showInGrid) {
    const emit = undo ? emitCrudUndoSideEffects : emitCrudSideEffects
    await emit({
      dataEngine: ctx.container.resolve('dataEngine'),
      action: 'updated',
      entity: membership,
      identifiers: { id: membership.id, tenantId, organizationId },
      events: staffTimeProjectMemberCrudEvents,
      indexer: { entityType: 'staff:staff_time_project_member' },
    })
  }
  return { tenantId, organizationId, projectId, membershipId, showInGrid, previous }
}

const updateMyProjectVisibility: CommandHandler<MyProjectVisibilityInput, MyProjectVisibilityResult> = {
  id: myProjectVisibilityCommandId,
  replayAuthorization: { features: ['staff.timesheets.manage_own'] },
  execute: (input, ctx) => setVisibility(input, ctx),
  async buildLog({ result }) {
    if (result.previous === result.showInGrid) return null
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('staff.audit.timesheets.time_project_members.update', 'Update time project member'),
      resourceKind: 'staff.timesheets.time_project_member',
      resourceId: result.membershipId,
      tenantId: result.tenantId,
      organizationId: result.organizationId,
      changes: { showInGrid: { from: result.previous, to: result.showInGrid } },
      payload: { undo: { projectId: result.projectId, membershipId: result.membershipId, showInGrid: result.previous } },
    }
  },
  async undo({ logEntry, ctx }) {
    const input = extractUndoPayload<MyProjectVisibilityInput>(logEntry)
    if (input) await setVisibility(input, ctx, true)
  },
}

registerCommand(updateMyProjectVisibility)
