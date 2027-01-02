import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import {
  STORAGE_PROVIDER_SERVICE_DI_KEY,
  type StorageProviderService,
} from '@open-mercato/shared/lib/storage/storage-service'
import { refuseAttachmentStorageTarget } from '../../../../lib/raw-object-http'
import {
  STORAGE_PROVIDERS_OPENAPI_TAG,
  createReservedPartitionDeniedResponse,
  hasReservedStoragePartitionTarget,
  mapStorageProviderHttpError,
  resolveStorageProviderRequest,
} from '../../../../lib/storage-provider-http'

export const metadata = {
  path: '/storage-providers/[provider]/objects',
  DELETE: { requireAuth: true, requireFeatures: ['storage_providers.manage'] },
}

type RouteContext = { params?: Promise<{ provider?: string }> | { provider?: string } }

const deleteBodySchema = z.object({
  key: z.string().trim().min(1).max(1024),
  namespace: z.string().trim().min(1).max(64).optional(),
})

export async function DELETE(req: Request, ctx: RouteContext) {
  const { t } = await resolveTranslations()
  const resolved = await resolveStorageProviderRequest(req, t)
  if (!resolved.ok) return resolved.response

  const params = ctx.params instanceof Promise ? await ctx.params : ctx.params
  const provider = params?.provider?.trim()
  if (!provider) {
    return NextResponse.json({ error: t('attachments.storageProviders.errors.providerRequired', 'Storage provider is required.') }, { status: 400 })
  }

  const json = await req.json().catch(() => null)
  const parsed = deleteBodySchema.safeParse(json)
  if (!parsed.success) {
    return NextResponse.json({ error: t('attachments.storageProviders.errors.invalidRequest', 'Invalid delete payload.') }, { status: 400 })
  }
  if (hasReservedStoragePartitionTarget({ namespace: parsed.data.namespace, key: parsed.data.key })) {
    return createReservedPartitionDeniedResponse(t)
  }
  const attachmentDenial = await refuseAttachmentStorageTarget(resolved.ctx, parsed.data, t)
  if (attachmentDenial) return attachmentDenial

  try {
    const storage = resolved.ctx.container.resolve<StorageProviderService>(STORAGE_PROVIDER_SERVICE_DI_KEY)
    const client = await storage.forProvider(provider, {
      scope: resolved.ctx.scope,
      namespace: parsed.data.namespace,
      isSuperAdmin: resolved.ctx.isSuperAdmin,
    })
    await client.deleteObject({
      key: parsed.data.key,
      namespace: parsed.data.namespace,
    })
    return NextResponse.json({ ok: true })
  } catch (error) {
    return mapStorageProviderHttpError(error, t, { provider, operation: 'delete' })
  }
}

export default DELETE

export const openApi: OpenApiRouteDoc = {
  tag: STORAGE_PROVIDERS_OPENAPI_TAG,
  summary: 'Delete scoped object from a storage provider',
  methods: {
    DELETE: {
      summary: 'Delete tenant-scoped object idempotently',
      requestBody: { contentType: 'application/json', schema: deleteBodySchema },
      responses: [{ status: 200, description: 'Object deleted', schema: z.object({ ok: z.literal(true) }) }],
      errors: [
        { status: 400, description: 'Invalid payload', schema: z.object({ error: z.string() }) },
        { status: 401, description: 'Unauthorized', schema: z.object({ error: z.string() }) },
        { status: 403, description: 'Access denied, or the object belongs to an attachment', schema: z.object({ error: z.string() }) },
        { status: 503, description: 'Attachment ownership could not be verified', schema: z.object({ error: z.string(), code: z.string() }) },
      ],
    },
  },
}
