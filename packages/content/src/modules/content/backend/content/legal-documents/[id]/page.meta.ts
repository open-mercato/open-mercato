export const metadata = {
  requireAuth: true,
  requireFeatures: ['content.legal_documents.view'],
  pageTitle: 'Edit legal document',
  pageTitleKey: 'content.legalDocuments.editTitle',
  pageGroup: 'Content',
  pageGroupKey: 'content.nav.group',
  navHidden: true,
  breadcrumb: [
    { label: 'Legal documents', labelKey: 'content.legalDocuments.title', href: '/backend/content/legal-documents' },
    { label: 'Edit legal document', labelKey: 'content.legalDocuments.editTitle' },
  ],
}
