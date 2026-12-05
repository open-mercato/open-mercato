import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { pickWaveReleaseSchema } from '../../../../data/validators'
import { executeWmsCustomPostRoute } from '../../../inventory/helpers'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['wms.manage_pick_waves'] },
}

const paramsSchema = z.object({
  id: z.string().uuid(),
})

const bodySchema = pickWaveReleaseSchema.omit({ id: true, tenantId: true, organizationId: true })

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
    routePath: `wms/pick-waves/${paramsResult.data.id}/release`,
    inputSchema: pickWaveReleaseSchema,
    commandId: 'wms.pick-waves.release',
    describeResource: (input) => ({
      resourceKind: 'wms.pickWave',
      resourceId: input.id,
    }),
    mapSuccess: (result: { pickTaskIds: string[] }) => ({
      ok: true,
      pickTaskIds: result.pickTaskIds,
    }),
  })
}

const successSchema = z.object({
  ok: z.literal(true),
  pickTaskIds: z.array(z.string().uuid()),
})
const errorSchema = z.object({
  error: z.string(),
  orderIds: z.array(z.string().uuid()).optional(),
})

export const openApi: OpenApiRouteDoc = {
  tag: 'WMS',
  summary: 'Release pick wave',
  methods: {
    POST: {
      summary: 'Release pick wave',
      description: 'Allocates reserved order buckets and creates one open pick task per bucket. Replays the original task ids when the same idempotency key is sent again.',
      requestBody: { contentType: 'application/json', schema: bodySchema },
      responses: [{ status: 200, description: 'Pick wave released', schema: successSchema }],
      errors: [
        { status: 400, description: 'Validation failed', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Forbidden', schema: errorSchema },
        { status: 404, description: 'Pick wave not found', schema: errorSchema },
        { status: 409, description: 'Wave already released or pack location missing', schema: errorSchema },
        { status: 422, description: 'An order has no reserved bucket', schema: errorSchema },
      ],
    },
  },
}
