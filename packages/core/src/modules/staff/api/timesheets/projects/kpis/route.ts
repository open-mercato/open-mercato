import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { resolveAssignmentGraceDaysFromContainer } from '../../../../lib/time-tracking/projectAssignment'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { findCurrentTimesheetStaffMember } from '../../../../lib/staffMemberResolver'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { resolveTimesheetOrganizationId } from '../../../../lib/time-tracking/organizationScope'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import {
  computeCollabProjectsKpis,
  computePmProjectsKpis,
} from '../../../../lib/timesheets-projects/computeProjectsKpis'
import { resolveFeatureAccess } from '../../../../lib/time-tracking/featureAccess'
import { createLogger } from '@open-mercato/shared/lib/logger'
import {
  readSearchParamsRecord,
  runTimesheetInterceptors,
} from '../../_shared/withTimesheetInterceptors'

const logger = createLogger('staff')

const VIEW_FEATURE = 'staff.timesheets.projects.view'
const MANAGE_FEATURE = 'staff.timesheets.projects.manage'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: [VIEW_FEATURE] },
}

const deltaSchema = z.object({
  current: z.number(),
  previous: z.number(),
  deltaPct: z.number().nullable(),
})

const pmResponseSchema = z.object({
  role: z.literal('pm'),
  totals: z.object({
    total: z.number().int(),
    active: z.number().int(),
    onHold: z.number().int(),
    completed: z.number().int(),
  }),
  hoursWeek: deltaSchema,
  hoursMonth: deltaSchema,
  teamActive: z.object({ count: z.number().int() }),
  assignedToMe: z.object({ total: z.number().int(), active: z.number().int() }),
})

const collabResponseSchema = z.object({
  role: z.literal('collab'),
  myProjects: z.object({
    total: z.number().int(),
    active: z.number().int(),
  }),
  myHoursWeek: deltaSchema,
  myHoursMonth: deltaSchema,
})

export async function GET(req: Request) {
  try {
    const container = await createRequestContainer()
    const auth = await getAuthFromRequest(req)
    const { translate } = await resolveTranslations()

    if (!auth) {
      throw new CrudHttpError(401, {
        error: translate('staff.errors.unauthorized', 'Unauthorized'),
      })
    }

    const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
    const tenantId = scope?.tenantId ?? auth.tenantId ?? null
    const organizationId = resolveTimesheetOrganizationId(scope, auth) ?? null
    if (!tenantId || !organizationId) {
      throw new CrudHttpError(400, {
        error: translate('staff.errors.missingScope', 'Missing tenant or organization scope.'),
      })
    }

    const interceptors = await runTimesheetInterceptors({
      request: req,
      method: 'GET',
      scope: { container, userId: auth.sub, tenantId, organizationId },
      query: readSearchParamsRecord(req.url),
    })
    if (!interceptors.ok) return interceptors.response
    const { session } = interceptors

    const em = container.resolve('em') as EntityManager
    const pmAccess = await resolveFeatureAccess(container, auth.sub, [MANAGE_FEATURE], { tenantId, organizationId })
    const isPm = pmAccess.allowed
    const assignmentGraceDays = await resolveAssignmentGraceDaysFromContainer(container, tenantId)

    const staffMember = await findCurrentTimesheetStaffMember(em.fork(), auth, { tenantId, organizationId })

    if (isPm) {
      const result = await computePmProjectsKpis({
        assignmentGraceDays,
        em,
        tenantId,
        organizationId,
        callerStaffMemberId: staffMember?.id ?? null,
      })
      return session.respond(200, result)
    }

    if (!staffMember) {
      throw new CrudHttpError(403, {
        error: translate(
          'staff.timesheets.errors.noStaffMember',
          'No staff member linked to your account.',
        ),
      })
    }

    const result = await computeCollabProjectsKpis({
      assignmentGraceDays,
      em,
      tenantId,
      organizationId,
      staffMemberId: staffMember.id,
    })
    return session.respond(200, result)
  } catch (err) {
    if (err instanceof CrudHttpError) {
      return NextResponse.json(err.body, { status: err.status })
    }
    logger.error('staff.timesheets.projects.kpis failed', { err })
    getTelemetryRuntime()?.reportError(err, { module: 'staff', code: 'staff.projects_kpis_failed' })
    const { translate } = await resolveTranslations()
    return NextResponse.json(
      {
        error: translate(
          'staff.timesheets.errors.projectsKpis',
          'Failed to load project KPIs.',
        ),
      },
      { status: 500 },
    )
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Staff',
  summary: 'Timesheet projects KPIs',
  methods: {
    GET: {
      summary: 'Aggregate KPIs for the timesheets Projects page',
      description:
        'Returns a role-aware KPI payload. Users with `staff.timesheets.projects.manage` get the PM shape (portfolio totals, monthly team hours, active team member count). Other viewers get the Collaborator shape scoped to their own memberships and hours.',
      responses: [
        {
          status: 200,
          description: 'PM or Collaborator KPIs',
          schema: z.union([pmResponseSchema, collabResponseSchema]),
        },
        { status: 401, description: 'Unauthorized', schema: z.object({ error: z.string() }) },
        {
          status: 403,
          description: 'Missing viewing feature or no staff member linked',
          schema: z.object({ error: z.string() }),
        },
        { status: 500, description: 'Aggregation failure', schema: z.object({ error: z.string() }) },
      ],
    },
  },
}
