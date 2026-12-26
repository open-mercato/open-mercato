import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { findCurrentTimesheetStaffMember } from '../../../lib/staffMemberResolver'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { resolveTimesheetOrganizationId } from '../../../lib/time-tracking/organizationScope'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { StaffTimeProjectMember } from '../../../data/entities'
import { createLogger } from '@open-mercato/shared/lib/logger'
import {
  readSearchParamsRecord,
  runTimesheetInterceptors,
} from '../_shared/withTimesheetInterceptors'

const logger = createLogger('staff')

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['staff.timesheets.view'] },
}

/**
 * GET /api/staff/timesheets/my-projects
 *
 * Spec N+1 Mitigation — Query 1:
 * Returns staff_time_project_members for the authenticated staff member.
 * Used by "My Timesheets" grid to resolve assigned project IDs.
 */
export async function GET(req: Request) {
  try {
    const container = await createRequestContainer()
    const auth = await getAuthFromRequest(req)
    const { translate } = await resolveTranslations()
    if (!auth) throw new CrudHttpError(401, { error: translate('staff.errors.unauthorized', 'Unauthorized') })

    const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
    const tenantId = scope?.tenantId ?? auth.tenantId ?? null
    const organizationId = resolveTimesheetOrganizationId(scope, auth) ?? null
    if (!tenantId || !organizationId) {
      throw new CrudHttpError(400, { error: translate('staff.errors.missingScope', 'Missing tenant or organization scope.') })
    }

    const interceptors = await runTimesheetInterceptors({
      request: req,
      method: 'GET',
      scope: { container, userId: auth.sub, tenantId, organizationId },
      query: readSearchParamsRecord(req.url),
    })
    if (!interceptors.ok) return interceptors.response
    const { session } = interceptors

    const em = (container.resolve('em') as EntityManager).fork()
    const scopeCtx = { tenantId, organizationId }

    const staffMember = await findCurrentTimesheetStaffMember(em, auth, scopeCtx)
    if (!staffMember) {
      throw new CrudHttpError(403, { error: translate('staff.timesheets.errors.noStaffMember', 'No staff member linked to your account.') })
    }

    const assignments = await findWithDecryption(
      em,
      StaffTimeProjectMember,
      { staffMemberId: staffMember.id, tenantId, organizationId, deletedAt: null, status: 'active' },
      {},
      scopeCtx,
    )

    const items = assignments.map((assignment) => ({
      id: assignment.id,
      time_project_id: assignment.timeProjectId,
      staff_member_id: assignment.staffMemberId,
      role: assignment.role ?? null,
      status: assignment.status ?? null,
      assigned_start_date: assignment.assignedStartDate ?? null,
      assigned_end_date: assignment.assignedEndDate ?? null,
      show_in_grid: assignment.showInGrid ?? false,
    }))

    return session.respond(200, { items, total: items.length })
  } catch (err) {
    if (err instanceof CrudHttpError) {
      return NextResponse.json(err.body, { status: err.status })
    }
    logger.error('staff.timesheets.my-projects failed', { err })
    getTelemetryRuntime()?.reportError(err, { module: 'staff', code: 'staff.my_projects_failed' })
    const { translate } = await resolveTranslations()
    return NextResponse.json(
      { error: translate('staff.timesheets.errors.myProjects', 'Failed to load your projects.') },
      { status: 400 },
    )
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Staff',
  summary: 'My assigned time projects',
  methods: {
    GET: {
      summary: 'List assigned time project memberships for the current user',
      description: 'Returns staff_time_project_members where the authenticated user is an active member. Used by the My Timesheets grid to resolve assigned project IDs (spec N+1 mitigation query 1).',
      responses: [
        {
          status: 200,
          description: 'Assigned project memberships',
          schema: z.object({
            items: z.array(z.object({
              id: z.string().uuid(),
              time_project_id: z.string().uuid(),
              staff_member_id: z.string().uuid(),
              role: z.string().nullable(),
              status: z.string().nullable(),
              assigned_start_date: z.string().nullable(),
              assigned_end_date: z.string().nullable(),
              show_in_grid: z.boolean(),
            })),
            total: z.number(),
          }),
        },
        { status: 401, description: 'Unauthorized', schema: z.object({ error: z.string() }) },
        { status: 403, description: 'No staff member linked', schema: z.object({ error: z.string() }) },
      ],
    },
  },
}
