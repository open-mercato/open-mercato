import { KMSServiceException } from '@aws-sdk/client-kms'
import { z } from 'zod'
import { EnterpriseKmsError } from '@open-mercato/enterprise/modules/encryption_keys/lib/index'

export const SENSITIVE_PATTERN = /\b\d{12}\b|arn:aws[-a-z]*:/i
const SENSITIVE_REDACT_PATTERN = /arn:aws[-a-z]*:[^\s'",;)}\]]+|\b\d{12}\b/gi

export const liveSmokeModeSchema = z.enum(['full', 'readonly-recovery', 'denied'])
export type LiveSmokeMode = z.infer<typeof liveSmokeModeSchema>

export const readonlyRecoveryFixtureSchema = z.object({
  wrappedBlobBase64: z.string().trim().min(1),
  kekRef: z.string().trim().min(1),
  expectedDekSha256: z.string().trim().regex(/^[0-9a-f]{64}$/i),
  logicalKeyId: z.string().trim().min(1),
  deploymentNamespace: z.string().trim().min(1),
})
export type ReadonlyRecoveryFixture = z.infer<typeof readonlyRecoveryFixtureSchema>

export function assertNoSensitiveLeak(text: string, label: string): void {
  if (SENSITIVE_PATTERN.test(text)) {
    throw new Error(`[live-smoke] Sensitive AWS identifier leaked in ${label}.`)
  }
}

export function assertAwsAccessDeniedError(
  error: unknown,
  expectedCode: 'wrap_failed' | 'unavailable',
  label: string,
): asserts error is EnterpriseKmsError {
  if (!(error instanceof EnterpriseKmsError)) {
    throw new Error(`[live-smoke] Expected EnterpriseKmsError for ${label}.`)
  }
  if (error.code !== expectedCode) {
    throw new Error(
      `[live-smoke] Expected EnterpriseKmsError(${expectedCode}) for ${label}, received ${error.code}.`,
    )
  }
  assertNoSensitiveLeak(error.message, label)
  const cause = (error as { cause?: unknown }).cause
  if (!(cause instanceof KMSServiceException) || cause.name !== 'AccessDeniedException') {
    const causeName =
      cause instanceof Error && cause.name
        ? cause.name.replace(SENSITIVE_REDACT_PATTERN, '<redacted>')
        : cause === null
          ? 'null'
          : typeof cause
    throw new Error(
      `[live-smoke] Expected AWS KMS AccessDeniedException cause for ${label}, received ${causeName}.`,
    )
  }
}

export function redactErrorSummary(error: unknown): string {
  if (error instanceof EnterpriseKmsError) {
    return `EnterpriseKmsError(${error.code}): ${error.message.replace(SENSITIVE_REDACT_PATTERN, '<redacted>')}`
  }
  const msg = error instanceof Error ? error.message : String(error)
  return msg.replace(SENSITIVE_REDACT_PATTERN, '<redacted>')
}

export function parseLiveSmokeMode(raw: string | undefined): LiveSmokeMode {
  const normalized = raw?.trim() || 'full'
  const parsed = liveSmokeModeSchema.safeParse(normalized)
  if (!parsed.success) {
    throw new Error(
      `Invalid OM_KMS_LIVE_MODE "${normalized}". Expected one of: full, readonly-recovery, denied.`,
    )
  }
  return parsed.data
}
