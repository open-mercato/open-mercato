import path from 'node:path'
import { Readable } from 'node:stream'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
import {
  STORAGE_PROVIDER_SERVICE_DI_KEY,
  type StorageProviderService,
} from '@open-mercato/shared/lib/storage/storage-service'
import {
  buildAttachmentContentDisposition,
  canRenderInlineAttachment,
  detectAttachmentMimeType,
} from '../../../../../lib/security'
import { refuseAttachmentStorageTarget } from '../../../../../lib/raw-object-http'
import {
  STORAGE_PROVIDERS_OPENAPI_TAG,
  createReservedPartitionDeniedResponse,
  hasReservedStoragePartitionTarget,
  mapStorageProviderHttpError,
  resolveStorageProviderRequest,
} from '../../../../../lib/storage-provider-http'

export const metadata = {
  path: '/storage-providers/[provider]/objects/download',
  GET: { requireAuth: true, requireFeatures: ['storage_providers.manage'] },
}

type RouteContext = { params?: Promise<{ provider?: string }> | { provider?: string } }

const querySchema = z.object({
  key: z.string().trim().min(1).max(1024),
  namespace: z.string().trim().min(1).max(64).optional(),
  download: z.string().optional(),
})

export async function GET(req: Request, ctx: RouteContext) {
  const { t } = await resolveTranslations()
  const resolved = await resolveStorageProviderRequest(req, t)
  if (!resolved.ok) return resolved.response

  const params = ctx.params instanceof Promise ? await ctx.params : ctx.params
  const provider = params?.provider?.trim()
  if (!provider) {
    return NextResponse.json({ error: t('attachments.storageProviders.errors.providerRequired', 'Storage provider is required.') }, { status: 400 })
  }

  const url = new URL(req.url)
  const parsed = querySchema.safeParse({
    key: url.searchParams.get('key') ?? '',
    namespace: url.searchParams.get('namespace') ?? undefined,
    download: url.searchParams.get('download') ?? undefined,
  })
  if (!parsed.success) {
    return NextResponse.json({ error: t('attachments.storageProviders.errors.invalidRequest', 'Object key is required.') }, { status: 400 })
  }
  if (hasReservedStoragePartitionTarget({ namespace: parsed.data.namespace, key: parsed.data.key })) {
    return createReservedPartitionDeniedResponse(t)
  }
  const attachmentDenial = await refuseAttachmentStorageTarget(resolved.ctx, parsed.data, t)
  if (attachmentDenial) return attachmentDenial

  const forceDownload = parseBooleanWithDefault(parsed.data.download, true)
  const fileName = path.posix.basename(parsed.data.key)

  try {
    const storage = resolved.ctx.container.resolve<StorageProviderService>(STORAGE_PROVIDER_SERVICE_DI_KEY)
    const client = await storage.forProvider(provider, {
      scope: resolved.ctx.scope,
      namespace: parsed.data.namespace,
      isSuperAdmin: resolved.ctx.isSuperAdmin,
    })

    if (client.capabilities.streamingDownload && forceDownload) {
      const nodeStream = await client.getStream({
        key: parsed.data.key,
        namespace: parsed.data.namespace,
      })
      const webStream = Readable.toWeb(nodeStream) as ReadableStream
      return new NextResponse(webStream, {
        status: 200,
        headers: {
          'Content-Security-Policy': "default-src 'none'; sandbox",
          'Content-Type': 'application/octet-stream',
          'Content-Disposition': buildAttachmentContentDisposition(fileName, 'attachment'),
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'private, no-store',
        },
      })
    }

    const { buffer, contentType } = await client.getObject({
      key: parsed.data.key,
      namespace: parsed.data.namespace,
    })
    const safeMimeType = detectAttachmentMimeType(buffer, fileName, contentType ?? null)
    const renderInline = !forceDownload && canRenderInlineAttachment(safeMimeType)
    const disposition: 'attachment' | 'inline' = renderInline ? 'inline' : 'attachment'
    const responseContentType = renderInline ? safeMimeType : 'application/octet-stream'

    return new NextResponse(new Uint8Array(buffer), {
      status: 200,
      headers: {
        'Content-Security-Policy': "default-src 'none'; sandbox",
        'Content-Type': responseContentType,
        'Content-Length': String(buffer.length),
        'Content-Disposition': buildAttachmentContentDisposition(fileName, disposition),
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'private, no-store',
      },
    })
  } catch (error) {
    return mapStorageProviderHttpError(error, t, { provider, operation: 'download' })
  }
}

export default GET

export const openApi: OpenApiRouteDoc = {
  tag: STORAGE_PROVIDERS_OPENAPI_TAG,
  summary: 'Download scoped object from a storage provider',
  methods: {
    GET: {
      summary: 'Download or stream a tenant-scoped storage object',
      query: querySchema,
      responses: [{ status: 200, description: 'Object bytes', schema: z.any() }],
      errors: [
        { status: 400, description: 'Missing key', schema: z.object({ error: z.string() }) },
        { status: 401, description: 'Unauthorized', schema: z.object({ error: z.string() }) },
        { status: 403, description: 'Access denied, or the object belongs to an attachment', schema: z.object({ error: z.string() }) },
        { status: 404, description: 'Object missing', schema: z.object({ error: z.string(), code: z.string() }) },
        { status: 503, description: 'Attachment ownership could not be verified', schema: z.object({ error: z.string(), code: z.string() }) },
      ],
    },
  },
}
