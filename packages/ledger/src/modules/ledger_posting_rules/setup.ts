import type { ModuleSetupConfig } from '@open-mercato/shared/modules/setup'
import { seedPostingRulesDefaults } from './lib/seedDefaults'

export const setup: ModuleSetupConfig = {
  seedDefaults: async (ctx) => {
    const scope = { tenantId: ctx.tenantId, organizationId: ctx.organizationId }
    await seedPostingRulesDefaults(ctx.em, scope)
  },

  defaultRoleFeatures: {
    admin: [
      'ledger_posting_rules.cost_centers.manage',
      'ledger_posting_rules.settings.manage',
    ],
  },
}

export default setup
