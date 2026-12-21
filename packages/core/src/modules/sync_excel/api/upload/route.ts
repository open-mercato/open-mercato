import { randomUUID } from 'crypto'
import { NextResponse } from 'next/server'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { z } from 'zod'
import { syncExcelUploadResponseSchema, syncExcelEntityTypeSchema } from '../../data/validators'
import { SyncExcelUpload } from '../../data/entities'
import { buildSuggestedMapping } from '../../lib/mapping'
import { parseCsvPreview } from '../../lib/parser'
import { SYNC_EXCEL_UPLOAD_OWNER, SYNC_EXCEL_UPLOAD_PARTITION } from '../../lib/upload-storage'
import { resolveSyncExcelConcreteScope } from '../../lib/scope'
import type { AttachmentService } from '@open-mercato/core/modules/attachments'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveDefaultAttachmentMaxUploadBytes } from '../../../attachments/lib/upload-limits'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['sync_excel.run'] },
}

const multipartSchema = z.object({
  entityType: syncExcelEntityTypeSchema.default('customers.person'),
})

const errorSchema = z.object({
  error: z.string(),
})

export const openApi = {
  tags: ['SyncExcel'],
  summary: 'Upload CSV file for sync_excel preview',
  methods: {
    POST: {
      summary: 'Upload CSV file',
      requestBody: {
        contentType: 'multipart/form-data',
      },
      responses: [
        { status: 200, description: 'CSV uploaded and preview parsed', schema: syncExcelUploadResponseSchema },
      ],
      errors: [
        { status: 400, description: 'Invalid multipart payload', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 413, description: 'CSV upload exceeds the maximum upload size', schema: errorSchema },
        { status: 422, description: 'Unsupported entity type, file type, or upload blocked by a mutation guard', schema: errorSchema },
        { status: 503, description: 'The configured private storage driver is unavailable', schema: errorSchema },
      ],
    },
  },
}

export async function POST(request: Request) {
  const auth = await getAuthFromRequest(request)
  if (!auth?.tenantId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const container = await createRequestContainer()
  const scopeResult = await resolveSyncExcelConcreteScope({ auth, container, request })
  if (!scopeResult.ok) {
    return NextResponse.json({ error: scopeResult.error }, { status: scopeResult.status })
  }
  const { scope } = scopeResult

  const contentType = request.headers.get('content-type') || ''
  if (!contentType.toLowerCase().includes('multipart/form-data')) {
    return NextResponse.json({ error: 'Expected multipart/form-data' }, { status: 400 })
  }
  const attachmentService = container.resolve<AttachmentService>('attachmentService')
  let formData: FormData
  try {
    if (!attachmentService.readUploadForm) throw new Error('[internal] Attachment service cannot read upload forms')
    formData = await attachmentService.readUploadForm(request)
  } catch (error) {
    if (isCrudHttpError(error) && error.status === 413) {
      return NextResponse.json({ error: 'CSV upload exceeds the maximum upload size.' }, { status: 413 })
    }
    throw error
  }
  const parsedPayload = multipartSchema.safeParse({
    entityType: typeof formData.get('entityType') === 'string' ? formData.get('entityType') : undefined,
  })

  if (!parsedPayload.success) {
    return NextResponse.json({ error: 'Invalid upload payload.' }, { status: 422 })
  }

  const file = formData.get('file')
  if (!(file instanceof File)) {
    return NextResponse.json({ error: 'Select a CSV file to upload.' }, { status: 400 })
  }

  const supportedMimeTypes = new Set(['text/csv', 'application/vnd.ms-excel', 'application/csv'])
  const isCsvByMime = supportedMimeTypes.has(file.type)
  const isCsvByName = file.name.toLowerCase().endsWith('.csv')

  if (!isCsvByMime && !isCsvByName) {
    return NextResponse.json({ error: 'Only CSV uploads are supported in this foundation slice.' }, { status: 422 })
  }

  const maxUploadBytes = resolveDefaultAttachmentMaxUploadBytes()
  if (file.size > maxUploadBytes) {
    return NextResponse.json({ error: 'CSV upload exceeds the maximum upload size.' }, { status: 413 })
  }

  const uploadId = randomUUID()
  const mutationPayload: Record<string, unknown> = {
    entityType: parsedPayload.data.entityType,
    filename: file.name,
    mimeType: file.type || 'text/csv',
    fileSize: file.size,
  }
  const guarded = await runRouteMutationGuards({
    container,
    req: request,
    auth: { userId: auth.sub, tenantId: scope.tenantId, organizationId: scope.organizationId },
    input: {
      resourceKind: 'sync_excel.upload',
      resourceId: uploadId,
      operation: 'create',
      mutationPayload,
    },
  })
  if (!guarded.ok) return guarded.response

  const guardedPayload = guarded.modifiedPayload
    ? multipartSchema.safeParse({ ...mutationPayload, ...guarded.modifiedPayload })
    : parsedPayload
  if (!guardedPayload.success) {
    return NextResponse.json({ error: 'Invalid upload payload.' }, { status: 422 })
  }
  const entityType = guardedPayload.data.entityType

  const fileBuffer = Buffer.from(await file.arrayBuffer())
  const preview = parseCsvPreview(fileBuffer, { maxRows: 5 })
  const suggestedMapping = buildSuggestedMapping(entityType, preview.headers)

  const upload = {
    filename: file.name,
    mimeType: file.type || 'text/csv',
    fileSize: fileBuffer.length,
    entityType,
    delimiter: preview.delimiter,
    encoding: preview.encoding,
    headers: preview.headers,
    sampleRows: preview.sampleRows,
    totalRows: preview.totalRows,
    ...scope,
  }
  await attachmentService.createScoped({
    entityId: SYNC_EXCEL_UPLOAD_OWNER,
    recordId: uploadId,
    partitionCode: SYNC_EXCEL_UPLOAD_PARTITION,
    requireConfiguredDriver: true,
    skipTextExtraction: true,
    ...scope,
    fileName: file.name,
    declaredMimeType: upload.mimeType,
    buffer: fileBuffer,
    persistLink(tx, attachmentId) {
      tx.persist(tx.create(SyncExcelUpload, { id: uploadId, attachmentId, status: 'uploaded', ...upload }))
    },
  })

  await guarded.runAfterSuccess()

  return NextResponse.json(syncExcelUploadResponseSchema.parse({
    uploadId,
    filename: upload.filename,
    mimeType: upload.mimeType,
    fileSize: upload.fileSize,
    entityType: upload.entityType,
    headers: upload.headers,
    sampleRows: upload.sampleRows,
    sampleRowValues: preview.sampleRowValues,
    totalRows: upload.totalRows,
    suggestedMapping,
  }))
}
