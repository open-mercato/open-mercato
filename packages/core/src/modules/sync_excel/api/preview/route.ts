import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { EntityManager } from '@mikro-orm/postgresql'
import { NextResponse } from 'next/server'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { crudHttpErrorResponse } from '@open-mercato/shared/lib/crud/http-error-response'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { AttachmentService, OpenedScopedAttachment } from '@open-mercato/core/modules/attachments'
import { z } from 'zod'
import { syncExcelPreviewQuerySchema, syncExcelUploadResponseSchema } from '../../data/validators'
import { SyncExcelUpload } from '../../data/entities'
import { buildSuggestedMapping } from '../../lib/mapping'
import { parseCsvDocumentBatches, type CsvPreviewRowValues } from '../../lib/parser'
import { resolveSyncExcelConcreteScope } from '../../lib/scope'
import { findDuplicateHeaderLabels, hasDuplicateCsvHeaders } from '../../lib/source-mapping'
import { scopedSyncExcelUpload } from '../../lib/upload-storage'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['sync_excel.view'] },
}

const errorSchema = z.object({
  error: z.string(),
})

export const openApi = {
  tags: ['SyncExcel'],
  summary: 'Fetch stored preview for a sync_excel upload',
  methods: {
    GET: {
      summary: 'Fetch upload preview',
      responses: [
        { status: 200, description: 'Stored upload preview', schema: syncExcelUploadResponseSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 422, description: 'Invalid query', schema: errorSchema },
        { status: 404, description: 'Upload preview not found', schema: errorSchema },
      ],
    },
  },
}

export async function GET(request: Request) {
  const auth = await getAuthFromRequest(request)
  if (!auth?.tenantId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const url = new URL(request.url)
  const parsedQuery = syncExcelPreviewQuerySchema.safeParse({
    uploadId: url.searchParams.get('uploadId'),
    entityType: url.searchParams.get('entityType') ?? undefined,
  })

  if (!parsedQuery.success) {
    return NextResponse.json({ error: 'Invalid query' }, { status: 422 })
  }

  const container = await createRequestContainer()
  const scopeResult = await resolveSyncExcelConcreteScope({ auth, container, request })
  if (!scopeResult.ok) {
    return NextResponse.json({ error: scopeResult.error }, { status: scopeResult.status })
  }
  const { scope } = scopeResult
  const em = container.resolve('em') as EntityManager
  const upload = await findOneWithDecryption(
    em,
    SyncExcelUpload,
    {
      id: parsedQuery.data.uploadId,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
    },
    undefined,
    scope,
  )

  if (!upload) {
    return NextResponse.json({ error: 'Upload preview not found.' }, { status: 404 })
  }

  const entityType = parsedQuery.data.entityType ?? upload.entityType
  const suggestedMapping = buildSuggestedMapping(entityType, upload.headers)
  let sampleRowValues: CsvPreviewRowValues[]
  let sampleRows = upload.sampleRows

  if (upload.totalRows === 0 && upload.sampleRows.length === 0) {
    sampleRowValues = []
  } else if (!hasDuplicateCsvHeaders(upload.headers)) {
    sampleRowValues = upload.sampleRows.map((row) =>
      upload.headers.map((header) => (Object.prototype.hasOwnProperty.call(row, header) ? row[header] : null)),
    )
  } else {
    const duplicateLabels = findDuplicateHeaderLabels(upload.headers)
    sampleRows = upload.sampleRows.map((row) =>
      Object.fromEntries(Object.entries(row).filter(([key]) => !duplicateLabels.has(key))),
    )
    let source: OpenedScopedAttachment | undefined
    try {
      const attachmentService = container.resolve<AttachmentService>('attachmentService')
      if (!attachmentService.openScoped) {
        throw new Error('[internal] Attachment service cannot open scoped uploads')
      }
      source = await attachmentService.openScoped(scopedSyncExcelUpload(upload, {
        ...auth,
        tenantId: scope.tenantId,
        orgId: scope.organizationId,
      }))
      const maxSampleRows = Math.min(Math.max(upload.sampleRows.length, upload.totalRows, 1), 5)
      sampleRowValues = []
      for await (const batch of parseCsvDocumentBatches(source.openStream(), {
        batchSize: maxSampleRows,
        startOffset: 0,
      })) {
        sampleRowValues = batch.rowValues.slice(0, maxSampleRows)
        break
      }
    } catch (error) {
      if (isCrudHttpError(error)) return crudHttpErrorResponse(error)
      getTelemetryRuntime()?.reportError(error, { module: 'sync_excel', code: 'sync_excel.preview_stream_failed' })
      return NextResponse.json({ error: (await resolveTranslations()).translate('sync_excel.errors.positionalPreview', 'Failed to load positional preview rows.') }, { status: 500 })
    } finally {
      await source?.release().catch((error: unknown) => {
        getTelemetryRuntime()?.reportError(error, { module: 'sync_excel', code: 'sync_excel.upload_cleanup_failed' })
      })
    }
  }

  return NextResponse.json(syncExcelUploadResponseSchema.parse({
    uploadId: upload.id,
    filename: upload.filename,
    mimeType: upload.mimeType,
    fileSize: upload.fileSize,
    entityType,
    headers: upload.headers,
    sampleRows,
    sampleRowValues,
    totalRows: upload.totalRows,
    suggestedMapping,
  }))
}
