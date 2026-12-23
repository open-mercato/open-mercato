import type { ModuleSetupConfig } from '@open-mercato/shared/modules/setup'
import { registerMessagesRetentionSchedule } from './lib/retention'

export const setup: ModuleSetupConfig = {
  defaultRoleFeatures: {
    superadmin: ['messages.*'],
    admin: ['messages.*'],
    employee: ['messages.*'],
  },

  async seedDefaults({ container }) {
    await registerMessagesRetentionSchedule(container)
  },
}

export default setup
