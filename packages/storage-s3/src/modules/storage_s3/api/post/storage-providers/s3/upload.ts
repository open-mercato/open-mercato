import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { isStorageDriverError } from '@open-mercato/shared/lib/storage/storage-driver'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  isReservedStoragePath,
  resolveStorageProviderRequest,
} from '@open-mercato/core/modules/attachments/lib/storage-provider-http'
import { refuseAttachmentObject } from '@open-mercato/core/modules/attachments/lib/raw-object-http'
import {
  detectAttachmentMimeType,
  hasDangerousExecutableExtension,
  isActiveContentAttachment,
} from '@open-mercato/core/modules/attachments/lib/security'
import {
  isMultipartUploadLimitError,
  isMultipartRequestWithinUploadLimit,
  parseMultipartFormDataWithinUploadLimit,
  resolveAttachmentMaxBytes,
  willExceedAttachmentTenantQuota,
} from '@open-mercato/core/modules/attachments/lib/upload-limits'
import {
  buildTenantS3QuotaPrefixes,
  buildTenantS3UploadPrefix,
  isS3KeyScopedToTenant,
  isS3KeyWithinUploadPrefix,
  normalizeS3PathPrefix,
} from '../../../../lib/key-scope'
import { credentialsErrorResponse } from '../../../../lib/credentials-errors'
import type { S3StorageDriver } from '../../../../lib/s3-driver'
import { resolveTenantS3Driver } from '../../../../lib/tenant-credentials'
import type { AttachmentQuotaService } from '@open-mercato/core/modules/attachments/lib/quota-service'
import { reconcileTenantS3Objects } from '../../../../lib/quota-accounting'
import { randomUUID } from 'crypto'

export const metadata = {
  path: '/storage-providers/s3/upload',
  POST: { requireAuth: true, requireFeatures: ['storage_providers.manage'] },
}

const responseSchema = z.object({
  key: z.string(),
  bucket: z.string(),
  size: z.number().int(),
  contentType: z.string().optional(),
})

function sanitizeFileName(name: string): string {
  return name.replace(/[^a-zA-Z0-9._-]/g, '_') || 'upload'
}

function reportUploadError(error: unknown, code: string): void {
  try {
    getTelemetryRuntime()?.reportError(error, { module: 'storage_s3', code })
  } catch {
    // Telemetry outages must not mask the upload response.
  }
}

// Scans only this tenant's uploads prefix and legacy unnamespaced org/tenant
// prefix so quota checks do not enumerate other tenants' keys. New key
// overrides on this route are constrained to the uploads prefix so they cannot
// bypass the prefix-scoped fallback check. Pre-existing objects written under
// other custom top-level namespaces (e.g. docs/, exports/, public/) are not
// discoverable without scanning the whole bucket; production deployments
// register attachmentQuotaService (see reconcileTenantS3Objects).
async function readTenantStorageUsageBytes(
  driver: S3StorageDriver,
  tenantId: string,
  orgId: string,
  pathPrefix: string,
): Promise<number> {
  const prefixes = buildTenantS3QuotaPrefixes(orgId, tenantId, pathPrefix)
  const scope = { organizationId: orgId, tenantId }
  const seenKeys = new Set<string>()
  let totalBytes = 0

  for (const prefix of prefixes) {
    const seenTokens = new Set<string>()
    let continuationToken: string | undefined
    do {
      const page = await driver.listObjects(prefix, 1000, continuationToken)
      for (const file of page.files) {
        if (seenKeys.has(file.key)) continue
        if (isS3KeyScopedToTenant(file.key, scope, pathPrefix)) {
          seenKeys.add(file.key)
          totalBytes += file.size
        }
      }
      if (page.truncated) {
        const nextToken = page.nextContinuationToken
        if (!nextToken || seenTokens.has(nextToken)) {
          throw new Error('[internal] Incomplete or repeating S3 pagination during quota check')
        }
        seenTokens.add(nextToken)
        continuationToken = nextToken
      } else {
        continuationToken = undefined
      }
    } while (continuationToken)
  }

  return totalBytes
}

export async function POST(req: Request) {
  const { t } = await resolveTranslations()
  const request = await resolveStorageProviderRequest(req, t)
  if (!request.ok) return request.response
  const { scope } = request.ctx

  if (!isMultipartRequestWithinUploadLimit(req.headers.get('content-length'))) {
    return NextResponse.json({ error: t('storage_s3.errors.maxUploadSize', 'Attachment exceeds the maximum upload size.') }, { status: 413 })
  }

  const contentType = req.headers.get('content-type') ?? ''
  if (!contentType.includes('multipart/form-data')) {
    return NextResponse.json({ error: t('storage_s3.errors.multipartRequired', 'Expected multipart/form-data') }, { status: 400 })
  }

  let form: FormData
  try {
    form = await parseMultipartFormDataWithinUploadLimit(req)
  } catch (error) {
    if (isMultipartUploadLimitError(error)) {
      return NextResponse.json({ error: t('storage_s3.errors.maxUploadSize', 'Attachment exceeds the maximum upload size.') }, { status: 413 })
    }
    throw error
  }
  const file = form.get('file') as File | null
  if (!file) {
    return NextResponse.json({ error: t('storage_s3.errors.fileRequired', 'file field is required') }, { status: 400 })
  }

  const keyOverride = form.get('key') ? String(form.get('key')) : null

  if (keyOverride !== null && isReservedStoragePath(keyOverride)) {
    return NextResponse.json(
      { error: t('storage_s3.errors.reservedPartitionDenied', 'Access denied: this storage partition is reserved for system use.') },
      { status: 403 },
    )
  }

  if (
    keyOverride !== null
    && (
      keyOverride.startsWith('/')
      || keyOverride.endsWith('/')
      || keyOverride.includes('\\')
      || /[\u0000-\u001f\u007f-\u009f]/.test(keyOverride)
      || keyOverride.split('/').some((segment) => segment === '.' || segment === '..')
    )
  ) {
    return NextResponse.json(
      { error: t('storage_s3.errors.keyOverrideAccessDenied', 'Access denied: key override is not scoped to this tenant.') },
      { status: 403 },
    )
  }

  if (hasDangerousExecutableExtension(file.name)) {
    return NextResponse.json({ error: t('storage_s3.errors.dangerousExecutable', 'Executable file types are not allowed as attachments.') }, { status: 400 })
  }

  const effectiveMaxBytes = resolveAttachmentMaxBytes()
  if (file.size > effectiveMaxBytes) {
    return NextResponse.json({ error: t('storage_s3.errors.maxUploadSize', 'Attachment exceeds the maximum upload size.') }, { status: 413 })
  }

  let driver: S3StorageDriver | null
  try {
    driver = await resolveTenantS3Driver(request.ctx)
  } catch (error) {
    return credentialsErrorResponse(error, t, scope.tenantId)
  }
  if (!driver) {
    return NextResponse.json({ error: t('storage_s3.errors.integrationNotConfigured', 'S3 integration is not configured.') }, { status: 400 })
  }

  let pathPrefix: string
  try {
    // Optional call preserves compatibility with minimal test mocks; real S3StorageDriver exposes getPathPrefix().
    pathPrefix = normalizeS3PathPrefix(driver.getPathPrefix?.())
  } catch (error) {
    reportUploadError(error, 'storage_s3.upload_path_prefix_invalid')
    return NextResponse.json({ error: t('storage_s3.errors.integrationNotConfigured', 'S3 integration is not configured.') }, { status: 400 })
  }

  let uploadPrefix: string
  try {
    uploadPrefix = buildTenantS3UploadPrefix(scope.organizationId, scope.tenantId, pathPrefix)
  } catch (error) {
    reportUploadError(error, 'storage_s3.upload_prefix_scope_invalid')
    const errorKey = keyOverride !== null
      ? t('storage_s3.errors.keyOverrideAccessDenied', 'Access denied: key override is not scoped to this tenant.')
      : t('storage_s3.errors.keyAccessDenied', 'Access denied: key is not scoped to this tenant.')
    return NextResponse.json({ error: errorKey }, { status: 403 })
  }

  if (
    keyOverride !== null
    && (
      !isS3KeyWithinUploadPrefix(keyOverride, uploadPrefix)
      || !isS3KeyScopedToTenant(keyOverride, scope, pathPrefix)
    )
  ) {
    return NextResponse.json(
      { error: t('storage_s3.errors.keyOverrideAccessDenied', 'Access denied: key override is not scoped to this tenant.') },
      { status: 403 },
    )
  }

  const buffer = Buffer.from(await file.arrayBuffer())
  const safeName = sanitizeFileName(file.name)
  const trustedMimeType = detectAttachmentMimeType(buffer, safeName, file.type || null)
  if (isActiveContentAttachment(buffer, safeName, trustedMimeType)) {
    return NextResponse.json({ error: t('storage_s3.errors.activeContentBlocked', 'Active content uploads are not allowed.') }, { status: 400 })
  }

  const key =
    keyOverride ??
    `${uploadPrefix}${Date.now()}_${randomUUID().slice(0, 8)}_${safeName}`

  const attachmentDenial = await refuseAttachmentObject(request.ctx, key, t)
  if (attachmentDenial) return attachmentDenial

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
    // Backward-compatible fallback below when the attachments quota service is not registered.
  }
  let reservation: { id: string; leaseToken: string; expiresAt: Date } | null = null
  if (attachmentQuotaService) {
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
        bytes: buffer.length,
        source: 'storage_s3_upload',
        storageDriver: 's3',
        storagePath: key,
      })
      if (!recoveryScheduler) throw new Error('[internal] Storage quota recovery is unavailable.')
      await recoveryScheduler({
        reservationId: reservation.id,
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
      }, Math.max(1_000, reservation.expiresAt.getTime() - Date.now()))
      await attachmentQuotaService.beginStorage(reservation.id, reservation.leaseToken)
    } catch (error) {
      if (reservation) {
        await attachmentQuotaService.release(reservation.id, reservation.leaseToken).catch(() => {})
        reservation = null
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
  } else {
    let tenantUsageBytes: number
    try {
      tenantUsageBytes = await readTenantStorageUsageBytes(driver, scope.tenantId, scope.organizationId, pathPrefix)
    } catch (error) {
      reportUploadError(error, 'storage_s3.upload_quota_scan_failed')
      return NextResponse.json({ error: t('storage_s3.errors.quotaUnavailable', 'Storage quota accounting is unavailable.') }, { status: 500 })
    }
    if (willExceedAttachmentTenantQuota(tenantUsageBytes, buffer.length)) {
      return NextResponse.json({ error: t('storage_s3.errors.quotaExceeded', 'Attachment storage quota exceeded for this tenant.') }, { status: 413 })
    }
  }

  try {
    await driver.putObject(key, buffer, trustedMimeType)
    if (reservation) {
      await attachmentQuotaService!.markStored(reservation.id, reservation.leaseToken)
      await attachmentQuotaService!.completeStandalone(reservation.id, reservation.leaseToken, buffer.length)
    }
  } catch (error) {
    if (reservation) {
      const belongsToAnotherUpload = isStorageDriverError(error) && error.code === 'object_already_exists'
      try {
        if (!belongsToAnotherUpload) await driver.deleteStrict('', key)
        await attachmentQuotaService!.release(reservation.id, reservation.leaseToken)
      } catch {
        // Retain the reservation when object absence cannot be proven.
      }
    }
    return NextResponse.json({ error: t('storage_s3.errors.persistFailed', 'Failed to persist attachment.') }, { status: 500 })
  }

  return NextResponse.json({
    key,
    bucket: driver.getBucket(),
    size: buffer.length,
    contentType: trustedMimeType,
  })
}

export default POST

export const openApi: OpenApiRouteDoc = {
  tag: 'Storage',
  summary: 'Upload file to S3',
  methods: {
    POST: {
      summary: 'Upload a file directly to S3',
      description: 'Uploads a file to the configured S3 bucket. Requires storage_providers.manage feature.',
      requestBody: {
        contentType: 'multipart/form-data',
        schema: z.object({
          file: z.any().describe('File to upload'),
          key: z.string().optional().describe('Optional S3 key override (must be under [pathPrefix/]uploads/org_<orgId>/tenant_<tenantId>/)'),
          contentType: z.string().optional().describe('Optional client-provided content-type hint; the server derives the trusted MIME type.'),
        }),
      },
      responses: [{ status: 200, description: 'Upload result', schema: responseSchema }],
      errors: [
        { status: 409, description: 'Stored S3 credentials cannot be opened (with `code`), or the target storage key already exists (`error` only)', schema: z.object({ error: z.string(), code: z.string().optional() }) },
        { status: 503, description: 'Stored S3 credentials temporarily unreadable, or attachment ownership could not be verified', schema: z.object({ error: z.string() }) },
        { status: 400, description: 'Missing file, blocked file type, or S3 not configured', schema: z.object({ error: z.string() }) },
        { status: 401, description: 'Unauthorized', schema: z.object({ error: z.string() }) },
        { status: 403, description: 'Key override not scoped to this tenant, targets a reserved system partition, or belongs to an attachment', schema: z.object({ error: z.string() }) },
        { status: 413, description: 'Upload too large or tenant storage quota exceeded', schema: z.object({ error: z.string() }) },
      ],
    },
  },
}
