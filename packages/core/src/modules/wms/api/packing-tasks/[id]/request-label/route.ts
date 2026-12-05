import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { packingTaskRequestLabelSchema } from '../../../../data/validators'
import { executeWmsCustomPostRoute } from '../../../inventory/helpers'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['wms.print_labels'] },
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
    routePath: `wms/packing-tasks/${paramsResult.data.id}/request-label`,
    inputSchema: packingTaskRequestLabelSchema,
    commandId: 'wms.packing-tasks.request-label',
    describeResource: (input) => ({
      resourceKind: 'wms.packingTask',
      resourceId: input.id,
    }),
    mapSuccess: (result) => ({ ...(result as Record<string, unknown>) }),
  })
}

const successSchema = z.object({
  ok: z.literal(true),
  labelStatus: z.literal('requested'),
  labelRequestId: z.string().uuid(),
})
const errorSchema = z.object({ error: z.string() })

export const openApi: OpenApiRouteDoc = {
  tag: 'WMS',
  summary: 'Request packing label',
  methods: {
    POST: {
      summary: 'Request packing label',
      description: 'Stores a new label request id and emits wms.packing.label_requested when the shipping label toggle is on. Requires status done or shipped, a linked sales shipment, and wms.print_labels. A request that is already requested or printed replays the stored id and does not emit again. The toggle off returns 409 label_integration_disabled and leaves label status unchanged.',
      responses: [{ status: 200, description: 'Label requested', schema: successSchema }],
      errors: [
        { status: 400, description: 'Validation failed', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Forbidden', schema: errorSchema },
        { status: 404, description: 'Packing task not found', schema: errorSchema },
        { status: 409, description: 'Task is not packed, the shipment link is missing, or label emission is disabled', schema: errorSchema },
      ],
    },
  },
}
