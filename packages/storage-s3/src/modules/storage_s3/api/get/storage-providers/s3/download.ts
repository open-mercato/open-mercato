import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import {
  isReservedStoragePath,
  resolveStorageProviderRequest,
} from '@open-mercato/core/modules/attachments/lib/storage-provider-http'
import { refuseAttachmentObject } from '@open-mercato/core/modules/attachments/lib/raw-object-http'
import {
  buildAttachmentContentDisposition,
  canRenderInlineAttachment,
  sanitizeUploadedFileName,
} from '@open-mercato/core/modules/attachments/lib/security'
import { isS3KeyAddressableByScope } from '../../../../lib/key-scope'
import { credentialsErrorResponse } from '../../../../lib/credentials-errors'
import type { S3StorageDriver } from '../../../../lib/s3-driver'
import { resolveTenantS3Driver } from '../../../../lib/tenant-credentials'

export const metadata = {
  path: '/storage-providers/s3/download',
  GET: { requireAuth: true, requireFeatures: ['storage_providers.manage'] },
}

export async function GET(req: Request) {
  const { t } = await resolveTranslations()
  const request = await resolveStorageProviderRequest(req, t)
  if (!request.ok) return request.response
  const { scope } = request.ctx

  const key = new URL(req.url).searchParams.get('key')
  if (!key) {
    return NextResponse.json({ error: t('storage_s3.errors.keyRequired', 'key query param is required') }, { status: 400 })
  }

  if (isReservedStoragePath(key)) {
    return NextResponse.json(
      { error: t('storage_s3.errors.reservedPartitionDenied', 'Access denied: this storage partition is reserved for system use.') },
      { status: 403 },
    )
  }

  if (!isS3KeyAddressableByScope(key, scope.organizationId, scope.tenantId)) {
    return NextResponse.json({ error: t('storage_s3.errors.keyAccessDenied', 'Access denied: key is not scoped to this tenant.') }, { status: 403 })
  }

  const attachmentDenial = await refuseAttachmentObject(request.ctx, key, t)
  if (attachmentDenial) return attachmentDenial

  let driver: S3StorageDriver | null
  try {
    driver = await resolveTenantS3Driver(request.ctx)
  } catch (error) {
    return credentialsErrorResponse(error, t, scope.tenantId)
  }
  if (!driver) {
    return NextResponse.json({ error: t('storage_s3.errors.integrationNotConfigured', 'S3 integration is not configured.') }, { status: 400 })
  }

  let buffer: Buffer
  let contentType: string | undefined
  try {
    const result = await driver.read('', key)
    buffer = result.buffer
    contentType = result.contentType
  } catch {
    return NextResponse.json({ error: t('storage_s3.errors.fileNotFound', 'File not found') }, { status: 404 })
  }

  const fileName = sanitizeUploadedFileName(key.split('/').pop() || 'download')
  const renderInline = canRenderInlineAttachment(contentType)
  const responseContentType = renderInline ? (contentType ?? 'application/octet-stream') : 'application/octet-stream'

  return new NextResponse(new Uint8Array(buffer), {
    status: 200,
    headers: {
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Content-Disposition': buildAttachmentContentDisposition(fileName, renderInline ? 'inline' : 'attachment'),
      'Content-Length': String(buffer.length),
      'Content-Type': responseContentType,
      'X-Content-Type-Options': 'nosniff',
    },
  })
}

export default GET

export const openApi: OpenApiRouteDoc = {
  tag: 'Storage',
  summary: 'Download file from S3',
  methods: {
    GET: {
      summary: 'Download a file from S3 by key',
      description: 'Streams the file content for the given S3 key. Requires storage_providers.manage feature.',
      query: z.object({ key: z.string().describe('S3 object key') }),
      responses: [{ status: 200, description: 'File content stream', schema: z.any() }],
      errors: [
        { status: 409, description: 'Stored S3 credentials cannot be opened', schema: z.object({ error: z.string(), code: z.string() }) },
        { status: 503, description: 'Stored S3 credentials temporarily unreadable, or attachment ownership could not be verified', schema: z.object({ error: z.string() }) },
        { status: 400, description: 'Missing key or S3 not configured', schema: z.object({ error: z.string() }) },
        { status: 401, description: 'Unauthorized', schema: z.object({ error: z.string() }) },
        { status: 403, description: 'Key not scoped to this tenant, targets a reserved system partition, or belongs to an attachment', schema: z.object({ error: z.string() }) },
        { status: 404, description: 'File not found', schema: z.object({ error: z.string() }) },
      ],
    },
  },
}
