import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import {
  isReservedStoragePath,
  resolveStorageProviderRequest,
} from '@open-mercato/core/modules/attachments/lib/storage-provider-http'
import { refuseAttachmentObject } from '@open-mercato/core/modules/attachments/lib/raw-object-http'
import { isS3KeyAddressableByScope } from '../../../../lib/key-scope'
import { credentialsErrorResponse } from '../../../../lib/credentials-errors'
import type { S3StorageDriver } from '../../../../lib/s3-driver'
import { resolveTenantS3Driver } from '../../../../lib/tenant-credentials'
import type { AttachmentQuotaService } from '@open-mercato/core/modules/attachments/lib/quota-service'

export const metadata = {
  path: '/storage-providers/s3/delete',
  DELETE: { requireAuth: true, requireFeatures: ['storage_providers.manage'] },
}

const requestSchema = z.object({
  key: z.string().min(1),
})

export async function DELETE(req: Request) {
  const { t } = await resolveTranslations()
  const request = await resolveStorageProviderRequest(req, t)
  if (!request.ok) return request.response
  const { scope } = request.ctx

  const json = await req.json().catch(() => null)
  const parsed = requestSchema.safeParse(json)
  if (!parsed.success) {
    return NextResponse.json({ error: t('storage_s3.errors.invalidPayload', 'Invalid payload') }, { status: 400 })
  }

  if (isReservedStoragePath(parsed.data.key)) {
    return NextResponse.json(
      { error: t('storage_s3.errors.reservedPartitionDenied', 'Access denied: this storage partition is reserved for system use.') },
      { status: 403 },
    )
  }

  if (!isS3KeyAddressableByScope(parsed.data.key, scope.organizationId, scope.tenantId)) {
    return NextResponse.json({ error: t('storage_s3.errors.keyAccessDenied', 'Access denied: key is not scoped to this tenant.') }, { status: 403 })
  }

  const attachmentDenial = await refuseAttachmentObject(request.ctx, parsed.data.key, t)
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

  await (driver.deleteStrict?.('', parsed.data.key) ?? driver.delete('', parsed.data.key))
  let attachmentQuotaService: AttachmentQuotaService | null = null
  try {
    attachmentQuotaService = request.ctx.container.resolve('attachmentQuotaService') as AttachmentQuotaService | null
  } catch {
    // Backward-compatible when the attachments quota service is not registered.
  }
  if (attachmentQuotaService) {
    await attachmentQuotaService.releaseCommittedByPath({
      ...scope,
      storageDriver: 's3',
      storagePath: parsed.data.key,
    })
  }
  return new NextResponse(null, { status: 204 })
}

export default DELETE

export const openApi: OpenApiRouteDoc = {
  tag: 'Storage',
  summary: 'Delete file from S3',
  methods: {
    DELETE: {
      summary: 'Delete a file from S3 by key',
      description: 'Permanently removes the object at the given key from the configured S3 bucket.',
      requestBody: { contentType: 'application/json', schema: requestSchema },
      responses: [{ status: 204, description: 'File deleted', schema: z.null() }],
      errors: [
        { status: 409, description: 'Stored S3 credentials cannot be opened', schema: z.object({ error: z.string(), code: z.string() }) },
        { status: 503, description: 'Stored S3 credentials temporarily unreadable, or attachment ownership could not be verified', schema: z.object({ error: z.string() }) },
        { status: 400, description: 'Invalid payload or S3 not configured', schema: z.object({ error: z.string() }) },
        { status: 401, description: 'Unauthorized', schema: z.object({ error: z.string() }) },
        { status: 403, description: 'Key not scoped to this tenant, targets a reserved system partition, or belongs to an attachment', schema: z.object({ error: z.string() }) },
      ],
    },
  },
}
