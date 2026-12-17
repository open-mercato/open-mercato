import type { ValidateCredentialsResult } from '@open-mercato/core/modules/communication_channels/lib/adapter'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { mailkubeCredentialsSchema } from './credentials'
import { verifyMailkubeCredentials, type MailkubeVerifyFailure } from './verify'

const logger = createLogger('channel_mailkube')

function fieldError(failure: MailkubeVerifyFailure): Record<string, string> {
  switch (failure.reason) {
    case 'api_rejected':
      return { apiKey: 'Mailkube rejected the API key.' }
    case 'from_domain_mismatch':
      return { fromAddress: `Use an address on ${failure.domain}, the domain this API key belongs to.` }
    case 'rate_limited':
      return { apiKey: 'Mailkube is throttling key checks; try again in a minute.' }
    case 'request_failed':
      return { apiKey: 'Could not reach Mailkube.' }
  }
}

/**
 * Checks the key against Mailkube before the hub saves it, so a wrong key or a From address off the
 * key's domain fails on the form rather than on the first email.
 */
export async function validateMailkubeCredentials(rawCredentials: unknown): Promise<ValidateCredentialsResult> {
  const parsed = mailkubeCredentialsSchema.safeParse(rawCredentials ?? {})
  if (!parsed.success) {
    const errors: Record<string, string> = {}
    // Reversed so the first issue per field wins.
    for (const issue of [...parsed.error.issues].reverse()) {
      const path = issue.path[0]
      if (typeof path === 'string') errors[path] = issue.message
    }
    return { ok: false, errors }
  }

  const result = await verifyMailkubeCredentials(parsed.data)
  if (result.ok) return { ok: true }
  // Provider text stays in the server log; the form gets a fixed message.
  logger.warn('Mailkube credential validation failed', {
    reason: result.reason,
    status: result.status,
    cause: result.cause,
  })
  return { ok: false, errors: fieldError(result) }
}
