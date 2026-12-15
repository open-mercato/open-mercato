export const metadata = {
  requireAuth: true,
  requireFeatures: ['content.legal_documents.manage'],
  pageTitle: 'New legal document',
  pageTitleKey: 'content.legalDocuments.createTitle',
  pageGroup: 'Content',
  pageGroupKey: 'content.nav.group',
  navHidden: true,
  breadcrumb: [
    { label: 'Legal documents', labelKey: 'content.legalDocuments.title', href: '/backend/content/legal-documents' },
    { label: 'New legal document', labelKey: 'content.legalDocuments.createTitle' },
  ],
}
