import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { toRouteErrorResponse } from '@open-mercato/shared/lib/crud/route-error-response'
import { NextRequest, NextResponse } from 'next/server'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { workflowRouteAuth, type WorkflowRouteAuth, resolveWorkflowOrganizationId, isWorkflowUuid } from '../../../../lib/route-context'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { z } from 'zod'
import { sendSignal, SignalError } from '../../../../lib/signal-handler'
import {
  resolveExternalSignalErrorRefusal,
  resolveExternalSignalInputRefusal,
} from '../../../../lib/signal-refusal'
import {
  workflowsTag,
  workflowUuidPathSchema,
  sendSignalRequestSchema,
  sendSignalResponseSchema,
  workflowErrorSchema,
} from '../../../openapi'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'

const logger = createLogger('workflows')

export const metadata = {
  requireAuth: true,
  requireFeatures: ['workflows.instances.signal'],
}

const sendSignalSchema = z.object({
  signalName: z.string().min(1, 'Signal name required'),
  payload: z.record(z.string(), z.any()).optional(),
})

interface RouteContext {
  params: Promise<{
    id: string
  }>
}

/**
 * POST /api/workflows/instances/[id]/signal
 *
 * Send signal to workflow instance
 */
export async function POST(request: NextRequest, context: RouteContext & WorkflowRouteAuth) {
  try {
    const params = await context.params
    if (!isWorkflowUuid(params.id)) return NextResponse.json({ error: 'Invalid workflow ID' }, { status: 400 })

    const container = await createRequestContainer()
    const em = container.resolve('em')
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

    logger.debug('Signal auth context resolved', {
      component: 'signal',
      userId: auth.sub,
      tenantId,
      organizationId,
    })

    // Check permission
    const rbacService = container.resolve('rbacService')
    const hasPermission = await rbacService.userHasAllFeatures(
      auth.sub,
      ['workflows.instances.signal'],
      { tenantId, organizationId }
    )

    if (!hasPermission) {
      return NextResponse.json({ error: 'Insufficient permissions' }, { status: 403 })
    }

    const body = await readJsonSafe(request)

    const input = sendSignalSchema.parse(body)

    const refusal = await resolveExternalSignalInputRefusal(input.signalName, input.payload)
    if (refusal) return NextResponse.json(refusal, { status: 400 })

    await sendSignal(em, container, {
      instanceId: params.id,
      signalName: input.signalName,
      payload: input.payload,
      userId: auth.sub,
      tenantId,
      organizationId,
      origin: 'external',
    })

    return NextResponse.json({
      success: true,
      message: 'Signal sent successfully',
    })
  } catch (error: any) {
    if (isCrudHttpError(error)) return NextResponse.json(error.body, { status: error.status })
    const refusal = await resolveExternalSignalErrorRefusal(error)
    if (refusal) return NextResponse.json(refusal, { status: 400 })
    logger.error('Signal request failed', { component: 'signal', err: error })

    // Handle Zod validation errors
    if (error?.name === 'ZodError') {
      return NextResponse.json(
        { error: 'Invalid request body', details: error.issues },
        { status: 400 }
      )
    }

    // Handle SignalError custom errors
    const code = error?.code
    if (code === 'INSTANCE_NOT_FOUND') {
      return NextResponse.json({ error: error.message }, { status: 404 })
    }
    if (
      code === 'WORKFLOW_NOT_PAUSED' ||
      code === 'NOT_WAITING_FOR_SIGNAL' ||
      code === 'NO_BRANCH_AWAITING_SIGNAL'
    ) {
      return NextResponse.json({ error: error.message }, { status: 409 })
    }
    if (code === 'SIGNAL_NAME_MISMATCH') {
      return NextResponse.json({ error: error.message }, { status: 400 })
    }
    if (code === 'DEFINITION_NOT_FOUND') {
      return NextResponse.json({ error: error.message }, { status: 404 })
    }
    if (code === 'TRANSITION_FAILED' && error instanceof SignalError) {
      return toRouteErrorResponse(error, {
        request,
        module: 'workflows',
        code: 'workflows.instance_signal_transition_failed',
        body: () => ({ error: error.message }),
      })
    }

    return toRouteErrorResponse(error, {
      request,
      module: 'workflows',
      code: 'workflows.instance_signal_failed',
      body: (message) => ({ error: message, details: error?.details ? message : undefined }),
    })
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: workflowsTag,
  summary: 'Send signal to workflow instance',
  methods: {
    POST: {
      pathParams: workflowUuidPathSchema,
      summary: 'Send signal to specific workflow',
      description: 'Sends a signal to a specific workflow instance waiting for a signal. The workflow must be in PAUSED status and waiting for the specified signal.',
      requestBody: {
        contentType: 'application/json',
        schema: sendSignalRequestSchema,
      },
      responses: [
        { status: 200, description: 'Signal sent successfully', schema: sendSignalResponseSchema },
      ],
      errors: [
        { status: 400, description: 'Invalid request body, signal name mismatch, an engine-internal signal name (`RESERVED_SIGNAL_NAME`), a payload carrying reserved workflow context keys (`RESERVED_SIGNAL_PAYLOAD_KEY`, `reservedKeys`), or a step only the engine may resume (`RESERVED_SIGNAL_TARGET`: INVOKE_AGENT / SUB_WORKFLOW)', schema: workflowErrorSchema },
        { status: 401, description: 'Unauthorized', schema: workflowErrorSchema },
        { status: 403, description: 'Insufficient permissions', schema: workflowErrorSchema },
        { status: 404, description: 'Instance or definition not found', schema: workflowErrorSchema },
        { status: 409, description: 'Workflow not paused (including a delivery that lost the claim to a concurrent one) or not waiting for signal', schema: workflowErrorSchema },
        { status: 500, description: 'Internal server error or transition failed', schema: workflowErrorSchema },
      ],
    },
  },
}
