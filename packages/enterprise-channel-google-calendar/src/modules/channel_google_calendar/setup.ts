import type { ModuleSetupConfig } from '@open-mercato/shared/modules/setup'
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

export function ensureGoogleCalendarAdaptersRegistered(): boolean {
  if (!isEnterpriseModulesEnabled()) return false
  if (!hasChannelAdapter('google_calendar')) {
    registerChannelAdapter(getGoogleCalendarChannelAdapter())
  }
  if (!hasCalendarProviderAdapter('google_calendar')) {
    registerCalendarProviderAdapter(createGoogleCalendarProviderAdapter())
  }
  return true
}

export const setup: ModuleSetupConfig = {
  defaultRoleFeatures: {
    superadmin: ['channel_google_calendar.*'],
    admin: ['channel_google_calendar.view', 'channel_google_calendar.configure'],
    employee: ['channel_google_calendar.view'],
  },
  async onTenantCreated() {
    ensureGoogleCalendarAdaptersRegistered()
  },
}

export default setup
