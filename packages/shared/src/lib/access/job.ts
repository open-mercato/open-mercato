import { z } from 'zod'
import type { AccessSubject } from './types'

export const ACCESS_SUBJECT_PAYLOAD_KEY = 'accessSubject' as const

const nonEmpty = z.string().trim().min(1)

const principalSubjectSchema = z.object({
  kind: z.literal('principal'),
  userId: nonEmpty,
  tenantId: nonEmpty,
  apiKeyId: nonEmpty.nullable().optional(),
  requiredFeatures: z.array(nonEmpty),
  effectiveOrganizationId: nonEmpty.nullable(),
})

const systemSubjectSchema = z.object({
  kind: z.literal('system'),
  tenantId: nonEmpty.nullable(),
  reason: nonEmpty,
})

export const accessSubjectSchema = z.discriminatedUnion('kind', [principalSubjectSchema, systemSubjectSchema])

export type AccessSubjectJobPayload<Payload extends object> = Payload & { accessSubject?: AccessSubject }

export function withAccessSubject<Payload extends object>(
  payload: Payload,
  subject: AccessSubject | null | undefined,
): AccessSubjectJobPayload<Payload> {
  if (!subject) {
    const stripped: AccessSubjectJobPayload<Payload> = { ...payload }
    delete stripped[ACCESS_SUBJECT_PAYLOAD_KEY]
    return stripped
  }
  return { ...payload, [ACCESS_SUBJECT_PAYLOAD_KEY]: subject }
}

export function readAccessSubject(payload: unknown): AccessSubject | null {
  if (!payload || typeof payload !== 'object') return null
  const candidate = (payload as Record<string, unknown>)[ACCESS_SUBJECT_PAYLOAD_KEY]
  if (candidate === undefined || candidate === null) return null
  const parsed = accessSubjectSchema.safeParse(candidate)
  return parsed.success ? parsed.data : null
}
