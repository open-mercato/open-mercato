import type { ModuleSetupConfig } from '@open-mercato/shared/modules/setup'
import { registerDataSyncRetentionSchedule } from './lib/retention'

export const setup: ModuleSetupConfig = {
  defaultRoleFeatures: {
    superadmin: ['data_sync.view', 'data_sync.run', 'data_sync.configure'],
    admin: ['data_sync.view', 'data_sync.run', 'data_sync.configure'],
    employee: ['data_sync.view'],
  },

  async seedDefaults({ container }) {
    await registerDataSyncRetentionSchedule(container)
  },
}

export default setup
