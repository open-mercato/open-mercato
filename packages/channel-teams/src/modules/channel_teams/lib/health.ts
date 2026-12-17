import type { IntegrationScope } from '@open-mercato/shared/modules/integrations/types'
import { teamsCredentialsSchema } from './credentials'
import { BotAuthError, getBotAccessToken } from './bot-auth'
import { isTeamsFakeConnectorEnabled, TEAMS_FAKE_CONNECTOR_ENV } from './fake-connector'

export type HealthCheckStatus = 'healthy' | 'degraded' | 'unhealthy'

export interface HealthCheckResult {
  status: HealthCheckStatus
  message?: string
  details?: Record<string, unknown>
}

/**
 * Liveness probe resolved by the hub as `channelTeamsHealthCheck`. Proves the credentials by acquiring a
 * Bot Framework token: success is `healthy`, an Entra 400/401 (bad app id, secret or tenant) is
 * `unhealthy`, an unreachable/throttled token endpoint is `degraded`, and fake-connector mode is
 * `degraded` so a misplaced test flag is visible.
 */
export const channelTeamsHealthCheck = {
  async check(credentials: Record<string, unknown> | null, scope?: IntegrationScope): Promise<HealthCheckResult> {
    if (isTeamsFakeConnectorEnabled()) {
      return {
        status: 'degraded',
        message: `Microsoft Teams is running in FAKE mode (${TEAMS_FAKE_CONNECTOR_ENV} is set): messages are recorded, not delivered. Unset this flag outside tests.`,
        details: { fakeConnector: true, env: TEAMS_FAKE_CONNECTOR_ENV },
      }
    }
    const parsed = teamsCredentialsSchema.safeParse(credentials ?? {})
    if (!parsed.success) {
      const first = parsed.error.issues[0]
      return {
        status: 'unhealthy',
        message: `Microsoft Teams credentials invalid: ${first?.message ?? 'unknown validation error'}`,
        details: { reason: 'invalid_credentials' },
      }
    }
    const { appId, clientSecret, entraTenantId } = parsed.data
    try {
      await getBotAccessToken(
        { appId, clientSecret, entraTenantId },
        { tenantId: scope?.tenantId ?? null, organizationId: scope?.organizationId ?? null },
      )
      return { status: 'healthy', message: 'Microsoft Teams bot credentials valid', details: { appId, entraTenantId } }
    } catch (error) {
      const status = error instanceof BotAuthError ? error.status : 0
      const code = error instanceof BotAuthError ? error.code : null
      if (error instanceof BotAuthError && error.kind === 'invalid_credentials') {
        return {
          status: 'unhealthy',
          message: `Microsoft Entra rejected the bot credentials (HTTP ${status}${code ? ` ${code}` : ''})`,
          details: { reason: 'token_rejected', status, code },
        }
      }
      return {
        status: 'degraded',
        message: 'Microsoft Entra token endpoint unavailable; credentials not verified',
        details: { reason: 'token_endpoint_unavailable', status, code },
      }
    }
  },
}
