import type { ModuleSetupConfig } from '@open-mercato/shared/modules/setup'

export const setup: ModuleSetupConfig = {
  defaultRoleFeatures: {
    superadmin: ['access_scopes.*'],
    admin: [
      'access_scopes.grants.view',
      'access_scopes.grants.manage',
      'access_scopes.dimensions.view',
      'access_scopes.dimensions.manage',
      'access_scopes.visibility.view',
      'access_scopes.visibility.manage',
      'access_scopes.fields.view',
      'access_scopes.fields.manage',
      'access_scopes.hierarchy.view',
      'access_scopes.hierarchy.manage',
      'access_scopes.record_assignments.manage',
      'access_scopes.record_assignments.reassign',
      'access_scopes.record_shares.view',
      'access_scopes.record_shares.share',
      'access_scopes.record_shares.manage',
      'access_scopes.effective_access.view',
      'customers.deals.view_all',
      'customers.deals.modify_all',
    ],
    employee: [
      'access_scopes.record_shares.view',
      'access_scopes.record_shares.share',
    ],
  },
}

export default setup
