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
import type { EntityManager } from '@mikro-orm/postgresql'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { WorkflowInstance } from '../../../../data/entities'
import { reportErrorSafely } from '../../../../lib/report-error-safely'
import {
  workflowRouteAuth,
  type WorkflowRouteAuth,
  resolveWorkflowOrganizationId,
  isWorkflowUuid,
} from '../../../../lib/route-context'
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

export async function POST(request: NextRequest, context: RouteContext & WorkflowRouteAuth) {
  try {
    const params = await context.params
    if (!isWorkflowUuid(params.id)) {
      return NextResponse.json({ error: 'Invalid workflow ID' }, { status: 400 })
    }
    const container = await createRequestContainer()
    const em = container.resolve('em') as EntityManager
    const auth = await workflowRouteAuth(request, context)
    if (!auth?.sub) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const scope = await resolveOrganizationScopeForRequest({ container, auth, request })
    const tenantId = auth.tenantId
    const organizationId = await resolveWorkflowOrganizationId(scope, auth)
    if (!tenantId || !organizationId) {
      return NextResponse.json({ error: 'Missing tenant or organization context' }, { status: 400 })
    }

    const rbacService = container.resolve('rbacService') as {
      userHasAllFeatures: (
        userId: string,
        features: string[],
        scope: { tenantId: string; organizationId: string },
      ) => Promise<boolean>
    }
    const hasPermission = await rbacService.userHasAllFeatures(auth.sub, [FEATURE], {
      tenantId,
      organizationId,
    })
    if (!hasPermission) {
      return NextResponse.json({ error: 'Insufficient permissions' }, { status: 403 })
    }

    const { translate } = await resolveTranslations()

    const rawBody = await readJsonSafe(request, null)
    const validation = stepProgressBodySchema.safeParse(rawBody)
    if (!validation.success) {
      return NextResponse.json(
        { error: translate('errors.invalid_input', 'Invalid input'), details: validation.error.issues },
        { status: 400 },
      )
    }

    const instance = await findOneWithDecryption(
      em,
      WorkflowInstance,
      { deletedAt: null, id: params.id, tenantId, organizationId },
      undefined,
      { tenantId, organizationId },
    )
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
    if (!guarded.ok) return guarded.response

    const finalValidation = stepProgressBodySchema.safeParse(guarded.modifiedPayload ?? validation.data)
    if (!finalValidation.success) {
      return NextResponse.json(
        { error: translate('errors.invalid_input', 'Invalid input'), details: finalValidation.error.issues },
        { status: 400 },
      )
    }

    const result = await reportStepProgress(
      em,
      {
        ...finalValidation.data,
        instanceId: instance.id,
        tenantId,
        organizationId: instance.organizationId,
        userId: auth.sub,
      },
      { resolvedInstance: instance },
    )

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
    if (isCrudHttpError(error)) {
      return NextResponse.json(error.body, { status: error.status })
    }
    logger.error('Error reporting workflow step progress', { err: error })
    reportErrorSafely(error, { module: 'workflows', code: 'workflows.api.instances_by_id_step_progress.post' })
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
        {
          status: 422,
          description: 'Selected organization is invalid or mutation blocked by a guard',
          schema: refusalSchema,
        },
        { status: 500, description: 'Internal server error', schema: workflowErrorSchema },
      ],
    },
  },
}
