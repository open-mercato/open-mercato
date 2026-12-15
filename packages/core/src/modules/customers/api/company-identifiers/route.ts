import type { EntityManager } from '@mikro-orm/postgresql'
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
  body: companyIdentifierDeleteSchema.partial(),
  query: companyIdentifierDeleteSchema.partial(),
}).refine(({ body, query }) => !body.id || !query.id || body.id === query.id)

async function authorizeMutation<T extends { id?: string; companyEntityId?: string }>(ctx: CrudCtx, input: T) {
  await requireCompanyIdentifierAccess(ctx.container.resolve<EntityManager>('em'), ctx, {
    id: input.id, companyEntityId: input.companyEntityId,
  })
  return input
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
    verifiedAt: item.verified_at ?? item.verifiedAt ?? null,
    createdAt: item.created_at ?? item.createdAt,
    updatedAt: item.updated_at ?? item.updatedAt,
  }
}

const crud = makeCrudRoute({
  metadata,
  orm: { entity: CustomerCompanyIdentifier },
  indexer: { entityType: E.customers.customer_company_identifier },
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
    buildFilters: async (query, ctx) => {
      const { company, scope, identifier } = await requireCompanyIdentifierAccess(
        ctx.container.resolve<EntityManager>('em'), ctx,
        { id: query.id, companyEntityId: query.companyEntityId, mode: 'view' },
      )
      return {
        tenant_id: { $eq: scope.tenantId },
        organization_id: { $eq: scope.organizationId },
        company_entity_id: { $eq: company.id },
        ...(identifier ? { id: { $eq: identifier.id } } : {}),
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
      mapInput: ({ ctx, parsed }) => authorizeMutation(ctx, companyIdentifierDeleteSchema.parse({
        id: parsed.query.id ?? parsed.body.id,
      })),
      response: () => ({ ok: true }),
    },
  },
})

const { POST, PUT, DELETE } = crud
export { POST, PUT, DELETE }

export async function GET(request: Request) {
  const response = await crud.GET(request)
  response.headers.set('Cache-Control', 'private, no-store')
  return response
}

const itemSchema = z.object({
  id: z.string().uuid(),
  companyEntityId: z.string().uuid(),
  category: z.enum(['tax', 'registration']),
  type: z.string(),
  country: z.string().nullable(),
  value: z.string(),
  rawValue: z.string(),
  isPrimary: z.boolean(),
  normalizationVersion: z.number().int(),
  verificationSource: z.string().nullable(),
  verifiedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
})
const errorSchema = z.object({ error: z.string(), code: z.string().optional() })
const missing = { status: 404, description: 'Company or identifier not found in scope.', schema: errorSchema }
const invalid = { status: 422, description: 'Identifier type, country or value rejected.', schema: errorSchema }
const conflict = { status: 409, description: 'Duplicate identifier or stale child version.', schema: errorSchema }

export const openApi = createCustomersCrudOpenApi({
  resourceName: 'Company identifier',
  description: 'List identifiers by companyEntityId or request one by id. When both are supplied the owner must match.',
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
    schema: companyIdentifierDeleteSchema,
    description: 'Soft-delete by id in the query or body using the identifier’s own version header.',
    errors: [missing, conflict],
  },
})

const versionHeaders = z.object({ [OPTIMISTIC_LOCK_HEADER_NAME]: z.string().datetime().optional() })
openApi.methods.GET = { ...openApi.methods.GET, errors: [missing] }
openApi.methods.PUT = { ...openApi.methods.PUT, headers: versionHeaders }
openApi.methods.DELETE = {
  ...openApi.methods.DELETE,
  headers: versionHeaders,
  query: companyIdentifierDeleteSchema.partial(),
}
