import type { ModuleSetupConfig } from '@open-mercato/shared/modules/setup'
import { registerQueryIndexRetentionSchedule } from './lib/retention'

export const setup: ModuleSetupConfig = {
  defaultRoleFeatures: {
    admin: ['query_index.*'],
  },

  async seedDefaults({ container }) {
    await registerQueryIndexRetentionSchedule(container)
  },
}

export default setup
