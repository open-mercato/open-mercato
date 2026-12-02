import type { DataExitModuleDeclaration } from '@open-mercato/shared/modules/data-exit'

const DERIVED = 'Derived query index data, rebuilt from the source records by a reindex.'

export const dataExit: DataExitModuleDeclaration = {
  exclude: {
    'query_index:entity_index_row': { reason: DERIVED },
    'query_index:entity_index_coverage': { reason: DERIVED },
    'query_index:entity_index_job': { reason: 'Operational indexing job queue rows.' },
    'query_index:indexer_error_log': { reason: 'Operational indexer diagnostics.' },
    'query_index:indexer_status_log': { reason: 'Operational indexer diagnostics.' },
    'query_index:search_token': { reason: DERIVED },
  },
}

export default dataExit
