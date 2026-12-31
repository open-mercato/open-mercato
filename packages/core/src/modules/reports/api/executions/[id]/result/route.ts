import { NextResponse } from 'next/server'
import { z } from 'zod'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { ReportExecution } from '../../../../data/entities'
import { resolveReportsRequestAccess } from '../../../../lib/access'
import { isReportsAdmin } from '../../../../lib/folder-acl'
import { canRunReport, loadScopedReport } from '../../../../lib/report-access'
import { decodeOffsetCursor, encodeOffsetCursor } from '../../../../lib/result-paging'
import { reportsTag, reportsErrorSchema } from '../../../openapi'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['reports.view'] },
}

const querySchema = z.object({
  cursor: z.string().max(200).optional(),
  pageSize: z.coerce.number().int().min(1).max(100).default(100),
})

const resultResponseSchema = z.object({
  id: z.string().uuid(),
  reportId: z.string().uuid(),
  rows: z.array(z.record(z.string(), z.unknown())),
  total: z.number().int(),
  nextCursor: z.string().nullable(),
  meta: z.record(z.string(), z.unknown()),
})

/**
 * Paged result of a completed async execution (requester or `reports.admin`,
 * folder access re-checked). The first page also carries the stored meta
 * (columns, fk labels, as-of).
 */
export async function GET(req: Request, ctx: { params?: { id?: string } }) {
  const executionId = ctx.params?.id
  if (!executionId || !z.string().uuid().safeParse(executionId).success) {
    return NextResponse.json({ error: { code: 'BAD_REQUEST', message: 'execution id is required' } }, { status: 400 })
  }
  const url = new URL(req.url)
  const query = querySchema.safeParse({
    cursor: url.searchParams.get('cursor') ?? undefined,
    pageSize: url.searchParams.get('pageSize') ?? undefined,
  })
  if (!query.success) return NextResponse.json({ error: { code: 'BAD_REQUEST', message: 'Invalid paging' } }, { status: 400 })
  const resolved = await resolveReportsRequestAccess(req)
  if (!resolved.ok) return resolved.response
  const { access, em } = resolved
  const scope = { tenantId: access.tenantId, organizationId: access.organizationId }
  const execution = await findOneWithDecryption(em, ReportExecution, { id: executionId, ...scope } as Record<string, unknown>, {}, scope)
  if (!execution || (execution.requestedByUserId !== access.userId && !isReportsAdmin(access.userFeatures))) {
    return NextResponse.json({ error: { code: 'REPORT_EXECUTION_NOT_FOUND', message: 'Execution not found' } }, { status: 404 })
  }
  if (!execution.reportId) {
    return NextResponse.json({ error: { code: 'REPORT_EXECUTION_NOT_FOUND', message: 'Execution not found' } }, { status: 404 })
  }
  const report = await loadScopedReport(em, execution.reportId, scope)
  if (!report || !(await canRunReport(em, report, access))) {
    return NextResponse.json({ error: { code: 'REPORT_FOLDER_FORBIDDEN', message: 'You do not have access to this report' } }, { status: 403 })
  }
  if (execution.status !== 'completed' || !Array.isArray(execution.resultJson)) {
    return NextResponse.json({ error: { code: 'REPORT_EXECUTION_NOT_READY', message: 'Execution has no result yet', status: execution.status } }, { status: 409 })
  }
  const all = execution.resultJson
  const offset = decodeOffsetCursor(query.data.cursor)
  const rows = all.slice(offset, offset + query.data.pageSize)
  const next = offset + rows.length
  const meta = { ...((execution.resultMetaJson ?? {}) as Record<string, unknown>) }
  delete meta.definition
  return NextResponse.json({
    id: execution.id,
    reportId: execution.reportId,
    rows,
    total: all.length,
    nextCursor: next < all.length ? encodeOffsetCursor(next) : null,
    meta: { ...meta, asOf: execution.asOf?.toISOString() ?? execution.completedAt?.toISOString() ?? null },
  })
}

export const openApi = {
  tag: reportsTag,
  summary: 'Paged async execution result',
  methods: {
    GET: {
      summary: 'Read a completed async execution page by page',
      tags: [reportsTag],
      responses: [{ status: 200, description: 'One page of result rows', schema: resultResponseSchema }],
      errors: [
        { status: 400, description: 'Invalid execution id or paging', schema: reportsErrorSchema },
        { status: 403, description: 'Folder access revoked', schema: reportsErrorSchema },
        { status: 404, description: 'Execution not found or not owned by the caller', schema: reportsErrorSchema },
        { status: 409, description: 'Execution not completed', schema: reportsErrorSchema },
      ],
    },
  },
}
