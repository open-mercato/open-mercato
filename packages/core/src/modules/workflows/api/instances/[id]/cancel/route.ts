/**
 * Cancel Workflow Instance API
 *
 * Endpoint:
 * - POST /api/workflows/instances/[id]/cancel - Cancel a running workflow instance
 */

import { reportErrorSafely } from '../../../../lib/report-error-safely'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { workflowRouteAuth, type WorkflowRouteAuth, resolveWorkflowOrganizationId, isWorkflowUuid } from '../../../../lib/route-context'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { WorkflowInstance } from '../../../../data/entities'
import type * as WorkflowExecutor from '../../../../lib/workflow-executor'
import { WorkflowExecutionError } from '../../../../lib/workflow-executor'
import { workflowInstanceResponseSchema } from '../../../openapi'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'

const logger = createLogger('workflows')

export const metadata = {
  requireAuth: true,
  requireFeatures: ['workflows.instances.cancel'],
}

interface RouteContext {
  params: Promise<{
    id: string
  }>
}

function invalidCancellationStatus(status: string) {
  return NextResponse.json(
    { error: `Cannot cancel workflow in ${status} status. Only RUNNING, PAUSED, WAITING_FOR_ACTIVITIES or FORKED workflows can be cancelled.` },
    { status: 400 }
  )
}

/**
 * POST /api/workflows/instances/[id]/cancel
 *
 * Cancel a running workflow instance
 */
export async function POST(
  request: NextRequest,
  context: RouteContext & WorkflowRouteAuth
) {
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
      return NextResponse.json(
        { error: 'Missing tenant or organization context' },
        { status: 400 }
      )
    }

    // Check cancel permission
    const rbacService = container.resolve('rbacService')
    const hasPermission = await rbacService.userHasAllFeatures(
      auth.sub,
      ['workflows.instances.cancel'],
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

    const instance = await findOneWithDecryption(em, WorkflowInstance, {
      deletedAt: null,
      id: params.id,
      tenantId,
      organizationId,
    }, undefined, { tenantId, organizationId })

    if (!instance) {
      return NextResponse.json(
        { error: 'Workflow instance not found' },
        { status: 404 }
      )
    }

    // Check if instance can be cancelled
    if (!['RUNNING', 'PAUSED', 'WAITING_FOR_ACTIVITIES', 'FORKED'].includes(instance.status)) {
      return invalidCancellationStatus(instance.status)
    }

    // Cancel the workflow
    await workflowExecutor.completeWorkflow(em, container, params.id, 'CANCELLED')

    // Reload instance to get updated state
    await em.refresh(instance)

    return NextResponse.json({
      data: instance,
      message: 'Workflow cancelled successfully',
    })
  } catch (error) {
    if (isCrudHttpError(error)) return NextResponse.json(error.body, { status: error.status })
    if (error instanceof WorkflowExecutionError && error.code === 'INVALID_INSTANCE_STATUS') {
      const status: unknown = error.details?.status
      if (typeof status === 'string') return invalidCancellationStatus(status)
      return NextResponse.json({ error: 'Workflow instance not found' }, { status: 404 })
    }
    logger.error('Error cancelling workflow instance', { err: error })
    reportErrorSafely(error, { module: 'workflows', code: 'workflows.api.instances_by_id_cancel.post' })
    return NextResponse.json(
      { error: 'Failed to cancel workflow instance' },
      { status: 500 }
    )
  }
}

export const openApi = {
  methods: {
    POST: {
      summary: 'Cancel workflow instance',
      description: 'Cancel a running, waiting, paused or forked workflow instance. The workflow will be marked as CANCELLED and will not execute further.',
      tags: ['Workflows'],
      pathParams: z.object({
        id: z.string().uuid(),
      }),
      responses: [
        {
          status: 200,
          description: 'Workflow cancelled successfully',
          schema: z.object({
            data: workflowInstanceResponseSchema,
            message: z.string(),
          }),
        },
        {
          status: 400,
          description: 'Bad request - Workflow cannot be cancelled in current status',
          schema: z.object({ error: z.string() }),
        },
        {
          status: 401,
          description: 'Unauthorized',
          schema: z.object({ error: z.string() }),
        },
        {
          status: 403,
          description: 'Forbidden - Insufficient permissions',
          schema: z.object({ error: z.string() }),
        },
        {
          status: 404,
          description: 'Workflow instance not found',
          schema: z.object({ error: z.string() }),
        },
        {
          status: 500,
          description: 'Internal server error',
          schema: z.object({ error: z.string() }),
        },
      ],
    },
  },
}
