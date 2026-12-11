import { z } from 'zod'

const uuid = () => z.string().uuid()

export const scopedSchema = z.object({
  organizationId: uuid(),
  tenantId: uuid(),
})

export const phoneCallDirectionSchema = z.enum([
  'inbound',
  'outbound',
  'internal',
  'web',
  'unknown',
])

export const phoneCallStatusSchema = z.enum([
  'new',
  'ringing',
  'answered',
  'missed',
  'failed',
  'completed',
  'unknown',
])

export const phoneCallParticipantRoleSchema = z.enum([
  'caller',
  'callee',
  'agent',
  'unknown',
])

export const ingestParticipantSchema = z.object({
  role: phoneCallParticipantRoleSchema,
  providerParticipantId: z.string().nullish(),
  phoneNumber: z.string().nullish(),
  displayName: z.string().nullish(),
  email: z.string().nullish(),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export const ingestRecordingSchema = z.object({
  url: z.string().nullish(),
  providerRecordingId: z.string().nullish(),
  mimeType: z.string().nullish(),
  durationSeconds: z.number().int().nullish(),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export const ingestPhoneCallSchema = scopedSchema.extend({
  providerKey: z.string().min(1),
  integrationId: z.string().nullish(),
  externalCallId: z.string().min(1),
  externalConversationId: z.string().nullish(),
  direction: phoneCallDirectionSchema,
  status: phoneCallStatusSchema,
  participants: z.array(ingestParticipantSchema).default([]),
  recording: ingestRecordingSchema.nullish(),
  startedAt: z.coerce.date().nullish(),
  answeredAt: z.coerce.date().nullish(),
  endedAt: z.coerce.date().nullish(),
  durationSeconds: z.number().int().nullish(),
  providerFacts: z.record(z.string(), z.unknown()).optional(),
  rawPayload: z.record(z.string(), z.unknown()),
})

export type IngestPhoneCallInput = z.infer<typeof ingestPhoneCallSchema>
export type IngestParticipantInput = z.infer<typeof ingestParticipantSchema>

export const TRANSCRIPT_MAX_SEGMENTS = 5000
export const TRANSCRIPT_MAX_SEGMENT_TEXT = 10000

export const transcriptSegmentSchema = z.object({
  role: phoneCallParticipantRoleSchema,
  speaker: z.string().max(200).nullish(),
  startSec: z.number().finite().min(0),
  endSec: z.number().finite().min(0).nullish(),
  text: z.string().max(TRANSCRIPT_MAX_SEGMENT_TEXT),
})

export const recordTranscriptSchema = scopedSchema.extend({
  phoneCallId: uuid(),
  providerKey: z.string().min(1).max(100),
  segments: z.array(transcriptSegmentSchema).min(1).max(TRANSCRIPT_MAX_SEGMENTS),
  text: z.string().nullish(),
  language: z.string().min(2).max(35).nullish(),
  metadata: z.record(z.string(), z.unknown()).nullish(),
})

export const eraseTranscriptsSchema = scopedSchema.extend({
  phoneCallId: uuid(),
})

export const transcriptQuerySchema = z.object({
  version: z.coerce.number().int().min(1).optional(),
})

export type TranscriptSegmentInput = z.infer<typeof transcriptSegmentSchema>
export type RecordTranscriptInput = z.infer<typeof recordTranscriptSchema>
export type EraseTranscriptsInput = z.infer<typeof eraseTranscriptsSchema>
