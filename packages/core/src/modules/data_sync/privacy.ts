import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  operationalRetention: [
    {
      key: 'data_sync:retention-prune',
      name: 'Data sync operational retention prune',
      description:
        'Prunes terminal data sync runs past their retention window on an installation-wide daily schedule.',
      tables: ['sync_runs'],
      envVars: ['OM_DATA_SYNC_SYNC_RUNS_RETENTION_DAYS'],
    },
  ],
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
