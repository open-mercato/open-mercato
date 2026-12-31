import { NextResponse } from 'next/server'
import { z } from 'zod'
import { detectLocale } from '@open-mercato/shared/lib/i18n/server'
import { resolveReportsRequestAccess } from '../../../../lib/access'
import { dispatchExport } from '../../../../lib/export-dispatch'
import { canViewDashboard, loadScopedDashboard, markArtifactExecuted } from '../../../../lib/report-access'
import { dashboardIdentityErrorResponse, resolveDashboardRunIdentity } from '../../../../lib/dashboard-request'
import { dashboardFilterValuesSchema } from '../../../../data/validators'
import { reportsTag, reportsErrorSchema } from '../../../openapi'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['reports.view', 'reports.export'] },
}

const bodySchema = z.object({
  format: z.literal('pdf'),
  params: z.record(z.string(), z.unknown()).optional(),
  /** Filter-bar selection as on screen; unset filters use their defaults. */
  filters: dashboardFilterValuesSchema.optional(),
  /** View-as selection as on screen (`specified_user` dashboards with `allowViewAs`); checked live by the worker. */
  viewAsUserId: z.string().uuid().optional(),
  timeZone: z.string().trim().max(64).optional(),
})

function validTimeZone(value: string | undefined): string {
  if (!value) return 'UTC'
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value })
    return value
  } catch {
    return 'UTC'
  }
}

/**
 * Export a dashboard to PDF in the background: every tile runs as the
 * dashboard identity (the requester, the run-as user or the view-as user,
 * resolved live by the worker, with the requester's field ACL intersected)
 * in the `async` tier (4 at a time), tiles are laid out on a
 * print grid following the stored 12-column layout. 202 with the
 * execution and progress job; the file arrives via `reports.export_ready`.
 */
export async function POST(req: Request, ctx: { params?: { id?: string } }) {
  const dashboardId = ctx.params?.id
  if (!dashboardId || !z.string().uuid().safeParse(dashboardId).success) {
    return NextResponse.json({ error: { code: 'DASHBOARD_NOT_FOUND', message: 'Dashboard not found' } }, { status: 404 })
  }
  let raw: unknown = {}
  try {
    raw = await req.json()
  } catch {
    raw = {}
  }
  const parsed = bodySchema.safeParse(raw ?? {})
  if (!parsed.success) {
    if (parsed.error.issues.some((issue) => issue.path[0] === 'format')) {
      return NextResponse.json(
        { error: { code: 'REPORT_EXPORT_FORMAT_UNSUPPORTED', message: "Dashboards export to 'pdf' only" } },
        { status: 400 },
      )
    }
    return NextResponse.json({ error: { code: 'BAD_REQUEST', message: 'Invalid export body' } }, { status: 400 })
  }
  const resolved = await resolveReportsRequestAccess(req)
  if (!resolved.ok) return resolved.response
  const { access, container, em } = resolved
  const dashboard = await loadScopedDashboard(em, dashboardId, access)
  if (!dashboard) {
    return NextResponse.json({ error: { code: 'DASHBOARD_NOT_FOUND', message: 'Dashboard not found' } }, { status: 404 })
  }
  if (!(await canViewDashboard(em, dashboard, access))) {
    return NextResponse.json(
      { error: { code: 'REPORT_FOLDER_FORBIDDEN', message: 'You do not have access to this dashboard' } },
      { status: 403 },
    )
  }
  // Fail fast on an identity the screen would refuse too; the worker resolves it again, live.
  const identity = await resolveDashboardRunIdentity(container, em, dashboard, access, parsed.data.viewAsUserId ?? null)
  if (!identity.ok) return dashboardIdentityErrorResponse(identity.code)
  const dispatched = await dispatchExport({
    em,
    access,
    target: { kind: 'dashboard', id: dashboard.id, name: dashboard.name },
    format: 'pdf',
    params: parsed.data.params ?? {},
    filters: parsed.data.filters,
    viewAsUserId: parsed.data.viewAsUserId,
    locale: await detectLocale(),
    timeZone: validTimeZone(parsed.data.timeZone),
    container,
  })
  await markArtifactExecuted(em, 'dashboard', dashboard.id, access)
  return NextResponse.json({ mode: 'async', format: 'pdf', ...dispatched }, { status: 202 })
}

export const openApi = {
  tag: reportsTag,
  summary: 'Export a dashboard to PDF',
  methods: {
    POST: {
      summary: 'Export a dashboard to PDF in the background',
      description:
        'Body `{ format: "pdf", params?, filters?, viewAsUserId?, timeZone? }`. `filters` is the filter-bar selection keyed by filter id (as the tile run takes it); filters left out use their defaults, so the PDF matches the screen, and the PDF lists the applied filters under its title. Tiles run as the dashboard identity, as on screen: the requester, the dashboard\'s run-as user, or the `viewAsUserId` user (dashboards that allow view-as, caller with `reports.dashboard.view_as`), resolved live by the worker; field ACL and dataset visibility are the intersection of the running user and the requester, and the PDF lists "Run as" when the running user is someone else. An identity that does not resolve answers 403 `view_as_forbidden` or 409 `run_as_user_invalid` / `run_as_user_missing` (as the tile run does); one that stops resolving before the worker runs fails the export with the same code. Live folder + field ACL, 4 tiles at a time in the `async` tier; prints them on a grid following the stored 12-column layout with charts as static SVG, stores the PDF in attachments and notifies `reports.export_ready`. Returns 202 `{ mode, format, executionId, progressJobId }`; download with `GET /api/reports/executions/:id/download`.',
      tags: [reportsTag],
      requestBody: { contentType: 'application/json', schema: bodySchema },
      responses: [{ status: 202, description: 'Export accepted' }],
      errors: [
        { status: 400, description: 'Unsupported format or invalid body', schema: reportsErrorSchema },
        { status: 401, description: 'Auth required', schema: reportsErrorSchema },
        { status: 403, description: 'Folder ACL denied or `view_as_forbidden`', schema: reportsErrorSchema },
        { status: 404, description: 'Dashboard not found', schema: reportsErrorSchema },
        { status: 409, description: 'The run-as user is not set or no longer available', schema: reportsErrorSchema },
      ],
    },
  },
}
