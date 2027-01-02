import { createHash } from 'node:crypto'
import path from 'node:path'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { resolveStorageProvider } from '@open-mercato/shared/lib/storage/storage-host'
import {
  isPublicStorageKey,
  signStoragePublicToken,
  resolveProviderPublicBaseUrl,
} from '@open-mercato/shared/lib/storage/storage-service'
import type { AttachmentQuotaService } from '../../../../../../lib/quota-service'
import {
  canRenderInlineAttachment,
  detectAttachmentMimeType,
  hasDangerousExecutableExtension,
  isActiveContentAttachment,
} from '../../../../../../lib/security'
import { refuseAttachmentStorageTarget } from '../../../../../../lib/raw-object-http'
import {
  STORAGE_PROVIDERS_OPENAPI_TAG,
  StorageUploadBodyTooLargeError,
  createReservedPartitionDeniedResponse,
  hasReservedStoragePartitionTarget,
  mapStorageProviderHttpError,
  readBoundedStorageUploadBody,
} from '../../../../../../lib/storage-provider-http'

export const metadata = {
  path: '/storage-providers/[provider]/objects/signed-upload/[token]',
  PUT: { requireAuth: false },
}

type RouteContext = {
  params?: Promise<{ provider?: string; token?: string }> | { provider?: string; token?: string }
}

export async function PUT(req: Request, ctx: RouteContext) {
  const { t } = await resolveTranslations()
  const params = ctx.params instanceof Promise ? await ctx.params : ctx.params
  const provider = params?.provider?.trim() ?? ''
  const token = params?.token?.trim() ?? ''
  if (!provider || !token) {
    return NextResponse.json(
      { error: t('attachments.storageProviders.errors.invalidRequest', 'Provider and upload token are required.') },
      { status: 400 },
    )
  }

  const container = await createRequestContainer()
  let quotaService: AttachmentQuotaService | null = null
  try {
    quotaService = container.resolve<AttachmentQuotaService>('attachmentQuotaService')
  } catch {
    quotaService = null
  }
  if (!quotaService) {
    return NextResponse.json(
      { error: t('attachments.errors.quotaUnavailable', 'Storage quota accounting is unavailable.') },
      { status: 500 },
    )
  }

  const tokenHash = createHash('sha256').update(token).digest('hex')
  const reservation = await quotaService.claimPendingByUploadTokenHash(tokenHash, undefined, {
    source: 'storage_service',
    storageDriver: provider,
  })
  if (!reservation || reservation.source !== 'storage_service' || reservation.storageDriver !== provider) {
    return NextResponse.json(
      { error: t('attachments.storageProviders.errors.uploadTokenInvalid', 'Upload token is invalid or expired.') },
      { status: 410 },
    )
  }
  const scope = { tenantId: reservation.tenantId, organizationId: reservation.organizationId }
  const partitionCode = reservation.partitionCode ?? 'storage'
  const targetDenial = hasReservedStoragePartitionTarget({ namespace: partitionCode, key: reservation.storagePath })
    ? createReservedPartitionDeniedResponse(t)
    : await refuseAttachmentStorageTarget({ container, scope }, { key: reservation.storagePath, namespace: partitionCode }, t)
  if (targetDenial) {
    await quotaService.release(reservation.id, reservation.leaseToken).catch((error: unknown) => {
      getTelemetryRuntime()?.reportError(error, {
        module: 'attachments',
        code: 'attachments.signed_upload_quota_release_failed',
        attributes: { tenantId: reservation.tenantId, reservationId: reservation.id },
      })
    })
    return targetDenial
  }

  const declaredLengthHeader = req.headers.get('content-length')
  const declaredLength = declaredLengthHeader == null ? null : Number(declaredLengthHeader)
  if (declaredLength !== null && Number.isFinite(declaredLength) && declaredLength > reservation.reservedBytes) {
    await quotaService.release(reservation.id, reservation.leaseToken).catch(() => undefined)
    return NextResponse.json(
      { error: t('attachments.errors.maxUploadSize', 'Upload exceeds the reserved size.') },
      { status: 413 },
    )
  }

  let buffer: Buffer
  try {
    buffer = await readBoundedStorageUploadBody(req, reservation.reservedBytes)
  } catch (error) {
    await quotaService.release(reservation.id, reservation.leaseToken).catch(() => undefined)
    if (error instanceof StorageUploadBodyTooLargeError) {
      return NextResponse.json(
        { error: t('attachments.errors.maxUploadSize', 'Upload exceeds the reserved size.') },
        { status: 413 },
      )
    }
    return NextResponse.json({ error: t('attachments.storageProviders.errors.invalidRequest', 'Failed to read upload body.') }, { status: 400 })
  }

  const fileName = path.posix.basename(reservation.storagePath)
  if (hasDangerousExecutableExtension(fileName)) {
    await quotaService.release(reservation.id, reservation.leaseToken).catch(() => undefined)
    return NextResponse.json(
      { error: t('attachments.errors.dangerousExecutable', 'Executable file types are not allowed.') },
      { status: 400 },
    )
  }

  const detectedMimeType = detectAttachmentMimeType(buffer, fileName, req.headers.get('content-type'))
  if (isActiveContentAttachment(buffer, fileName, detectedMimeType)) {
    await quotaService.release(reservation.id, reservation.leaseToken).catch(() => undefined)
    return NextResponse.json(
      { error: t('attachments.errors.activeContentBlocked', 'Active content uploads are not allowed.') },
      { status: 400 },
    )
  }
  const contentType = canRenderInlineAttachment(detectedMimeType)
    ? detectedMimeType
    : 'application/octet-stream'

  let objectStored = false
  try {
    const driver = await resolveStorageProvider(provider, {
      scope,
      namespace: reservation.partitionCode ?? undefined,
      env: process.env,
    })
    const stored = await driver.store({
      partitionCode,
      orgId: reservation.organizationId,
      tenantId: reservation.tenantId,
      fileName,
      buffer,
      storagePath: reservation.storagePath,
      contentType,
    })
    objectStored = true
    await quotaService.markStored(reservation.id, reservation.leaseToken)
    await quotaService.completeStandalone(reservation.id, reservation.leaseToken, buffer.length)

    const isPublic = isPublicStorageKey(stored.storagePath)
    let publicUrl: string | undefined
    if (isPublic) {
      const cdnBase = resolveProviderPublicBaseUrl(provider, process.env)
      if (cdnBase) {
        publicUrl = `${cdnBase}/${stored.storagePath.split('/').map(encodeURIComponent).join('/')}`
      } else {
        const publicToken = signStoragePublicToken(
          {
            p: provider,
            k: stored.storagePath,
            t: reservation.tenantId,
            o: reservation.organizationId,
            c: contentType,
            n: fileName,
          },
          process.env,
        )
        publicUrl = `/api/storage-providers/public/${publicToken}/${encodeURIComponent(fileName)}`
      }
    }

    return NextResponse.json(
      {
        providerKey: provider,
        key: stored.storagePath,
        size: buffer.length,
        contentType,
        visibility: isPublic ? 'public' : 'private',
        downloadUrl: `/api/storage-providers/${encodeURIComponent(provider)}/objects/download?key=${encodeURIComponent(stored.storagePath)}`,
        ...(publicUrl ? { publicUrl } : {}),
      },
      { status: 200 },
    )
  } catch (error) {
    if (!objectStored) {
      await quotaService.release(reservation.id, reservation.leaseToken).catch(() => undefined)
    }
    return mapStorageProviderHttpError(error, t, { provider, operation: 'signed-upload' })
  }
}

export default PUT

export const openApi: OpenApiRouteDoc = {
  tag: STORAGE_PROVIDERS_OPENAPI_TAG,
  summary: 'Complete server-fenced signed upload',
  methods: {
    PUT: {
      summary: 'Upload object bytes using a one-time fenced upload token',
      responses: [{ status: 200, description: 'Upload completed', schema: z.record(z.string(), z.unknown()) }],
      errors: [
        { status: 400, description: 'Blocked file type or invalid payload', schema: z.object({ error: z.string() }) },
        { status: 403, description: 'Reserved storage partition or attachment object denied', schema: z.object({ error: z.string(), code: z.string().optional() }) },
        { status: 410, description: 'Invalid or expired upload token', schema: z.object({ error: z.string() }) },
        { status: 413, description: 'Reserved upload size exceeded', schema: z.object({ error: z.string() }) },
        { status: 503, description: 'Attachment ownership could not be verified; the reservation is released, so request a new signed upload', schema: z.object({ error: z.string(), code: z.string() }) },
      ],
    },
  },
}
