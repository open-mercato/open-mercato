import { NextResponse } from 'next/server'
import { resolveReportsRequestAccess } from '../../../../lib/access'
import { dashboardRunSchema } from '../../../../data/validators'
import { markArtifactExecuted } from '../../../../lib/report-access'
import { mapWithConcurrency } from '../../../../lib/dashboard-params'
import { prepareDashboardRun } from '../../../../lib/dashboard-request'
import { runDashboardTile } from '../../../../lib/dashboard-tile-run'
import { reportsTag, reportsErrorSchema } from '../../../openapi'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['reports.view'] },
}

/** All-tiles fan-out (embeds, exports): at most this many tiles in flight per request. */
const TILE_CONCURRENCY = 4

export async function POST(req: Request, ctx: { params?: { id?: string } }) {
  const dashboardId = ctx.params?.id
  if (!dashboardId) {
    return NextResponse.json({ error: { code: 'BAD_REQUEST', message: 'dashboard id is required' } }, { status: 400 })
  }
  const resolved = await resolveReportsRequestAccess(req)
  if (!resolved.ok) return resolved.response

  let body: unknown = {}
  try {
    if (req.headers.get('content-length') !== '0') body = await req.json()
  } catch {
    body = {}
  }
  const parsedBody = dashboardRunSchema.safeParse(body ?? {})
  if (!parsedBody.success) {
    return NextResponse.json({ error: { code: 'BAD_REQUEST', message: 'Invalid run body' } }, { status: 400 })
  }

  const prepared = await prepareDashboardRun(resolved, dashboardId, parsedBody.data, req.signal)
  if (prepared instanceof Response) return prepared
  const results = await mapWithConcurrency(prepared.layout.tiles, TILE_CONCURRENCY, (tile) => runDashboardTile(tile, prepared.context))
  await markArtifactExecuted(resolved.em, 'dashboard', prepared.dashboard.id, resolved.access)

  return NextResponse.json({
    mode: 'sync',
    executionId: prepared.dashboard.id,
    runAs: { kind: prepared.identity.kind, userId: prepared.identity.userId },
    tiles: results,
  })
}

export const openApi = {
  tag: reportsTag,
  summary: 'Run a dashboard',
  methods: {
    POST: {
      summary: 'Execute every tile of a dashboard (embeds and exports)',
      description:
        'Runs every tile with at most 4 in flight and returns one entry per tile (`status`: `ok`, `too_heavy`, `forbidden`, `error`). The dashboard page loads tiles progressively through `POST /api/reports/dashboards/:id/tiles/:tileId/run` instead. Body `{ params?, filters?, viewAsUserId?, embedId?, tier?, refresh?, timeZone? }`: `filters` is the filter-bar selection keyed by filter id (appended as AND conditions to mapped tiles, the same shape as the per-tile run); `viewAsUserId` switches the running user when the dashboard allows view-as and the caller holds `reports.dashboard.view_as` (self or a user below them in the organization tree). Tiles run as the viewer, or as the dashboard\'s run-as user (`runAs`), with field ACL intersected with the viewer\'s. A materialised result is served first (`materialized`, `asOf`); `refresh: true` bypasses cache and materialisations.',
      tags: [reportsTag],
      requestBody: { contentType: 'application/json', schema: dashboardRunSchema },
      responses: [{ status: 200, description: 'Per-tile execution payload' }],
      errors: [
        { status: 400, description: 'Invalid body', schema: reportsErrorSchema },
        { status: 401, description: 'Auth required', schema: reportsErrorSchema },
        { status: 403, description: 'Folder ACL denied or `view_as_forbidden`', schema: reportsErrorSchema },
        { status: 404, description: 'Dashboard not found', schema: reportsErrorSchema },
        { status: 409, description: 'The run-as user is no longer available', schema: reportsErrorSchema },
      ],
    },
  },
}
