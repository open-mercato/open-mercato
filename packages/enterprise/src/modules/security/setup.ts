import type { ModuleSetupConfig } from '@open-mercato/shared/modules/setup'

export const setup: ModuleSetupConfig = {
  defaultRoleFeatures: {
    superadmin: ['security.*'],
    admin: ['security.*'],
    employee: ['security.profile.view', 'security.profile.password', 'security.profile.manage', 'security.mfa.manage'],
  },
  defaultCustomerRoleFeatures: {
    portal_admin: ['portal.security.mfa.manage'],
    buyer: ['portal.security.mfa.manage'],
    viewer: ['portal.security.mfa.manage'],
  },
}

export default setup
