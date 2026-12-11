import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { PhoneCallParticipant, PhoneCallTranscriptVersion, type PhoneCall } from '../../../data/entities'
import {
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

export async function GET(request: Request, context: { params?: Record<string, unknown> }) {
  const parsedParams = paramsSchema.safeParse(context.params)
  if (!parsedParams.success) return callNotFoundResponse()

  const readScope = await resolvePhoneCallReadScope(request)
  if (readScope instanceof NextResponse) return readScope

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

const errorSchema = z.object({ error: z.string() })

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
        { status: 401, description: 'Authentication required', schema: errorSchema },
        { status: 403, description: 'Missing phone_calls.view', schema: errorSchema },
        { status: 404, description: 'Phone call not found in the caller organization', schema: errorSchema },
      ],
    },
  },
}
