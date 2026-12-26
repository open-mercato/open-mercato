import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
<<<<<<< HEAD
=======
import {
  isReservedStoragePath,
  resolveStorageProviderRequest,
} from '@open-mercato/core/modules/attachments/lib/storage-provider-http'
>>>>>>> 60f304a22e (fix(attachments): refuse reserved system partitions on generic and S3 storage routes (#13882) (#14246))
import {
  buildAttachmentContentDisposition,
  canRenderInlineAttachment,
  sanitizeUploadedFileName,
} from '@open-mercato/core/modules/attachments/lib/security'
import { isS3KeyAddressableByScope } from '../../../../lib/key-scope'
import { credentialsErrorResponse } from '../../../../lib/credentials-errors'
import { S3StorageDriver } from '../../../../lib/s3-driver'

export const metadata = {
  path: '/storage-providers/s3/download',
  GET: { requireAuth: true, requireFeatures: ['storage_providers.manage'] },
}

async function resolveDriver(tenantId: string, orgId: string): Promise<S3StorageDriver | null> {
  const { resolve } = await createRequestContainer()
  const credentialsService = resolve('integrationCredentialsService') as {
    resolve(integrationId: string, scope: { tenantId: string; organizationId: string }): Promise<Record<string, unknown> | null>
  }
  const creds = await credentialsService.resolve('storage_s3', { tenantId, organizationId: orgId })
  if (!creds) return null
  return new S3StorageDriver({ ...creds, organizationId: orgId, tenantId })
}

export async function GET(req: Request) {
  const { t } = await resolveTranslations()
  const auth = await getAuthFromRequest(req)
  if (!auth?.tenantId || !auth.orgId) {
    return NextResponse.json({ error: t('storage_s3.errors.unauthorized', 'Unauthorized') }, { status: 401 })
  }

  const key = new URL(req.url).searchParams.get('key')
  if (!key) {
    return NextResponse.json({ error: t('storage_s3.errors.keyRequired', 'key query param is required') }, { status: 400 })
  }

<<<<<<< HEAD
  if (!isS3KeyAddressableByScope(key, auth.orgId, auth.tenantId)) {
=======
  if (isReservedStoragePath(key)) {
    return NextResponse.json(
      { error: t('storage_s3.errors.reservedPartitionDenied', 'Access denied: this storage partition is reserved for system use.') },
      { status: 403 },
    )
  }

  if (!isS3KeyAddressableByScope(key, scope.organizationId, scope.tenantId)) {
>>>>>>> 60f304a22e (fix(attachments): refuse reserved system partitions on generic and S3 storage routes (#13882) (#14246))
    return NextResponse.json({ error: t('storage_s3.errors.keyAccessDenied', 'Access denied: key is not scoped to this tenant.') }, { status: 403 })
  }

  let driver: S3StorageDriver | null
  try {
    driver = await resolveDriver(auth.tenantId, auth.orgId)
  } catch (error) {
    return credentialsErrorResponse(error, t, auth.tenantId)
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
        { status: 503, description: 'Stored S3 credentials temporarily unreadable', schema: z.object({ error: z.string() }) },
        { status: 400, description: 'Missing key or S3 not configured', schema: z.object({ error: z.string() }) },
        { status: 401, description: 'Unauthorized', schema: z.object({ error: z.string() }) },
        { status: 403, description: 'Key not scoped to this tenant or targets a reserved system partition', schema: z.object({ error: z.string() }) },
        { status: 404, description: 'File not found', schema: z.object({ error: z.string() }) },
      ],
    },
  },
}
