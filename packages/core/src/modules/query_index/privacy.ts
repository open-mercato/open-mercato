import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [
    {
      id: 'query_index.entity_indexes',
      subjectKinds: [],
      tables: ['entity_indexes'],
      handler: 'queryIndexPrivacyHandler',
      eraseMode: 'delete',
      erasePhase: 'post_erase',
      eraseOrder: 40,
      supportedEraseModes: ['anonymize', 'hard_delete'],
      capabilities: ['post_erase'],
      derivedStores: ['entity_indexes', 'search_tokens'],
    },
  ],
  exemptTables: {
    entity_index_coverage: { reason: 'Derived query index coverage metadata; rebuilt from source records' },
    entity_index_jobs: { reason: 'Operational indexing job queue state; no standalone personal data' },
    indexer_error_logs: { reason: 'Operational indexer diagnostics; no standalone personal data' },
    indexer_status_logs: { reason: 'Operational indexer diagnostics; no standalone personal data' },
    search_token_backfill_state: { reason: 'Operational search token backfill and rekey cursor state' },
    search_token_entity_types: { reason: 'Shared cross-tenant entity-type dictionary for compact search tokens; no personal data' },
    search_token_fields: { reason: 'Shared cross-tenant field-name dictionary for compact search tokens; no personal data' },
  },
}

export default privacy
