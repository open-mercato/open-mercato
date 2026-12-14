import type { ModuleSetupConfig } from '@open-mercato/shared/modules/setup'

export const setup: ModuleSetupConfig = {
  defaultRoleFeatures: {
    superadmin: ['document_review.*'],
    admin: ['document_review.*'],
  },
}

export default setup
