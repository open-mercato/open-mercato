import { z } from 'zod'
import { buildQueryParams, type QueryParamValue } from '@open-mercato/shared/lib/crud/query-params'
import { escapeLikePattern } from '@open-mercato/shared/lib/db/escapeLikePattern'
import { sanitizeSearchTerm } from '@open-mercato/shared/lib/query/sanitizeSearchTerm'
import { parseCommaSeparatedList } from '@open-mercato/shared/lib/string'
import type { CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import { E } from '#generated/entities.ids.generated'
import { SortDir, type QueryEngine } from '@open-mercato/shared/lib/query/types'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'

const logger = createLogger('wms')
const LOOKUP_BATCH_SIZE = 500

export type LookupRow = Record<string, unknown> & { id?: string | null }

/**
 * Internal: batch-load `entityId` rows by primary id through the QueryEngine
 * and return them keyed by id. Splits requests into chunks of 500. Errors are
 * logged (with a `source` tag for grep-ability) and degrade to an empty map so
 * the surrounding list response still goes through.
 */
export async function batchLoadById(
  ctx: CrudCtx,
  entityId: string,
  ids: string[],
  fields: string[],
  source: string,
): Promise<Map<string, LookupRow>> {
  if (ids.length === 0) return new Map()
  const tenantId = ctx.auth?.tenantId
  if (!tenantId) return new Map()
  const queryEngine = ctx.container.resolve('queryEngine') as QueryEngine
  const map = new Map<string, LookupRow>()
  for (let offset = 0; offset < ids.length; offset += LOOKUP_BATCH_SIZE) {
    const slice = ids.slice(offset, offset + LOOKUP_BATCH_SIZE)
    try {
      const result = await queryEngine.query<LookupRow>(entityId, {
        tenantId,
        organizationId: ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? undefined,
        organizationIds: ctx.organizationIds ?? undefined,
        filters: { id: { $in: slice } },
        fields,
        page: { page: 1, pageSize: slice.length },
      })
      for (const row of result.items ?? []) {
        if (row?.id && typeof row.id === 'string') map.set(row.id, row)
      }
    } catch (err) {
      logger.warn('batch lookup failed', { source, entityId, err })
      getTelemetryRuntime()?.reportError(err, { module: 'wms', code: 'wms.list_label_lookup_failed' })
    }
  }
  return map
}

export const CATALOG_VARIANT_LABEL_FIELDS = ['id', 'name', 'sku', 'is_active'] as const

const MAX_LABEL_IDS = 100

export const CATALOG_VARIANT_LABEL_TOO_MANY_IDS = 'wms.api.catalogVariantLabels.errors.tooManyIds'
const uuidSchema = z.string().uuid()

export const catalogVariantLabelsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
  id: uuidSchema.optional(),
  ids: z.union([z.string(), z.array(z.string())]).optional(),
  productId: uuidSchema.optional(),
  search: z.string().max(200).optional(),
})

export type CatalogVariantLabelQuery = {
  page: number
  pageSize: number
  ids: string[]
  productId?: string
  search: string
}

export const catalogVariantLabelSchema = z.object({
  id: z.string().uuid(),
  sku: z.string().nullable(),
  name: z.string().nullable(),
  is_active: z.boolean().nullable(),
})

type CatalogVariantLabelItem = z.infer<typeof catalogVariantLabelSchema>

function readIdTokens(id: string | undefined, ids: QueryParamValue | undefined): string[] {
  const tokens: string[] = []
  if (id) tokens.push(id)
  const lists = Array.isArray(ids) ? ids : ids ? [ids] : []
  for (const list of lists) tokens.push(...parseCommaSeparatedList(list))
  return [...new Set(tokens)]
}

export function parseCatalogVariantLabelsQuery(searchParams: URLSearchParams): CatalogVariantLabelQuery {
  const parsed = catalogVariantLabelsQuerySchema.parse(buildQueryParams(searchParams))
  const ids = readIdTokens(parsed.id, parsed.ids)
  if (ids.length > MAX_LABEL_IDS) {
    throw new z.ZodError([
      {
        code: z.ZodIssueCode.custom,
        message: CATALOG_VARIANT_LABEL_TOO_MANY_IDS,
        path: ['ids'],
      },
    ])
  }
  for (const id of ids) uuidSchema.parse(id)
  return {
    page: parsed.page,
    pageSize: parsed.pageSize,
    ids,
    productId: parsed.productId,
    search: sanitizeSearchTerm(parsed.search),
  }
}

export function buildCatalogVariantLabelFilters(query: Pick<CatalogVariantLabelQuery, 'ids' | 'productId' | 'search'>): Record<string, unknown> {
  const filters: Record<string, unknown> = {}
  if (query.ids.length === 1) {
    filters.id = { $eq: query.ids[0] }
  } else if (query.ids.length > 1) {
    filters.id = { $in: query.ids }
  }
  if (query.productId) {
    filters.product_id = { $eq: query.productId }
  }
  if (query.search) {
    const like = `%${escapeLikePattern(query.search)}%`
    filters.$or = [
      { name: { $ilike: like } },
      { sku: { $ilike: like } },
      { barcode: { $ilike: like } },
    ]
  }
  return filters
}

function readOptionalText(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

export function toCatalogVariantLabelItem(row: Record<string, unknown>): CatalogVariantLabelItem | null {
  const id = readOptionalText(row.id)
  if (!id || !uuidSchema.safeParse(id).success) return null
  return {
    id,
    sku: readOptionalText(row.sku),
    name: readOptionalText(row.name),
    is_active: typeof row.is_active === 'boolean' ? row.is_active : null,
  }
}

export async function listCatalogVariantLabels(
  engine: QueryEngine,
  scope: { tenantId: string; organizationId: string },
  query: CatalogVariantLabelQuery,
) {
  const result = await engine.query<LookupRow>(E.catalog.catalog_product_variant, {
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    fields: [...CATALOG_VARIANT_LABEL_FIELDS],
    filters: buildCatalogVariantLabelFilters(query),
    page: { page: query.page, pageSize: query.pageSize },
    sort: [{ field: 'sku', dir: SortDir.Asc }],
  })
  const items = (result.items ?? []).map(toCatalogVariantLabelItem).filter((item) => item !== null)
  const total = result.total ?? items.length
  return { items, total, totalPages: Math.ceil(total / query.pageSize) }
}
