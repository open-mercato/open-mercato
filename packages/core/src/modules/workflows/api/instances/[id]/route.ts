/**
 * Workflow Instance Detail API
 *
 * Endpoints:
 * - GET /api/workflows/instances/[id] - Get workflow instance details
 * - POST /api/workflows/instances/[id]/cancel - Cancel running instance
 * - POST /api/workflows/instances/[id]/retry - Retry failed instance
 */

import { reportErrorSafely } from '../../../lib/report-error-safely'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { workflowRouteAuth, type WorkflowRouteAuth, isWorkflowUuid } from '../../../lib/route-context'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { resolveOrganizationScopeFilter } from '@open-mercato/core/modules/directory/utils/organizationScopeFilter'
import { WorkflowInstance } from '../../../data/entities'
import { workflowInstanceResponseSchema } from '../../openapi'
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
 * GET /api/workflows/instances/[id]
 *
 * Get a single workflow instance by ID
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

    return NextResponse.json({ data: instance })
  } catch (error) {
    logger.error('Error getting workflow instance', { err: error })
    reportErrorSafely(error, { module: 'workflows', code: 'workflows.api.instances_[id].get' })
    return NextResponse.json(
      { error: 'Failed to get workflow instance' },
      { status: 500 }
    )
  }
}

export const openApi = {
  methods: {
    GET: {
      summary: 'Get workflow instance',
      description: 'Get detailed information about a specific workflow instance including current state, context, and execution status.',
      tags: ['Workflows'],
      pathParams: z.object({
        id: z.string().uuid(),
      }),
      responses: [
        {
          status: 200,
          description: 'Workflow instance details',
          schema: z.object({
            data: workflowInstanceResponseSchema,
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
