import type { ModuleSetupConfig } from '@open-mercato/shared/modules/setup'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  hasChannelAdapter,
  registerChannelAdapter,
} from '@open-mercato/core/modules/communication_channels/lib/adapter-registry-singleton'
import { getSesChannelAdapter } from './lib/adapter'
import { applySesEnvPreset } from './lib/preset'
import { registerSesSystemEmailConfigResolver } from './lib/system-email-config'

const logger = createLogger('channel_ses')

function ensureSesAdapterRegistered(): void {
  if (hasChannelAdapter('ses')) return
  registerChannelAdapter(getSesChannelAdapter())
}

ensureSesAdapterRegistered()
registerSesSystemEmailConfigResolver()

export const setup: ModuleSetupConfig = {
  defaultRoleFeatures: {
    superadmin: ['channel_ses.view', 'channel_ses.configure'],
    admin: ['channel_ses.view', 'channel_ses.configure'],
  },
  async seedDefaults() {
    ensureSesAdapterRegistered()
    registerSesSystemEmailConfigResolver()
  },
  async applyIntegrationPresets(ctx) {
    ensureSesAdapterRegistered()
    registerSesSystemEmailConfigResolver()
    try {
      await applySesEnvPreset(ctx)
    } catch (error) {
      logger.warn('Failed to apply SES env preset during tenant setup', {
        err: error,
        tenantId: ctx.tenantId,
        organizationId: ctx.organizationId,
      })
      getTelemetryRuntime()?.reportError(error, {
        module: 'channel_ses',
        code: 'channel_ses.preset_failed',
        attributes: {
          tenantId: ctx.tenantId,
          organizationId: ctx.organizationId,
        },
      })
    }
  },
}

export default setup
