import type { ModuleSetupConfig } from '@open-mercato/shared/modules/setup'
import { registerBusinessRulesRetentionSchedule } from './lib/retention'

export const setup: ModuleSetupConfig = {
  defaultRoleFeatures: {
    admin: ['business_rules.*'],
  },

  async seedDefaults({ container }) {
    await registerBusinessRulesRetentionSchedule(container)
  },
}

export default setup
