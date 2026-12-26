import { z } from 'zod'
import { randomUUID } from 'node:crypto'
import { LockMode, UniqueConstraintViolationException } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { registerCommand, type CommandHandler, type CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { emitCrudSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { isUniqueViolation } from '@open-mercato/shared/lib/db/pg-errors'
import { enforceCommandOptimisticLockWithGuards } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { WorkflowDefinition, type WorkflowDefinitionData } from '../data/entities'
import {
  createWorkflowDefinitionInputCheckedSchema,
  updateWorkflowDefinitionInputCheckedSchema,
  type CreateWorkflowDefinitionApiInput,
  type UpdateWorkflowDefinitionApiInput,
} from '../data/validators'
import { authorizeWorkflowDefinitionEdit, authorizeWorkflowGrantChange, normalizeGrantedFeatures, syncWorkflowDefinitionPrincipal } from '../lib/definition-grant'
import { assertNoRecursiveSubWorkflow, parseDefinitionMutation } from '../lib/definition-mutation-validation'
import { activeRunCount, assertWorkflowEditSafe } from '../lib/definition-write-safety'
import { changesWorkflowExecution, changesWorkflowExecutionMetadata } from '../lib/definition-edit-safety'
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
        { workflowId: input.workflowId, tenantId: scope.tenantId, organizationId: scope.organizationId, deletedAt: null },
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
        metadata: input.metadata ? { ...input.metadata, generatedBy: undefined } : input.metadata,
        kind: input.kind ?? 'workflow',
        lifecycle: input.lifecycle ?? 'published',
        enabled: input.enabled ?? true,
        effectiveFrom: input.effectiveFrom ?? null,
        effectiveTo: input.effectiveTo ?? null,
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
  rbac: RbacService,
  ctx: CommandRuntimeContext,
) {
  const codeDefinition = getCodeWorkflow(workflowId)
  if (!codeDefinition) throw new CrudHttpError(404, { error: 'Workflow definition not found' })

  const updatedDefinition = input.definition ?? (codeDefinition.definition as WorkflowDefinitionData)
  await assertNoRecursiveSubWorkflow(updatedDefinition, codeDefinition.workflowId)

  const existing = await findOneWithDecryption(
    trx,
    WorkflowDefinition,
    { workflowId, ...scope },
    { lockMode: LockMode.PESSIMISTIC_WRITE, orderBy: { version: 'DESC' } },
    scope,
  )
  if (existing) {
    const executionChanged = changesWorkflowExecution(existing.definition, updatedDefinition)
      || changesWorkflowExecutionMetadata(existing.metadata, codeDefinition.metadata)
      || existing.version !== codeDefinition.version
      || (!existing.enabled && (input.enabled ?? codeDefinition.enabled))
      || !!existing.deletedAt
    const failure = await authorizeWorkflowDefinitionEdit(rbac, {
      userId,
      scope,
      current: existing,
      requested: normalizeGrantedFeatures(existing.grantedFeatures),
      executionChanged,
    })
    if (failure) throw new CrudHttpError(failure.status, failure.body)

    await assertWorkflowEditSafe(trx, existing, updatedDefinition)
    await enforceCommandOptimisticLockWithGuards(ctx.container, {
      resourceKind,
      resourceId: existing.id,
      current: existing.updatedAt ?? null,
      request: ctx.request,
    })
  }

  const now = new Date()
  const changes = {
    codeWorkflowId: workflowId,
    workflowName: codeDefinition.workflowName,
    description: codeDefinition.description,
    version: codeDefinition.version,
    definition: updatedDefinition,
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
          return writeCodeOverride(trx, id.slice('code:'.length), input, scope, userId, rbac, ctx)
        })
        invalidateTriggerCache(scope.tenantId, scope.organizationId)
        return override
      } catch (error) {
        if (error instanceof UniqueConstraintViolationException || isUniqueViolation(error)) {
          const { translate } = await resolveTranslations()
          throw new CrudHttpError(409, {
            error: translate('workflows.errors.codeOverrideConflict', 'This workflow version is unavailable for customization.'),
            code: 'WORKFLOW_CODE_OVERRIDE_CONFLICT',
          })
        }
        throw error
      }
    }

    const definition = await runDefinitionTransaction(ctx, em, async (trx) => {
      await ctx.beforeTransactionalWrite?.(trx, { id, changes: input })
      const record = await findDefinitionForWrite(trx, id, scope, ctx)

      if (input.definition !== undefined || (input.enabled === true && !record.enabled)) {
        await assertNoRecursiveSubWorkflow(input.definition ?? record.definition, record.workflowId)
      }
      if (input.definition !== undefined) await assertWorkflowEditSafe(trx, record, input.definition)

      const previousGrant = normalizeGrantedFeatures(record.grantedFeatures)
      const requestedGrant = input.grantedFeatures === undefined
        ? previousGrant
        : normalizeGrantedFeatures(input.grantedFeatures)
      const executionChanged = (input.definition !== undefined && changesWorkflowExecution(record.definition, input.definition))
        || (input.metadata !== undefined && changesWorkflowExecutionMetadata(record.metadata, input.metadata))
        || (input.enabled === true && !record.enabled)
        || (input.lifecycle !== undefined && input.lifecycle !== record.lifecycle)
        || (input.kind !== undefined && input.kind !== record.kind)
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
      if (input.metadata !== undefined) {
        const generatedBy = record.metadata?.generatedBy
        record.metadata = generatedBy || input.metadata ? { ...input.metadata, generatedBy } : input.metadata
      }
      if (input.kind !== undefined) record.kind = input.kind
      if (input.lifecycle !== undefined) record.lifecycle = input.lifecycle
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
      const activeInstances = await activeRunCount(trx, record)
      if (activeInstances > 0) {
        throw new CrudHttpError(409, { error: `Cannot delete workflow definition with ${activeInstances} active instance(s)` })
      }

      const previousFeatures = normalizeGrantedFeatures(record.grantedFeatures)
      record.grantedFeatures = null
      await syncWorkflowDefinitionPrincipal(ctx.container, record, { previousFeatures, transactionalEm: trx })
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
