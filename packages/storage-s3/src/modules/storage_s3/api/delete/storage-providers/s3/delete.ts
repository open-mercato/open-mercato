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
import { isS3KeyAddressableByScope } from '../../../../lib/key-scope'
import { credentialsErrorResponse } from '../../../../lib/credentials-errors'
import { S3StorageDriver } from '../../../../lib/s3-driver'
import type { AttachmentQuotaService } from '@open-mercato/core/modules/attachments/lib/quota-service'

export const metadata = {
  path: '/storage-providers/s3/delete',
  DELETE: { requireAuth: true, requireFeatures: ['storage_providers.manage'] },
}

const requestSchema = z.object({
  key: z.string().min(1),
})

async function resolveDriver(tenantId: string, orgId: string): Promise<S3StorageDriver | null> {
  const { resolve } = await createRequestContainer()
  const credentialsService = resolve('integrationCredentialsService') as {
    resolve(integrationId: string, scope: { tenantId: string; organizationId: string }): Promise<Record<string, unknown> | null>
  }
  const creds = await credentialsService.resolve('storage_s3', { tenantId, organizationId: orgId })
  if (!creds) return null
  return new S3StorageDriver({ ...creds, organizationId: orgId, tenantId })
}

export async function DELETE(req: Request) {
  const { t } = await resolveTranslations()
  const auth = await getAuthFromRequest(req)
  if (!auth?.tenantId || !auth.orgId) {
    return NextResponse.json({ error: t('storage_s3.errors.unauthorized', 'Unauthorized') }, { status: 401 })
  }

  const json = await req.json().catch(() => null)
  const parsed = requestSchema.safeParse(json)
  if (!parsed.success) {
    return NextResponse.json({ error: t('storage_s3.errors.invalidPayload', 'Invalid payload') }, { status: 400 })
  }

<<<<<<< HEAD
  if (!isS3KeyAddressableByScope(parsed.data.key, auth.orgId, auth.tenantId)) {
=======
  if (isReservedStoragePath(parsed.data.key)) {
    return NextResponse.json(
      { error: t('storage_s3.errors.reservedPartitionDenied', 'Access denied: this storage partition is reserved for system use.') },
      { status: 403 },
    )
  }

  if (!isS3KeyAddressableByScope(parsed.data.key, scope.organizationId, scope.tenantId)) {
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

  await (driver.deleteStrict?.('', parsed.data.key) ?? driver.delete('', parsed.data.key))
  const { resolve } = await createRequestContainer()
  let attachmentQuotaService: AttachmentQuotaService | null = null
  try {
    attachmentQuotaService = resolve('attachmentQuotaService') as AttachmentQuotaService | null
  } catch {
    // Backward-compatible when the attachments quota service is not registered.
  }
  if (attachmentQuotaService) {
    await attachmentQuotaService.releaseCommittedByPath({
      tenantId: auth.tenantId,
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
        { status: 503, description: 'Stored S3 credentials temporarily unreadable', schema: z.object({ error: z.string() }) },
        { status: 400, description: 'Invalid payload or S3 not configured', schema: z.object({ error: z.string() }) },
        { status: 401, description: 'Unauthorized', schema: z.object({ error: z.string() }) },
        { status: 403, description: 'Key not scoped to this tenant or targets a reserved system partition', schema: z.object({ error: z.string() }) },
      ],
    },
  },
}
