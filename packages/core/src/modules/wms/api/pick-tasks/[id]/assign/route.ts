import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { pickTaskAssignSchema } from '../../../../data/validators'
import { executeWmsCustomPostRoute } from '../../../inventory/helpers'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['wms.manage_pick_waves'] },
}

const paramsSchema = z.object({
  id: z.string().uuid(),
})

const bodySchema = pickTaskAssignSchema.omit({ id: true, tenantId: true, organizationId: true })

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
    routePath: `wms/pick-tasks/${paramsResult.data.id}/assign`,
    inputSchema: pickTaskAssignSchema,
    commandId: 'wms.pick-tasks.assign',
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
  summary: 'Assign pick task',
  methods: {
    POST: {
      summary: 'Assign pick task',
      description: 'Assigns an open pick task. Requires wms.manage_pick_waves.',
      requestBody: { contentType: 'application/json', schema: bodySchema },
      responses: [{ status: 200, description: 'Pick task assigned', schema: successSchema }],
      errors: [
        { status: 400, description: 'Validation failed', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Forbidden', schema: errorSchema },
        { status: 404, description: 'Pick task not found', schema: errorSchema },
        { status: 409, description: 'Task is not open', schema: errorSchema },
      ],
    },
  },
}
