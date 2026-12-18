import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  operationalRetention: [
    {
      key: 'query_index:retention-prune',
      name: 'Query index error logs retention prune',
      description:
        'Prunes expired indexer error logs (tenant-scoped and tenant-less) past their retention window on an installation-wide daily schedule.',
      tables: ['indexer_error_logs'],
      envVars: ['OM_QUERY_INDEX_INDEXER_ERROR_LOGS_RETENTION_DAYS'],
    },
  ],
  dataClasses: [
    {
      id: 'query_index.entity_indexes',
      retentionPolicy: { mode: 'derived_cleanup', reason: 'Indexes and search tokens are derived from source records. Hard-delete callers can purge both stores using the deleted IDs and their exact scope.' },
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
  tenantPurge: {
    search_token_entity_types: { kind: 'global', reason: 'Entity-type identifiers are shared by compact search tokens across tenants and must survive an individual tenant purge.' },
    search_token_fields: { kind: 'global', reason: 'Field-name identifiers are shared by compact search tokens across tenants and must survive an individual tenant purge.' },
  },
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
