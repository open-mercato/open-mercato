import type { DataExitModuleDeclaration } from '@open-mercato/shared/modules/data-exit'

/**
 * Data Exit declaration for the `@open-mercato/ledger`
 * `journal_entry_line_dimensions` module.
 *
 * Table classification (1 owned table):
 * - Analytical dimension tags on general-ledger journal entry lines:
 *   `journal_entry_line_dimensions`.
 *
 * Explicit GDPR return omissions:
 * - `tenant_id`: omitted as the scope root.
 */
export const dataExit: DataExitModuleDeclaration = {
  gdprReturn: {
    entities: {
      'journal_entry_line_dimensions:journal_entry_line_dimension': {
        allowFields: [
          'id',
          'organization_id',
          'journal_entry_line_id',
          'dimension_type',
          'dimension_id',
          'writer',
          'created_at',
        ],
      },
    },
  },
}

export default dataExit
