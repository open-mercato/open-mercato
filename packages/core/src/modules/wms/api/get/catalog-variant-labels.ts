import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import type { QueryEngine } from '@open-mercato/shared/lib/query/types'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { organizationScopeRequiredResponse } from '@open-mercato/shared/lib/auth/organizationScope'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { resolveSingleOrganizationIdOrDeny } from '@open-mercato/core/modules/directory/utils/organizationScopeFilter'
import {
  CATALOG_VARIANT_LABEL_TOO_MANY_IDS,
  catalogVariantLabelSchema,
  catalogVariantLabelsQuerySchema,
  parseCatalogVariantLabelsQuery,
  listCatalogVariantLabels,
} from '../../lib/listLabelLookup'

const logger = createLogger('wms')

export const metadata = {
  path: '/wms/catalog-variant-labels',
  requireAuth: true,
  requireFeatures: ['wms.view'],
}

const labelListSchema = z.object({
  items: z.array(catalogVariantLabelSchema),
  total: z.number().int().nonnegative(),
  totalPages: z.number().int().nonnegative(),
})

const errorSchema = z.object({ error: z.string() })

export async function GET(request: Request) {
  let translate = (key: string, fallback?: string) => fallback ?? key
  try {
    translate = (await resolveTranslations()).translate
    let query: ReturnType<typeof parseCatalogVariantLabelsQuery>
    try {
      query = parseCatalogVariantLabelsQuery(new URL(request.url).searchParams)
    } catch (error) {
      if (!(error instanceof z.ZodError)) throw error
      const details = error.issues.map((issue) => {
        if (issue.message !== CATALOG_VARIANT_LABEL_TOO_MANY_IDS) return issue
        return { ...issue, message: translate(CATALOG_VARIANT_LABEL_TOO_MANY_IDS, 'Too many ids') }
      })
      return NextResponse.json({
        error: translate('wms.errors.validationFailed', 'Validation failed'),
        details,
      }, { status: 400 })
    }
    const auth = await getAuthFromRequest(request)
    if (!auth?.tenantId) {
      return NextResponse.json({ error: translate('wms.errors.unauthorized', 'Unauthorized') }, { status: 401 })
    }

    const container = await createRequestContainer()
    const scope = await resolveOrganizationScopeForRequest({ auth, request, container })
    const organizationId = resolveSingleOrganizationIdOrDeny(scope, auth)
    if (!organizationId) return organizationScopeRequiredResponse()

    const page = await listCatalogVariantLabels(
      container.resolve<QueryEngine>('queryEngine'),
      { tenantId: auth.tenantId, organizationId },
      query,
    )
    return NextResponse.json(labelListSchema.parse(page))
  } catch (error) {
    if (isCrudHttpError(error)) return NextResponse.json(error.body, { status: error.status })
    logger.error('catalog variant label lookup failed', { err: error })
    reportTelemetryError(error, { module: 'wms', code: 'wms.catalog_variant_labels_lookup_failed' })
    return NextResponse.json({
      error: translate('wms.errors.internalServerError', 'Internal server error'),
    }, { status: 500 })
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'WMS',
  summary: 'Catalog variant labels',
  description:
    'Variant identity for WMS pickers and labels. Requires wms.view. Items contain only id, sku, name, and is_active. Catalog prices and other catalog fields are not returned. Tenant and organization come from the authenticated session.',
  methods: {
    GET: {
      summary: 'Search catalog variant labels',
      query: catalogVariantLabelsQuerySchema,
      responses: [
        { status: 200, description: 'Matching variant labels', schema: labelListSchema },
        { status: 400, description: 'Validation failed or organization scope required', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Forbidden', schema: errorSchema },
      ],
    },
  },
}
