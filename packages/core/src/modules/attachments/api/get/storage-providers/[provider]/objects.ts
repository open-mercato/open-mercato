import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import {
  STORAGE_NAMESPACE_PATTERN,
  STORAGE_PROVIDER_SERVICE_DI_KEY,
  type StorageProviderService,
} from '@open-mercato/shared/lib/storage/storage-service'
import { omitAttachmentObjects, refuseAttachmentPrefix } from '../../../../lib/raw-object-http'
import {
  STORAGE_PROVIDERS_OPENAPI_TAG,
  createReservedPartitionDeniedResponse,
  isReservedSystemPartitionCode,
  mapStorageProviderHttpError,
  resolveStorageProviderRequest,
} from '../../../../lib/storage-provider-http'

export const metadata = {
  path: '/storage-providers/[provider]/objects',
  GET: { requireAuth: true, requireFeatures: ['storage_providers.manage'] },
}

type RouteContext = { params?: Promise<{ provider?: string }> | { provider?: string } }

const listQuerySchema = z.object({
  namespace: z.string().trim().regex(STORAGE_NAMESPACE_PATTERN),
  prefix: z.string().max(256).optional(),
  maxKeys: z.coerce.number().int().min(1).max(1000).optional().default(100),
  continuationToken: z.string().max(1024).optional(),
})

const listResponseSchema = z.object({
  providerKey: z.string(),
  namespace: z.string(),
  files: z.array(
    z.object({
      key: z.string(),
      size: z.number(),
      lastModified: z.string(),
    }),
  ),
  truncated: z.boolean(),
  nextContinuationToken: z.string().optional(),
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
  const rawNamespace = url.searchParams.get('namespace') ?? ''
  if (isReservedSystemPartitionCode(rawNamespace)) {
    return createReservedPartitionDeniedResponse(t)
  }
  const parsed = listQuerySchema.safeParse({
    namespace: rawNamespace,
    prefix: url.searchParams.get('prefix') ?? undefined,
    maxKeys: url.searchParams.get('maxKeys') ?? undefined,
    continuationToken: url.searchParams.get('continuationToken') ?? undefined,
  })
  if (!parsed.success) {
    return NextResponse.json({ error: t('attachments.storageProviders.errors.invalidRequest', 'Invalid list query parameters.') }, { status: 400 })
  }
  const { tenantId, organizationId } = resolved.ctx.scope
  const storedPrefix = `${parsed.data.namespace}/org_${organizationId}/tenant_${tenantId}/`
  const attachmentDenial = await refuseAttachmentPrefix(resolved.ctx, storedPrefix, t)
  if (attachmentDenial) return attachmentDenial

  try {
    const storage = resolved.ctx.container.resolve<StorageProviderService>(STORAGE_PROVIDER_SERVICE_DI_KEY)
    const client = await storage.forProvider(provider, {
      scope: resolved.ctx.scope,
      namespace: parsed.data.namespace,
      isSuperAdmin: resolved.ctx.isSuperAdmin,
    })
    const listed = await client.listObjects({
      namespace: parsed.data.namespace,
      prefix: parsed.data.prefix,
      maxKeys: parsed.data.maxKeys,
      continuationToken: parsed.data.continuationToken,
    })
    const visible = await omitAttachmentObjects(resolved.ctx, listed.files, t)
    if (!visible.ok) return visible.response
    return NextResponse.json({
      providerKey: client.providerKey,
      namespace: parsed.data.namespace,
      files: visible.files.map((file) => ({
        key: file.key,
        size: file.size,
        lastModified: file.lastModified instanceof Date ? file.lastModified.toISOString() : String(file.lastModified),
      })),
      truncated: listed.truncated,
      ...(listed.nextContinuationToken ? { nextContinuationToken: listed.nextContinuationToken } : {}),
    })
  } catch (error) {
    return mapStorageProviderHttpError(error, t, { provider, operation: 'list' })
  }
}

export default GET

export const openApi: OpenApiRouteDoc = {
  tag: STORAGE_PROVIDERS_OPENAPI_TAG,
  summary: 'List scoped objects in a storage provider',
  methods: {
    GET: {
      summary: 'List objects under caller tenant/org and namespace',
      description: 'Objects that belong to attachments are omitted, so a page can hold fewer entries than requested.',
      query: listQuerySchema,
      responses: [{ status: 200, description: 'Scoped object list', schema: listResponseSchema }],
      errors: [
        { status: 400, description: 'Invalid query', schema: z.object({ error: z.string() }) },
        { status: 401, description: 'Unauthorized', schema: z.object({ error: z.string() }) },
        { status: 403, description: 'Access denied, or the namespace is reserved or an attachment partition', schema: z.object({ error: z.string() }) },
        { status: 501, description: 'Capability unsupported', schema: z.object({ error: z.string(), code: z.string() }) },
        { status: 503, description: 'Attachment ownership could not be verified', schema: z.object({ error: z.string(), code: z.string() }) },
      ],
    },
  },
}
