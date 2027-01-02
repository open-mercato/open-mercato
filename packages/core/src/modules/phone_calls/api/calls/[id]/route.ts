import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { PhoneCallParticipant, PhoneCallTranscriptVersion, type PhoneCall } from '../../../data/entities'
import {
  buildCrudErrorResponse,
  callNotFoundResponse,
  findReadablePhoneCall,
  resolvePhoneCallReadScope,
} from '../../../lib/callReadScope'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['phone_calls.view'] },
}

const paramsSchema = z.object({ id: z.string().uuid() })

const isoOrNull = (value: Date | null | undefined): string | null => (value ? value.toISOString() : null)

function serializeCall(call: PhoneCall) {
  return {
    id: call.id,
    organizationId: call.organizationId,
    tenantId: call.tenantId,
    providerKey: call.providerKey,
    integrationId: call.integrationId ?? null,
    externalCallId: call.externalCallId,
    externalConversationId: call.externalConversationId ?? null,
    direction: call.direction,
    status: call.status,
    startedAt: isoOrNull(call.startedAt),
    answeredAt: isoOrNull(call.answeredAt),
    endedAt: isoOrNull(call.endedAt),
    durationSeconds: call.durationSeconds ?? null,
    hasRecording: Boolean(call.recordingUrl || call.recordingAttachmentId),
    ingestStatus: call.ingestStatus,
    lastIngestedAt: isoOrNull(call.lastIngestedAt),
    createdAt: isoOrNull(call.createdAt),
    updatedAt: isoOrNull(call.updatedAt),
  }
}

function serializeParticipant(participant: PhoneCallParticipant) {
  return {
    id: participant.id,
    role: participant.role,
    providerParticipantId: participant.providerParticipantId ?? null,
    displayName: participant.displayName ?? null,
    phoneNumber: participant.phoneNumber ?? null,
    email: participant.email ?? null,
  }
}

export async function GET(
  request: Request,
  context: { params?: Promise<Record<string, unknown>> | Record<string, unknown> },
) {
  const readScope = await resolvePhoneCallReadScope(request)
  if (readScope instanceof NextResponse) return readScope

  const parsedParams = paramsSchema.safeParse(await Promise.resolve(context?.params))
  if (!parsedParams.success) return callNotFoundResponse()

  try {
    const call = await findReadablePhoneCall(readScope, parsedParams.data.id)
    if (!call) return callNotFoundResponse()

    const decryptionScope = { tenantId: call.tenantId, organizationId: call.organizationId }
    const participants = await findWithDecryption(
      readScope.em,
      PhoneCallParticipant,
      { phoneCallId: call.id, tenantId: call.tenantId, organizationId: call.organizationId },
      { orderBy: { createdAt: 'ASC' } },
      decryptionScope,
    )

    const activeVersion = call.activeTranscriptVersionId
      ? await findOneWithDecryption(
        readScope.em,
        PhoneCallTranscriptVersion,
        {
          id: call.activeTranscriptVersionId,
          phoneCallId: call.id,
          tenantId: call.tenantId,
          organizationId: call.organizationId,
          deletedAt: null,
        },
        { fields: ['id', 'version', 'language', 'segmentCount', 'createdAt'] },
        decryptionScope,
      )
      : null

    return NextResponse.json({
      call: serializeCall(call),
      participants: participants.map(serializeParticipant),
      activeTranscript: activeVersion
        ? {
          versionId: activeVersion.id,
          version: activeVersion.version,
          language: activeVersion.language ?? null,
          segmentCount: activeVersion.segmentCount,
          createdAt: activeVersion.createdAt.toISOString(),
        }
        : null,
    })
  } catch (err) {
    if (isCrudHttpError(err)) {
      const { translate } = await resolveTranslations()
      return buildCrudErrorResponse(err, translate)
    }
    throw err
  }
}

const callDetailSchema = z.object({
  id: z.string().uuid(),
  organizationId: z.string().uuid(),
  tenantId: z.string().uuid(),
  providerKey: z.string(),
  integrationId: z.string().nullable(),
  externalCallId: z.string(),
  externalConversationId: z.string().nullable(),
  direction: z.string(),
  status: z.string(),
  startedAt: z.string().nullable(),
  answeredAt: z.string().nullable(),
  endedAt: z.string().nullable(),
  durationSeconds: z.number().nullable(),
  hasRecording: z.boolean(),
  ingestStatus: z.string(),
  lastIngestedAt: z.string().nullable(),
  createdAt: z.string().nullable(),
  updatedAt: z.string().nullable(),
})

const participantSchema = z.object({
  id: z.string().uuid(),
  role: z.string(),
  providerParticipantId: z.string().nullable(),
  displayName: z.string().nullable(),
  phoneNumber: z.string().nullable(),
  email: z.string().nullable(),
})

const activeTranscriptSchema = z.object({
  versionId: z.string().uuid(),
  version: z.number().int(),
  language: z.string().nullable(),
  segmentCount: z.number().int(),
  createdAt: z.string(),
})

const detailResponseSchema = z.object({
  call: callDetailSchema,
  participants: z.array(participantSchema),
  activeTranscript: activeTranscriptSchema.nullable(),
})

const errorSchema = z.object({ error: z.string(), code: z.string().optional() })

export const openApi: OpenApiRouteDoc = {
  tag: 'PhoneCalls',
  summary: 'Phone call detail',
  pathParams: paramsSchema,
  methods: {
    GET: {
      summary: 'Get a phone call',
      description:
        'Returns one phone call with its participants and a summary of the active transcript (no transcript content), scoped to the caller organization. The recording link and raw provider payload are not included.',
      responses: [{ status: 200, description: 'Phone call detail', schema: detailResponseSchema }],
      errors: [
        { status: 400, description: 'Organization scope required', schema: errorSchema },
        { status: 401, description: 'Authentication required', schema: errorSchema },
        { status: 403, description: 'Missing phone_calls.view or unauthorized organization scope', schema: errorSchema },
        { status: 404, description: 'Phone call not found in the caller organization', schema: errorSchema },
        { status: 422, description: 'Selected organization is no longer available', schema: errorSchema },
      ],
    },
  },
}
