import type { DataExitModuleDeclaration } from '@open-mercato/shared/modules/data-exit'

export const dataExit: DataExitModuleDeclaration = {
  gdprReturn: {
    entities: {
      'sales:sales_document_creation_key': {
        allowFields: [
          'id',
          'organization_id',
          'creation_key',
          'document_kind',
          'document_id',
          'state',
          'created_at',
          'updated_at',
        ],
      },
    },
  },
}

export default dataExit
