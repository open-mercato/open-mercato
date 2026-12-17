import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { ParameterDef, ReportDefinition } from '@open-mercato/shared/modules/reports/dsl'
import { resolveReportsRequestAccess } from '../../../../lib/access'
import { reportCountSchema } from '../../../../data/validators'
import { loadDataset } from '../../../../lib/datasets-registry'
import { countFlatList } from '../../../../lib/execute'
import { FieldAclDeniedError } from '../../../../lib/field-redact'
import { canRunReport, loadScopedReport } from '../../../../lib/report-access'
import { runErrorResponse } from '../../../../lib/run-errors'
import { acquireReportSlot } from '../../../../lib/concurrency'
import { tierTimeoutMs } from '../../../../lib/tiers'
import { reportsTag, reportsErrorSchema } from '../../../openapi'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['reports.view'] },
}

const countResponseSchema = z.object({ total: z.number().int(), exact: z.literal(true), durationMs: z.number() })

/** "Count all" for a flat list whose page total is a floor (`OM_LIST_COUNT_CAP`). Runs in the `run` tier. */
export async function POST(req: Request, ctx: { params?: { id?: string } }) {
  const reportId = ctx.params?.id
  if (!reportId || !z.string().uuid().safeParse(reportId).success) {
    return NextResponse.json({ error: { code: 'BAD_REQUEST', message: 'report id is required' } }, { status: 400 })
  }
  const resolved = await resolveReportsRequestAccess(req)
  if (!resolved.ok) return resolved.response
  const { access, container, em } = resolved
  let body: unknown = {}
  try {
    if (req.headers.get('content-length') !== '0') body = await req.json()
  } catch {
    body = {}
  }
  const parsed = reportCountSchema.safeParse(body ?? {})
  if (!parsed.success) return NextResponse.json({ error: { code: 'BAD_REQUEST', message: 'Invalid count body' } }, { status: 400 })

  const report = await loadScopedReport(em, reportId, access)
  if (!report) return NextResponse.json({ error: { code: 'REPORT_NOT_FOUND', message: 'Report not found' } }, { status: 404 })
  if (!(await canRunReport(em, report, access))) {
    return NextResponse.json({ error: { code: 'REPORT_FOLDER_FORBIDDEN', message: 'You do not have access to this report' } }, { status: 403 })
  }
  const definition = report.definitionJson as ReportDefinition
  if (definition.type !== 'flat_list') {
    return NextResponse.json({ error: { code: 'REPORT_NOT_FLAT_LIST', message: 'Count all applies to flat lists only' } }, { status: 400 })
  }
  const dataset = await loadDataset(report.datasetId, access.userFeatures, { em, access })
  if (!dataset) {
    return NextResponse.json({ error: { code: 'REPORT_DATASET_NOT_FOUND', message: 'Dataset not found or not visible' } }, { status: 404 })
  }
  try {
    const release = await acquireReportSlot({ tier: 'run', tenantId: access.tenantId, userId: access.userId, signal: req.signal })
    try {
      const out = await countFlatList({
        dataset,
        definition,
        userFeatures: access.userFeatures,
        userId: access.userId,
        tenantId: access.tenantId,
        organizationId: access.organizationId,
        params: parsed.data.params ?? {},
        parameterDefs: (report.parametersJson as ParameterDef[] | undefined) ?? undefined,
        aggregateDeps: { em, container },
        timeoutMs: tierTimeoutMs('run'),
        signal: req.signal,
      })
      return NextResponse.json({ total: out.total, exact: true, durationMs: out.durationMs })
    } finally {
      release()
    }
  } catch (err) {
    if (err instanceof FieldAclDeniedError) {
      return NextResponse.json({ error: { code: err.code, message: 'Count blocked by field ACL', fields: err.fields } }, { status: 403 })
    }
    const userError = runErrorResponse(err)
    if (userError) return userError
    throw err
  }
}

export const openApi = {
  tag: reportsTag,
  summary: 'Exact count of a flat-list report',
  methods: {
    POST: {
      summary: 'Count all rows of a flat list (run tier)',
      description: 'One SQL `count(*)` with the report filters, tenant/organization scope and row-level RBAC. Used by "Count all" when the list total is capped (`meta.totalIsFloor`). Bounded by `OM_REPORTS_RUN_TIMEOUT_MS`.',
      tags: [reportsTag],
      requestBody: { contentType: 'application/json', schema: reportCountSchema },
      responses: [{ status: 200, description: 'Exact total', schema: countResponseSchema }],
      errors: [
        { status: 400, description: 'Not a flat list, invalid body or parameter error', schema: reportsErrorSchema },
        { status: 403, description: 'Folder or field ACL denied', schema: reportsErrorSchema },
        { status: 404, description: 'Report or dataset not found', schema: reportsErrorSchema },
        { status: 422, description: '`dataset_not_aggregatable`: the dataset cannot be counted in SQL', schema: reportsErrorSchema },
        { status: 429, description: '`reports_busy`', schema: reportsErrorSchema },
        { status: 504, description: '`report_timeout`', schema: reportsErrorSchema },
      ],
    },
  },
}
