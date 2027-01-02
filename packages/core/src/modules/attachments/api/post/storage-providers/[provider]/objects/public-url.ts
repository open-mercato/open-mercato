import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import {
  STORAGE_PROVIDER_SERVICE_DI_KEY,
  sanitizeStorageFileName,
  type StorageProviderService,
} from '@open-mercato/shared/lib/storage/storage-service'
import {
  hasDangerousExecutableExtension,
  isActiveContentAttachment,
} from '../../../../../lib/security'
import { refuseAttachmentStorageTarget } from '../../../../../lib/raw-object-http'
import {
  STORAGE_PROVIDERS_OPENAPI_TAG,
  createReservedPartitionDeniedResponse,
  isReservedStoragePath,
  mapStorageProviderHttpError,
  resolveStorageProviderRequest,
} from '../../../../../lib/storage-provider-http'

export const metadata = {
  path: '/storage-providers/[provider]/objects/public-url',
  POST: { requireAuth: true, requireFeatures: ['storage_providers.manage'] },
}

type RouteContext = { params?: Promise<{ provider?: string }> | { provider?: string } }

const bodySchema = z.object({
  key: z.string().trim().min(1).max(1024),
  fileName: z.string().trim().min(1).max(255).optional(),
  expiresInSeconds: z.number().int().min(60).max(31_536_000).optional(),
  mode: z.enum(['app', 'cdn']).optional(),
})

const responseSchema = z.object({
  url: z.string(),
  mode: z.enum(['app', 'cdn']),
  expiresAt: z.string().optional(),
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
  const parsed = bodySchema.safeParse(json)
  if (!parsed.success) {
    return NextResponse.json({ error: t('attachments.storageProviders.errors.invalidRequest', 'Invalid payload.') }, { status: 400 })
  }
  if (isReservedStoragePath(parsed.data.key)) {
    return createReservedPartitionDeniedResponse(t)
  }
  const attachmentDenial = await refuseAttachmentStorageTarget(resolved.ctx, { key: parsed.data.key }, t)
  if (attachmentDenial) return attachmentDenial

  let safeFileName: string | undefined
  if (parsed.data.fileName !== undefined) {
    safeFileName = sanitizeStorageFileName(parsed.data.fileName)
    if (hasDangerousExecutableExtension(parsed.data.fileName) || hasDangerousExecutableExtension(safeFileName)) {
      return NextResponse.json(
        { error: t('attachments.errors.dangerousExecutable', 'Executable file types are not allowed.') },
        { status: 400 },
      )
    }
    if (
      isActiveContentAttachment(Buffer.alloc(0), parsed.data.fileName, null) ||
      isActiveContentAttachment(Buffer.alloc(0), safeFileName, null)
    ) {
      return NextResponse.json(
        { error: t('attachments.errors.activeContentBlocked', 'Active content uploads are not allowed.') },
        { status: 400 },
      )
    }
  }

  try {
    const storage = resolved.ctx.container.resolve<StorageProviderService>(STORAGE_PROVIDER_SERVICE_DI_KEY)
    const client = await storage.forProvider(provider, {
      scope: resolved.ctx.scope,
      isSuperAdmin: resolved.ctx.isSuperAdmin,
    })
    const result = client.getPublicUrl({
      key: parsed.data.key,
      fileName: safeFileName,
      expiresInSeconds: parsed.data.expiresInSeconds,
      mode: parsed.data.mode,
    })
    return NextResponse.json({
      url: result.url,
      mode: result.mode,
      ...(result.expiresAt ? { expiresAt: result.expiresAt.toISOString() } : {}),
    })
  } catch (error) {
    return mapStorageProviderHttpError(error, t, { provider, operation: 'public-url' })
  }
}

export default POST

export const openApi: OpenApiRouteDoc = {
  tag: STORAGE_PROVIDERS_OPENAPI_TAG,
  summary: 'Mint public capability URL for a public storage object',
  methods: {
    POST: {
      summary: 'Generate a public URL for an object stored with visibility: public',
      requestBody: { contentType: 'application/json', schema: bodySchema },
      responses: [{ status: 200, description: 'Public URL generated', schema: responseSchema }],
      errors: [
        { status: 400, description: 'Invalid payload', schema: z.object({ error: z.string() }) },
        { status: 401, description: 'Unauthorized', schema: z.object({ error: z.string() }) },
        { status: 403, description: 'Private object, cross-tenant key or attachment object rejected', schema: z.object({ error: z.string() }) },
        { status: 503, description: 'Attachment ownership could not be verified', schema: z.object({ error: z.string(), code: z.string() }) },
      ],
    },
  },
}
