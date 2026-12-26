import type { EntityManager } from '@mikro-orm/postgresql'
import { z } from 'zod'
import { resolveRouteRecordReadGuard } from '@open-mercato/shared/lib/access/route'
import { makeCrudRoute, type CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import { badRequest, CrudHttpError, notFound } from '@open-mercato/shared/lib/crud/errors'
import { isEncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import {
  CustomerDealCompanyLink,
  CustomerEntity,
  CustomerPersonCompanyLink,
} from '../../data/entities'
import { E } from '#generated/entities.ids.generated'
import { companyCreateSchema, companyParentIdSchema, companyUpdateSchema } from '../../data/validators'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import {
  applyEntityIdExclusion,
  applyEntityIdRestriction,
  resolveListSearchEntityIds,
  withScopedPayload,
} from '../utils'
import {
  buildCustomFieldFiltersFromQuery,
  extractAllCustomFieldEntries,
  splitCustomFieldPayload,
} from '@open-mercato/shared/lib/crud/custom-fields'
import { buildIlikeTerm } from '@open-mercato/shared/lib/db/buildIlikeTerm'
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'
import { isUuidListParam, splitIdListParam } from '@open-mercato/shared/lib/crud/ids'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { buildAdvancedFilterFieldPolicy, consumeAuthorizedAdvancedFilterState, mergeAdvancedFilterTree } from '@open-mercato/shared/lib/crud/advanced-filter-integration'
import { PROFILE_PRESENCE_ALIAS, scopeCompanyProfileFilters } from '../../lib/companyProfileFilters'
import { expandCreatedAtDayRules } from '../../lib/createdAtDayFilter'
import {
  applyRelationshipHealthFilters,
  relationshipHealthFilterDescription,
  relationshipHealthQuerySchema,
} from '../../lib/relationshipHealthFilter'
import {
  createCustomersCrudOpenApi,
  createPagedListResponseSchema,
  defaultOkResponseSchema,
  lastContactedAtSchema,
  lastContactedListParametersError,
  lastContactedListUnavailableError,
  withListGetErrors,
} from '../openapi'
import { applyLastContactedAtToExport, rememberLastContactContext, withListLastContactedAt } from '../../lib/interactionRecencyHttp'
import {
  hasFeatureInListScope,
  NEXT_INTERACTION_REQUIRED_FEATURE,
  readItemOrganizationId,
  redactNextInteraction,
  resolveListItemFeatureOrganizations,
  withNextInteractionFieldsDenied,
} from '../../lib/interactionRecency'
import {
  filterActivePersonCompanyLinks,
  withActiveCustomerPersonCompanyLinkFilter,
  withCustomerPersonCompanyLinkScope,
  withScopedCustomerDealLinkWhere,
} from '../../lib/personCompanyLinkTable'
import { bindCompanyMutationScope } from './mutationScope'
import { normalizeCompanyProfilePayload } from './payload'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { withExactAmounts } from '@open-mercato/shared/lib/decimal'
import type { QueryJoinEdge } from '@open-mercato/shared/lib/query/types'
import { COMPANY_HIERARCHY_CONFLICT_CODE } from '../../lib/companyHierarchy'
import {
  hasCompanyRelationshipTypeFilterRule,
  loadCompanyListBatch,
  rewriteCompanyRelationshipTypeFilterRules,
} from '../../lib/companyRelationshipTypes'
import { COMPANY_RELATIONSHIP_TYPE_FILTER_FIELD } from '../../lib/companyRelationshipTypeConstants'

const logger = createLogger('customers')

const rawBodySchema = z.object({}).passthrough()

const listSchema = z
  .object({
    page: z.coerce.number().min(1).default(1),
    pageSize: z.coerce.number().min(1).max(100).default(50),
    search: z.string().optional(),
    email: z.string().optional(),
    emailStartsWith: z.string().optional(),
    emailContains: z.string().optional(),
    sortField: z.string().optional(),
    sortDir: z.enum(['asc', 'desc']).optional(),
    status: z.string().optional(),
    lifecycleStage: z.string().optional(),
    relationshipHealth: relationshipHealthQuerySchema,
    source: z.string().optional(),
    hasEmail: z.string().optional(),
    hasPhone: z.string().optional(),
    hasNextInteraction: z.string().optional(),
    createdFrom: z.string().optional(),
    createdTo: z.string().optional(),
    id: z.string().uuid().optional(),
    exactOrganizationId: z.string().uuid().optional(),
    exactTenantId: z.string().uuid().optional(),
    parentCompanyId: companyParentIdSchema.optional(),
    tagIds: z
      .string()
      .optional()
      .refine(isUuidListParam, { message: 'tagIds must be a comma-separated list of UUIDs' }),
    tagIdsEmpty: z.string().optional(),
    excludeIds: z.string().optional(),
    excludeLinkedPersonId: z.string().uuid().optional(),
    excludeLinkedCompanyId: z.string().uuid().optional(),
    excludeLinkedDealId: z.string().uuid().optional(),
  })
  .passthrough()

const routeMetadata = {
  GET: { requireAuth: true, requireFeatures: ['customers.companies.view'] },
  POST: { requireAuth: true, requireFeatures: ['customers.companies.manage'] },
  PUT: { requireAuth: true, requireFeatures: ['customers.companies.manage'] },
  DELETE: { requireAuth: true, requireFeatures: ['customers.companies.manage'] },
}

export const metadata = routeMetadata

const COMPANY_MONEY_FIELDS = ['annualRevenue'] as const
const COMPANY_HYDRATION_BATCH_SIZE = 1000

async function resolveCompanyListScope(ctx: CrudCtx) {
  const tenantId = ctx.auth?.tenantId
  if (!tenantId) {
    const { translate } = await resolveTranslations()
    throw badRequest(translate('customers.errors.tenant_required'))
  }
  return { em: ctx.container.resolve<EntityManager>('em'), tenantId, organizationIds: ctx.organizationIds ?? null }
}

const companyListJoins = (): QueryJoinEdge[] => [
  {
    alias: 'tag_assignments',
    table: 'customer_tag_assignments',
    from: { field: 'id' },
    to: { field: 'entity_id' },
    type: 'left',
  },
  {
    alias: 'company_hierarchy',
    entityId: E.customers.customer_company_profile,
    table: 'customer_companies',
    from: { field: 'id' },
    to: { field: 'entity_id' },
    type: 'left',
  },
  {
    alias: PROFILE_PRESENCE_ALIAS,
    entityId: E.customers.customer_company_profile,
    table: 'customer_companies',
    from: { field: 'id' },
    to: { field: 'entity_id' },
    type: 'left',
  },
]

const companyListFields = [
  'id',
  'display_name',
  'description',
  'owner_user_id',
  'created_by_user_id',
  'primary_email',
  'primary_phone',
  'status',
  'is_active',
  'lifecycle_stage',
  'relationship_health',
  'source',
  'next_interaction_at',
  'next_interaction_name',
  'next_interaction_ref_id',
  'next_interaction_icon',
  'next_interaction_color',
  'organization_id',
  'tenant_id',
  'kind',
  'created_at',
  'updated_at',
]
const companyAdvancedFilterFields = [
  'company_profile.legal_name',
  'company_profile.brand_name',
  'company_profile.domain',
  'company_profile.website_url',
  'company_profile.industry',
  'company_profile.size_bucket',
  'company_profile.annual_revenue',
  'company_hierarchy.parent_company_id',
  'tag_assignments.tag_id',
  COMPANY_RELATIONSHIP_TYPE_FILTER_FIELD,
]
const isAdvancedFilterFieldAllowed = buildAdvancedFilterFieldPolicy(
  companyListFields, companyAdvancedFilterFields,
  { allowCustomFields: true },
)

const crud = makeCrudRoute({
  metadata: routeMetadata,
  orm: {
    entity: CustomerEntity,
    idField: 'id',
    orgField: 'organizationId',
    tenantField: 'tenantId',
    softDeleteField: 'deletedAt',
  },
  enrichers: { entityId: 'customers.company' },
  indexer: {
    entityType: E.customers.customer_entity,
  },
  list: {
    schema: listSchema,
    disableListCache: true,
    // Leave room for the viewer-specific last-contact read in the list request budget.
    inlineListCount: true,
    entityId: E.customers.customer_entity,
    fields: companyListFields,
    advancedFilterFields: companyAdvancedFilterFields,
    sortFieldMap: {
      name: 'display_name',
      displayName: 'display_name',
      display_name: 'display_name',
      email: 'primary_email',
      primaryEmail: 'primary_email',
      status: 'status',
      lifecycleStage: 'lifecycle_stage',
      source: 'source',
      nextInteractionAt: 'next_interaction_at',
      createdAt: 'created_at',
      updatedAt: 'updated_at',
    },
    buildFilters: async (query, ctx) => {
      const canViewNextInteraction = ctx ? await hasFeatureInListScope(ctx, NEXT_INTERACTION_REQUIRED_FEATURE) : false
      const allowsField = ctx?.listFieldPolicy?.allows ?? isAdvancedFilterFieldAllowed
      const tree = expandCreatedAtDayRules(await consumeAuthorizedAdvancedFilterState(
        query,
        canViewNextInteraction ? allowsField : withNextInteractionFieldsDenied(allowsField),
      ), 'UTC')
      const advancedFilterTree = tree && hasCompanyRelationshipTypeFilterRule(tree)
        ? await rewriteCompanyRelationshipTypeFilterRules(tree, await resolveCompanyListScope(ctx))
        : tree
      const filters: Record<string, unknown> = { kind: { $eq: 'company' } }
      if (query.id) filters.id = { $eq: query.id }
      if (query.exactOrganizationId) filters.organization_id = { $eq: query.exactOrganizationId }
      if (query.exactTenantId) filters.tenant_id = { $eq: query.exactTenantId }
      if (query.parentCompanyId) {
        filters['company_hierarchy.parent_company_id'] = { $eq: query.parentCompanyId }
      }
      if (query.search) {
        const matchingIds = ctx
          ? await resolveListSearchEntityIds({
              ctx,
              query: query.search,
              listEntityType: E.customers.customer_entity,
              listQuery: query,
              advancedFilterTree,
              sources: [
                {
                  entityType: E.customers.customer_entity,
                  fields: [
                    'display_name',
                    'primary_email',
                    'primary_phone',
                    'description',
                    'status',
                    'lifecycle_stage',
                    'source',
                    ...(canViewNextInteraction ? ['next_interaction_name'] : []),
                  ],
                },
                {
                  entityType: E.customers.customer_company_profile,
                  fields: [
                    'legal_name',
                    'brand_name',
                    'tax_id',
                    'domain',
                    'website_url',
                    'industry',
                    'size_bucket',
                    'annual_revenue',
                  ],
                  mapToEntityIds: {
                    table: 'customer_companies',
                    targetColumn: 'entity_id',
                  },
                },
              ],
            })
          : null
        if (matchingIds !== null) {
          applyEntityIdRestriction(filters, matchingIds)
        } else {
          const searchPattern = buildIlikeTerm(query.search)
          filters.$or = [
            { display_name: { $ilike: searchPattern } },
            { primary_email: { $ilike: searchPattern } },
            { primary_phone: { $ilike: searchPattern } },
            { description: { $ilike: searchPattern } },
            ...(canViewNextInteraction ? [{ next_interaction_name: { $ilike: searchPattern } }] : []),
          ]
        }
      }
      if (query.status) {
        filters.status = { $eq: query.status }
      }
      if (query.lifecycleStage) {
        filters.lifecycle_stage = { $eq: query.lifecycleStage }
      }
      if (query.source) {
        filters.source = { $eq: query.source }
      }
      const tagIds = splitIdListParam(query.tagIds)
      const tagIdsEmpty = parseBooleanToken(query.tagIdsEmpty) === true
      if (tagIdsEmpty) {
        filters.id = { $eq: '00000000-0000-0000-0000-000000000000' }
      } else if (tagIds.length > 0) {
        filters['tag_assignments.tag_id'] = { $in: tagIds }
      }
      const excludedIds = new Set<string>()
      const excludeIdsRaw = typeof query.excludeIds === 'string' ? query.excludeIds : ''
      excludeIdsRaw
        .split(',')
        .map((value: string) => value.trim())
        .filter((value: string) => value.length > 0)
        .forEach((value: string) => excludedIds.add(value))
      if (ctx && query.excludeLinkedPersonId) {
        try {
          const em = ctx.container.resolve('em') as EntityManager
          const decryptionScope = {
            tenantId: ctx.auth?.tenantId ?? null,
            organizationId: ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null,
          }
          const linkWhere = await withActiveCustomerPersonCompanyLinkFilter(
            em,
            withCustomerPersonCompanyLinkScope({ person: query.excludeLinkedPersonId }, decryptionScope),
            'customers.companies.GET',
          )
          const links = filterActivePersonCompanyLinks(
            await findWithDecryption(
              em,
              CustomerPersonCompanyLink,
              linkWhere,
              { populate: ['company'] },
              decryptionScope,
            ),
          )
          links.forEach((link) => {
            const companyId = link.company?.id
            if (typeof companyId === 'string' && companyId.length > 0) excludedIds.add(companyId)
          })
        } catch (err) {
          if (isEncryptionUnavailableError(err)) throw err
          logger.warn('exclusion lookup failed; falling back to base result set', { component: 'companies.list', err })
        }
      }
      if (typeof query.excludeLinkedCompanyId === 'string' && query.excludeLinkedCompanyId.length > 0) {
        excludedIds.add(query.excludeLinkedCompanyId)
      }
      if (ctx && query.excludeLinkedDealId) {
        try {
          const em = ctx.container.resolve('em') as EntityManager
          const decryptionScope = {
            tenantId: ctx.auth?.tenantId ?? null,
            organizationId: ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null,
          }
          const links = await findWithDecryption(
            em,
            CustomerDealCompanyLink,
            withScopedCustomerDealLinkWhere(query.excludeLinkedDealId, decryptionScope),
            { populate: ['company'] },
            decryptionScope,
          )
          links.forEach((link) => {
            const companyId = link.company?.id
            if (typeof companyId === 'string' && companyId.length > 0) excludedIds.add(companyId)
          })
        } catch (err) {
          if (isEncryptionUnavailableError(err)) throw err
          logger.warn('exclusion lookup failed; falling back to base result set', { component: 'companies.list', err })
        }
      }
      applyEntityIdExclusion(filters, Array.from(excludedIds))
      const email = typeof query.email === 'string' ? query.email.trim().toLowerCase() : ''
      const emailStartsWith = typeof query.emailStartsWith === 'string' ? query.emailStartsWith.trim().toLowerCase() : ''
      const emailContains = typeof query.emailContains === 'string' ? query.emailContains.trim().toLowerCase() : ''
      if (email) {
        filters.primary_email = { $eq: email }
      } else if (emailStartsWith) {
        filters.primary_email = { $ilike: buildIlikeTerm(emailStartsWith, 'startsWith') }
      } else if (emailContains) {
        filters.primary_email = { $ilike: buildIlikeTerm(emailContains) }
      }
      const hasEmail = parseBooleanToken(query.hasEmail)
      if (!email && !emailStartsWith && !emailContains && hasEmail !== null) {
        filters.primary_email = { $exists: hasEmail }
      }
      const hasPhone = parseBooleanToken(query.hasPhone)
      if (hasPhone !== null) {
        filters.primary_phone = { $exists: hasPhone }
      }
      const hasNextInteraction = parseBooleanToken(query.hasNextInteraction)
      if (hasNextInteraction !== null && canViewNextInteraction) {
        filters.next_interaction_at = { $exists: hasNextInteraction }
      }
      const createdRange: Record<string, Date> = {}
      if (query.createdFrom) {
        const from = new Date(query.createdFrom)
        if (!Number.isNaN(from.getTime())) createdRange.$gte = from
      }
      if (query.createdTo) {
        const to = new Date(query.createdTo)
        if (!Number.isNaN(to.getTime())) createdRange.$lte = to
      }
      if (Object.keys(createdRange).length) {
        filters.created_at = createdRange
      }
      if (ctx) {
        try {
          const em = ctx.container.resolve('em') as EntityManager
          const cfFilters = await buildCustomFieldFiltersFromQuery({
            entityIds: [E.customers.customer_entity, E.customers.customer_company_profile],
            query,
            em,
            tenantId: ctx.auth?.tenantId ?? null,
            allowsField: ctx.listFieldPolicy?.allows,
          })
          Object.assign(filters, cfFilters)
        } catch (err) {
          logger.warn('custom field filter resolution failed; falling back to base filters', { component: 'companies.list', err })
        }
      }
      await applyRelationshipHealthFilters(filters, advancedFilterTree, query.relationshipHealth)
      if (!ctx) return filters
      const merged = mergeAdvancedFilterTree(filters, advancedFilterTree)
      return query.parentCompanyId || advancedFilterTree
        ? scopeCompanyProfileFilters(merged, ctx, routeMetadata.GET.requireFeatures)
        : merged
    },
    customFieldSources: [
      {
        entityId: E.customers.customer_company_profile,
        table: 'customer_companies',
        alias: 'company_profile',
        recordIdColumn: 'id',
        join: { fromField: 'id', toField: 'entity_id' },
      },
    ],
    joins: companyListJoins(),
    transformItem: (item) => {
      if (!item || typeof item !== 'object') return item
      const record = item as Record<string, unknown>
      const normalized: Record<string, unknown> = { ...record }
      delete normalized.kind
      const cfEntries = extractAllCustomFieldEntries(record)
      for (const key of Object.keys(normalized)) {
        if (key.startsWith('cf:')) {
          delete normalized[key]
        }
      }
      return { ...normalized, ...cfEntries }
    },
  },
  actions: {
    create: {
      commandId: 'customers.companies.create',
      schema: rawBodySchema,
      mapInput: async ({ raw, ctx }) => {
        const { translate } = await resolveTranslations()
        const scoped = withScopedPayload(raw ?? {}, ctx, translate)
        const { base, custom } = splitCustomFieldPayload(scoped)
        const parsed = withExactAmounts(companyCreateSchema.parse(base), base, COMPANY_MONEY_FIELDS)
        if (parsed.taxId || parsed.identifiers?.length) bindCompanyMutationScope(ctx, parsed.organizationId)
        return Object.keys(custom).length ? { ...parsed, customFields: custom } : parsed
      },
      response: ({ result }) => ({
        id: result?.entityId ?? result?.id ?? null,
        companyId: result?.companyId ?? null,
      }),
      status: 201,
    },
    update: {
      commandId: 'customers.companies.update',
      schema: rawBodySchema,
      mapInput: async ({ raw, ctx }) => {
        const { translate } = await resolveTranslations()
        const scoped = withScopedPayload(raw ?? {}, ctx, translate, {
          organizationForbiddenError: () => notFound(translate('customers.errors.company_not_found', 'Company not found')),
        })
        if (Object.hasOwn(scoped, 'identifiers')) throw badRequest(translate('customers.identifiers.errors.collection'))
        const normalized = normalizeCompanyProfilePayload(scoped, translate)
        const { base, custom } = splitCustomFieldPayload(normalized)
        const parsed = withExactAmounts(companyUpdateSchema.parse(base), base, COMPANY_MONEY_FIELDS)
        return Object.keys(custom).length ? { ...parsed, customFields: custom } : parsed
      },
      // Return the freshly-bumped updatedAt so inline-edit detail pages can refresh
      // their optimistic-lock token between sequential saves (avoids a false 409 on
      // the 2nd inline edit now that locking is default-ON). #2055. The factory hands
      // the updated entity here; read defensively in case a `{ result }` wrapper arrives.
      response: (arg: { result?: unknown; updatedAt?: Date | string | null }) => {
        const raw = arg?.updatedAt
          ?? (arg?.result as { updatedAt?: Date | string | null } | null | undefined)?.updatedAt
          ?? null
        return {
          ok: true,
          updatedAt: raw instanceof Date ? raw.toISOString() : (typeof raw === 'string' ? raw : null),
        }
      },
    },
    delete: {
      commandId: 'customers.companies.delete',
      schema: rawBodySchema,
      mapInput: async ({ parsed, ctx }) => {
        const { translate } = await resolveTranslations()
        const id =
          parsed?.body?.id ??
          parsed?.id ??
          parsed?.query?.id ??
          (ctx.request ? new URL(ctx.request.url).searchParams.get('id') : null)
        if (!id) throw new CrudHttpError(400, { error: translate('customers.errors.company_required', 'Company id is required') })
        return { id }
      },
      response: () => ({ ok: true }),
    },
  },
  hooks: {
    afterList: async (payload, ctx) => {
      if (!ctx.exportFormat) rememberLastContactContext(ctx)
      const items: unknown[] = Array.isArray(payload?.items) ? payload.items : []
      if (!items.length) return
      const ids = [...new Set(items.flatMap((item) =>
        item && typeof item === 'object' && 'id' in item && typeof item.id === 'string' && item.id ? [item.id] : [],
      ))]
      const tenantId = ctx.auth?.tenantId ?? null
      const em = ctx.container.resolve<EntityManager>('em')
      const organizationIds = ctx.organizationIds ?? null
      const profileAccess = resolveRouteRecordReadGuard(ctx.container, {
        request: ctx.request,
        auth: ctx.auth,
        requiredFeatures: routeMetadata.GET.requireFeatures,
        effectiveOrganizationId: ctx.selectedOrganizationId,
      })
      const profiles = new Map<string, Record<string, unknown>>()
      const relationshipTypes = new Map<string, string[]>()
      for (let start = 0; tenantId && start < ids.length; start += COMPANY_HYDRATION_BATCH_SIZE) {
        const companyIds = ids.slice(start, start + COMPANY_HYDRATION_BATCH_SIZE)
        const companies = await loadCompanyListBatch(em, { companyIds, tenantId, organizationIds })
        for (const company of companies) relationshipTypes.set(company.id, company.relationshipTypes)
        const readable = await profileAccess.filterRows(
          E.customers.customer_company_profile,
          companies.flatMap(({ id, profile }) => profile ? [{ companyId: id, profile }] : []),
          ({ profile }) => profile.id,
        )
        const projected = await profileAccess.projectRows(
          E.customers.customer_company_profile,
          readable.map(({ profile }) => ({
            legal_name: profile.legalName ?? null,
            brand_name: profile.brandName ?? null,
            domain: profile.domain ?? null,
            website_url: profile.websiteUrl ?? null,
            industry: profile.industry ?? null,
            size_bucket: profile.sizeBucket ?? null,
            annual_revenue: profile.annualRevenue ?? null,
            tax_id: profile.taxId ?? null,
            parent_company_id: profile.parentCompanyId ?? null,
          })),
        )
        readable.forEach(({ companyId, profile }, index) => {
          const fields = projected[index]
          if (!fields) return
          const parentId = fields.parent_company_id
          profiles.set(companyId, parentId != null && parentId !== profile.parentCompanyId
            ? { ...fields, parent_company_id: null }
            : fields)
        })
      }

      const featureOrganizations = await resolveListItemFeatureOrganizations(ctx, items, [NEXT_INTERACTION_REQUIRED_FEATURE])
      const nextInteractionOrganizations = featureOrganizations.get(NEXT_INTERACTION_REQUIRED_FEATURE) ?? new Set<string>()
      payload.items = items.map((item) => {
        if (!item || typeof item !== 'object') return item
        const { relationship_health_hash: _hash, relationshipHealthHash: _entityHash, ...record } = item as Record<string, unknown>
        const id = typeof record.id === 'string' ? record.id : ''
        const organizationId = readItemOrganizationId(record)
        const merged = {
          ...record,
          created_by_user_id: record.created_by_user_id ?? null,
          ...(profiles.get(id) ?? { parent_company_id: null }),
          relationship_type: relationshipTypes.get(id) ?? [],
        }
        return organizationId !== null && nextInteractionOrganizations.has(organizationId)
          ? merged
          : redactNextInteraction(merged)
      })
      if (ctx.exportFormat) await applyLastContactedAtToExport(payload, ctx, { target: 'entity' })
    },
  },
})

const { POST, PUT, DELETE } = crud

export { POST, PUT, DELETE }
export const GET = withListLastContactedAt(crud.GET, { target: 'entity' })

const companyListItemSchema = z.object({
  id: z.string().uuid(),
  last_contacted_at: lastContactedAtSchema,
  display_name: z.string().optional(),
  description: z.string().nullable().optional(),
  owner_user_id: z.string().uuid().nullable().optional(),
  created_by_user_id: z
    .string()
    .uuid()
    .nullable()
    .optional()
    .describe('Read-only server-assigned creator attribution.'),
  primary_email: z.string().nullable().optional(),
  primary_phone: z.string().nullable().optional(),
  status: z.string().nullable().optional(),
  lifecycle_stage: z.string().nullable().optional(),
  relationship_health: z.string().nullable().optional(),
  source: z.string().nullable().optional(),
  next_interaction_at: z.string().nullable().optional(),
  next_interaction_name: z.string().nullable().optional(),
  next_interaction_ref_id: z.string().nullable().optional(),
  next_interaction_icon: z.string().nullable().optional(),
  next_interaction_color: z.string().nullable().optional(),
  organization_id: z.string().uuid().nullable().optional(),
  tenant_id: z.string().uuid().nullable().optional(),
  created_at: z.string().nullable().optional(),
  tax_id: z.string().nullable().optional(),
  parent_company_id: z.string().uuid().nullable().optional(),
  relationship_type: z.array(z.string()).optional(),
  is_active: z.boolean().nullable().optional(),
})

const parentCompanyErrorsDescription = 'An unknown parentCompanyId returns 404; a parent that would create a cycle, or a hierarchy change that cannot get the organization lock in time, returns 409 with code company_hierarchy_conflict.'

const companyCreateResponseSchema = z.object({
  id: z.string().uuid().nullable(),
  companyId: z.string().uuid().nullable(),
})

export const openApi = withListGetErrors(createCustomersCrudOpenApi({
  resourceName: 'Company',
  pluralName: 'Companies',
  description: `Returns a paginated collection of companies in the authorized organization scope. Advanced filters on relationship_type accept has_any_of, has_all_of and has_none_of with 1–32 normalized tokens, or is_empty without a value. Other operators and filters that resolve to more than 20,000 company IDs return 400. ${relationshipHealthFilterDescription}`,
  querySchema: listSchema,
  listResponseSchema: createPagedListResponseSchema(companyListItemSchema),
  create: {
    schema: companyCreateSchema,
    responseSchema: companyCreateResponseSchema,
    description: `Creates a company and its profile. Supply up to 32 identifiers in the same transaction. An explicit taxId takes precedence over the first eligible tax identifier. A duplicate on this company returns 409 and invalid type-specific details return 422. Send relationshipType as an array of normalized tokens. Omitting it or sending [] creates a company with no types. A null value or an unknown token returns 400. ${parentCompanyErrorsDescription}`,
  },
  update: {
    schema: companyUpdateSchema,
    responseSchema: defaultOkResponseSchema,
    description: `Updates company profile fields, tags, or custom attributes. Changing taxId updates only the primary tax identifier. Send individual changes to /customers/company-identifiers. Sending identifiers here returns 400. Send relationshipType as an array of normalized tokens. Omitting it preserves the current types and [] clears them. A null value or an unknown new token returns 400. A stale company version returns 409. Send parentCompanyId as null to clear the parent. ${parentCompanyErrorsDescription}`,
  },
  del: {
    schema: z.object({ id: z.string().uuid() }),
    responseSchema: defaultOkResponseSchema,
    description: 'Deletes a company by id. The identifier can be provided via body or query.',
    errors: [
      {
        status: 422,
        description: 'Company has dependent records (people, deals, direct staff, or child companies). Unlink or reassign them before deletion.',
        schema: z.object({
          error: z.string(),
          code: z.literal('COMPANY_HAS_DEPENDENTS'),
        }),
      },
      {
        status: 409,
        description: 'Another hierarchy change in the organization did not finish in time. Retry the delete.',
        schema: z.object({ error: z.string(), code: z.literal(COMPANY_HIERARCHY_CONFLICT_CODE) }),
      },
    ],
  },
}), [lastContactedListParametersError, lastContactedListUnavailableError])
