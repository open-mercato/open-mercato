import { googleClientCredentialsSchema } from '@open-mercato/google-auth'
import { resolveOAuthClientCredentials } from '@open-mercato/core/modules/communication_channels/lib/oauth-client-config'
import { makeClientConfigHealthCheck } from '@open-mercato/core/modules/communication_channels/lib/provider-health'
import type { IntegrationScope } from '@open-mercato/shared/modules/integrations/types'
import type { ChannelAdapter } from '@open-mercato/core/modules/communication_channels/lib/adapter'

export function createGoogleCalendarHealthCheck(
  credentialsService: Parameters<typeof resolveOAuthClientCredentials>[0],
  adapter: Pick<ChannelAdapter, 'providerKey' | 'oauthClientFallbackProviderKeys'>,
) {
  return {
    ...makeClientConfigHealthCheck({
      schema: googleClientCredentialsSchema.pick({ clientId: true, clientSecret: true }).strip(),
      providerLabel: 'Google Calendar',
      requireOAuthStateSecret: true,
    }),
    resolveCredentials: (scope: IntegrationScope) =>
      resolveOAuthClientCredentials(credentialsService, adapter.providerKey, scope, {
        requireComplete: true,
        failOnReadError: true,
        fallbackProviderKeys: adapter.oauthClientFallbackProviderKeys,
      }),
  }
}
