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
import {
  canRenderInlineAttachment,
  detectAttachmentMimeType,
  hasDangerousExecutableExtension,
  isActiveContentAttachment,
} from '../../../../lib/security'
import {
  isMultipartRequestWithinUploadLimit,
  isMultipartUploadLimitError,
  parseMultipartFormDataWithinUploadLimit,
  resolveAttachmentMaxBytes,
} from '../../../../lib/upload-limits'
import { refuseAttachmentStorageTarget } from '../../../../lib/raw-object-http'
import {
  STORAGE_PROVIDERS_OPENAPI_TAG,
  createReservedPartitionDeniedResponse,
  isReservedSystemPartitionCode,
  mapStorageProviderHttpError,
  resolveStorageProviderRequest,
} from '../../../../lib/storage-provider-http'

export const metadata = {
  path: '/storage-providers/[provider]/objects',
  POST: { requireAuth: true, requireFeatures: ['storage_providers.manage'] },
}

type RouteContext = { params?: Promise<{ provider?: string }> | { provider?: string } }

const uploadResponseSchema = z.object({
  providerKey: z.string(),
  providerId: z.string(),
  key: z.string(),
  namespace: z.string(),
  fileName: z.string(),
  size: z.number().int(),
  contentType: z.string().optional(),
  visibility: z.enum(['private', 'public']),
  downloadUrl: z.string(),
  publicUrl: z.string().optional(),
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

  if (!isMultipartRequestWithinUploadLimit(req.headers.get('content-length'))) {
    return NextResponse.json(
      { error: t('attachments.errors.maxUploadSize', 'Attachment exceeds the maximum upload size.') },
      { status: 413 },
    )
  }

  const contentTypeHeader = req.headers.get('content-type') ?? ''
  if (!contentTypeHeader.includes('multipart/form-data')) {
    return NextResponse.json(
      { error: t('attachments.storageProviders.errors.multipartRequired', 'Expected multipart/form-data request.') },
      { status: 400 },
    )
  }

  let form: FormData
  try {
    form = await parseMultipartFormDataWithinUploadLimit(req)
  } catch (error) {
    if (isMultipartUploadLimitError(error)) {
      return NextResponse.json(
        { error: t('attachments.errors.maxUploadSize', 'Attachment exceeds the maximum upload size.') },
        { status: 413 },
      )
    }
    return NextResponse.json(
      { error: t('attachments.storageProviders.errors.invalidRequest', 'Invalid multipart upload payload.') },
      { status: 400 },
    )
  }

  const file = form.get('file') as File | null
  if (!file || typeof file.arrayBuffer !== 'function') {
    return NextResponse.json(
      { error: t('attachments.storageProviders.errors.fileRequired', 'file field is required.') },
      { status: 400 },
    )
  }

  const namespaceRaw = form.get('namespace')
  const namespace = typeof namespaceRaw === 'string' ? namespaceRaw.trim() : ''
  if (isReservedSystemPartitionCode(namespace)) {
    return createReservedPartitionDeniedResponse(t)
  }
  if (!STORAGE_NAMESPACE_PATTERN.test(namespace) || namespace === 'public') {
    return NextResponse.json(
      { error: t('attachments.storageProviders.errors.invalidNamespace', 'Invalid storage namespace.') },
      { status: 400 },
    )
  }

  const visibilityRaw = form.get('visibility')
  const visibilityStr = typeof visibilityRaw === 'string' && visibilityRaw.trim() ? visibilityRaw.trim() : 'private'
  if (visibilityStr !== 'private' && visibilityStr !== 'public') {
    return NextResponse.json(
      { error: t('attachments.storageProviders.errors.invalidVisibility', 'Visibility must be "private" or "public".') },
      { status: 400 },
    )
  }
  const visibility: StorageObjectVisibility = visibilityStr

  const fileNameOverride = form.get('fileName')
  const fileName =
    typeof fileNameOverride === 'string' && fileNameOverride.trim().length > 0
      ? fileNameOverride.trim()
      : file.name || 'upload'
  const safeFileName = sanitizeStorageFileName(fileName)

  if (hasDangerousExecutableExtension(fileName) || hasDangerousExecutableExtension(safeFileName)) {
    return NextResponse.json(
      { error: t('attachments.errors.dangerousExecutable', 'Executable file types are not allowed.') },
      { status: 400 },
    )
  }

  const maxBytes = resolveAttachmentMaxBytes()
  if (file.size > maxBytes) {
    return NextResponse.json(
      { error: t('attachments.errors.maxUploadSize', 'Attachment exceeds the maximum upload size.') },
      { status: 413 },
    )
  }

  const buffer = Buffer.from(await file.arrayBuffer())
  if (buffer.length > maxBytes) {
    return NextResponse.json(
      { error: t('attachments.errors.maxUploadSize', 'Attachment exceeds the maximum upload size.') },
      { status: 413 },
    )
  }

  const detectedMimeType = detectAttachmentMimeType(buffer, safeFileName, file.type || null)
  if (
    isActiveContentAttachment(buffer, fileName, detectedMimeType) ||
    isActiveContentAttachment(buffer, safeFileName, detectedMimeType)
  ) {
    return NextResponse.json(
      { error: t('attachments.errors.activeContentBlocked', 'Active content uploads are not allowed.') },
      { status: 400 },
    )
  }
  const storedContentType = canRenderInlineAttachment(detectedMimeType)
    ? detectedMimeType
    : 'application/octet-stream'

  try {
    const key = buildScopedStorageKey({ namespace, visibility, scope: resolved.ctx.scope, fileName: safeFileName })
    const attachmentDenial = await refuseAttachmentStorageTarget(resolved.ctx, { key, namespace }, t)
    if (attachmentDenial) return attachmentDenial

    const storage = resolved.ctx.container.resolve<StorageProviderService>(STORAGE_PROVIDER_SERVICE_DI_KEY)
    const client = await storage.forProvider(provider, {
      scope: resolved.ctx.scope,
      namespace,
      isSuperAdmin: resolved.ctx.isSuperAdmin,
    })
    const stored = await client.putObject({
      namespace,
      key,
      fileName: safeFileName,
      buffer,
      contentType: storedContentType,
      visibility,
    })
    return NextResponse.json(stored, { status: 201 })
  } catch (error) {
    return mapStorageProviderHttpError(error, t, { provider, operation: 'upload' })
  }
}

export default POST

export const openApi: OpenApiRouteDoc = {
  tag: STORAGE_PROVIDERS_OPENAPI_TAG,
  summary: 'Upload object to a storage provider',
  methods: {
    POST: {
      summary: 'Upload tenant-scoped object (private or public)',
      description: 'Uploads a file under the caller tenant/organization scope and namespace, returning downloadUrl and optional publicUrl when visibility is public.',
      responses: [{ status: 201, description: 'Object stored', schema: uploadResponseSchema }],
      errors: [
        { status: 400, description: 'Invalid payload or blocked file type', schema: z.object({ error: z.string() }) },
        { status: 401, description: 'Unauthorized', schema: z.object({ error: z.string() }) },
        { status: 403, description: 'Access denied, or the namespace is reserved or an attachment partition', schema: z.object({ error: z.string() }) },
        { status: 404, description: 'Provider not found', schema: z.object({ error: z.string() }) },
        { status: 413, description: 'Upload limit or quota exceeded', schema: z.object({ error: z.string() }) },
        { status: 503, description: 'Provider unavailable, Enterprise required, or attachment ownership could not be verified', schema: z.object({ error: z.string() }) },
      ],
    },
  },
}
