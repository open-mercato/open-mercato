import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [
    {
      id: 'data_exit.requests',
      retentionPolicy: {
        mode: 'controller_managed',
        reason: 'Data Exit expires archive artifacts independently. The controller retains or anonymizes the request ledger as evidence of fulfillment.',
      },
      subjectKinds: ['auth:user', 'customers:person', 'customer_accounts:user'],
      tables: ['data_exit_runs'],
      handler: 'dataExitPrivacyHandler',
      eraseMode: 'anonymize',
      erasePhase: 'dependant',
      eraseOrder: 100,
      supportedEraseModes: ['anonymize', 'hard_delete'],
      capabilities: ['export', 'erase'],
      identifierKinds: ['user_id'],
    },
  ],
  exemptTables: {
    data_exit_run_items: { reason: 'Per-module export progress metadata; no direct personal data' },
    data_exit_parts: { reason: 'Archive part storage metadata; no direct personal data' },
    data_exit_part_files: { reason: 'Attachment deduplication index; no direct personal data' },
  },
  tenantPurge: {
    data_exit_part_files: {
      kind: 'parent_links',
      links: [
        { column: 'run_id', parentTable: 'data_exit_runs', parentColumn: 'id' },
      ],
    },
    data_exit_parts: {
      kind: 'parent_links',
      links: [
        { column: 'run_id', parentTable: 'data_exit_runs', parentColumn: 'id' },
      ],
    },
    data_exit_run_items: {
      kind: 'parent_links',
      links: [
        { column: 'run_id', parentTable: 'data_exit_runs', parentColumn: 'id' },
      ],
    },
  },
}

export default privacy
