import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import {
  STORAGE_PROVIDER_SERVICE_DI_KEY,
  type StorageProviderService,
} from '@open-mercato/shared/lib/storage/storage-service'
import {
  STORAGE_PROVIDERS_OPENAPI_TAG,
  mapStorageProviderHttpError,
  resolveStorageProviderRequest,
} from '../../../../lib/storage-provider-http'

export const metadata = {
  path: '/storage-providers/[provider]/probe',
  POST: { requireAuth: true, requireFeatures: ['storage_providers.manage'] },
}

type RouteContext = { params?: Promise<{ provider?: string }> | { provider?: string } }

const probeResponseSchema = z.object({
  providerKey: z.string(),
  ok: z.boolean(),
  code: z.string().optional(),
  detail: z.string().optional(),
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

  try {
    const storage = resolved.ctx.container.resolve<StorageProviderService>(STORAGE_PROVIDER_SERVICE_DI_KEY)
    const client = await storage.forProvider(provider, {
      scope: resolved.ctx.scope,
      isSuperAdmin: resolved.ctx.isSuperAdmin,
    })
    const result = await client.probe(req.signal)
    return NextResponse.json(
      {
        providerKey: client.providerKey,
        ok: result.ok,
        ...(result.code ? { code: result.code } : {}),
        ...(result.detail ? { detail: result.detail } : {}),
      },
      { status: result.ok ? 200 : 503 },
    )
  } catch (error) {
    return mapStorageProviderHttpError(error, t, { provider, operation: 'probe' })
  }
}

export default POST

export const openApi: OpenApiRouteDoc = {
  tag: STORAGE_PROVIDERS_OPENAPI_TAG,
  summary: 'Probe storage provider connectivity',
  methods: {
    POST: {
      summary: 'Non-destructive storage provider connectivity and credentials health check',
      responses: [{ status: 200, description: 'Provider healthy', schema: probeResponseSchema }],
      errors: [
        { status: 401, description: 'Unauthorized', schema: z.object({ error: z.string() }) },
        { status: 404, description: 'Provider not found', schema: z.object({ error: z.string() }) },
        { status: 503, description: 'Provider probe failed or Enterprise required', schema: probeResponseSchema },
      ],
    },
  },
}
