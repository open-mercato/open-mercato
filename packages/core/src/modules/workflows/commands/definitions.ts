import { z } from 'zod'
import { randomUUID } from 'node:crypto'
import { LockMode } from '@mikro-orm/core'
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
import { authorizeWorkflowDefinitionEdit, authorizeWorkflowGrantChange, normalizeGrantedFeatures, syncWorkflowDefinitionPrincipal } from '../lib/definition-grant'
import { assertNoRecursiveSubWorkflow, parseDefinitionMutation } from '../lib/definition-mutation-validation'
import { ACTIVE_WORKFLOW_INSTANCE_STATUSES, buildStructuralEditConflictBody, changesWorkflowExecution, changesWorkflowExecutionMetadata, diffDefinitionStructure } from '../lib/definition-edit-safety'
import { invalidateTriggerCache } from '../lib/event-trigger-service'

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
    await assertNoRecursiveSubWorkflow(input.definition, input.workflowId)
    const { scope, userId, rbac, em } = await getWriteContext(ctx, 'workflows.definitions.create')
    const definition = await runDefinitionTransaction(ctx, em, async (trx) => {
      await ctx.beforeTransactionalWrite?.(trx, input)
      const existing = await findOneWithDecryption(
        trx,
        WorkflowDefinition,
        { workflowId: input.workflowId, tenantId: scope.tenantId, organizationId: scope.organizationId },
        { fields: ['id'], orderBy: { version: 'DESC' } },
        { tenantId: scope.tenantId, organizationId: scope.organizationId },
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

const updateDefinition: CommandHandler<UpdateDefinitionCommandInput, WorkflowDefinition> = {
  id: UPDATE_WORKFLOW_DEFINITION_COMMAND,
  async execute({ id: rawId, changes }, ctx) {
    const id = definitionIdSchema.parse(rawId)
    const input = await parseDefinitionMutation(updateWorkflowDefinitionInputCheckedSchema, changes)
    const { scope, userId, rbac, em } = await getWriteContext(ctx, 'workflows.definitions.edit')
    const definition = await runDefinitionTransaction(ctx, em, async (trx) => {
      await ctx.beforeTransactionalWrite?.(trx, { id, changes: input })
      const record = await findDefinitionForWrite(trx, id, scope, ctx)

      if (input.definition !== undefined || (input.enabled === true && !record.enabled)) {
        await assertNoRecursiveSubWorkflow(input.definition ?? record.definition, record.workflowId)
      }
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
      const requestedGrant = input.grantedFeatures === undefined
        ? previousGrant
        : normalizeGrantedFeatures(input.grantedFeatures)
      const executionChanged = (input.definition !== undefined && changesWorkflowExecution(record.definition, input.definition))
        || (input.metadata !== undefined && changesWorkflowExecutionMetadata(record.metadata, input.metadata))
        || (input.enabled === true && !record.enabled)
        || (input.version !== undefined && input.version !== record.version)
        || (input.effectiveFrom !== undefined && input.effectiveFrom?.getTime() !== record.effectiveFrom?.getTime())
        || (input.effectiveTo !== undefined && input.effectiveTo?.getTime() !== record.effectiveTo?.getTime())
      const grantFailure = await authorizeWorkflowDefinitionEdit(rbac, {
        userId, scope, current: record, requested: requestedGrant, executionChanged,
      })
      if (grantFailure) throw new CrudHttpError(grantFailure.status, grantFailure.body)
      if (input.grantedFeatures !== undefined) {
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
