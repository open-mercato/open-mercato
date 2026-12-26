import { validateAdapterCapabilities } from '@open-mercato/core/modules/communication_channels/lib/adapter-compat'
import { defineProcessDiRegistrar, registerProcessActivation } from '@open-mercato/shared/lib/di/process-registrar'
import { asValue } from 'awilix'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import {
  hasChannelAdapter,
  registerChannelAdapter,
} from '@open-mercato/core/modules/communication_channels/lib/adapter-registry-singleton'
import { getMs365ChannelAdapter } from './lib/adapter'
import { channelMs365HealthCheck } from './lib/health'

function registerWithActivation(container: AppContainer, activate: (callback: () => void, validate?: () => void) => void) {
  activate(() => {
    if (!hasChannelAdapter('ms365')) {
      registerChannelAdapter(getMs365ChannelAdapter())
    }
  }, () => {
    if (!hasChannelAdapter('ms365')) validateAdapterCapabilities(getMs365ChannelAdapter())
  })
  container.register({
    channelMs365Adapter: asValue(getMs365ChannelAdapter()),
    // Registered under the exact service name declared in `integration.ts`
    // (`healthCheck.service`). Without this, the hub's `container.resolve(...)`
    // throws and the integration reports permanently 'unhealthy'.
    channelMs365HealthCheck: asValue(channelMs365HealthCheck),
  })
}

export function register(container: AppContainer): void {
  registerWithActivation(container, (activate) => activate())
}

defineProcessDiRegistrar((container: AppContainer) => {
  registerWithActivation(container, (activate, validate) => registerProcessActivation(container, activate, validate))
}, { legacy: register })
