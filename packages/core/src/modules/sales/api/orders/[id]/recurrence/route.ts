import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { decimalToString, parseDecimal, toDecimal } from '@open-mercato/shared/lib/decimal'
import { SalesCreditMemo, SalesInvoice } from '../../../../data/entities'
import { loadCancellationState, resolveDefaultCancelSettlement } from '../../../../lib/recurringCancellation'
import { snapshotOrderRecurrence, toRecurrenceResponse } from '../../../../lib/recurrenceStore'
import { resolveRecurringSchedulerStatus } from '../../../../lib/recurringSchedule'
import { canReadBillingDocuments } from '../../../../lib/billingDocumentDetail'
import {
  recurringRouteError,
  resolveRecurringOrderRoute,
  type RecurringRouteHandlerContext,
} from '../../../../lib/recurringRouteContext'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['sales.orders.view'] },
}

const CANCEL_FEATURES = ['sales.orders.manage', 'sales.credit_memos.manage']

export async function GET(req: Request, handlerContext: RecurringRouteHandlerContext) {
  try {
    const { container, em, auth, order, scope, rbac } = await resolveRecurringOrderRoute(req, handlerContext, ['sales.orders.view'])
    const state = await loadCancellationState(em, scope, order.id)
    const invoiceIds = state.ledger.map((period) => period.invoiceId).filter((id): id is string => id !== null)
    const creditMemoIds = state.ledger.map((period) => period.creditMemoId).filter((id): id is string => id !== null)
    const checkFeatures = (features: string[]) => rbac.userHasAllFeatures(auth.sub, features, scope)
    const [invoices, creditMemos, schedulerStatus, canCancel, defaultCancelSettlement, canViewInvoices, canViewCreditMemos] = await Promise.all([
      invoiceIds.length
        ? findWithDecryption(em, SalesInvoice, { id: { $in: invoiceIds }, ...scope }, { fields: ['id', 'invoiceNumber', 'outstandingAmount', 'deletedAt'] }, scope)
        : Promise.resolve([]),
      creditMemoIds.length
        ? findWithDecryption(em, SalesCreditMemo, { id: { $in: creditMemoIds }, ...scope }, { fields: ['id', 'creditMemoNumber'] }, scope)
        : Promise.resolve([]),
      resolveRecurringSchedulerStatus(container),
      checkFeatures(CANCEL_FEATURES),
      resolveDefaultCancelSettlement(em, scope),
      canReadBillingDocuments('invoice', checkFeatures),
      canReadBillingDocuments('credit_memo', checkFeatures),
    ])
    const invoiceById = new Map(invoices.map((invoice) => [invoice.id, invoice]))
    const creditMemoNumbers = new Map(creditMemos.map((memo) => [memo.id, memo.creditMemoNumber]))
    const outstanding = invoices
      .filter((invoice) => !invoice.deletedAt)
      .reduce((sum, invoice) => sum.plus(parseDecimal(invoice.outstandingAmount) ?? 0), toDecimal(0))
    const recurrence = state.recurrence
    return NextResponse.json({
      recurrence: {
        ...toRecurrenceResponse(snapshotOrderRecurrence(recurrence)),
        nextPeriodIndex: recurrence.nextPeriodIndex,
        cancelEffectiveOn: recurrence.cancelEffectiveOn ?? null,
        cancelSettlement: recurrence.cancelSettlement ?? null,
        cancelRequestedAt: recurrence.cancelRequestedAt ? recurrence.cancelRequestedAt.toISOString() : null,
        creditMemoIds: recurrence.cancelResult?.creditMemoIds ?? [],
      },
      periods: state.ledger.map((period) => ({
        periodIndex: period.periodIndex,
        periodStart: period.periodStart,
        periodEnd: period.periodEnd,
        billedFactor: period.billedFactor,
        invoiceId: period.invoiceId,
        invoiceNumber: period.invoiceId ? invoiceById.get(period.invoiceId)?.invoiceNumber ?? null : null,
        creditMemoId: period.creditMemoId,
        creditMemoNumber: period.creditMemoId ? creditMemoNumbers.get(period.creditMemoId) ?? null : null,
      })),
      outstanding: { amount: decimalToString(outstanding), currencyCode: order.currencyCode },
      canCancel,
      canViewInvoices,
      canViewCreditMemos,
      defaultCancelSettlement,
      ...schedulerStatus,
    })
  } catch (error) {
    return recurringRouteError(error, 'sales.recurring_get_failed')
  }
}

const moneySchema = z.object({ amount: z.string(), currencyCode: z.string() })
const errorSchema = z.object({ error: z.string(), code: z.string().optional() })

export const recurringOrderDetailSchema = z.object({
  recurrence: z.object({
    frequency: z.enum(['weekly', 'monthly', 'quarterly', 'yearly']),
    startsOn: z.string(),
    anchorDay: z.number().nullable(),
    periodCount: z.number().nullable(),
    endsOn: z.string().nullable(),
    nextInvoiceOn: z.string().nullable(),
    status: z.string().nullable(),
    scheduleVersion: z.number().nullable(),
    nextPeriodIndex: z.number(),
    cancelEffectiveOn: z.string().nullable(),
    cancelSettlement: z.enum(['prorate', 'credit_full', 'keep']).nullable(),
    cancelRequestedAt: z.string().nullable(),
    creditMemoIds: z.array(z.string()),
  }),
  periods: z.array(z.object({
    periodIndex: z.number(),
    periodStart: z.string(),
    periodEnd: z.string(),
    billedFactor: z.string(),
    invoiceId: z.string().nullable(),
    invoiceNumber: z.string().nullable(),
    creditMemoId: z.string().nullable(),
    creditMemoNumber: z.string().nullable(),
  })),
  outstanding: moneySchema,
  canCancel: z.boolean(),
  canViewInvoices: z.boolean(),
  canViewCreditMemos: z.boolean(),
  defaultCancelSettlement: z.enum(['prorate', 'credit_full', 'keep']),
  schedulerAvailable: z.boolean(),
  scheduleActive: z.boolean(),
})

export const openApi: OpenApiRouteDoc = {
  tag: 'Sales',
  summary: 'Recurring order schedule, cancellation and billed periods',
  methods: {
    GET: {
      summary: 'Read a recurring order: schedule, cancellation, periods with their invoices and credits, and whether the scheduler issues invoices automatically',
      responses: [
        { status: 200, description: 'Recurring order detail', schema: recurringOrderDetailSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Forbidden', schema: errorSchema },
        { status: 404, description: 'Order not found or not recurring', schema: errorSchema },
      ],
    },
  },
}
