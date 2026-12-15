import type { EntityManager } from '@mikro-orm/postgresql'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { bindRouteFeatureContext, getRouteFeatureContext } from '@open-mercato/shared/lib/access/routeContext'
import { RECORD_ACCESS_META_KEY } from '@open-mercato/shared/lib/access/types'
import { forbidden } from '@open-mercato/shared/lib/crud/errors'
import { makeCrudRoute, type CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { EncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { z } from 'zod'
import { E } from '#generated/entities.ids.generated'
import { CustomerCompanyIdentifier } from '../../data/entities'
import {
  companyIdentifierCreateSchema,
  companyIdentifierDeleteSchema,
  companyIdentifierListSchema,
  companyIdentifierUpdateSchema,
} from '../../data/validators'
import { requireCompanyIdentifierAccess } from '../../lib/companyIdentifierAccess'
import { isIdentifierCiphertext } from '../../lib/companyIdentifierValues'
import { createCustomersCrudOpenApi, createPagedListResponseSchema } from '../openapi'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['customers.companies.view'] },
  POST: { requireAuth: true, requireFeatures: ['customers.companies.manage'] },
  PUT: { requireAuth: true, requireFeatures: ['customers.companies.manage'] },
  DELETE: { requireAuth: true, requireFeatures: ['customers.companies.manage'] },
}

const deleteRequest = z.object({
  body: z.object({}).strict(),
  query: companyIdentifierDeleteSchema,
})

async function resolveParentLookupContext(ctx: CrudCtx): Promise<CrudCtx> {
  const { auth, container, request, organizationScope } = ctx
  if (!auth || !request || !organizationScope?.selectedId || organizationScope.allowedIds !== null ||
      organizationScope.selectionRejected || !organizationScope.filterIds?.length) return ctx
  const original = await resolveOrganizationScopeForRequest({ container, auth, request })
  if (original.tenantId !== auth.tenantId || original.selectionRejected || original.selectedId !== null ||
      original.filterIds !== null || original.allowedIds !== null) return ctx
  return { ...ctx, organizationScope: original, selectedOrganizationId: null, organizationIds: null }
}

async function authorizeMutation<T extends { id?: string; companyEntityId?: string }>(ctx: CrudCtx, input: T) {
  const lookup = input.companyEntityId ? await resolveParentLookupContext(ctx) : ctx
  const { scope } = await requireCompanyIdentifierAccess(ctx.container.resolve<EntityManager>('em'), lookup, {
    id: input.id, companyEntityId: input.companyEntityId, mode: 'manage',
  })
  ctx.selectedOrganizationId = scope.organizationId
  ctx.organizationIds = [scope.organizationId]
  if (ctx.organizationScope) {
    ctx.organizationScope = { ...ctx.organizationScope, selectedId: scope.organizationId, filterIds: ctx.organizationIds }
  }
  return input
}

function serializeTimestamp(value: unknown): string | null {
  const date = value instanceof Date ? value : typeof value === 'string' ? new Date(value) : null
  return date && Number.isFinite(date.getTime()) ? date.toISOString() : null
}

function serializeIdentifier(item: Record<string, unknown>) {
  const rawValue = item.raw_value ?? item.rawValue
  if ((typeof item.value === 'string' && isIdentifierCiphertext(item.value)) ||
    (typeof rawValue === 'string' && isIdentifierCiphertext(rawValue))) throw new EncryptionUnavailableError()
  return {
    id: item.id,
    companyEntityId: item.company_entity_id ?? item.companyEntityId,
    category: item.category,
    type: item.type,
    country: item.country ?? null,
    value: item.value,
    rawValue,
    isPrimary: item.is_primary ?? item.isPrimary,
    normalizationVersion: item.normalization_version ?? item.normalizationVersion,
    verificationSource: item.verification_source ?? item.verificationSource ?? null,
    verifiedAt: serializeTimestamp(item.verified_at ?? item.verifiedAt),
    createdAt: serializeTimestamp(item.created_at ?? item.createdAt),
    updatedAt: serializeTimestamp(item.updated_at ?? item.updatedAt),
  }
}

const authorizedReads = new WeakMap<CrudCtx, { tenantId: string; organizationId: string; companyEntityId: string; id?: string }>()

const crud = makeCrudRoute({
  metadata,
  orm: { entity: CustomerCompanyIdentifier },
  indexer: { entityType: E.customers.customer_company_identifier },
  hooks: {
    beforeList: async (query: z.infer<typeof companyIdentifierListSchema>, ctx) => {
      const { company, scope, identifier } = await requireCompanyIdentifierAccess(
        ctx.container.resolve<EntityManager>('em'), ctx,
        { id: query.id, companyEntityId: query.companyEntityId, mode: 'view' },
      )
      authorizedReads.set(ctx, { ...scope, companyEntityId: company.id, id: identifier?.id })
      ctx.selectedOrganizationId = scope.organizationId
      ctx.organizationIds = [scope.organizationId]
      const bound = getRouteFeatureContext(ctx.request)
      if (bound && bound.effectiveOrganizationId !== scope.organizationId) {
        bindRouteFeatureContext(ctx.request, { ...bound, effectiveOrganizationId: scope.organizationId })
      }
    },
  },
  list: {
    schema: companyIdentifierListSchema,
    entityId: E.customers.customer_company_identifier,
    disableListCache: true,
    export: { enabled: false },
    fields: [
      'id', 'tenant_id', 'organization_id', 'company_entity_id', 'category', 'type', 'country',
      'value', 'raw_value', 'is_primary', 'normalization_version', 'verification_source',
      'verified_at', 'created_at', 'updated_at',
    ],
    sortFieldMap: {
      id: 'id', category: 'category', type: 'type', country: 'country',
      createdAt: 'created_at', updatedAt: 'updated_at',
    },
    defaultSort: { field: 'createdAt', dir: 'asc' },
    tiebreakSortField: 'id',
    buildFilters: (_query, ctx) => {
      const target = authorizedReads.get(ctx)
      if (!target) throw forbidden()
      return {
        tenant_id: { $eq: target.tenantId },
        organization_id: { $eq: target.organizationId },
        company_entity_id: { $eq: target.companyEntityId },
        ...(target.id ? { id: { $eq: target.id } } : {}),
      }
    },
    transformItem: serializeIdentifier,
  },
  actions: {
    create: {
      commandId: 'customers.company_identifiers.create',
      schema: companyIdentifierCreateSchema,
      mapInput: ({ ctx, parsed }) => authorizeMutation(ctx, parsed),
      response: ({ result }) => ({ id: result.id, updatedAt: result.updatedAt }),
      status: 201,
    },
    update: {
      commandId: 'customers.company_identifiers.update',
      schema: companyIdentifierUpdateSchema,
      mapInput: ({ ctx, parsed }) => authorizeMutation(ctx, parsed),
      response: ({ result }) => ({ ok: true, updatedAt: result.updatedAt }),
    },
    delete: {
      commandId: 'customers.company_identifiers.delete',
      schema: deleteRequest,
      mapInput: ({ ctx, parsed }) => authorizeMutation(ctx, parsed.query),
      response: () => ({ ok: true }),
    },
  },
})

const { POST, PUT, DELETE } = crud
export { POST, PUT, DELETE }

export async function GET(request: Request) {
  const bound = getRouteFeatureContext(request)
  try {
    const response = await crud.GET(request)
    response.headers.set('Cache-Control', 'private, no-store')
    return response
  } finally {
    if (bound && getRouteFeatureContext(request) !== bound) bindRouteFeatureContext(request, bound)
  }
}

const maskedField = z.string().describe('Mask token supplied by the field access policy.')
const itemSchema = z.object({
  id: z.string().uuid(),
  companyEntityId: z.string().uuid(),
  category: z.enum(['tax', 'registration']).or(maskedField).nullish(),
  type: z.string().nullish(),
  country: z.string().nullish(),
  value: z.string().nullish(),
  rawValue: z.string().nullish(),
  isPrimary: z.boolean().or(maskedField).nullish(),
  normalizationVersion: z.number().int().or(maskedField).nullish(),
  verificationSource: z.string().nullish(),
  verifiedAt: z.string().nullish(),
  createdAt: z.string().nullish(),
  updatedAt: z.string().nullish(),
  [RECORD_ACCESS_META_KEY]: z.object({
    canEdit: z.boolean().optional(),
    fields: z.record(z.string(), z.enum(['editable', 'read_only', 'masked', 'hidden'])).optional(),
  }).optional(),
})
const errorSchema = z.object({ error: z.string(), code: z.string().optional() })
const missing = { status: 404, description: 'Company or identifier not found in scope.', schema: errorSchema }
const invalid = { status: 422, description: 'Identifier type, country or value rejected.', schema: errorSchema }
const conflict = { status: 409, description: 'Duplicate identifier or stale child version.', schema: errorSchema }

export const openApi = createCustomersCrudOpenApi({
  resourceName: 'Company identifier',
  description: 'List identifiers by companyEntityId or request one by id. When both are supplied the owner must match. Field access policies may mask or omit fields. Only two visible nulls for verifiedAt and verificationSource indicate an unverified identifier.',
  querySchema: companyIdentifierListSchema,
  listResponseSchema: createPagedListResponseSchema(itemSchema),
  create: {
    schema: companyIdentifierCreateSchema,
    responseSchema: z.object({ id: z.string().uuid(), updatedAt: z.string() }),
    errors: [missing, conflict, invalid],
  },
  update: {
    schema: companyIdentifierUpdateSchema,
    description: 'Edit an identifier using its own updatedAt in the x-om-ext-optimistic-lock-expected-updated-at header.',
    responseSchema: z.object({ ok: z.literal(true), updatedAt: z.string() }),
    errors: [missing, conflict, invalid],
  },
  del: {
    description: 'Soft-delete by query id using the identifier’s own version header.',
    errors: [missing, conflict],
  },
})

const versionHeaders = z.object({ [OPTIMISTIC_LOCK_HEADER_NAME]: z.string().datetime().optional() })
openApi.methods.GET = { ...openApi.methods.GET, errors: [missing] }
openApi.methods.PUT = { ...openApi.methods.PUT, headers: versionHeaders }
openApi.methods.DELETE = {
  ...openApi.methods.DELETE,
  headers: versionHeaders,
  query: companyIdentifierDeleteSchema,
}
