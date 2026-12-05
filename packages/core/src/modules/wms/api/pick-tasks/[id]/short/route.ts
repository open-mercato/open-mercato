import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { pickTaskShortSchema } from '../../../../data/validators'
import { executeWmsCustomPostRoute } from '../../../inventory/helpers'

export const metadata = {
  POST: { requireAuth: true },
}

const paramsSchema = z.object({
  id: z.string().uuid(),
})

const bodySchema = pickTaskShortSchema.omit({ id: true, tenantId: true, organizationId: true })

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
    routePath: `wms/pick-tasks/${paramsResult.data.id}/short`,
    inputSchema: pickTaskShortSchema,
    commandId: 'wms.pick-tasks.short',
    describeResource: (input) => ({
      resourceKind: 'wms.pickTask',
      resourceId: input.id,
    }),
    mapSuccess: (result: { status: 'short'; shortQuantity: string; movementId: string | null }) => ({
      ok: true,
      status: result.status,
      shortQuantity: result.shortQuantity,
      movementId: result.movementId,
    }),
  })
}

const successSchema = z.object({
  ok: z.literal(true),
  status: z.literal('short'),
  shortQuantity: z.string(),
  movementId: z.string().uuid().nullable(),
})
const errorSchema = z.object({ error: z.string() })

export const openApi: OpenApiRouteDoc = {
  tag: 'WMS',
  summary: 'Short pick task',
  methods: {
    POST: {
      summary: 'Short pick task',
      description: 'Relocates the picked quantity onto the pack location. The remainder returns to reserved unless the reservation is order-cancelled, in which case that remainder is released. Optional locationCode and lotNumber must match the task source. A picked quantity of 0 writes no movement. A repeat of the same attempt and quantity returns the original movement id. Allowed for wms.manage_pick_waves, or for wms.execute_picks when the caller is the assignee.',
      requestBody: { contentType: 'application/json', schema: bodySchema },
      responses: [{ status: 200, description: 'Pick shorted', schema: successSchema }],
      errors: [
        { status: 400, description: 'Validation failed', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Forbidden', schema: errorSchema },
        { status: 404, description: 'Pick task not found', schema: errorSchema },
        { status: 409, description: 'Pack location missing, stock short, or task not actionable', schema: errorSchema },
        { status: 422, description: 'Short quantity is outside the open range below the request', schema: errorSchema },
      ],
    },
  },
}
