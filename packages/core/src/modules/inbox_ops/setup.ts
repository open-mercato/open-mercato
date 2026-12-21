import { registerExtractionRecovery } from './lib/extractionRecoverySchedule'
import type { ModuleSetupConfig } from '@open-mercato/shared/modules/setup'
import { ensureInboxSettings } from './lib/ensure-settings'

export const setup: ModuleSetupConfig = {
  defaultRoleFeatures: {
    superadmin: ['inbox_ops.*'],
    admin: [
      'inbox_ops.proposals.view',
      'inbox_ops.proposals.manage',
      'inbox_ops.settings.manage',
      'inbox_ops.log.view',
      'inbox_ops.replies.send',
    ],
    employee: [
      'inbox_ops.proposals.view',
      'inbox_ops.proposals.manage',
      'inbox_ops.replies.send',
    ],
  },

  async onTenantCreated({ em, tenantId, organizationId }) {
    await ensureInboxSettings(em, { tenantId, organizationId })
  },

<<<<<<< HEAD
  async seedDefaults() {},
=======
  async seedDefaults({ container }) {
    await registerInboxOpsRetentionSchedule(container)
    await registerExtractionRecovery(container)
  },
>>>>>>> e8e1e8a834 (fix(inbox_ops): preserve incoming orders and make proposal retries safe (#13568) (#13576))
}

export default setup
