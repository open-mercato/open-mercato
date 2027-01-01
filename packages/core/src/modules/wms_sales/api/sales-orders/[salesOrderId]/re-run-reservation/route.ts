import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { executeWmsCustomPostRoute } from '@open-mercato/core/modules/wms/api/inventory/helpers'
import { assertCommandFeatures } from '@open-mercato/core/modules/wms/commands/featureGuard'
import { reRunReservationInputSchema } from '@open-mercato/core/modules/wms/commands/sales-order-assignment'
import {
  buildWmsSalesCrudErrorResponse,
  extractValidBodyOrganizationId,
  parseOptionalBodyOrganizationId,
  readJsonObjectBody,
} from '../../../../lib/authorizedOrgScope'
import { resolveAuthorizedWmsSalesContext } from '../../authorizedContext'

const logger = createLogger('wms')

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
  try {
    const parsedParams = paramsResult.data
    const body = readJsonObjectBody(await readJsonSafe<unknown>(request, {}))
    const requestedOrganizationId = extractValidBodyOrganizationId(body)
    const resolved = await resolveAuthorizedWmsSalesContext({
      request,
      requestedOrganizationId,
    })
    const parsedBodyOrgId = parseOptionalBodyOrganizationId(body)
    if (!parsedBodyOrgId.success) {
      const { translate } = await resolveTranslations()
      return NextResponse.json(
        {
          error: translate('wms.errors.validationFailed', 'Validation failed'),
          details: parsedBodyOrgId.error.issues.map((issue) => ({ ...issue, path: ['organizationId'] })),
        },
        { status: 400 },
      )
    }
    await assertCommandFeatures(resolved.ctx, [['wms.manage_reservations']], resolved.scope)

    const scopedRequest = new Request(request.url, {
      method: 'POST',
      headers: request.headers,
      body: JSON.stringify({
        ...body,
        salesOrderId: parsedParams.salesOrderId,
        tenantId: resolved.scope.tenantId,
        organizationId: resolved.scope.organizationId,
      }),
    })
    return executeWmsCustomPostRoute({
      request: scopedRequest,
      routePath: `wms/sales-orders/${parsedParams.salesOrderId}/re-run-reservation`,
      inputSchema: reRunReservationInputSchema,
      commandId: 'wms.sales-order.re-run-reservation',
      requiredFeatureSets: [['wms.manage_reservations']],
      resolvedContext: {
        container: resolved.container,
        auth: resolved.auth,
        ctx: resolved.ctx,
        featureCheckDone: true,
      },
      describeResource: (input) => ({
        resourceKind: 'wms.sales_order_reservation',
        resourceId: input.salesOrderId,
      }),
      mapSuccess: (result: z.infer<typeof successSchema>) => ({ ok: true, status: result.status, unitMismatch: result.unitMismatch }),
    })
  } catch (error) {
    if (isCrudHttpError(error)) {
      return buildWmsSalesCrudErrorResponse(error)
    }
    logger.error('POST re-run-reservation failed', { err: error })
    getTelemetryRuntime()?.reportError(error, { module: 'wms_sales', code: 'wms_sales.re_run_reservation_failed' })
    const { translate } = await resolveTranslations()
    return NextResponse.json({ error: translate('wms.errors.internalServerError', 'Internal server error') }, { status: 500 })
  }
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
        { status: 400, description: 'Validation failed or organization scope required', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Organization scope denied', schema: errorSchema },
        { status: 404, description: 'Order not found', schema: errorSchema },
        { status: 409, description: 'The order is cancelled, fulfilled or otherwise ineligible for a reservation retry', schema: errorSchema },
        { status: 422, description: 'Organization selection invalid', schema: errorSchema },
        { status: 503, description: 'The reservation lock was busy. Retry the request.', schema: errorSchema },
      ],
    },
  },
}
