import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { salesOrderWarehouseAssignSchema } from '@open-mercato/core/modules/wms/data/validators'
import { executeWmsCustomPostRoute } from '@open-mercato/core/modules/wms/api/inventory/helpers'
import { assertCommandFeatures } from '@open-mercato/core/modules/wms/commands/featureGuard'
import {
  buildWmsSalesCrudErrorResponse,
  extractValidBodyOrganizationId,
  parseOptionalBodyOrganizationId,
  readJsonObjectBody,
} from '../../../lib/authorizedOrgScope'
import { resolveAuthorizedWmsSalesContext } from '../authorizedContext'

const logger = createLogger('wms')

export const metadata = {
  path: '/wms/sales-orders/assign-warehouse',
  POST: { requireAuth: true, requireFeatures: ['wms.manage_reservations'] },
}

export async function POST(request: Request) {
  try {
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
        tenantId: resolved.scope.tenantId,
        organizationId: resolved.scope.organizationId,
      }),
    })
    return executeWmsCustomPostRoute({
      request: scopedRequest,
      routePath: 'wms/sales-orders/assign-warehouse',
      inputSchema: salesOrderWarehouseAssignSchema,
      commandId: 'wms.sales-order.assign-warehouse',
      requiredFeatureSets: [['wms.manage_reservations']],
      resolvedContext: {
        container: resolved.container,
        auth: resolved.auth,
        ctx: resolved.ctx,
        featureCheckDone: true,
      },
      describeResource: (input) => ({
        resourceKind: 'wms.sales_order_warehouse_assignment',
        resourceId: input.salesOrderId,
      }),
      mapSuccess: (result: { assignmentId: string; warehouseId: string }) => ({
        ok: true,
        assignmentId: result.assignmentId,
        warehouseId: result.warehouseId,
      }),
    })
  } catch (error) {
    if (isCrudHttpError(error)) {
      return buildWmsSalesCrudErrorResponse(error)
    }
    logger.error('POST assign-warehouse failed', { err: error })
    getTelemetryRuntime()?.reportError(error, { module: 'wms_sales', code: 'wms_sales.assign_warehouse_failed' })
    const { translate } = await resolveTranslations()
    return NextResponse.json({ error: translate('wms.errors.internalServerError', 'Internal server error') }, { status: 500 })
  }
}

const successSchema = z.object({
  ok: z.literal(true),
  assignmentId: z.string().uuid(),
  warehouseId: z.string().uuid(),
})

const errorSchema = z.object({ error: z.string() })

export const openApi: OpenApiRouteDoc = {
  tag: 'WMS',
  summary: 'Assign warehouse to sales order',
  methods: {
    POST: {
      summary: 'Assign warehouse to sales order',
      description:
        'Explicitly assigns a warehouse to a sales order. When set, the enricher returns this warehouse and the reservation automation prefers it.',
      requestBody: { contentType: 'application/json', schema: salesOrderWarehouseAssignSchema },
      responses: [
        { status: 201, description: 'Warehouse assigned', schema: successSchema },
        { status: 200, description: 'Warehouse assignment updated', schema: successSchema },
      ],
      errors: [
        { status: 400, description: 'Validation failed or organization scope required', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Organization scope denied', schema: errorSchema },
        { status: 404, description: 'Sales order or warehouse not found', schema: errorSchema },
        { status: 422, description: 'Warehouse is inactive or organization selection invalid', schema: errorSchema },
        {
          status: 503,
          description: 'Sales order scope verification is unavailable',
          schema: errorSchema.extend({ code: z.literal('sales_order_scope_verification_unavailable') }),
        },
      ],
    },
  },
}
