import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { packingTaskCompleteSchema } from '../../../../data/validators'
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
    routePath: `wms/packing-tasks/${paramsResult.data.id}/complete`,
    inputSchema: packingTaskCompleteSchema,
    commandId: 'wms.packing-tasks.complete',
    describeResource: (input) => ({
      resourceKind: 'wms.packingTask',
      resourceId: input.id,
    }),
    mapSuccess: () => ({ ok: true, status: 'done' }),
  })
}

const successSchema = z.object({ ok: z.literal(true), status: z.literal('done') })
const errorSchema = z.object({ error: z.string() })

export const openApi: OpenApiRouteDoc = {
  tag: 'WMS',
  summary: 'Complete packing task',
  methods: {
    POST: {
      summary: 'Complete packing task',
      description: 'Sets every line quantity_packed equal to quantity_picked and marks the task done. Requires status in_progress and wms.manage_packing. Emits wms.packing.completed. Does not move stock and does not create a sales shipment. Complete is not undoable.',
      responses: [{ status: 200, description: 'Packing task completed', schema: successSchema }],
      errors: [
        { status: 400, description: 'Validation failed', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Forbidden', schema: errorSchema },
        { status: 404, description: 'Packing task not found', schema: errorSchema },
        { status: 409, description: 'Task is not in progress', schema: errorSchema },
        { status: 422, description: 'A packed quantity was sent', schema: errorSchema },
      ],
    },
  },
}
