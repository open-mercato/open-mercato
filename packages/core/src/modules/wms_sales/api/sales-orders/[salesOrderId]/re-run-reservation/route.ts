import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { executeWmsCustomPostRoute } from '@open-mercato/core/modules/wms/api/inventory/helpers'
import { reRunReservationInputSchema } from '@open-mercato/core/modules/wms/commands/sales-order-assignment'

export const metadata = {
  path: '/wms/sales-orders/[salesOrderId]/re-run-reservation',
  POST: { requireAuth: true, requireFeatures: ['wms.manage_reservations'] },
}

const paramsSchema = z.object({
  salesOrderId: z.string().uuid(),
})

export async function POST(
  request: Request,
  routeContext: { params: { salesOrderId: string } },
) {
  const paramsResult = paramsSchema.safeParse(routeContext.params)
  if (!paramsResult.success) {
    const { translate } = await resolveTranslations()
    return NextResponse.json(
      { error: translate('wms.errors.validationFailed', 'Validation failed'), details: paramsResult.error.issues },
      { status: 400 },
    )
  }
  const parsedParams = paramsResult.data
  const body = await readJsonSafe<Record<string, unknown>>(request, {})
  const scopedRequest = new Request(request.url, {
    method: 'POST',
    headers: request.headers,
    body: JSON.stringify({ ...body, salesOrderId: parsedParams.salesOrderId }),
  })
  return executeWmsCustomPostRoute({
    request: scopedRequest,
    routePath: `wms/sales-orders/${parsedParams.salesOrderId}/re-run-reservation`,
    inputSchema: reRunReservationInputSchema,
    commandId: 'wms.sales-order.re-run-reservation',
    describeResource: (input) => ({
      resourceKind: 'wms.sales_order_reservation',
      resourceId: input.salesOrderId,
    }),
    mapSuccess: (result: z.infer<typeof successSchema>) => ({ ok: true, status: result.status, unitMismatch: result.unitMismatch }),
  })
}

const successSchema = z.object({
  ok: z.literal(true),
  status: z.enum(['unreserved', 'partially_reserved', 'fully_reserved']).optional(),
  unitMismatch: z.boolean().optional(),
})
const errorSchema = z.object({ error: z.string() })

export const openApi: OpenApiRouteDoc = {
  tag: 'WMS',
  summary: 'Re-run reservation for sales order',
  methods: {
    POST: {
      summary: 'Re-run reservation for sales order',
      description:
        'Checks current coverage. Only confirmed orders and orders with holds released by the order lifecycle can receive new reservations.',
      responses: [{ status: 200, description: 'Reservation coverage checked', schema: successSchema }],
      errors: [
        { status: 400, description: 'Validation failed', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 404, description: 'Order not found', schema: errorSchema },
        { status: 409, description: 'The order is cancelled, fulfilled or otherwise ineligible for a reservation retry', schema: errorSchema },
        { status: 503, description: 'The reservation lock was busy. Retry the request.', schema: errorSchema },
      ],
    },
  },
}
