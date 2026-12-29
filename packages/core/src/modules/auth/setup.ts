import type { ModuleSetupConfig } from '@open-mercato/shared/modules/setup'
import { registerAuthRetentionSchedule } from './lib/retention'

export const setup: ModuleSetupConfig = {
  defaultRoleFeatures: {
    admin: ['auth.*'],
  },

  async seedDefaults({ container }) {
    await registerAuthRetentionSchedule(container)
  },
}

export default setup
