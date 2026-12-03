import type { ModuleSetupConfig } from '@open-mercato/shared/modules/setup'

export const setup: ModuleSetupConfig = {
  defaultRoleFeatures: {
    superadmin: ['channel_teams.view', 'channel_teams.configure', 'channel_teams.connect'],
    admin: ['channel_teams.view', 'channel_teams.configure', 'channel_teams.connect'],
    employee: ['channel_teams.connect'],
  },
}

export default setup
