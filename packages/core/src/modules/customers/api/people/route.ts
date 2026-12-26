import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import { z } from 'zod'
import { makeCrudRoute } from '@open-mercato/shared/lib/crud/factory'
import { CrudHttpError, notFound } from '@open-mercato/shared/lib/crud/errors'
import { isEncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import {
  CustomerDealPersonLink,
  CustomerEntity,
  CustomerPersonCompanyLink,
  CustomerPersonProfile,
} from '../../data/entities'
import { E } from '#generated/entities.ids.generated'
import { personCreateSchema, personUpdateSchema } from '../../data/validators'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import {
  applyEntityIdExclusion,
  applyEntityIdRestriction,
  resolveListSearchEntityIds,
  withScopedPayload,
} from '../utils'
import { buildCustomFieldFiltersFromQuery, extractAllCustomFieldEntries, splitCustomFieldPayload } from '@open-mercato/shared/lib/crud/custom-fields'
import { buildIlikeTerm } from '@open-mercato/shared/lib/db/buildIlikeTerm'
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'
import { isUuidListParam, splitIdListParam } from '@open-mercato/shared/lib/crud/ids'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { buildAdvancedFilterFieldPolicy, consumeAuthorizedAdvancedFilterState, mergeAdvancedFilterTree } from '@open-mercato/shared/lib/crud/advanced-filter-integration'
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
  LINKED_COMPANY_REQUIRED_FEATURE,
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
import { normalizeProfilePayload } from './payload'
import { createLogger } from '@open-mercato/shared/lib/logger'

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
    status: z.string().optional(),
    lifecycleStage: z.string().optional(),
    relationshipHealth: relationshipHealthQuerySchema,
    source: z.string().optional(),
    hasEmail: z.string().optional(),
    hasPhone: z.string().optional(),
    hasNextInteraction: z.string().optional(),
    createdFrom: z.string().optional(),
    createdTo: z.string().optional(),
    sortField: z.string().optional(),
    sortDir: z.enum(['asc', 'desc']).optional(),
    id: z.string().uuid().optional(),
    exactOrganizationId: z.string().uuid().optional(),
    exactTenantId: z.string().uuid().optional(),
    tagIds: z
      .string()
      .optional()
      .refine(isUuidListParam, { message: 'tagIds must be a comma-separated list of UUIDs' }),
    tagIdsEmpty: z.string().optional(),
    excludeIds: z.string().optional(),
    excludeLinkedCompanyId: z.string().uuid().optional(),
    excludeLinkedDealId: z.string().uuid().optional(),
  })
  .passthrough()

const routeMetadata = {
  GET: { requireAuth: true, requireFeatures: ['customers.people.view'] },
  POST: { requireAuth: true, requireFeatures: ['customers.people.manage'] },
  PUT: { requireAuth: true, requireFeatures: ['customers.people.manage'] },
  DELETE: { requireAuth: true, requireFeatures: ['customers.people.manage'] },
}

export const metadata = routeMetadata

const personListFields = [
  'id',
  'display_name',
  'description',
  'owner_user_id',
  'created_by_user_id',
  'primary_email',
  'primary_phone',
  'status',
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
const personAdvancedFilterFields = [
  'person_profile.first_name',
  'person_profile.last_name',
  'person_profile.preferred_name',
  'person_profile.job_title',
  'person_profile.department',
  'person_profile.seniority',
  'person_profile.timezone',
  'person_profile.linked_in_url',
  'person_profile.twitter_url',
  'person_profile.do_not_contact',
  'person_profile.do_not_email',
  'tag_assignments.tag_id',
]
const isAdvancedFilterFieldAllowed = buildAdvancedFilterFieldPolicy(
  personListFields, personAdvancedFilterFields,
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
  enrichers: { entityId: 'customers.person' },
  indexer: { entityType: E.customers.customer_entity },
  list: {
    schema: listSchema,
    entityId: E.customers.customer_entity,
    fields: personListFields,
    advancedFilterFields: personAdvancedFilterFields,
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
      const advancedFilterTree = expandCreatedAtDayRules(await consumeAuthorizedAdvancedFilterState(
        query,
        canViewNextInteraction ? allowsField : withNextInteractionFieldsDenied(allowsField),
      ), 'UTC')
      const filters: Record<string, unknown> = { kind: { $eq: 'person' } }
      if (query.id) filters.id = { $eq: query.id }
      if (query.exactOrganizationId) filters.organization_id = { $eq: query.exactOrganizationId }
      if (query.exactTenantId) filters.tenant_id = { $eq: query.exactTenantId }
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
                  entityType: E.customers.customer_person_profile,
                  fields: [
                    'first_name',
                    'last_name',
                    'preferred_name',
                    'job_title',
                    'department',
                    'seniority',
                    'timezone',
                    'linked_in_url',
                    'twitter_url',
                  ],
                  mapToEntityIds: {
                    table: 'customer_people',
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
      if (ctx && query.excludeLinkedCompanyId) {
        try {
          const em = ctx.container.resolve('em') as EntityManager
          const decryptionScope = {
            tenantId: ctx.auth?.tenantId ?? null,
            organizationId: ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null,
          }
          const linkWhere = await withActiveCustomerPersonCompanyLinkFilter(
            em,
            withCustomerPersonCompanyLinkScope({ company: query.excludeLinkedCompanyId }, decryptionScope),
            'customers.people.GET',
          )
          const links = filterActivePersonCompanyLinks(
            await findWithDecryption(
              em,
              CustomerPersonCompanyLink,
              linkWhere,
              { populate: ['person'] },
              decryptionScope,
            ),
          )
          links.forEach((link) => {
            const personId = link.person?.id
            if (typeof personId === 'string' && personId.length > 0) excludedIds.add(personId)
          })
        } catch (err) {
          if (isEncryptionUnavailableError(err)) throw err
          logger.warn('exclusion lookup failed; falling back to base result set', { component: 'people.list', err })
        }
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
            CustomerDealPersonLink,
            withScopedCustomerDealLinkWhere(query.excludeLinkedDealId, decryptionScope),
            { populate: ['person'] },
            decryptionScope,
          )
          links.forEach((link) => {
            const personId = link.person?.id
            if (typeof personId === 'string' && personId.length > 0) excludedIds.add(personId)
          })
        } catch (err) {
          if (isEncryptionUnavailableError(err)) throw err
          logger.warn('exclusion lookup failed; falling back to base result set', { component: 'people.list', err })
        }
      }
      applyEntityIdExclusion(filters, Array.from(excludedIds))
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
            entityIds: [E.customers.customer_entity, E.customers.customer_person_profile],
            query,
            em,
            tenantId: ctx.auth?.tenantId ?? null,
            allowsField: ctx.listFieldPolicy?.allows,
          })
          Object.assign(filters, cfFilters)
        } catch (err) {
          logger.warn('custom field filter resolution failed; falling back to base filters', { component: 'people.list', err })
        }
      }
      await applyRelationshipHealthFilters(filters, advancedFilterTree, query.relationshipHealth)
      return ctx ? mergeAdvancedFilterTree(filters, advancedFilterTree) : filters
    },
    customFieldSources: [
      {
        entityId: E.customers.customer_person_profile,
        table: 'customer_people',
        alias: 'person_profile',
        recordIdColumn: 'id',
        join: { fromField: 'id', toField: 'entity_id' },
      },
    ],
    joins: [
      {
        alias: 'tag_assignments',
        table: 'customer_tag_assignments',
        from: { field: 'id' },
        to: { field: 'entity_id' },
        type: 'left',
      },
    ],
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
      commandId: 'customers.people.create',
      schema: rawBodySchema,
      mapInput: async ({ raw, ctx }) => {
        const { translate } = await resolveTranslations()
        const scoped = withScopedPayload(raw ?? {}, ctx, translate)
        const { base, custom } = splitCustomFieldPayload(scoped)
        const parsed = personCreateSchema.parse(base)
        return Object.keys(custom).length ? { ...parsed, customFields: custom } : parsed
      },
      response: ({ result }) => ({
        id: result?.entityId ?? result?.id ?? null,
        personId: result?.personId ?? null,
      }),
      status: 201,
    },
    update: {
      commandId: 'customers.people.update',
      schema: rawBodySchema,
      mapInput: async ({ raw, ctx }) => {
        const { translate } = await resolveTranslations()
        const scoped = withScopedPayload(raw ?? {}, ctx, translate, {
          organizationForbiddenError: () => notFound(translate('customers.errors.person_not_found', 'Person not found')),
        })
        const normalized = normalizeProfilePayload(scoped, translate)
        const { base, custom } = splitCustomFieldPayload(normalized)
        const parsed = personUpdateSchema.parse(base)
        return Object.keys(custom).length ? { ...parsed, customFields: custom } : parsed
      },
      // Return the freshly-bumped updatedAt so inline-edit detail pages can refresh
      // their optimistic-lock token between sequential saves (#2055).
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
      commandId: 'customers.people.delete',
      schema: rawBodySchema,
      mapInput: async ({ parsed, ctx }) => {
        const { translate } = await resolveTranslations()
        const id =
          parsed?.body?.id ??
          parsed?.id ??
          parsed?.query?.id ??
          (ctx.request ? new URL(ctx.request.url).searchParams.get('id') : null)
        if (!id) throw new CrudHttpError(400, { error: translate('customers.errors.person_required', 'Person id is required') })
        return { id }
      },
      response: () => ({ ok: true }),
    },
  },
  hooks: {
    afterList: async (payload, ctx) => {
      if (!ctx.exportFormat) rememberLastContactContext(ctx)
      const items = Array.isArray(payload?.items) ? payload.items : []
      const ids = items
        .map((item: unknown) => (
          item && typeof item === 'object' && typeof (item as Record<string, unknown>).id === 'string'
            ? (item as Record<string, unknown>).id as string
            : null
        ))
        .filter((id: string | null): id is string => typeof id === 'string' && id.length > 0)
      if (!ids.length) return

      const em = ctx.container.resolve('em') as EntityManager
      const decryptionScope = {
        tenantId: ctx.auth?.tenantId ?? null,
        organizationId: ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null,
      }
      const profileWhere: Record<string, unknown> = {
        entity: { $in: ids },
        tenantId: ctx.auth?.tenantId ?? null,
      }
      if (ctx.selectedOrganizationId) {
        profileWhere.organizationId = ctx.selectedOrganizationId
      }

      const [entities, profiles] = await Promise.all([
        findWithDecryption(
          em,
          CustomerEntity,
          {
            id: { $in: ids },
            deletedAt: null,
            kind: 'person',
          } as FilterQuery<CustomerEntity>,
          undefined,
          decryptionScope,
        ),
        findWithDecryption(
          em,
          CustomerPersonProfile,
          profileWhere as FilterQuery<CustomerPersonProfile>,
          { populate: ['entity', 'company'] },
          decryptionScope,
        ),
      ])

      const entitiesById = new Map<string, CustomerEntity>()
      for (const entity of entities) {
        entitiesById.set(entity.id, entity)
      }

      const profilesByEntityId = new Map<string, CustomerPersonProfile>()
      for (const profile of profiles) {
        const profileEntity = (profile as { entity?: { id?: unknown } }).entity
        const entityId = typeof profileEntity?.id === 'string' ? profileEntity.id : null
        if (entityId) profilesByEntityId.set(entityId, profile)
      }

      const featureOrganizations = await resolveListItemFeatureOrganizations(
        ctx,
        items,
        [NEXT_INTERACTION_REQUIRED_FEATURE, LINKED_COMPANY_REQUIRED_FEATURE],
      )
      const nextInteractionOrganizations = featureOrganizations.get(NEXT_INTERACTION_REQUIRED_FEATURE) ?? new Set<string>()
      const companyOrganizations = featureOrganizations.get(LINKED_COMPANY_REQUIRED_FEATURE) ?? new Set<string>()

      payload.items = items.map((item: unknown) => {
        if (!item || typeof item !== 'object') return item
        const { relationship_health_hash: _hash, relationshipHealthHash: _entityHash, ...record } = item as Record<string, unknown>
        const organizationId = readItemOrganizationId(record)
        const canViewNextInteraction = organizationId !== null && nextInteractionOrganizations.has(organizationId)
        const canViewCompany = organizationId !== null && companyOrganizations.has(organizationId)
        const entity = typeof record.id === 'string' ? entitiesById.get(record.id) : undefined
        const profile = typeof record.id === 'string' ? profilesByEntityId.get(record.id) : undefined
        if (!entity && !profile) {
          const fallback = {
            ...record,
            created_by_user_id: record.created_by_user_id ?? null,
          }
          return canViewNextInteraction ? fallback : redactNextInteraction(fallback)
        }
        const merged = {
          ...record,
          display_name: entity ? (entity.displayName ?? null) : (record.display_name ?? null),
          description: entity ? (entity.description ?? null) : (record.description ?? null),
          owner_user_id: entity ? (entity.ownerUserId ?? null) : (record.owner_user_id ?? null),
          created_by_user_id: entity ? (entity.createdByUserId ?? null) : (record.created_by_user_id ?? null),
          primary_email: entity ? (entity.primaryEmail ?? null) : (record.primary_email ?? null),
          primary_phone: entity ? (entity.primaryPhone ?? null) : (record.primary_phone ?? null),
          status: entity ? (entity.status ?? null) : (record.status ?? null),
          lifecycle_stage: entity ? (entity.lifecycleStage ?? null) : (record.lifecycle_stage ?? null),
          relationship_health: entity ? (entity.relationshipHealth ?? null) : (record.relationship_health ?? null),
          source: entity ? (entity.source ?? null) : (record.source ?? null),
          next_interaction_at: entity
            ? (entity.nextInteractionAt ? entity.nextInteractionAt.toISOString() : null)
            : (record.next_interaction_at ?? null),
          next_interaction_name: entity ? (entity.nextInteractionName ?? null) : (record.next_interaction_name ?? null),
          next_interaction_ref_id: entity ? (entity.nextInteractionRefId ?? null) : (record.next_interaction_ref_id ?? null),
          next_interaction_icon: entity ? (entity.nextInteractionIcon ?? null) : (record.next_interaction_icon ?? null),
          next_interaction_color: entity ? (entity.nextInteractionColor ?? null) : (record.next_interaction_color ?? null),
          first_name: profile?.firstName ?? null,
          last_name: profile?.lastName ?? null,
          preferred_name: profile?.preferredName ?? null,
          job_title: profile?.jobTitle ?? null,
          department: profile?.department ?? null,
          seniority: profile?.seniority ?? null,
          timezone: profile?.timezone ?? null,
          linked_in_url: profile?.linkedInUrl ?? null,
          twitter_url: profile?.twitterUrl ?? null,
          do_not_contact: profile?.doNotContact === true,
          do_not_email: profile?.doNotEmail === true,
          company_entity_id: !canViewCompany
            ? null
            : profile?.company && typeof profile.company === 'object'
              ? profile.company.id
              : profile?.company ?? null,
        }
        return canViewNextInteraction ? merged : redactNextInteraction(merged)
      })
      if (ctx.exportFormat) await applyLastContactedAtToExport(payload, ctx, { target: 'entity' })
    },
  },
})

const { POST, PUT, DELETE } = crud

export { POST, PUT, DELETE }
export const GET = withListLastContactedAt(crud.GET, { target: 'entity' })

const personListItemSchema = z.object({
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
  do_not_contact: z.boolean().optional(),
  do_not_email: z.boolean().optional(),
  created_at: z.string().nullable().optional(),
})

const personCreateResponseSchema = z.object({
  id: z.string().uuid().nullable(),
  personId: z.string().uuid().nullable(),
})

export const openApi = withListGetErrors(createCustomersCrudOpenApi({
  resourceName: 'Person',
  pluralName: 'People',
  description: `Returns a paginated collection of people scoped to the authenticated organization. ${relationshipHealthFilterDescription}`,
  querySchema: listSchema,
  listResponseSchema: createPagedListResponseSchema(personListItemSchema),
  create: {
    schema: personCreateSchema,
    responseSchema: personCreateResponseSchema,
    description: 'Creates a person contact using scoped organization and tenant identifiers.',
  },
  update: {
    schema: personUpdateSchema,
    responseSchema: defaultOkResponseSchema,
    description: 'Updates contact details or custom fields for a person.',
  },
  del: {
    schema: z.object({ id: z.string().uuid() }),
    responseSchema: defaultOkResponseSchema,
    description: 'Deletes a person by id. Request body or query may provide the identifier.',
    errors: [
      {
        status: 422,
        description: 'Person has dependent records (e.g. linked deals); unlink or reassign before delete.',
        schema: z.object({
          error: z.string(),
          code: z.literal('PERSON_HAS_DEPENDENTS'),
        }),
      },
    ],
  },
}), [lastContactedListParametersError, lastContactedListUnavailableError])
