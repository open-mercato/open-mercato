import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { EntityManager } from '@mikro-orm/postgresql'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { emitCrudSideEffects, emitCrudUndoSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import { invalidateCrudCache } from '@open-mercato/shared/lib/crud/cache'
import { ResourcesResourceTag, ResourcesResourceTagAssignment } from '../data/entities'
import {
  resourcesResourceTagAssignmentSchema,
  type ResourcesResourceTagAssignmentInput,
} from '../data/validators'
import { resourcesResourceTagAssignmentCrudEvents } from '../lib/crud'
import { ensureResourceScope, extractUndoPayload, flushTagChange, requireResourceInScope } from './shared'

type AssignmentInput = ResourcesResourceTagAssignmentInput
type AssignmentUndo = { before?: AssignmentInput | null }

async function publishAssignment(
  ctx: CommandRuntimeContext,
  entity: ResourcesResourceTagAssignment,
  action: 'created' | 'deleted' | 'updated',
  undo: boolean,
) {
  const emit = undo ? emitCrudUndoSideEffects : emitCrudSideEffects
  const { id, tenantId, organizationId } = entity
  const change = {
    dataEngine: ctx.container.resolve<DataEngine>('dataEngine'),
    entity,
    identifiers: { id, tenantId, organizationId },
    events: resourcesResourceTagAssignmentCrudEvents,
  }
  // Legacy subscribers rely on .updated, including when replay finds the link already present.
  await emit({ ...change, action: 'updated' })
  if (action === 'updated') return
  await emit({ ...change, action })
  await invalidateCrudCache(ctx.container, 'resources.resource', {
    tenantId, organizationId, id: typeof entity.resource === 'string' ? entity.resource : entity.resource.id,
  }, tenantId, 'resources.resource_tag_assignment.' + action, ['resources:resources_resource'])
}

async function addAssignment(ctx: CommandRuntimeContext, input: AssignmentInput, mode: 'create' | 'redo' | 'undo') {
  const scope = await ensureResourceScope(ctx, input)
  const em = ctx.container.resolve<EntityManager>('em').fork()
  const tag = await findOneWithDecryption(em, ResourcesResourceTag, { id: input.tagId, ...scope }, undefined, scope)
  if (!tag) throw new CrudHttpError(404, { error: 'Tag not found.' })
  const resource = await requireResourceInScope(em, input.resourceId, scope)
  const link = { tag, resource, ...scope }
  const existing = await findOneWithDecryption(em, ResourcesResourceTagAssignment, link, undefined, scope)
  if (existing) {
    if (mode === 'create') throw new CrudHttpError(409, { error: 'Tag already assigned.' })
    await publishAssignment(ctx, existing, 'updated', mode === 'undo')
    return { assignmentId: existing.id }
  }
  const assignment = em.create(ResourcesResourceTagAssignment, {
    ...link, createdAt: new Date(), updatedAt: new Date(),
  })
  em.persist(assignment)
  await flushTagChange(em, 'Tag already assigned.')
  await publishAssignment(ctx, assignment, 'created', mode === 'undo')
  return { assignmentId: assignment.id }
}

async function removeAssignment(ctx: CommandRuntimeContext, input: AssignmentInput, undo: boolean) {
  const scope = await ensureResourceScope(ctx, input)
  const em = ctx.container.resolve<EntityManager>('em').fork()
  const assignment = await findOneWithDecryption(em, ResourcesResourceTagAssignment, {
    tag: input.tagId, resource: input.resourceId, ...scope,
  }, undefined, scope)
  if (!assignment) {
    if (undo) return { assignmentId: null }
    throw new CrudHttpError(404, { error: 'Tag assignment not found.' })
  }
  em.remove(assignment)
  await em.flush()
  await publishAssignment(ctx, assignment, 'deleted', undo)
  return { assignmentId: assignment.id }
}

function assignmentLog(input: AssignmentInput, assignmentId: string | null, actionLabel: string) {
  const before = resourcesResourceTagAssignmentSchema.parse(input)
  return {
    actionLabel,
    resourceKind: 'resources.resourceTagAssignment',
    resourceId: assignmentId,
    parentResourceKind: 'resources.resource',
    parentResourceId: before.resourceId,
    tenantId: before.tenantId,
    organizationId: before.organizationId,
    payload: { undo: { before } satisfies AssignmentUndo },
  }
}

const assignResourceTagCommand: CommandHandler<AssignmentInput, { assignmentId: string }> = {
  id: 'resources.resourceTags.assign',
  replayAuthorization: { features: ['resources.manage_resources'] },
  async execute(rawInput, ctx) {
    return addAssignment(ctx, resourcesResourceTagAssignmentSchema.parse(rawInput), 'create')
  },
  buildLog: async ({ input, result }) => {
    const { translate } = await resolveTranslations()
    return assignmentLog(input, result.assignmentId, translate('resources.audit.resourceTags.assign', 'Assign resource tag'))
  },
  undo: async ({ logEntry, ctx }) => {
    const before = extractUndoPayload<AssignmentUndo>(logEntry)?.before
    if (before) await removeAssignment(ctx, before, true)
  },
  redo: async ({ logEntry, ctx }) => {
    const before = extractUndoPayload<AssignmentUndo>(logEntry)?.before
    if (!before) throw new CrudHttpError(400, { error: '[internal] redo snapshot unavailable for tag assignment' })
    return addAssignment(ctx, before, 'redo')
  },
}

const unassignResourceTagCommand: CommandHandler<AssignmentInput, { assignmentId: string | null }> = {
  id: 'resources.resourceTags.unassign',
  replayAuthorization: { features: ['resources.manage_resources'] },
  async execute(rawInput, ctx) {
    return removeAssignment(ctx, resourcesResourceTagAssignmentSchema.parse(rawInput), false)
  },
  buildLog: async ({ input, result }) => {
    const { translate } = await resolveTranslations()
    return assignmentLog(input, result.assignmentId, translate('resources.audit.resourceTags.unassign', 'Unassign resource tag'))
  },
  undo: async ({ logEntry, ctx }) => {
    const before = extractUndoPayload<AssignmentUndo>(logEntry)?.before
    if (before) await addAssignment(ctx, before, 'undo')
  },
}

registerCommand(assignResourceTagCommand)
registerCommand(unassignResourceTagCommand)
