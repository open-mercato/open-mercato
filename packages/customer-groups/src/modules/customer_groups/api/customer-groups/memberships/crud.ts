import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { makeCrudRoute } from '@open-mercato/shared/lib/crud/factory'
import { CrudHttpError, notFound } from '@open-mercato/shared/lib/crud/errors'
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { E } from '#generated/entities.ids.generated'
import { CustomerGroupMembership } from '../../../data/entities'
import { buildCustomerScopeListFilter, customerScopeJoin, isCustomerInScope } from '../../../lib/customerScope'

const rawBodySchema = z.object({}).passthrough()
type RawCustomerGroupMembershipInput = z.infer<typeof rawBodySchema>

export const customerGroupMembershipListQuerySchema = z
  .object({
    page: z.coerce.number().min(1).default(1),
    pageSize: z.coerce.number().min(1).max(100).default(50),
    id: z.string().uuid().optional(),
    customerId: z.string().uuid().optional(),
    groupId: z.string().uuid().optional(),
    activeOnly: z.string().optional(),
    sortField: z.string().optional(),
    sortDir: z.enum(['asc', 'desc']).optional(),
  })
  .passthrough()

export type CustomerGroupMembershipListQuery = z.infer<typeof customerGroupMembershipListQuerySchema>

export const customerGroupMembershipRouteMetadata = {
  GET: { requireAuth: true, requireFeatures: ['customer_groups.memberships.view'] },
  POST: { requireAuth: true, requireFeatures: ['customer_groups.memberships.manage'] },
  PUT: { requireAuth: true, requireFeatures: ['customer_groups.memberships.manage'] },
  DELETE: { requireAuth: true, requireFeatures: ['customer_groups.memberships.manage'] },
}

const NO_MATCH_MEMBERSHIP_ID = '00000000-0000-0000-0000-000000000000'

const customerGroupMembershipListFields = [
  'id',
  'organization_id',
  'tenant_id',
  'group_id',
  'customer_id',
  'source',
  'valid_from',
  'valid_until',
  'assigned_by_user_id',
  'notes',
  'created_at',
  'updated_at',
]

export const customerGroupMembershipCrud = makeCrudRoute<
  RawCustomerGroupMembershipInput,
  RawCustomerGroupMembershipInput,
  CustomerGroupMembershipListQuery
>({
  metadata: customerGroupMembershipRouteMetadata,
  orm: {
    entity: CustomerGroupMembership,
    idField: 'id',
    // Tenant-scoped only, matching `CustomerGroup` — see the doc comment above
    // `scopeFromContext`.
    orgField: null,
    tenantField: 'tenantId',
    softDeleteField: 'deletedAt',
  },
  indexer: { entityType: E.customer_groups.customer_group_membership },
  list: {
    schema: customerGroupMembershipListQuerySchema,
    entityId: E.customer_groups.customer_group_membership,
    fields: customerGroupMembershipListFields,
    sortFieldMap: {
      createdAt: 'created_at',
      updatedAt: 'updated_at',
      validFrom: 'valid_from',
      validUntil: 'valid_until',
    },
    joins: [customerScopeJoin],
    buildFilters: async (query, ctx) => {
      const filters: Record<string, unknown> = {}
      if (query.id) filters.id = { $eq: query.id }
      if (query.customerId) filters.customer_id = { $eq: query.customerId }
      if (query.groupId) filters.group_id = { $eq: query.groupId }
      // `beforeList` already verified a named customer; any other list must be
      // narrowed to memberships whose customer is in the caller's organizations.
      if (!query.customerId && Array.isArray(ctx.organizationIds)) {
        const em = (ctx.container.resolve('em') as EntityManager).fork()
        const scopeFilter = await buildCustomerScopeListFilter(em, ctx.organizationIds)
        if (scopeFilter) Object.assign(filters, scopeFilter)
        else filters.id = { $eq: NO_MATCH_MEMBERSHIP_ID }
      }
      const activeOnly = parseBooleanToken(query.activeOnly)
      if (activeOnly === true) {
        const now = new Date()
        filters.$and = [
          { $or: [{ valid_from: null }, { valid_from: { $lte: now } }] },
          { $or: [{ valid_until: null }, { valid_until: { $gte: now } }] },
        ]
      }
      return filters
    },
  },
  actions: {
    create: { commandId: 'customer_group.memberships.create', schema: rawBodySchema, response: ({ result }) => ({ id: result.id }) },
    update: { commandId: 'customer_group.memberships.update', schema: rawBodySchema, response: () => ({ ok: true }) },
    delete: {
      commandId: 'customer_group.memberships.delete',
      mapInput: ({ raw }) => ({ id: raw.query.id }),
      response: () => ({ ok: true }),
    },
  },
  hooks: {
    beforeList: async (query, ctx) => {
      if (!query.customerId) return
      const em = (ctx.container.resolve('em') as EntityManager).fork()
      const tenantId = ctx.auth?.tenantId
      if (!tenantId) throw new CrudHttpError(400, { error: '[internal] customer group membership scope is missing a tenant id' })
      if (await isCustomerInScope(em, query.customerId, { tenantId, organizationIds: ctx.organizationIds })) return
      const { translate } = await resolveTranslations()
      throw notFound(translate('customer_groups.errors.customerNotFound', 'Customer not found.'))
    },
  },
})
