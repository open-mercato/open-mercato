import { z } from 'zod'
import { decimalToNumber, decimalToString, parseDecimal, toDecimal, type DecimalValue } from '@open-mercato/shared/lib/decimal'
import type { EntityManager } from '@mikro-orm/postgresql'
import { makeCrudRoute, type CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { splitCustomFieldPayload } from '@open-mercato/shared/lib/crud/custom-fields'
import { withScopedPayload } from '../utils'
import { SalesReturn, SalesReturnLine } from '../../data/entities'
import { returnCreateSchema, returnUpdateSchema, returnDeleteSchema } from '../../data/validators'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { E } from '#generated/entities.ids.generated'
import * as F from '#generated/entities/sales_return'
import { createPagedListResponseSchema } from '../openapi'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'

const rawBodySchema = z.object({}).passthrough()

const listSchema = z
  .object({
    page: z.coerce.number().min(1).default(1),
    pageSize: z.coerce.number().min(1).max(200).default(50).describe('Items per page (effective max 100; values up to 200 are accepted for backward compatibility and clamped to 100)'),
    orderId: z.string().uuid().optional(),
    sortField: z.string().optional(),
    sortDir: z.enum(['asc', 'desc']).optional(),
  })
  .passthrough()

const routeMetadata = {
  GET: { requireAuth: true, requireFeatures: ['sales.returns.view'] },
  POST: { requireAuth: true, requireFeatures: ['sales.returns.create'] },
  PUT: { requireAuth: true, requireFeatures: ['sales.returns.manage'] },
  DELETE: { requireAuth: true, requireFeatures: ['sales.returns.manage'] },
}

type AuthorizedReturnListScope = {
  tenantId: string
  organizationFilter: { organizationId: { $in: string[] } } | Record<string, never>
  decryptOrganizationId: string | null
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

function resolveAuthorizedReturnListScope(ctx: CrudCtx): AuthorizedReturnListScope | null {
  const scopeTenantId = normalizeOrganizationId(ctx.organizationScope?.tenantId)
  const authTenantId = normalizeOrganizationId(ctx.auth?.tenantId)
  const isSuperAdmin = ctx.auth?.isSuperAdmin === true
  const tenantId = isSuperAdmin ? (scopeTenantId ?? authTenantId) : authTenantId
  if (!tenantId) return null
  if (!isSuperAdmin && scopeTenantId && scopeTenantId !== tenantId) return null
  if (!isSuperAdmin && ctx.organizationScope?.tenantId === null) return null
  if (ctx.organizationScope?.selectionRejected === true) return null
  if (isExplicitlyEmptyOrganizationScope(ctx.organizationScope)) return null
  if (Array.isArray(ctx.organizationIds) && ctx.organizationIds.length === 0) return null

  const selectedId =
    normalizeOrganizationId(ctx.selectedOrganizationId)
    ?? normalizeOrganizationId(ctx.organizationScope?.selectedId)
  const explicitOrgIds = normalizeOrganizationIds(ctx.organizationIds)
  const scopeFilterIds = normalizeOrganizationIds(ctx.organizationScope?.filterIds)
  const scopeAllowedIds = normalizeOrganizationIds(ctx.organizationScope?.allowedIds)
  const filterSet = scopeFilterIds !== null ? new Set(scopeFilterIds) : null
  const allowedSet = scopeAllowedIds !== null ? new Set(scopeAllowedIds) : null

  if (
    selectedId
    && (
      (allowedSet !== null && !allowedSet.has(selectedId))
      || (filterSet !== null && !filterSet.has(selectedId))
    )
  ) {
    return null
  }

  let effectiveIds: string[] | null = explicitOrgIds ?? scopeFilterIds
  if (effectiveIds !== null) {
    if (filterSet) effectiveIds = effectiveIds.filter((id) => filterSet.has(id))
    if (allowedSet) effectiveIds = effectiveIds.filter((id) => allowedSet.has(id))
    if (effectiveIds.length === 0) return null
    const decryptOrganizationId =
      selectedId && effectiveIds.includes(selectedId)
        ? selectedId
        : effectiveIds.length === 1
          ? effectiveIds[0]
          : null
    return {
      tenantId,
      organizationFilter: { organizationId: { $in: effectiveIds } },
      decryptOrganizationId,
    }
  }

  if (selectedId) {
    return {
      tenantId,
      organizationFilter: { organizationId: { $in: [selectedId] } },
      decryptOrganizationId: selectedId,
    }
  }

  if (scopeAllowedIds !== null) {
    if (scopeAllowedIds.length === 0) return null
    return {
      tenantId,
      organizationFilter: { organizationId: { $in: scopeAllowedIds } },
      decryptOrganizationId: scopeAllowedIds.length === 1 ? scopeAllowedIds[0] : null,
    }
  }

  if (
    ctx.organizationScope?.allowedIds === null
    && (ctx.organizationScope.filterIds === null || ctx.organizationScope.filterIds === undefined)
  ) {
    return {
      tenantId,
      organizationFilter: {},
      decryptOrganizationId: null,
    }
  }

  return null
}

export async function enrichReturnListResponse(
  payload: { items?: unknown[] },
  ctx: CrudCtx,
): Promise<void> {
  const items = Array.isArray(payload.items) ? payload.items : []
  if (!items.length) return
  const scope = resolveAuthorizedReturnListScope(ctx)
  if (!scope) return
  const returnIds = items
    .map((item: unknown) => (item && typeof item === 'object' ? (item as Record<string, unknown>).id : null))
    .filter((value): value is string => typeof value === 'string')
  if (!returnIds.length) return
  const em = ctx.container.resolve('em') as EntityManager
  const lines = await findWithDecryption(
    em,
    SalesReturnLine,
    {
      salesReturn: { $in: returnIds },
      tenantId: scope.tenantId,
      ...scope.organizationFilter,
      deletedAt: null,
    },
    {},
    { tenantId: scope.tenantId, organizationId: scope.decryptOrganizationId },
  )
  const totals = lines.reduce<Map<string, { net: DecimalValue; gross: DecimalValue }>>((acc, line) => {
    const returnId = typeof line.salesReturn === 'string' ? line.salesReturn : line.salesReturn?.id ?? null
    if (!returnId) return acc
    const current = acc.get(returnId) ?? { net: toDecimal(0), gross: toDecimal(0) }
    acc.set(returnId, {
      net: current.net.plus(parseDecimal(line.totalNetAmount) ?? 0),
      gross: current.gross.plus(parseDecimal(line.totalGrossAmount) ?? 0),
    })
    return acc
  }, new Map())
  items.forEach((item: unknown) => {
    if (!item || typeof item !== 'object') return
    const map = item as Record<string, unknown>
    const id = map.id
    if (typeof id !== 'string') return
    const sum = totals.get(id)
    if (!sum) return
    map['total_net_amount'] = decimalToNumber(sum.net)
    map['total_net_amount_exact'] = decimalToString(sum.net)
    map['total_gross_amount'] = decimalToNumber(sum.gross)
    map['total_gross_amount_exact'] = decimalToString(sum.gross)
  })
}

const crud = makeCrudRoute({
  metadata: routeMetadata,
  orm: {
    entity: SalesReturn,
    idField: 'id',
    orgField: 'organizationId',
    tenantField: 'tenantId',
    softDeleteField: 'deletedAt',
  },
  indexer: {
    entityType: E.sales.sales_return,
  },
  list: {
    schema: listSchema,
    entityId: E.sales.sales_return,
    fields: [
      F.id,
      'order_id',
      F.return_number,
      F.status_entry_id,
      F.status,
      F.reason,
      F.notes,
      F.returned_at,
      F.created_at,
      F.updated_at,
    ],
    sortFieldMap: {
      createdAt: F.created_at,
      updatedAt: F.updated_at,
      returnedAt: F.returned_at,
    },
    buildFilters: async (query: Record<string, unknown>) => {
      const filters: Record<string, unknown> = {}
      if (typeof query.orderId === 'string' && query.orderId.length > 0) {
        filters.order_id = { $eq: query.orderId }
      }
      return filters
    },
  },
  actions: {
    create: {
      commandId: 'sales.returns.create',
      schema: rawBodySchema,
      mapInput: async ({ raw, ctx }) => {
        const { translate } = await resolveTranslations()
        const scoped = withScopedPayload(raw ?? {}, ctx, translate)
        const { base } = splitCustomFieldPayload(scoped)
        return returnCreateSchema.parse(base)
      },
      response: ({ result }) => ({ id: result?.returnId ?? null }),
      status: 201,
    },
    update: {
      commandId: 'sales.returns.update',
      schema: rawBodySchema,
      mapInput: async ({ raw, ctx }) => {
        const { translate } = await resolveTranslations()
        const scoped = withScopedPayload(raw ?? {}, ctx, translate)
        const { base } = splitCustomFieldPayload(scoped)
        return returnUpdateSchema.parse(base)
      },
      response: () => ({ ok: true }),
    },
    delete: {
      commandId: 'sales.returns.delete',
      schema: rawBodySchema,
      mapInput: async ({ raw, ctx }) => {
        const { translate } = await resolveTranslations()
        const merged = { ...(raw?.body ?? {}), ...(raw?.query ?? {}) }
        const payload = returnDeleteSchema.parse(withScopedPayload(merged, ctx, translate))
        if (!payload.id || !payload.orderId) {
          throw new CrudHttpError(400, { error: translate('sales.returns.notFound', 'Return not found.') })
        }
        return payload
      },
      response: () => ({ ok: true }),
    },
  },
  hooks: {
    afterList: (payload, ctx) => enrichReturnListResponse(payload, ctx),
  },
})

const { GET, POST, PUT, DELETE } = crud

export const metadata = routeMetadata
export { GET, POST, PUT, DELETE }

const returnSchema = z
  .object({
    id: z.string().uuid(),
    order_id: z.string().uuid(),
    return_number: z.string(),
    status_entry_id: z.string().uuid().nullable().optional(),
    status: z.string().nullable().optional(),
    reason: z.string().nullable().optional(),
    notes: z.string().nullable().optional(),
    returned_at: z.string().nullable().optional(),
    created_at: z.string(),
    updated_at: z.string(),
    total_net_amount: z.number().optional(),
    total_net_amount_exact: z.string().optional(),
    total_gross_amount: z.number().optional(),
    total_gross_amount_exact: z.string().optional(),
  })
  .passthrough()

export const openApi: OpenApiRouteDoc = {
  tag: 'Sales',
  summary: 'Manage order returns',
  methods: {
    GET: {
      summary: 'List returns',
      query: listSchema,
      responses: [{ status: 200, description: 'Returns list', schema: createPagedListResponseSchema(returnSchema) }],
    },
    POST: {
      summary: 'Create return',
      requestBody: { schema: returnCreateSchema },
      responses: [{ status: 201, description: 'Return created', schema: z.object({ id: z.string().uuid().nullable() }) }],
    },
    PUT: {
      summary: 'Update return',
      requestBody: { schema: returnUpdateSchema },
      responses: [{ status: 200, description: 'Return updated', schema: z.object({ ok: z.boolean() }) }],
    },
    DELETE: {
      summary: 'Delete return',
      requestBody: { schema: returnDeleteSchema },
      responses: [{ status: 200, description: 'Return deleted', schema: z.object({ ok: z.boolean() }) }],
    },
  },
}

