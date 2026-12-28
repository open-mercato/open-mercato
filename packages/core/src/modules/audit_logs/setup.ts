import type { ModuleSetupConfig } from '@open-mercato/shared/modules/setup'
import { registerAuditLogsRetentionSchedule } from './lib/retention'

export const setup: ModuleSetupConfig = {
  defaultRoleFeatures: {
    admin: ['audit_logs.*'],
    employee: ['audit_logs.view_self', 'audit_logs.undo_self'],
  },

  async seedDefaults({ container }) {
    await registerAuditLogsRetentionSchedule(container)
  },
}

export default setup
