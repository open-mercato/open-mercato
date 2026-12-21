/**
 * Step progress API (spec 2026-12-21-workflows-live-step-events)
 *
 * Endpoint:
 * - POST /api/workflows/instances/[id]/step-progress - report a sub-status
 *   and/or a run-log message for a step attempt.
 *
 * Progress never moves the step state machine: it cannot resume, complete or
 * fail a step. It is gated on `workflows.instances.signal` because the callers
 * are the same external runtimes that already signal runs (a voice-call
 * provider bridge, an integration worker).
 */

import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/core'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { resolveOrganizationScopeFilter } from '@open-mercato/core/modules/directory/utils/organizationScopeFilter'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { WorkflowInstance } from '../../../../data/entities'
import { reportStepProgress, stepProgressBodySchema } from '../../../../lib/step-progress'
import { workflowsTag, workflowErrorSchema } from '../../../openapi'

const logger = createLogger('workflows')

const FEATURE = 'workflows.instances.signal'

export const metadata = {
  requireAuth: true,
  requireFeatures: [FEATURE],
}

interface RouteContext {
  params: Promise<{ id: string }>
}

const REFUSAL_STATUS = {
  instance_not_found: 404,
  step_not_found: 404,
  step_not_active: 409,
} as const

const REFUSAL_CODE = {
  instance_not_found: 'WORKFLOW_INSTANCE_NOT_FOUND',
  step_not_found: 'WORKFLOW_STEP_NOT_FOUND',
  step_not_active: 'WORKFLOW_STEP_NOT_ACTIVE',
} as const

export async function POST(request: NextRequest, context: RouteContext) {
  try {
    const params = await context.params
    const container = await createRequestContainer()
    const em = container.resolve('em') as EntityManager
    const auth = await getAuthFromRequest(request)
    if (!auth?.sub) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const scope = await resolveOrganizationScopeForRequest({ container, auth, request })
    const tenantId = auth.tenantId
    if (!tenantId) {
      return NextResponse.json({ error: 'Missing tenant context' }, { status: 400 })
    }
    const orgFilter = resolveOrganizationScopeFilter(scope, auth)
    const { translate } = await resolveTranslations()

    const rawBody = await request.json().catch(() => null)
    const validation = stepProgressBodySchema.safeParse(rawBody)
    if (!validation.success) {
      return NextResponse.json(
        { error: translate('errors.invalid_input', 'Invalid input'), details: validation.error.issues },
        { status: 400 },
      )
    }

    const instance = await em.findOne(WorkflowInstance, { id: params.id, tenantId, ...orgFilter.where })
    if (!instance) {
      return NextResponse.json(
        {
          error: translate('workflows.stepProgress.errors.instanceNotFound', 'Workflow instance not found'),
          code: REFUSAL_CODE.instance_not_found,
        },
        { status: 404 },
      )
    }

    const guarded = await runRouteMutationGuards({
      container,
      req: request,
      auth: { userId: auth.sub, tenantId, organizationId: instance.organizationId, organizationScope: scope },
      input: {
        resourceKind: 'workflows.instance',
        resourceId: instance.id,
        operation: 'update',
        mutationPayload: validation.data,
      },
    })
    if (!guarded.ok) return NextResponse.json(guarded.errorBody, { status: guarded.errorStatus })

    const result = await reportStepProgress(em, {
      ...validation.data,
      instanceId: instance.id,
      tenantId,
      organizationId: instance.organizationId,
      userId: auth.sub,
    })

    if (!result.ok) {
      const messages = {
        instance_not_found: translate('workflows.stepProgress.errors.instanceNotFound', 'Workflow instance not found'),
        step_not_found: translate('workflows.stepProgress.errors.stepNotFound', 'This step has not run in this instance.'),
        step_not_active: translate(
          'workflows.stepProgress.errors.stepNotActive',
          'The step is no longer running, so its progress cannot change.',
        ),
      }
      return NextResponse.json(
        { error: messages[result.reason], code: REFUSAL_CODE[result.reason] },
        { status: REFUSAL_STATUS[result.reason] },
      )
    }

    await guarded.runAfterSuccess()

    return NextResponse.json({
      data: {
        instanceId: instance.id,
        stepInstanceId: result.stepInstanceId,
        stepId: result.stepId,
        status: result.status,
        subStatus: result.subStatus,
        subStatusChanged: result.subStatusChanged,
        logged: result.logged,
      },
    })
  } catch (error) {
    logger.error('Error reporting workflow step progress', { err: error })
    return NextResponse.json({ error: 'Failed to report step progress' }, { status: 500 })
  }
}

const stepProgressResponseSchema = z.object({
  data: z.object({
    instanceId: z.string().uuid(),
    stepInstanceId: z.string().uuid(),
    stepId: z.string(),
    status: z.string(),
    subStatus: z.string().nullable(),
    subStatusChanged: z.boolean(),
    logged: z.boolean(),
  }),
})

const refusalSchema = workflowErrorSchema.extend({ code: z.string().optional() })

export const openApi: OpenApiRouteDoc = {
  tag: workflowsTag,
  summary: 'Report step progress',
  pathParams: z.object({ id: z.string().uuid() }),
  methods: {
    POST: {
      summary: 'Report a sub-status and/or a run-log message for a running step',
      description:
        'Sets the optional `subStatus` key of the step attempt (only while it is ACTIVE) and/or appends a `STEP_PROGRESS` run-log entry carrying a human-readable `message`. Address the attempt with `stepInstanceId`, or with `stepId` for its latest attempt. Never moves the step state machine. Repeating the current sub-status with no message is a no-op. Publishes `workflows.step.changed`.',
      requestBody: {
        schema: stepProgressBodySchema,
        example: { stepId: 'call_customer', subStatus: 'on_call', message: 'Customer picked up' },
      },
      responses: [
        { status: 200, description: 'Progress applied (or already current)', schema: stepProgressResponseSchema },
        { status: 400, description: 'Malformed payload', schema: workflowErrorSchema },
        { status: 401, description: 'Unauthorized', schema: workflowErrorSchema },
        { status: 403, description: 'Insufficient permissions', schema: workflowErrorSchema },
        { status: 404, description: 'Instance or step attempt not found', schema: refusalSchema },
        {
          status: 409,
          description: 'A sub-status was reported for a step attempt that is no longer ACTIVE (code WORKFLOW_STEP_NOT_ACTIVE)',
          schema: refusalSchema,
        },
        { status: 500, description: 'Internal server error', schema: workflowErrorSchema },
      ],
    },
  },
}
