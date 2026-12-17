import { NextResponse } from 'next/server'
import { z } from 'zod'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveReportsRequestAccess } from '../../../../lib/access'
import { ReportMaterialization } from '../../../../data/entities'
import { reportMaterializationUpdateSchema } from '../../../../data/validators'
import { canRunReport, loadScopedReport } from '../../../../lib/report-access'
import { loadDataset } from '../../../../lib/datasets-registry'
import { parseMaterializationPolicy } from '../../../../lib/materialize'
import { runGuardedReportsCommand } from '../../../../lib/mutation'
import { visibilityFingerprint } from '../../../../lib/visibility'
import { reportsTag, reportsErrorSchema } from '../../../openapi'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['reports.view'] },
  PUT: { requireAuth: true, requireFeatures: ['reports.materialize'] },
}

const policySchema = reportMaterializationUpdateSchema.shape.policy

const materializationStateSchema = z.object({
  reportId: z.string().uuid(),
  policy: policySchema,
  cacheTtlSeconds: z.number().int().nullable(),
  entries: z.array(
    z.object({
      id: z.string().uuid(),
      params: z.record(z.string(), z.unknown()),
      status: z.enum(['fresh', 'stale', 'refreshing', 'failed']),
      asOf: z.string().nullable(),
      nextRefreshAt: z.string(),
      lastError: z.string().nullable(),
      rowCount: z.number().int().nullable(),
      /** The viewer's visibility matches this entry (it is served to them). */
      servesViewer: z.boolean(),
    }),
  ),
})

function badId() {
  return NextResponse.json({ error: { code: 'BAD_REQUEST', message: 'report id is required' } }, { status: 400 })
}

/** Materialisation settings and per-parameter-set state (status, as-of, next refresh). */
export async function GET(req: Request, ctx: { params?: { id?: string } }) {
  const reportId = ctx.params?.id
  if (!reportId || !z.string().uuid().safeParse(reportId).success) return badId()
  const resolved = await resolveReportsRequestAccess(req)
  if (!resolved.ok) return resolved.response
  const { access, em } = resolved
  const report = await loadScopedReport(em, reportId, access)
  if (!report || !(await canRunReport(em, report, access))) {
    return NextResponse.json({ error: { code: 'REPORT_NOT_FOUND', message: 'Report not found' } }, { status: 404 })
  }
  const dataset = await loadDataset(report.datasetId, access.userFeatures, { em, access })
  const viewerFingerprint = dataset ? visibilityFingerprint({ dataset, userFeatures: access.userFeatures, userId: access.userId }) : null
  // `last_error` is encrypted at rest (reports encryption map): read decrypted.
  const rows = await findWithDecryption(
    em,
    ReportMaterialization,
    { tenantId: access.tenantId, organizationId: access.organizationId, reportId: report.id, deletedAt: null } as Record<string, unknown>,
    {
      orderBy: { createdAt: 'ASC' },
      fields: ['id', 'paramsJson', 'status', 'asOf', 'nextRefreshAt', 'lastError', 'rowCount', 'visibilityFingerprint'] as never,
    },
    { tenantId: access.tenantId, organizationId: access.organizationId },
  )
  return NextResponse.json({
    reportId: report.id,
    policy: parseMaterializationPolicy(report.materializationJson),
    cacheTtlSeconds: report.cacheTtlSeconds ?? null,
    entries: rows.map((row) => ({
      id: row.id,
      params: row.paramsJson ?? {},
      status: row.status,
      asOf: row.asOf?.toISOString() ?? null,
      nextRefreshAt: row.nextRefreshAt.toISOString(),
      lastError: row.lastError ? row.lastError.slice(0, 200) : null,
      rowCount: row.rowCount ?? null,
      servesViewer: viewerFingerprint !== null && row.visibilityFingerprint === viewerFingerprint,
    })),
  })
}

/** Set (or clear with `policy: null`) the materialisation policy; rows rebuild in the background. */
export async function PUT(req: Request, ctx: { params?: { id?: string } }) {
  const reportId = ctx.params?.id
  if (!reportId || !z.string().uuid().safeParse(reportId).success) return badId()
  const resolved = await resolveReportsRequestAccess(req)
  if (!resolved.ok) return resolved.response
  let body: unknown = {}
  try {
    body = await req.json()
  } catch {
    body = {}
  }
  const parsed = reportMaterializationUpdateSchema.safeParse({ ...(body && typeof body === 'object' ? body : {}), id: reportId })
  if (!parsed.success) {
    return NextResponse.json(
      {
        error: {
          code: 'BAD_REQUEST',
          message: 'Invalid materialisation policy',
          issues: parsed.error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })),
        },
      },
      { status: 400 },
    )
  }
  const outcome = await runGuardedReportsCommand<typeof parsed.data, { reportId: string; materializationIds: string[] }>({
    req,
    auth: resolved.auth,
    access: resolved.access,
    container: resolved.container,
    commandId: 'reports.report.materialization.update',
    resourceKind: 'reports.report',
    resourceId: reportId,
    operation: 'update',
    payload: parsed.data,
  })
  if (!outcome.ok) return outcome.response
  return NextResponse.json({ ok: true, reportId, materializationIds: outcome.result.materializationIds })
}

export const openApi = {
  tag: reportsTag,
  summary: 'Report materialisation',
  methods: {
    GET: {
      summary: 'Materialisation settings and state',
      tags: [reportsTag],
      responses: [{ status: 200, description: 'Policy, cache TTL and one entry per precomputed parameter set', schema: materializationStateSchema }],
      errors: [{ status: 404, description: 'Report not found or not visible', schema: reportsErrorSchema }],
    },
    PUT: {
      summary: 'Set the materialisation policy',
      description:
        'Requires `reports.materialize` and edit permission on the report. `refreshPolicy: "interval"` (15 min – 24 h) or `"on_change"` (debounced data-change events, at most every 5 min). `parameterSets` lists up to 20 parameter combinations to precompute (default parameters when empty). Results are computed for the caller\'s visibility; viewers with a different visibility fall back to a live run. Aggregated reports only; at most `OM_REPORTS_MATERIALIZE_MAX_PER_TENANT` (100) per tenant.',
      tags: [reportsTag],
      requestBody: { contentType: 'application/json', schema: z.object({ policy: policySchema }) },
      responses: [{ status: 200, description: 'Policy stored; refresh enqueued' }],
      errors: [
        { status: 400, description: 'Invalid policy', schema: reportsErrorSchema },
        { status: 403, description: 'No edit permission or missing `reports.materialize`', schema: reportsErrorSchema },
        { status: 404, description: 'Report not found', schema: reportsErrorSchema },
        { status: 422, description: '`materialization_limit` or `materialization_unsupported` (flat list)', schema: reportsErrorSchema },
      ],
    },
  },
}
