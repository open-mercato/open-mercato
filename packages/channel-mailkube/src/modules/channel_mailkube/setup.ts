import type { ModuleSetupConfig } from '@open-mercato/shared/modules/setup'
import {
  hasChannelAdapter,
  registerChannelAdapter,
} from '@open-mercato/core/modules/communication_channels/lib/adapter-registry-singleton'
import { getMailkubeChannelAdapter } from './lib/adapter'
import { applyMailkubeEnvPreset } from './lib/preset'
import { registerMailkubeSystemEmailConfigResolver } from './lib/system-email-config'

function ensureMailkubeAdapterRegistered(): void {
  if (hasChannelAdapter('mailkube')) return
  registerChannelAdapter(getMailkubeChannelAdapter())
}

ensureMailkubeAdapterRegistered()
registerMailkubeSystemEmailConfigResolver()

export const setup: ModuleSetupConfig = {
  defaultRoleFeatures: {
    superadmin: ['channel_mailkube.view', 'channel_mailkube.configure'],
    admin: ['channel_mailkube.view', 'channel_mailkube.configure'],
  },
  async seedDefaults(ctx) {
    ensureMailkubeAdapterRegistered()
    registerMailkubeSystemEmailConfigResolver()
    await applyMailkubeEnvPreset(ctx)
  },
}

export default setup
