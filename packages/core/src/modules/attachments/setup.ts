import type { ModuleSetupConfig } from '@open-mercato/shared/modules/setup'
import { syncAttachmentAccessProtection } from './lib/access-protection'
import { ensureDefaultPartitions } from './lib/partitions'
import { registerAttachmentsRetentionSchedule } from './lib/retention'

export const setup: ModuleSetupConfig = {
  async onTenantCreated({ em }) {
    await ensureDefaultPartitions(em)
    await syncAttachmentAccessProtection(em)
  },
  async seedDefaults({ em, container }) {
    await ensureDefaultPartitions(em)
    await syncAttachmentAccessProtection(em)
    await registerAttachmentsRetentionSchedule(container)
  },
  defaultRoleFeatures: {
    superadmin: ['storage_providers.view', 'storage_providers.manage'],
    admin: [
      'attachments.*',
      'attachments.view',
      'attachments.manage',
      'storage_providers.view',
      'storage_providers.manage',
    ],
    employee: ['attachments.view'],
  },
}

export default setup
