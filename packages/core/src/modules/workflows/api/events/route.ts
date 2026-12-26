/**
 * Workflow Events API
 *
 * Endpoint:
 * - GET /api/workflows/events - List all workflow events with filtering and pagination
 */

import { reportErrorSafely } from '../../lib/report-error-safely'
import { findAndCountWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { getWorkflowListPageBounds } from '../../data/pagination'
import { workflowEventPageSchema } from '../../data/validators'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { workflowRouteAuth, type WorkflowRouteAuth } from '../../lib/route-context'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { resolveOrganizationScopeFilter } from '@open-mercato/core/modules/directory/utils/organizationScopeFilter'
import type { EntityManager } from '@mikro-orm/postgresql'
import { WorkflowEvent, WorkflowInstance } from '../../data/entities'
import { workflowEventListItemSchema } from '../openapi'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('workflows')

export const metadata = {
  requireAuth: true,
  requireFeatures: ['workflows.events.view'],
}

/**
 * GET /api/workflows/events
 *
 * List all workflow events with filtering and pagination
 */
export async function GET(request: NextRequest, context?: WorkflowRouteAuth) {
  try {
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

    const { searchParams } = new URL(request.url)

    // Pagination
    const pagination = workflowEventPageSchema.safeParse({
      page: searchParams.get('page') ?? undefined,
      pageSize: searchParams.get('pageSize') ?? undefined,
    })
    if (!pagination.success) {
      return NextResponse.json({ error: pagination.error.message }, { status: 400 })
    }
    const { page, pageSize } = pagination.data
    const offset = (page - 1) * pageSize

    // Filters
    const eventType = searchParams.get('eventType')
    const workflowInstanceId = searchParams.get('workflowInstanceId')
    const userId = searchParams.get('userId')
    const occurredAtFrom = searchParams.get('occurredAtFrom')
    const occurredAtTo = searchParams.get('occurredAtTo')

    // Sorting
    const sortField = searchParams.get('sortField') || 'occurredAt'
    const sortDir = (searchParams.get('sortDir') || 'desc').toLowerCase() as 'asc' | 'desc'

    if (!['occurredAt', 'eventType', 'id', 'workflowInstanceId', 'userId'].includes(sortField)
      || !['asc', 'desc'].includes(sortDir)
      || [occurredAtFrom, occurredAtTo].some(value => value !== null && !Number.isFinite(Date.parse(value)))
      || (occurredAtFrom && occurredAtTo && Date.parse(occurredAtFrom) > Date.parse(occurredAtTo))
      || [workflowInstanceId, userId].some(value => value && !z.guid().safeParse(value).success)) {
      return NextResponse.json({ error: 'Invalid workflow event filters' }, { status: 400 })
    }

    // Build where clause
    const where: any = {
      tenantId,
      ...orgFilter.where,
    }

    if (eventType) {
      where.eventType = eventType
    }

    if (workflowInstanceId) {
      where.workflowInstanceId = workflowInstanceId
    }

    if (userId) {
      where.userId = userId
    }

    if (occurredAtFrom || occurredAtTo) {
      where.occurredAt = {}
      if (occurredAtFrom) {
        where.occurredAt.$gte = new Date(occurredAtFrom)
      }
      if (occurredAtTo) {
        where.occurredAt.$lte = new Date(occurredAtTo)
      }
    }

    // Query events
    const [events, total] = await findAndCountWithDecryption(em, WorkflowEvent, where, {
        orderBy: { [sortField]: sortDir, id: sortDir },
        limit: pageSize,
        offset,
      }, { tenantId, organizationId: orgFilter.organizationIds?.length === 1 ? orgFilter.organizationIds[0] : null })

    // Fetch related workflow instances for display
    const instanceIds = [...new Set(events.map(e => e.workflowInstanceId))]
    const instances = await findWithDecryption(em, WorkflowInstance, {
      deletedAt: null,
      id: { $in: instanceIds },
      tenantId,
      ...orgFilter.where,
    }, undefined, { tenantId, organizationId: orgFilter.organizationIds?.length === 1 ? orgFilter.organizationIds[0] : null })

    const instanceMap = new Map(instances.map(i => [i.id, i]))

    // Enrich events with workflow instance info
    const enrichedEvents = events.map(event => ({
      id: String(event.id), // Convert BigInt to string for JSON serialization
      workflowInstanceId: event.workflowInstanceId,
      stepInstanceId: event.stepInstanceId,
      eventType: event.eventType,
      eventData: event.eventData,
      occurredAt: event.occurredAt,
      userId: event.userId,
      workflowInstance: instanceMap.get(event.workflowInstanceId) ? {
        id: instanceMap.get(event.workflowInstanceId)!.id,
        workflowId: instanceMap.get(event.workflowInstanceId)!.workflowId,
        workflowName: instanceMap.get(event.workflowInstanceId)!.workflowId, // Use workflowId as name
        status: instanceMap.get(event.workflowInstanceId)!.status,
      } : null,
    }))

    const { totalPages } = getWorkflowListPageBounds(total, pageSize)

    return NextResponse.json({
      items: enrichedEvents,
      total,
      page,
      pageSize,
      totalPages,
    })
  } catch (error) {
    logger.error('Error getting workflow events', { err: error })
    reportErrorSafely(error, { module: 'workflows', code: 'workflows.api.events.get' })
    return NextResponse.json(
      { error: 'Failed to get workflow events' },
      { status: 500 }
    )
  }
}

export const openApi = {
  methods: {
    GET: {
      summary: 'List all workflow events',
      description: 'Get a paginated list of all workflow events with filtering options',
      tags: ['Workflows'],
      query: z.object({
        page: workflowEventPageSchema.shape.page.describe('Positive integer page number. The derived offset cannot exceed 100000.'),
        pageSize: workflowEventPageSchema.shape.pageSize.describe('Integer page size from 1 to 100.'),
        eventType: z.string().optional(),
        workflowInstanceId: z.string().uuid().optional(),
        userId: z.string().optional(),
        occurredAtFrom: z.string().datetime().optional(),
        occurredAtTo: z.string().datetime().optional(),
        sortField: z.enum(['occurredAt', 'eventType', 'id', 'workflowInstanceId', 'userId']).default('occurredAt').optional(),
        sortDir: z.enum(['asc', 'desc']).default('desc').optional(),
      }),
      responses: [
        {
          status: 400,
          description: 'Invalid pagination: page size must be an integer from 1 to 100 and the derived offset (page - 1) × pageSize cannot exceed 100000.',
          schema: z.object({ error: z.string() }),
        },
        {
          status: 200,
          description: 'List of workflow events',
          schema: z.object({
            items: z.array(workflowEventListItemSchema),
            total: z.number(),
            page: z.number(),
            pageSize: z.number(),
            totalPages: z.number(),
          }),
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
          status: 500,
          description: 'Internal server error',
          schema: z.object({ error: z.string() }),
        },
      ],
    },
  },
}
