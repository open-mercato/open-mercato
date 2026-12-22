import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { recurringCancelPreviewSchema } from '../../../../../../data/validators'
import { previewRecurringCancellation } from '../../../../../../lib/recurringCancellation'
import {
  recurringRouteError,
  resolveRecurringOrderRoute,
  type RecurringRouteHandlerContext,
} from '../../../../../../lib/recurringRouteContext'

const CANCEL_FEATURES = ['sales.orders.manage', 'sales.credit_memos.manage']

export const metadata = {
  POST: { requireAuth: true, requireFeatures: CANCEL_FEATURES },
}

export async function POST(req: Request, handlerContext: RecurringRouteHandlerContext) {
  try {
    const { container, em, order, scope } = await resolveRecurringOrderRoute(req, handlerContext, CANCEL_FEATURES)
    const input = recurringCancelPreviewSchema.parse(await readJsonSafe(req, {}))
    const preview = await previewRecurringCancellation({
      em,
      container,
      scope,
      orderId: order.id,
      effectiveOn: input.effectiveOn,
      settlement: input.settlement,
    })
    return NextResponse.json(preview)
  } catch (error) {
    return recurringRouteError(error, 'sales.recurring_cancel_preview_failed')
  }
}

const errorSchema = z.object({ error: z.string(), code: z.string().optional() })
const periodSchema = z.object({
  periodIndex: z.number(),
  periodStart: z.string(),
  periodEnd: z.string(),
  daysUsed: z.number(),
  daysInPeriod: z.number(),
  factor: z.string(),
})

export const cancelPreviewResponseSchema = z.object({
  effectiveOn: z.string(),
  settlement: z.enum(['prorate', 'credit_full', 'keep']),
  finalPeriod: periodSchema.nullable(),
  creditMemos: z.array(z.object({
    invoiceId: z.string(),
    invoiceNumber: z.string().nullable(),
    periodIndex: z.number(),
    factor: z.string(),
    total: z.object({ amount: z.string(), currencyCode: z.string() }),
  })),
  prorateNextInvoice: z.object({ periodIndex: z.number(), factor: z.string() }).nullable(),
  skipPeriods: z.array(z.number()),
  resultingStatus: z.enum(['cancelling', 'cancelled']),
  scheduleVersion: z.number(),
})

export const openApi: OpenApiRouteDoc = {
  tag: 'Sales',
  summary: 'Preview a recurring order cancellation',
  methods: {
    POST: {
      summary: 'Compute what cancelling would credit, prorate or skip, without writing anything',
      requestBody: { contentType: 'application/json', schema: recurringCancelPreviewSchema },
      responses: [
        { status: 200, description: 'Cancellation preview', schema: cancelPreviewResponseSchema },
        { status: 400, description: 'Invalid input', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Forbidden', schema: errorSchema },
        { status: 404, description: 'Order not found or not recurring', schema: errorSchema },
        { status: 409, description: 'Already cancelled, finished, or a later date than a pending cancellation', schema: errorSchema },
      ],
    },
  },
}
