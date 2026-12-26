import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { putawayTaskAssignSchema } from '../../../../data/validators'
import { executeWmsCustomPostRoute } from '../../../inventory/helpers'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['wms.manage_putaway'] },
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
    routePath: `wms/putaway-tasks/${parsedParams.id}/assign`,
    inputSchema: putawayTaskAssignSchema,
    commandId: 'wms.putaway-tasks.assign',
    requiredFeatureSets: [['wms.manage_putaway']],
    describeResource: (input) => ({
      resourceKind: 'wms.putawayTask',
      resourceId: input.id,
    }),
    mapSuccess: () => ({ ok: true }),
  })
}

const successSchema = z.object({ ok: z.literal(true) })
const errorSchema = z.object({ error: z.string() })

export const openApi: OpenApiRouteDoc = {
  tag: 'WMS',
  summary: 'Assign putaway task',
  methods: {
    POST: {
      summary: 'Assign putaway task',
      description: 'Assigns a putaway task to a user.',
      requestBody: { contentType: 'application/json', schema: putawayTaskAssignSchema },
      responses: [{ status: 200, description: 'Putaway task assigned', schema: successSchema }],
      errors: [
        { status: 400, description: 'Validation failed, or the assignee is not a user of this tenant (putaway_assignee_not_found)', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Forbidden', schema: errorSchema },
        { status: 409, description: 'Invalid putaway state', schema: errorSchema },
      ],
    },
  },
}
