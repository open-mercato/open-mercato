import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { pickTaskStartSchema } from '../../../../data/validators'
import { executeWmsCustomPostRoute } from '../../../inventory/helpers'

export const metadata = {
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
  const body = await readJsonSafe<Record<string, unknown>>(request, {})
  const scopedRequest = new Request(request.url, {
    method: 'POST',
    headers: request.headers,
    body: JSON.stringify({ ...body, id: paramsResult.data.id }),
  })
  return executeWmsCustomPostRoute({
    request: scopedRequest,
    routePath: `wms/pick-tasks/${paramsResult.data.id}/start`,
    inputSchema: pickTaskStartSchema,
    commandId: 'wms.pick-tasks.start',
    describeResource: (input) => ({
      resourceKind: 'wms.pickTask',
      resourceId: input.id,
    }),
    mapSuccess: () => ({ ok: true }),
  })
}

const successSchema = z.object({ ok: z.literal(true) })
const errorSchema = z.object({ error: z.string() })

export const openApi: OpenApiRouteDoc = {
  tag: 'WMS',
  summary: 'Start pick task',
  methods: {
    POST: {
      summary: 'Start pick task',
      description: 'Moves an open pick task to in_progress. Allowed for wms.manage_pick_waves, or for wms.execute_picks when the caller is the assignee.',
      responses: [{ status: 200, description: 'Pick task started', schema: successSchema }],
      errors: [
        { status: 400, description: 'Validation failed', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Forbidden', schema: errorSchema },
        { status: 404, description: 'Pick task not found', schema: errorSchema },
        { status: 409, description: 'Task is not open or not assigned to the caller', schema: errorSchema },
      ],
    },
  },
}
