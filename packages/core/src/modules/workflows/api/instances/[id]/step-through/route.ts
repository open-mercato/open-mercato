import { reportErrorSafely } from '../../../../lib/report-error-safely'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
/**
 * Step-through control API (spec section 8.2)
 *
 * Endpoint:
 * - POST /api/workflows/instances/[id]/step-through - continue one step, or
 *   stop stepping and let the run finish on its own.
 *
 * "Abort" is deliberately NOT here: cancelling a run is already
 * `POST /api/workflows/instances/[id]/cancel`, and a second way to cancel would
 * be a second place to get the compensation semantics wrong.
 *
 * The release is a token for exactly ONE step id, minted server-side from the
 * instance's CURRENT step — never from the request body — so a client cannot
 * release a step the run is not sitting on.
 */

import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { workflowRouteAuth, type WorkflowRouteAuth, resolveWorkflowOrganizationId, isWorkflowUuid } from '../../../../lib/route-context'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { resolveOrganizationScopeFilter } from '@open-mercato/core/modules/directory/utils/organizationScopeFilter'
import type { EntityManager } from '@mikro-orm/core'
import { WorkflowInstance } from '../../../../data/entities'
import type * as WorkflowExecutor from '../../../../lib/workflow-executor'
import { logWorkflowEvent } from '../../../../lib/event-logger'
import {
  STEP_THROUGH_RELEASED_EVENT_TYPE,
  isStepThroughArmed,
  releaseStepThrough,
} from '../../../../lib/step-through'
import { workflowsTag, workflowErrorSchema } from '../../../openapi'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { isTerminalInstanceStatus } from '../../../../lib/business-key'
import {
  observeInstanceWait,
  resolveInstanceNotPausedBody,
  resumeObservedInstanceWait,
} from '../../../../lib/instance-resume-claim'

const logger = createLogger('workflows')

export const metadata = {
  requireAuth: true,
  requireFeatures: ['workflows.definitions.test_run'],
}

const stepThroughInputSchema = z.object({
  action: z.enum(['continue', 'stop']),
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
    const em = container.resolve<import('@mikro-orm/postgresql').EntityManager>('em')
    const auth = await workflowRouteAuth(request, context)

    if (!auth?.sub) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const scope = await resolveOrganizationScopeForRequest({ container, auth, request })
    const tenantId = auth.tenantId
    const organizationId = await resolveWorkflowOrganizationId(scope, auth) ?? null
    const orgFilter = resolveOrganizationScopeFilter(scope, auth)

    if (!tenantId) {
      return NextResponse.json({ error: 'Missing tenant context' }, { status: 400 })
    }

    const rbacService = container.resolve('rbacService') as {
      userHasAllFeatures: (
        userId: string,
        features: string[],
        scope: { tenantId: string | null; organizationId: string | null },
      ) => Promise<boolean>
    }
    const allowed = await rbacService.userHasAllFeatures(
      auth.sub,
      ['workflows.definitions.test_run'],
      { tenantId, organizationId },
    )
    if (!allowed) {
      return NextResponse.json({ error: 'Insufficient permissions' }, { status: 403 })
    }

    const body = await readJsonSafe(request)
    const validation = stepThroughInputSchema.safeParse(body)
    if (!validation.success) {
      return NextResponse.json(
        { error: 'Validation failed', details: validation.error.issues },
        { status: 400 },
      )
    }

    const instance = await findOneWithDecryption(em, WorkflowInstance, {
      deletedAt: null,
      id: params.id,
      tenantId,
      ...orgFilter.where,
    }, undefined, { tenantId, organizationId: orgFilter.organizationIds?.length === 1 ? orgFilter.organizationIds[0] : null })

    if (!instance) {
      return NextResponse.json({ error: 'Workflow instance not found' }, { status: 404 })
    }

    if (!isStepThroughArmed(instance)) {
      return NextResponse.json(
        { error: 'This instance is not running in step-through mode' },
        { status: 400 },
      )
    }

    // The marker outlives a run that ended on the way, but only retry and
    // rerun-step may bring an ended run back: they own its business key.
    if (isTerminalInstanceStatus(instance.status)) {
      const { translate } = await resolveTranslations()
      return NextResponse.json(
        {
          error: translate(
            'workflows.stepThrough.errors.runEnded',
            'This run has ended. Retry it or rerun a step instead.',
          ),
        },
        { status: 409 },
      )
    }

    if (instance.status === 'FORKED' || instance.status === 'WAITING_FOR_ACTIVITIES') {
      return NextResponse.json(await resolveInstanceNotPausedBody(), { status: 409 })
    }
    const observedWait = observeInstanceWait(instance)
    const action = validation.data.action

    if (instance.status === 'RUNNING' && instance.metadata?.stepThrough?.releaseStepId === instance.currentStepId) {
      return NextResponse.json(await resolveInstanceNotPausedBody(), { status: 409 })
    }

    // Everything the action writes — the step-through marker and, for
    // Continue, the release audit row — is recorded only by the request that
    // owns the resume. Writing it first would let a losing Continue or Stop
    // overwrite the winner's marker (and so decide whether the run stops at
    // its next checkpoint) or audit a release that never happened.
    const applyAction = async (trx: EntityManager) => {
      instance.metadata = {
        ...(instance.metadata || {}),
        stepThrough: action === 'stop' ? null : releaseStepThrough(instance.currentStepId),
      }
      instance.updatedAt = new Date()
      await trx.flush()

      if (action === 'continue') {
        await logWorkflowEvent(trx, {
          workflowInstanceId: instance.id,
          eventType: STEP_THROUGH_RELEASED_EVENT_TYPE,
          eventData: { stepId: instance.currentStepId },
          userId: auth.sub,
          tenantId,
          organizationId: instance.organizationId,
        })
      }
    }

    // The instance was parked with PAUSED; every resume path flips it back to
    // RUNNING before re-entering, and this one is no different. Two overlapping
    // requests both read the same PAUSED snapshot, so the flip is a claim on the
    // observed wait taken BEFORE the action is written: only the winner records
    // its action, drives the run and publishes `resumed`.
    if (instance.status === 'PAUSED') {
      const resumed = await resumeObservedInstanceWait(em, instance, observedWait, async (trx) => {
        instance.pausedAt = null
        await applyAction(trx)
      })
      if (!resumed) {
        return NextResponse.json(await resolveInstanceNotPausedBody(), { status: 409 })
      }
    } else {
      await em.transactional(applyAction)
    }

    const result = await workflowExecutor.executeWorkflow(em, container, instance.id, {
      userId: auth.sub,
    })

    return NextResponse.json({
      data: {
        instanceId: instance.id,
        status: result.status,
        currentStep: result.currentStep,
        stepThrough: instance.metadata?.stepThrough ?? null,
      },
    })
  } catch (error) {
    if (isCrudHttpError(error)) return NextResponse.json(error.body, { status: error.status })
    logger.error('Error advancing step-through run', { err: error })
    reportErrorSafely(error, { module: 'workflows', code: 'workflows.api.instances_by_id_step_through.post' })
    return NextResponse.json({ error: 'Failed to advance step-through run' }, { status: 500 })
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: workflowsTag,
  summary: 'Step-through control',
  pathParams: z.object({ id: z.string().uuid() }),
  methods: {
    POST: {
      summary: 'Continue one step, or stop stepping',
      description:
        'Releases exactly the step the instance is currently parked on and resumes execution, or clears step-through so the run finishes on its own. To abort the run, use the cancel endpoint.',
      requestBody: { schema: stepThroughInputSchema, example: { action: 'continue' } },
      responses: [
        {
          status: 200,
          description: 'The run advanced',
          schema: z.object({
            data: z.object({
              instanceId: z.string(),
              status: z.string(),
              currentStep: z.string(),
              stepThrough: z
                .object({ enabled: z.literal(true), releaseStepId: z.string().nullable().optional() })
                .nullable(),
            }),
          }),
        },
        { status: 400, description: 'Not a step-through run, or malformed payload', schema: workflowErrorSchema },
        { status: 403, description: 'Insufficient permissions', schema: workflowErrorSchema },
        { status: 404, description: 'Workflow instance not found', schema: workflowErrorSchema },
        {
          status: 409,
          description: 'The run has ended, or a concurrent request already resumed it (code WORKFLOW_NOT_PAUSED)',
          schema: workflowErrorSchema.extend({ code: z.string().optional() }),
        },
      ],
    },
  },
}
