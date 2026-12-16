import type { InjectionWidgetModule } from '@open-mercato/shared/modules/widgets/injection'
import type { DocumentDetail } from '@open-mercato/documents/modules/documents/backend/documents/documentUi'
import type { DocumentWorkspaceInjectionContext } from '@open-mercato/documents/modules/documents/backend/documents/[id]/workspaceExtensions'
import DocumentReviewWorkspaceWidget from './widget.client'

const widget: InjectionWidgetModule<DocumentWorkspaceInjectionContext, DocumentDetail> = {
  metadata: {
    id: 'document_review.injection.document-workspace',
    title: 'Document review',
    description: 'Review findings rail, highlights, release gate, and review assistant on the document page.',
    features: ['documents.view'],
    priority: 100,
    enabled: true,
  },
  Widget: DocumentReviewWorkspaceWidget,
}

export default widget
