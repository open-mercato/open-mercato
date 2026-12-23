import type { ValidateCredentialsResult } from '@open-mercato/core/modules/communication_channels/lib/adapter'
import {
  SES_SERVER_IDENTITY_DISABLED_MESSAGE,
  isSesServerIdentityAllowed,
  sesCredentialsSchema,
} from './credentials'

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
    for (const issue of parsed.error.issues) {
      const path = issue.path[0]
      if (typeof path !== 'string') continue
      if (!errors[path]) errors[path] = issue.message
    }
    return {
      ok: false,
      errors: Object.keys(errors).length > 0 ? errors : { _form: 'Invalid Amazon SES credentials' },
    }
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
