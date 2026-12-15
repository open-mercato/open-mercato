import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [
    {
      id: 'attachments.files',
      subjectKinds: ['auth:user', 'customers:person', 'customer_accounts:user', 'staff:team_member'],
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
