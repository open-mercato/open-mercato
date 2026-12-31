/**
 * Workflow Instance Events API
 *
 * Endpoint:
 * - GET /api/workflows/instances/[id]/events - Get event history for a workflow instance
 */

import { reportErrorSafely } from '../../../../lib/report-error-safely'
import { findAndCountWithDecryption, findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { WORKFLOW_LIST_MAX_OFFSET } from '../../../../data/pagination'
import { workflowListPaginationSchema } from '../../../../data/validators'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { workflowRouteAuth, type WorkflowRouteAuth, isWorkflowUuid } from '../../../../lib/route-context'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { resolveOrganizationScopeFilter } from '@open-mercato/core/modules/directory/utils/organizationScopeFilter'
import { WorkflowInstance, WorkflowEvent } from '../../../../data/entities'
import { workflowEventRowSchema, paginationSchema } from '../../../openapi'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('workflows')

export const metadata = {
  requireAuth: true,
  requireFeatures: ['workflows.instances.view'],
}

interface RouteContext {
  params: Promise<{
    id: string
  }>
}

/**
 * GET /api/workflows/instances/[id]/events
 *
 * Get event history for a workflow instance
 */
export async function GET(
  request: NextRequest,
  context: RouteContext & WorkflowRouteAuth
) {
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
    const orgFilter = resolveOrganizationScopeFilter(scope, auth)

    if (!tenantId) {
      return NextResponse.json(
        { error: 'Missing tenant context' },
        { status: 400 }
      )
    }

    const { searchParams } = new URL(request.url)
    const eventType = searchParams.get('eventType')
    const pagination = workflowListPaginationSchema.safeParse({
      limit: searchParams.get('limit') ?? 100,
      offset: searchParams.get('offset') ?? undefined,
    })
    if (!pagination.success) {
      return NextResponse.json({ error: pagination.error.message }, { status: 400 })
    }
    const { limit, offset } = pagination.data

    // Verify instance exists and belongs to tenant
    const instance = await findOneWithDecryption(em, WorkflowInstance, {
      deletedAt: null,
      id: params.id,
      tenantId,
      ...orgFilter.where,
    }, undefined, { tenantId, organizationId: orgFilter.organizationIds?.length === 1 ? orgFilter.organizationIds[0] : null })

    if (!instance) {
      return NextResponse.json(
        { error: 'Workflow instance not found' },
        { status: 404 }
      )
    }

    // Build where clause
    const where: any = {
      workflowInstanceId: params.id,
      tenantId,
      ...orgFilter.where,
    }

    if (eventType) {
      where.eventType = eventType
    }

    const [events, total] = await findAndCountWithDecryption(em, WorkflowEvent, where, {
        orderBy: { occurredAt: 'DESC', id: 'DESC' },
        limit,
        offset,
      }, { tenantId, organizationId: orgFilter.organizationIds?.length === 1 ? orgFilter.organizationIds[0] : null })

    return NextResponse.json({
      data: events,
      pagination: {
        total,
        limit,
        offset,
        hasMore: offset + limit < total && offset + limit <= WORKFLOW_LIST_MAX_OFFSET,
      },
    })
  } catch (error) {
    logger.error('Error getting workflow events', { err: error })
    reportErrorSafely(error, { module: 'workflows', code: 'workflows.api.instances_by_id_events.get' })
    return NextResponse.json(
      { error: 'Failed to get workflow events' },
      { status: 500 }
    )
  }
}

export const openApi = {
  methods: {
    GET: {
      summary: 'Get workflow instance events',
      description: 'Get a chronological list of events for a workflow instance. Events track all state changes, transitions, and activities.',
      tags: ['Workflows'],
      pathParams: z.object({
        id: z.string().uuid(),
      }),
      query: z.object({
        eventType: z.string().optional(),
        limit: workflowListPaginationSchema.shape.limit.default(100).describe("Integer page size from 1 to 100."),
        offset: workflowListPaginationSchema.shape.offset.describe("Integer result offset from 0 to 100000."),
      }),
      responses: [
        {
          status: 400,
          description: 'Invalid pagination: page size must be an integer from 1 to 100 and offset an integer from 0 to 100000.',
          schema: z.object({ error: z.string() }),
        },
        {
          status: 200,
          description: 'List of workflow events',
          schema: z.object({
            data: z.array(workflowEventRowSchema),
            pagination: paginationSchema,
          }),
        },
        {
          status: 401,
          description: 'Unauthorized',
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
