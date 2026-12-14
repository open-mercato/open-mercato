import { defineModuleExtensionPoints, injectionExtensionHost } from '@open-mercato/shared/modules/widgets/extension-points'

export const extensionPoints = defineModuleExtensionPoints({
  moduleId: 'documents',
  hosts: {
    documentHeader: injectionExtensionHost({
      family: 'detail',
      spotId: 'detail:documents.document:header',
      supported: ['render-widget'],
      contextContract: 'DocumentHeaderInjectionContext: documentId, document',
      dataContract: 'Current document detail record (read-only)',
      source: 'backend/documents/[id]/DocumentPageClient.tsx',
    }),
    documentWorkspace: injectionExtensionHost({
      family: 'detail',
      spotId: 'detail:documents.document:workspace',
      supported: ['render-widget'],
      contextContract: 'DocumentWorkspaceInjectionContext: documentId, document, editor, commentFocusRequestId, requestComment, contribute(contributorId, DocumentWorkspaceContribution | null) — layout, header actions, editor banner, outline markers, comments-rail wrapper, below-editor content',
      dataContract: 'Current document detail record (read-only)',
      source: 'backend/documents/[id]/DocumentPageClient.tsx',
    }),
  },
})
