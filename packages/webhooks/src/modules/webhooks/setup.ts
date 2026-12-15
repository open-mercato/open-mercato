import type { ModuleSetupConfig } from '@open-mercato/shared/modules/setup'
import { registerWebhooksRetentionSchedule } from './lib/retention'

export const setup: ModuleSetupConfig = {
  defaultRoleFeatures: {
    superadmin: ['webhooks.*'],
    admin: ['webhooks.*'],
    employee: ['webhooks.view'],
  },

  async seedDefaults({ container }) {
    await registerWebhooksRetentionSchedule(container)
  },
}

export default setup
