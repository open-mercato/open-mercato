import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { buildQueryParams } from '@open-mercato/shared/lib/crud/query-params'
import { PhoneCallTranscriptVersion } from '../../../../data/entities'
import { transcriptQuerySchema, transcriptSegmentSchema } from '../../../../data/validators'
import {
  buildCrudErrorResponse,
  callNotFoundResponse,
  findReadablePhoneCall,
  resolvePhoneCallReadScope,
} from '../../../../lib/callReadScope'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['phone_calls.view', 'phone_calls.transcript.view'] },
}

const paramsSchema = z.object({ id: z.string().uuid() })

async function transcriptNotFoundResponse(): Promise<NextResponse> {
  const { translate } = await resolveTranslations()
  return NextResponse.json(
    { error: translate('phone_calls.errors.transcriptNotFound', 'Transcript not found') },
    { status: 404 },
  )
}

export async function GET(
  request: Request,
  context: { params?: Promise<Record<string, unknown>> | Record<string, unknown> },
) {
  const readScope = await resolvePhoneCallReadScope(request)
  if (readScope instanceof NextResponse) return readScope

  const parsedParams = paramsSchema.safeParse(await Promise.resolve(context?.params))
  if (!parsedParams.success) return callNotFoundResponse()
  const parsedQuery = transcriptQuerySchema.safeParse(buildQueryParams(new URL(request.url).searchParams))
  if (!parsedQuery.success) {
    const { translate } = await resolveTranslations()
    return NextResponse.json(
      { error: translate('phone_calls.errors.invalidTranscriptVersion', 'Invalid transcript version') },
      { status: 400 },
    )
  }

  try {
    const call = await findReadablePhoneCall(readScope, parsedParams.data.id)
    if (!call) return callNotFoundResponse()

    const scope = { tenantId: call.tenantId, organizationId: call.organizationId }
    const baseWhere = { phoneCallId: call.id, tenantId: call.tenantId, organizationId: call.organizationId, deletedAt: null }
    const versions = await findWithDecryption(
      readScope.em,
      PhoneCallTranscriptVersion,
      baseWhere,
      { fields: ['id', 'version', 'createdAt'], orderBy: { version: 'DESC' } },
      scope,
    )
    const requestedVersion = parsedQuery.data.version
    const target = requestedVersion
      ? versions.find((entry) => entry.version === requestedVersion)
      : versions.find((entry) => entry.id === call.activeTranscriptVersionId)
    if (!target) return transcriptNotFoundResponse()

    const transcript = await findOneWithDecryption(
      readScope.em.fork(),
      PhoneCallTranscriptVersion,
      { ...baseWhere, id: target.id },
      undefined,
      scope,
    )
    if (!transcript) return transcriptNotFoundResponse()

    return NextResponse.json({
      phoneCallId: call.id,
      versionId: transcript.id,
      version: transcript.version,
      isActive: transcript.id === call.activeTranscriptVersionId,
      providerKey: transcript.providerKey,
      language: transcript.language ?? null,
      segmentCount: transcript.segmentCount,
      segments: Array.isArray(transcript.segments) ? transcript.segments : [],
      text: transcript.text,
      createdAt: transcript.createdAt.toISOString(),
      versions: versions.map((entry) => ({
        versionId: entry.id,
        version: entry.version,
        createdAt: entry.createdAt.toISOString(),
        isActive: entry.id === call.activeTranscriptVersionId,
      })),
    })
  } catch (err) {
    if (isCrudHttpError(err)) {
      const { translate } = await resolveTranslations()
      return buildCrudErrorResponse(err, translate)
    }
    throw err
  }
}

const versionSummarySchema = z.object({
  versionId: z.string().uuid(),
  version: z.number().int(),
  createdAt: z.string(),
  isActive: z.boolean(),
})

const transcriptResponseSchema = z.object({
  phoneCallId: z.string().uuid(),
  versionId: z.string().uuid(),
  version: z.number().int(),
  isActive: z.boolean(),
  providerKey: z.string(),
  language: z.string().nullable(),
  segmentCount: z.number().int(),
  segments: z.array(transcriptSegmentSchema),
  text: z.string(),
  createdAt: z.string(),
  versions: z.array(versionSummarySchema),
})

const errorSchema = z.object({ error: z.string(), code: z.string().optional() })

export const openApi: OpenApiRouteDoc = {
  tag: 'PhoneCalls',
  summary: 'Phone call transcript',
  pathParams: paramsSchema,
  methods: {
    GET: {
      summary: 'Get a phone call transcript',
      description:
        'Returns the active transcript version of a call, or the version named by `?version=`, with the list of available versions. Requires phone_calls.transcript.view.',
      query: transcriptQuerySchema,
      responses: [{ status: 200, description: 'Transcript version', schema: transcriptResponseSchema }],
      errors: [
        { status: 400, description: 'Invalid version parameter or organization scope required', schema: errorSchema },
        { status: 401, description: 'Authentication required', schema: errorSchema },
        { status: 403, description: 'Missing phone_calls.view or phone_calls.transcript.view, or unauthorized organization scope', schema: errorSchema },
        { status: 404, description: 'Call or transcript version not found in the caller organization', schema: errorSchema },
        { status: 422, description: 'Selected organization is no longer available', schema: errorSchema },
      ],
    },
  },
}
