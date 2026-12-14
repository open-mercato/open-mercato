export const metadata = {
  requireAuth: true,
  requireFeatures: ['document_review.playbooks.manage'],
  pageTitle: 'Review playbook',
  pageTitleKey: 'document_review.playbooks.detail.title',
  pageGroup: 'Documents',
  pageGroupKey: 'documents.nav.group',
  navHidden: true,
  breadcrumb: [
    { label: 'Review playbooks', labelKey: 'document_review.playbooks.nav.title', href: '/backend/documents/review-playbooks' },
    { label: 'Review playbook', labelKey: 'document_review.playbooks.detail.title' },
  ],
}
