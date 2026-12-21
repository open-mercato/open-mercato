import { z } from 'zod'
import { makeCrudRoute } from '@open-mercato/shared/lib/crud/factory'
import { splitCustomFieldPayload } from '@open-mercato/shared/lib/crud/custom-fields'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { SalesCreditMemo } from '../../data/entities'
import { creditMemoCreateSchema, creditMemoUpdateSchema } from '../../data/validators'
import { withScopedPayload } from '../utils'
import { billingListFilterSchema, buildBillingListFilters, enrichCreditMemoListResponse } from '../../lib/billingDocuments'
import { withExactInvoiceInput } from '../../lib/exactAmountFields'
import {
  createPagedListResponseSchema,
  createSalesCrudOpenApi,
  defaultDeleteRequestSchema,
} from '../openapi'
import { E } from '#generated/entities.ids.generated'

const rawBodySchema = z.object({}).passthrough()

const listSchema = z
  .object({
    page: z.coerce.number().min(1).default(1),
    pageSize: z.coerce.number().min(1).max(100).default(50),
    search: z.string().optional(),
    id: z.string().uuid().optional(),
    orderId: z.string().uuid().optional(),
    invoiceId: z.string().uuid().optional(),
    sortField: z.string().optional(),
    sortDir: z.enum(['asc', 'desc']).optional(),
    ...billingListFilterSchema,
  })
  .passthrough()

const routeMetadata = {
  GET: { requireAuth: true, requireFeatures: ['sales.credit_memos.view'], legacyRequireFeatures: [['sales.credit_memos.manage']] },
  POST: { requireAuth: true, requireFeatures: ['sales.credit_memos.manage'] },
  PUT: { requireAuth: true, requireFeatures: ['sales.credit_memos.manage'] },
  DELETE: { requireAuth: true, requireFeatures: ['sales.credit_memos.manage'] },
}

const crud = makeCrudRoute({
  metadata: routeMetadata,
  orm: {
    entity: SalesCreditMemo,
    idField: 'id',
    orgField: 'organizationId',
    tenantField: 'tenantId',
    softDeleteField: 'deletedAt',
  },
  indexer: {
    entityType: E.sales.sales_credit_memo,
  },
  list: {
    schema: listSchema,
    entityId: E.sales.sales_credit_memo,
    fields: [
      'id',
      'order_id',
      'invoice_id',
      'credit_memo_number',
      'status_entry_id',
      'status',
      'reason',
      'issue_date',
      'currency_code',
      'subtotal_net_amount',
      'subtotal_gross_amount',
      'tax_total_amount',
      'grand_total_net_amount',
      'grand_total_gross_amount',
      'metadata',
      'created_at',
      'updated_at',
    ],
    sortFieldMap: {
      creditMemoNumber: 'credit_memo_number',
      status: 'status',
      reason: 'reason',
      issueDate: 'issue_date',
      grandTotalGrossAmount: 'grand_total_gross_amount',
      createdAt: 'created_at',
    },
    buildFilters: async (query: z.infer<typeof listSchema>, ctx) => {
      const filters = await buildBillingListFilters(query, ctx, ['credit_memo_number', 'status', 'reason'])
      if (query.id) filters.id = { $eq: query.id }
      if (query.orderId) filters.order_id = { $eq: query.orderId }
      if (query.invoiceId) filters.invoice_id = { $eq: query.invoiceId }
      return filters
    },
  },
  hooks: {
    afterList: (payload, ctx) => enrichCreditMemoListResponse(payload, ctx),
  },
  actions: {
    create: {
      commandId: 'sales.credit_memos.create',
      schema: rawBodySchema,
      mapInput: async ({ raw, ctx }) => {
        const { translate } = await resolveTranslations()
        const scoped = withScopedPayload(raw ?? {}, ctx, translate)
        const { base } = splitCustomFieldPayload(scoped)
        return withExactInvoiceInput(creditMemoCreateSchema.parse(base), base)
      },
    },
    update: {
      commandId: 'sales.credit_memos.update',
      schema: rawBodySchema,
      mapInput: async ({ raw, ctx }) => {
        const { translate } = await resolveTranslations()
        const scoped = withScopedPayload(raw ?? {}, ctx, translate)
        const { base } = splitCustomFieldPayload(scoped)
        return withExactInvoiceInput(creditMemoUpdateSchema.parse(base), base)
      },
    },
    delete: {
      commandId: 'sales.credit_memos.delete',
      schema: rawBodySchema,
      mapInput: async ({ raw, ctx }) => {
        const { translate } = await resolveTranslations()
        return withScopedPayload(raw ?? {}, ctx, translate)
      },
    },
  },
})

export const metadata = crud.metadata
export const GET = crud.GET
export const POST = crud.POST
export const PUT = crud.PUT
export const DELETE = crud.DELETE

const creditMemoItemSchema = z.object({
  id: z.string().uuid(),
  creditMemoNumber: z.string(),
  status: z.string().nullable().optional(),
  reason: z.string().nullable().optional(),
  issueDate: z.string().nullable().optional(),
  currencyCode: z.string(),
  grandTotalGrossAmount: z.string().optional(),
  grandTotalNetAmount: z.string().optional(),
  taxTotalAmount: z.string().optional(),
})

export const openApi = createSalesCrudOpenApi({
  resourceName: 'CreditMemo',
  querySchema: listSchema,
  listResponseSchema: createPagedListResponseSchema(creditMemoItemSchema),
  create: { schema: creditMemoCreateSchema, description: 'Create a new credit memo' },
  update: { schema: creditMemoUpdateSchema, responseSchema: z.object({ creditMemoId: z.string().uuid() }), description: 'Update a credit memo' },
  del: { schema: defaultDeleteRequestSchema, responseSchema: z.object({ creditMemoId: z.string().uuid() }), description: 'Delete a credit memo' },
})
