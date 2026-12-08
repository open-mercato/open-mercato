/**
 * Workflow Definition Detail API
 *
 * Endpoints:
 * - GET /api/workflows/definitions/[id] - Get workflow definition
 * - PUT /api/workflows/definitions/[id] - Update workflow definition
 * - DELETE /api/workflows/definitions/[id] - Delete workflow definition (soft delete)
 */

import { NextRequest, NextResponse } from 'next/server'
import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { z } from 'zod'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { resolveOrganizationScopeFilter, resolveSingleOrganizationIdOrDeny } from '@open-mercato/core/modules/directory/utils/organizationScopeFilter'
<<<<<<< HEAD
import { WorkflowDefinition, WorkflowInstance } from '../../../data/entities'
=======
import { WorkflowDefinition, type WorkflowDefinitionData } from '../../../data/entities'
>>>>>>> 0ffa89b374 (fix(security): enforce server-side authorization and execution boundaries (#11886))
import {
  updateWorkflowDefinitionInputSchema,
  updateWorkflowDefinitionInputCheckedSchema,
  type UpdateWorkflowDefinitionApiInput,
} from '../../../data/validators'
import { serializeWorkflowDefinition, serializeCodeWorkflowDefinition } from '../serialize'
import {
  workflowDefinitionDetailResponseSchema,
  workflowDefinitionMutationResponseSchema,
  workflowDefinitionDeleteResponseSchema,
  workflowErrorSchema,
} from '../../openapi'
import { invalidateTriggerCache } from '../../../lib/event-trigger-service'
<<<<<<< HEAD
import { normalizeDefinitionValidationIssues } from '../../../lib/definition-error-body'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import {
  mappingTargetIssuesForApi,
  UNSAFE_MAPPING_TARGET_MESSAGE,
  UNSAFE_MAPPING_TARGET_MESSAGE_KEY,
} from '../../../lib/mapping-target-validation'
=======
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { assertNoRecursiveSubWorkflow, parseDefinitionMutation } from '../../../lib/definition-mutation-validation'
>>>>>>> 0ffa89b374 (fix(security): enforce server-side authorization and execution boundaries (#11886))
import { getCodeWorkflow, getAllCodeWorkflows } from '../../../lib/code-registry'
import { codeWorkflowUuid } from '../../../lib/find-definition'
import {
  ACTIVE_WORKFLOW_INSTANCE_STATUSES,
  buildStructuralEditConflictBody,
  diffDefinitionStructure,
} from '../../../lib/definition-edit-safety'
import {
  authorizeWorkflowGrantChange,
  normalizeGrantedFeatures,
  syncWorkflowDefinitionPrincipal,
} from '../../../lib/definition-grant'
import { createGenericOptimisticLockReader } from '@open-mercato/shared/lib/crud/optimistic-lock'
import { registerOptimisticLockReaderIfAbsent } from '@open-mercato/shared/lib/crud/optimistic-lock-store'
import { validateCrudMutationGuard, runCrudMutationGuardAfterSuccess } from '@open-mercato/shared/lib/crud/mutation-guard'
import { enforceCommandOptimisticLockWithGuards } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { collectAgentInvokeGrantWarnings } from '../../../lib/agent-invoke-grant-warnings'
import { authorizeWorkflowDefinitionEdit, normalizeGrantedFeatures } from '../../../lib/definition-grant'
import { changesWorkflowExecution, changesWorkflowExecutionMetadata } from '../../../lib/definition-edit-safety'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { isUniqueViolation } from '@open-mercato/shared/lib/db/pg-errors'

const logger = createLogger('workflows')

registerOptimisticLockReaderIfAbsent({
  'workflows.definition': createGenericOptimisticLockReader({
    entity: WorkflowDefinition,
    idField: 'id',
    tenantField: 'tenantId',
    orgField: 'organizationId',
    softDeleteField: 'deletedAt',
  }),
})

export const metadata = {
  requireAuth: true,
  requireFeatures: ['workflows.definitions.view'],
}

interface RouteContext {
  params: Promise<{
    id: string
  }>
}

/**
 * GET /api/workflows/definitions/[id]
 *
 * Get a single workflow definition by ID
 */
export async function GET(
  request: NextRequest,
  context: RouteContext
) {
  try {
    const params = await context.params
    const container = await createRequestContainer()
    const em = container.resolve('em')
    const auth = await getAuthFromRequest(request)

    if (!auth) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const scope = await resolveOrganizationScopeForRequest({ container, auth, request })
    const tenantId = auth.tenantId
    const orgFilter = resolveOrganizationScopeFilter(scope, auth)

    // Handle code-based workflow definitions (code:<workflowId>)
    if (params.id.startsWith('code:')) {
      const workflowId = params.id.slice(5)
      const codeDef = getCodeWorkflow(workflowId)
      if (!codeDef) {
        return NextResponse.json(
          { error: 'Workflow definition not found' },
          { status: 404 }
        )
      }
      return NextResponse.json({
        data: serializeCodeWorkflowDefinition(codeDef, params.id),
      })
    }

    const definition = await em.findOne(WorkflowDefinition, {
      id: params.id,
      tenantId,
      ...orgFilter.where,
      deletedAt: null,
    })

    if (!definition) {
      // Instances started from an unpersisted code definition store the
      // deterministic codeWorkflowUuid(workflowId) as their definitionId
      // (see lib/find-definition.ts). Resolve that synthetic UUID back to
      // the code registry so lookups by instance.definitionId succeed.
      const codeDef = getAllCodeWorkflows().find(
        (workflow) => codeWorkflowUuid(workflow.workflowId) === params.id
      )
      if (codeDef) {
        return NextResponse.json({
          data: serializeCodeWorkflowDefinition(codeDef, `code:${codeDef.workflowId}`),
        })
      }
      return NextResponse.json(
        { error: 'Workflow definition not found' },
        { status: 404 }
      )
    }

    return NextResponse.json({ data: serializeWorkflowDefinition(definition) })
  } catch (error) {
    logger.error('Error getting workflow definition', { err: error })
    return NextResponse.json(
      { error: 'Failed to get workflow definition' },
      { status: 500 }
    )
  }
}

/**
 * PUT /api/workflows/definitions/[id]
 *
 * Update a workflow definition
 */
export async function PUT(
  request: NextRequest,
  context: RouteContext
) {
  try {
    const params = await context.params
    const container = await createRequestContainer()
    const em = container.resolve('em')
    const auth = await getAuthFromRequest(request)

    if (!auth) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const scope = await resolveOrganizationScopeForRequest({ container, auth, request })
    const tenantId = auth.tenantId
    const organizationId = resolveSingleOrganizationIdOrDeny(scope, auth)

    // Check edit permission
    const rbacService = container.resolve('rbacService')
    const hasPermission = await rbacService.userHasAllFeatures(
      auth.sub,
      ['workflows.definitions.edit'],
      {
        tenantId,
        organizationId,
      }
    )

    if (!hasPermission) {
      return NextResponse.json(
        { error: 'Insufficient permissions' },
        { status: 403 }
      )
    }

    const body = await request.json()

    // Validate input
    const validation = updateWorkflowDefinitionInputCheckedSchema.safeParse(body)
    if (!validation.success) {
      return NextResponse.json(
        {
          error: 'Validation failed',
          details: normalizeDefinitionValidationIssues(validation.error),
        },
        { status: 400 }
      )
    }

    const input: UpdateWorkflowDefinitionApiInput = validation.data
    const { translate } = await resolveTranslations()
    const mappingMessage = translate(UNSAFE_MAPPING_TARGET_MESSAGE_KEY, UNSAFE_MAPPING_TARGET_MESSAGE)
    const mappingIssues = input.definition
      ? mappingTargetIssuesForApi(input.definition, ['definition'], mappingMessage)
      : []
    if (mappingIssues.length > 0) {
      return NextResponse.json(
        { error: 'Validation failed', details: mappingIssues },
        { status: 400 }
      )
    }
    const guardResult = await validateCrudMutationGuard(container, {
      tenantId: tenantId ?? '',
      organizationId: organizationId ?? null,
      userId: auth.sub ?? '',
      resourceKind: 'workflows.definition',
      resourceId: params.id,
      operation: 'update',
      requestMethod: 'PUT',
      requestHeaders: request.headers,
      mutationPayload: input as Record<string, unknown>,
    })
    if (guardResult && !guardResult.ok) {
      return NextResponse.json(guardResult.body, { status: guardResult.status })
    }

    // Handle customizing a code-based workflow definition
    if (params.id.startsWith('code:')) {
<<<<<<< HEAD
=======
      if (!tenantId || !organizationId) {
        const { translate } = await resolveTranslations()
        return NextResponse.json({ error: translate('api.errors.forbidden', 'Forbidden') }, { status: 403 })
      }
      const guardResult = await validateCrudMutationGuard(container, {
        tenantId: tenantId ?? '',
        organizationId: organizationId ?? null,
        userId: auth.sub ?? '',
        resourceKind: 'workflows.definition',
        resourceId: params.id,
        operation: 'update',
        requestMethod: 'PUT',
        requestHeaders: request.headers,
        mutationPayload: input as Record<string, unknown>,
      })
      if (guardResult && !guardResult.ok) {
        return NextResponse.json(guardResult.body, { status: guardResult.status })
      }

      const em = container.resolve<EntityManager>('em')
>>>>>>> 0ffa89b374 (fix(security): enforce server-side authorization and execution boundaries (#11886))
      const workflowId = params.id.slice(5)
      const codeDef = getCodeWorkflow(workflowId)
      if (!codeDef) {
        return NextResponse.json(
          { error: 'Workflow definition not found' },
          { status: 404 }
        )
      }

      const updatedDefinition = input.definition ?? codeDef.definition as WorkflowDefinitionData
      await assertNoRecursiveSubWorkflow(updatedDefinition, codeDef.workflowId)

      const savedOverride = await em.transactional(async (transaction) => {
        const scope = { tenantId, organizationId }
        const existingOverride = await findOneWithDecryption(
          transaction,
          WorkflowDefinition,
          { workflowId: codeDef.workflowId, ...scope },
          { orderBy: { version: 'DESC' }, lockMode: LockMode.PESSIMISTIC_WRITE },
          scope,
        )
        if (existingOverride) {
          const executionChanged = changesWorkflowExecution(existingOverride.definition, updatedDefinition)
            || changesWorkflowExecutionMetadata(existingOverride.metadata, codeDef.metadata)
            || existingOverride.version !== codeDef.version
            || (!existingOverride.enabled && (input.enabled ?? codeDef.enabled))
            || !!existingOverride.deletedAt
          const failure = await authorizeWorkflowDefinitionEdit(rbacService, {
            userId: auth.sub,
            scope,
            current: existingOverride,
            requested: normalizeGrantedFeatures(existingOverride.grantedFeatures),
            executionChanged,
          })
          if (failure) throw new CrudHttpError(failure.status, failure.body)

          await enforceCommandOptimisticLockWithGuards(container, {
            resourceKind: 'workflows.definition',
            resourceId: existingOverride.id,
            current: existingOverride.updatedAt ?? null,
            request,
          })
          existingOverride.deletedAt = null
          existingOverride.workflowName = codeDef.workflowName
          existingOverride.description = codeDef.description
          existingOverride.version = codeDef.version
          existingOverride.definition = updatedDefinition
          existingOverride.metadata = codeDef.metadata ?? null
          existingOverride.enabled = input.enabled ?? codeDef.enabled
          existingOverride.codeWorkflowId = codeDef.workflowId
          existingOverride.updatedBy = auth.sub
          existingOverride.updatedAt = new Date()
          await transaction.flush()
          return existingOverride
        }

        const override = transaction.create(WorkflowDefinition, {
          workflowId: codeDef.workflowId,
          workflowName: codeDef.workflowName,
          description: codeDef.description,
          version: codeDef.version,
          definition: updatedDefinition,
          metadata: codeDef.metadata,
          enabled: input.enabled ?? codeDef.enabled,
          codeWorkflowId: codeDef.workflowId,
          tenantId,
          organizationId,
          createdBy: auth.sub,
          updatedBy: auth.sub,
          createdAt: new Date(),
          updatedAt: new Date(),
        })
        await transaction.persist(override).flush()
        return override
      }).catch(async (error: unknown) => {
        if (!isUniqueViolation(error)) throw error
        const { translate } = await resolveTranslations()
        throw new CrudHttpError(409, {
          error: translate('workflows.errors.codeOverrideConflict', 'This workflow version is unavailable for customization.'),
          code: 'WORKFLOW_CODE_OVERRIDE_CONFLICT',
        })
      })

      try {
        const eventBus = container.resolve('eventBus') as
          | { emitEvent(event: string, payload: unknown, options?: unknown): Promise<void> }
          | undefined
        if (eventBus && typeof eventBus.emitEvent === 'function') {
          await eventBus.emitEvent(
            'workflows.definition.customized',
            {
              id: savedOverride.id,
              workflowId: savedOverride.workflowId,
              codeWorkflowId: savedOverride.codeWorkflowId ?? null,
              tenantId: savedOverride.tenantId,
              organizationId: savedOverride.organizationId,
              userId: auth.sub ?? null,
            },
            { tenantId: savedOverride.tenantId, organizationId: savedOverride.organizationId, persistent: true },
          )
        }
      } catch (eventError) {
        logger.error('Failed to emit workflows.definition.customized event', { err: eventError })
      }

      if (guardResult?.shouldRunAfterSuccess) {
        await runCrudMutationGuardAfterSuccess(container, {
          tenantId: tenantId ?? '',
          organizationId: organizationId ?? null,
          userId: auth.sub ?? '',
          resourceKind: 'workflows.definition',
          resourceId: String(savedOverride.id),
          operation: 'update',
          requestMethod: 'PUT',
          requestHeaders: request.headers,
          metadata: guardResult.metadata,
        })
      }

      const overrideWarnings = await collectAgentInvokeGrantWarnings(container, {
        definition: savedOverride.definition,
        grantedFeatures: savedOverride.grantedFeatures,
      })

      return NextResponse.json({
        data: serializeWorkflowDefinition(savedOverride),
        message: 'Workflow definition customized successfully',
        ...(overrideWarnings.length ? { warnings: overrideWarnings } : {}),
      })
    }

    // Find existing definition
    const definition = await em.findOne(WorkflowDefinition, {
      id: params.id,
      tenantId,
      organizationId,
      deletedAt: null,
    })

    if (!definition) {
      return NextResponse.json(
        { error: 'Workflow definition not found' },
        { status: 404 }
      )
    }

    try {
      await enforceCommandOptimisticLockWithGuards(container, {
        resourceKind: 'workflows.definition',
        resourceId: definition.id,
        current: definition.updatedAt ?? null,
        request,
      })
    } catch (lockError) {
      if (isCrudHttpError(lockError)) {
        return NextResponse.json(lockError.body, { status: lockError.status })
      }
      throw lockError
    }

    // Edit-safety rule (spec 4.1). Instances pin this row and the engine
    // re-reads it on every advance, so a topology rewrite would re-point routes
    // under a running instance. Structural changes are refused while instances
    // are still executing; the structured body offers the new-version remedy.
    // Cosmetic, config and metadata edits stay in-place, and the per-user draft
    // layer (a separate route) is untouched so work-in-progress stays saveable.
    if (input.definition !== undefined) {
      const structuralChanges = diffDefinitionStructure(definition.definition, input.definition)
      if (structuralChanges.length > 0) {
        const activeInstanceCount = await em.count(WorkflowInstance, {
          definitionId: definition.id,
          status: { $in: [...ACTIVE_WORKFLOW_INSTANCE_STATUSES] },
          tenantId,
          organizationId,
          deletedAt: null,
        })
        if (activeInstanceCount > 0) {
          return NextResponse.json(
            buildStructuralEditConflictBody({
              definitionId: definition.id,
              activeInstanceCount,
              changes: structuralChanges,
            }),
            { status: 409 },
          )
        }
      }
    }

    // Update fields. workflowId is intentionally ignored — it identifies the
    // row and renaming would break references. Version is user-managed and
    // applied when supplied so the edit form can bump it explicitly.
    if (input.workflowName !== undefined) {
      definition.workflowName = input.workflowName
    }
    if (input.description !== undefined) {
      definition.description = input.description
    }
    if (input.version !== undefined) {
      definition.version = input.version
    }
    if (input.definition !== undefined) {
      definition.definition = input.definition
    }
    if (input.metadata !== undefined) {
      definition.metadata = input.metadata
    }
    if (input.enabled !== undefined) {
      definition.enabled = input.enabled
    }
    if (input.effectiveFrom !== undefined) {
      definition.effectiveFrom = input.effectiveFrom
    }
    if (input.effectiveTo !== undefined) {
      definition.effectiveTo = input.effectiveTo
    }

    // Execution identity. Absent leaves the stored grant untouched; an explicit
    // value is authorised against the SAVING user's own current features (never
    // the original author's) and the principal is re-scoped before the row is
    // flushed, so the column and the role ACL can never disagree.
    if (input.grantedFeatures !== undefined) {
      const requestedGrant = normalizeGrantedFeatures(input.grantedFeatures)
      const previousGrant = normalizeGrantedFeatures(definition.grantedFeatures)
      const grantFailure = await authorizeWorkflowGrantChange(rbacService, {
        userId: auth.sub,
        scope: { tenantId, organizationId },
        requested: requestedGrant,
        current: previousGrant,
      })
      if (grantFailure) {
        return NextResponse.json(grantFailure.body, { status: grantFailure.status })
      }
      definition.grantedFeatures = requestedGrant.length ? requestedGrant : null
      // Clearing a grant re-scopes the existing principal to no features rather
      // than leaving its old ACL behind.
      await syncWorkflowDefinitionPrincipal(container, definition, { previousFeatures: previousGrant })
    }

    definition.updatedBy = auth.sub
    definition.updatedAt = new Date()

    await em.flush()

    if (guardResult?.shouldRunAfterSuccess) {
      await runCrudMutationGuardAfterSuccess(container, {
        tenantId: tenantId ?? '',
        organizationId: organizationId ?? null,
        userId: auth.sub ?? '',
        resourceKind: 'workflows.definition',
        resourceId: String(definition.id),
        operation: 'update',
        requestMethod: 'PUT',
        requestHeaders: request.headers,
        metadata: guardResult.metadata,
      })
    }

    // Embedded triggers may have changed; invalidate the in-memory cache so
    // the wildcard event subscriber reloads them on the next event.
    if (tenantId) invalidateTriggerCache(tenantId, organizationId ?? undefined)

    const warnings = await collectAgentInvokeGrantWarnings(container, {
      definition: definition.definition,
      grantedFeatures: definition.grantedFeatures,
    })

    return NextResponse.json({
      data: serializeWorkflowDefinition(definition),
      message: 'Workflow definition updated successfully',
      ...(warnings.length ? { warnings } : {}),
    })
  } catch (error) {
    if (isCrudHttpError(error)) return NextResponse.json(error.body, { status: error.status })
    logger.error('Error updating workflow definition', { err: error })
    return NextResponse.json(
      { error: 'Failed to update workflow definition' },
      { status: 500 }
    )
  }
}

/**
 * DELETE /api/workflows/definitions/[id]
 *
 * Soft delete a workflow definition
 */
export async function DELETE(
  request: NextRequest,
  context: RouteContext
) {
  try {
    const params = await context.params
    const container = await createRequestContainer()
    const em = container.resolve('em')
    const auth = await getAuthFromRequest(request)

    if (!auth) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const scope = await resolveOrganizationScopeForRequest({ container, auth, request })
    const tenantId = auth.tenantId
    const organizationId = resolveSingleOrganizationIdOrDeny(scope, auth)

    // Check delete permission
    const rbacService = container.resolve('rbacService')
    const hasPermission = await rbacService.userHasAllFeatures(
      auth.sub,
      ['workflows.definitions.delete'],
      {
        tenantId,
        organizationId,
      }
    )

    if (!hasPermission) {
      return NextResponse.json(
        { error: 'Insufficient permissions' },
        { status: 403 }
      )
    }

    // Find existing definition
    const definition = await em.findOne(WorkflowDefinition, {
      id: params.id,
      tenantId,
      organizationId,
      deletedAt: null,
    })

    if (!definition) {
      return NextResponse.json(
        { error: 'Workflow definition not found' },
        { status: 404 }
      )
    }

    const guardResult = await validateCrudMutationGuard(container, {
      tenantId: tenantId ?? '',
      organizationId: organizationId ?? null,
      userId: auth.sub ?? '',
      resourceKind: 'workflows.definition',
      resourceId: params.id,
      operation: 'delete',
      requestMethod: 'DELETE',
      requestHeaders: request.headers,
    })
    if (guardResult && !guardResult.ok) {
      return NextResponse.json(guardResult.body, { status: guardResult.status })
    }

    // Check if there are active workflow instances using this definition
    const { WorkflowInstance } = await import('../../../data/entities')
    const activeInstances = await em.count(WorkflowInstance, {
      definitionId: definition.id,
      status: { $in: ['RUNNING', 'WAITING'] },
    })

    if (activeInstances > 0) {
      return NextResponse.json(
        {
          error: `Cannot delete workflow definition with ${activeInstances} active instance(s)`,
        },
        { status: 409 }
      )
    }

    // Soft delete
    definition.deletedAt = new Date()
    definition.updatedAt = new Date()

    await em.flush()

    if (guardResult?.shouldRunAfterSuccess) {
      await runCrudMutationGuardAfterSuccess(container, {
        tenantId: tenantId ?? '',
        organizationId: organizationId ?? null,
        userId: auth.sub ?? '',
        resourceKind: 'workflows.definition',
        resourceId: String(definition.id),
        operation: 'delete',
        requestMethod: 'DELETE',
        requestHeaders: request.headers,
        metadata: guardResult.metadata,
      })
    }

    if (tenantId) invalidateTriggerCache(tenantId, organizationId ?? undefined)

    return NextResponse.json({
      message: 'Workflow definition deleted successfully',
    })
  } catch (error) {
    if (isCrudHttpError(error)) return NextResponse.json(error.body, { status: error.status })
    logger.error('Error deleting workflow definition', { err: error })
    return NextResponse.json(
      { error: 'Failed to delete workflow definition' },
      { status: 500 }
    )
  }
}

export const openApi = {
  methods: {
    GET: {
      summary: 'Get workflow definition',
      description: 'Get a single workflow definition by ID. Returns the complete workflow structure including steps and transitions (with embedded activities).',
      tags: ['Workflows'],
      pathParams: z.object({
        id: z.string().describe('UUID for DB definitions, or "code:<workflowId>" for code-based definitions'),
      }),
      responses: [
        {
          status: 200,
          description: 'Workflow definition found',
          schema: workflowDefinitionDetailResponseSchema,
          example: {
            data: {
              id: '123e4567-e89b-12d3-a456-426614174000',
              workflowId: 'checkout-flow',
              workflowName: 'Checkout Flow',
              description: 'Complete checkout workflow for processing orders',
              version: 1,
              definition: {
                steps: [
                  {
                    stepId: 'start',
                    stepName: 'Start',
                    stepType: 'START',
                  },
                  {
                    stepId: 'validate-cart',
                    stepName: 'Validate Cart',
                    stepType: 'AUTOMATED',
                    description: 'Validate cart items and check inventory',
                  },
                  {
                    stepId: 'payment',
                    stepName: 'Process Payment',
                    stepType: 'AUTOMATED',
                    description: 'Charge payment method',
                    retryPolicy: {
                      maxAttempts: 3,
                      backoffMs: 1000,
                    },
                  },
                  {
                    stepId: 'end',
                    stepName: 'End',
                    stepType: 'END',
                  },
                ],
                transitions: [
                  {
                    transitionId: 'start-to-validate',
                    fromStepId: 'start',
                    toStepId: 'validate-cart',
                    trigger: 'auto',
                  },
                  {
                    transitionId: 'validate-to-payment',
                    fromStepId: 'validate-cart',
                    toStepId: 'payment',
                    trigger: 'auto',
                  },
                  {
                    transitionId: 'payment-to-end',
                    fromStepId: 'payment',
                    toStepId: 'end',
                    trigger: 'auto',
                    activities: [
                      {
                        activityName: 'Send Order Confirmation',
                        activityType: 'SEND_EMAIL',
                        config: {
                          to: '{{context.customerEmail}}',
                          subject: 'Order Confirmation #{{context.orderId}}',
                          template: 'order_confirmation',
                        },
                      },
                    ],
                  },
                ],
              },
              enabled: true,
              tenantId: '123e4567-e89b-12d3-a456-426614174001',
              organizationId: '123e4567-e89b-12d3-a456-426614174002',
              createdAt: '2025-12-08T10:00:00.000Z',
              updatedAt: '2025-12-08T10:00:00.000Z',
            },
          },
        },
        {
          status: 404,
          description: 'Workflow definition not found',
          schema: workflowErrorSchema,
          example: {
            error: 'Workflow definition not found',
          },
        },
      ],
    },
    PUT: {
      summary: 'Update workflow definition',
      description: 'Update an existing workflow definition. Supports partial updates - only provided fields will be updated.',
      tags: ['Workflows'],
      pathParams: z.object({
        id: z.string().uuid(),
      }),
      requestBody: {
        schema: updateWorkflowDefinitionInputSchema,
        example: {
          definition: {
            steps: [
              {
                stepId: 'start',
                stepName: 'Start',
                stepType: 'START',
              },
              {
                stepId: 'validate-cart',
                stepName: 'Validate Cart',
                stepType: 'AUTOMATED',
              },
              {
                stepId: 'payment',
                stepName: 'Process Payment',
                stepType: 'AUTOMATED',
              },
              {
                stepId: 'confirmation',
                stepName: 'Order Confirmation',
                stepType: 'AUTOMATED',
              },
              {
                stepId: 'end',
                stepName: 'End',
                stepType: 'END',
              },
            ],
            transitions: [
              {
                transitionId: 'start-to-validate',
                fromStepId: 'start',
                toStepId: 'validate-cart',
                trigger: 'auto',
              },
              {
                transitionId: 'validate-to-payment',
                fromStepId: 'validate-cart',
                toStepId: 'payment',
                trigger: 'auto',
              },
              {
                transitionId: 'payment-to-confirmation',
                fromStepId: 'payment',
                toStepId: 'confirmation',
                trigger: 'auto',
              },
              {
                transitionId: 'confirmation-to-end',
                fromStepId: 'confirmation',
                toStepId: 'end',
                trigger: 'auto',
              },
            ],
          },
          enabled: true,
        },
      },
      responses: [
        {
          status: 200,
          description: 'Workflow definition updated successfully',
          schema: workflowDefinitionMutationResponseSchema,
          example: {
            data: {
              id: '123e4567-e89b-12d3-a456-426614174000',
              workflowId: 'checkout-flow',
              workflowName: 'Checkout Flow',
              description: 'Complete checkout workflow for processing orders',
              version: 1,
              definition: {
                steps: [
                  { stepId: 'start', stepName: 'Start', stepType: 'START' },
                  {
                    stepId: 'validate-cart',
                    stepName: 'Validate Cart',
                    stepType: 'AUTOMATED',
                  },
                  {
                    stepId: 'payment',
                    stepName: 'Process Payment',
                    stepType: 'AUTOMATED',
                  },
                  {
                    stepId: 'confirmation',
                    stepName: 'Order Confirmation',
                    stepType: 'AUTOMATED',
                  },
                  { stepId: 'end', stepName: 'End', stepType: 'END' },
                ],
                transitions: [
                  {
                    transitionId: 'start-to-validate',
                    fromStepId: 'start',
                    toStepId: 'validate-cart',
                    trigger: 'auto',
                  },
                  {
                    transitionId: 'validate-to-payment',
                    fromStepId: 'validate-cart',
                    toStepId: 'payment',
                    trigger: 'auto',
                  },
                  {
                    transitionId: 'payment-to-confirmation',
                    fromStepId: 'payment',
                    toStepId: 'confirmation',
                    trigger: 'auto',
                  },
                  {
                    transitionId: 'confirmation-to-end',
                    fromStepId: 'confirmation',
                    toStepId: 'end',
                    trigger: 'auto',
                  },
                ],
              },
              enabled: true,
              tenantId: '123e4567-e89b-12d3-a456-426614174001',
              organizationId: '123e4567-e89b-12d3-a456-426614174002',
              createdAt: '2025-12-08T10:00:00.000Z',
              updatedAt: '2025-12-08T11:30:00.000Z',
            },
            message: 'Workflow definition updated successfully',
          },
        },
        {
          status: 400,
          description: 'Validation error',
          schema: workflowErrorSchema,
          example: {
            error: 'Validation failed',
            details: [
              {
                path: ['definition'],
                code: 'invalid_type',
                message: 'Invalid input: expected object, received string',
                expected: 'object',
                got: 'string',
              },
            ],
          },
        },
        {
          status: 404,
          description: 'Workflow definition not found',
          schema: workflowErrorSchema,
          example: {
            error: 'Workflow definition not found',
          },
        },
        {
          status: 409,
          description:
            'Structural change refused while instances are still running, optimistic-lock conflict, or a code override version is unavailable.',
          schema: workflowErrorSchema,
          example: {
            error: 'Structural changes require a new version while instances are still running',
            code: 'WORKFLOW_STRUCTURAL_EDIT_REQUIRES_NEW_VERSION',
            definitionId: '123e4567-e89b-12d3-a456-426614174000',
            activeInstanceCount: 3,
            activeStatuses: ['RUNNING', 'PAUSED', 'WAITING_FOR_ACTIVITIES', 'FORKED', 'COMPENSATING'],
            changes: [{ kind: 'transitionRetargeted', id: 't_lz3k9_ab12cd34e' }],
            remedy: {
              action: 'createVersion',
              method: 'POST',
              endpoint: '/api/workflows/definitions/123e4567-e89b-12d3-a456-426614174000/publish',
            },
          },
        },
      ],
    },
    DELETE: {
      summary: 'Delete workflow definition',
      description: 'Soft delete a workflow definition. Cannot be deleted if there are active workflow instances (RUNNING or WAITING status) using this definition.',
      tags: ['Workflows'],
      pathParams: z.object({
        id: z.string().uuid(),
      }),
      responses: [
        {
          status: 200,
          description: 'Workflow definition deleted successfully',
          schema: workflowDefinitionDeleteResponseSchema,
          example: {
            message: 'Workflow definition deleted successfully',
          },
        },
        {
          status: 404,
          description: 'Workflow definition not found',
          schema: workflowErrorSchema,
          example: {
            error: 'Workflow definition not found',
          },
        },
        {
          status: 409,
          description: 'Cannot delete - active workflow instances exist',
          schema: workflowErrorSchema,
          example: {
            error: 'Cannot delete workflow definition with 3 active instance(s)',
          },
        },
      ],
    },
  },
}
