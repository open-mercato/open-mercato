import { validateAdapterCapabilities } from '@open-mercato/core/modules/communication_channels/lib/adapter-compat'
import { defineProcessDiRegistrar, registerProcessActivation } from '@open-mercato/shared/lib/di/process-registrar'
import { asValue } from 'awilix'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import {
  hasChannelAdapter,
  registerChannelAdapter,
} from '@open-mercato/core/modules/communication_channels/lib/adapter-registry-singleton'
import { getMailkubeChannelAdapter } from './lib/adapter'
import { registerMailkubeSystemEmailConfigResolver } from './lib/system-email-config'
import { channelMailkubeHealthCheck } from './lib/health'

function registerWithActivation(container: AppContainer, activate: (callback: () => void, validate?: () => void) => void) {
  activate(() => {
    registerMailkubeSystemEmailConfigResolver()
  })
  activate(() => {
    if (!hasChannelAdapter('mailkube')) {
      registerChannelAdapter(getMailkubeChannelAdapter())
    }
  }, () => {
    if (!hasChannelAdapter('mailkube')) validateAdapterCapabilities(getMailkubeChannelAdapter())
  })
  container.register({
    channelMailkubeAdapter: asValue(getMailkubeChannelAdapter()),
    channelMailkubeHealthCheck: asValue(channelMailkubeHealthCheck),
  })
}

export function register(container: AppContainer): void {
  registerWithActivation(container, (activate) => activate())
}

defineProcessDiRegistrar((container: AppContainer) => {
  registerWithActivation(container, (activate, validate) => registerProcessActivation(container, activate, validate))
}, { legacy: register })
