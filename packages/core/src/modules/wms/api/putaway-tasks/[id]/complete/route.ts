import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { putawayTaskCompleteSchema } from '../../../../data/validators'
import { PUTAWAY_EXECUTION_FEATURES } from '../../../../lib/putaway'
import { executeWmsCustomPostRoute } from '../../../inventory/helpers'

export const metadata = {
  // Floor ACL is enforced via `requiredFeatureSets` (either `wms.manage_putaway`
  // or `wms.adjust_inventory`) before validation/lookup; the command enforces
  // that `wms.adjust_inventory`-only operators may complete only their own assigned tasks.
  POST: { requireAuth: true },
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
  const parsedParams = paramsResult.data
  const body = await readJsonSafe<Record<string, unknown>>(request, {})
  const scopedRequest = new Request(request.url, {
    method: 'POST',
    headers: request.headers,
    body: JSON.stringify({ ...body, id: parsedParams.id }),
  })
  return executeWmsCustomPostRoute({
    request: scopedRequest,
    routePath: `wms/putaway-tasks/${parsedParams.id}/complete`,
    inputSchema: putawayTaskCompleteSchema,
    stampAuthenticatedActor: true,
    commandId: 'wms.putaway-tasks.complete',
    requiredFeatureSets: PUTAWAY_EXECUTION_FEATURES,
    describeResource: (input) => ({
      resourceKind: 'wms.putawayTask',
      resourceId: input.id,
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
  summary: 'Complete putaway task',
  methods: {
    POST: {
      summary: 'Complete putaway task',
      description:
        'Confirms putaway quantity and target location, then moves stock staging→storage via an InventoryMovement of type putaway. Callers with `wms.manage_putaway` may complete any task in organization scope; callers with `wms.adjust_inventory` may complete only tasks assigned to themselves. Audit attribution uses the authenticated staff user or API key. The request still requires `performedBy` for compatibility.',
      requestBody: { contentType: 'application/json', schema: putawayTaskCompleteSchema },
      responses: [{ status: 200, description: 'Putaway completed', schema: successSchema }],
      errors: [
        { status: 400, description: 'Validation failed', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Forbidden', schema: errorSchema },
        { status: 409, description: 'Invalid putaway state or insufficient stock', schema: errorSchema },
        { status: 422, description: 'Invalid or inactive location', schema: errorSchema },
      ],
    },
  },
}
