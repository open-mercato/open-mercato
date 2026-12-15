import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [
    {
      id: 'inbox_ops.emails',
      subjectKinds: ['customers:person'],
      identifierKinds: ['person_id', 'email'],
      tables: [
        'inbox_emails',
        'inbox_email_attachments',
        'inbox_proposals',
        'inbox_proposal_actions',
        'inbox_discrepancies',
      ],
      handler: 'inboxOpsPrivacyHandler',
      eraseMode: 'anonymize',
      erasePhase: 'dependant',
      eraseOrder: 55,
      supportedEraseModes: ['anonymize', 'hard_delete'],
      capabilities: ['export', 'erase'],
    },
  ],
  exemptTables: {
    inbox_settings: {
      reason: 'Organization-level inbound inbox address and webhook configuration; no data subject personal data.',
    },
  },
}

export default privacy
