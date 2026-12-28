import { registerExtractionRecovery } from './lib/extractionRecoverySchedule'
import type { ModuleSetupConfig } from '@open-mercato/shared/modules/setup'
import { ensureInboxSettings } from './lib/ensure-settings'
import { ensureInboundAttachmentMaintenanceScheduleSafely } from './lib/inboundAttachmentSchedule'
import { registerInboxOpsRetentionSchedule } from './lib/retention'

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

  async seedDefaults({ container }) {
    await ensureInboundAttachmentMaintenanceScheduleSafely(container)
    await registerInboxOpsRetentionSchedule(container)
    await registerExtractionRecovery(container)
  },
}

export default setup
