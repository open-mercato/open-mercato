import type { ModuleSetupConfig } from '@open-mercato/shared/modules/setup'
import { registerProgressRetentionSchedule } from './lib/retention'

export const setup: ModuleSetupConfig = {
  defaultRoleFeatures: {
    admin: ['progress.*'],
    employee: ['progress.view'],
  },

  async seedDefaults({ container }) {
    await registerProgressRetentionSchedule(container)
  },
}

export default setup
