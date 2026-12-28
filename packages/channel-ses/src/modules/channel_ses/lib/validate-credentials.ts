import type { ValidateCredentialsResult } from '@open-mercato/core/modules/communication_channels/lib/adapter'
import type { z } from 'zod'
import {
  SES_SERVER_IDENTITY_DISABLED_MESSAGE,
  isSesServerIdentityAllowed,
  sesCredentialsSchema,
} from './credentials'

function mapSesIssueCode(field: string, issue: z.core.$ZodIssue, rawCredentials: unknown): string {
  const rawRecord = rawCredentials && typeof rawCredentials === 'object' && !Array.isArray(rawCredentials)
    ? (rawCredentials as Record<string, unknown>)
    : null
  const rawValue = rawRecord?.[field]
  const isMissingOrBlank = rawValue === undefined || rawValue === null || (typeof rawValue === 'string' && rawValue.trim() === '')
  if (field === 'region') {
    if (isMissingOrBlank || issue.code === 'too_small') return 'required'
    return 'invalid_aws_region'
  }
  if (field === 'fromAddress') {
    if (isMissingOrBlank) return 'required'
    return 'invalid_email'
  }
  return 'invalid'
}

/**
 * Validate Amazon SES channel credentials before the hub persists them.
 *
 * Amazon SES channels carry no AWS secret of their own — they send through the
 * server's ambient AWS credential chain. Requiring both schema validation and
 * an explicit operator opt-in (`OM_CHANNEL_SES_ALLOW_SERVER_IDENTITY=true`)
 * prevents empty or malformed configs from being saved and ensures no channel
 * can bind the server's AWS identity unless the deployment operator explicitly
 * allows it.
 */
export async function validateSesCredentials(
  rawCredentials: unknown,
): Promise<ValidateCredentialsResult> {
  const parsed = sesCredentialsSchema.safeParse(rawCredentials ?? {})
  if (!parsed.success) {
    const errors: Record<string, string> = {}
    const errorCodes: Record<string, string> = {}
    for (const issue of parsed.error.issues) {
      const path = issue.path[0]
      if (typeof path !== 'string') continue
      if (!errors[path]) {
        errors[path] = issue.message
        errorCodes[path] = mapSesIssueCode(path, issue, rawCredentials)
      }
    }
    if (Object.keys(errors).length === 0) {
      return {
        ok: false,
        errors: { _form: 'Invalid Amazon SES credentials' },
        errorCodes: { _form: 'invalid' },
      }
    }
    return { ok: false, errors, errorCodes }
  }

  if (!isSesServerIdentityAllowed()) {
    return {
      ok: false,
      errors: { _form: SES_SERVER_IDENTITY_DISABLED_MESSAGE },
      errorCodes: { _form: 'server_identity_disabled' },
    }
  }

  return { ok: true }
}
