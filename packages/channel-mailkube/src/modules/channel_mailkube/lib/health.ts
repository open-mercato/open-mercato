import type { IntegrationScope } from '@open-mercato/shared/modules/integrations/types'
import { mailkubeCredentialsSchema } from './credentials'
import { verifyMailkubeCredentials, type MailkubeVerifyFailure } from './verify'

type HealthCheckResult = {
  status: 'healthy' | 'unhealthy'
  message: string
  details: Record<string, unknown>
}

function unhealthyMessage(failure: MailkubeVerifyFailure): string {
  switch (failure.reason) {
    case 'api_rejected':
      return 'Mailkube rejected the API key'
    case 'from_domain_mismatch':
      return `The From address is not on ${failure.domain}, the domain this API key belongs to`
    case 'rate_limited':
      return 'Mailkube is throttling key checks'
    case 'request_failed':
      return 'Could not reach Mailkube'
  }
}

export const channelMailkubeHealthCheck = {
  async check(
    credentials: Record<string, unknown> | null,
    _scope: IntegrationScope,
  ): Promise<HealthCheckResult> {
    const parsed = mailkubeCredentialsSchema.safeParse(credentials ?? {})
    if (!parsed.success) {
      return {
        status: 'unhealthy',
        message: 'Mailkube credentials are invalid',
        details: { reason: 'invalid_credentials' },
      }
    }

    const result = await verifyMailkubeCredentials(parsed.data)
    if (result.ok) {
      return {
        status: 'healthy',
        message: 'Mailkube API key is valid for its sending domain',
        details: { endpoint: 'api-keys/me', domain: result.domain },
      }
    }
    return {
      status: 'unhealthy',
      message: unhealthyMessage(result),
      details: {
        reason: result.reason,
        ...(result.retryAfter === undefined ? {} : { retryAfter: result.retryAfter }),
      },
    }
  },
}
