import { NextResponse } from 'next/server'
import { resolveReportsRequestAccess } from '../../../../lib/access'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { QueryEngine } from '@open-mercato/shared/lib/query/types'
import type { ParameterDef, ReportDefinition } from '@open-mercato/shared/modules/reports/dsl'
import { loadDataset } from '../../../../lib/datasets-registry'
import type { Dataset } from '@open-mercato/shared/modules/reports/dsl'
import { detectLocale, loadDictionary } from '@open-mercato/shared/lib/i18n/server'
import { createFallbackTranslator } from '@open-mercato/shared/lib/i18n/translate'
import {
  REPORT_FILE_FORMATS,
  isReportFileFormat,
  normalizeReportExportFormat,
  normalizeReportFileFormat,
  reportExportFilename,
  serializeReportResult,
  type ExportTranslate,
  type ReportExportFormat,
  type ReportFileFormat,
  type ReportSerializedExport,
} from '../../../../lib/export'
import { EXPORT_PAGE_SIZE, exportDetailsOption } from '../../../../lib/export-build'
import { dispatchExport, SYNC_EXPORT_MAX_BYTES } from '../../../../lib/export-dispatch'
import { executeReport } from '../../../../lib/execute'
import type { ReportsAccess } from '../../../../lib/access'
import type { AggregateDeps } from '../../../../lib/sql/aggregate'
import { isAggregateUserError } from '../../../../lib/sql/errors'
import { FieldAclDeniedError, redactHiddenDetailFields, validateDefinitionAgainstAcl } from '../../../../lib/field-redact'
import { runErrorResponse } from '../../../../lib/run-errors'
import { canRunReport, loadScopedReport, markArtifactExecuted } from '../../../../lib/report-access'
import { reportsTag, reportsErrorSchema } from '../../../openapi'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['reports.view', 'reports.export'] },
  POST: { requireAuth: true, requireFeatures: ['reports.view', 'reports.export'] },
}

const exportBodySchema = z.object({
  format: z.string().trim().min(1).max(20),
  params: z.record(z.string(), z.unknown()).optional(),
  /** `async` forces a background export even when the result is small. */
  mode: z.enum(['auto', 'async']).optional(),
  /** IANA timezone for "As of" and dates in the PDF. */
  timeZone: z.string().trim().max(64).optional(),
  /** Grouped reports with Details fields: export each group's Details rows under it. */
  details: z.boolean().optional(),
})

function isValidTimeZone(value: string | undefined): value is string {
  if (!value) return false
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value })
    return true
  } catch {
    return false
  }
}

/** Formats served only from the small sync path (no background writer exists for them). */
type SyncOnlyFormat = Exclude<ReportExportFormat, ReportFileFormat>
type RouteExportFormat = ReportFileFormat | SyncOnlyFormat

function normalizeRouteExportFormat(raw: unknown): RouteExportFormat | null {
  return normalizeReportFileFormat(raw) ?? normalizeReportExportFormat(raw)
}

function unsupportedFormatResponse(raw: string): NextResponse {
  return NextResponse.json(
    {
      error: {
        code: 'REPORT_EXPORT_FORMAT_UNSUPPORTED',
        message: `Format '${raw}' is not supported. Supported: ${[...REPORT_FILE_FORMATS, 'xml', 'markdown'].join(', ')}.`,
      },
    },
    { status: 400 },
  )
}

/**
 * Primary export route. Small CSV / XLSX / JSON / XML / Markdown results (one
 * page, at most 1 MB) return the file at once; larger CSV / XLSX / JSON
 * results, and every PDF, run in the `reports-export-build` worker: 202
 * `{ executionId, progressJobId }`, a `ProgressJob` in the top bar, and a
 * `reports.export_ready` notification linking to
 * `GET /api/reports/executions/:id/download`. XML and Markdown have no
 * background writer: above the sync size they answer 400
 * `REPORT_EXPORT_TOO_LARGE`.
 */
export async function POST(req: Request, ctx: { params?: { id?: string } }) {
  const reportId = ctx.params?.id
  if (!reportId || !z.string().uuid().safeParse(reportId).success) return reportNotFound()
  let raw: unknown = {}
  try {
    raw = await req.json()
  } catch {
    raw = {}
  }
  const parsed = exportBodySchema.safeParse(raw ?? {})
  if (!parsed.success) {
    return NextResponse.json({ error: { code: 'BAD_REQUEST', message: 'Invalid export body' } }, { status: 400 })
  }
  const format = normalizeRouteExportFormat(parsed.data.format)
  if (!format) return unsupportedFormatResponse(parsed.data.format)
  return exportReport(req, {
    reportId,
    format,
    params: parsed.data.params ?? {},
    mode: parsed.data.mode,
    timeZone: isValidTimeZone(parsed.data.timeZone) ? parsed.data.timeZone : 'UTC',
    details: parsed.data.details === true,
  })
}

function reportNotFound(): NextResponse {
  return NextResponse.json({ error: { code: 'REPORT_NOT_FOUND', message: 'Report not found' } }, { status: 404 })
}

/**
 * Shared by POST and the legacy GET: access checks, the bounded sync path,
 * then the background export. A request never reads more than one page of a
 * report, so it cannot hold the connection for minutes on a large report.
 */
async function exportReport(
  req: Request,
  input: { reportId: string; format: RouteExportFormat; params: Record<string, unknown>; mode?: 'auto' | 'async'; timeZone: string; details?: boolean },
): Promise<Response> {
  const { format, params, timeZone } = input
  const resolved = await resolveReportsRequestAccess(req)
  if (!resolved.ok) return resolved.response
  const { access, container, em } = resolved
  const report = await loadScopedReport(em, input.reportId, access)
  if (!report) return reportNotFound()
  if (!(await canRunReport(em, report, access))) {
    return NextResponse.json(
      { error: { code: 'REPORT_FOLDER_FORBIDDEN', message: 'You do not have access to this report' } },
      { status: 403 },
    )
  }
  const dataset = await loadDataset(report.datasetId, access.userFeatures, { em, access })
  if (!dataset) {
    return NextResponse.json(
      { error: { code: 'REPORT_DATASET_NOT_FOUND', message: `Dataset '${report.datasetId}' not found or not visible` } },
      { status: 404 },
    )
  }
  const definition = report.definitionJson as ReportDefinition
  const parameterDefs = (report.parametersJson as ParameterDef[] | undefined) ?? undefined
  const locale = await detectLocale()

  try {
    // Details fields the caller may not see are left out of the file, not refused.
    validateDefinitionAgainstAcl(redactHiddenDetailFields(definition, dataset, access.userFeatures), dataset, access.userFeatures)
    if (format !== 'pdf' && (input.mode !== 'async' || !isReportFileFormat(format))) {
      const small = await trySmallSyncExport({
        queryEngine: container.resolve('queryEngine') as QueryEngine,
        dataset,
        definition,
        parameterDefs,
        params,
        access,
        em,
        container,
        format,
        sheetName: report.name,
        translate: createFallbackTranslator(await loadDictionary(locale)),
        timeZone,
        details: input.details === true,
      })
      if (small) {
        await markArtifactExecuted(em, 'report', report.id, access)
        const filename = reportExportFilename(report.name || `report_${report.id.slice(0, 8)}`, format)
        return new NextResponse(typeof small.body === 'string' ? small.body : new Uint8Array(small.body), {
          status: 200,
          headers: {
            'content-type': small.contentType,
            'content-disposition': `attachment; filename="${filename}"`,
            'cache-control': 'no-store',
            'x-om-report-mode': 'sync',
          },
        })
      }
    }
  } catch (err) {
    if (err instanceof FieldAclDeniedError) {
      return NextResponse.json(
        {
          error: {
            code: err.code,
            message: 'You cannot export this report because it references fields you may not see',
            fields: err.fields,
          },
        },
        { status: 403 },
      )
    }
    const tooSlowForRequest = isAggregateUserError(err) && err.code === 'report_timeout'
    if (!tooSlowForRequest) {
      const userError = runErrorResponse(err)
      if (userError) return userError
      throw err
    }
  }

  if (!isReportFileFormat(format)) {
    return NextResponse.json(
      {
        error: {
          code: 'REPORT_EXPORT_TOO_LARGE',
          message: `The result is too large for a direct ${format} export. Export it as CSV, XLSX or JSON instead.`,
        },
      },
      { status: 400 },
    )
  }
  const dispatched = await dispatchExport({
    em,
    access,
    target: { kind: 'report', id: report.id, name: report.name },
    format,
    params,
    locale,
    timeZone,
    details: input.details === true && definition.type === 'grouped' && definition.fields.length > 0,
    container,
  })
  await markArtifactExecuted(em, 'report', report.id, access)
  return NextResponse.json({ mode: 'async', format, ...dispatched }, { status: 202 })
}

/**
 * The small sync path: a flat list that fits one page, or an aggregate of at
 * most one page of rows, serialized to at most `SYNC_EXPORT_MAX_BYTES`.
 * `null` means "too big — export in the background".
 */
async function trySmallSyncExport(input: {
  queryEngine: QueryEngine
  dataset: Dataset
  definition: ReportDefinition
  parameterDefs?: ParameterDef[]
  params: Record<string, unknown>
  access: ReportsAccess
  em: EntityManager
  container: AggregateDeps['container']
  format: Exclude<RouteExportFormat, 'pdf'>
  sheetName: string
  translate: ExportTranslate
  timeZone: string
  details?: boolean
}): Promise<ReportSerializedExport | null> {
  const result = await executeReport(input.queryEngine, {
    dataset: input.dataset,
    definition: input.definition,
    userFeatures: input.access.userFeatures,
    userId: input.access.userId,
    tenantId: input.access.tenantId,
    organizationId: input.access.organizationId,
    params: input.params,
    parameterDefs: input.parameterDefs,
    pageSize: EXPORT_PAGE_SIZE,
    resolveFkLabels: false,
    readAllPages: input.definition.type !== 'flat_list',
    aggregateDeps: { em: input.em, container: input.container },
    timezone: input.timeZone,
    ...exportDetailsOption(input.definition, input.details),
  })
  if (result.meta.nextCursor || result.meta.truncated || result.rows.length > EXPORT_PAGE_SIZE) return null
  const serialized = serializeReportResult(input.definition, result, input.format, {
    sheetName: input.sheetName,
    translate: input.translate,
    timeZone: input.timeZone,
  })
  const size = typeof serialized.body === 'string' ? Buffer.byteLength(serialized.body, 'utf8') : serialized.body.length
  return size <= SYNC_EXPORT_MAX_BYTES ? serialized : null
}


/**
 * Legacy export by link. Same contract as POST with the parameters taken from
 * the query string (every key but `format`): small results come back as the
 * file, larger CSV / XLSX / JSON results answer 202 and export in the
 * background. It used to read up to the in-memory cap in the request (minutes
 * on a large report, then a truncated file).
 */
export async function GET(req: Request, ctx: { params?: { id?: string } }) {
  const reportId = ctx.params?.id
  if (!reportId || !z.string().uuid().safeParse(reportId).success) return reportNotFound()
  const url = new URL(req.url)
  const rawFormat = url.searchParams.get('format')
  const format = rawFormat ? normalizeRouteExportFormat(rawFormat) : 'csv'
  if (!format) return unsupportedFormatResponse(rawFormat ?? '')
  if (format === 'pdf') return unsupportedFormatResponse('pdf')
  const params: Record<string, unknown> = {}
  for (const [key, value] of url.searchParams.entries()) {
    if (key === 'format') continue
    params[key] = value
  }
  return exportReport(req, { reportId, format, params, timeZone: 'UTC' })
}

export const openApi = {
  tag: reportsTag,
  summary: 'Export a report',
  methods: {
    POST: {
      summary: 'Export a report to CSV / XLSX / JSON / PDF / XML / Markdown',
      description:
        'Primary export route. Body `{ format: "csv" | "xlsx" | "json" | "pdf" | "xml" | "markdown", params?, mode?: "auto" | "async", timeZone?, details? }`. `details: true` (grouped reports with Details fields) exports each group followed by its Details rows (columns: group keys | Details fields | measures): XLSX merges the group-key cells down across the detail rows, CSV / XML / Markdown leave the group-key and measure cells of detail rows empty, JSON / XML add `rowType: "group" | "detail"`, PDF indents the detail rows; detail rows are capped at the export row limit and Details fields the caller may not see are left out. Small CSV / XLSX / JSON / XML / Markdown results (one page and at most 1 MB) return the file (200, `x-om-report-mode: sync`). Larger CSV / XLSX / JSON results, and every PDF, return 202 `{ mode: "async", executionId, progressJobId }`: the `reports-export-build` worker reads flat lists with keyset pages, writes the file with a streaming writer (CSV with BOM, DEFLATE XLSX split into sheets above 1 048 575 rows, NDJSON for flat-list JSON), stores it in attachments and notifies `reports.export_ready`. Download with `GET /api/reports/executions/:id/download`. XML and Markdown have no background writer: larger results answer 400 `REPORT_EXPORT_TOO_LARGE`.',
      tags: [reportsTag],
      responses: [
        { status: 200, description: 'Small export served synchronously (Content-Disposition: attachment)' },
        { status: 202, description: 'Background export accepted: `{ mode, format, executionId, progressJobId }`' },
      ],
      errors: [
        { status: 400, description: 'Invalid body, unsupported format, parameter error, or too large for XML / Markdown', schema: reportsErrorSchema },
        { status: 401, description: 'Auth required', schema: reportsErrorSchema },
        { status: 403, description: 'Field-ACL or folder ACL denied', schema: reportsErrorSchema },
        { status: 404, description: 'Report or dataset not found', schema: reportsErrorSchema },
      ],
    },
    GET: {
      summary: 'Export a report by link (legacy)',
      description:
        'Same contract as `POST` with the parameters in the query string (every key but `format`, default `csv`; `pdf` is POST only). Small results return the file (200); larger CSV / XLSX / JSON results return 202 `{ mode: "async", executionId, progressJobId }` and export in the background; larger XML / Markdown results answer 400 `REPORT_EXPORT_TOO_LARGE`. The request never reads more than one page of the report.',
      tags: [reportsTag],
      responses: [
        { status: 200, description: 'Small export served synchronously (Content-Disposition: attachment)' },
        { status: 202, description: 'Background export accepted: `{ mode, format, executionId, progressJobId }`' },
      ],
      errors: [
        { status: 400, description: 'Unsupported format, parameter error, or too large for XML / Markdown', schema: reportsErrorSchema },
        { status: 401, description: 'Auth required', schema: reportsErrorSchema },
        { status: 403, description: 'Field-ACL or folder ACL denied', schema: reportsErrorSchema },
        { status: 404, description: 'Report or dataset not found', schema: reportsErrorSchema },
      ],
    },
  },
}
