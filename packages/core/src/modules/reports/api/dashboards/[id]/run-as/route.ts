import { NextResponse } from 'next/server'
import { z } from 'zod'
import { resolveReportsRequestAccess } from '../../../../lib/access'
import { dashboardRunAsBodySchema, dashboardRunAsSchema } from '../../../../data/validators'
import { runGuardedReportsCommand } from '../../../../lib/mutation'
import { canViewDashboard, loadScopedDashboard } from '../../../../lib/report-access'
import { loadRunAsCandidate } from '../../../../lib/dashboard-run-as'
import { reportsTag, reportsErrorSchema } from '../../../openapi'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['reports.view'] },
  PUT: { requireAuth: true, requireFeatures: ['reports.author', 'reports.dashboard.run_as'] },
}

const runAsStateSchema = z.object({
  dashboardId: z.string().uuid(),
  mode: z.enum(['viewer', 'specified_user']),
  runAsUserId: z.string().uuid().nullable(),
  runAsUserName: z.string().nullable(),
  allowViewAs: z.boolean(),
})

function badId() {
  return NextResponse.json({ error: { code: 'BAD_REQUEST', message: 'dashboard id is required' } }, { status: 400 })
}

/** Current identity of a dashboard (who its tiles run as), with the run-as user's display name. */
export async function GET(req: Request, ctx: { params?: { id?: string } }) {
  const dashboardId = ctx.params?.id
  if (!dashboardId || !z.string().uuid().safeParse(dashboardId).success) return badId()
  const resolved = await resolveReportsRequestAccess(req)
  if (!resolved.ok) return resolved.response
  const { access, em } = resolved
  const dashboard = await loadScopedDashboard(em, dashboardId, access)
  if (!dashboard || !(await canViewDashboard(em, dashboard, access))) {
    return NextResponse.json({ error: { code: 'DASHBOARD_NOT_FOUND', message: 'Dashboard not found' } }, { status: 404 })
  }
  const user = dashboard.runAsUserId ? await loadRunAsCandidate(em, dashboard.runAsUserId, access) : null
  return NextResponse.json({
    dashboardId: dashboard.id,
    mode: dashboard.runAsMode,
    runAsUserId: dashboard.runAsUserId ?? null,
    runAsUserName: user ? user.name || user.email : null,
    allowViewAs: dashboard.allowViewAs,
  })
}

/** Change the dashboard identity; audited and emits `reports.dashboard.run_as_changed`. */
export async function PUT(req: Request, ctx: { params?: { id?: string } }) {
  const dashboardId = ctx.params?.id
  if (!dashboardId || !z.string().uuid().safeParse(dashboardId).success) return badId()
  const resolved = await resolveReportsRequestAccess(req)
  if (!resolved.ok) return resolved.response
  let body: unknown = {}
  try {
    body = await req.json()
  } catch {
    body = {}
  }
  const parsed = dashboardRunAsSchema.safeParse({ ...(body && typeof body === 'object' ? body : {}), id: dashboardId })
  if (!parsed.success) {
    return NextResponse.json(
      {
        error: {
          code: 'BAD_REQUEST',
          message: 'Invalid run-as settings',
          issues: parsed.error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })),
        },
      },
      { status: 400 },
    )
  }
  const outcome = await runGuardedReportsCommand<typeof parsed.data, { dashboardId: string; changed: boolean }>({
    req,
    auth: resolved.auth,
    access: resolved.access,
    container: resolved.container,
    commandId: 'reports.dashboard.set_run_as',
    resourceKind: 'reports.dashboard',
    resourceId: dashboardId,
    operation: 'update',
    payload: parsed.data,
  })
  if (!outcome.ok) return outcome.response
  return NextResponse.json({ ok: true, dashboardId, changed: outcome.result.changed })
}

export const openApi = {
  tag: reportsTag,
  summary: 'Dashboard identity (run as)',
  methods: {
    GET: {
      summary: 'Who the dashboard tiles run as',
      tags: [reportsTag],
      responses: [{ status: 200, description: 'Run-as state', schema: runAsStateSchema }],
      errors: [{ status: 404, description: 'Dashboard not found or not visible', schema: reportsErrorSchema }],
    },
    PUT: {
      summary: 'Set the dashboard identity',
      description:
        'Requires `reports.dashboard.run_as` and edit permission on the dashboard. `mode: "viewer"` (default) runs tiles as each viewer; `mode: "specified_user"` runs them as `runAsUserId` (active in the same tenant and organization; the caller must be able to view every tile report). `allowViewAs` lets viewers holding `reports.dashboard.view_as` switch to themselves or a user below them in the organization tree. Field ACL is always intersected with the viewer\'s. At most `OM_REPORTS_RUN_AS_DASHBOARDS_PER_TENANT` (50) run-as dashboards per tenant. Every change is written to the audit log and emits `reports.dashboard.run_as_changed`.',
      tags: [reportsTag],
      requestBody: { contentType: 'application/json', schema: dashboardRunAsBodySchema },
      responses: [{ status: 200, description: 'Identity stored' }],
      errors: [
        { status: 400, description: 'Invalid body or `run_as_user_invalid`', schema: reportsErrorSchema },
        { status: 403, description: 'Missing feature, no edit permission or `run_as_tile_forbidden`', schema: reportsErrorSchema },
        { status: 404, description: 'Dashboard not found', schema: reportsErrorSchema },
        { status: 409, description: '`run_as_limit_reached`', schema: reportsErrorSchema },
      ],
    },
  },
}
