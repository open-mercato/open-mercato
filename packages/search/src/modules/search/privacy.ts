import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [
    {
      id: 'search.indexes',
      retentionPolicy: {
        mode: 'derived_cleanup',
        reason: 'Post-erasure cleanup removes indexed copies of source records from search stores.',
      },
      subjectKinds: [],
      tables: [],
      handler: 'searchPrivacyHandler',
      eraseMode: 'delete',
      erasePhase: 'post_erase',
      eraseOrder: 50,
      supportedEraseModes: ['anonymize', 'hard_delete'],
      capabilities: ['post_erase'],
      derivedStores: ['meilisearch', 'vector_index', 'search_tokens'],
    },
  ],
}

export default privacy
