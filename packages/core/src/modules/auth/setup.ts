import type { ModuleSetupConfig } from '@open-mercato/shared/modules/setup'
import { registerAuthRetentionSchedule } from './lib/retention'

export const setup: ModuleSetupConfig = {
  defaultRoleFeatures: {
    superadmin: ['auth.login_tokens.issue'],
    admin: ['auth.*'],
  },

  async seedDefaults({ container }) {
    await registerAuthRetentionSchedule(container)
  },
}

export default setup
