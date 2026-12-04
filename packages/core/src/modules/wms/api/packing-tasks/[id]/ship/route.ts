import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { packingTaskShipSchema } from '../../../../data/validators'
import { executeWmsCustomPostRoute } from '../../../inventory/helpers'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['wms.manage_packing'] },
}

const paramsSchema = z.object({
  id: z.string().uuid(),
})

export async function POST(request: Request, routeContext: { params: { id: string } }) {
  const paramsResult = paramsSchema.safeParse(routeContext.params)
  if (!paramsResult.success) {
    const { translate } = await resolveTranslations()
    return NextResponse.json(
      { error: translate('wms.errors.validationFailed', 'Validation failed'), details: paramsResult.error.issues },
      { status: 400 },
    )
  }
  const body = await readJsonSafe<Record<string, unknown>>(request, {})
  const scopedRequest = new Request(request.url, {
    method: 'POST',
    headers: request.headers,
    body: JSON.stringify({ ...body, id: paramsResult.data.id }),
  })
  return executeWmsCustomPostRoute({
    request: scopedRequest,
    routePath: `wms/packing-tasks/${paramsResult.data.id}/ship`,
    inputSchema: packingTaskShipSchema,
    commandId: 'wms.packing-tasks.ship',
    describeResource: (input) => ({
      resourceKind: 'wms.packingTask',
      resourceId: input.id,
    }),
    mapSuccess: (result) => ({ ...(result as Record<string, unknown>) }),
  })
}

const successSchema = z.object({
  ok: z.literal(true),
  status: z.literal('shipped'),
  movementIds: z.array(z.string().uuid()),
})
const errorSchema = z.object({ error: z.string() })

export const openApi: OpenApiRouteDoc = {
  tag: 'WMS',
  summary: 'Ship packing task',
  methods: {
    POST: {
      summary: 'Ship packing task',
      description: 'Writes one ship movement per packed line, decrements pack-location on-hand and allocated quantity, and fulfills the reservation when its quantity reaches zero. Requires status done, a linked sales shipment, and wms.manage_packing. Emits wms.packing.shipped. Label status is ignored. A missing shipment link returns 409 shipment_link_missing and leaves balances unchanged.',
      responses: [{ status: 200, description: 'Packing task shipped', schema: successSchema }],
      errors: [
        { status: 400, description: 'Validation failed', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Forbidden', schema: errorSchema },
        { status: 404, description: 'Packing task not found', schema: errorSchema },
        { status: 409, description: 'Task is not done, the shipment link is missing, the pack location is missing, or stock is insufficient', schema: errorSchema },
      ],
    },
  },
}
