import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { asnReceiveLineSchema } from '../../../../data/validators'
import { executeWmsCustomPostRoute } from '../../../inventory/helpers'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['wms.receive_inventory'] },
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
    body: JSON.stringify({ ...body, asnId: parsedParams.id }),
  })
  return executeWmsCustomPostRoute({
    request: scopedRequest,
    routePath: `wms/asns/${parsedParams.id}/receive`,
    inputSchema: asnReceiveLineSchema,
    stampAuthenticatedActor: true,
    commandId: 'wms.asns.receive-line',
    requiredFeatureSets: [['wms.receive_inventory']],
    describeResource: (input) => ({
      resourceKind: 'wms.asn',
      resourceId: input.asnId,
    }),
    mapSuccess: (result: {
      movementIds: string[]
      putawayTaskIds: string[]
      receivedQty?: number
      appliedQty?: number
      attemptReplayed?: boolean
      asnUpdatedAt?: string
    }) => ({
      ok: true,
      movementIds: result.movementIds,
      putawayTaskIds: result.putawayTaskIds,
      receivedQty: result.receivedQty,
      appliedQty: result.appliedQty,
      attemptReplayed: result.attemptReplayed,
      asnUpdatedAt: result.asnUpdatedAt,
    }),
  })
}

const successSchema = z.object({
  ok: z.literal(true),
  movementIds: z.array(z.string().uuid()),
  putawayTaskIds: z.array(z.string().uuid()),
  receivedQty: z.number().optional(),
  appliedQty: z.number().nonnegative().optional(),
  attemptReplayed: z.boolean().optional(),
  asnUpdatedAt: z.string().datetime().optional(),
})
const errorSchema = z.object({ error: z.string() })

export const openApi: OpenApiRouteDoc = {
  tag: 'WMS',
  summary: 'Receive ASN line',
  methods: {
    POST: {
      summary: 'Receive ASN line',
      description:
        'Receives a line against an ASN with QC outcome. Both outcomes require absolute targetReceivedQty, and a QC-failed receipt requires a non-blank rejectionReason. An optional idempotencyKey identifies the client attempt; attemptReplayed confirms that the same attempt already committed. Audit attribution uses the authenticated staff user or API key. The request still requires `performedBy` for compatibility.',
      requestBody: { contentType: 'application/json', schema: asnReceiveLineSchema },
      responses: [{ status: 200, description: 'ASN line received', schema: successSchema }],
      errors: [
        { status: 400, description: 'Validation failed', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 409, description: 'Invalid receipt state', schema: errorSchema },
        { status: 422, description: 'Tracking or QC transition invalid', schema: errorSchema },
      ],
    },
  },
}
