import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import {
  getDefaultStorageProviderKey,
  getStorageProviderCatalogAsync,
  isEnterpriseStorageEnabled,
} from '@open-mercato/shared/lib/storage/storage-host'
import { getAttachmentStoragePolicy } from '../../lib/drivers/storageValidation'
import {
  STORAGE_PROVIDERS_OPENAPI_TAG,
  canViewStorageProviderCatalog,
} from '../../lib/storage-provider-http'

export const metadata = {
  path: '/storage-providers',
  GET: { requireAuth: true },
}

const catalogResponseSchema = z.object({
  items: z.array(z.record(z.string(), z.unknown())),
  defaultProviderKey: z.string(),
  enterpriseEnabled: z.boolean(),
  policy: z.enum(['legacy', 'strict']),
})

export async function GET(req: Request) {
  const { t } = await resolveTranslations()
  const auth = await getAuthFromRequest(req)
  if (!auth?.sub || !auth.tenantId) {
    return NextResponse.json({ error: t('api.errors.unauthorized', 'Unauthorized') }, { status: 401 })
  }
  const container = await createRequestContainer()
  const allowed = await canViewStorageProviderCatalog(container, auth, auth.orgId ?? null)
  if (!allowed) {
    return NextResponse.json({ error: t('api.errors.forbidden', 'Forbidden') }, { status: 403 })
  }

  const items = await getStorageProviderCatalogAsync(process.env)
  let policy: 'legacy' | 'strict' = 'legacy'
  try {
    policy = getAttachmentStoragePolicy()
  } catch {
    policy = 'strict'
  }

  return NextResponse.json({
    items,
    defaultProviderKey: getDefaultStorageProviderKey(process.env),
    enterpriseEnabled: isEnterpriseStorageEnabled(process.env),
    policy,
  })
}

export default GET

export const openApi: OpenApiRouteDoc = {
  tag: STORAGE_PROVIDERS_OPENAPI_TAG,
  summary: 'List registered storage providers',
  methods: {
    GET: {
      summary: 'List sanitized storage provider catalog',
      description: 'Returns registered storage providers, capabilities, edition/env status, and non-secret config field descriptors.',
      responses: [{ status: 200, description: 'Storage provider catalog', schema: catalogResponseSchema }],
      errors: [
        { status: 401, description: 'Unauthorized', schema: z.object({ error: z.string() }) },
        { status: 403, description: 'Forbidden', schema: z.object({ error: z.string() }) },
      ],
    },
  },
}
