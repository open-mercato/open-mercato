import type { ModuleInjectionTable } from '@open-mercato/shared/modules/widgets/injection'

export const injectionTable: ModuleInjectionTable = {
  'detail:documents.document:workspace': [
    {
      widgetId: 'document_review.injection.document-workspace',
      kind: 'stack',
      priority: 100,
    },
  ],
}

export default injectionTable
