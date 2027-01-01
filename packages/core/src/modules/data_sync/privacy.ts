import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [],
  exemptTables: {
    sync_cursors: {
      reason: 'Integration synchronization cursor checkpoints; no personal data.',
    },
    sync_mappings: {
      reason: 'Tenant field-mapping configuration for data synchronization; no personal data.',
    },
    sync_runs: {
      reason: 'Operational synchronization run logs, mapping snapshots and counters (staff triggered_by reference only), age-bounded under operational retention; no direct subject personal data.',
    },
    sync_schedules: {
      reason: 'Data synchronization schedule configuration; no personal data.',
    },
  },
}

export default privacy
