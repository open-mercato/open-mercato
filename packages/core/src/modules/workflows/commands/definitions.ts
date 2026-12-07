import { z } from 'zod'
import { randomUUID } from 'node:crypto'
import { LockMode, UniqueConstraintViolationException } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { registerCommand, type CommandHandler, type CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { emitCrudSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { enforceCommandOptimisticLockWithGuards } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { WorkflowDefinition, WorkflowInstance, type WorkflowInstanceStatus } from '../data/entities'
import {
  createWorkflowDefinitionInputCheckedSchema,
  updateWorkflowDefinitionInputCheckedSchema,
  type CreateWorkflowDefinitionApiInput,
  type UpdateWorkflowDefinitionApiInput,
} from '../data/validators'
import { authorizeWorkflowGrantChange, normalizeGrantedFeatures, syncWorkflowDefinitionPrincipal } from '../lib/definition-grant'
import { parseDefinitionMutation } from '../lib/definition-mutation-validation'
import { ACTIVE_WORKFLOW_INSTANCE_STATUSES, buildStructuralEditConflictBody, diffDefinitionStructure } from '../lib/definition-edit-safety'
import { invalidateTriggerCache } from '../lib/event-trigger-service'
import { getCodeWorkflow } from '../lib/code-registry'

export const CREATE_WORKFLOW_DEFINITION_COMMAND = 'workflows.definitions.create'
export const UPDATE_WORKFLOW_DEFINITION_COMMAND = 'workflows.definitions.update'
export const DELETE_WORKFLOW_DEFINITION_COMMAND = 'workflows.definitions.delete'

type DefinitionTarget = { id: string }
export type UpdateDefinitionCommandInput = DefinitionTarget & { changes: UpdateWorkflowDefinitionApiInput }
type DefinitionScope = { tenantId: string; organizationId: string }

const resourceKind = 'workflows.definition'
const definitionIdSchema = z.string().min(1)
const legacyWaitingStatus = 'WAITING' as WorkflowInstanceStatus

async function getWriteContext(ctx: CommandRuntimeContext, requiredFeature: string) {
  const tenantId = ctx.auth?.tenantId
  const organizationId = ctx.selectedOrganizationId
  const userId = ctx.auth?.sub
  if (!tenantId || !organizationId || !userId) {
    throw new CrudHttpError(403, { error: 'Insufficient permissions' })
  }
  const scope = { tenantId, organizationId }
  const rbac = ctx.container.resolve<RbacService>('rbacService')
  if (!(await rbac.userHasAllFeatures(userId, [requiredFeature], scope))) {
    throw new CrudHttpError(403, { error: 'Insufficient permissions' })
  }
  return { scope, userId, rbac, em: ctx.transactionalEm ?? ctx.container.resolve<EntityManager>('em').fork() }
}

async function runDefinitionTransaction<Result>(
  ctx: CommandRuntimeContext,
  em: EntityManager,
  write: (trx: EntityManager) => Promise<Result>,
): Promise<Result> {
  return ctx.transactionalEm ? write(ctx.transactionalEm) : em.transactional(write)
}

async function findDefinitionForWrite(em: EntityManager, id: string, scope: DefinitionScope, ctx: CommandRuntimeContext) {
  const definition = await findOneWithDecryption(
    em,
    WorkflowDefinition,
    { id, ...scope, deletedAt: null },
    { lockMode: LockMode.PESSIMISTIC_WRITE },
    scope,
  )
  if (!definition) throw new CrudHttpError(404, { error: 'Workflow definition not found' })

  await enforceCommandOptimisticLockWithGuards(ctx.container, {
    resourceKind,
    resourceId: definition.id,
    current: definition.updatedAt,
    request: ctx.request,
  })
  return definition
}

async function finishWrite(ctx: CommandRuntimeContext, action: 'created' | 'updated' | 'deleted', definition: WorkflowDefinition) {
  const { id, tenantId, organizationId } = definition
  invalidateTriggerCache(tenantId, organizationId)
  await emitCrudSideEffects({
    dataEngine: ctx.container.resolve<DataEngine>('dataEngine'),
    action,
    entity: definition,
    identifiers: { id, tenantId, organizationId },
    actorUserId: ctx.auth?.sub,
    syncOrigin: ctx.syncOrigin,
    events: { module: 'workflows', entity: 'definition', persistent: true },
  })
  return definition
}

function logDefinition({ result }: { result: WorkflowDefinition }) {
  return {
    resourceKind,
    resourceId: result.id,
    tenantId: result.tenantId,
    organizationId: result.organizationId,
    replayable: false,
  }
}

const createDefinition: CommandHandler<CreateWorkflowDefinitionApiInput, WorkflowDefinition> = {
  id: CREATE_WORKFLOW_DEFINITION_COMMAND,
  async execute(rawInput, ctx) {
    const input = await parseDefinitionMutation(createWorkflowDefinitionInputCheckedSchema, rawInput)
    const { scope, userId, rbac, em } = await getWriteContext(ctx, 'workflows.definitions.create')
    const definition = await runDefinitionTransaction(ctx, em, async (trx) => {
      await ctx.beforeTransactionalWrite?.(trx, input)
      const existing = await findOneWithDecryption(
        trx,
        WorkflowDefinition,
        { workflowId: input.workflowId, tenantId: scope.tenantId },
        { fields: ['id'], orderBy: { version: 'DESC' } },
        { tenantId: scope.tenantId },
      )
      if (existing) {
        throw new CrudHttpError(409, { error: `Workflow definition with ID "${input.workflowId}" already exists` })
      }

      const grantedFeatures = normalizeGrantedFeatures(input.grantedFeatures)
      const grantFailure = await authorizeWorkflowGrantChange(rbac, {
        userId, scope, requested: grantedFeatures, current: [],
      })
      if (grantFailure) throw new CrudHttpError(grantFailure.status, grantFailure.body)

      const record = trx.create(WorkflowDefinition, {
        id: randomUUID(),
        workflowId: input.workflowId,
        workflowName: input.workflowName,
        description: input.description,
        version: input.version,
        definition: input.definition.interpolation
          ? input.definition
          : { ...input.definition, interpolation: 'strict' },
        metadata: input.metadata,
        enabled: input.enabled ?? true,
        grantedFeatures: grantedFeatures.length ? grantedFeatures : null,
        ...scope,
        createdBy: userId,
        updatedBy: userId,
        createdAt: new Date(),
        updatedAt: new Date(),
      })

      await trx.persist(record).flush()
      await syncWorkflowDefinitionPrincipal(ctx.container, record, { transactionalEm: trx })
      return record
    })
    return finishWrite(ctx, 'created', definition)
  },
  buildLog: logDefinition,
}

async function writeCodeOverride(
  trx: EntityManager,
  workflowId: string,
  input: UpdateWorkflowDefinitionApiInput,
  scope: DefinitionScope,
  userId: string,
  ctx: CommandRuntimeContext,
) {
  const codeDefinition = getCodeWorkflow(workflowId)
  if (!codeDefinition) throw new CrudHttpError(404, { error: 'Workflow definition not found' })

  const existing = await findOneWithDecryption(
    trx,
    WorkflowDefinition,
    { workflowId, ...scope },
    { lockMode: LockMode.PESSIMISTIC_WRITE, orderBy: { version: 'DESC' } },
    scope,
  )
  if (existing) {
    await enforceCommandOptimisticLockWithGuards(ctx.container, {
      resourceKind,
      resourceId: existing.id,
      current: existing.updatedAt,
      request: ctx.request,
    })
  }

  const now = new Date()
  const changes = {
    codeWorkflowId: workflowId,
    workflowName: codeDefinition.workflowName,
    description: codeDefinition.description,
    version: codeDefinition.version,
    definition: input.definition ?? (codeDefinition.definition as WorkflowDefinition['definition']),
    metadata: codeDefinition.metadata ?? null,
    enabled: input.enabled ?? codeDefinition.enabled,
    updatedBy: userId,
    updatedAt: now,
    deletedAt: null,
  }
  const override = existing ? Object.assign(existing, changes) : trx.create(WorkflowDefinition, {
    workflowId,
    ...scope,
    ...changes,
    createdBy: userId,
    createdAt: now,
  })

  await trx.persist(override).flush()
  return override
}

const updateDefinition: CommandHandler<UpdateDefinitionCommandInput, WorkflowDefinition> = {
  id: UPDATE_WORKFLOW_DEFINITION_COMMAND,
  async execute({ id: rawId, changes }, ctx) {
    const id = definitionIdSchema.parse(rawId)
    const input = await parseDefinitionMutation(updateWorkflowDefinitionInputCheckedSchema, changes)
    const { scope, userId, rbac, em } = await getWriteContext(ctx, 'workflows.definitions.edit')
    if (id.startsWith('code:')) {
      try {
        const override = await runDefinitionTransaction(ctx, em, async (trx) => {
          await ctx.beforeTransactionalWrite?.(trx, { id, changes: input })
          return writeCodeOverride(trx, id.slice('code:'.length), input, scope, userId, ctx)
        })
        invalidateTriggerCache(scope.tenantId, scope.organizationId)
        return override
      } catch (error) {
        if (error instanceof UniqueConstraintViolationException) {
          throw new CrudHttpError(409, { error: 'Workflow definition already exists' })
        }
        throw error
      }
    }

    const definition = await runDefinitionTransaction(ctx, em, async (trx) => {
      await ctx.beforeTransactionalWrite?.(trx, { id, changes: input })
      const record = await findDefinitionForWrite(trx, id, scope, ctx)

      if (input.definition !== undefined) {
        const structuralChanges = diffDefinitionStructure(record.definition, input.definition)
        if (structuralChanges.length) {
          const activeInstanceCount = await trx.count(WorkflowInstance, {
            definitionId: record.id,
            status: { $in: [...ACTIVE_WORKFLOW_INSTANCE_STATUSES] },
            ...scope,
            deletedAt: null,
          })
          if (activeInstanceCount > 0) {
            throw new CrudHttpError(409, buildStructuralEditConflictBody({
              definitionId: record.id,
              activeInstanceCount,
              changes: structuralChanges,
            }))
          }
        }
      }

      const previousGrant = normalizeGrantedFeatures(record.grantedFeatures)
      if (input.grantedFeatures !== undefined) {
        const requestedGrant = normalizeGrantedFeatures(input.grantedFeatures)
        const grantFailure = await authorizeWorkflowGrantChange(rbac, {
          userId, scope, requested: requestedGrant, current: previousGrant,
        })
        if (grantFailure) throw new CrudHttpError(grantFailure.status, grantFailure.body)
        record.grantedFeatures = requestedGrant.length ? requestedGrant : null
      }

      if (input.workflowName !== undefined) record.workflowName = input.workflowName
      if (input.description !== undefined) record.description = input.description
      if (input.version !== undefined) record.version = input.version
      if (input.definition !== undefined) record.definition = input.definition
      if (input.metadata !== undefined) record.metadata = input.metadata
      if (input.enabled !== undefined) record.enabled = input.enabled
      if (input.effectiveFrom !== undefined) record.effectiveFrom = input.effectiveFrom
      if (input.effectiveTo !== undefined) record.effectiveTo = input.effectiveTo
      record.updatedBy = userId
      record.updatedAt = new Date()

      await trx.flush()
      if (input.grantedFeatures !== undefined) {
        await syncWorkflowDefinitionPrincipal(ctx.container, record, { previousFeatures: previousGrant, transactionalEm: trx })
      }
      return record
    })
    return finishWrite(ctx, 'updated', definition)
  },
  buildLog: logDefinition,
}

const deleteDefinition: CommandHandler<DefinitionTarget, WorkflowDefinition> = {
  id: DELETE_WORKFLOW_DEFINITION_COMMAND,
  async execute({ id: rawId }, ctx) {
    const id = definitionIdSchema.parse(rawId)
    const { scope, em } = await getWriteContext(ctx, 'workflows.definitions.delete')
    const definition = await runDefinitionTransaction(ctx, em, async (trx) => {
      await ctx.beforeTransactionalWrite?.(trx, { id })
      const record = await findDefinitionForWrite(trx, id, scope, ctx)
      const activeInstances = await trx.count(WorkflowInstance, {
        definitionId: record.id,
        status: { $in: ['RUNNING', legacyWaitingStatus] },
        ...scope,
      })
      if (activeInstances > 0) {
        throw new CrudHttpError(409, { error: `Cannot delete workflow definition with ${activeInstances} active instance(s)` })
      }

      record.deletedAt = new Date()
      record.updatedAt = new Date()
      await trx.flush()
      return record
    })
    return finishWrite(ctx, 'deleted', definition)
  },
  buildLog: logDefinition,
}

registerCommand(createDefinition)
registerCommand(updateDefinition)
registerCommand(deleteDefinition)
