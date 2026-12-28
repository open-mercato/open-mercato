import type { IntegrationScope } from '@open-mercato/shared/modules/integrations/types'
import type { CredentialsService } from '@open-mercato/core/modules/integrations/lib/credentials-service'
import { webhookCustomIntegrationId } from '../integration'
import { tryResolve } from './tryResolve'

export type WebhookIntegrationSettings = {
  notifyOnFailedDelivery: boolean
}

export async function resolveWebhookIntegrationSettings(
  container: { resolve: <T = unknown>(name: string, options?: { allowUnregistered?: boolean }) => T },
  scope: IntegrationScope,
): Promise<WebhookIntegrationSettings> {
  const credentialsService = tryResolve<CredentialsService>(container, 'integrationCredentialsService')
  if (!credentialsService) {
    return { notifyOnFailedDelivery: false }
  }
  const credentials = (await credentialsService.resolve(webhookCustomIntegrationId, scope)) ?? {}

  return {
    notifyOnFailedDelivery: credentials.notifyOnFailedDelivery === true,
  }
}
