import type { DataExitModuleDeclaration } from '@open-mercato/shared/modules/data-exit'

const DERIVED = 'Derived query index data, rebuilt from the source records by a reindex.'

export const dataExit: DataExitModuleDeclaration = {
  exclude: {
    'query_index:entity_index_row': { reason: DERIVED },
    'query_index:entity_index_coverage': { reason: 'Derived coverage counts are invalidated by scoped hard-delete cleanup and rebuilt from stored records.' },
    'query_index:entity_index_job': { reason: 'Operational indexing job queue rows.' },
    'query_index:indexer_error_log': { reason: 'Operational indexer diagnostics.' },
    'query_index:indexer_status_log': { reason: 'Operational indexer diagnostics.' },
    'query_index:search_token': { reason: DERIVED },
    'query_index:search_token_entity_type': { reason: 'Shared cross-tenant entity-type dictionary for compact search_tokens (derived schema metadata; never exported per tenant).' },
    'query_index:search_token_field': { reason: 'Shared cross-tenant field-name dictionary for compact search_tokens (derived schema metadata; never exported per tenant).' },
    'query_index:search_token_backfill_state': { reason: 'Operational search_tokens backfill/rekey cursor state.' },
  },
}

export default dataExit
