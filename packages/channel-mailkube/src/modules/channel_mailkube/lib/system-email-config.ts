import { registerSystemEmailProviderConfigResolver } from '@open-mercato/core/modules/communication_channels/lib/system-email-provider-config'
import { readMailkubeEnvPreset } from './preset'

export function registerMailkubeSystemEmailConfigResolver(): void {
  registerSystemEmailProviderConfigResolver({
    providerKey: 'mailkube',
    isConfigured: () => Boolean(readMailkubeEnvPreset()),
    resolveCredentials: ({ fromAddress }) => readMailkubeEnvPreset() ?? { fromAddress },
  })
}
