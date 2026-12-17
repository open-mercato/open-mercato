import { Readable } from 'stream'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { ReportDefinition, ReportColumnDescriptor } from '@open-mercato/shared/modules/reports/dsl'
import { ReportExecution } from '../../../../data/entities'
import { resolveReportsRequestAccess } from '../../../../lib/access'
import { loadDataset } from '../../../../lib/datasets-registry'
import type { ExecutionResult } from '../../../../lib/execute'
import {
  REPORT_EXPORT_FORMATS,
  normalizeReportExportFormat,
  reportExportFilename,
  serializeReportResult,
} from '../../../../lib/export'
import { FieldAclDeniedError, redactHiddenDetailFields, validateDefinitionAgainstAcl } from '../../../../lib/field-redact'
import { canRunReport, loadScopedReport } from '../../../../lib/report-access'
import { canDownloadExecutionFile, isExecutionFileOwner } from '../../../../lib/export-access'
import { readExportFile } from '../../../../lib/export-storage'
import { reportsTag, reportsErrorSchema } from '../../../openapi'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['reports.view', 'reports.export'] },
}

function notFound() {
  return NextResponse.json({ error: { code: 'REPORT_EXECUTION_NOT_FOUND', message: 'Execution not found' } }, { status: 404 })
}

function notReady() {
  return NextResponse.json(
    { error: { code: 'REPORT_EXECUTION_NOT_READY', message: 'Execution has not completed' } },
    { status: 409 },
  )
}

/**
 * Download a completed execution. Export files (CSV / XLSX / JSON / PDF)
 * stream from attachments; older async run results are serialized from the
 * stored rows in `?format=`. Only the requester (or, for a scheduled run's
 * stored file, one of its recipients) may download, and access is
 * re-checked now (folder ACL + field ACL against the live grants), so a
 * revoked share or field permission stops the download.
 */
export async function GET(req: Request, ctx: { params?: { id?: string } }) {
  const executionId = ctx.params?.id
  if (!executionId || !z.string().uuid().safeParse(executionId).success) return notFound()
  const url = new URL(req.url)
  const rawFormat = url.searchParams.get('format')
  const format = rawFormat ? normalizeReportExportFormat(rawFormat) : 'csv'
  if (!format && rawFormat?.trim().toLowerCase() !== 'pdf') {
    return NextResponse.json(
      {
        error: {
          code: 'REPORT_EXPORT_FORMAT_UNSUPPORTED',
          message: `Format '${rawFormat}' is not supported. Supported: ${REPORT_EXPORT_FORMATS.join(', ')}.`,
        },
      },
      { status: 400 },
    )
  }
  const resolved = await resolveReportsRequestAccess(req)
  if (!resolved.ok) return resolved.response
  const { access, auth, container, em } = resolved
  const execution = await findOneWithDecryption(
    em,
    ReportExecution,
    { id: executionId, tenantId: access.tenantId, organizationId: access.organizationId } as Record<string, unknown>,
    {},
    { tenantId: access.tenantId, organizationId: access.organizationId },
  )
  if (!execution || !isExecutionFileOwner(execution, access.userId)) return notFound()
  if (execution.resultAttachmentId) {
    if (execution.status !== 'completed') return notReady()
    if (!(await canDownloadExecutionFile(em, execution, access, container))) return notFound()
    const file = await readExportFile(container, { attachmentId: execution.resultAttachmentId, executionId: execution.id, auth })
    if (!file) return notFound()
    // S3: send the browser to a short-lived signed URL; storage serves the
    // file with its content-length, which Next.js strips from route handlers.
    if (file.kind === 'redirect') {
      return new NextResponse(null, { status: 302, headers: { location: file.url, 'cache-control': 'no-store' } })
    }
    const fileMeta = (execution.resultMetaJson as { file?: { fileName?: string; contentType?: string } } | null)?.file
    const fileName = (fileMeta?.fileName ?? `report.${execution.format ?? 'csv'}`).replace(/["\r\n]/g, '_')
    // Streamed: the server never holds the whole file. Cancelling the
    // response (client gone) destroys the source stream and closes the file.
    // Next.js drops content-length from route handler responses, so none is set.
    return new NextResponse(Readable.toWeb(file.stream) as ReadableStream<Uint8Array>, {
      status: 200,
      headers: {
        'content-type': fileMeta?.contentType ?? file.mimeType,
        'content-disposition': `attachment; filename="${fileName}"`,
        'cache-control': 'no-store',
      },
    })
  }
  if (execution.requestedByUserId !== access.userId || !execution.reportId) return notFound()
  if (execution.status !== 'completed' || !execution.resultJson || !execution.resultMetaJson) return notReady()
  if (!format) {
    return NextResponse.json(
      { error: { code: 'REPORT_EXPORT_FORMAT_UNSUPPORTED', message: `Format '${rawFormat}' is not available for this result.` } },
      { status: 400 },
    )
  }
  const report = await loadScopedReport(em, execution.reportId, access)
  if (!report || !(await canRunReport(em, report, access))) return notFound()

  const meta = execution.resultMetaJson as ExecutionResult['meta'] & { definition?: ReportDefinition; total?: number; details?: boolean }
  const definition = meta.definition ?? (report.definitionJson as ReportDefinition)
  const dataset = await loadDataset(report.datasetId, access.userFeatures, { em, access })
  if (!dataset) return notFound()
  try {
    // A file with Details rows holds the Details columns: the caller must still see them all.
    validateDefinitionAgainstAcl(meta.details ? definition : redactHiddenDetailFields(definition, dataset, access.userFeatures), dataset, access.userFeatures)
  } catch (err) {
    if (err instanceof FieldAclDeniedError) {
      return NextResponse.json(
        { error: { code: err.code, message: 'You may no longer see some fields of this result', fields: err.fields } },
        { status: 403 },
      )
    }
    throw err
  }
  const result: ExecutionResult = {
    mode: 'sync',
    rows: execution.resultJson,
    total: typeof meta.total === 'number' ? meta.total : execution.resultJson.length,
    meta: {
      duration_ms: meta.duration_ms ?? 0,
      truncated: Boolean(meta.truncated),
      cap: meta.cap ?? execution.resultJson.length,
      fields: meta.fields,
      columns: meta.columns as ReportColumnDescriptor[] | undefined,
    },
  }
  const artifact = serializeReportResult(definition, result, format, { sheetName: report.name })
  const filename = reportExportFilename(report.name || `report_${report.id.slice(0, 8)}`, format)
  return new NextResponse(typeof artifact.body === 'string' ? artifact.body : new Uint8Array(artifact.body), {
    status: 200,
    headers: {
      'content-type': artifact.contentType,
      'content-disposition': `attachment; filename="${filename}"`,
      'cache-control': 'no-store',
      'x-om-report-truncated': result.meta.truncated ? '1' : '0',
    },
  })
}

export const openApi = {
  tag: reportsTag,
  summary: 'Download a report execution',
  methods: {
    GET: {
      summary: 'Download a completed export file or async run result',
      description:
        'Export executions (CSV / XLSX / JSON / PDF, report or dashboard) stream the stored file from the attachments module after re-checking requester (or scheduled-delivery recipient), folder ACL and field ACL. When the file is stored on S3 the route answers 302 with a pre-signed URL valid for 60 s instead. Async run results without a stored file are serialized from the stored rows in `?format=` (csv / xlsx / json / xml / markdown).',
      tags: [reportsTag],
      responses: [
        { status: 200, description: 'File (Content-Disposition: attachment), streamed' },
        { status: 302, description: 'Stored file on S3: redirect to a pre-signed URL valid for 60 s, issued after the same checks' },
      ],
      errors: [
        { status: 400, description: 'Unsupported format', schema: reportsErrorSchema },
        { status: 403, description: 'Field ACL no longer allows this result', schema: reportsErrorSchema },
        { status: 404, description: 'Execution not found or not owned by the caller', schema: reportsErrorSchema },
        { status: 409, description: 'Execution not completed yet', schema: reportsErrorSchema },
      ],
    },
  },
}
