import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { inventoryReceiveSchema, inventoryReceiveWriteSchema } from '../../../data/validators'
import { executeWmsCustomPostRoute } from '../helpers'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['wms.receive_inventory'] },
}

export async function POST(request: Request) {
  return executeWmsCustomPostRoute({
    request,
    routePath: 'wms/inventory/receive',
    inputSchema: inventoryReceiveWriteSchema,
    stampAuthenticatedActor: true,
    commandId: 'wms.inventory.receive',
    requiredFeatureSets: [['wms.receive_inventory']],
    describeResource: (input) => ({
      resourceKind: 'wms.inventory',
      resourceId: `${input.warehouseId}:${input.locationId}:${input.catalogVariantId}`,
    }),
    mapSuccess: (result: { movementId: string }) => ({
      ok: true,
      movementId: result.movementId,
    }),
  })
}

const successSchema = z.object({
  ok: z.literal(true),
  movementId: z.string().uuid(),
})
const errorSchema = z.object({ error: z.string() })

export const openApi: OpenApiRouteDoc = {
  tag: 'WMS',
  summary: 'Receive inventory',
  methods: {
    POST: {
      summary: 'Receive inventory',
      description:
        'Records inbound inventory receipt and appends a receipt movement ledger row. When `organizationId` is present it must be in the caller organization scope; otherwise the session-selected organization is used. Audit attribution uses the authenticated staff user or API key. The request still requires `performedBy` for compatibility.',
      requestBody: { contentType: 'application/json', schema: inventoryReceiveSchema },
      responses: [{ status: 200, description: 'Inventory received', schema: successSchema }],
      errors: [
        { status: 400, description: 'Validation failed', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 422, description: 'Invalid or inactive location, deactivated warehouse (inactive_warehouse), invalid lot, or invalid catalog variant for a new balance', schema: errorSchema },
      ],
    },
  },
}
