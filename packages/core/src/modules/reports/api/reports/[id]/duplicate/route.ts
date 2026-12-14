import { NextResponse } from 'next/server'
import { z } from 'zod'
import { resolveReportsRequestAccess } from '../../../../lib/access'
import { reportDuplicateBodySchema, reportDuplicateSchema } from '../../../../data/validators'
import { runGuardedReportsCommand } from '../../../../lib/mutation'
import { reportsTag, reportsErrorSchema } from '../../../openapi'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['reports.author'] },
}

const duplicateResultSchema = z.object({ id: z.string().uuid() })

function badRequest(message: string, issues?: Array<{ path: string; message: string }>) {
  return NextResponse.json({ error: { code: 'BAD_REQUEST', message, ...(issues ? { issues } : {}) } }, { status: 400 })
}

/** Copy a report into a folder the caller can edit ("Save as…" sends the unsaved draft). */
export async function POST(req: Request, ctx: { params?: { id?: string } }) {
  const reportId = ctx.params?.id
  if (!reportId || !z.string().uuid().safeParse(reportId).success) return badRequest('report id is required')
  const resolved = await resolveReportsRequestAccess(req)
  if (!resolved.ok) return resolved.response
  let body: unknown = {}
  try {
    body = await req.json()
  } catch {
    body = {}
  }
  const parsed = reportDuplicateSchema.safeParse({ ...(body && typeof body === 'object' ? body : {}), id: reportId })
  if (!parsed.success) {
    return badRequest('Invalid duplicate request', parsed.error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })))
  }
  const outcome = await runGuardedReportsCommand<typeof parsed.data, { reportId: string }>({
    req,
    auth: resolved.auth,
    access: resolved.access,
    container: resolved.container,
    commandId: 'reports.report.duplicate',
    resourceKind: 'reports.report',
    resourceId: reportId,
    operation: 'create',
    payload: parsed.data,
  })
  if (!outcome.ok) return outcome.response
  return NextResponse.json({ id: outcome.result.reportId }, { status: 201 })
}

export const openApi = {
  tag: reportsTag,
  summary: 'Duplicate a report',
  methods: {
    POST: {
      summary: 'Duplicate a report',
      description:
        'Creates a copy owned by the caller in `folderId` (a folder the caller can edit): description, dataset, definition (column formats included) and parameters. Optional `definition` / `parameters` replace the source\'s and are validated like a create ("Save as…" with unsaved changes). Schedules, snapshots, embeds, materialization and shares are not copied. Undo deletes the copy.',
      tags: [reportsTag],
      requestBody: { contentType: 'application/json', schema: reportDuplicateBodySchema },
      responses: [{ status: 201, description: 'Copy created', schema: duplicateResultSchema }],
      errors: [
        { status: 400, description: 'Invalid body or definition', schema: reportsErrorSchema },
        { status: 403, description: 'Missing `reports.author`, source report not viewable or folder not editable', schema: reportsErrorSchema },
        { status: 404, description: 'Report or folder not found', schema: reportsErrorSchema },
      ],
    },
  },
}
