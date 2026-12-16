export const metadata = {
  requireAuth: true,
  requireFeatures: ['document_review.playbooks.manage'],
  pageTitle: 'New review playbook',
  pageTitleKey: 'document_review.playbooks.create.title',
  pageGroup: 'Documents',
  pageGroupKey: 'documents.nav.group',
  navHidden: true,
  breadcrumb: [
    { label: 'Review playbooks', labelKey: 'document_review.playbooks.nav.title', href: '/backend/documents/review-playbooks' },
    { label: 'New review playbook', labelKey: 'document_review.playbooks.create.title' },
  ],
}
