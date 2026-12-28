import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [
    {
      id: 'example.customer_priorities',
      retentionPolicy: {
        mode: 'controller_managed',
        reason: 'Demo priority assignments follow the linked CRM person and the controller’s demo-data cleanup.',
      },
      subjectKinds: ['customers:person'],
      tables: ['example_customer_priorities'],
      handler: 'examplePrivacyHandler',
      eraseMode: 'delete',
      erasePhase: 'dependant',
      eraseOrder: 100,
      supportedEraseModes: ['anonymize', 'hard_delete'],
      capabilities: ['export', 'erase'],
      identifierKinds: ['person_id'],
    },
    {
      id: 'example.todo_bulk_operations',
      retentionPolicy: {
        mode: 'controller_managed',
        reason: 'The controller manages bulk-operation history, which is deleted when the initiating user is erased.',
      },
      subjectKinds: ['auth:user'],
      tables: ['example_todo_bulk_operations'],
      handler: 'examplePrivacyHandler',
      eraseMode: 'delete',
      erasePhase: 'dependant',
      eraseOrder: 100,
      supportedEraseModes: ['anonymize', 'hard_delete'],
      capabilities: ['export', 'erase'],
      identifierKinds: ['user_id'],
    },
  ],
  exemptTables: {
    example_items: {
      reason: 'Reference demo catalog items without subject identifiers or personal data.',
    },
    todos: {
      reason: 'Reference workspace todo items without subject ownership columns; free-text mentions follow the manual search procedure.',
    },
    example_todo_brands: {
      reason: 'Reference demo brand labels keyed by todo id; no personal data.',
    },
    example_todo_erp_links: {
      reason: 'Reference demo ERP synchronization projection keyed by todo id; no personal data.',
    },
  },
  tenantPurge: {
    example_items: { kind: 'global', reason: 'Global example catalog fixture table with no tenant data.' },
  },
}

export default privacy
