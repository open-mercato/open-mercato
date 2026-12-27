/**
 * Workflow Event Detail API
 *
 * Endpoint:
 * - GET /api/workflows/events/[id] - Get a single workflow event by ID
 */

import { reportErrorSafely } from '../../../lib/report-error-safely'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { workflowRouteAuth, type WorkflowRouteAuth } from '../../../lib/route-context'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { resolveOrganizationScopeFilter } from '@open-mercato/core/modules/directory/utils/organizationScopeFilter'
import type { EntityManager } from '@mikro-orm/postgresql'
import { WorkflowEvent, WorkflowInstance } from '../../../data/entities'
import { workflowEventDetailSchema } from '../../openapi'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('workflows')

export const metadata = {
  requireAuth: true,
  requireFeatures: ['workflows.events.view'],
}

interface RouteContext {
  params: Promise<{
    id: string
  }>
}

/**
 * GET /api/workflows/events/[id]
 *
 * Get a single workflow event by ID
 */
export async function GET(request: NextRequest, context: RouteContext & WorkflowRouteAuth) {
  try {
    const params = await context.params
    if (!/^\d{1,19}$/.test(params.id) || BigInt(params.id) > BigInt('9223372036854775807')) {
      return NextResponse.json({ error: 'Invalid workflow event ID' }, { status: 400 })
    }

    const container = await createRequestContainer()
    const em = container.resolve<EntityManager>('em')
    const auth = await workflowRouteAuth(request, context)


    if (!auth) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }


    const scope = await resolveOrganizationScopeForRequest({ container, auth, request })
    const tenantId = auth.tenantId
    const orgFilter = resolveOrganizationScopeFilter(scope, auth)

    if (!tenantId) {
      return NextResponse.json(
        { error: 'Missing tenant context' },
        { status: 400 }
      )
    }

    // Check permission
    const rbacService = container.resolve('rbacService')
    const hasPermission = await rbacService.userHasAllFeatures(
      auth.sub,
      ['workflows.events.view'],
      { tenantId, organizationId: orgFilter.rbacOrganizationId }
    )

    if (!hasPermission) {
      return NextResponse.json(
        { error: 'Insufficient permissions' },
        { status: 403 }
      )
    }

    // Find the event with proper filters
    const event = await findOneWithDecryption(em, WorkflowEvent, {
      id: params.id,
      tenantId,
      ...orgFilter.where,
    }, undefined, { tenantId, organizationId: orgFilter.organizationIds?.length === 1 ? orgFilter.organizationIds[0] : null })

    if (!event) {
      return NextResponse.json(
        { error: 'Workflow event not found' },
        { status: 404 }
      )
    }

    // Fetch related workflow instance
    const instance = await findOneWithDecryption(em, WorkflowInstance, {
      deletedAt: null,
      id: event.workflowInstanceId,
      tenantId,
      ...orgFilter.where,
    }, undefined, { tenantId, organizationId: orgFilter.organizationIds?.length === 1 ? orgFilter.organizationIds[0] : null })

    // Build response
    const response = {
      id: String(event.id),
      workflowInstanceId: event.workflowInstanceId,
      stepInstanceId: event.stepInstanceId,
      eventType: event.eventType,
      eventData: event.eventData,
      occurredAt: event.occurredAt.toISOString(),
      userId: event.userId,
      tenantId: event.tenantId,
      organizationId: event.organizationId,
      workflowInstance: instance ? {
        id: instance.id,
        workflowId: instance.workflowId,
        version: instance.version,
        status: instance.status,
        currentStepId: instance.currentStepId,
        correlationKey: instance.correlationKey,
        startedAt: instance.startedAt?.toISOString() || null,
        completedAt: instance.completedAt?.toISOString() || null,
        context: instance.context,
      } : null,
    }

    return NextResponse.json(response)
  } catch (error) {
    logger.error('Error getting workflow event', { err: error })
    reportErrorSafely(error, { module: 'workflows', code: 'workflows.api.events_[id].get' })
    return NextResponse.json(
      { error: 'Failed to get workflow event' },
      { status: 500 }
    )
  }
}

export const openApi = {
  methods: {
    GET: {
      summary: 'Get workflow event by ID',
      description: 'Get detailed information about a specific workflow event',
      tags: ['Workflows'],
      pathParams: z.object({
        id: z.string(),
      }),
      responses: [
        {
          status: 200,
          description: 'Workflow event details',
          schema: workflowEventDetailSchema,
        },
        {
          status: 401,
          description: 'Unauthorized',
          schema: z.object({ error: z.string() }),
        },
        {
          status: 403,
          description: 'Insufficient permissions',
          schema: z.object({ error: z.string() }),
        },
        {
          status: 404,
          description: 'Workflow event not found',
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
