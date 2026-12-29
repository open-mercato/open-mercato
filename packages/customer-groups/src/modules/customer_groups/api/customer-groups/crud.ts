import { z } from 'zod'
import { makeCrudRoute } from '@open-mercato/shared/lib/crud/factory'
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'
import { buildIlikeTerm } from '@open-mercato/shared/lib/db/buildIlikeTerm'
import { E } from '#generated/entities.ids.generated'
import { CustomerGroup } from '../../data/entities'

const rawBodySchema = z.object({}).passthrough()
type RawCustomerGroupInput = z.infer<typeof rawBodySchema>

export const customerGroupListQuerySchema = z
  .object({
    page: z.coerce.number().min(1).default(1),
    pageSize: z.coerce.number().min(1).max(100).default(50),
    id: z.string().uuid().optional(),
    search: z.string().optional(),
    kind: z.string().optional(),
    parentId: z.string().uuid().optional(),
    isActive: z.string().optional(),
    isDefault: z.string().optional(),
    sortField: z.string().optional(),
    sortDir: z.enum(['asc', 'desc']).optional(),
  })
  .passthrough()

export type CustomerGroupListQuery = z.infer<typeof customerGroupListQuerySchema>

export const customerGroupRouteMetadata = {
  GET: { requireAuth: true, requireFeatures: ['customer_groups.groups.view'] },
  POST: { requireAuth: true, requireFeatures: ['customer_groups.groups.manage'] },
  PUT: { requireAuth: true, requireFeatures: ['customer_groups.groups.manage'] },
  DELETE: { requireAuth: true, requireFeatures: ['customer_groups.groups.manage'] },
}

const customerGroupListFields = [
  'id',
  'organization_id',
  'tenant_id',
  'code',
  'name',
  'description',
  'kind',
  'parent_id',
  'priority',
  'is_default',
  'is_active',
  'metadata',
  'created_at',
  'updated_at',
]

export const customerGroupCrud = makeCrudRoute<RawCustomerGroupInput, RawCustomerGroupInput, CustomerGroupListQuery>({
  metadata: customerGroupRouteMetadata,
  orm: {
    entity: CustomerGroup,
    idField: 'id',
    // `organization_id` is a nullable column (mirrors `CatalogPriceKind`), but groups are
    // tenant-scoped, not organization-scoped — `orgField: null` disables the CRUD
    // factory's organization filter/requirement entirely, exactly like
    // `catalog/api/price-kinds/route.ts`.
    orgField: null,
    tenantField: 'tenantId',
    softDeleteField: 'deletedAt',
  },
  indexer: { entityType: E.customer_groups.customer_group },
  list: {
    schema: customerGroupListQuerySchema,
    entityId: E.customer_groups.customer_group,
    fields: customerGroupListFields,
    sortFieldMap: {
      priority: 'priority',
      name: 'name',
      code: 'code',
      createdAt: 'created_at',
      updatedAt: 'updated_at',
    },
    buildFilters: async (query) => {
      const filters: Record<string, unknown> = {}
      if (query.id) filters.id = { $eq: query.id }
      if (query.search) {
        const pattern = buildIlikeTerm(query.search)
        filters.$or = [{ code: { $ilike: pattern } }, { name: { $ilike: pattern } }]
      }
      if (query.kind) filters.kind = { $eq: query.kind }
      if (query.parentId) filters.parent_id = { $eq: query.parentId }
      const isActive = parseBooleanToken(query.isActive)
      if (isActive !== null) filters.is_active = { $eq: isActive }
      const isDefault = parseBooleanToken(query.isDefault)
      if (isDefault !== null) filters.is_default = { $eq: isDefault }
      return filters
    },
  },
  // Emits `customer_groups.group.created|updated|deleted` (the factory composes
  // `${module}.${entity}.${action}`), matching the ids declared in `events.ts`.
  events: { module: 'customer_groups', entity: 'group', persistent: true },
  actions: {
    create: {
      commandId: 'customer_groups.groups.create',
      schema: rawBodySchema,
      response: ({ result }) => ({ id: result.id, isDefault: result.isDefault }),
    },
    update: { commandId: 'customer_groups.groups.update', schema: rawBodySchema, response: () => ({ ok: true }) },
    delete: {
      commandId: 'customer_groups.groups.delete',
      mapInput: ({ raw }) => ({ id: raw.query.id }),
      response: () => ({ ok: true }),
    },
  },
})
