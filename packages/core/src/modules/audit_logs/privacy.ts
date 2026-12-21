import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [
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
    },
  ],
  exemptTables: {
    access_logs: {
      reason: 'Bounded inline by write-triggered retention (7 days core / 8 hours non-core); no standalone personal archive',
    },
  },
}

export default privacy
