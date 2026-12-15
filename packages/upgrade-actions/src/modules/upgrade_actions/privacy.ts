import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [],
  exemptTables: {
    upgrade_action_runs: {
      reason: 'Operational ledger of executed tenant and organization upgrade actions and schema versions; no personal data.',
    },
  },
}

export default privacy
