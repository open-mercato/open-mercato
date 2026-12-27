/**
 * Rerun from step (spec §8.4)
 *
 * Endpoint:
 * - POST /api/workflows/instances/[id]/rerun-step  { stepId, contextPatch? }
 *
 * **No step-state-machine change.** The terminal `StepInstance` of the previous
 * attempt is read (for its recorded `stepType`) and then left untouched; the
 * new attempt gets a FRESH row, because `stepHandler.enterStep` creates one
 * unconditionally on every entry. Both attempts stay in the audit trail and no
 * status is ever set out of order.
 *
 * The cursor move plus `executeStep` is the same shape the definition-level
 * error handler already uses (`enterErrorHandlerStep`), so no transition record
 * is invented either.
 */

import { reportErrorSafely } from '../../../../lib/report-error-safely'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { NextRequest, NextResponse } from 'next/server'
import type { EntityManager } from '@mikro-orm/core'
import { z } from 'zod'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { workflowRouteAuth, type WorkflowRouteAuth, resolveWorkflowOrganizationId, isWorkflowUuid } from '../../../../lib/route-context'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { isReservedTaskFieldName } from '../../../../lib/task-form-schema'
import { resolveWorkflowDefinitionExecutionUserId } from '../../../../lib/definition-grant'
import { WorkflowInstance, StepInstance, type WorkflowInstanceStatus } from '../../../../data/entities'
import { findDefinitionForInstance } from '../../../../lib/find-definition'
import { logWorkflowEvent, WorkflowEventTypes } from '../../../../lib/event-logger'
import { computeContextDiff, resolveRerunEligibility } from '../../../../lib/rerun-from-step'
import type * as WorkflowExecutor from '../../../../lib/workflow-executor'
import { WorkflowExecutionError } from '../../../../lib/workflow-executor'
import { workflowInstanceResponseSchema } from '../../../openapi'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import {
  WorkflowBusinessKeyHeldError,
  WorkflowInstanceStatusChangedError,
  reopenWorkflowInstance,
} from '../../../../lib/business-key-ownership'
import { observeInstanceWait, resolveInstanceNotPausedBody, resumeObservedInstanceWait } from '../../../../lib/instance-resume-claim'

const logger = createLogger('workflows')

export const metadata = {
  requireAuth: true,
  requireFeatures: ['workflows.instances.rerun_step'],
}

const requestSchema = z.object({
  stepId: z.string().min(1),
  contextPatch: z.record(z.string(), z.unknown()).optional(),
})

interface RouteContext {
  params: Promise<{ id: string }>
}

export async function POST(request: NextRequest, context: RouteContext & WorkflowRouteAuth) {
  try {
    const params = await context.params
    if (!isWorkflowUuid(params.id)) return NextResponse.json({ error: 'Invalid workflow ID' }, { status: 400 })
    const container = await createRequestContainer()
    const workflowExecutor = container.resolve<typeof WorkflowExecutor>('workflowExecutor')
    const em = container.resolve('em')
    const auth = await workflowRouteAuth(request, context)

    if (!auth) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const scope = await resolveOrganizationScopeForRequest({ container, auth, request })
    const tenantId = auth.tenantId
    const organizationId = await resolveWorkflowOrganizationId(scope, auth)

    if (!tenantId || !organizationId) {
      return NextResponse.json({ error: 'Missing tenant or organization context' }, { status: 400 })
    }

    const rbacService = container.resolve('rbacService')
    const hasPermission = await rbacService.userHasAllFeatures(
      auth.sub,
      ['workflows.instances.rerun_step'],
      { tenantId, organizationId }
    )
    if (!hasPermission) {
      return NextResponse.json({ error: 'Insufficient permissions' }, { status: 403 })
    }

    const parsed = requestSchema.safeParse(await readJsonSafe(request))
    if (!parsed.success) {
      return NextResponse.json({ error: 'Invalid payload' }, { status: 400 })
    }

    if (Object.keys(parsed.data.contextPatch ?? {}).some(isReservedTaskFieldName)) {
      return NextResponse.json({ error: 'Reserved workflow context key' }, { status: 400 })
    }
    const instance = await findOneWithDecryption(em, WorkflowInstance, {
      deletedAt: null,
      id: params.id,
      tenantId,
      organizationId,
    }, undefined, { tenantId, organizationId })
    if (!instance) {
      return NextResponse.json({ error: 'Workflow instance not found' }, { status: 404 })
    }

    const definition = await findDefinitionForInstance(em, instance)
    if (!definition) {
      return NextResponse.json({ error: 'Workflow definition not found' }, { status: 404 })
    }

    const stepExecutions = (await findWithDecryption(em, StepInstance, {
      workflowInstanceId: instance.id,
      stepId: parsed.data.stepId,
      tenantId,
      organizationId,
    }, undefined, { tenantId, organizationId })) as StepInstance[]

    const eligibility = resolveRerunEligibility({
      instanceStatus: instance.status,
      stepId: parsed.data.stepId,
      definitionSteps: definition.definition.steps.map((step: { stepId: string; stepType: string }) => ({
        stepId: step.stepId,
        stepType: step.stepType,
      })),
      stepExecutions: stepExecutions.map((execution) => ({
        id: execution.id,
        stepId: execution.stepId,
        stepType: execution.stepType,
        status: execution.status,
        enteredAt: execution.enteredAt ?? null,
        createdAt: execution.createdAt,
      })),
    })

    if (!eligibility.ok) {
      return NextResponse.json({ error: eligibility.message, code: eligibility.code }, { status: 409 })
    }

    const actorUserId = await resolveWorkflowDefinitionExecutionUserId(em, definition, auth.sub) ?? undefined
    const editedContextDiff = computeContextDiff(instance.context, parsed.data.contextPatch)
    const now = new Date()
    const previousInstanceStatus = instance.status
    const observedWait = observeInstanceWait(instance)

    const applyRerun = (writeEm: EntityManager, expectedStatus?: WorkflowInstanceStatus) =>
      reopenWorkflowInstance(writeEm, instance, {
        ...(expectedStatus ? { expectedStatus } : {}),
        reopen: () => {
          if (parsed.data.contextPatch) {
            instance.context = { ...(instance.context || {}), ...parsed.data.contextPatch }
          }
          // Leaving the failure queue is exactly the marker going away.
          if (instance.metadata?.attention) {
            instance.metadata = { ...instance.metadata, attention: null }
          }
          instance.pendingTransition = null
          instance.currentStepId = parsed.data.stepId
          instance.status = 'RUNNING'
          instance.retryCount = (instance.retryCount || 0) + 1
          instance.errorMessage = null
          instance.errorDetails = null
          instance.updatedAt = now
        },
        // Every rerun logs a workflow event — the terminal StepInstance is never
        // touched, so the event log is what links the two attempts. It commits
        // with the reopen, so the log never records a rerun that did not start.
        audit: async (trx) => {
          await logWorkflowEvent(trx, {
            workflowInstanceId: instance.id,
            eventType: WorkflowEventTypes.STEP_RERUN,
            eventData: {
              stepId: parsed.data.stepId,
              editedContextDiff,
              by: auth.sub,
              supersededStepInstanceId: eligibility.supersededStepInstanceId,
              previousStatus: previousInstanceStatus,
            },
            userId: auth.sub,
            tenantId,
            organizationId,
          })
        },
      })

    // Two overlapping reruns of a PAUSED run both read the same snapshot, so
    // leaving the wait is a claim taken BEFORE anything is written: only the
    // winner applies the rerun, records it and publishes `resumed`. A FAILED
    // run publishes nothing on its way back to RUNNING, and claims the
    // transition atomically via `reopenWorkflowInstance`'s conditional UPDATE.
    if (previousInstanceStatus === 'PAUSED') {
      const resumed = await resumeObservedInstanceWait(em, instance, observedWait, (trx) => applyRerun(trx))
      if (!resumed) {
        return NextResponse.json(await resolveInstanceNotPausedBody(), { status: 409 })
      }
    } else {
      await applyRerun(em, previousInstanceStatus)
    }

    const { executeStep } = await import('../../../../lib/step-handler')
    const stepResult = await executeStep(
      em,
      instance,
      parsed.data.stepId,
      { workflowContext: instance.context || {}, userId: actorUserId },
      container
    )

    // The replayed step can fail again (e.g. a USER_TASK whose deadline still
    // does not resolve). Without the failure contract the executor would take
    // the failed step's outgoing route as if it had succeeded, so a failed
    // human step would be skipped instead of failing, parking or routing.
    const continueExecution =
      stepResult.status === 'FAILED'
        ? (
            await workflowExecutor.handleExecutedStepFailure(em, container, instance, {
              failedStepId: parsed.data.stepId,
              fromStepId: null,
              error: stepResult.error,
              details: stepResult.details,
              errorCode: stepResult.errorCode,
              userId: actorUserId,
              definition,
              source: 'rerunStep',
            })
          ).continueExecution
        : true

    // Drive the run forward from the replayed step, exactly as any other
    // advance would.
    const execution = continueExecution
      ? await workflowExecutor.executeWorkflow(em, container, instance.id, { userId: auth.sub })
      : null
    await em.refresh(instance)

    return NextResponse.json({
      data: { instance, execution, editedContextDiff },
      message: 'Step rerun started.',
    })
  } catch (error) {
    if (isCrudHttpError(error)) return NextResponse.json(error.body, { status: error.status })
    if (error instanceof WorkflowInstanceStatusChangedError) {
      const { translate } = await resolveTranslations()
      return NextResponse.json(
        {
          error: translate(
            'workflows.instances.errors.statusChanged',
            'This workflow instance is no longer in a retryable state because another request already updated it.',
          ),
          code: error.code,
        },
        { status: 409 }
      )
    }
    if (error instanceof WorkflowBusinessKeyHeldError) {
      const { translate } = await resolveTranslations()
      return NextResponse.json(
        {
          error: translate(
            'workflows.instances.businessKey.errors.heldByOpenRun',
            'Another open run holds this business key. Finish or cancel that run, then try again.',
          ),
          code: error.code,
          holderInstanceId: error.holderInstanceId,
        },
        { status: 409 }
      )
    }
    logger.error('Error rerunning workflow step', { err: error })
    if (error instanceof WorkflowExecutionError) {
      return NextResponse.json({ error: error.message }, { status: 400 })
    }
    reportErrorSafely(error, { module: 'workflows', code: 'workflows.api.instances_by_id_rerun_step.post' })
    return NextResponse.json({ error: 'Failed to rerun the workflow step' }, { status: 500 })
  }
}

export const openApi = {
  methods: {
    POST: {
      summary: 'Rerun a workflow instance from a step',
      description:
        'Replay a FAILED or PAUSED instance from one of its executed steps, optionally with an edited context patch. The previous attempt keeps its terminal step-instance row; the replay gets a fresh one, and the rerun is audited as a STEP_RERUN workflow event.',
      tags: ['Workflows'],
      pathParams: z.object({ id: z.string().uuid() }),
      requestBody: {
        contentType: 'application/json',
        schema: requestSchema,
        description: 'Step to replay and an optional context patch applied before it runs.',
      },
      responses: [
        {
          status: 200,
          description: 'Rerun started',
          schema: z.object({
            data: z.object({
              instance: workflowInstanceResponseSchema,
              execution: z.unknown(),
              editedContextDiff: z.record(z.string(), z.unknown()),
            }),
            message: z.string(),
          }),
        },
        { status: 400, description: 'Invalid payload', schema: z.object({ error: z.string() }) },
        { status: 401, description: 'Unauthorized', schema: z.object({ error: z.string() }) },
        { status: 403, description: 'Insufficient permissions', schema: z.object({ error: z.string() }) },
        { status: 404, description: 'Workflow instance not found', schema: z.object({ error: z.string() }) },
        {
          status: 409,
          description: 'The step cannot be rerun (still parked, changed type, the instance is not rerunnable, or a concurrent request already resumed it), or another open run holds the instance\'s business key',
          schema: z.object({ error: z.string(), code: z.string(), holderInstanceId: z.string().uuid().nullable().optional() }),
        },
        { status: 500, description: 'Internal server error', schema: z.object({ error: z.string() }) },
      ],
    },
  },
}
