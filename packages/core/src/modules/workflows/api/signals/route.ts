<<<<<<< HEAD
=======
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { toRouteErrorResponse } from '@open-mercato/shared/lib/crud/route-error-response'
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))
import { NextRequest, NextResponse } from 'next/server'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { workflowRouteAuth, type WorkflowRouteAuth, resolveWorkflowOrganizationId } from '../../lib/route-context'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { z } from 'zod'
import { sendSignalByCorrelationKeyWithResults } from '../../lib/signal-handler'
import {
  resolveExternalSignalErrorRefusal,
  resolveExternalSignalInputRefusal,
} from '../../lib/signal-refusal'
import {
  workflowsTag,
  sendSignalByCorrelationRequestSchema,
  sendSignalByCorrelationResponseSchema,
  workflowErrorSchema,
} from '../openapi'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'

const logger = createLogger('workflows')

export const metadata = {
  requireAuth: true,
  requireFeatures: ['workflows.signals.send'],
}

const sendSignalByKeySchema = z.object({
  correlationKey: z.string().min(1, 'Correlation key required'),
  signalName: z.string().min(1, 'Signal name required'),
  payload: z.record(z.string(), z.any()).optional(),
})

/**
 * POST /api/workflows/signals
 *
 * Send signal to workflows by correlation key
 */
export async function POST(request: NextRequest, context?: WorkflowRouteAuth) {
  try {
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

    // Check permission
    const rbacService = container.resolve('rbacService')
    const hasPermission = await rbacService.userHasAllFeatures(
      auth.sub,
      ['workflows.signals.send'],
      { tenantId, organizationId }
    )

    if (!hasPermission) {
      return NextResponse.json({ error: 'Insufficient permissions' }, { status: 403 })
    }

    const body = await readJsonSafe(request)
    const parsed = sendSignalByKeySchema.safeParse(body)
    if (!parsed.success) return NextResponse.json({ error: 'Invalid request body', details: parsed.error.issues }, { status: 400 })
    const input = parsed.data

    const refusal = await resolveExternalSignalInputRefusal(input.signalName, input.payload)
    if (refusal) return NextResponse.json(refusal, { status: 400 })

    const { count, failures } = await sendSignalByCorrelationKeyWithResults(em, container, {
      correlationKey: input.correlationKey,
      signalName: input.signalName,
      payload: input.payload,
      userId: auth.sub,
      tenantId,
      organizationId,
      origin: 'external',
    })

    return NextResponse.json({
      success: true,
      message: `Signal sent to ${count} workflow(s)`,
      count,
      failures,
    })
  } catch (error: any) {
    if (isCrudHttpError(error)) return NextResponse.json(error.body, { status: error.status })
    const refusal = await resolveExternalSignalErrorRefusal(error)
    if (refusal) return NextResponse.json(refusal, { status: 400 })
    logger.error('Signal error', { err: error })
    return NextResponse.json(
      { error: error.message || 'Failed to send signal' },
      { status: 500 }
    )
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: workflowsTag,
  summary: 'Send signal by correlation key',
  methods: {
    POST: {
      summary: 'Send signal to workflows by correlation key',
      description: 'Sends a signal to all workflow instances waiting for the specified signal that match the correlation key. Returns the count of workflows that received the signal and, per instance, every delivery that failed (for example `WORKFLOW_NOT_PAUSED` when a concurrent delivery already claimed the instance).',
      requestBody: {
        contentType: 'application/json',
        schema: sendSignalByCorrelationRequestSchema,
      },
      responses: [
        { status: 200, description: 'Signal sent to matching workflows', schema: sendSignalByCorrelationResponseSchema },
      ],
      errors: [
        { status: 400, description: 'Missing tenant or organization context, an engine-internal signal name (`RESERVED_SIGNAL_NAME`), or a payload carrying reserved workflow context keys (`RESERVED_SIGNAL_PAYLOAD_KEY`, `reservedKeys`)', schema: workflowErrorSchema },
        { status: 401, description: 'Unauthorized', schema: workflowErrorSchema },
        { status: 403, description: 'Insufficient permissions', schema: workflowErrorSchema },
        { status: 422, description: 'Too many workflows matched the correlation key', schema: workflowErrorSchema },
        { status: 500, description: 'Internal server error', schema: workflowErrorSchema },
      ],
    },
  },
}
