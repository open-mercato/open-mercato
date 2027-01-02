import { createHash, randomBytes } from 'node:crypto'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import {
  STORAGE_NAMESPACE_PATTERN,
  STORAGE_PROVIDER_SERVICE_DI_KEY,
  buildScopedStorageKey,
  sanitizeStorageFileName,
  type StorageObjectVisibility,
  type StorageProviderService,
} from '@open-mercato/shared/lib/storage/storage-service'
import type { AttachmentQuotaService } from '../../../../../lib/quota-service'
import {
  canRenderInlineAttachment,
  hasDangerousExecutableExtension,
  isActiveContentAttachment,
} from '../../../../../lib/security'
import { resolveAttachmentMaxBytes } from '../../../../../lib/upload-limits'
import { refuseAttachmentStorageTarget } from '../../../../../lib/raw-object-http'
import {
  STORAGE_PROVIDERS_OPENAPI_TAG,
  createReservedPartitionDeniedResponse,
  hasReservedStoragePartitionTarget,
  mapStorageProviderHttpError,
  resolveStorageProviderRequest,
} from '../../../../../lib/storage-provider-http'

export const metadata = {
  path: '/storage-providers/[provider]/objects/signed-url',
  POST: { requireAuth: true, requireFeatures: ['storage_providers.manage'] },
}

type RouteContext = { params?: Promise<{ provider?: string }> | { provider?: string } }

const signedUrlRequestSchema = z.object({
  operation: z.enum(['upload', 'download']),
  key: z.string().trim().min(1).max(1024).optional(),
  namespace: z.string().trim().regex(STORAGE_NAMESPACE_PATTERN).optional(),
  fileName: z.string().trim().min(1).max(255).optional(),
  visibility: z.enum(['private', 'public']).optional().default('private'),
  expiresIn: z.number().int().min(60).max(604_800).optional().default(3600),
  contentType: z.string().max(255).optional(),
  size: z.number().int().nonnegative().optional(),
})

const signedUrlResponseSchema = z.object({
  url: z.string(),
  expiresAt: z.string(),
  key: z.string(),
  reservationId: z.string().optional(),
})

export async function POST(req: Request, ctx: RouteContext) {
  const { t } = await resolveTranslations()
  const resolved = await resolveStorageProviderRequest(req, t)
  if (!resolved.ok) return resolved.response

  const params = ctx.params instanceof Promise ? await ctx.params : ctx.params
  const provider = params?.provider?.trim()
  if (!provider) {
    return NextResponse.json({ error: t('attachments.storageProviders.errors.providerRequired', 'Storage provider is required.') }, { status: 400 })
  }

  const json = await req.json().catch(() => null)
  if (json && typeof json === 'object') {
    const rawBody = json as Record<string, unknown>
    if (
      hasReservedStoragePartitionTarget({
        namespace: typeof rawBody.namespace === 'string' ? rawBody.namespace : undefined,
        key: typeof rawBody.key === 'string' ? rawBody.key : undefined,
      })
    ) {
      return createReservedPartitionDeniedResponse(t)
    }
  }
  const parsed = signedUrlRequestSchema.safeParse(json)
  if (!parsed.success) {
    return NextResponse.json({ error: t('attachments.storageProviders.errors.invalidRequest', 'Invalid signed URL request.') }, { status: 400 })
  }

  const { operation, expiresIn, contentType, size, namespace, fileName, visibility } = parsed.data
  if (operation === 'download' && parsed.data.key) {
    const downloadDenial = await refuseAttachmentStorageTarget(resolved.ctx, { key: parsed.data.key, namespace }, t)
    if (downloadDenial) return downloadDenial
  }

  try {
    const storage = resolved.ctx.container.resolve<StorageProviderService>(STORAGE_PROVIDER_SERVICE_DI_KEY)
    const client = await storage.forProvider(provider, {
      scope: resolved.ctx.scope,
      namespace,
      isSuperAdmin: resolved.ctx.isSuperAdmin,
    })

    if (!client.capabilities.signedUrls) {
      return NextResponse.json(
        {
          error: t('attachments.storageProviders.errors.capabilityUnsupported', 'This storage provider does not support signed URLs.'),
          code: 'STORAGE_CAPABILITY_UNSUPPORTED',
        },
        { status: 501 },
      )
    }

    if (operation === 'download') {
      if (!parsed.data.key) {
        return NextResponse.json({ error: t('attachments.storageProviders.errors.invalidRequest', 'Object key is required for download.') }, { status: 400 })
      }
      const safeDownloadContentType = contentType
        ? (canRenderInlineAttachment(contentType) ? contentType.trim().toLowerCase() : 'application/octet-stream')
        : undefined
      const signed = await client.getSignedUrl({
        key: parsed.data.key,
        namespace,
        operation: 'download',
        expiresInSeconds: expiresIn,
        contentType: safeDownloadContentType,
      })
      return NextResponse.json({
        url: signed.url,
        expiresAt: signed.expiresAt.toISOString(),
        key: parsed.data.key,
      })
    }

    // operation === 'upload': server-fenced relay enforcing MIME/executable checks, size bounds & tenant quota
    if (!namespace || !fileName) {
      return NextResponse.json(
        { error: t('attachments.storageProviders.errors.invalidRequest', 'namespace and fileName are required for upload.') },
        { status: 400 },
      )
    }
    const safeFileName = sanitizeStorageFileName(fileName)
    if (hasDangerousExecutableExtension(fileName) || hasDangerousExecutableExtension(safeFileName)) {
      return NextResponse.json(
        { error: t('attachments.errors.dangerousExecutable', 'Executable file types are not allowed.') },
        { status: 400 },
      )
    }
    if (
      isActiveContentAttachment(Buffer.alloc(0), fileName, contentType ?? null) ||
      isActiveContentAttachment(Buffer.alloc(0), safeFileName, contentType ?? null)
    ) {
      return NextResponse.json(
        { error: t('attachments.errors.activeContentBlocked', 'Active content uploads are not allowed.') },
        { status: 400 },
      )
    }

    const maxBytes = resolveAttachmentMaxBytes()
    const reservedBytes = size ?? maxBytes
    if (reservedBytes > maxBytes) {
      return NextResponse.json(
        { error: t('attachments.errors.maxUploadSize', 'Attachment exceeds the maximum upload size.') },
        { status: 413 },
      )
    }

    let quotaService: AttachmentQuotaService | null = null
    let recoveryScheduler:
      | ((payload: { reservationId: string; tenantId: string; organizationId: string }, delayMs: number) => Promise<void>)
      | null = null
    try {
      quotaService = resolved.ctx.container.resolve<AttachmentQuotaService>('attachmentQuotaService')
    } catch {
      quotaService = null
    }
    try {
      recoveryScheduler = resolved.ctx.container.resolve('attachmentQuotaRecoveryScheduler')
    } catch {
      recoveryScheduler = null
    }
    if (!quotaService) {
      return NextResponse.json(
        { error: t('attachments.errors.quotaUnavailable', 'Storage quota accounting is unavailable.') },
        { status: 500 },
      )
    }

    const targetKey = buildScopedStorageKey({
      namespace,
      visibility: visibility as StorageObjectVisibility,
      scope: resolved.ctx.scope,
      fileName: safeFileName,
    })
    const uploadDenial = await refuseAttachmentStorageTarget(resolved.ctx, { key: targetKey, namespace }, t)
    if (uploadDenial) return uploadDenial

    const uploadToken = randomBytes(32).toString('base64url')
    const tokenHash = createHash('sha256').update(uploadToken).digest('hex')
    const reservation = await quotaService.reserve({
      tenantId: resolved.ctx.scope.tenantId,
      organizationId: resolved.ctx.scope.organizationId,
      bytes: reservedBytes,
      source: 'storage_service',
      storageDriver: client.providerKey,
      storagePath: targetKey,
      partitionCode: namespace,
      uploadTokenHash: tokenHash,
      ttlMs: expiresIn * 1000,
    })

    if (recoveryScheduler) {
      await recoveryScheduler(
        {
          reservationId: reservation.id,
          tenantId: resolved.ctx.scope.tenantId,
          organizationId: resolved.ctx.scope.organizationId,
        },
        Math.max(1_000, reservation.expiresAt.getTime() - Date.now()),
      ).catch(() => undefined)
    }

    const relayUrl = new URL(
      `/api/storage-providers/${encodeURIComponent(client.providerKey)}/objects/signed-upload/${uploadToken}`,
      req.url,
    ).toString()

    return NextResponse.json({
      url: relayUrl,
      expiresAt: reservation.expiresAt.toISOString(),
      key: targetKey,
      reservationId: reservation.id,
    })
  } catch (error) {
    return mapStorageProviderHttpError(error, t, { provider, operation: 'signed-url' })
  }
}

export default POST

export const openApi: OpenApiRouteDoc = {
  tag: STORAGE_PROVIDERS_OPENAPI_TAG,
  summary: 'Generate signed download URL or server-fenced signed upload URL',
  methods: {
    POST: {
      summary: 'Create a signed download URL or fenced one-time upload relay URL',
      requestBody: { contentType: 'application/json', schema: signedUrlRequestSchema },
      responses: [{ status: 200, description: 'Signed URL generated', schema: signedUrlResponseSchema }],
      errors: [
        { status: 400, description: 'Invalid payload', schema: z.object({ error: z.string() }) },
        { status: 401, description: 'Unauthorized', schema: z.object({ error: z.string() }) },
        { status: 403, description: 'Access denied, or the object belongs to an attachment', schema: z.object({ error: z.string() }) },
        { status: 413, description: 'Upload limit or quota exceeded', schema: z.object({ error: z.string() }) },
        { status: 501, description: 'Provider does not support signed URLs', schema: z.object({ error: z.string(), code: z.string() }) },
        { status: 503, description: 'Attachment ownership could not be verified', schema: z.object({ error: z.string(), code: z.string() }) },
      ],
    },
  },
}
