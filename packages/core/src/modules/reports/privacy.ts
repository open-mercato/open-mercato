import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [
    {
      id: 'reports.staff_attribution',
      retentionPolicy: {
        mode: 'controller_managed',
        reason: 'Report folders, reports, dashboards, shares and snapshot definitions keep their owner and grantor for as long as the organization uses them.',
      },
      subjectKinds: ['auth:user'],
      identifierKinds: ['user_id'],
      tables: ['reports_folders', 'reports_folder_shares', 'reports_reports', 'reports_dashboards', 'reports_snapshots'],
      handler: 'reportsActorPrivacyHandler',
      eraseMode: 'anonymize',
      erasePhase: 'dependant',
      eraseOrder: 60,
      supportedEraseModes: ['anonymize', 'hard_delete'],
      capabilities: ['erase', 'retention'],
    },
    {
      id: 'reports.schedule_recipients',
      retentionPolicy: {
        mode: 'controller_managed',
        reason: 'Schedule recipients stay until the schedule is edited or deleted.',
      },
      subjectKinds: ['auth:user'],
      identifierKinds: ['user_id', 'email'],
      tables: ['reports_schedules'],
      handler: 'reportsScheduleRecipientsPrivacyHandler',
      eraseMode: 'anonymize',
      erasePhase: 'dependant',
      eraseOrder: 60,
      supportedEraseModes: ['anonymize', 'hard_delete'],
      capabilities: ['export', 'erase'],
    },
    {
      id: 'reports.result_copies',
      retentionPolicy: {
        mode: 'derived_cleanup',
        reason: 'Stored execution and materialised results are recomputable copies of dataset rows; they are dropped after an erasure and pruned with the executions.',
      },
      subjectKinds: [],
      tables: ['reports_executions', 'reports_materializations'],
      handler: 'reportsResultCopiesPrivacyHandler',
      eraseMode: 'delete',
      erasePhase: 'post_erase',
      eraseOrder: 50,
      supportedEraseModes: ['anonymize', 'hard_delete'],
      capabilities: ['post_erase'],
    },
  ],
  exemptTables: {
    reports_embeds: {
      reason: 'Record-page embed configuration (host spot, artifact id, parameter bindings, display options); no personal data.',
    },
    reports_snapshot_rows: {
      reason: 'Captured report result history, encrypted at rest and pruned per snapshot after its retention_days (default 730) by the reports executions-prune worker; kept on erasure by design.',
    },
  },
}

export default privacy
