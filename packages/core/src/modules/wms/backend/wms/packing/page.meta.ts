export const metadata = {
  requireAuth: true,
  requireFeatures: ['wms.view'],
  pageTitle: 'Packing',
  pageTitleKey: 'wms.backend.packing.nav.title',
  pageGroup: 'WMS',
  pageGroupKey: 'wms.nav.group',
  pageOrder: 97,
  breadcrumb: [
    { label: 'WMS', labelKey: 'wms.backend.nav.title', href: '/backend/wms' },
    { label: 'Packing', labelKey: 'wms.backend.packing.nav.title' },
  ],
  icon: 'package',
} as const
