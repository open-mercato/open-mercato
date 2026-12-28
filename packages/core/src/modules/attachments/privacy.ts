import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  operationalRetention: [
    {
      key: 'attachments:retention-prune',
      name: 'Attachments unused AI chat draft retention prune',
      description:
        'Releases unreferenced AI chat draft uploads past their retention window on an installation-wide daily schedule.',
      tables: ['attachments'],
      envVars: ['OM_ATTACHMENTS_AI_CHAT_DRAFTS_RETENTION_DAYS'],
    },
  ],
  dataClasses: [
    {
      id: 'attachments.files',
      retentionPolicy: {
        mode: 'operational',
        scheduleKeys: ['attachments:retention-prune'],
        reason: 'The schedule releases expired unreferenced AI chat draft attachments. Other files follow their owning record or controller lifecycle.',
      },
      subjectKinds: [],
      tables: ['attachments', 'attachment_document_extractions', 'attachment_document_sections', 'attachment_privacy_cleanups'],
      handler: 'attachmentsPrivacyHandler',
      eraseMode: 'delete',
      erasePhase: 'post_erase',
      eraseOrder: 20,
      supportedEraseModes: ['anonymize', 'hard_delete'],
      capabilities: ['export', 'post_erase'],
    },
  ],
  exemptTables: {
    attachment_partitions: { reason: 'Storage partition configuration; no personal data' },
    attachment_quota_reservations: { reason: 'Ephemeral upload quota locks; no personal data' },
  },
}

export default privacy
