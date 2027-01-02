import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import {
  isReservedStoragePath,
  resolveStorageProviderRequest,
} from '@open-mercato/core/modules/attachments/lib/storage-provider-http'
import { refuseAttachmentObject } from '@open-mercato/core/modules/attachments/lib/raw-object-http'
import { isS3KeyAddressableByScope, isS3KeyScopedToTenant } from '../../../../lib/key-scope'
import { credentialsErrorResponse } from '../../../../lib/credentials-errors'
import type { S3StorageDriver } from '../../../../lib/s3-driver'
import { resolveTenantS3Driver } from '../../../../lib/tenant-credentials'
import { createHash, randomBytes } from 'node:crypto'
import { resolveAttachmentMaxBytes } from '@open-mercato/core/modules/attachments/lib/upload-limits'
import type { AttachmentQuotaService } from '@open-mercato/core/modules/attachments/lib/quota-service'
import { reconcileTenantS3Objects } from '../../../../lib/quota-accounting'

export const metadata = {
  path: '/storage-providers/s3/signed-url',
  POST: { requireAuth: true, requireFeatures: ['storage_providers.manage'] },
}

const requestSchema = z.object({
  key: z.string().min(1),
  operation: z.enum(['upload', 'download']),
  expiresIn: z.number().int().min(60).max(604800).optional().default(3600),
  contentType: z.string().optional(),
  size: z.number().int().nonnegative().optional(),
})

const responseSchema = z.object({
  url: z.string(),
  expiresAt: z.string(),
  reservationId: z.string().optional(),
})

export async function POST(req: Request) {
  const { t } = await resolveTranslations()
  const request = await resolveStorageProviderRequest(req, t)
  if (!request.ok) return request.response
  const { scope } = request.ctx

  const json = await req.json().catch(() => null)
  const parsed = requestSchema.safeParse(json)
  if (!parsed.success) {
    return NextResponse.json({ error: t('storage_s3.errors.invalidPayload', 'Invalid payload') }, { status: 400 })
  }

  const { key, operation, expiresIn, contentType, size } = parsed.data
  if (isReservedStoragePath(key)) {
    return NextResponse.json(
      { error: t('storage_s3.errors.reservedPartitionDenied', 'Access denied: this storage partition is reserved for system use.') },
      { status: 403 },
    )
  }
  const canAccessKey = operation === 'download'
    ? isS3KeyAddressableByScope(key, scope.organizationId, scope.tenantId)
    : isS3KeyScopedToTenant(key, scope.organizationId, scope.tenantId)
  if (!canAccessKey) {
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

  const expiresAt = new Date(Date.now() + expiresIn * 1000).toISOString()

  if (operation === 'upload') {
    let attachmentQuotaService: AttachmentQuotaService | null = null
    let recoveryScheduler: ((
      payload: { reservationId: string; tenantId: string; organizationId: string },
      delayMs: number,
    ) => Promise<void>) | null = null
    try {
      attachmentQuotaService = request.ctx.container.resolve('attachmentQuotaService') as AttachmentQuotaService
      recoveryScheduler = request.ctx.container.resolve('storageS3QuotaRecoveryScheduler') as (
        payload: { reservationId: string; tenantId: string; organizationId: string },
        delayMs: number,
      ) => Promise<void>
    } catch {
      // Fail closed below when the attachments quota service is not registered.
    }
    if (!attachmentQuotaService) {
      return NextResponse.json({ error: t('storage_s3.errors.quotaUnavailable', 'Storage quota accounting is unavailable.') }, { status: 500 })
    }
    const compatibilityToken = randomBytes(32).toString('base64url')
    const reservedBytes = size ?? resolveAttachmentMaxBytes()
    let reservation: Awaited<ReturnType<AttachmentQuotaService['reserve']>> | null = null
    try {
      await reconcileTenantS3Objects({
        driver,
        quotaService: attachmentQuotaService,
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
      })
      reservation = await attachmentQuotaService.reserve({
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        bytes: reservedBytes,
        source: 'storage_s3_signed',
        storageDriver: 's3',
        storagePath: key,
        uploadTokenHash: createHash('sha256').update(compatibilityToken).digest('hex'),
        ttlMs: expiresIn * 1000,
      })
      if (!recoveryScheduler) throw new Error('[internal] Storage quota recovery is unavailable.')
      await recoveryScheduler({
        reservationId: reservation.id,
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
      }, Math.max(1_000, reservation.expiresAt.getTime() - Date.now()))
      const url = new URL(`/api/storage-providers/s3/signed-upload/${compatibilityToken}`, req.url).toString()
      return NextResponse.json({ url, expiresAt, reservationId: reservation.id })
    } catch (error) {
      if (reservation) {
        await attachmentQuotaService.release(reservation.id, reservation.leaseToken).catch(() => {})
      }
      const code = (error as { code?: unknown })?.code
      if (code === 'quota_exceeded') {
        return NextResponse.json({ error: t('storage_s3.errors.quotaExceeded', 'Attachment storage quota exceeded for this tenant.') }, { status: 413 })
      }
      if (code === 'quota_target_exists') {
        return NextResponse.json({ error: t('storage_s3.errors.quotaTargetExists', 'The target storage key already exists.') }, { status: 409 })
      }
      return NextResponse.json({ error: t('storage_s3.errors.quotaUnavailable', 'Storage quota accounting is unavailable.') }, { status: 500 })
    }
  }

  const url = await driver.getSignedUrl(key, operation, expiresIn, contentType)

  return NextResponse.json({ url, expiresAt })
}

export default POST

export const openApi: OpenApiRouteDoc = {
  tag: 'Storage',
  summary: 'Generate S3 signed download URL or upload proxy URL',
  methods: {
    POST: {
      summary: 'Generate a provider-signed download URL or a one-time application upload proxy URL',
      description: 'Returns a time-limited provider-signed S3 URL for downloads, or a one-time application upload proxy URL (/api/storage-providers/s3/signed-upload/{token}) that enforces tenant quota, size limits, and content checks before writing to S3.',
      requestBody: { contentType: 'application/json', schema: requestSchema },
      responses: [{ status: 200, description: 'Pre-signed URL and expiry', schema: responseSchema }],
      errors: [
        { status: 409, description: 'Stored S3 credentials cannot be opened (with `code`), or the target storage key already exists (`error` only)', schema: z.object({ error: z.string(), code: z.string().optional() }) },
        { status: 503, description: 'Stored S3 credentials temporarily unreadable, or attachment ownership could not be verified', schema: z.object({ error: z.string() }) },
        { status: 400, description: 'Invalid payload or S3 not configured', schema: z.object({ error: z.string() }) },
        { status: 401, description: 'Unauthorized', schema: z.object({ error: z.string() }) },
        { status: 403, description: 'Key not scoped to this tenant, targets a reserved system partition, or belongs to an attachment', schema: z.object({ error: z.string() }) },
      ],
    },
  },
}
