import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveAuthorizedOrganizationIdForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { organizationScopeRequiredResponse } from '@open-mercato/shared/lib/auth/organizationScope'
import { parseIdsParam, mergeIdFilter } from '@open-mercato/shared/lib/crud/ids'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { createLogger } from '@open-mercato/shared/lib/logger'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { categorySuggestionListQuerySchema } from '../../data/validators'
import { CatalogProduct, CatalogProductCategory, CatalogProductCategorySuggestion } from '../../data/entities'
import { resolveRouteRecordReadGuard } from '@open-mercato/shared/lib/access/route'
import { E } from '#generated/entities.ids.generated'
import { serializeCategorySuggestion } from '../../lib/aiCategorization/serializeSuggestion'

const logger = createLogger('catalog')

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['catalog.ai_categorization.use'] },
}

export async function GET(req: Request) {
  try {
    const auth = await getAuthFromRequest(req)
    if (!auth || !auth.tenantId) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }
    const tenantId = auth.tenantId
    const container = await createRequestContainer()
    const organizationId = await resolveAuthorizedOrganizationIdForRequest({ container, auth, request: req })
    if (!organizationId) return organizationScopeRequiredResponse()

    const url = new URL(req.url)
    const rawQuery = Object.fromEntries(url.searchParams)
    const parsed = categorySuggestionListQuerySchema.safeParse(rawQuery)
    if (!parsed.success) {
      return NextResponse.json({ error: 'Invalid query', details: z.flattenError(parsed.error) }, { status: 400 })
    }
    const query = parsed.data
    // categorySuggestionListQuerySchema already caps pageSize at 100 (400 on a larger value).
    const pageSize = query.pageSize ?? 50
    const page = query.page ?? 1

    let where: Record<string, unknown> = {
      tenantId,
      organizationId,
      product: { deletedAt: null },
    }
    if (query.status) where.status = query.status
    if (query.productId) where.product = { ...(where.product as Record<string, unknown>), id: query.productId }
    if (query.minConfidence !== undefined) where.confidence = { $gte: query.minConfidence.toFixed(4) }
    const parsedIds = parseIdsParam(rawQuery.ids)
    where = mergeIdFilter(where, parsedIds, { idsParamProvided: typeof rawQuery.ids === 'string' })

    const em = (container.resolve('em') as EntityManager).fork()
    const recordAccess = resolveRouteRecordReadGuard(container, { request: req, auth })
    const productAccess = await recordAccess.ormScope(E.catalog.catalog_product, em, CatalogProduct)
    if (productAccess.kind === 'deny') {
      return NextResponse.json({ items: [], page, pageSize, total: 0 })
    }
    if (productAccess.kind === 'filter') {
      where = { $and: [where, { product: productAccess.filter }] }
    }

    const [loadedRows, loadedTotal] = await Promise.all([
      em.find(CatalogProductCategorySuggestion, where, {
        populate: ['product'],
        orderBy: { createdAt: 'desc' },
        limit: pageSize,
        offset: (page - 1) * pageSize,
      }),
      em.count(CatalogProductCategorySuggestion, where),
    ])
    const rows = productAccess.kind === 'rows'
      ? await recordAccess.filterRows(E.catalog.catalog_product, loadedRows, (row) => row.product?.id)
      : loadedRows
    const total = rows.length === loadedRows.length ? loadedTotal : rows.length

    const categoryIds = Array.from(new Set(rows.map((row) => row.categoryId).filter((id): id is string => !!id)))
    const liveCategories = categoryIds.length
      ? await em.find(CatalogProductCategory, {
          id: { $in: categoryIds },
          tenantId,
          organizationId,
          deletedAt: null,
          isActive: true,
        })
      : []
    const liveCategoryIds = new Set(liveCategories.map((category) => category.id))

    const items = rows.map((row) => ({
      ...serializeCategorySuggestion(row),
      categoryLive: row.categoryId ? liveCategoryIds.has(row.categoryId) : false,
    }))

    return NextResponse.json({ items, page, pageSize, total })
  } catch (err) {
    if (isCrudHttpError(err)) return NextResponse.json(err.body, { status: err.status, headers: err.headers })
    logger.error('catalog.ai_categorization.category_suggestions.GET Unexpected error', { err })
    getTelemetryRuntime()?.reportError(err, {
      module: 'catalog',
      code: 'catalog.ai_categorization_list_failed',
    })
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}

const suggestionItemSchema = z.object({
  id: z.string().uuid(),
  productId: z.string().uuid(),
  status: z.string(),
  categoryId: z.string().uuid().nullable(),
  categoryLive: z.boolean(),
  confidence: z.number().nullable(),
  updatedAt: z.string(),
})

export const openApi: OpenApiRouteDoc = {
  tag: 'Catalog',
  summary: 'List catalog AI category suggestions',
  methods: {
    GET: {
      summary: 'List category suggestions (read-only)',
      description: 'Requires the catalog.ai_categorization.use feature. Filters: status, productId, ids, minConfidence. pageSize capped at 100. Hides suggestions of soft-deleted products and returns categoryLive computed from the category\'s deletedAt/isActive.',
      query: categorySuggestionListQuerySchema,
      responses: [
        {
          status: 200,
          description: 'Suggestions page',
          schema: z.object({
            items: z.array(suggestionItemSchema),
            page: z.number().int(),
            pageSize: z.number().int(),
            total: z.number().int(),
          }),
        },
      ],
    },
  },
}
