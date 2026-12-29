/**
 * Portal User Tasks API
 *
 * - GET /api/workflows/portal/tasks — the customer's own task list
 *
 * NEW SURFACE, not a relaxation. The backoffice task routes are untouched: they
 * still require a backoffice session and still refuse a portal token, and this
 * route refuses a backoffice one. Two principals, two route trees, one shared
 * predicate — which is the only reason the isolation is testable in both
 * directions rather than merely asserted.
 */

import { reportErrorSafely } from '../../../lib/report-error-safely'
import { findAndCountWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { raw } from '@mikro-orm/core'
import { NextRequest, NextResponse } from 'next/server'
import { WORKFLOW_LIST_MAX_OFFSET, WORKFLOW_LIST_OFFSET_ERROR } from '../../../data/pagination'
import type { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import {
  getCustomerAuthFromRequest,
  requireCustomerFeature,
} from '@open-mercato/core/modules/customer_accounts/lib/customerAuth'
import type { CustomerRbacService } from '@open-mercato/core/modules/customer_accounts/services/customerRbacService'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { parseNumberWithDefault } from '@open-mercato/shared/lib/number'
import { UserTask } from '../../../data/entities'
import { serializePortalUserTask } from '../../tasks/serialize'
import {
  buildPortalTaskConditions,
  filterVisiblePortalTasks,
  PORTAL_TASKS_VIEW_FEATURE,
  resolvePortalTaskPrincipal,
} from '../../../lib/portal-task-access'
import {
  workflowsTag,
  portalTaskListQuerySchema,
  portalTaskListResponseSchema,
  portalTaskErrorSchema,
} from '../../openapi'

const logger = createLogger('workflows')

const DEFAULT_PORTAL_TASK_LIMIT = 25
const MAX_PORTAL_TASK_LIMIT = 100

export const metadata = { requireAuth: 'customer' } as const

export async function GET(request: NextRequest) {
  const auth = await getCustomerAuthFromRequest(request)
  if (!auth) {
    return NextResponse.json({ ok: false, error: 'Authentication required' }, { status: 401 })
  }

  const container = await createRequestContainer()
  const rbac = container.resolve('customerRbacService') as CustomerRbacService

  try {
    await requireCustomerFeature(auth, [PORTAL_TASKS_VIEW_FEATURE], rbac)
  } catch (response) {
    return response as NextResponse
  }

  try {
    const em = container.resolve('em') as import('@mikro-orm/postgresql').EntityManager
    const acl = await rbac.loadAcl(auth.sub, {
      tenantId: auth.tenantId,
      organizationId: auth.orgId,
    })

    const resolved = await resolvePortalTaskPrincipal({
      auth,
      em,
      isPortalAdmin: acl.isPortalAdmin,
    })
    if (!resolved.ok) {
      return NextResponse.json(resolved.body, { status: resolved.status })
    }

    const { searchParams } = new URL(request.url)
    const status = searchParams.get('status')
    const requestedPage = Math.max(1, parseNumberWithDefault(searchParams.get('page'), 1, { min: 1, integer: true }))
    const pageSize = Math.min(
      parseNumberWithDefault(searchParams.get('pageSize'), DEFAULT_PORTAL_TASK_LIMIT, {
        min: 1,
        integer: true,
      }),
      MAX_PORTAL_TASK_LIMIT,
    )

    const page = requestedPage
    if ((page - 1) * pageSize > WORKFLOW_LIST_MAX_OFFSET) {
      return NextResponse.json({ ok: false, error: WORKFLOW_LIST_OFFSET_ERROR }, { status: 400 })
    }

    const where: Record<string, unknown> = buildPortalTaskConditions({
      principal: resolved.principal,
      assigneeIds: resolved.assigneeIds,
    })

    const ownership = raw(
      alias => `(jsonb_typeof(${alias}.entity_bindings) = 'array'
        and ${alias}.entity_bindings <> '[]'::jsonb
        and not exists (
          select 1 from jsonb_array_elements(case when jsonb_typeof(${alias}.entity_bindings) = 'array'
            then ${alias}.entity_bindings else '[]'::jsonb end) binding
          where binding->>'entityId' is null or not jsonb_exists(?::jsonb, binding->>'entityId')
        ))`,
      [JSON.stringify([...resolved.principal.ownedRecordIds])],
    )
    Object.assign(where, { [ownership]: true })

    if (status) {
      const statusValues = status.split(',').map((value) => value.trim()).filter(Boolean)
      if (statusValues.length === 1) where.status = statusValues[0]
      else if (statusValues.length > 1) where.status = { $in: statusValues }
    }

    const [tasks, matched] = await findAndCountWithDecryption(em, UserTask, where, {
      orderBy: { createdAt: 'DESC', id: 'DESC' },
      limit: pageSize,
      offset: (page - 1) * pageSize,
    }, { tenantId: auth.tenantId, organizationId: auth.orgId })

    const visible = filterVisiblePortalTasks(resolved.principal, tasks)
    if (visible.length !== tasks.length) {
      logger.warn('Portal task page dropped rows that failed the ownership check', {
        component: 'portal-tasks',
        tenantId: auth.tenantId,
        organizationId: auth.orgId,
        dropped: tasks.length - visible.length,
      })
    }

    const total = Math.max(0, matched - (tasks.length - visible.length))
    const body: z.infer<typeof portalTaskListResponseSchema> = {
      ok: true,
      tasks: visible.map(serializePortalUserTask),
      pagination: {
        page,
        pageSize,
        total,
        totalPages: Math.max(1, Math.ceil(total / pageSize)),
      },
    }

    return NextResponse.json(body)
  } catch (error) {
    logger.error('Error listing portal tasks', { err: error })
    reportErrorSafely(error, { module: 'workflows', code: 'workflows.api.portal_tasks.get' })
    return NextResponse.json({ ok: false, error: 'Failed to list tasks' }, { status: 500 })
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: workflowsTag,
  summary: 'Portal user tasks',
  methods: {
    GET: {
      summary: 'List the portal principal\'s tasks',
      description:
        'Returns the customer-assigned tasks this portal principal may see. A portal admin additionally sees their company members\' tasks but may not act on them. Tasks with no entity bindings are never portal-visible.',
      query: portalTaskListQuerySchema,
      responses: [
        { status: 200, description: 'Portal task list', schema: portalTaskListResponseSchema },
      ],
      errors: [
        { status: 400, description: 'Derived pagination offset (page - 1) × pageSize exceeds 100000 (WORKFLOW_LIST_OFFSET_EXCEEDED).', schema: portalTaskErrorSchema },
        { status: 401, description: 'Authentication required', schema: portalTaskErrorSchema },
        { status: 403, description: 'Insufficient permissions or no company association', schema: portalTaskErrorSchema },
        { status: 500, description: 'Internal server error', schema: portalTaskErrorSchema },
      ],
    },
  },
}
