import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  operationalRetention: [
    {
      key: 'audit_logs:retention-prune',
      name: 'Audit action logs retention prune',
      description:
        'Prunes expired action logs past the installation retention window on an installation-wide daily schedule, skipping tenants with a per-tenant override and preserving active undo/redo and privacy/Data Exit evidence.',
      tables: ['action_logs'],
      envVars: ['OM_AUDIT_LOGS_ACTION_LOGS_RETENTION_DAYS'],
    },
  ],
  dataClasses: [
    {
      id: 'audit_logs.command_recovery', subjectKinds: [], tables: ['audit_log_recovery_operations'],
      handler: 'commandRecoveryPrivacyHandler', eraseMode: 'anonymize', erasePhase: 'post_erase',
      eraseOrder: 31, supportedEraseModes: ['anonymize', 'hard_delete'], capabilities: ['post_erase'],
      alwaysEvaluateOnErasure: true, labelKey: 'audit_logs.privacy.classes.command_recovery',
      retentionPolicy: {
        mode: 'controller_managed',
        reason: 'Recovery evidence and no-reuse tombstones follow the operator-controlled namespace lifecycle. Unresolved work is retained; payload erasure requires R1 admission fencing, R2 verified quiescence and applicable controller/privacy approval. Result expiry does not remove replay fences or authorize deletion; no automatic age-based pruning is configured.',
      },
    },
    {
      id: 'audit_logs.action_logs',
      subjectKinds: [],
      tables: ['action_logs'],
      handler: 'auditLogsPrivacyHandler',
      eraseMode: 'anonymize',
      erasePhase: 'post_erase',
      eraseOrder: 30,
      supportedEraseModes: ['anonymize', 'hard_delete'],
      capabilities: ['post_erase', 'retention'],
      retentionSetting: 'audit_logs.retention.actionLogDays',
      labelKey: 'audit_logs.privacy.classes.action_logs',
      retentionMinDays: 90,
      retentionRecommendedDays: 365,
      retentionInstallationDefault: {
        envVar: 'OM_AUDIT_LOGS_ACTION_LOGS_RETENTION_DAYS',
        defaultDays: 365,
      },
    },
  ],
  exemptTables: {
    audit_log_recovery_namespaces: { reason: 'Scoped admission and permanent retirement configuration; no command inputs, results, principal identities or payloads' },
    access_logs: {
      reason: 'Bounded inline by write-triggered retention (7 days core / 8 hours non-core); no standalone personal archive',
    },
  },
}

export default privacy
