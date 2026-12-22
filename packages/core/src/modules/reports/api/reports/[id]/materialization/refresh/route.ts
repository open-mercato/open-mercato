import { NextResponse } from 'next/server'
import { z } from 'zod'
import { resolveReportsRequestAccess } from '../../../../../lib/access'
import { canRunReport, loadScopedReport } from '../../../../../lib/report-access'
import { parseMaterializationPolicy } from '../../../../../lib/materialize'
import { getMaterializeRefreshQueue } from '../../../../../lib/queues'
import { reportsTag, reportsErrorSchema } from '../../../../openapi'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['reports.materialize'] },
}

/**
 * Enqueue a refresh of every materialisation of the report
 * (`reports.materialize` + folder access). It never writes domain state, only
 * schedules the `async`-tier recompute; viewers refresh their own view with
 * `POST /run { refresh: true }` (live run).
 */
export async function POST(req: Request, ctx: { params?: { id?: string } }) {
  const reportId = ctx.params?.id
  if (!reportId || !z.string().uuid().safeParse(reportId).success) {
    return NextResponse.json({ error: { code: 'BAD_REQUEST', message: 'report id is required' } }, { status: 400 })
  }
  const resolved = await resolveReportsRequestAccess(req)
  if (!resolved.ok) return resolved.response
  const { access, em } = resolved
  const report = await loadScopedReport(em, reportId, access)
  if (!report || !(await canRunReport(em, report, access))) {
    return NextResponse.json({ error: { code: 'REPORT_NOT_FOUND', message: 'Report not found' } }, { status: 404 })
  }
  if (!parseMaterializationPolicy(report.materializationJson)) {
    return NextResponse.json({ error: { code: 'REPORT_NOT_MATERIALIZED', message: 'Report is not materialised' } }, { status: 409 })
  }
  await getMaterializeRefreshQueue().enqueue({ tenantId: access.tenantId, organizationId: access.organizationId, reportId: report.id })
  return NextResponse.json({ ok: true, enqueued: true }, { status: 202 })
}

export const openApi = {
  tag: reportsTag,
  summary: 'Refresh a materialised report',
  methods: {
    POST: {
      summary: 'Enqueue a refresh of the report materialisations',
      tags: [reportsTag],
      responses: [{ status: 202, description: 'Refresh enqueued' }],
      errors: [
        { status: 404, description: 'Report not found', schema: reportsErrorSchema },
        { status: 409, description: 'Report is not materialised', schema: reportsErrorSchema },
      ],
    },
  },
}
