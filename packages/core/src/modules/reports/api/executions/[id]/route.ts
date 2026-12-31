import { NextResponse } from 'next/server'
import { z } from 'zod'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { ReportExecution } from '../../../data/entities'
import { resolveReportsRequestAccess } from '../../../lib/access'
import { isReportsAdmin } from '../../../lib/folder-acl'
import { reportsTag, reportsErrorSchema } from '../../openapi'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['reports.view'] },
}

const executionStatusSchema = z.object({
  id: z.string().uuid(),
  reportId: z.string().uuid().nullable(),
  dashboardId: z.string().uuid().nullable().optional(),
  format: z.string().nullable().optional(),
  downloadUrl: z.string().nullable().optional(),
  status: z.enum(['pending', 'running', 'completed', 'failed', 'cancelled']),
  tier: z.enum(['interactive', 'run', 'async']).nullable(),
  progressJobId: z.string().uuid().nullable(),
  cancelRequested: z.boolean(),
  asOf: z.string().nullable(),
  rowCount: z.number().nullable(),
  startedAt: z.string().nullable(),
  completedAt: z.string().nullable(),
  error: z.string().nullable(),
  rows: z.array(z.record(z.string(), z.unknown())).optional(),
})

const STATUS_FIELDS = [
  'id', 'tenantId', 'organizationId', 'reportId', 'requestedByUserId', 'status', 'tier', 'progressJobId',
  'cancelRequestedAt', 'asOf', 'rowCount', 'startedAt', 'completedAt', 'errorText', 'dashboardId', 'format', 'resultAttachmentId',
] as const

/**
 * Status of an async execution. Visible to its requester (or reports.admin).
 * Never loads or decrypts the stored result; read it page by page from
 * `GET /api/reports/executions/:id/result`. `?include=rows` is deprecated
 * (kept for one minor version) and still inlines the rows.
 */
export async function GET(req: Request, ctx: { params?: { id?: string } }) {
  const executionId = ctx.params?.id
  if (!executionId || !z.string().uuid().safeParse(executionId).success) {
    return NextResponse.json({ error: { code: 'BAD_REQUEST', message: 'execution id is required' } }, { status: 400 })
  }
  const resolved = await resolveReportsRequestAccess(req)
  if (!resolved.ok) return resolved.response
  const { access, em } = resolved
  const includeRows = new URL(req.url).searchParams.get('include') === 'rows'
  const execution = await findOneWithDecryption(
    em,
    ReportExecution,
    { id: executionId, tenantId: access.tenantId, organizationId: access.organizationId } as Record<string, unknown>,
    includeRows ? {} : ({ fields: [...STATUS_FIELDS] } as Record<string, unknown>),
    { tenantId: access.tenantId, organizationId: access.organizationId },
  )
  if (!execution || (execution.requestedByUserId !== access.userId && !isReportsAdmin(access.userFeatures))) {
    return NextResponse.json({ error: { code: 'REPORT_EXECUTION_NOT_FOUND', message: 'Execution not found' } }, { status: 404 })
  }
  const rows =
    includeRows && execution.status === 'completed' && Array.isArray(execution.resultJson)
      ? execution.resultJson
      : undefined
  return NextResponse.json({
    ...(rows ? { rows } : {}),
    id: execution.id,
    reportId: execution.reportId ?? null,
    dashboardId: execution.dashboardId ?? null,
    format: execution.format ?? null,
    downloadUrl:
      execution.status === 'completed' && execution.resultAttachmentId ? `/api/reports/executions/${execution.id}/download` : null,
    status: execution.status,
    tier: execution.tier ?? null,
    progressJobId: execution.progressJobId ?? null,
    cancelRequested: Boolean(execution.cancelRequestedAt),
    asOf: execution.asOf?.toISOString() ?? null,
    rowCount: execution.rowCount ?? null,
    startedAt: execution.startedAt?.toISOString() ?? null,
    completedAt: execution.completedAt?.toISOString() ?? null,
    error: execution.errorText ?? null,
  })
}

export const openApi = {
  tag: reportsTag,
  summary: 'Async report execution status',
  methods: {
    GET: {
      summary: 'Get an async execution status',
      tags: [reportsTag],
      responses: [{ status: 200, description: 'Execution status', schema: executionStatusSchema }],
      errors: [
        { status: 400, description: 'Invalid execution id', schema: reportsErrorSchema },
        { status: 404, description: 'Execution not found or not owned by the caller', schema: reportsErrorSchema },
      ],
    },
  },
}
