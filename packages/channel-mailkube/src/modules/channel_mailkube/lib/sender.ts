import { normalizeEnvString, resolveDefaultEmailFromAddress } from '@open-mercato/shared/lib/email/config'
import { mailkubeCredentialsSchema, type MailkubeCredentials } from './credentials'

export const OPERATOR_SENDER_ERROR = '[internal] Operator email sender is not configured or invalid'

/**
 * Sends with the instance key leave from the instance sender, whatever From the tenant saved or the
 * caller passed: the operator's account must not carry a sender the operator did not choose.
 * Returns null when that sender is missing or invalid.
 */
export function resolveMailkubeSender(
  credentials: MailkubeCredentials,
  requestedFrom: string | undefined,
): string | null {
  const operatorApiKey = normalizeEnvString(process.env.OM_INTEGRATION_MAILKUBE_API_KEY)
  if (!operatorApiKey || normalizeEnvString(credentials.apiKey) !== operatorApiKey) {
    return requestedFrom ?? credentials.fromAddress
  }
  const sender = mailkubeCredentialsSchema.shape.fromAddress.safeParse(resolveDefaultEmailFromAddress())
  return sender.success ? sender.data : null
}
