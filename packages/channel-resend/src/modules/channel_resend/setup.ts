import type { ModuleSetupConfig } from '@open-mercato/shared/modules/setup'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  hasChannelAdapter,
  registerChannelAdapter,
} from '@open-mercato/core/modules/communication_channels/lib/adapter-registry-singleton'
import { getResendChannelAdapter } from './lib/adapter'
import { applyResendEnvPreset } from './lib/preset'
import { registerResendSystemEmailConfigResolver } from './lib/system-email-config'

const logger = createLogger('channel_resend')

function ensureResendAdapterRegistered(): void {
  if (hasChannelAdapter('resend')) return
  registerChannelAdapter(getResendChannelAdapter())
}

ensureResendAdapterRegistered()
registerResendSystemEmailConfigResolver()

export const setup: ModuleSetupConfig = {
  defaultRoleFeatures: {
    superadmin: ['channel_resend.view', 'channel_resend.configure'],
    admin: ['channel_resend.view', 'channel_resend.configure'],
  },
  async seedDefaults() {
    ensureResendAdapterRegistered()
    registerResendSystemEmailConfigResolver()
  },
  async applyIntegrationPresets(ctx) {
    ensureResendAdapterRegistered()
    registerResendSystemEmailConfigResolver()
    try {
      await applyResendEnvPreset(ctx)
    } catch (error) {
      logger.warn('Failed to apply Resend env preset during tenant setup', {
        err: error,
        tenantId: ctx.tenantId,
        organizationId: ctx.organizationId,
      })
      getTelemetryRuntime()?.reportError(error, {
        module: 'channel_resend',
        code: 'channel_resend.preset_failed',
        attributes: {
          tenantId: ctx.tenantId,
          organizationId: ctx.organizationId,
        },
      })
    }
  },
}

export default setup
