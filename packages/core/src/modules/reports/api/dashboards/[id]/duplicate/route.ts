import { NextResponse } from 'next/server'
import { z } from 'zod'
import { resolveReportsRequestAccess } from '../../../../lib/access'
import { dashboardDuplicateBodySchema, dashboardDuplicateSchema } from '../../../../data/validators'
import { runGuardedReportsCommand } from '../../../../lib/mutation'
import { reportsTag, reportsErrorSchema } from '../../../openapi'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['reports.author'] },
}

const duplicateResultSchema = z.object({ id: z.string().uuid() })

function badRequest(message: string, issues?: Array<{ path: string; message: string }>) {
  return NextResponse.json({ error: { code: 'BAD_REQUEST', message, ...(issues ? { issues } : {}) } }, { status: 400 })
}

/** Copy a dashboard (layout, tiles, parameters, filters, auto-refresh) into a folder the caller can edit. */
export async function POST(req: Request, ctx: { params?: { id?: string } }) {
  const dashboardId = ctx.params?.id
  if (!dashboardId || !z.string().uuid().safeParse(dashboardId).success) return badRequest('dashboard id is required')
  const resolved = await resolveReportsRequestAccess(req)
  if (!resolved.ok) return resolved.response
  let body: unknown = {}
  try {
    body = await req.json()
  } catch {
    body = {}
  }
  const parsed = dashboardDuplicateSchema.safeParse({ ...(body && typeof body === 'object' ? body : {}), id: dashboardId })
  if (!parsed.success) {
    return badRequest('Invalid duplicate request', parsed.error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })))
  }
  const outcome = await runGuardedReportsCommand<typeof parsed.data, { dashboardId: string }>({
    req,
    auth: resolved.auth,
    access: resolved.access,
    container: resolved.container,
    commandId: 'reports.dashboard.duplicate',
    resourceKind: 'reports.dashboard',
    resourceId: dashboardId,
    operation: 'create',
    payload: parsed.data,
  })
  if (!outcome.ok) return outcome.response
  return NextResponse.json({ id: outcome.result.dashboardId }, { status: 201 })
}

export const openApi = {
  tag: reportsTag,
  summary: 'Duplicate a dashboard',
  methods: {
    POST: {
      summary: 'Duplicate a dashboard',
      description:
        'Creates a copy owned by the caller in `folderId` (a folder the caller can edit): layout and tiles, parameters, filters and auto-refresh. The copy runs as each viewer (run-as / view-as are not copied); embeds and shares are not copied. Tiles are re-checked as on create, so every tile report must be viewable by the caller. Undo deletes the copy.',
      tags: [reportsTag],
      requestBody: { contentType: 'application/json', schema: dashboardDuplicateBodySchema },
      responses: [{ status: 201, description: 'Copy created', schema: duplicateResultSchema }],
      errors: [
        { status: 400, description: 'Invalid body', schema: reportsErrorSchema },
        { status: 403, description: 'Missing `reports.author`, source dashboard or a tile report not viewable, or folder not editable', schema: reportsErrorSchema },
        { status: 404, description: 'Dashboard or folder not found', schema: reportsErrorSchema },
      ],
    },
  },
}
