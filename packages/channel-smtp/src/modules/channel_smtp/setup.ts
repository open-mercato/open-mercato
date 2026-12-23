import type { ModuleSetupConfig } from '@open-mercato/shared/modules/setup'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  hasChannelAdapter,
  registerChannelAdapter,
} from '@open-mercato/core/modules/communication_channels/lib/adapter-registry-singleton'
import { getSmtpChannelAdapter } from './lib/adapter'
import { applySmtpEnvPreset } from './lib/preset'
import { registerSmtpSystemEmailConfigResolver } from './lib/system-email-config'

const logger = createLogger('channel_smtp')

function ensureSmtpAdapterRegistered(): void {
  if (hasChannelAdapter('smtp')) return
  registerChannelAdapter(getSmtpChannelAdapter())
}

ensureSmtpAdapterRegistered()
registerSmtpSystemEmailConfigResolver()

export const setup: ModuleSetupConfig = {
  defaultRoleFeatures: {
    superadmin: ['channel_smtp.view', 'channel_smtp.configure'],
    admin: ['channel_smtp.view', 'channel_smtp.configure'],
  },
  async seedDefaults() {
    ensureSmtpAdapterRegistered()
    registerSmtpSystemEmailConfigResolver()
  },
  async applyIntegrationPresets(ctx) {
    ensureSmtpAdapterRegistered()
    registerSmtpSystemEmailConfigResolver()
    try {
      await applySmtpEnvPreset(ctx)
    } catch (error) {
      logger.warn('Failed to apply SMTP env preset during tenant setup', {
        err: error,
        tenantId: ctx.tenantId,
        organizationId: ctx.organizationId,
      })
      getTelemetryRuntime()?.reportError(error, {
        module: 'channel_smtp',
        code: 'channel_smtp.preset_failed',
        attributes: {
          tenantId: ctx.tenantId,
          organizationId: ctx.organizationId,
        },
      })
    }
  },
}

export default setup
