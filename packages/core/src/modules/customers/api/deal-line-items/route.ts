import type { EntityManager } from '@mikro-orm/postgresql'
import { bindRouteFeatureContext, getRouteFeatureContext } from '@open-mercato/shared/lib/access/routeContext'
import { forbidden } from '@open-mercato/shared/lib/crud/errors'
import { makeCrudRoute, type CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { decimalToString } from '@open-mercato/shared/lib/decimal'
import { z } from 'zod'
import { E } from '#generated/entities.ids.generated'
import type { DealLineResult } from '../../commands/dealLineItems'
import { CustomerDealLineItem } from '../../data/entities'
import {
  dealLineCreateSchema,
  dealLineDeleteSchema,
  dealLineListSchema,
  dealLineUpdateSchema,
  dealValueModeSchema,
} from '../../data/validators'
import { requireDealLineAccess } from '../../lib/dealLineAccess'
import { bindCompanyMutationScope } from '../companies/mutationScope'
import { createCustomersCrudOpenApi, createPagedListResponseSchema } from '../openapi'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['customers.deals.view'] },
  POST: { requireAuth: true, requireFeatures: ['customers.deals.manage'] },
  PUT: { requireAuth: true, requireFeatures: ['customers.deals.manage'] },
  DELETE: { requireAuth: true, requireFeatures: ['customers.deals.manage'] },
}

const deleteRequest = z.object({ body: z.object({}).strict(), query: dealLineDeleteSchema })

async function authorizeMutation<T extends { id?: string; dealId?: string }>(ctx: CrudCtx, input: T) {
  const { deal } = await requireDealLineAccess(ctx.container.resolve<EntityManager>('em'), ctx, {
    id: input.id, dealId: input.dealId, mode: 'manage',
  })
  bindCompanyMutationScope(ctx, deal.organizationId)
  return input
}

function serializeTimestamp(value: unknown): string | null {
  const date = value instanceof Date ? value : typeof value === 'string' ? new Date(value) : null
  return date && Number.isFinite(date.getTime()) ? date.toISOString() : null
}

function serializeDecimal(value: unknown): string | null {
  return typeof value === 'string' || typeof value === 'number' ? decimalToString(value) : null
}

function serializeAmount(item: Record<string, unknown>, prefix: string) {
  const amount = serializeDecimal(item[`${prefix}_amount`])
  return amount === null ? null : { amount, currencyCode: item[`${prefix}_currency_code`] }
}

function serializeLine(item: Record<string, unknown>) {
  return {
    id: item.id,
    dealId: item.deal_id,
    name: item.name,
    sku: item.sku ?? null,
    quantity: serializeDecimal(item.quantity),
    unitPrice: serializeAmount(item, 'unit_price'),
    discountType: item.discount_type,
    discountPercent: serializeDecimal(item.discount_percent),
    discountAmount: serializeAmount(item, 'discount'),
    lineTotal: serializeAmount(item, 'line_total'),
    position: item.position,
    source: item.source ?? null,
    productId: item.product_id ?? null,
    variantId: item.variant_id ?? null,
    createdAt: serializeTimestamp(item.created_at),
    updatedAt: serializeTimestamp(item.updated_at),
  }
}

type AuthorizedRead = { tenantId: string; organizationId: string; dealId: string; dealUpdatedAt: Date; id?: string }
const authorizedReads = new WeakMap<Request, AuthorizedRead>()

function requireAuthorizedRead(ctx: CrudCtx): AuthorizedRead {
  const target = ctx.request && authorizedReads.get(ctx.request)
  if (!target) throw forbidden()
  return target
}

const writeResponse = ({ result }: { result: DealLineResult }) => ({ ok: true, ...result })

const crud = makeCrudRoute({
  metadata,
  orm: { entity: CustomerDealLineItem },
  indexer: { entityType: E.customers.customer_deal_line_item },
  hooks: {
    beforeList: async (query: z.infer<typeof dealLineListSchema>, ctx) => {
      const { deal, line } = await requireDealLineAccess(
        ctx.container.resolve<EntityManager>('em'), ctx, { id: query.id, dealId: query.dealId, mode: 'view' },
      )
      const { tenantId, organizationId } = deal
      const target = { tenantId, organizationId, dealId: deal.id, dealUpdatedAt: deal.updatedAt, id: line?.id }
      if (ctx.request) authorizedReads.set(ctx.request, target)
      ctx.selectedOrganizationId = organizationId
      ctx.organizationIds = [organizationId]
      const bound = getRouteFeatureContext(ctx.request)
      if (bound && bound.effectiveOrganizationId !== organizationId) {
        bindRouteFeatureContext(ctx.request, { ...bound, effectiveOrganizationId: organizationId })
      }
    },
    afterList: (payload, ctx) => {
      Object.assign(payload, { dealUpdatedAt: requireAuthorizedRead(ctx).dealUpdatedAt.toISOString() })
    },
  },
  list: {
    schema: dealLineListSchema,
    entityId: E.customers.customer_deal_line_item,
    disableListCache: true,
    export: { enabled: false },
    fields: [
      'id', 'tenant_id', 'organization_id', 'deal_id', 'name', 'sku', 'quantity',
      'unit_price_amount', 'unit_price_currency_code', 'discount_type', 'discount_percent',
      'discount_amount', 'discount_currency_code', 'line_total_amount', 'line_total_currency_code',
      'position', 'source', 'product_id', 'variant_id', 'created_at', 'updated_at',
    ],
    sortFieldMap: { id: 'id', position: 'position', createdAt: 'created_at', updatedAt: 'updated_at' },
    defaultSort: { field: 'position', dir: 'asc' },
    tiebreakSortField: 'id',
    buildFilters: (_query, ctx) => {
      const target = requireAuthorizedRead(ctx)
      return {
        tenant_id: { $eq: target.tenantId },
        organization_id: { $eq: target.organizationId },
        deal_id: { $eq: target.dealId },
        ...(target.id ? { id: { $eq: target.id } } : {}),
      }
    },
    transformItem: serializeLine,
  },
  actions: {
    create: {
      commandId: 'customers.deal_line_items.create',
      schema: dealLineCreateSchema,
      mapInput: ({ ctx, parsed }) => authorizeMutation(ctx, parsed),
      response: ({ result }) => result,
      status: 201,
    },
    update: {
      commandId: 'customers.deal_line_items.update',
      schema: dealLineUpdateSchema,
      mapInput: ({ ctx, parsed }) => authorizeMutation(ctx, parsed),
      response: writeResponse,
    },
    delete: {
      commandId: 'customers.deal_line_items.delete',
      schema: deleteRequest,
      mapInput: ({ ctx, parsed }) => authorizeMutation(ctx, parsed.query),
      response: writeResponse,
    },
  },
})

const { PUT, DELETE } = crud
export { PUT, DELETE }

export async function POST(request: Request) {
  const response = await crud.POST(request)
  if (response.status !== 201) return response
  const body: { replayed?: boolean } = await response.clone().json()
  return body.replayed ? new Response(response.body, { status: 200, headers: response.headers }) : response
}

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

const amountSchema = z.object({ amount: z.string(), currencyCode: z.string() })
const itemSchema = z.object({
  id: z.string().uuid(),
  dealId: z.string().uuid(),
  name: z.string().nullish(),
  sku: z.string().nullish(),
  quantity: z.string().nullish(),
  unitPrice: amountSchema.nullish(),
  discountType: z.enum(['none', 'percent', 'fixed']).nullish(),
  discountPercent: z.string().nullish(),
  discountAmount: amountSchema.nullish(),
  lineTotal: amountSchema.nullish(),
  position: z.number().int().nullish(),
  source: z.string().nullish(),
  productId: z.string().uuid().nullish(),
  variantId: z.string().uuid().nullish(),
  createdAt: z.string().nullish(),
  updatedAt: z.string().nullish(),
})
const writeSchema = z.object({
  id: z.string().uuid(),
  updatedAt: z.string(),
  dealUpdatedAt: z.string(),
  valueMode: dealValueModeSchema,
  value: amountSchema.nullable(),
  calculatedValue: amountSchema.nullable(),
  replayed: z.boolean(),
})
const updatedSchema = writeSchema.extend({ ok: z.literal(true) })
const errorSchema = z.object({
  error: z.string(),
  code: z.string().optional(),
  fieldErrors: z.record(z.string(), z.string()).optional(),
})
const invalid = { status: 400, description: 'Invalid line, missing or unavailable deal currency, currency mismatch or unavailable product source.', schema: errorSchema }
const missing = { status: 404, description: 'Deal or line not found in scope.', schema: errorSchema }
const conflict = { status: 409, description: 'Stale deal or line version, or a reused idempotency key.', schema: errorSchema }
const versionRequired = { status: 428, description: 'expectedDealUpdatedAt is missing.', schema: errorSchema }

export const openApi = createCustomersCrudOpenApi({
  resourceName: 'Deal line item',
  description: 'List the net-value lines of one deal by dealId or request one line by id. The envelope adds dealUpdatedAt, the deal version a line write expects.',
  querySchema: dealLineListSchema,
  listResponseSchema: createPagedListResponseSchema(itemSchema).extend({ dealUpdatedAt: z.string() }),
  create: {
    schema: dealLineCreateSchema,
    description: 'Create a line. Repeating a request with the same clientMutationId returns the original result with status 200 and replayed true.',
    responseSchema: writeSchema,
    errors: [invalid, missing, conflict, versionRequired],
  },
  update: {
    schema: dealLineUpdateSchema,
    description: 'Edit a line using its own updatedAt in the x-om-ext-optimistic-lock-expected-updated-at header.',
    responseSchema: updatedSchema,
    errors: [invalid, missing, conflict],
  },
  del: {
    description: 'Delete a line by query id using the line’s own version header.',
    responseSchema: updatedSchema,
    errors: [missing, conflict],
  },
})

const versionHeaders = z.object({ [OPTIMISTIC_LOCK_HEADER_NAME]: z.string().datetime().optional() })
openApi.methods.GET = { ...openApi.methods.GET, errors: [missing] }
openApi.methods.PUT = { ...openApi.methods.PUT, headers: versionHeaders }
openApi.methods.DELETE = { ...openApi.methods.DELETE, headers: versionHeaders, query: dealLineDeleteSchema }
