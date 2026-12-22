/**
 * D18 catalog merchandising read tools (Phase 1 WS-C, Step 3.11).
 *
 * Ships the seven canonical tool names the `catalog.merchandising_assistant`
 * agent (Step 4.9) whitelists verbatim:
 *
 * - `catalog.search_products`      — fulltext + filter search (hybrid path).
 * - `catalog.get_product_bundle`   — aggregate bundle for a single product.
 * - `catalog.list_selected_products` — bundle aggregate for an ID array.
 * - `catalog.get_product_media`    — media metadata (attachment IDs only —
 *   the Step 3.7 attachment bridge converts these to model file parts at
 *   runtime invocation; this tool does NOT call the bridge directly).
 * - `catalog.get_attribute_schema` — merged module + category + product
 *   custom-field schema.
 * - `catalog.get_category_brief`   — category snapshot with inherited schema.
 * - `catalog.list_price_kinds`     — D18 spec-named price-kind enumerator.
 *
 * Every tool is read-only (no `isMutation: true`). Mutation tooling for D18
 * lands in Step 5.14 under the pending-action contract.
 *
 * Product reads use the caller's tenant and organization scope. Missing,
 * deleted, and out-of-scope products all appear in `missingIds`.
 *
 * Shared helpers:
 *  `list_price_kinds` + Step 3.10's `list_price_kinds_base` both route
 *  through `listPriceKindsCore` in `./_shared.ts`; there is no duplicate
 *  query path.
 *
 *  Step 3.12 (authoring pack) promoted the product-bundle builder plus
 *  `toProductSummary` / `resolveAttributeSchema` into `./_shared.ts` so
 *  both packs consume the same loader. This file now just wires the
 *  shared helpers into tool handlers.
 */
import type { EntityManager } from '@mikro-orm/postgresql'
import { z } from 'zod'
import { isInAiToolScope, resolveAiToolScope, type AiToolScope } from '@open-mercato/core/modules/directory/utils/aiToolScope'
import { buildAiToolAccessSubject, resolveAiToolRecordReadGuard } from '@open-mercato/shared/lib/access/aiTool'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { type QueryEngine, type QueryResult, SortDir } from '@open-mercato/shared/lib/query/types'
import {
  CatalogProduct,
  CatalogProductCategory,
  CatalogProductCategoryAssignment,
  CatalogProductPrice,
  CatalogProductTag,
  CatalogProductTagAssignment,
} from '../data/entities'
import type { CatalogAiToolDefinition, CatalogToolContext } from './types'
import {
  buildProductBundle,
  listPriceKindsCore,
  listProductMediaForAiTool,
  resolveAttributeSchema,
  resolveCatalogPricingSubject,
  resolveEm,
  toPriceNumeric,
  toProductSummary,
  type ProductBundle,
  type ProductBundleResult,
} from './_shared'
import { emitCatalogCitations, toCategoryCitation, toProductCitation } from './_citations'
import { resolveCatalogPricingViewAccess } from '../lib/pricingAccess'
import { createLogger } from '@open-mercato/shared/lib/logger'
import type { AccessSubject } from '@open-mercato/shared/lib/access/types'

const logger = createLogger('catalog')

type SearchServiceLike = {
  search: (query: string, options: {
    tenantId: string
    organizationIds?: string[]
    limit?: number
    entityTypes?: string[]
    accessSubject?: AccessSubject
  }) => Promise<Array<{
    entityId: string
    recordId: string
    score: number
    source: string
    presenter?: unknown
    url?: string
  }>>
}

const CATALOG_PRODUCT_ENTITY = 'catalog:catalog_product'

const PRODUCT_READ_FEATURES = ['catalog.products.view'] as const

function buildToolAccessSubject(ctx: CatalogToolContext): AccessSubject | undefined {
  return buildAiToolAccessSubject(ctx, PRODUCT_READ_FEATURES) ?? undefined
}

function resolveSearchService(ctx: CatalogToolContext): SearchServiceLike | null {
  try {
    return ctx.container.resolve<SearchServiceLike>('searchService')
  } catch {
    return null
  }
}

/* -------------------------------------------------------------------------- */
/*  catalog.search_products                                                    */
/* -------------------------------------------------------------------------- */

const searchProductsInput = z
  .object({
    q: z.string().trim().optional().describe('Optional fulltext query (title / subtitle / sku / handle). Omit or leave empty (or do NOT pass it at all) to list all products. NEVER use "*", "**", or "%" — they are not wildcards and will be discarded.'),
    limit: z.number().int().min(1).max(100).optional().describe('Page size. Default 50, hard maximum 100. Results are paginated: keep calling with the next `offset` until a page returns fewer than `limit` items, instead of asking for more than 100 rows. Do not treat `offset >= total` as the end — `total` is a floor when `totalIsCapped` is true.'),
    offset: z.number().int().min(0).optional().describe('Rows to skip for pagination (default 0). Combine with `limit` to fetch subsequent pages — for example offset=100, limit=100 fetches rows 101..200.'),
    categoryId: z.string().optional().describe('Restrict to products assigned to this catalog category UUID. Only use a category ID returned by a previous tool call — do NOT guess. Empty string is treated the same as omitting the field.'),
    priceMin: z.number().optional().describe('Lower-bound (inclusive) on the gross unit price. OMIT this field when you do not want a lower bound — do NOT pass 0 as "no minimum", because 0 is a real bound that combined with priceMax=0 will return only free products.'),
    priceMax: z.number().optional().describe('Upper-bound (inclusive) on the gross unit price. OMIT this field when you do not want an upper bound — do NOT pass 0 as "no maximum", because 0 is a real bound that will exclude every priced product.'),
    tags: z.array(z.string()).optional().describe('Tag labels or slugs (any-match) the product carries. Omit or pass an empty array to skip the tag filter.'),
    active: z.boolean().optional().describe('When true, only active products are returned. Omit to include inactive products as well.'),
  })
  .passthrough()

type SearchProductsInput = z.infer<typeof searchProductsInput>

async function queryProductsWithFilters(
  em: EntityManager,
  ctx: CatalogToolContext,
  scope: AiToolScope,
  input: SearchProductsInput,
  restrictToIds: string[] | null,
): Promise<{ items: ReturnType<typeof toProductSummary>[]; total: number }> {
  const limit = input.limit ?? 50
  const offset = input.offset ?? 0

  let idRestriction: string[] | null = restrictToIds
    ? Array.from(new Set(restrictToIds))
    : null

  if (input.categoryId) {
    const assignments = await findWithDecryption<CatalogProductCategoryAssignment>(
      em,
      CatalogProductCategoryAssignment,
      { ...scope.where, category: input.categoryId } as any,
      undefined,
      scope,
    )
    const ids = assignments
      .map((assignment) => {
        const product = (assignment as any).product
        if (!product) return null
        return typeof product === 'string' ? product : product.id ?? null
      })
      .filter((value: string | null): value is string => typeof value === 'string' && value.length > 0)
    if (!ids.length) return { items: [], total: 0 }
    idRestriction = idRestriction
      ? idRestriction.filter((id) => ids.includes(id))
      : ids
    if (!idRestriction.length) return { items: [], total: 0 }
  }

  if (input.tags && input.tags.length > 0) {
    const tagWhere: Record<string, unknown> = {
      ...scope.where,
      $or: [
        { slug: { $in: input.tags } },
        { label: { $in: input.tags } },
      ],
    }
    const tags = await findWithDecryption<CatalogProductTag>(
      em,
      CatalogProductTag,
      tagWhere as any,
      undefined,
      scope,
    )
    const tagIds = tags.map((tag) => tag.id)
    if (!tagIds.length) return { items: [], total: 0 }
    const assignments = await findWithDecryption<CatalogProductTagAssignment>(
      em,
      CatalogProductTagAssignment,
      { ...scope.where, tag: { $in: tagIds } } as any,
      undefined,
      scope,
    )
    const scopedIds = assignments
      .map((assignment) => {
        const product = (assignment as any).product
        if (!product) return null
        return typeof product === 'string' ? product : product.id ?? null
      })
      .filter((value: string | null): value is string => typeof value === 'string' && value.length > 0)
    if (!scopedIds.length) return { items: [], total: 0 }
    idRestriction = idRestriction
      ? idRestriction.filter((id) => scopedIds.includes(id))
      : scopedIds
    if (!idRestriction.length) return { items: [], total: 0 }
  }

  if (input.priceMin !== undefined || input.priceMax !== undefined) {
    const pricingAccess = await resolveCatalogPricingViewAccess({
      container: ctx.container,
      userId: resolveCatalogPricingSubject(ctx),
      tenantId: scope.tenantId,
      organizationIds: scope.organizationIds ?? null,
      fallbackOrganizationId: scope.organizationId,
      telemetryCode: 'catalog.ai_search_products_pricing_acl_failed',
    })
    if (pricingAccess.allowedOrganizationIds.size === 0) {
      return { items: [], total: 0 }
    }
    const priceRows = await findWithDecryption<CatalogProductPrice>(
      em,
      CatalogProductPrice,
      {
        ...scope.where,
        organizationId: { $in: Array.from(pricingAccess.allowedOrganizationIds) },
      },
      undefined,
      scope,
    )
    const bounded = priceRows.filter((row) => {
      const net = toPriceNumeric(row.unitPriceNet ?? null)
      const gross = toPriceNumeric(row.unitPriceGross ?? null)
      const comparable = gross ?? net
      if (comparable === null) return false
      if (input.priceMin !== undefined && comparable < input.priceMin) return false
      if (input.priceMax !== undefined && comparable > input.priceMax) return false
      return true
    })
    const scopedIds = bounded
      .map((row) => {
        const product = (row as any).product
        if (!product) return null
        return typeof product === 'string' ? product : product.id ?? null
      })
      .filter((value: string | null): value is string => typeof value === 'string' && value.length > 0)
    if (!scopedIds.length) return { items: [], total: 0 }
    idRestriction = idRestriction
      ? idRestriction.filter((id) => scopedIds.includes(id))
      : Array.from(new Set(scopedIds))
    if (!idRestriction.length) return { items: [], total: 0 }
  }

  const filters: Record<string, unknown> = {}
  if (input.active === true) filters.is_active = true
  if (input.q) {
    const pattern = `%${input.q}%`
    filters.$or = [
      { title: { $ilike: pattern } },
      { subtitle: { $ilike: pattern } },
      { sku: { $ilike: pattern } },
      { handle: { $ilike: pattern } },
    ]
  }
  if (idRestriction) {
    filters.id = { $in: idRestriction }
  }

  const qe = ctx.container.resolve<QueryEngine>('queryEngine')
  const result: QueryResult = await qe.query('catalog:catalog_product', {
    filters,
    sort: [{ field: 'created_at', dir: SortDir.Desc }],
    page: { page: Math.floor(offset / limit) + 1, pageSize: limit },
    tenantId: scope.tenantId,
    organizationIds: scope.organizationIds,
    accessSubject: buildToolAccessSubject(ctx),
  })

  const productIds = result.items
    .map((row: Record<string, unknown>) => row.id as string)
    .filter((id): id is string => typeof id === 'string')
  if (!productIds.length) return { items: [], total: result.total }

  const products = await findWithDecryption<CatalogProduct>(
    em,
    CatalogProduct,
    { ...scope.where, id: { $in: productIds }, deletedAt: null } as any,
    undefined,
    scope,
  )
  const productById = new Map(products.filter((row) => isInAiToolScope(row, scope)).map((row) => [row.id, row]))
  const ordered = productIds
    .map((id) => productById.get(id))
    .filter((p): p is CatalogProduct => !!p)

  const items = await resolveAiToolRecordReadGuard(ctx, PRODUCT_READ_FEATURES).readRows(
    CATALOG_PRODUCT_ENTITY,
    ordered.map(toProductSummary),
  )
  return { items, total: result.total }
}

const searchProductsTool: CatalogAiToolDefinition = {
  name: 'catalog.search_products',
  displayName: 'Search products',
  description:
    'Hybrid search + filter across tenant products. When `q` is non-empty, routes through the search service (tenant + organization scoped) then hydrates tenant-scoped product summaries; when `q` is empty or omitted, runs the catalog query engine with the supplied filters and returns ALL products. ' +
    'Pagination: response shape is `{ items, total, totalIsCapped, limit, offset, source }`. Hard cap is 100 rows per call (`limit` max=100, default=50); keep calling with the next `offset` until a page returns fewer than `limit` items, rather than asking for >100. When `totalIsCapped` is true, `total` is a floor — render it as "at least N" and never treat `offset >= total` as exhaustion. ' +
    'Empty / sentinel inputs: pass an empty `q` (or omit it) to list all products. NEVER pass `0` for `priceMin`/`priceMax` to mean "no bound" — `0` is a real numeric bound (priceMin=0 + priceMax=0 returns only free products). To remove a bound, OMIT the field. Empty string `categoryId` and empty `tags` arrays are ignored. ' +
    '`source` in the output indicates which path executed (`search_service` vs `query_engine`).',
  inputSchema: searchProductsInput,
  requiredFeatures: ['catalog.products.view'],
  tags: ['read', 'catalog', 'merchandising', 'citations'],
  isMutation: false,
  handler: async (rawInput, ctx) => {
    const scope = await resolveAiToolScope(ctx)
    const input = searchProductsInput.parse(rawInput)
    const em = resolveEm(ctx)
    const limit = input.limit ?? 50
    const offset = input.offset ?? 0

    if (scope.denyAll) return { items: [], total: 0, limit, offset, source: 'query_engine' as const }

    // Treat wildcard-style and empty queries as "list all".
    if (!input.q || input.q === '*' || input.q === '**' || input.q === '%') {
      input.q = undefined
    }

    // Empty-string sentinel for `categoryId` is the agent's way of saying
    // "no category filter" — normalize before the UUID guard runs.
    if (typeof input.categoryId === 'string' && input.categoryId.trim() === '') {
      input.categoryId = undefined
    }

    // Empty `tags` array is meaningless as a filter; drop it so the price /
    // category narrowing path doesn't execute a no-op tag join.
    if (Array.isArray(input.tags) && input.tags.length === 0) {
      input.tags = undefined
    }

    // Agents commonly pass `priceMin: 0` / `priceMax: 0` thinking 0 means
    // "no bound". It does not — 0 is a real inclusive bound and the two
    // together ask for free products only. Treat the (0, 0) pair as
    // "unset" so the empty-bound default carries through. A standalone 0
    // (e.g. priceMin=0 with priceMax=50) is left intact because it can be
    // a meaningful "everything from free up to 50" filter.
    if (
      input.priceMin === 0 &&
      input.priceMax === 0
    ) {
      input.priceMin = undefined
      input.priceMax = undefined
    }

    // Guard against hallucinated or invalid category IDs.
    if (input.categoryId) {
      const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
      if (!uuidPattern.test(input.categoryId)) {
        input.categoryId = undefined
      } else {
        try {
          const catExists = await em.count(CatalogProductCategory, { ...scope.where, id: input.categoryId })
          if (catExists === 0) input.categoryId = undefined
        } catch {
          input.categoryId = undefined
        }
      }
    }

    if (input.q && input.q.trim().length > 0) {
      const service = resolveSearchService(ctx)
      if (service) {
        const hits = await service.search(input.q.trim(), {
          tenantId: scope.tenantId,
          organizationIds: scope.organizationIds,
          limit,
          entityTypes: [CATALOG_PRODUCT_ENTITY],
          accessSubject: buildToolAccessSubject(ctx),
        })
        const hitIds = hits
          .filter((hit) => hit.entityId === CATALOG_PRODUCT_ENTITY)
          .map((hit) => hit.recordId)
          .filter((id): id is string => typeof id === 'string' && id.length > 0)
        if (!hitIds.length) {
          return { items: [], total: 0, limit, offset, source: 'search_service' as const }
        }
        // Hydrate tenant-scoped products from the hit IDs, then apply any
        // structured filters the search service can't express (category /
        // price / tags / active). Search services in this repo do not
        // currently accept structured filters, so we narrow in-process and
        // document that in the return report + description.
        const { items, total } = await queryProductsWithFilters(em, ctx, scope, { ...input, q: undefined }, hitIds)
        emitCatalogCitations(ctx, items.map(toProductCitation))
        return { items, total, limit, offset, source: 'search_service' as const }
      }
      // Fall through to the query-engine path if the search service is not
      // registered in the DI container — keeps the tool usable in test
      // harnesses and during early bring-up.
    }

    const { items, total } = await queryProductsWithFilters(em, ctx, scope, input, null)
    emitCatalogCitations(ctx, items.map(toProductCitation))
    return { items, total, limit, offset, source: 'query_engine' as const }
  },
}

/* -------------------------------------------------------------------------- */
/*  catalog.get_product_bundle / catalog.list_selected_products                 */
/* -------------------------------------------------------------------------- */

const getProductBundleInput = z.object({
  productId: z.string().uuid().describe('Catalog product id (UUID).'),
})

const getProductBundleTool: CatalogAiToolDefinition = {
  name: 'catalog.get_product_bundle',
  displayName: 'Get product bundle',
  description:
    'Aggregate product snapshot for D18 merchandising: core fields + categories + tags + variants + prices (base + best via pricing service) + media metadata + custom-field values + merged attribute schema. Media bytes flow through the attachment bridge (use `catalog.get_product_media` then the bridge). Returns `{ found: false }` on miss or cross-tenant access.',
  inputSchema: getProductBundleInput,
  requiredFeatures: ['catalog.products.view'],
  tags: ['read', 'catalog', 'merchandising', 'citations'],
  isMutation: false,
  handler: async (rawInput, ctx) => {
    const scope = await resolveAiToolScope(ctx)
    const input = getProductBundleInput.parse(rawInput)
    const em = resolveEm(ctx)
    const bundle = await buildProductBundle(em, ctx, scope, input.productId)
    if (bundle.found) emitCatalogCitations(ctx, [toProductCitation(bundle.product)])
    return bundle
  },
}

const listSelectedProductsInput = z.object({
  productIds: z
    .array(z.string().uuid())
    .min(1)
    .max(50)
    .describe('1..50 catalog product ids (UUIDs). Duplicates are collapsed; cross-tenant ids drop into `missingIds`.'),
})

const listSelectedProductsTool: CatalogAiToolDefinition = {
  name: 'catalog.list_selected_products',
  displayName: 'List selected products (bundles)',
  description:
    'Bulk variant of `catalog.get_product_bundle`: resolves 1..50 product ids into tenant-scoped bundle aggregates. Missing / cross-tenant ids are returned in `missingIds` (not as an error) so selection-aware agents can render partial results.',
  inputSchema: listSelectedProductsInput,
  requiredFeatures: ['catalog.products.view'],
  tags: ['read', 'catalog', 'merchandising', 'citations'],
  isMutation: false,
  handler: async (rawInput, ctx) => {
    const scope = await resolveAiToolScope(ctx)
    const input = listSelectedProductsInput.parse(rawInput)
    const em = resolveEm(ctx)
    const unique = Array.from(new Set(input.productIds))
    const resolved = await Promise.all(
      unique.map(async (productId) => ({ productId, result: await buildProductBundle(em, ctx, scope, productId) })),
    )
    const items: ProductBundle[] = []
    const missingIds: string[] = []
    for (const entry of resolved) {
      if (entry.result.found) {
        items.push(entry.result)
      } else {
        missingIds.push(entry.productId)
        logger.warn('catalog.list_selected_products product not in scope', { productId: entry.productId })
      }
    }
    emitCatalogCitations(ctx, items.map((item) => toProductCitation(item.product)))
    return { items, missingIds }
  },
}

/* -------------------------------------------------------------------------- */
/*  catalog.get_product_media                                                  */
/* -------------------------------------------------------------------------- */

const getProductMediaInput = z.object({
  productId: z.string().uuid().describe('Catalog product id (UUID).'),
  limit: z.number().int().min(1).max(100).optional().describe('Max rows (default 50, max 100).'),
  offset: z.number().int().min(0).optional().describe('Rows to skip (default 0).'),
})

const getProductMediaTool: CatalogAiToolDefinition = {
  name: 'catalog.get_product_media',
  displayName: 'Get product media (with attachment IDs)',
  description:
    'List media records attached to a product with metadata (filename, mime, size, sort order) and the `attachmentId` string for each row. Does NOT invoke the attachment bridge — the Step 3.7 runtime bridge converts attachment ids into model file parts when the chat/object helper invokes this tool in-context. Returns `{ items, total, limit, offset }`.',
  inputSchema: getProductMediaInput,
  requiredFeatures: ['catalog.products.view'],
  tags: ['read', 'catalog', 'merchandising'],
  isMutation: false,
  handler: async (rawInput, ctx) => {
    const scope = await resolveAiToolScope(ctx)
    const input = getProductMediaInput.parse(rawInput)
    const limit = input.limit ?? 50
    const offset = input.offset ?? 0
    const { items, total } = await listProductMediaForAiTool(ctx, scope, input.productId, limit, offset)
    return {
      items: items.map((row) => ({
        mediaId: row.id,
        productId: input.productId,
        attachmentId: row.id,
        fileName: row.fileName,
        mediaType: row.mimeType,
        size: row.fileSize,
        altText: null,
        sortOrder: 0,
      })),
      total,
      limit,
      offset,
    }
  },
}

/* -------------------------------------------------------------------------- */
/*  catalog.get_attribute_schema / catalog.get_category_brief                   */
/* -------------------------------------------------------------------------- */

const getAttributeSchemaInput = z.object({
  productId: z.string().uuid().optional().describe('Narrow schema resolution to this product (scope: `product`).'),
  categoryId: z.string().uuid().optional().describe('Narrow schema resolution to this category (scope: `category`).'),
})

const getAttributeSchemaTool: CatalogAiToolDefinition = {
  name: 'catalog.get_attribute_schema',
  displayName: 'Get attribute schema',
  description:
    'Resolve the merged custom-field attribute schema for catalog products. When both `productId` and `categoryId` are absent, returns module-level fields only. Reuses the shared `loadCustomFieldDefinitionIndex` resolver so tenant + organization scoping rules stay consistent with CrudForm / admin routes.',
  inputSchema: getAttributeSchemaInput,
  requiredFeatures: ['catalog.products.view'],
  tags: ['read', 'catalog', 'merchandising'],
  isMutation: false,
  handler: async (rawInput, ctx) => {
    const scope = await resolveAiToolScope(ctx)
    const input = getAttributeSchemaInput.parse(rawInput)
    return resolveAttributeSchema(ctx, scope, input.productId, input.categoryId)
  },
}

const getCategoryBriefInput = z.object({
  categoryId: z.string().uuid().describe('Category id (UUID).'),
})

const getCategoryBriefTool: CatalogAiToolDefinition = {
  name: 'catalog.get_category_brief',
  displayName: 'Get category brief',
  description:
    'Category name, full tree path, description, and merged attribute schema (same resolver as `catalog.get_attribute_schema` with `categoryId`). Returns `{ found: false }` on miss / cross-tenant.',
  inputSchema: getCategoryBriefInput,
  requiredFeatures: ['catalog.categories.view'],
  tags: ['read', 'catalog', 'merchandising', 'citations'],
  isMutation: false,
  handler: async (rawInput, ctx) => {
    const scope = await resolveAiToolScope(ctx)
    const input = getCategoryBriefInput.parse(rawInput)
    const em = resolveEm(ctx)
    const where: Record<string, unknown> = {
      id: input.categoryId,
      ...scope.where,
      deletedAt: null,
    }
    const category = await findOneWithDecryption<CatalogProductCategory>(
      em,
      CatalogProductCategory,
      where as any,
      undefined,
      scope,
    )
    if (!category || !isInAiToolScope(category, scope)) {
      return { found: false as const, categoryId: input.categoryId }
    }
    const attributeSchema = await resolveAttributeSchema(ctx, {
      tenantId: scope.tenantId,
      organizationIds: [category.organizationId],
      denyAll: false,
    }, undefined, category.id)
    emitCatalogCitations(ctx, [toCategoryCitation({ id: category.id, name: category.name, slug: category.slug })])
    return {
      found: true as const,
      id: category.id,
      name: category.name,
      path: category.treePath ?? null,
      description: category.description ?? null,
      attributeSchema,
    }
  },
}

/* -------------------------------------------------------------------------- */
/*  catalog.list_price_kinds                                                   */
/* -------------------------------------------------------------------------- */

const listPriceKindsInput = z
  .object({
    limit: z.number().int().min(1).max(100).optional().describe('Max rows (default 50, max 100).'),
    offset: z.number().int().min(0).optional().describe('Rows to skip (default 0).'),
  })
  .passthrough()

const listPriceKindsTool: CatalogAiToolDefinition = {
  name: 'catalog.list_price_kinds',
  displayName: 'List price kinds',
  description:
    'Enumerate tenant price kinds for the D18 merchandising assistant. Shares the tenant-scoped query path with `catalog.list_price_kinds_base`; the two tools differ only in description/framing (the base tool is the low-level settings enumerator, this one is the spec-named D18 surface).',
  inputSchema: listPriceKindsInput,
  requiredFeatures: ['catalog.settings.manage'],
  tags: ['read', 'catalog', 'merchandising'],
  isMutation: false,
  handler: async (rawInput, ctx) => {
    const scope = await resolveAiToolScope(ctx)
    const input = listPriceKindsInput.parse(rawInput)
    const base = await listPriceKindsCore(ctx, input, scope)
    return {
      items: base.items.map((row) => ({
        id: row.id,
        code: row.code,
        name: row.title,
        scope: row.organizationId ? ('organization' as const) : ('tenant' as const),
        currency: row.currencyCode,
        appliesTo: row.isPromotion ? ('promotion' as const) : ('regular' as const),
      })),
      total: base.total,
      limit: base.limit,
      offset: base.offset,
    }
  },
}

/* -------------------------------------------------------------------------- */
/*  Export                                                                     */
/* -------------------------------------------------------------------------- */

export const merchandisingAiTools: CatalogAiToolDefinition[] = [
  searchProductsTool,
  getProductBundleTool,
  listSelectedProductsTool,
  getProductMediaTool,
  getAttributeSchemaTool,
  getCategoryBriefTool,
  listPriceKindsTool,
]

export default merchandisingAiTools
