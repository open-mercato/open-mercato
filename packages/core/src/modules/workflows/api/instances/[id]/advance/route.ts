/**
 * POST /api/workflows/instances/:id/advance
 *
 * Manually advance a workflow instance to the next step
 * Useful for:
 * - Manual workflow progression in demos
 * - Step-by-step testing
 * - User-triggered transitions
 * - Manual approval flows
 */

import { toRouteErrorResponse } from '@open-mercato/shared/lib/crud/route-error-response'
import { NextRequest, NextResponse } from 'next/server'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { workflowRouteAuth, type WorkflowRouteAuth, resolveWorkflowOrganizationId, isWorkflowUuid } from '../../../../lib/route-context'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { findDefinitionForInstance } from '../../../../lib/find-definition'
import { hasInvokeAgentActivity } from '../../../../lib/agent-review'
import { LockMode, type EntityManager } from '@mikro-orm/postgresql'
import { resolveWorkflowDefinitionExecutionUserId } from '../../../../lib/definition-grant'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { WorkflowInstance } from '../../../../data/entities'
import type * as WorkflowExecutor from '../../../../lib/workflow-executor'
import type * as TransitionHandler from '../../../../lib/transition-handler'
import { localizeRuntimeErrorMessage, mergeFailureDetails } from '../../../../lib/workflow-failure-message'
import { z } from 'zod'
import {
  workflowsTag,
  workflowUuidPathSchema,
  advanceWorkflowRequestSchema,
  advanceWorkflowResponseSchema,
  workflowErrorSchema,
} from '../../../openapi'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { enforceCommandOptimisticLockWithGuards } from '@open-mercato/shared/lib/crud/optimistic-lock-command'

const logger = createLogger('workflows')

// Validation schema
const advanceWorkflowSchema = z.object({
  toStepId: z.string().optional(), // Optional - will auto-select if not provided
  triggerData: z.record(z.string(), z.unknown()).optional(), // Optional trigger data
  contextUpdates: z.record(z.string(), z.unknown()).optional(), // Optional context updates
})

type AdvanceWorkflowInput = z.infer<typeof advanceWorkflowSchema>

interface RouteContext {
  params: Promise<{
    id: string
  }>
}

/**
 * POST /api/workflows/instances/:id/advance
 *
 * Advance workflow to next step
 */
export async function POST(request: NextRequest, context: RouteContext & WorkflowRouteAuth) {
  try {
    const container = await createRequestContainer()
    const em = container.resolve<EntityManager>('em')
    const auth = await workflowRouteAuth(request, context)

    if (!auth) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const scope = await resolveOrganizationScopeForRequest({ container, auth, request })
    const tenantId = auth.tenantId
    const organizationId = await resolveWorkflowOrganizationId(scope, auth)

    if (!tenantId || !organizationId) {
      return NextResponse.json(
        { error: 'Missing tenant or organization context' },
        { status: 400 }
      )
    }

    // Get instance ID from params
    const params = await context.params
    if (!isWorkflowUuid(params.id)) return NextResponse.json({ error: 'Invalid workflow ID' }, { status: 400 })
    const instanceId = params.id

    // Check permission
    const rbacService = container.resolve('rbacService')
    const hasPermission = await rbacService.userHasAllFeatures(
      auth.sub,
      ['workflows.instances.advance'],
      { tenantId, organizationId }
    )

    if (!hasPermission) {
      return NextResponse.json(
        { error: 'Insufficient permissions' },
        { status: 403 }
      )
    }

    // Parse request body
    const body = await readJsonSafe<Record<string, unknown>>(request, {})
    const validation = advanceWorkflowSchema.safeParse(body)

    if (!validation.success) {
      return NextResponse.json(
        {
          error: 'Validation failed',
          details: validation.error.issues,
        },
        { status: 400 }
      )
    }

    const input: AdvanceWorkflowInput = validation.data
    const requestedContextUpdates = input.contextUpdates && Object.keys(input.contextUpdates).length > 0
      ? input.contextUpdates
      : undefined

    if (requestedContextUpdates) {
      const allowed = await rbacService.userHasAllFeatures(
        auth.sub,
        ['workflows.instances.update_context'],
        { tenantId, organizationId },
      )
      if (!allowed) {
        const { translate } = await resolveTranslations()
        return NextResponse.json({ error: translate('api.errors.forbidden', 'Forbidden') }, { status: 403 })
      }
    }

    const workflowExecutor = container.resolve<typeof WorkflowExecutor>('workflowExecutor')
    const transitionHandler = container.resolve<typeof TransitionHandler>('transitionHandler')
    const reserved = workflowExecutor.findReservedContextKeys(requestedContextUpdates ?? {})
    if (reserved.length > 0) {
      return NextResponse.json(
        { error: 'Validation failed', details: { reserved } },
        { status: 400 }
      )
    }

    const advancement = await em.transactional(async (transaction) => {
      const instance = await findOneWithDecryption(
        transaction,
        WorkflowInstance,
        { id: instanceId, tenantId, organizationId, deletedAt: null },
        { lockMode: LockMode.PESSIMISTIC_WRITE },
        { tenantId, organizationId },
      )
      if (!instance) {
        return NextResponse.json({ error: 'Workflow instance not found' }, { status: 404 })
      }

      // Check workflow status
      if (instance.status === 'COMPLETED') {
        return NextResponse.json(
          { error: 'Workflow already completed' },
          { status: 400 }
        )
      }

      if (instance.status === 'CANCELLED') {
        return NextResponse.json(
          { error: 'Workflow is cancelled' },
          { status: 400 }
        )
      }

      if (instance.status === 'COMPENSATED') {
        const { translate } = await resolveTranslations()
        return NextResponse.json(
          {
            error: translate(
              'workflows.instances.errors.compensatedNotAdvanceable',
              'This run was compensated and cannot be advanced.',
            ),
          },
          { status: 400 }
        )
      }

      if (instance.status === 'FAILED') {
        return NextResponse.json(
          { error: 'Workflow has failed. Use retry endpoint to retry.' },
          { status: 400 }
        )
      }

      const definition = await findDefinitionForInstance(transaction, instance, { tenantId, organizationId })
      const step = definition?.definition.steps.find((entry) => entry.stepId === instance.currentStepId)
      if (!step || instance.status !== 'RUNNING' || step.stepType === 'USER_TASK'
        || step.stepType === 'SUB_WORKFLOW' || hasInvokeAgentActivity(step)
        || step.stepType === 'WAIT_FOR_SIGNAL' || step.stepType === 'WAIT_FOR_TIMER'
        || step.stepType === 'WAIT_FOR_CONDITION') {
        const { translate } = await resolveTranslations()
        return NextResponse.json({
          error: translate('workflows.instances.errors.stepNotManuallyAdvanceable', 'This workflow step cannot be advanced manually.'),
          code: 'WORKFLOW_STEP_NOT_MANUALLY_ADVANCEABLE',
        }, { status: 409 })
      }

      const guarded = await runRouteMutationGuards({
        container,
        req: request,
        auth: { userId: auth.sub, tenantId, organizationId, organizationScope: scope },
        input: {
          resourceKind: 'workflows.instance',
          resourceId: instanceId,
          operation: 'update',
          mutationPayload: requestedContextUpdates ? { context: requestedContextUpdates } : undefined,
        },
      })
      if (!guarded.ok) return NextResponse.json(guarded.errorBody, { status: guarded.errorStatus })

      const rawContextUpdates = requestedContextUpdates && (guarded.modifiedPayload?.context ?? requestedContextUpdates)
      const contextUpdates = z.record(z.string(), z.unknown()).optional().safeParse(rawContextUpdates)
      if (!contextUpdates.success) {
        const { translate } = await resolveTranslations()
        return NextResponse.json({ error: translate('errors.invalid_input', 'Invalid input') }, { status: 400 })
      }
      const guardedReserved = workflowExecutor.findReservedContextKeys(contextUpdates.data ?? {})
      if (guardedReserved.length > 0) {
        const { translate } = await resolveTranslations()
        return NextResponse.json({
          error: translate('errors.invalid_input', 'Invalid input'),
          details: { reserved: guardedReserved },
        }, { status: 400 })
      }

      await enforceCommandOptimisticLockWithGuards(container, {
        resourceKind: 'workflows.instance',
        resourceId: instanceId,
        current: instance.updatedAt,
        request,
      })
      const workflowContext = { ...instance.context, ...contextUpdates.data }
      const actorUserId = await resolveWorkflowDefinitionExecutionUserId(transaction, definition, auth.sub) ?? undefined
      // Build evaluation context
      const evalContext: TransitionHandler.TransitionEvaluationContext = {
        container,
        workflowContext,
        userId: actorUserId,
        triggerData: input.triggerData,
      }

      // Find valid transitions from current step
      const validTransitions = await transitionHandler.findValidTransitions(
        transaction,
        instance,
        instance.currentStepId!,
        evalContext
      )

      const validTransitionsList = validTransitions.filter((t) => t.isValid)

      if (validTransitionsList.length === 0) {
        return NextResponse.json(
          {
            error: 'No valid transitions available',
            currentStepId: instance.currentStepId,
            reason: 'All transitions blocked by conditions or business rules',
          },
          { status: 400 }
        )
      }

      const selectedTransition = (input.toStepId
        ? validTransitionsList.find((entry) => entry.transition?.toStepId === input.toStepId)
        : validTransitionsList[0])?.transition

      if (!selectedTransition) {
        return NextResponse.json(
          {
            error: `No valid transition to step '${input.toStepId}'`,
            availableTransitions: validTransitionsList.map((entry) => ({
              toStepId: entry.transition?.toStepId,
              toStepName: entry.transition?.toStepName,
            })),
          },
          { status: 400 }
        )
      }

      // Execute transition
      const execContext: TransitionHandler.TransitionExecutionContext = {
        workflowContext,
        userId: actorUserId,
        triggerData: input.triggerData,
      }

      const transitionResult = await transitionHandler.executeTransition(
        transaction,
        container,
        instance,
        selectedTransition.fromStepId,
        selectedTransition.toStepId,
        execContext
      )

      const recovered =
        !transitionResult.success && transitionResult.stepExecutionFailed
          ? await applyExecutedStepFailure(
              workflowExecutor,
              transaction,
              container,
              instance,
              transitionResult,
              execContext,
              selectedTransition,
            )
          : false

      if (!transitionResult.success && !recovered) {
        const { translate } = await resolveTranslations()
        const failureDetails = mergeFailureDetails(transitionResult.details, transitionResult.errorCode)
        return NextResponse.json(
          {
            error: 'Transition failed',
            reason: localizeRuntimeErrorMessage(
              transitionResult.error || 'Unknown error',
              transitionResult.details,
              translate,
            ),
            ...(failureDetails !== undefined ? { details: failureDetails } : {}),
          },
          { status: 400 }
        )
      }

      await transaction.refresh(instance)
      return { instance, selectedTransition, guarded }
    })
    if (advancement instanceof NextResponse) return advancement

    const { instance, selectedTransition, guarded } = advancement
    await guarded.runAfterSuccess()

    // Execute workflow to check if we can auto-progress further
    const executionResult = await workflowExecutor.executeWorkflow(
      em,
      container,
      instanceId,
      {
        userId: auth.sub,
      }
    )

    return NextResponse.json(
      {
        data: {
          instance: {
            id: instance.id,
            status: instance.status,
            currentStepId: instance.currentStepId,
            previousStepId: selectedTransition.fromStepId,
            transitionFired: selectedTransition.transitionId,
            context: instance.context,
          },
          execution: executionResult,
        },
        message: 'Workflow advanced successfully',
      },
      { status: 200 }
    )
  } catch (error) {
    if (isCrudHttpError(error)) return NextResponse.json(error.body, { status: error.status })
    logger.error('Error advancing workflow', { err: error })

    return toRouteErrorResponse(error, {
      request,
      module: 'workflows',
      code: 'workflows.instance_advance_failed',
      body: (message) => ({
        error: 'Failed to advance workflow',
        ...(error instanceof Error ? { message } : {}),
      }),
    })
  }
}

/**
 * The transition advanced the cursor and the target step failed on entry, so
 * the run now sits at a failed step. Apply the engine's failure contract (error
 * route, handler step, failure-queue park, else FAILED) exactly as the executor
 * loop and every out-of-band resume do. The recovery route evaluates against
 * the instance's latest context (the transition already stored its activity
 * outputs), keeping this request's user and trigger data. Returns true when an
 * authored recovery moved the run on, so the caller continues it like a
 * successful advance.
 */
async function applyExecutedStepFailure(
  workflowExecutor: typeof WorkflowExecutor,
  em: EntityManager,
  container: Awaited<ReturnType<typeof createRequestContainer>>,
  instance: WorkflowInstance,
  transitionResult: TransitionHandler.TransitionExecutionResult,
  execContext: TransitionHandler.TransitionExecutionContext,
  selectedTransition: { fromStepId: string; toStepId: string },
): Promise<boolean> {
  const failure = await workflowExecutor.handleTransitionFailure(em, container, instance, transitionResult, {
    evalContext: { ...execContext, workflowContext: instance.context || {} },
    fromStepId: selectedTransition.fromStepId,
    toStepId: selectedTransition.toStepId,
    source: 'manual-advance',
  })
  return failure.kind === 'errorRouted' || failure.kind === 'errorHandlerStarted'
}

export const metadata = {
  requireAuth: true,
  requireFeatures: ['workflows.instances.advance'],
}

export const openApi: OpenApiRouteDoc = {
  tag: workflowsTag,
  summary: 'Advance workflow instance',
  methods: {
    POST: {
      pathParams: workflowUuidPathSchema,
      summary: 'Manually advance workflow to next step',
      description: 'Manually advance a workflow instance to the next step. Validates and executes a transition on a running step eligible for manual progression. Waiting steps use their dedicated completion path.',
      requestBody: {
        contentType: 'application/json',
        schema: advanceWorkflowRequestSchema,
      },
      responses: [
        { status: 200, description: 'Workflow advanced successfully', schema: advanceWorkflowResponseSchema },
      ],
      errors: [
        { status: 400, description: 'Invalid request, no valid transitions, or workflow already completed/cancelled/failed', schema: workflowErrorSchema },
        { status: 401, description: 'Unauthorized', schema: workflowErrorSchema },
        { status: 403, description: 'Insufficient permissions', schema: workflowErrorSchema },
        { status: 404, description: 'Workflow instance not found', schema: workflowErrorSchema },
        { status: 409, description: 'Current step cannot be advanced manually', schema: workflowErrorSchema },
        { status: 500, description: 'Internal server error', schema: workflowErrorSchema },
      ],
    },
  },
}
