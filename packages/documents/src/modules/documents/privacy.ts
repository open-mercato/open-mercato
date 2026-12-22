import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [
    {
      id: 'documents.staff_attribution',
      retentionPolicy: {
        mode: 'controller_managed',
        reason: 'Document history follows the controller’s retention period for the underlying document.',
      },
      subjectKinds: ['auth:user'],
      identifierKinds: ['user_id'],
      tables: ['documents', 'document_folders', 'document_versions', 'document_comments', 'document_attachments', 'document_templates'],
      handler: 'documentsActorPrivacyHandler',
      eraseMode: 'anonymize',
      erasePhase: 'dependant',
      eraseOrder: 60,
      supportedEraseModes: ['anonymize', 'hard_delete'],
      capabilities: ['erase', 'retention'],
    },
    {
      id: 'documents.user_links',
      retentionPolicy: {
        mode: 'controller_managed',
        reason: 'Favorites, watchers and shares follow access needs and the lifecycle of the underlying documents and accounts.',
      },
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
      capabilities: ['export', 'erase', 'retention'],
    },
  ],
  exemptTables: {
    document_contents: {
      reason: 'Organization collaborative document contents retained as work product (other_party).',
    },
  },
}

export default privacy
