/**
 * Work Inbox API — one queue over every registered source (spec §6.2/§6.3).
 *
 * Endpoints:
 * - GET /api/workflows/work-inbox — merged, filtered, ordered work items
 *
 * `GET /api/workflows/tasks` is deliberately left untouched: new routes are free
 * (BACKWARD_COMPATIBILITY.md §7) but removing a shipped one is not, and the
 * task list is still what a third party integrates against.
 */

import { toRouteErrorResponse } from '@open-mercato/shared/lib/crud/route-error-response'
import { NextRequest, NextResponse } from 'next/server'
import type { EntityManager } from '@mikro-orm/core'
import type { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { workflowRouteAuth, type WorkflowRouteAuth } from '../../lib/route-context'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { resolveOrganizationScopeFilter } from '@open-mercato/core/modules/directory/utils/organizationScopeFilter'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { serializeWorkInboxRow } from '../../lib/work-inbox/provider'
import { parseWorkInboxQuery } from '../../lib/work-inbox/query'
import { WORKFLOW_LIST_MAX_OFFSET, WORKFLOW_LIST_OFFSET_ERROR } from '../../data/pagination'
import type { WorkInboxService } from '../../lib/work-inbox/service'
import {
  collectScopedTaskEntityTypes,
  resolveTaskVisibilityForRequest,
} from '../../lib/task-visibility-request'
import {
  workflowsTag,
  workInboxListQuerySchema,
  workInboxListResponseSchema,
  workflowErrorSchema,
} from '../openapi'

const logger = createLogger('workflows')

export const metadata = {
  requireAuth: true,
  requireFeatures: ['workflows.tasks.view'],
}

/**
 * GET /api/workflows/work-inbox
 *
 * Query params: kind, module, entityType, role, priority, status, overdue,
 * myWork (alias myTasks), assignedTo, workflowInstanceId, limit (max 100),
 * offset.
 */
export async function GET(request: NextRequest, context?: WorkflowRouteAuth) {
  try {
    const container = await createRequestContainer()
    const auth = await workflowRouteAuth(request, context)

    if (!auth) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const tenantId = auth.tenantId
    if (!tenantId) {
      return NextResponse.json({ error: 'Missing tenant context' }, { status: 400 })
    }

    const organizationScope = await resolveOrganizationScopeForRequest({ container, auth, request })
    const orgFilter = resolveOrganizationScopeFilter(organizationScope, auth)

    const { searchParams } = new URL(request.url)
    const query = parseWorkInboxQuery(searchParams, new Date())
    if (query.offset > WORKFLOW_LIST_MAX_OFFSET) {
      return NextResponse.json({ error: WORKFLOW_LIST_OFFSET_ERROR }, { status: 400 })
    }

    // §6.4, resolved ONCE for the whole merged page: one ACL load, one entity
    // classification pass, one tenant-setting read, whatever a source does with
    // it.
    const em = container.resolve<EntityManager>('em')
    const organizationIds = orgFilter.organizationIds ?? null
    const rbacOrgIds = orgFilter.rbacOrganizationIds !== undefined
      ? orgFilter.rbacOrganizationIds
      : organizationIds
    if (Array.isArray(rbacOrgIds) && rbacOrgIds.length === 0) {
      return NextResponse.json({
        data: [],
        pagination: { total: 0, limit: query.limit, offset: query.offset, hasMore: false },
        meta: { kinds: [], degradedKinds: [] },
      })
    }
    const visibility = await resolveTaskVisibilityForRequest({
      container,
      em,
      auth: { userId: auth.sub, tenantId, roleNames: auth.roles ?? [] },
      organizationIds,
      aclOrganizationId: rbacOrgIds?.length === 1 ? rbacOrgIds[0] : null,
      aclOrganizationIds: rbacOrgIds,
      entityTypes: await collectScopedTaskEntityTypes(em, { tenantId, organizationIds }),
    })

    const workInboxService = container.resolve<WorkInboxService>('workInboxService')
    const result = await workInboxService.listWorkInbox(query, {
      scope: {
        tenantId,
        organizationIds,
        userId: auth.sub,
        roles: auth.roles ?? [],
        visibility,
      },
      resolve: <T,>(name: string): T => container.resolve<T>(name),
    })

    const body: z.infer<typeof workInboxListResponseSchema> = {
      data: result.rows.map(serializeWorkInboxRow),
      pagination: {
        total: result.total,
        limit: query.limit,
        offset: query.offset,
        hasMore: query.offset + result.candidateCount < result.total,
      },
      meta: {
        kinds: result.kinds,
        degradedKinds: result.degradedKinds,
        ...(result.sourceIssues.length > 0 ? { sourceIssues: result.sourceIssues } : {}),
      },
      // Only ever populated for a caller who already knows the rows are there —
      // a `workflows.tasks.view_all` holder or a superadmin. Its absence for
      // everyone else discloses nothing, because the entity gate removed those
      // rows in SQL before the query ran (design §3.6).
      ...(result.entityHidden.length > 0
        ? {
            diagnostics: {
              entityHidden: result.entityHidden,
              entityHiddenCount: result.entityHidden.length,
              scope: 'page' as const,
              candidateCount: result.candidateCount,
            },
          }
        : {}),
    }

    return NextResponse.json(body)
  } catch (error) {
    logger.error('Error listing the work inbox', { err: error })
    return toRouteErrorResponse(error, {
      request,
      module: 'workflows',
      code: 'workflows.work_inbox_list_failed',
      body: (message) => ({ error: 'Failed to list the work inbox', details: message }),
    })
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: workflowsTag,
  summary: 'Work inbox',
  methods: {
    GET: {
      summary: 'List work items across every registered source',
      description:
        'Merges every registered work-inbox source (workflow user tasks, plus any module that registers a provider) into one queue, filtered by kind/module/entity type/role/priority/status/overdue and ordered by priority, then due date, then age. Pages are selected over candidate keys before any record is loaded, so a deep offset never materializes the skipped rows. A source that fails or lacks bounded pagination is listed in `meta.degradedKinds` and `meta.sourceIssues`; entity-hidden diagnostics are page-scoped (`diagnostics.scope: \'page\'`).',
      query: workInboxListQuerySchema,
      responses: [
        { status: 200, description: 'Merged work items with pagination', schema: workInboxListResponseSchema },
      ],
      errors: [
        { status: 400, description: 'Missing tenant context or requested offset exceeds the workflow list limit', schema: workflowErrorSchema },
        { status: 401, description: 'Unauthorized', schema: workflowErrorSchema },
        { status: 500, description: 'Internal server error', schema: workflowErrorSchema },
      ],
    },
  },
}
