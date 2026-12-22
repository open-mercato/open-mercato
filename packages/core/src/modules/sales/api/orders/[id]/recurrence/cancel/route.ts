import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import type { CommandBus } from '@open-mercato/shared/lib/commands'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { recurringCancelRequestSchema, type RecurringOrderCancelInput } from '../../../../../data/validators'
import type { RecurringOrderCancelResult } from '../../../../../commands/recurrence'
import {
  recurringRouteError,
  resolveRecurringOrderRoute,
  type RecurringRouteHandlerContext,
} from '../../../../../lib/recurringRouteContext'

const CANCEL_FEATURES = ['sales.orders.manage', 'sales.credit_memos.manage']

export const metadata = {
  POST: { requireAuth: true, requireFeatures: CANCEL_FEATURES },
}

export async function POST(req: Request, handlerContext: RecurringRouteHandlerContext) {
  try {
    const { container, ctx, auth, order, scope } = await resolveRecurringOrderRoute(req, handlerContext, CANCEL_FEATURES)
    const input = recurringCancelRequestSchema.parse(await readJsonSafe(req, {}))
    const guardResult = await runRouteMutationGuards({
      container,
      req,
      auth: { ...scope, userId: auth.sub },
      input: { resourceKind: 'sales.order', resourceId: order.id, operation: 'update', mutationPayload: input },
    })
    if (!guardResult.ok) return guardResult.response
    const guardedInput = recurringCancelRequestSchema.parse({ ...input, ...(guardResult.modifiedPayload ?? {}) })
    const commandBus = container.resolve('commandBus') as CommandBus
    const { result } = await commandBus.execute<RecurringOrderCancelInput, RecurringOrderCancelResult>('sales.orders.recurrence.cancel', {
      input: { ...guardedInput, orderId: order.id, ...scope },
      ctx,
    })
    await guardResult.runAfterSuccess()
    return NextResponse.json({
      status: result.status,
      cancelEffectiveOn: result.cancelEffectiveOn,
      settlement: result.settlement,
      creditMemoIds: result.creditMemoIds,
      scheduleVersion: result.scheduleVersion,
    })
  } catch (error) {
    return recurringRouteError(error, 'sales.recurring_cancel_failed')
  }
}

const errorSchema = z.object({ error: z.string(), code: z.string().optional() })

export const openApi: OpenApiRouteDoc = {
  tag: 'Sales',
  summary: 'Cancel a recurring order',
  methods: {
    POST: {
      summary: 'Cancel a recurring order from an effective date (the first day no longer served) and settle the partly served period',
      requestBody: { contentType: 'application/json', schema: recurringCancelRequestSchema },
      responses: [
        {
          status: 200,
          description: 'Cancellation recorded (or the stored result for a repeated idempotency key)',
          schema: z.object({
            status: z.enum(['cancelling', 'cancelled']),
            cancelEffectiveOn: z.string(),
            settlement: z.enum(['prorate', 'credit_full', 'keep']),
            creditMemoIds: z.array(z.string()),
            scheduleVersion: z.number(),
          }),
        },
        { status: 400, description: 'Invalid input', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Missing sales.orders.manage or sales.credit_memos.manage', schema: errorSchema },
        { status: 404, description: 'Order not found or not recurring', schema: errorSchema },
        {
          status: 409,
          description: 'recurring_order_stale (schedule version changed), recurring_order_cancel_later (a cancellation is pending from an earlier date), recurring_order_already_cancelled, or recurring_order_finished',
          schema: errorSchema,
        },
      ],
    },
  },
}
