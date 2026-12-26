import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [],
  exemptTables: {
    posting_rules_cost_centers: {
      reason: 'Organization cost centre catalogue (code, name, active flag); no personal data.',
    },
    posting_rules_default_account_posting_rules: {
      reason: 'Default account rule configuration (source and target ledger account UUIDs, cost centre UUID); no personal data.',
    },
    posting_rules_settings: {
      reason: 'Per-organization posting settings (clearing and unallocated-cost account UUIDs); no personal data.',
    },
  },
}

export default privacy
