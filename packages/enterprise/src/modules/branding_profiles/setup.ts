import type { ModuleSetupConfig } from '@open-mercato/shared/modules/setup'

export const setup: ModuleSetupConfig = {
  defaultRoleFeatures: {
    superadmin: ['branding_profiles.*'],
    admin: ['branding_profiles.view', 'branding_profiles.manage'],
  },
}

export default setup
