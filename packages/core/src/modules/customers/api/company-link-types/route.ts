import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { makeCrudRoute } from '@open-mercato/shared/lib/crud/factory'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { escapeLikePattern } from '@open-mercato/shared/lib/db/escapeLikePattern'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { E } from '#generated/entities.ids.generated'
import { CustomerCompanyLinkType } from '../../data/entities'
import {
  companyLinkDependencyTypeSchema,
  companyLinkTypeCreateSchema,
  companyLinkTypeUpdateSchema,
} from '../../data/validators'
import { countActiveLinksByType } from '../../lib/companyLinks'
import { withScopedPayload } from '../utils'
import {
  createCustomersCrudOpenApi,
  createPagedListResponseSchema,
  defaultOkResponseSchema,
} from '../openapi'

const rawBodySchema = z.object({}).passthrough()

const listSchema = z
  .object({
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(100).default(100),
    search: z.string().max(200).optional(),
    organizationId: z.string().uuid().optional(),
    sortField: z.string().optional(),
    sortDir: z.enum(['asc', 'desc']).optional(),
  })
  .passthrough()

const routeMetadata = {
  GET: { requireAuth: true, requireFeatures: ['customers.companies.view'] },
  POST: { requireAuth: true, requireFeatures: ['customers.settings.manage'] },
  PUT: { requireAuth: true, requireFeatures: ['customers.settings.manage'] },
  DELETE: { requireAuth: true, requireFeatures: ['customers.settings.manage'] },
}

export const metadata = routeMetadata

function readString(record: Record<string, unknown>, ...keys: string[]): string | null {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string') return value
  }
  return null
}

function toListItem(item: Record<string, unknown>) {
  return {
    id: readString(item, 'id') ?? '',
    name: readString(item, 'name') ?? '',
    dependencyType: readString(item, 'dependency_type', 'dependencyType') ?? 'equal',
    parentLabel: readString(item, 'parent_label', 'parentLabel'),
    childLabel: readString(item, 'child_label', 'childLabel'),
    organizationId: readString(item, 'organization_id', 'organizationId'),
    tenantId: readString(item, 'tenant_id', 'tenantId'),
    updatedAt: readString(item, 'updated_at', 'updatedAt'),
    usageCount: 0,
  }
}

const crud = makeCrudRoute({
  metadata: routeMetadata,
  orm: {
    entity: CustomerCompanyLinkType,
    idField: 'id',
    orgField: 'organizationId',
    tenantField: 'tenantId',
    softDeleteField: 'deletedAt',
  },
  indexer: { entityType: E.customers.customer_company_link_type },
  list: {
    schema: listSchema,
    entityId: E.customers.customer_company_link_type,
    disableListCache: true,
    fields: ['id', 'name', 'dependency_type', 'parent_label', 'child_label', 'organization_id', 'tenant_id', 'updated_at'],
    sortFieldMap: { name: 'name', updatedAt: 'updated_at' },
    defaultSort: { field: 'name', dir: 'asc' },
    buildFilters: async (query) => {
      const filters: Record<string, unknown> = {}
      if (typeof query.search === 'string' && query.search.trim()) {
        filters.name = { $ilike: `%${escapeLikePattern(query.search.trim())}%` }
      }
      if (query.organizationId) filters.organization_id = { $eq: query.organizationId }
      return filters
    },
    transformItem: (item: Record<string, unknown>) => toListItem(item),
  },
  hooks: {
    afterList: async (payload, ctx) => {
      const items: Array<Record<string, unknown>> = Array.isArray(payload?.items) ? payload.items : []
      const tenantId = ctx.auth?.tenantId ?? null
      if (!items.length || !tenantId) return
      const ids = items.map((item) => item.id).filter((id): id is string => typeof id === 'string' && id.length > 0)
      const em = ctx.container.resolve('em') as EntityManager
      const counts = await countActiveLinksByType(em, tenantId, ctx.organizationIds ?? null, ids)
      for (const item of items) {
        item.usageCount = typeof item.id === 'string' ? counts.get(item.id.toLowerCase()) ?? 0 : 0
      }
    },
  },
  actions: {
    create: {
      commandId: 'customers.company_link_types.create',
      schema: rawBodySchema,
      mapInput: async ({ raw, ctx }) => {
        const { translate } = await resolveTranslations()
        return companyLinkTypeCreateSchema.parse(withScopedPayload(raw ?? {}, ctx, translate))
      },
      response: ({ result }) => ({ id: result?.linkTypeId ?? null }),
      status: 201,
    },
    update: {
      commandId: 'customers.company_link_types.update',
      schema: rawBodySchema,
      mapInput: async ({ raw }) => companyLinkTypeUpdateSchema.parse(raw ?? {}),
      response: () => ({ ok: true }),
    },
    delete: {
      commandId: 'customers.company_link_types.delete',
      schema: rawBodySchema,
      mapInput: async ({ parsed, ctx }) => {
        const { translate } = await resolveTranslations()
        const id =
          parsed?.body?.id ??
          parsed?.id ??
          parsed?.query?.id ??
          (ctx.request ? new URL(ctx.request.url).searchParams.get('id') : null)
        if (!id) {
          throw new CrudHttpError(400, {
            error: translate('customers.companyLinkTypes.errors.idRequired', 'Relationship type id is required'),
          })
        }
        return { id }
      },
      response: () => ({ ok: true }),
    },
  },
})

export const GET = crud.GET
export const POST = crud.POST
export const PUT = crud.PUT
export const DELETE = crud.DELETE

const linkTypeListItemSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  dependencyType: companyLinkDependencyTypeSchema,
  parentLabel: z.string().nullable(),
  childLabel: z.string().nullable(),
  organizationId: z.string().uuid().nullable(),
  tenantId: z.string().uuid().nullable(),
  updatedAt: z.string().nullable(),
  usageCount: z.number().int().nonnegative(),
})

const linkTypeBodySchema = z.object({
  name: z.string().min(1).max(150),
  dependencyType: companyLinkDependencyTypeSchema,
  parentLabel: z.string().min(1).max(150).nullable().optional(),
  childLabel: z.string().min(1).max(150).nullable().optional(),
})

const linkTypeCreateBodySchema = linkTypeBodySchema.extend({
  organizationId: z
    .string()
    .uuid()
    .optional()
    .describe('Organization the type belongs to; defaults to the selected organization.'),
})

export const openApi = createCustomersCrudOpenApi({
  resourceName: 'CompanyLinkType',
  querySchema: listSchema,
  listResponseSchema: createPagedListResponseSchema(linkTypeListItemSchema),
  create: {
    schema: linkTypeCreateBodySchema,
    responseSchema: z.object({ id: z.string().uuid().nullable() }),
    description:
      'Creates a company relationship type. `parent_child` types require both labels; `equal` types ignore them. Errors: 409 `company_link_type_duplicate_name`.',
  },
  update: {
    schema: companyLinkTypeUpdateSchema,
    responseSchema: defaultOkResponseSchema,
    description:
      'Updates a relationship type. Errors: 409 `company_link_type_dependency_type_locked` when the dependency type changes while relationships use the type, 409 `company_link_type_duplicate_name`, 400 `company_link_type_labels_required`.',
  },
  del: {
    schema: z.object({ id: z.string().uuid() }),
    responseSchema: defaultOkResponseSchema,
    description: 'Soft-deletes a relationship type. Errors: 409 `company_link_type_in_use` (with `count`) while relationships use it.',
  },
})
