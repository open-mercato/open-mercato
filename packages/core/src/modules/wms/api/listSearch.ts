import type { CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import type { QueryEngine } from '@open-mercato/shared/lib/query/types'
import { SortDir } from '@open-mercato/shared/lib/query/types'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { E } from '#generated/entities.ids.generated'

const logger = createLogger('wms')

const SEARCH_PAGE_SIZE = 100
const SEARCH_MAX_PAGES = 50

async function queryMatchingIds(
  ctx: CrudCtx,
  entityId: string,
  filters: Record<string, unknown>,
  source: string,
): Promise<string[]> {
  const tenantId = ctx.auth?.tenantId
  if (!tenantId) return []
  try {
    const queryEngine = ctx.container.resolve('queryEngine') as QueryEngine
    const ids = new Set<string>()
    for (let page = 1; page <= SEARCH_MAX_PAGES; page += 1) {
      const result = await queryEngine.query<{ id?: string | null }>(entityId, {
        tenantId,
        organizationId: ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? undefined,
        organizationIds: ctx.organizationIds ?? undefined,
        filters,
        fields: ['id'],
        sort: [{ field: 'id', dir: SortDir.Asc }],
        page: { page, pageSize: SEARCH_PAGE_SIZE },
      })
      const items = result.items ?? []
      for (const row of items) {
        if (typeof row?.id === 'string' && row.id) ids.add(row.id)
      }
      if (items.length < SEARCH_PAGE_SIZE) return Array.from(ids)
    }
    const overflow = await queryEngine.query<{ id?: string | null }>(entityId, {
      tenantId,
      organizationId: ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? undefined,
      organizationIds: ctx.organizationIds ?? undefined,
      filters,
      fields: ['id'],
      sort: [{ field: 'id', dir: SortDir.Asc }],
      page: { page: SEARCH_PAGE_SIZE * SEARCH_MAX_PAGES + 1, pageSize: 1 },
    })
    if ((overflow.items ?? []).length > 0) {
      logger.warn('lookup truncated', { source, entityId, maxIds: SEARCH_PAGE_SIZE * SEARCH_MAX_PAGES })
    }
    return Array.from(ids)
  } catch (err) {
    logger.warn('lookup failed', { source, entityId, err })
    return []
  }
}

/**
 * Resolve warehouse ids whose name or code matches an already-escaped ILIKE term
 * (e.g. `%midnight%`). Used by reservation/balance list search so operators can
 * find rows by the labels shown in the table, not only serial numbers.
 */
export async function resolveWarehouseIdsMatchingSearch(
  ctx: CrudCtx,
  like: string,
): Promise<string[]> {
  return queryMatchingIds(
    ctx,
    E.wms.warehouse,
    {
      $or: [
        { name: { $ilike: like } },
        { code: { $ilike: like } },
      ],
    },
    'warehouse-search',
  )
}

/**
 * Resolve catalog variant ids whose name or SKU matches an already-escaped
 * ILIKE term. Decoupled from catalog ORM via QueryEngine (same as list enrichers).
 */
export async function resolveVariantIdsMatchingSearch(
  ctx: CrudCtx,
  like: string,
): Promise<string[]> {
  return queryMatchingIds(
    ctx,
    E.catalog.catalog_product_variant,
    {
      $or: [
        { name: { $ilike: like } },
        { sku: { $ilike: like } },
      ],
    },
    'variant-search',
  )
}

/**
 * Build a list `$or` clause that matches serial number, warehouse label, or
 * variant name/SKU for the given search term. Optional `extraFieldFilters`
 * appends additional ILIKE clauses (e.g. movement reason fields).
 */
export async function buildInventoryListSearchOrFilters(
  ctx: CrudCtx,
  term: string,
  escapeLike: (value: string) => string,
  options?: {
    extraFieldFilters?: (like: string) => Array<Record<string, unknown>>
  },
): Promise<Array<Record<string, unknown>>> {
  const like = `%${escapeLike(term)}%`
  const orFilters: Array<Record<string, unknown>> = [{ serial_number: { $ilike: like } }]
  if (options?.extraFieldFilters) {
    orFilters.push(...options.extraFieldFilters(like))
  }
  const [warehouseIds, variantIds] = await Promise.all([
    resolveWarehouseIdsMatchingSearch(ctx, like),
    resolveVariantIdsMatchingSearch(ctx, like),
  ])
  if (warehouseIds.length > 0) {
    orFilters.push({ warehouse_id: { $in: warehouseIds } })
  }
  if (variantIds.length > 0) {
    orFilters.push({ catalog_variant_id: { $in: variantIds } })
  }
  return orFilters
}

/**
 * Build a reservation-list `$or` clause that matches serial number, warehouse
 * label, or variant name/SKU for the given search term.
 */
export async function buildReservationSearchOrFilters(
  ctx: CrudCtx,
  term: string,
  escapeLike: (value: string) => string,
): Promise<Array<Record<string, unknown>>> {
  return buildInventoryListSearchOrFilters(ctx, term, escapeLike)
}
