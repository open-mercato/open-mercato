import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [
    {
      id: 'documents.user_links',
      subjectKinds: ['auth:user', 'customers:person'],
      identifierKinds: ['user_id', 'person_id'],
      tables: [
        'document_favorites',
        'document_watchers',
        'document_shares',
        'document_entity_links',
      ],
      handler: 'documentsPrivacyHandler',
      eraseMode: 'anonymize',
      erasePhase: 'dependant',
      eraseOrder: 60,
      supportedEraseModes: ['anonymize', 'hard_delete'],
      capabilities: ['export', 'erase'],
    },
  ],
  exemptTables: {
    documents: {
      reason: 'Organization work product retained under other_party; owner/author user IDs are staff audit references.',
    },
    document_versions: {
      reason: 'Organization document version snapshots retained as work product (other_party).',
    },
    document_contents: {
      reason: 'Organization collaborative document contents retained as work product (other_party).',
    },
    document_comments: {
      reason: 'Organization document discussion comments retained as work product (other_party).',
    },
    document_attachments: {
      reason: 'Document-to-attachment links for organization work product (other_party).',
    },
    document_folders: {
      reason: 'Organization folder hierarchy; no data subject personal data.',
    },
    document_templates: {
      reason: 'Reusable organization document templates; no data subject personal data.',
    },
  },
}

export default privacy
