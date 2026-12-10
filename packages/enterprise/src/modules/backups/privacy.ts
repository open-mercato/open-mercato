import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [],
  exemptTables: {
    backup_runs: {
      reason: 'Instance-scoped whole-database backup execution ledger; no direct subject personal data (only operational run metadata and superadmin actor reference)',
    },
  },
}

export default privacy
