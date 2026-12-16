import { z } from 'zod'
import { parseBooleanFlag } from '@open-mercato/shared/lib/boolean'
import { sanitizeSearchTerm } from '@open-mercato/shared/lib/query/sanitizeSearchTerm'
import { createCatalogPriceKindList } from '@open-mercato/core/modules/catalog/services/catalogPriceKindList'
import { E } from '#generated/entities.ids.generated'
import * as F from '#generated/entities/catalog_price_kind'
import { createPagedListResponseSchema, createSalesCrudOpenApi } from '../openapi'
import { buildFieldSearchFilter } from '../utils'

const routeMetadata = {
  GET: { requireAuth: true, requireFeatures: ['sales.channels.manage'] },
}

export const metadata = routeMetadata

const listSchema = z
  .object({
    page: z.coerce.number().min(1).default(1),
    pageSize: z.coerce.number().min(1).max(100).default(50),
    search: z.string().optional(),
    isActive: z.string().optional(),
  })
  .passthrough()

export const GET = createCatalogPriceKindList({
  metadata: routeMetadata,
  indexer: { entityType: E.catalog.catalog_price_kind },
  list: {
    schema: listSchema,
    entityId: E.catalog.catalog_price_kind,
    fields: [
      F.id,
      F.code,
      F.title,
      F.currency_code,
      F.display_mode,
      F.is_active,
    ],
    buildFilters: async (query) => {
      const filters: Record<string, unknown> = {}
      const term = sanitizeSearchTerm(query.search)
      const searchFilter = buildFieldSearchFilter(term, [F.code, F.title, F.currency_code])
      if (searchFilter) Object.assign(filters, searchFilter)
      const isActive = parseBooleanFlag(query.isActive)
      if (isActive !== undefined) {
        filters[F.is_active] = isActive
      }
      return filters
    },
  },
})

const priceKindSchema = z.object({
  id: z.string().uuid(),
  code: z.string(),
  title: z.string(),
  currency_code: z.string().nullable().optional(),
  display_mode: z.string(),
  is_active: z.boolean(),
})

export const openApi = createSalesCrudOpenApi({
  resourceName: 'Price kind',
  pluralName: 'Price kinds',
  description: 'Lists available price kinds that can be used when pricing sales channels and offers.',
  querySchema: listSchema,
  listResponseSchema: createPagedListResponseSchema(priceKindSchema),
})
