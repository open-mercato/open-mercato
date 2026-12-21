import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  operationalRetention: [
    {
      key: 'inbox_ops:retention-prune',
      name: 'Inbox ops email payload retention prune',
      description:
        'Clears raw email payloads on aged processed or failed inbox emails without open proposals on an installation-wide daily schedule.',
      tables: ['inbox_emails'],
      envVars: ['OM_INBOX_OPS_INBOX_EMAILS_RETENTION_DAYS'],
    },
  ],
  dataClasses: [
    {
      id: 'inbox_ops.emails',
      retentionPolicy: {
        mode: 'operational',
        scheduleKeys: ['inbox_ops:retention-prune'],
        reason: 'The schedule clears aged raw email payloads. Other records follow the controller lifecycle.',
      },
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
