import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { FilterQuery } from '@mikro-orm/core'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { SELECTED_ORGANIZATION_COOKIE } from '@open-mercato/core/modules/directory/constants'
import {
  isSelectionRejectedByFeatureScope,
  resolveOrganizationScopeForRequest,
} from '@open-mercato/core/modules/directory/utils/organizationScope'
import { CatalogPriceHistoryEntry, CatalogProduct } from '../../../data/entities'
import { resolveRouteRecordReadGuard, type RecordReadGuard } from '@open-mercato/shared/lib/access/route'
import { E } from '#generated/entities.ids.generated'
import { priceHistoryQuerySchema, type PriceHistoryQuery } from '../../../data/validators'
import { PRICE_HISTORY_CHANGE_TYPES, PRICE_HISTORY_SOURCES } from '../../../lib/omnibusTypes'
import {
  applyPriceHistoryCursor,
  buildPriceHistoryWhere,
  decodePriceHistoryCursor,
  encodePriceHistoryCursor,
  resolveCatalogDecryptionOrganizationId,
  resolvePriceHistoryOrganizationIds,
  serializePriceHistoryEntry,
} from '../../../lib/priceHistoryQuery'

const logger = createLogger('catalog')

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['catalog.price_history.view'] },
}

const PRICE_HISTORY_PRODUCT_SCAN_LIMIT = 50

async function scopePriceHistoryToReadableProducts(
  em: EntityManager,
  recordAccess: RecordReadGuard,
  where: FilterQuery<CatalogPriceHistoryEntry>,
  query: PriceHistoryQuery,
  decryptionScope: { tenantId: string; organizationId: string | null },
): Promise<FilterQuery<CatalogPriceHistoryEntry> | null> {
  if (!recordAccess.isActive || query.productId) return where
  const decision = await recordAccess.decision(E.catalog.catalog_product)
  if (decision.kind === 'unrestricted') return where
  if (decision.kind === 'deny') return null
  const candidateIds: string[] = []
  for (let attempt = 0; attempt <= PRICE_HISTORY_PRODUCT_SCAN_LIMIT; attempt += 1) {
    const [next] = await findWithDecryption(
      em,
      CatalogPriceHistoryEntry,
      candidateIds.length ? { $and: [where, { productId: { $nin: candidateIds } }] } : where,
      { fields: ['id', 'productId'], limit: 1 },
      decryptionScope,
    )
    if (!next) break
    if (attempt === PRICE_HISTORY_PRODUCT_SCAN_LIMIT) return null
    candidateIds.push(next.productId)
  }
  const readableIds = await recordAccess.filterIds(E.catalog.catalog_product, candidateIds)
  if (readableIds.length === 0) return null
  return { $and: [where, { productId: { $in: readableIds } }] }
}

export async function GET(req: Request) {
  try {
    const auth = await getAuthFromRequest(req)
    if (!auth || !auth.tenantId) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const url = new URL(req.url)
    const parsed = priceHistoryQuerySchema.safeParse(Object.fromEntries(url.searchParams))
    if (!parsed.success) {
      return NextResponse.json(
        { error: 'Invalid query', details: z.flattenError(parsed.error) },
        { status: 400 },
      )
    }
    const query = parsed.data

    const container = await createRequestContainer()
    const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
    if (typeof isSelectionRejectedByFeatureScope === 'function' && isSelectionRejectedByFeatureScope(scope)) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
    }
    if (scope.selectionRejected) {
      const { translate } = await resolveTranslations()
      return NextResponse.json(
        {
          error: translate(
            'directory.errors.organizationSelectionInvalid',
            'Your selected organization is no longer available. Please re-select an organization and try again.',
          ),
          code: 'organization_selection_invalid',
        },
        {
          status: 422,
          headers: { 'set-cookie': `${SELECTED_ORGANIZATION_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax` },
        },
      )
    }
    const tenantId = scope.tenantId ?? auth.tenantId
    const emptyResponse = { items: [], nextCursor: null, ...(query.includeTotal === 'true' ? { total: 0 } : {}) }
    const organizationIds = resolvePriceHistoryOrganizationIds(scope)
    if (isExplicitlyEmptyOrganizationScope(scope) || (organizationIds !== null && organizationIds.length === 0)) {
      return NextResponse.json(emptyResponse)
    }

    const em = (container.resolve('em') as EntityManager).fork()
    const decryptionScope = {
      tenantId,
      organizationId: resolveCatalogDecryptionOrganizationId(scope.selectedId, organizationIds),
    }
    const recordAccess = resolveRouteRecordReadGuard(
      container,
      { request: req, auth, requiredFeatures: metadata.GET.requireFeatures },
      { organizationScope: { allowedOrganizationIds: organizationIds } },
    )
    if (query.productId) {
      const product = await findOneWithDecryption(
        em,
        CatalogProduct,
        {
          id: query.productId,
          tenantId,
          ...(organizationIds ? { organizationId: { $in: organizationIds } } : {}),
        },
        { fields: ['id', 'organizationId'] },
        decryptionScope,
      )
      // `catalog.products.delete` hard-deletes the product row while recording an immutable
      // `'delete'` history entry; fall back to a scoped history entry so deleted products'
      // Omnibus audit history remains readable within the caller's allowed organizations.
      let targetOrganizationId = product?.organizationId ?? null
      if (!targetOrganizationId) {
        const deletedProductEntry = await findOneWithDecryption(
          em,
          CatalogPriceHistoryEntry,
          {
            productId: query.productId,
            tenantId,
            ...(organizationIds ? { organizationId: { $in: organizationIds } } : {}),
          },
          { fields: ['id', 'organizationId'] },
          decryptionScope,
        )
        targetOrganizationId = deletedProductEntry?.organizationId ?? null
      }
      if (!targetOrganizationId || !(await recordAccess.canRead(E.catalog.catalog_product, query.productId, { organizationId: targetOrganizationId }))) {
        return NextResponse.json(emptyResponse)
      }
    }

    const queryWhere = buildPriceHistoryWhere(
      { tenantId, organizationIds },
      query,
    )
    const baseWhere = await scopePriceHistoryToReadableProducts(em, recordAccess, queryWhere, query, decryptionScope)
    if (!baseWhere) {
      return NextResponse.json(emptyResponse)
    }
    const cursor = decodePriceHistoryCursor(query.cursor)
    const rows = await findWithDecryption(
      em,
      CatalogPriceHistoryEntry,
      applyPriceHistoryCursor(baseWhere, cursor),
      { orderBy: { recordedAt: 'desc', id: 'desc' }, limit: query.pageSize + 1 },
      decryptionScope,
    )
    const hasMore = rows.length > query.pageSize
    const pageRows = hasMore ? rows.slice(0, query.pageSize) : rows
    const items = pageRows.map(serializePriceHistoryEntry)
    const last = items[items.length - 1]
    const nextCursor = hasMore && last ? encodePriceHistoryCursor({ recordedAt: last.recordedAt, id: last.id }) : null

    if (query.includeTotal === 'true') {
      const total = await em.count(CatalogPriceHistoryEntry, baseWhere)
      return NextResponse.json({ items, nextCursor, total })
    }
    return NextResponse.json({ items, nextCursor })
  } catch (err) {
    logger.error('catalog.prices.history.GET Unexpected error', { err })
    getTelemetryRuntime()?.reportError(err, {
      module: 'catalog',
      code: 'catalog.price_history_read_failed',
    })
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}

const priceHistoryItemSchema = z.object({
  id: z.string().uuid(),
  priceId: z.string().uuid(),
  productId: z.string().uuid(),
  variantId: z.string().uuid().nullable(),
  offerId: z.string().uuid().nullable(),
  channelId: z.string().uuid().nullable(),
  priceKindId: z.string().uuid(),
  priceKindCode: z.string(),
  currencyCode: z.string(),
  unitPriceNet: z.string().nullable(),
  unitPriceGross: z.string().nullable(),
  taxRate: z.string().nullable(),
  taxAmount: z.string().nullable(),
  minQuantity: z.number().int().nullable(),
  maxQuantity: z.number().int().nullable(),
  startsAt: z.string().nullable(),
  endsAt: z.string().nullable(),
  recordedAt: z.string(),
  changeType: z.enum(PRICE_HISTORY_CHANGE_TYPES),
  source: z.enum(PRICE_HISTORY_SOURCES),
  isAnnounced: z.boolean(),
})

const priceHistoryResponseSchema = z.object({
  items: z.array(priceHistoryItemSchema),
  nextCursor: z.string().nullable(),
  total: z.number().int().optional(),
})

const errorSchema = z.object({ error: z.string(), code: z.string().optional() })

export const openApi: OpenApiRouteDoc = {
  tag: 'Catalog',
  summary: 'Catalog price history',
  methods: {
    GET: {
      summary: 'List recorded price history entries',
      description:
        'Returns immutable price history snapshots for one product and/or variant, ordered by recordedAt DESC, id DESC with keyset pagination. At least one of productId or variantId is required (400 otherwise) so every read stays on a scoped index. Monetary values are exact decimal strings. An invalid cursor returns the first page.',
      query: priceHistoryQuerySchema,
      responses: [
        { status: 200, description: 'Price history page', schema: priceHistoryResponseSchema },
      ],
      errors: [
        { status: 400, description: 'Invalid query, or neither productId nor variantId provided', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Missing catalog.price_history.view', schema: errorSchema },
        { status: 422, description: 'Selected organization is no longer available', schema: errorSchema },
      ],
    },
  },
}
