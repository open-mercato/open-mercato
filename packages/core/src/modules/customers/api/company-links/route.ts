import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { makeCrudRoute } from '@open-mercato/shared/lib/crud/factory'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { E } from '#generated/entities.ids.generated'
import { CustomerCompanyLink } from '../../data/entities'
import {
  companyLinkCreateSchema,
  companyLinkDependencyTypeSchema,
  companyLinkUpdateSchema,
} from '../../data/validators'
import { MAX_COMPANY_LINKS } from '../../lib/companyLinks'
import { applyEntityIdRestriction, withScopedPayload } from '../utils'
import {
  createCustomersCrudOpenApi,
  createPagedListResponseSchema,
  defaultOkResponseSchema,
} from '../openapi'

const rawBodySchema = z.object({}).passthrough()

const listSchema = z
  .object({
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(100).default(50),
    id: z.string().uuid().optional(),
    companyId: z.string().uuid().optional(),
    linkTypeId: z.string().uuid().optional(),
    sortField: z.string().optional(),
    sortDir: z.enum(['asc', 'desc']).optional(),
  })
  .passthrough()

const routeMetadata = {
  GET: { requireAuth: true, requireFeatures: ['customers.companies.view'] },
  POST: { requireAuth: true, requireFeatures: ['customers.companies.manage'] },
  PUT: { requireAuth: true, requireFeatures: ['customers.companies.manage'] },
  DELETE: { requireAuth: true, requireFeatures: ['customers.companies.manage'] },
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
    linkTypeId: readString(item, 'link_type_id', 'linkTypeId'),
    dependencyType: readString(item, 'dependency_type', 'dependencyType') ?? 'equal',
    sourceCompanyId: readString(item, 'source_company_entity_id', 'sourceCompanyEntityId'),
    targetCompanyId: readString(item, 'target_company_entity_id', 'targetCompanyEntityId'),
    organizationId: readString(item, 'organization_id', 'organizationId'),
    tenantId: readString(item, 'tenant_id', 'tenantId'),
    createdAt: readString(item, 'created_at', 'createdAt'),
    updatedAt: readString(item, 'updated_at', 'updatedAt'),
  }
}

async function resolveCompanyLinkIds(
  em: EntityManager,
  tenantId: string,
  organizationIds: string[] | null,
  companyId: string,
): Promise<string[]> {
  if (organizationIds !== null && !organizationIds.length) return []
  const normalizedId = companyId.toLowerCase()
  const rows = await findWithDecryption(
    em,
    CustomerCompanyLink,
    {
      tenantId,
      ...(organizationIds !== null ? { organizationId: { $in: organizationIds } } : {}),
      deletedAt: null,
      $or: [{ sourceCompanyEntityId: normalizedId }, { targetCompanyEntityId: normalizedId }],
    },
    { fields: ['id'], limit: MAX_COMPANY_LINKS, orderBy: { id: 'asc' } },
    { tenantId, organizationId: null },
  )
  return rows.map((row) => row.id)
}

const crud = makeCrudRoute({
  metadata: routeMetadata,
  orm: {
    entity: CustomerCompanyLink,
    idField: 'id',
    orgField: 'organizationId',
    tenantField: 'tenantId',
    softDeleteField: 'deletedAt',
  },
  indexer: { entityType: E.customers.customer_company_link },
  list: {
    schema: listSchema,
    entityId: E.customers.customer_company_link,
    fields: [
      'id',
      'link_type_id',
      'dependency_type',
      'source_company_entity_id',
      'target_company_entity_id',
      'organization_id',
      'tenant_id',
      'created_at',
      'updated_at',
    ],
    sortFieldMap: { createdAt: 'created_at', updatedAt: 'updated_at' },
    defaultSort: { field: 'createdAt', dir: 'asc' },
    buildFilters: async (query, ctx) => {
      const filters: Record<string, unknown> = {}
      if (query.id) filters.id = { $eq: query.id.toLowerCase() }
      if (query.linkTypeId) filters.link_type_id = { $eq: query.linkTypeId.toLowerCase() }
      if (query.companyId) {
        const tenantId = ctx?.auth?.tenantId ?? null
        if (!tenantId) {
          applyEntityIdRestriction(filters, [])
        } else {
          const em = ctx.container.resolve('em') as EntityManager
          applyEntityIdRestriction(filters, await resolveCompanyLinkIds(em, tenantId, ctx.organizationIds ?? null, query.companyId))
        }
      }
      return filters
    },
    transformItem: (item: Record<string, unknown>) => toListItem(item),
  },
  actions: {
    create: {
      commandId: 'customers.company_links.create',
      schema: rawBodySchema,
      mapInput: async ({ raw, ctx }) => {
        const { translate } = await resolveTranslations()
        return companyLinkCreateSchema.parse(withScopedPayload(raw ?? {}, ctx, translate))
      },
      response: ({ result }) => ({ id: result?.linkId ?? null }),
      status: 201,
    },
    update: {
      commandId: 'customers.company_links.update',
      schema: rawBodySchema,
      mapInput: async ({ raw }) => companyLinkUpdateSchema.parse(raw ?? {}),
      response: () => ({ ok: true }),
    },
    delete: {
      commandId: 'customers.company_links.delete',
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
            error: translate('customers.companyLinks.errors.idRequired', 'Relationship id is required'),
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

const linkListItemSchema = z.object({
  id: z.string().uuid(),
  linkTypeId: z.string().uuid().nullable(),
  dependencyType: companyLinkDependencyTypeSchema,
  sourceCompanyId: z.string().uuid().nullable(),
  targetCompanyId: z.string().uuid().nullable(),
  organizationId: z.string().uuid().nullable(),
  tenantId: z.string().uuid().nullable(),
  createdAt: z.string().nullable(),
  updatedAt: z.string().nullable(),
})

const linkCreateBodySchema = z.object({
  organizationId: z
    .string()
    .uuid()
    .optional()
    .describe('Organization to create the relationship in; defaults to the selected organization. Both companies and the type must belong to it.'),
  linkTypeId: z.string().uuid(),
  linkTypeUpdatedAt: z
    .string()
    .optional()
    .describe('The `updatedAt` of the relationship type the direction was chosen for. When sent, a type that changed since then answers 409 `company_link_type_changed` and nothing is stored.'),
  sourceCompanyId: z.string().uuid(),
  targetCompanyId: z.string().uuid(),
})

export const openApi = createCustomersCrudOpenApi({
  resourceName: 'CompanyLink',
  querySchema: listSchema,
  listResponseSchema: createPagedListResponseSchema(linkListItemSchema),
  create: {
    schema: linkCreateBodySchema,
    responseSchema: z.object({ id: z.string().uuid().nullable() }),
    description:
      'Creates a relationship between two companies. For `parent_child` types the source company is the parent and the target is the child; `equal` pairs are stored in a canonical order. Errors: 409 `company_link_self`, `company_link_duplicate`, `company_link_parent_exists`, `company_link_cycle`, `company_link_cardinality_limit`, `company_link_type_changed`; 404 `company_link_type_not_found`, `company_link_company_not_found`.',
  },
  update: {
    schema: companyLinkUpdateSchema,
    responseSchema: defaultOkResponseSchema,
    description:
      'Changes the relationship type or flips its direction; the company pair cannot change. Errors: 400 `company_link_direction_required`, `company_link_pair_changed`; 404 `company_link_not_found`; 409 as for create (`linkTypeUpdatedAt` is checked against the resulting type), plus `company_link_changed` when a request without a version header races a type change.',
  },
  del: {
    schema: z.object({ id: z.string().uuid() }),
    responseSchema: defaultOkResponseSchema,
    description: 'Soft-deletes a relationship. Errors: 404 `company_link_not_found`; 409 `company_link_changed` when a request without a version header races a type change.',
  },
})
