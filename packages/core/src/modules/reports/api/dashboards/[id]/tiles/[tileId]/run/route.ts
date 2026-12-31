import { NextResponse } from 'next/server'
import { resolveReportsRequestAccess } from '../../../../../../lib/access'
import { dashboardTileRunSchema } from '../../../../../../data/validators'
import { markArtifactExecuted } from '../../../../../../lib/report-access'
import { prepareDashboardRun } from '../../../../../../lib/dashboard-request'
import { runDashboardTile } from '../../../../../../lib/dashboard-tile-run'
import { reportsTag, reportsErrorSchema } from '../../../../../openapi'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['reports.view'] },
}

export async function POST(req: Request, ctx: { params?: { id?: string; tileId?: string } }) {
  const dashboardId = ctx.params?.id
  const tileId = ctx.params?.tileId
  if (!dashboardId || !tileId) {
    return NextResponse.json({ error: { code: 'BAD_REQUEST', message: 'dashboard id and tile id are required' } }, { status: 400 })
  }
  const resolved = await resolveReportsRequestAccess(req)
  if (!resolved.ok) return resolved.response

  let body: unknown = {}
  try {
    if (req.headers.get('content-length') !== '0') body = await req.json()
  } catch {
    body = {}
  }
  const parsedBody = dashboardTileRunSchema.safeParse(body ?? {})
  if (!parsedBody.success) {
    return NextResponse.json({ error: { code: 'BAD_REQUEST', message: 'Invalid tile run body' } }, { status: 400 })
  }

  const prepared = await prepareDashboardRun(resolved, dashboardId, parsedBody.data, req.signal)
  if (prepared instanceof Response) return prepared
  const tile = prepared.layout.tiles.find((candidate) => candidate.id === tileId)
  if (!tile) {
    return NextResponse.json({ error: { code: 'DASHBOARD_TILE_NOT_FOUND', message: 'Tile not found' } }, { status: 404 })
  }
  const result = await runDashboardTile(tile, prepared.context)
  if (result.status === 'ok') await markArtifactExecuted(resolved.em, 'dashboard', prepared.dashboard.id, resolved.access)
  const payload = { ...result, runAs: { kind: prepared.identity.kind, userId: prepared.identity.userId } }
  // Busy is transient: 429 + Retry-After lets the tile queue back off and retry.
  if (result.error?.code === 'reports_busy') {
    const retryAfter = Math.max(1, Math.ceil(result.error.retryAfterSeconds ?? 1))
    return NextResponse.json(payload, { status: 429, headers: { 'Retry-After': String(retryAfter) } })
  }
  return NextResponse.json(payload)
}

export const openApi = {
  tag: reportsTag,
  summary: 'Run one dashboard tile',
  methods: {
    POST: {
      summary: 'Execute one dashboard tile (progressive dashboard loading)',
      description:
        'Runs one tile in the requested tier (`interactive` on first paint, `run` on refresh) with the dashboard parameters and filter selections (`filters`: `filterId -> value`, appended as AND conditions to mapped tiles). Returns `status` (`ok`, `too_heavy`, `forbidden`, `error`), rows/meta, `asOf`, `materialized`, the applied/ignored filter ids and, per kind, `metric` (value, target, tone, comparison delta), `gauge` or `recordList`. Tiles run as the viewer or as the dashboard run-as user; `viewAsUserId` switches the running user when the dashboard allows view-as and the caller holds `reports.dashboard.view_as` (self or a user below them in the organization tree). Field ACL is the intersection of the running user and the viewer. `timeZone` (IANA, default UTC) is the report timezone of the tile.',
      tags: [reportsTag],
      responses: [{ status: 200, description: 'Tile result' }],
      errors: [
        { status: 400, description: 'Invalid body', schema: reportsErrorSchema },
        { status: 401, description: 'Auth required', schema: reportsErrorSchema },
        { status: 403, description: 'Folder ACL denied or `view_as_forbidden`', schema: reportsErrorSchema },
        { status: 404, description: 'Dashboard or tile not found', schema: reportsErrorSchema },
        { status: 409, description: 'The run-as user is no longer available', schema: reportsErrorSchema },
        { status: 429, description: '`reports_busy`: tenant or user concurrency limit; retry after `Retry-After` seconds', schema: reportsErrorSchema },
      ],
    },
  },
}
