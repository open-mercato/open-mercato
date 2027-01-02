import { z } from 'zod'
import { makeCrudRoute, type CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import { CrudHttpError, forbidden } from '@open-mercato/shared/lib/crud/errors'
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { resolveFeatureScopedOrganizationIds } from '@open-mercato/core/modules/directory/utils/organizationScope'
import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  addressCustomValuesSchema,
  filterAddressCustomValues,
  loadAddressCustomFieldDefinitions,
} from '@open-mercato/core/modules/entities/lib/addressCustomFields'
import { createSalesCrudOpenApi, createPagedListResponseSchema, defaultOkResponseSchema } from '../openapi'
import { withScopedPayload } from '../utils'
import { SalesDocumentAddress, SalesOrder, SalesQuote } from '../../data/entities'
import {
  documentAddressCreateSchema,
  documentAddressDeleteSchema,
  documentAddressUpdateSchema,
} from '../../data/validators'
import { E } from '#generated/entities.ids.generated'

const rawBodySchema = z.object({}).passthrough()

const listSchema = z
  .object({
    page: z.coerce.number().min(1).default(1),
    pageSize: z.coerce.number().min(1).max(100).default(50),
    documentId: z.string().uuid(),
    documentKind: z.enum(['order', 'quote']).optional(),
    sortField: z.string().optional(),
    sortDir: z.enum(['asc', 'desc']).optional(),
  })
  .passthrough()

const routeMetadata = {
  GET: { requireAuth: true },
  POST: { requireAuth: true },
  PUT: { requireAuth: true },
  DELETE: { requireAuth: true },
}

export const metadata = routeMetadata

type DocumentKind = 'order' | 'quote'
type DocumentAddressAccess = 'view' | 'manage'
type Translate = (key: string, fallback?: string) => string

const authorizedDocuments = new WeakMap<CrudCtx, { documentId: string; documentKind: DocumentKind | null }>()

const DOCUMENT_ADDRESS_FEATURES: Record<DocumentKind, Record<DocumentAddressAccess, string>> = {
  order: { view: 'sales.orders.view', manage: 'sales.orders.manage' },
  quote: { view: 'sales.quotes.view', manage: 'sales.quotes.manage' },
}

function normalizeOrganizationId(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function normalizeOrganizationIds(values: readonly string[] | null | undefined): string[] | null {
  if (!Array.isArray(values)) return null
  return Array.from(
    new Set(
      values
        .map((value) => normalizeOrganizationId(value))
        .filter((value): value is string => value !== null),
    ),
  )
}

function resolveEffectiveTenantId(ctx: CrudCtx): string | null {
  const scopeTenantId = normalizeOrganizationId(ctx.organizationScope?.tenantId)
  const authTenantId = normalizeOrganizationId(ctx.auth?.tenantId)
  if (ctx.auth?.isSuperAdmin === true) {
    return scopeTenantId ?? authTenantId
  }
  return authTenantId
}

function hasDeniedOrEmptyOrganizationScope(ctx: CrudCtx): boolean {
  const authTenantId = normalizeOrganizationId(ctx.auth?.tenantId)
  const scopeTenantId = normalizeOrganizationId(ctx.organizationScope?.tenantId)
  if (!ctx.auth?.isSuperAdmin && ctx.organizationScope?.tenantId === null) {
    return true
  }
  if (!ctx.auth?.isSuperAdmin && authTenantId && scopeTenantId && scopeTenantId !== authTenantId) {
    return true
  }
  return (
    ctx.organizationScope?.selectionRejected === true
    || isExplicitlyEmptyOrganizationScope(ctx.organizationScope)
    || (Array.isArray(ctx.organizationIds) && ctx.organizationIds.length === 0)
  )
}

function intersectScopedOrganizationIds(ctx: CrudCtx): string[] | null {
  const explicitOrgIds = normalizeOrganizationIds(ctx.organizationIds)
  const scopeFilterIds = normalizeOrganizationIds(ctx.organizationScope?.filterIds)
  const scopeAllowedIds = normalizeOrganizationIds(ctx.organizationScope?.allowedIds)
  const filterSet = scopeFilterIds !== null ? new Set(scopeFilterIds) : null
  const allowedSet = scopeAllowedIds !== null ? new Set(scopeAllowedIds) : null

  let effectiveIds: string[] | null = explicitOrgIds ?? scopeFilterIds
  if (effectiveIds !== null) {
    if (filterSet) effectiveIds = effectiveIds.filter((id) => filterSet.has(id))
    if (allowedSet) effectiveIds = effectiveIds.filter((id) => allowedSet.has(id))
    return effectiveIds
  }
  return null
}

function isAuthorizedAllOrganizationsRead(ctx: CrudCtx): boolean {
  return (
    ctx.organizationScope?.allowedIds === null
    && ctx.organizationScope.tenantId !== null
    && (ctx.organizationScope.filterIds === null || ctx.organizationScope.filterIds === undefined)
    && !normalizeOrganizationId(ctx.selectedOrganizationId)
    && !normalizeOrganizationId(ctx.organizationScope.selectedId)
  )
}

function resolveSingleAuthorizedReadOrganizationId(ctx: CrudCtx): string | null {
  if (hasDeniedOrEmptyOrganizationScope(ctx)) return null

  const selectedId =
    normalizeOrganizationId(ctx.selectedOrganizationId)
    ?? normalizeOrganizationId(ctx.organizationScope?.selectedId)
  const explicitOrgIds = normalizeOrganizationIds(ctx.organizationIds)
  const scopeFilterIds = normalizeOrganizationIds(ctx.organizationScope?.filterIds)
  const scopeAllowedIds = normalizeOrganizationIds(ctx.organizationScope?.allowedIds)
  const allowedSet = scopeAllowedIds !== null ? new Set(scopeAllowedIds) : null

  if (selectedId) {
    if (
      (allowedSet !== null && !allowedSet.has(selectedId))
      || (scopeFilterIds !== null && !scopeFilterIds.includes(selectedId))
      || (explicitOrgIds !== null && !explicitOrgIds.includes(selectedId))
    ) {
      return null
    }
    return selectedId
  }

  const effectiveIds = intersectScopedOrganizationIds(ctx)
  if (effectiveIds !== null) {
    return effectiveIds.length === 1 ? effectiveIds[0] : null
  }

  if (scopeAllowedIds !== null) {
    return scopeAllowedIds.length === 1 ? scopeAllowedIds[0] : null
  }

  return null
}

function resolveAuthorizedAccessOrganizationId(
  ctx: CrudCtx,
): { allowed: true; organizationId: string | null } | { allowed: false } {
  if (hasDeniedOrEmptyOrganizationScope(ctx)) {
    return { allowed: false }
  }

  const selectedId =
    normalizeOrganizationId(ctx.selectedOrganizationId)
    ?? normalizeOrganizationId(ctx.organizationScope?.selectedId)
  const explicitOrgIds = normalizeOrganizationIds(ctx.organizationIds)
  const scopeFilterIds = normalizeOrganizationIds(ctx.organizationScope?.filterIds)
  const scopeAllowedIds = normalizeOrganizationIds(ctx.organizationScope?.allowedIds)
  const allowedSet = scopeAllowedIds !== null ? new Set(scopeAllowedIds) : null

  if (selectedId) {
    if (
      (allowedSet !== null && !allowedSet.has(selectedId))
      || (scopeFilterIds !== null && !scopeFilterIds.includes(selectedId))
      || (explicitOrgIds !== null && !explicitOrgIds.includes(selectedId))
    ) {
      return { allowed: false }
    }
    return { allowed: true, organizationId: selectedId }
  }

  const effectiveIds = intersectScopedOrganizationIds(ctx)
  if (effectiveIds !== null) {
    if (effectiveIds.length === 0) return { allowed: false }
    return { allowed: true, organizationId: effectiveIds.length === 1 ? effectiveIds[0] : null }
  }

  if (scopeAllowedIds !== null) {
    if (scopeAllowedIds.length === 0) return { allowed: false }
    return { allowed: true, organizationId: scopeAllowedIds.length === 1 ? scopeAllowedIds[0] : null }
  }

  if (isAuthorizedAllOrganizationsRead(ctx) || ctx.auth?.isSuperAdmin === true) {
    return { allowed: true, organizationId: null }
  }

  return { allowed: false }
}

function resolveAuthorizedEnrichmentOrgIds(ctx: CrudCtx): string[] | 'all' | null {
  if (hasDeniedOrEmptyOrganizationScope(ctx)) return null

  const selectedId =
    normalizeOrganizationId(ctx.selectedOrganizationId)
    ?? normalizeOrganizationId(ctx.organizationScope?.selectedId)
  const explicitOrgIds = normalizeOrganizationIds(ctx.organizationIds)
  const scopeFilterIds = normalizeOrganizationIds(ctx.organizationScope?.filterIds)
  const scopeAllowedIds = normalizeOrganizationIds(ctx.organizationScope?.allowedIds)
  const allowedSet = scopeAllowedIds !== null ? new Set(scopeAllowedIds) : null

  if (
    selectedId
    && (
      (allowedSet !== null && !allowedSet.has(selectedId))
      || (scopeFilterIds !== null && !scopeFilterIds.includes(selectedId))
      || (explicitOrgIds !== null && !explicitOrgIds.includes(selectedId))
    )
  ) {
    return null
  }

  const effectiveIds = intersectScopedOrganizationIds(ctx)
  if (effectiveIds !== null) {
    return effectiveIds.length > 0 ? effectiveIds : null
  }

  if (selectedId) {
    return [selectedId]
  }

  if (scopeAllowedIds !== null) {
    return scopeAllowedIds.length > 0 ? scopeAllowedIds : null
  }

  if (isAuthorizedAllOrganizationsRead(ctx) || ctx.auth?.isSuperAdmin === true) {
    return 'all'
  }

  return null
}

function toDocumentKind(value: unknown): DocumentKind | null {
  return value === 'order' || value === 'quote' ? value : null
}

async function resolveDocumentKindForRead(query: { documentId?: string; documentKind?: DocumentKind }, ctx: CrudCtx): Promise<DocumentKind | null> {
  if (query.documentKind) return query.documentKind

  const tenantId = resolveEffectiveTenantId(ctx)
  const organizationId = resolveSingleAuthorizedReadOrganizationId(ctx)
  if (!query.documentId || !tenantId || !organizationId) return null

  const em = ctx.container.resolve('em') as EntityManager
  const scope = { tenantId, organizationId }
  const order = await findOneWithDecryption(em, SalesOrder, { id: query.documentId, tenantId, organizationId }, {}, scope)
  if (order) return 'order'
  const quote = await findOneWithDecryption(em, SalesQuote, { id: query.documentId, tenantId, organizationId }, {}, scope)
  if (quote) return 'quote'
  return null
}

async function ensureDocumentAddressReadAccess(query: { documentId?: string; documentKind?: DocumentKind }, ctx: CrudCtx) {
  const documentKind = await resolveDocumentKindForRead(query, ctx)
  const requiredFeatures = documentKind
    ? [DOCUMENT_ADDRESS_FEATURES[documentKind].view]
    : [DOCUMENT_ADDRESS_FEATURES.order.view, DOCUMENT_ADDRESS_FEATURES.quote.view]
  await ensureDocumentAddressAccess(ctx, requiredFeatures)
  if (!normalizeOrganizationId(ctx.selectedOrganizationId)) {
    const auth = ctx.auth
    const tenantId = resolveEffectiveTenantId(ctx)
    const baseOrganizationIds = resolveAuthorizedEnrichmentOrgIds(ctx)
    const candidateOrganizationIds = baseOrganizationIds === 'all' ? null : (baseOrganizationIds ?? [])
    ctx.organizationIds = auth?.sub && tenantId
      ? await resolveFeatureScopedOrganizationIds({
          em: ctx.container.resolve<EntityManager>('em'),
          rbac: ctx.container.resolve<RbacService>('rbacService'),
          subject: auth.sub,
          tenantId,
          organizationIds: candidateOrganizationIds,
          requiredFeatures,
        }) ?? candidateOrganizationIds
      : []
  }
  return documentKind
}

async function resolveExistingAddressKind(
  ctx: CrudCtx,
  id: string,
  scope: { tenantId: string; organizationId: string },
): Promise<DocumentKind | null> {
  const em = ctx.container.resolve('em') as EntityManager
  const address = await findOneWithDecryption(
    em,
    SalesDocumentAddress,
    { id, tenantId: scope.tenantId, organizationId: scope.organizationId },
    {},
    scope,
  )
  return toDocumentKind(address?.documentKind)
}

async function ensureDocumentAddressAccess(
  ctx: CrudCtx,
  requiredFeatures: string[],
  translate?: Translate,
  targetScope?: { tenantId?: string | null; organizationId?: string | null },
): Promise<void> {
  const resolvedTranslate = translate ?? (await resolveTranslations()).translate
  const auth = ctx.auth
  if (!auth?.sub) {
    throw new CrudHttpError(401, { error: resolvedTranslate('api.errors.unauthorized', 'Unauthorized') })
  }

  let rbac: RbacService | null = null
  try {
    rbac = ctx.container.resolve('rbacService') as RbacService
  } catch {
    rbac = null
  }

  let organizationId: string | null
  if (targetScope && 'organizationId' in targetScope) {
    organizationId = targetScope.organizationId ?? null
  } else {
    const resolved = resolveAuthorizedAccessOrganizationId(ctx)
    if (!resolved.allowed) {
      throw new CrudHttpError(403, {
        error: resolvedTranslate('api.errors.forbidden', 'Forbidden'),
        requiredFeatures,
      })
    }
    organizationId = resolved.organizationId
  }
  const ok = rbac
    ? await rbac.userHasAllFeatures(auth.sub, requiredFeatures, {
        tenantId: auth.isSuperAdmin ? (targetScope?.tenantId ?? auth.tenantId ?? null) : (auth.tenantId ?? null),
        organizationId,
      })
    : false
  if (!ok) {
    throw new CrudHttpError(403, {
      error: resolvedTranslate('api.errors.forbidden', 'Forbidden'),
      requiredFeatures,
    })
  }
}

async function ensureDocumentAddressKindAccess(
  ctx: CrudCtx,
  documentKind: DocumentKind,
  access: DocumentAddressAccess,
  translate?: Translate,
  targetScope?: { tenantId?: string | null; organizationId?: string | null },
): Promise<void> {
  await ensureDocumentAddressAccess(
    ctx,
    [DOCUMENT_ADDRESS_FEATURES[documentKind][access]],
    translate,
    targetScope,
  )
}

async function ensureDocumentAddressMutationAccess(
  ctx: CrudCtx,
  input: { id: string; documentKind: DocumentKind; tenantId: string; organizationId: string },
  options: { includeTargetKind: boolean; translate?: Translate },
): Promise<void> {
  const existingKind = await resolveExistingAddressKind(ctx, input.id, {
    tenantId: input.tenantId,
    organizationId: input.organizationId,
  })
  const featureKinds = new Set<DocumentKind>()
  if (existingKind) featureKinds.add(existingKind)
  if (!existingKind || options.includeTargetKind) featureKinds.add(input.documentKind)

  await ensureDocumentAddressAccess(
    ctx,
    [...featureKinds].map((kind) => DOCUMENT_ADDRESS_FEATURES[kind].manage),
    options.translate,
    { tenantId: input.tenantId, organizationId: input.organizationId },
  )
}

async function attachDocumentAddressCustomValues(
  payload: { items?: Array<Record<string, unknown>> },
  ctx: CrudCtx & { query: z.infer<typeof listSchema> },
) {
  for (const item of payload.items ?? []) {
    delete item.customValues
    delete item.custom_values
  }
  if (ctx.query.format) return
  const tenantId = resolveEffectiveTenantId(ctx)
  if (!tenantId || !payload.items?.length) return
  const authorizedOrgIds = resolveAuthorizedEnrichmentOrgIds(ctx)
  if (!authorizedOrgIds) return
  const authorizedOrgSet = authorizedOrgIds === 'all' ? null : new Set(authorizedOrgIds)
  const itemsByOrganization = new Map<string, Map<string, Record<string, unknown>>>()
  for (const item of payload.items) {
    if (typeof item.id !== 'string' || typeof item.organization_id !== 'string') continue
    if (authorizedOrgSet && !authorizedOrgSet.has(item.organization_id)) continue
    const group = itemsByOrganization.get(item.organization_id) ?? new Map()
    group.set(item.id, item)
    itemsByOrganization.set(item.organization_id, group)
  }
  const em = ctx.container.resolve<EntityManager>('em')
  await Promise.all(Array.from(itemsByOrganization, async ([organizationId, items]) => {
    const scope = { tenantId, organizationId }
    const addresses = await findWithDecryption(
      em, SalesDocumentAddress,
      { id: { $in: Array.from(items.keys()) }, documentId: ctx.query.documentId, ...scope },
      { fields: ['id', 'tenantId', 'organizationId', 'customValues'] },
      scope,
    )
    if (!addresses.some((address) => address.customValues != null)) return
    const definitions = await loadAddressCustomFieldDefinitions(em, { ...scope, entityId: E.sales.sales_document_address })
    for (const address of addresses) {
      const values = filterAddressCustomValues(address.customValues, definitions)
      const item = items.get(address.id)
      if (item && values) item.customValues = values
    }
  }))
}

const crud = makeCrudRoute({
  metadata: routeMetadata,
  hooks: {
    beforeList: async (query: z.infer<typeof listSchema>, ctx) => {
      const documentKind = await ensureDocumentAddressReadAccess(query, ctx)
      authorizedDocuments.set(ctx, { documentId: query.documentId, documentKind })
    },
    afterList: attachDocumentAddressCustomValues,
  },
  orm: {
    entity: SalesDocumentAddress,
    idField: 'id',
    orgField: 'organizationId',
    tenantField: 'tenantId',
    softDeleteField: 'deletedAt',
  },
  indexer: { entityType: E.sales.sales_document_address },
  list: {
    schema: listSchema,
    disableListCache: true,
    entityId: E.sales.sales_document_address,
    fields: [
      'id',
      'organization_id',
      'tenant_id',
      'document_id',
      'document_kind',
      'customer_address_id',
      'name',
      'purpose',
      'company_name',
      'address_line1',
      'address_line2',
      'building_number',
      'flat_number',
      'city',
      'region',
      'postal_code',
      'country',
      'latitude',
      'longitude',
      'order_id',
      'quote_id',
      'created_at',
      'updated_at',
    ],
    sortFieldMap: {
      createdAt: 'created_at',
      updatedAt: 'updated_at',
    },
    buildFilters: async (_query, ctx) => {
      const document = authorizedDocuments.get(ctx)
      if (!document) {
        const { translate } = await resolveTranslations()
        throw forbidden(translate('api.errors.forbidden', 'Forbidden'))
      }
      return {
        document_id: { $eq: document.documentId },
        ...(document.documentKind ? { document_kind: { $eq: document.documentKind } } : {}),
      }
    },
  },
  actions: {
    create: {
      commandId: 'sales.document-addresses.create',
      schema: rawBodySchema,
      mapInput: async ({ raw, ctx }) => {
        const { translate } = await resolveTranslations()
        if (hasDeniedOrEmptyOrganizationScope(ctx)) {
          throw forbidden(translate('api.errors.forbidden', 'Forbidden'))
        }
        const input = documentAddressCreateSchema.parse(withScopedPayload(raw ?? {}, ctx, translate))
        await ensureDocumentAddressKindAccess(ctx, input.documentKind, 'manage', translate, {
          tenantId: input.tenantId,
          organizationId: input.organizationId,
        })
        return input
      },
      response: ({ result }) => ({ id: result?.id ?? null }),
      status: 201,
    },
    update: {
      commandId: 'sales.document-addresses.update',
      schema: rawBodySchema,
      mapInput: async ({ raw, ctx }) => {
        const { translate } = await resolveTranslations()
        if (hasDeniedOrEmptyOrganizationScope(ctx)) {
          throw forbidden(translate('api.errors.forbidden', 'Forbidden'))
        }
        const input = documentAddressUpdateSchema.parse(withScopedPayload(raw ?? {}, ctx, translate))
        await ensureDocumentAddressMutationAccess(ctx, input, { includeTargetKind: true, translate })
        return input
      },
      response: () => ({ ok: true }),
    },
    delete: {
      commandId: 'sales.document-addresses.delete',
      schema: rawBodySchema,
      mapInput: async ({ parsed, ctx }) => {
        const { translate } = await resolveTranslations()
        if (hasDeniedOrEmptyOrganizationScope(ctx)) {
          throw forbidden(translate('api.errors.forbidden', 'Forbidden'))
        }
        const id =
          parsed?.body?.id ??
          parsed?.id ??
          parsed?.query?.id ??
          (ctx.request ? new URL(ctx.request.url).searchParams.get('id') : null)
        const documentId =
          parsed?.body?.documentId ??
          parsed?.query?.documentId ??
          (ctx.request ? new URL(ctx.request.url).searchParams.get('documentId') : null)
        const documentKind =
          parsed?.body?.documentKind ??
          parsed?.query?.documentKind ??
          (ctx.request ? new URL(ctx.request.url).searchParams.get('documentKind') : null)
        if (!id || !documentId || !documentKind) {
          throw new CrudHttpError(400, {
            error: translate('sales.documents.detail.error', 'Document not found or inaccessible.'),
          })
        }
        const input = documentAddressDeleteSchema.parse(withScopedPayload({ id, documentId, documentKind }, ctx, translate))
        await ensureDocumentAddressMutationAccess(ctx, input, { includeTargetKind: false, translate })
        return input
      },
      response: () => ({ ok: true }),
    },
  },
})

const { GET, POST, PUT, DELETE } = crud

export { GET, POST, PUT, DELETE }

const documentAddressSchema = z.object({
  id: z.string().uuid(),
  document_id: z.string().uuid(),
  document_kind: z.enum(['order', 'quote']),
  customer_address_id: z.string().uuid().nullable().optional(),
  name: z.string().nullable().optional(),
  purpose: z.string().nullable().optional(),
  company_name: z.string().nullable().optional(),
  address_line1: z.string(),
  address_line2: z.string().nullable().optional(),
  building_number: z.string().nullable().optional(),
  flat_number: z.string().nullable().optional(),
  city: z.string().nullable().optional(),
  region: z.string().nullable().optional(),
  postal_code: z.string().nullable().optional(),
  country: z.string().nullable().optional(),
  latitude: z.number().nullable().optional(),
  longitude: z.number().nullable().optional(),
  created_at: z.string(),
  updated_at: z.string(),
  customValues: addressCustomValuesSchema.optional(),
})

export const openApi = createSalesCrudOpenApi({
  resourceName: 'Document address',
  querySchema: listSchema,
  listResponseSchema: createPagedListResponseSchema(documentAddressSchema),
  create: {
    schema: documentAddressCreateSchema,
    responseSchema: z.object({ id: z.string().uuid().nullable() }),
    description: 'Creates a sales document address linked to an order or quote.',
  },
  update: {
    schema: documentAddressUpdateSchema,
    responseSchema: defaultOkResponseSchema,
    description: 'Updates a sales document address.',
  },
  del: {
    schema: documentAddressDeleteSchema.pick({ id: true, documentId: true, documentKind: true }),
    responseSchema: defaultOkResponseSchema,
    description: 'Deletes a sales document address.',
  },
})
