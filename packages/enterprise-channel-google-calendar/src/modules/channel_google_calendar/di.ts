import { asValue } from 'awilix'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { asScopedService, defineProcessDiRegistrar, registerProcessActivation } from '@open-mercato/shared/lib/di/process-registrar'
import { validateAdapterCapabilities } from '@open-mercato/core/modules/communication_channels/lib/adapter-compat'
import {
  hasChannelAdapter,
  registerChannelAdapter,
} from '@open-mercato/core/modules/communication_channels/lib/adapter-registry-singleton'
import {
  hasCalendarProviderAdapter,
  registerCalendarProviderAdapter,
} from '@open-mercato/calendar-sync/modules/calendar_sync/lib/provider'
import { createGoogleCalendarProviderAdapter } from './lib/calendar-adapter'
import { getGoogleCalendarChannelAdapter } from './lib/channel-adapter'
import { isEnterpriseModulesEnabled } from './lib/enterprise-gate'
import { createGoogleCalendarHealthCheck } from './lib/health'

function registerWithActivation(
  container: AppContainer,
  activate: (callback: () => void, validate?: () => void) => void,
) {
  if (!isEnterpriseModulesEnabled()) {
    return
  }

  activate(
    () => {
      if (!hasChannelAdapter('google_calendar')) {
        registerChannelAdapter(getGoogleCalendarChannelAdapter())
      }
      if (!hasCalendarProviderAdapter('google_calendar')) {
        registerCalendarProviderAdapter(createGoogleCalendarProviderAdapter())
      }
    },
    () => {
      if (!hasChannelAdapter('google_calendar')) {
        validateAdapterCapabilities(getGoogleCalendarChannelAdapter())
      }
    },
  )

  container.register({
    channelGoogleCalendarAdapter: asValue(getGoogleCalendarChannelAdapter()),
    channelGoogleCalendarProviderAdapter: asValue(createGoogleCalendarProviderAdapter()),
    channelGoogleCalendarHealthCheck: asScopedService((scope) =>
      createGoogleCalendarHealthCheck(
        tryResolve<Parameters<typeof createGoogleCalendarHealthCheck>[0]>(scope, 'integrationCredentialsService'),
        getGoogleCalendarChannelAdapter(),
      ),
    ),
  })
}

export function register(container: AppContainer): void {
  registerWithActivation(container, (activate) => activate())
}

defineProcessDiRegistrar(
  (container: AppContainer) => {
    registerWithActivation(container, (activate, validate) =>
      registerProcessActivation(container, activate, validate),
    )
  },
  { legacy: register },
)
